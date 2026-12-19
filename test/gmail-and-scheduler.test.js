import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { GmailDestination } from '../src/gmail/client.js';
import { startScheduler } from '../src/sync/scheduler.js';
import { runJobOnce } from '../src/sync/job.js';

async function readStreamToBuffer(readable) {
  const chunks = [];
  for await (const chunk of readable) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

describe('GmailDestination', () => {
  it('uploads raw message via Readable media stream and supports insert and import modes', async () => {
    const calls = [];
    const mockGmail = {
      users: {
        labels: {
          async list() {
            return { data: { labels: [{ name: 'Imported', id: 'lbl-1' }] } };
          },
          async create({ requestBody }) {
            return { data: { id: `created-${requestBody.name}` } };
          },
        },
        messages: {
          async insert(params) {
            const bytes = await readStreamToBuffer(params.media.body);
            calls.push({ method: 'insert', params, bytes });
            return { data: { id: 'id-ins', threadId: 'th-ins' } };
          },
          async import(params) {
            const bytes = await readStreamToBuffer(params.media.body);
            calls.push({ method: 'import', params, bytes });
            return { data: { id: 'id-imp', threadId: 'th-imp' } };
          },
        },
      },
    };

    const dest = new GmailDestination(
      'personal',
      { refreshToken: 'rt' },
      { gmail: mockGmail, sleep: async () => {} },
    );

    const raw = Buffer.from('Subject: Test\r\n\r\nHello binary \xff', 'latin1');
    const r1 = await dest.insertRaw(raw, ['Imported']);
    assert.deepEqual(r1, { id: 'id-ins', threadId: 'th-ins' });
    assert.equal(calls[0].method, 'insert');
    assert.equal(calls[0].params.media.mimeType, 'message/rfc822');
    assert.equal(Buffer.compare(calls[0].bytes, raw), 0);
    assert.deepEqual(calls[0].params.requestBody, { labelIds: ['lbl-1'] });

    const r2 = await dest.insertRaw(raw, ['Imported'], {
      mode: 'import',
      neverMarkSpam: true,
      processForCalendar: false,
    });
    assert.deepEqual(r2, { id: 'id-imp', threadId: 'th-imp' });
    assert.equal(calls[1].method, 'import');
    assert.equal(calls[1].params.neverMarkSpam, true);
    assert.equal(calls[1].params.processForCalendar, false);
    assert.equal(Buffer.compare(calls[1].bytes, raw), 0);
  });

  it('retries HTTP 429 with a fresh Readable stream on each attempt', async () => {
    const raw = Buffer.from('Subject: Retry\r\n\r\nBody data');
    let attempts = 0;
    const seenPayloads = [];
    const sleeps = [];

    const mockGmail = {
      users: {
        labels: { list: async () => ({ data: { labels: [] } }), create: async () => ({}) },
        messages: {
          async insert(params) {
            attempts++;
            assert.ok(params.media.body instanceof Readable);
            const buf = await readStreamToBuffer(params.media.body);
            seenPayloads.push(buf);
            if (attempts === 1) {
              const err = new Error('Rate limited');
              err.code = 429;
              throw err;
            }
            return { data: { id: 'ok-1', threadId: 'th-1' } };
          },
        },
      },
    };

    const dest = new GmailDestination(
      'personal',
      { refreshToken: 'rt' },
      { gmail: mockGmail, sleep: async (ms) => sleeps.push(ms) },
    );

    const res = await dest.insertRaw(raw, []);
    assert.deepEqual(res, { id: 'ok-1', threadId: 'th-1' });
    assert.equal(attempts, 2);
    assert.equal(sleeps.length, 1);
    assert.equal(Buffer.compare(seenPayloads[0], raw), 0);
    assert.equal(Buffer.compare(seenPayloads[1], raw), 0);
  });

  it('refreshes labelCache and retries once on HTTP 400 Invalid label', async () => {
    let listCalls = 0;
    let createCalls = 0;
    let insertCalls = 0;
    const seenLabelIds = [];

    const mockGmail = {
      users: {
        labels: {
          async list() {
            listCalls++;
            if (listCalls === 1) {
              return { data: { labels: [{ name: 'Imported', id: 'stale-id' }] } };
            }
            return { data: { labels: [] } };
          },
          async create({ requestBody }) {
            createCalls++;
            return { data: { id: `fresh-${requestBody.name}` } };
          },
        },
        messages: {
          async insert(params) {
            insertCalls++;
            seenLabelIds.push(params.requestBody.labelIds);
            if (insertCalls === 1) {
              const err = new Error('Invalid label: stale-id');
              err.code = 400;
              throw err;
            }
            return { data: { id: 'ok-2', threadId: 'th-2' } };
          },
        },
      },
    };

    const dest = new GmailDestination(
      'personal',
      { refreshToken: 'rt' },
      { gmail: mockGmail, sleep: async () => {} },
    );

    const res = await dest.insertRaw(Buffer.from('Hi'), ['Imported']);
    assert.deepEqual(res, { id: 'ok-2', threadId: 'th-2' });
    assert.equal(listCalls, 2);
    assert.equal(createCalls, 1);
    assert.deepEqual(seenLabelIds, [['stale-id'], ['fresh-Imported']]);
  });
});

describe('startScheduler concurrency and graceful stop', () => {
  it('prevents overlapping runs for the same job and coalesces mid-run triggers', async () => {
    let active = 0;
    let maxActive = 0;
    let runs = 0;
    let releaseFirst;
    const firstStarted = new Promise((r) => {
      releaseFirst = r;
    });
    let resolveFirstRun;
    const firstRunGate = new Promise((r) => {
      resolveFirstRun = r;
    });

    const config = {
      settings: { stateDir: os.tmpdir() },
      jobs: [
        {
          id: 'job-a',
          enabled: true,
          source: { protocol: 'pop3', host: 'h', user: 'u', password: 'p' },
          destination: { gmailAccount: 'personal' },
          options: { intervalMinutes: 60 },
        },
      ],
    };

    const scheduler = startScheduler(config, new Map(), {
      runJobOnce: async () => {
        runs++;
        active++;
        maxActive = Math.max(maxActive, active);
        if (runs === 1) {
          releaseFirst();
          await firstRunGate;
        } else {
          await new Promise((r) => setTimeout(r, 20));
        }
        active--;
        return { imported: 0, skipped: 0, errors: 0 };
      },
    });

    await firstStarted;
    // Fire multiple triggers mid-run; they must coalesce into exactly 1 follow-up run
    scheduler.triggerJob(config.jobs[0]);
    scheduler.triggerJob(config.jobs[0]);
    scheduler.triggerJob(config.jobs[0]);

    resolveFirstRun();
    // Wait briefly so the coalesced follow-up starts before stop()
    await new Promise((r) => setTimeout(r, 10));
    await scheduler.stop();

    assert.equal(maxActive, 1);
    assert.equal(runs, 2);
    assert.equal(active, 0);
  });

  it('waits for an in-flight run to finish during stop()', async () => {
    let finished = false;
    let startedResolve;
    const started = new Promise((r) => {
      startedResolve = r;
    });

    const config = {
      settings: { stateDir: os.tmpdir() },
      jobs: [
        {
          id: 'job-b',
          enabled: true,
          source: { protocol: 'pop3', host: 'h', user: 'u', password: 'p' },
          destination: { gmailAccount: 'personal' },
          options: { intervalMinutes: 60 },
        },
      ],
    };

    const scheduler = startScheduler(config, new Map(), {
      runJobOnce: async () => {
        startedResolve();
        await new Promise((r) => setTimeout(r, 40));
        finished = true;
      },
    });

    await started;
    await scheduler.stop();
    assert.equal(finished, true);
  });
});

describe('runJobOnce POP3 rollback', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('calls session.rollback() before session.close() when an error occurs before state save', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-rb-'));
    dirs.push(stateDir);
    const events = [];

    const job = {
      id: 'pop3-rb',
      source: { protocol: 'pop3', host: 'h', user: 'u', password: 'p' },
      destination: { gmailAccount: 'personal' },
      options: { deleteAfterImport: true },
    };

    const gmailClients = new Map([
      [
        'personal',
        {
          ensureConfigured() {},
          async insertRaw() {
            return { id: 'g1', threadId: 't1' };
          },
        },
      ],
    ]);

    await assert.rejects(
      () =>
        runJobOnce(job, gmailClients, stateDir, {
          fetchPop3Messages: async () => ({
            messages: [{ uid: 'u1', raw: Buffer.from('m1'), messageId: '<m1@t>', subject: 'S' }],
            updateState() {
              throw new Error('boom before save');
            },
            async afterImport() {
              events.push('afterImport');
            },
            async rollback() {
              events.push('rollback');
            },
            async close() {
              events.push('close');
            },
          }),
        }),
      /boom before save/,
    );

    assert.deepEqual(events, ['afterImport', 'rollback', 'close']);
  });
});
