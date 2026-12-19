import net from 'node:net';
import tls from 'node:tls';
import { parseBasicHeaders } from '../utils/headers.js';
import { log } from '../logger.js';

const DEFAULT_MAX_MESSAGE_BYTES = 35 * 1024 * 1024;
const CRLF = Buffer.from('\r\n');
const CONTROL_CHARS_RE = /[\r\n\0]/;

/**
 * Minimal promise-based POP3 client (TLS or plain) with lossless binary buffering.
 * Avoids third-party POP3 deps with outdated transitive packages.
 */
export class Pop3Client {
  constructor({ maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = null;
    this.closed = false;
    this.maxMessageBytes = maxMessageBytes;
  }

  connect({ host, port, secure = true, rejectUnauthorized = true, timeoutMs = 60_000 }) {
    return new Promise((resolve, reject) => {
      const onConnect = () => {
        /* wait for +OK greeting via readResponse */
      };

      const sock = secure
        ? tls.connect({ host, port, rejectUnauthorized, servername: host }, onConnect)
        : net.connect({ host, port }, onConnect);

      this.socket = sock;
      // Keep raw binary chunks so 8-bit bodies/headers are never corrupted by UTF-8 decoding.
      sock.setTimeout(timeoutMs);

      sock.on('data', (chunk) => this.#onData(chunk));
      sock.on('error', (err) => {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(err);
        } else {
          reject(err);
        }
      });
      sock.on('timeout', () => {
        sock.destroy(new Error('POP3 socket timeout'));
      });
      sock.on('close', () => {
        this.closed = true;
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(new Error('POP3 connection closed'));
        }
      });

      this.#readLineResponse()
        .then((greeting) => {
          if (!greeting.ok) reject(new Error(`POP3 greeting failed: ${greeting.text}`));
          else resolve(greeting);
        })
        .catch(reject);
    });
  }

  async login(user, pass) {
    const u = String(user ?? '');
    const p = String(pass ?? '');
    if (CONTROL_CHARS_RE.test(u) || CONTROL_CHARS_RE.test(p)) {
      throw new Error('Invalid characters in POP3 credentials');
    }
    await this.command(`USER ${u}`);
    await this.command(`PASS ${p}`);
  }

  /**
   * @returns {Promise<Array<{num: number, uid: string}>>}
   */
  async uidl() {
    const res = await this.command('UIDL', { multiline: true });
    const items = [];
    for (const lineBuf of res.lines) {
      const line = lineBuf.toString('latin1').trim();
      const m = /^(\d+)\s+(\S+)/.exec(line);
      if (m) items.push({ num: Number(m[1]), uid: m[2] });
    }
    return items;
  }

  /**
   * @returns {Promise<Buffer>}
   */
  async retr(num) {
    const res = await this.command(`RETR ${num}`, {
      multiline: true,
      maxBytes: this.maxMessageBytes,
    });
    // POP3 dot-stuffing: lines starting with ".." become "."
    const parts = [];
    for (let i = 0; i < res.lines.length; i++) {
      if (i > 0) parts.push(CRLF);
      const lineBuf = res.lines[i];
      if (lineBuf.length >= 2 && lineBuf[0] === 0x2e && lineBuf[1] === 0x2e) {
        parts.push(lineBuf.subarray(1));
      } else {
        parts.push(lineBuf);
      }
    }
    return Buffer.concat(parts);
  }

  async dele(num) {
    await this.command(`DELE ${num}`);
  }

  async rset() {
    await this.command('RSET');
  }

  async quit() {
    try {
      if (!this.closed && this.socket) {
        await this.command('QUIT');
      }
    } catch {
      /* ignore */
    }
    this.#destroy();
  }

  /**
   * @param {string} cmd
   * @param {{multiline?: boolean, maxBytes?: number}} opts
   */
  command(cmd, opts = {}) {
    if (!this.socket || this.closed) {
      return Promise.reject(new Error('POP3 not connected'));
    }
    if (this.pending) {
      return Promise.reject(new Error('POP3 command already in flight'));
    }
    if (CONTROL_CHARS_RE.test(cmd)) {
      return Promise.reject(new Error('Invalid control characters in POP3 command'));
    }

    return new Promise((resolve, reject) => {
      this.pending = {
        multiline: Boolean(opts.multiline),
        maxBytes: opts.maxBytes ?? this.maxMessageBytes,
        totalBytes: 0,
        lines: [],
        resolve,
        reject,
        mode: 'status',
      };
      this.socket.write(`${cmd}\r\n`);
    });
  }

  #onData(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'latin1');
    this.buffer = this.buffer.length === 0 ? buf : Buffer.concat([this.buffer, buf]);
    this.#pump();
  }

  #readNextLine() {
    const idx = this.buffer.indexOf(0x0a);
    if (idx === -1) return null;
    const end = idx > 0 && this.buffer[idx - 1] === 0x0d ? idx - 1 : idx;
    const line = this.buffer.subarray(0, end);
    this.buffer = this.buffer.subarray(idx + 1);
    return line;
  }

  #failPending(err) {
    const p = this.pending;
    this.pending = null;
    if (p) p.reject(err);
  }

  #pump() {
    if (!this.pending) return;

    if (this.pending.mode === 'status') {
      const lineBuf = this.#readNextLine();
      if (lineBuf === null) return;
      const line = lineBuf.toString('latin1');
      const ok = line.startsWith('+OK');
      const text = line.replace(/^\+OK\s?/, '').replace(/^-ERR\s?/, '');
      if (!ok) {
        this.#failPending(new Error(text || line));
        return;
      }
      if (!this.pending.multiline) {
        const p = this.pending;
        this.pending = null;
        p.resolve({ ok: true, text, lines: [] });
        return;
      }
      this.pending.mode = 'body';
      this.#pump();
      return;
    }

    // multiline body until lone "."
    while (this.pending) {
      const lineBuf = this.#readNextLine();
      if (lineBuf === null) {
        if (this.pending.totalBytes + this.buffer.length > this.pending.maxBytes) {
          const err = new Error(
            `POP3 message exceeds maxMessageBytes (${this.pending.maxBytes})`,
          );
          this.#failPending(err);
          this.#destroy();
        }
        return;
      }
      if (lineBuf.length === 1 && lineBuf[0] === 0x2e) {
        const p = this.pending;
        this.pending = null;
        p.resolve({ ok: true, text: '', lines: p.lines });
        return;
      }
      this.pending.totalBytes += lineBuf.length + 2;
      if (this.pending.totalBytes > this.pending.maxBytes) {
        const err = new Error(
          `POP3 message exceeds maxMessageBytes (${this.pending.maxBytes})`,
        );
        this.#failPending(err);
        this.#destroy();
        return;
      }
      // Copy slice so subsequent buffer compaction cannot retain giant slabs
      this.pending.lines.push(Buffer.from(lineBuf));
    }
  }

  #readLineResponse() {
    return new Promise((resolve, reject) => {
      this.pending = {
        multiline: false,
        maxBytes: this.maxMessageBytes,
        totalBytes: 0,
        lines: [],
        mode: 'status',
        resolve,
        reject,
      };
      // greeting already arriving via data events
      this.#pump();
    });
  }

  #destroy() {
    try {
      this.socket?.destroy();
    } catch {
      /* ignore */
    }
    this.closed = true;
  }
}

/**
 * Fetch new POP3 messages (deduped by UIDL at job layer + Message-ID).
 */
export async function fetchPop3Messages(source, state, options = {}) {
  const max = options.maxMessagesPerRun ?? 100;
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
  const port = source.port || (source.secure === false ? 110 : 995);
  const secure = source.secure !== false;

  if (!secure) {
    log.warn(
      `[pop3] Connecting to ${source.host}:${port} without TLS (credentials will be sent in cleartext)`,
    );
  }

  const client = new Pop3Client({ maxMessageBytes });
  await client.connect({
    host: source.host,
    port,
    secure,
    rejectUnauthorized: source.rejectUnauthorized !== false,
  });

  try {
    await client.login(source.user, source.password);
    log.debug(`[pop3] Logged in to ${source.host} as ${source.user}`);

    let items = [];
    try {
      items = await client.uidl();
    } catch (err) {
      log.warn(`[pop3] UIDL failed (${err.message}); cannot safely resume — skipping run`);
      return {
        messages: [],
        updateState: () => {},
        async afterImport() {},
        async rollback() {},
        async close() {
          await client.quit();
        },
        client,
      };
    }

    items.sort((a, b) => a.num - b.num);
    const pending = items.filter((e) => !state.hasPop3Uid(e.uid));
    const toFetch = pending.length > max ? pending.slice(-max) : pending;

    if (pending.length > max) {
      log.info(`[pop3] ${pending.length} new messages; processing newest ${max} this run`);
    }

    const messages = [];
    for (const item of toFetch) {
      try {
        const raw = await client.retr(item.num);
        const { messageId, subject } = parseBasicHeaders(raw);
        messages.push({
          uid: item.uid,
          msgNumber: item.num,
          raw,
          messageId,
          subject,
        });
      } catch (err) {
        log.warn(`[pop3] Failed to RETR ${item.num}: ${err.message}`);
      }
    }

    return {
      messages,
      updateState: () => {},
      async afterImport(msg, opts) {
        if (opts.deleteAfterImport) {
          await client.dele(msg.msgNumber);
        }
      },
      async rollback() {
        try {
          if (!client.closed && client.socket) {
            await client.rset();
          }
        } catch {
          /* ignore */
        }
      },
      async close() {
        await client.quit();
      },
      client,
    };
  } catch (err) {
    try {
      await client.quit();
    } catch {
      /* ignore */
    }
    throw err;
  }
}
