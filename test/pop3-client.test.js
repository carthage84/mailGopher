import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchPop3Messages, Pop3Client } from '../src/fetchers/pop3.js';
import { JobState } from '../src/store/state.js';

/**
 * Tiny fake POP3 server for unit testing the client.
 */
function startFakePop3({ messages, onCommand }) {
  // messages: [{ uid, raw: Buffer|string }]
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let authed = false;
      socket.write('+OK fake pop3 ready\r\n');
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        let idx;
        while ((idx = buf.indexOf(0x0a)) !== -1) {
          const end = idx > 0 && buf[idx - 1] === 0x0d ? idx - 1 : idx;
          const line = buf.subarray(0, end).toString('latin1');
          buf = buf.subarray(idx + 1);
          const [cmd, ...rest] = line.split(' ');
          const upper = cmd.toUpperCase();
          onCommand?.(upper, line);
          if (upper === 'USER') {
            socket.write('+OK user\r\n');
          } else if (upper === 'PASS') {
            authed = true;
            socket.write('+OK logged in\r\n');
          } else if (upper === 'UIDL' && authed) {
            socket.write(`+OK ${messages.length} messages\r\n`);
            messages.forEach((m, i) => socket.write(`${i + 1} ${m.uid}\r\n`));
            socket.write('.\r\n');
          } else if (upper === 'RETR' && authed) {
            const n = Number(rest[0]);
            const m = messages[n - 1];
            if (!m) {
              socket.write('-ERR no such message\r\n');
            } else {
              socket.write('+OK message follows\r\n');
              const rawBuf = Buffer.isBuffer(m.raw) ? m.raw : Buffer.from(m.raw, 'utf8');
              const lines = splitCrlf(rawBuf);
              for (const l of lines) {
                if (l.length > 0 && l[0] === 0x2e) {
                  socket.write(Buffer.concat([Buffer.from('.'), l, Buffer.from('\r\n')]));
                } else {
                  socket.write(Buffer.concat([l, Buffer.from('\r\n')]));
                }
              }
              socket.write('.\r\n');
            }
          } else if (upper === 'DELE' && authed) {
            socket.write('+OK deleted\r\n');
          } else if (upper === 'RSET' && authed) {
            socket.write('+OK reset\r\n');
          } else if (upper === 'QUIT') {
            socket.write('+OK bye\r\n');
            socket.end();
          } else {
            socket.write('-ERR unknown\r\n');
          }
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function splitCrlf(buf) {
  const out = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      const end = i > start && buf[i - 1] === 0x0d ? i - 1 : i;
      out.push(buf.subarray(start, end));
      start = i + 1;
    }
  }
  if (start < buf.length) out.push(buf.subarray(start));
  return out;
}

describe('fetchPop3Messages', () => {
  const servers = [];
  const dirs = [];

  function makeTmpDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-pop3-'));
    dirs.push(d);
    return d;
  }

  after(async () => {
    for (const s of servers) {
      await new Promise((r) => s.close(() => r()));
    }
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('logs in, lists UIDL, retrieves new mail, and respects seen UID state', async () => {
    const raw = [
      'From: a@example.com',
      'To: b@example.com',
      'Subject: Hello',
      'Message-ID: <msg-1@example.com>',
      'Date: Mon, 1 Jan 2024 00:00:00 +0000',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hi there',
    ].join('\r\n');

    const { server, port } = await startFakePop3({
      messages: [{ uid: 'uid-abc', raw }],
    });
    servers.push(server);
    const stateDir = makeTmpDir();

    const state = new JobState(stateDir, 'pop3-test').load();
    const session = await fetchPop3Messages(
      { host: '127.0.0.1', port, secure: false, user: 'u', password: 'p' },
      state,
      { maxMessagesPerRun: 10 },
    );

    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].uid, 'uid-abc');
    assert.match(session.messages[0].messageId || '', /msg-1@example.com/i);

    await session.afterImport(session.messages[0], { deleteAfterImport: false });
    await session.close();

    // Job layer owns state.markPop3Uid
    state.markPop3Uid(session.messages[0].uid);
    state.save();

    const state2 = new JobState(stateDir, 'pop3-test').load();
    const session2 = await fetchPop3Messages(
      { host: '127.0.0.1', port, secure: false, user: 'u', password: 'p' },
      state2,
      { maxMessagesPerRun: 10 },
    );
    assert.equal(session2.messages.length, 0);
    await session2.close();
  });

  it('preserves 8-bit non-UTF-8 bytes and unstuffs leading dots losslessly', async () => {
    const header = Buffer.from(
      'From: a@example.com\r\nMessage-ID: <bin@example.com>\r\nSubject: Binary\r\n\r\n',
      'ascii',
    );
    const binaryLine = Buffer.from([0xb1, 0xe6, 0xea, 0x80, 0xff]);
    const dotLine = Buffer.from('.hello');
    const raw = Buffer.concat([header, binaryLine, Buffer.from('\r\n'), dotLine]);

    const { server, port } = await startFakePop3({
      messages: [{ uid: 'uid-bin', raw }],
    });
    servers.push(server);
    const state = new JobState(makeTmpDir(), 'pop3-bin').load();

    const session = await fetchPop3Messages(
      { host: '127.0.0.1', port, secure: false, user: 'u', password: 'p' },
      state,
    );
    assert.equal(session.messages.length, 1);
    assert.equal(Buffer.compare(session.messages[0].raw, raw), 0);
    await session.close();
  });

  it('rejects CRLF injection in login credentials before sending commands', async () => {
    const commands = [];
    const { server, port } = await startFakePop3({
      messages: [],
      onCommand: (cmd) => commands.push(cmd),
    });
    servers.push(server);

    const client = new Pop3Client();
    await client.connect({ host: '127.0.0.1', port, secure: false });
    await assert.rejects(() => client.login('user\r\nDELE 1', 'pass'), /Invalid characters/);
    await assert.rejects(() => client.login('user', 'pass\nQUIT'), /Invalid characters/);
    assert.deepEqual(commands, []);
    await client.quit();
  });

  it('rejects messages exceeding maxMessageBytes', async () => {
    const bigBody = 'x'.repeat(2048);
    const raw = `Message-ID: <big@example.com>\r\n\r\n${bigBody}`;
    const { server, port } = await startFakePop3({
      messages: [{ uid: 'uid-big', raw }],
    });
    servers.push(server);

    const client = new Pop3Client({ maxMessageBytes: 256 });
    await client.connect({ host: '127.0.0.1', port, secure: false });
    await client.login('u', 'p');
    await assert.rejects(() => client.retr(1), /maxMessageBytes/);
    await client.quit();
  });

  it('sends RSET on rollback before QUIT on close', async () => {
    const commands = [];
    const raw = 'Message-ID: <del@example.com>\r\n\r\nBody';
    const { server, port } = await startFakePop3({
      messages: [{ uid: 'uid-del', raw }],
      onCommand: (cmd) => commands.push(cmd),
    });
    servers.push(server);
    const state = new JobState(makeTmpDir(), 'pop3-rset').load();

    const session = await fetchPop3Messages(
      { host: '127.0.0.1', port, secure: false, user: 'u', password: 'p' },
      state,
    );
    await session.afterImport(session.messages[0], { deleteAfterImport: true });
    await session.rollback();
    await session.close();

    const deleIdx = commands.indexOf('DELE');
    const rsetIdx = commands.indexOf('RSET');
    const quitIdx = commands.indexOf('QUIT');
    assert.ok(deleIdx !== -1 && rsetIdx > deleIdx && quitIdx > rsetIdx);
  });
});
