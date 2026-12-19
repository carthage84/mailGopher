import { ImapFlow } from 'imapflow';
import { parseBasicHeaders } from '../utils/headers.js';
import { log } from '../logger.js';

/**
 * Fetch new messages from an IMAP mailbox.
 *
 * Strategy:
 *  - Prefer UID-based fetch using stored uidValidity / last uid
 *  - Fast-path skip when mailbox.uidNext shows no new UIDs exist
 *  - Search UIDs first so the highest existing message is never re-downloaded
 *  - Advance imapLastUid only to the contiguous completed UID passed to updateState()
 *  - Returns raw RFC822 buffers + metadata; does not talk to Gmail
 *
 * @param {object} source - job.source config
 * @param {import('../store/state.js').JobState} state
 * @param {object} options
 * @returns {Promise<{messages: Array, updateState: Function, client: ImapFlow|null}>}
 */
export async function fetchImapMessages(source, state, options = {}) {
  const folder = source.folder || 'INBOX';
  const max = options.maxMessagesPerRun ?? 100;

  const client = new ImapFlow({
    host: source.host,
    port: source.port || (source.secure === false ? 143 : 993),
    secure: source.secure !== false,
    auth: {
      user: source.user,
      pass: source.password,
    },
    logger: false,
    tls: {
      rejectUnauthorized: source.rejectUnauthorized !== false,
    },
  });

  // STARTTLS on non-secure port is handled by imapflow when secure:false
  // (it upgrades automatically on most servers). Explicit flag kept for docs.

  await client.connect();
  log.debug(`[imap] Connected to ${source.host} as ${source.user}`);

  const lock = await client.getMailboxLock(folder);
  try {
    const mailbox = client.mailbox;
    const uidValidity = Number(mailbox.uidValidity);
    const uidNext = Number(mailbox.uidNext || 0);
    let sinceUid = 0;
    let uidValidityChanged = false;

    if (
      state.data.imapUidValidity &&
      Number(state.data.imapUidValidity) === uidValidity &&
      state.data.imapLastUid
    ) {
      sinceUid = Number(state.data.imapLastUid || 0);
    } else if (state.data.imapUidValidity && Number(state.data.imapUidValidity) !== uidValidity) {
      log.warn(
        `[imap:${source.user}] UIDVALIDITY changed (${state.data.imapUidValidity} → ${uidValidity}); re-scanning recent mail`,
      );
      sinceUid = 0;
      uidValidityChanged = true;
    }

    const makeUpdateState = () => (lastCompletedUid) => {
      state.data.imapUidValidity = uidValidity;
      state.data.imapUidNext = uidNext || mailbox.uidNext;
      const prev = uidValidityChanged ? 0 : Number(state.data.imapLastUid || 0);
      if (Number.isFinite(lastCompletedUid) && lastCompletedUid > prev) {
        state.data.imapLastUid = lastCompletedUid;
      } else if (uidValidityChanged) {
        state.data.imapLastUid = 0;
      }
    };

    const makeAfterImport = () => async (msg, opts) => {
      if (opts.markAsRead) {
        await client.messageFlagsAdd({ uid: msg.uid }, ['\\Seen'], { uid: true });
      }
      if (opts.deleteAfterImport) {
        await client.messageDelete({ uid: msg.uid }, { uid: true });
      }
    };

    // If mailbox empty, just record cursor
    if (mailbox.exists === 0) {
      return {
        messages: [],
        updateState: makeUpdateState(),
        afterImport: makeAfterImport(),
        client,
        lock,
        folder,
      };
    }

    // Fast-path: no new UIDs since our last completed UID
    if (sinceUid > 0 && uidNext > 0 && sinceUid + 1 >= uidNext) {
      return {
        messages: [],
        updateState: makeUpdateState(),
        afterImport: makeAfterImport(),
        client,
        lock,
        folder,
      };
    }

    let range;
    let useUidQuery = false;
    if (sinceUid > 0) {
      const found = await client.search({ uid: `${sinceUid + 1}:*` }, { uid: true });
      const newUids = (Array.isArray(found) ? found : [])
        .filter((u) => Number.isFinite(u) && u > sinceUid)
        .sort((a, b) => a - b);

      if (newUids.length === 0) {
        return {
          messages: [],
          updateState: makeUpdateState(),
          afterImport: makeAfterImport(),
          client,
          lock,
          folder,
        };
      }

      if (newUids.length > max) {
        log.info(
          `[imap] ${newUids.length} new messages; processing oldest ${max} this run`,
        );
      }
      const uidsToFetch = newUids.slice(0, max);
      range = uidsToFetch.join(',');
      useUidQuery = true;
    } else {
      const exists = mailbox.exists || 0;
      const start = Math.max(1, exists - max + 1);
      range = `${start}:*`;
      log.info(
        `[imap] First run (or no cursor) for ${folder}: fetching up to last ${max} of ${exists} messages`,
      );
    }

    const messages = [];
    for await (const msg of client.fetch(
      range,
      { uid: true, source: true, envelope: true, flags: true },
      useUidQuery ? { uid: true } : {},
    )) {
      if (!msg.source) continue;
      const uid = msg.uid;
      if (uid <= sinceUid) continue;

      const raw = Buffer.isBuffer(msg.source) ? msg.source : Buffer.from(msg.source);

      let messageId = msg.envelope?.messageId || null;
      let subject = msg.envelope?.subject || null;
      if (!messageId) {
        const headers = parseBasicHeaders(raw);
        messageId = headers.messageId || null;
        if (!subject) subject = headers.subject || null;
      }

      messages.push({
        uid,
        raw,
        messageId,
        subject,
        date: msg.envelope?.date || null,
        flags: msg.flags || new Set(),
      });

      if (messages.length >= max) {
        log.info(`[imap] Hit maxMessagesPerRun=${max}; remaining mail will sync next run`);
        break;
      }
    }

    // Sort by UID ascending for stable contiguous cursor advancement
    messages.sort((a, b) => a.uid - b.uid);

    return {
      messages,
      updateState: makeUpdateState(),
      afterImport: makeAfterImport(),
      client,
      lock,
      folder,
    };
  } catch (err) {
    lock.release();
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Release IMAP lock and disconnect.
 */
export async function closeImapSession(session) {
  if (!session) return;
  try {
    session.lock?.release();
  } catch {
    /* ignore */
  }
  try {
    if (session.client?.usable) {
      await session.client.logout();
    }
  } catch {
    /* ignore */
  }
}

/**
 * Run IMAP IDLE until abort, disconnect, or socket error,
 * calling onNotify when new mail may be available.
 */
export async function runImapIdle(source, onNotify, abortSignal) {
  const folder = source.folder || 'INBOX';
  const client = new ImapFlow({
    host: source.host,
    port: source.port || (source.secure === false ? 143 : 993),
    secure: source.secure !== false,
    auth: { user: source.user, pass: source.password },
    logger: false,
    tls: {
      rejectUnauthorized: source.rejectUnauthorized !== false,
    },
  });

  await client.connect();
  const lock = await client.getMailboxLock(folder);

  const onExists = async () => {
    try {
      await onNotify();
    } catch (err) {
      log.error(`[imap-idle] notify handler error:`, err.message);
    }
  };

  let waitReject = null;
  let onAbort = null;

  const onError = (err) => {
    if (abortSignal?.aborted) return;
    log.warn(`[imap-idle] Connection error for ${source.host}/${folder}: ${err.message}`);
    waitReject?.(err);
  };

  const onClose = () => {
    if (abortSignal?.aborted) return;
    waitReject?.(new Error(`IMAP IDLE connection closed for ${source.host}/${folder}`));
  };

  client.on('exists', onExists);
  client.on('error', onError);
  client.on('close', onClose);

  log.info(`[imap-idle] Watching ${source.host}/${folder} for ${source.user}`);

  const cleanup = async () => {
    if (onAbort) {
      abortSignal?.removeEventListener('abort', onAbort);
      onAbort = null;
    }
    client.off('exists', onExists);
    client.off('error', onError);
    client.off('close', onClose);
    try {
      lock.release();
    } catch {
      /* ignore */
    }
    try {
      await client.logout();
    } catch {
      /* ignore */
    }
  };

  if (abortSignal?.aborted) {
    await cleanup();
    return;
  }

  let disconnectError = null;
  try {
    await new Promise((resolve, reject) => {
      waitReject = reject;
      onAbort = () => {
        resolve();
      };
      abortSignal?.addEventListener('abort', onAbort, { once: true });

      // Keep connection alive; imapflow handles IDLE internally while mailbox is locked
      // and no other commands are running.
    });
  } catch (err) {
    disconnectError = err;
  } finally {
    waitReject = null;
    await cleanup();
  }

  if (disconnectError) {
    throw disconnectError;
  }
}
