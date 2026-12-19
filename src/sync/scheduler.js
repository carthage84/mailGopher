import { runJobOnce } from './job.js';
import { runImapIdle } from '../fetchers/imap.js';
import { log } from '../logger.js';

/**
 * Schedule enabled jobs. IMAP jobs with idle:true get a dedicated IDLE loop
 * plus an initial sync; others poll on intervalMinutes.
 *
 * Guarantees at most one concurrent run per job id; triggers arriving mid-run
 * coalesce into a single follow-up run once the current run finishes.
 */
export function startScheduler(config, gmailClients, deps = {}) {
  const runJob = deps.runJobOnce || runJobOnce;
  const idleRunner = deps.runImapIdle || runImapIdle;
  const debounceMs = deps.debounceMs ?? 2000;

  const stateDir = config.settings.stateDir || './data';
  const jobs = (config.jobs || []).filter((j) => j.enabled !== false);
  const controllers = [];
  const timers = [];
  const debounceTimers = new Set();
  const inFlight = new Map(); // job.id -> Promise
  const rerunRequested = new Set();
  const activePromises = new Set();
  let stopped = false;

  if (jobs.length === 0) {
    log.warn('No enabled jobs in config');
    return { stop: async () => {} };
  }

  function triggerJob(job) {
    if (stopped) return Promise.resolve();
    if (inFlight.has(job.id)) {
      rerunRequested.add(job.id);
      return inFlight.get(job.id);
    }

    const p = (async () => {
      try {
        await runSafe(job, gmailClients, stateDir, runJob);
      } finally {
        inFlight.delete(job.id);
        activePromises.delete(p);
        if (!stopped && rerunRequested.delete(job.id)) {
          triggerJob(job);
        }
      }
    })();

    inFlight.set(job.id, p);
    activePromises.add(p);
    return p;
  }

  log.info(`Starting scheduler with ${jobs.length} job(s)`);

  for (const job of jobs) {
    const intervalMs = Math.max(1, Number(job.options?.intervalMinutes || 30)) * 60 * 1000;
    const protocol = String(job.source.protocol).toLowerCase();
    const useIdle = protocol === 'imap' && job.source.idle === true;

    // Always run once at startup
    queueMicrotask(() => {
      triggerJob(job);
    });

    if (useIdle) {
      const ac = new AbortController();
      controllers.push(ac);
      // Debounce IDLE notifications so a burst of EXISTS doesn't thrash
      let debounce = null;
      const onNotify = () =>
        new Promise((resolve) => {
          if (stopped) {
            resolve();
            return;
          }
          if (debounce) {
            clearTimeout(debounce);
            debounceTimers.delete(debounce);
          }
          debounce = setTimeout(async () => {
            debounceTimers.delete(debounce);
            debounce = null;
            await triggerJob(job);
            resolve();
          }, debounceMs);
          debounceTimers.add(debounce);
        });

      (async () => {
        while (!ac.signal.aborted) {
          try {
            await idleRunner(job.source, onNotify, ac.signal);
          } catch (err) {
            if (ac.signal.aborted) break;
            log.error(`[job:${job.id}] IDLE error: ${err.message}; retrying in 30s`);
            await sleep(30_000, ac.signal);
          }
        }
      })();

      // Backup poll in case IDLE drops events
      const t = setInterval(() => triggerJob(job), intervalMs);
      timers.push(t);
      log.info(`[job:${job.id}] IMAP IDLE + backup poll every ${intervalMs / 60000}m`);
    } else {
      const t = setInterval(() => triggerJob(job), intervalMs);
      timers.push(t);
      log.info(`[job:${job.id}] Polling every ${intervalMs / 60000}m`);
    }
  }

  return {
    triggerJob,
    async stop({ timeoutMs = 15_000 } = {}) {
      stopped = true;
      for (const t of timers) clearInterval(t);
      timers.length = 0;
      for (const d of debounceTimers) clearTimeout(d);
      debounceTimers.clear();
      for (const c of controllers) c.abort();

      if (activePromises.size > 0) {
        let timeoutId;
        await Promise.race([
          Promise.allSettled([...activePromises]),
          new Promise((resolve) => {
            timeoutId = setTimeout(resolve, timeoutMs);
          }),
        ]);
        if (timeoutId) clearTimeout(timeoutId);
      }

      log.info('Scheduler stopped');
    },
  };
}

/**
 * Run all enabled jobs once (for --once mode).
 */
export async function runAllOnce(config, gmailClients) {
  const stateDir = config.settings.stateDir || './data';
  const jobs = (config.jobs || []).filter((j) => j.enabled !== false);
  const results = [];
  for (const job of jobs) {
    try {
      const r = await runJobOnce(job, gmailClients, stateDir);
      results.push({ id: job.id, ok: true, ...r });
    } catch (err) {
      log.error(`[job:${job.id}] ${err.message}`);
      results.push({ id: job.id, ok: false, error: err.message });
    }
  }
  return results;
}

async function runSafe(job, gmailClients, stateDir, runJob) {
  try {
    await runJob(job, gmailClients, stateDir);
  } catch (err) {
    log.error(`[job:${job.id}] ${err.message}`);
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}
