import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runJobOnce } from '../src/sync/job.js';
import { JobState } from '../src/store/state.js';

function makeJob() {
  return {
    id: 'imap-cursor-test',
    source: {
      protocol: 'imap',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      user: 'u@example.com',
      password: 'secret',
      folder: 'INBOX',
    },
    destination: {
      gmailAccount: 'personal',
      labels: ['Imported'],
    },
  };
}

function makeMockImapSession(messages, state, uidValidity = 1, uidNext = 100) {
  return {
    messages,
    updateState(lastCompletedUid) {
      state.data.imapUidValidity = uidValidity;
      state.data.imapUidNext = uidNext;
      const prev = Number(state.data.imapLastUid || 0);
      if (Number.isFinite(lastCompletedUid) && lastCompletedUid > prev) {
        state.data.imapLastUid = lastCompletedUid;
      }
    },
    async afterImport() {},
  };
}

describe('IMAP contiguous UID cursor in runJobOnce', () => {
  const dirs = [];
  function makeTmpDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-imap-'));
    dirs.push(d);
    return d;
  }

  after(() => {
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('advances imapLastUid to the last UID when all messages succeed', async () => {
    const stateDir = makeTmpDir();
    const msgs = [
      { uid: 10, raw: Buffer.from('m1'), messageId: '<m1@test>', subject: 'One' },
      { uid: 11, raw: Buffer.from('m2'), messageId: '<m2@test>', subject: 'Two' },
      { uid: 12, raw: Buffer.from('m3'), messageId: '<m3@test>', subject: 'Three' },
    ];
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

    const res = await runJobOnce(makeJob(), gmailClients, stateDir, {
      fetchImapMessages: async (_src, state) => makeMockImapSession(msgs, state),
      closeImapSession: async () => {},
    });

    assert.deepEqual(res, { imported: 3, skipped: 0, errors: 0 });
    const saved = new JobState(stateDir, 'imap-cursor-test').load();
    assert.equal(saved.data.imapLastUid, 12);
  });

  it('stops cursor before a failed middle message and catches up on retry', async () => {
    const stateDir = makeTmpDir();
    const msgs = [
      { uid: 10, raw: Buffer.from('m1'), messageId: '<m1@test>', subject: 'One' },
      { uid: 11, raw: Buffer.from('m2'), messageId: '<m2@test>', subject: 'Two' },
      { uid: 12, raw: Buffer.from('m3'), messageId: '<m3@test>', subject: 'Three' },
    ];

    let failSecond = true;
    const inserted = [];
    const gmailClients = new Map([
      [
        'personal',
        {
          ensureConfigured() {},
          async insertRaw(raw) {
            const label = raw.toString('utf8');
            if (failSecond && label === 'm2') {
              throw new Error('temporary 429');
            }
            inserted.push(label);
            return { id: label, threadId: label };
          },
        },
      ],
    ]);

    const res1 = await runJobOnce(makeJob(), gmailClients, stateDir, {
      fetchImapMessages: async (_src, state) => makeMockImapSession(msgs, state),
      closeImapSession: async () => {},
    });

    assert.deepEqual(res1, { imported: 2, skipped: 0, errors: 1 });
    assert.deepEqual(inserted, ['m1', 'm3']);

    const afterFirst = new JobState(stateDir, 'imap-cursor-test').load();
    assert.equal(afterFirst.data.imapLastUid, 10);
    assert.equal(afterFirst.hasSeenMessageId('<m1@test>'), true);
    assert.equal(afterFirst.hasSeenMessageId('<m2@test>'), false);
    assert.equal(afterFirst.hasSeenMessageId('<m3@test>'), true);

    // Retry with transient failure cleared; IMAP returns UIDs > 10 (11, 12)
    failSecond = false;
    inserted.length = 0;
    const res2 = await runJobOnce(makeJob(), gmailClients, stateDir, {
      fetchImapMessages: async (_src, state) =>
        makeMockImapSession(
          msgs.filter((m) => m.uid > Number(state.data.imapLastUid || 0)),
          state,
        ),
      closeImapSession: async () => {},
    });

    assert.deepEqual(res2, { imported: 1, skipped: 1, errors: 0 });
    assert.deepEqual(inserted, ['m2']);

    const afterRetry = new JobState(stateDir, 'imap-cursor-test').load();
    assert.equal(afterRetry.data.imapLastUid, 12);
  });

  it('does not advance imapLastUid when the first message fails', async () => {
    const stateDir = makeTmpDir();
    const initial = new JobState(stateDir, 'imap-cursor-test').load();
    initial.data.imapUidValidity = 1;
    initial.data.imapLastUid = 9;
    initial.save();

    const msgs = [
      { uid: 10, raw: Buffer.from('m1'), messageId: '<m1@test>', subject: 'One' },
      { uid: 11, raw: Buffer.from('m2'), messageId: '<m2@test>', subject: 'Two' },
    ];
    const gmailClients = new Map([
      [
        'personal',
        {
          ensureConfigured() {},
          async insertRaw(raw) {
            if (raw.toString('utf8') === 'm1') throw new Error('network timeout');
            return { id: 'm2', threadId: 'm2' };
          },
        },
      ],
    ]);

    const res = await runJobOnce(makeJob(), gmailClients, stateDir, {
      fetchImapMessages: async (_src, state) => makeMockImapSession(msgs, state),
      closeImapSession: async () => {},
    });

    assert.deepEqual(res, { imported: 1, skipped: 0, errors: 1 });
    const saved = new JobState(stateDir, 'imap-cursor-test').load();
    assert.equal(saved.data.imapLastUid, 9);
  });
});
