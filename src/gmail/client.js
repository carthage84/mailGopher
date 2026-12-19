import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { log } from '../logger.js';

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.insert',
  'https://www.googleapis.com/auth/gmail.labels',
];

export { SCOPES };

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND']);
const RETRYABLE_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded']);

function getHttpStatus(err) {
  return err?.code ?? err?.status ?? err?.response?.status ?? null;
}

function getErrorReasons(err) {
  const reasons = [];
  const errors = err?.errors || err?.response?.data?.error?.errors;
  if (Array.isArray(errors)) {
    for (const e of errors) {
      if (e?.reason) reasons.push(e.reason);
    }
  }
  return reasons;
}

function isRetryableError(err) {
  const status = Number(getHttpStatus(err));
  if (RETRYABLE_STATUS_CODES.has(status)) return true;
  if (status === 403 && getErrorReasons(err).some((r) => RETRYABLE_REASONS.has(r))) {
    return true;
  }
  const netCode = err?.code || err?.cause?.code;
  if (typeof netCode === 'string' && RETRYABLE_NETWORK_CODES.has(netCode)) return true;
  return false;
}

function isInvalidLabelError(err) {
  const status = Number(getHttpStatus(err));
  if (status !== 400) return false;
  const msg = String(err?.message || err?.response?.data?.error?.message || '').toLowerCase();
  return msg.includes('label');
}

function getRetryAfterMs(err) {
  const headers = err?.response?.headers;
  if (!headers) return null;
  const raw =
    typeof headers.get === 'function'
      ? headers.get('retry-after')
      : headers['retry-after'] ?? headers['Retry-After'];
  if (raw == null) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return null;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry helper with truncated exponential backoff + jitter and Retry-After support.
 */
export async function withRetry(
  fn,
  { maxAttempts = 5, baseDelayMs = 500, maxDelayMs = 30_000, sleep = defaultSleep } = {},
) {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryableError(err)) {
        throw err;
      }
      const retryAfterMs = getRetryAfterMs(err);
      const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs =
        retryAfterMs !== null ? Math.min(maxDelayMs, retryAfterMs) : backoff * (0.5 + Math.random() * 0.5);
      log.warn(
        `[gmail] Transient error (${getHttpStatus(err) || err.code || err.message}); retrying attempt ${attempt + 1}/${maxAttempts} in ${Math.round(delayMs)}ms`,
      );
      await sleep(delayMs);
    }
  }
}

export function createOAuthClient(account) {
  const oauth2 = new google.auth.OAuth2(
    account.clientId,
    account.clientSecret,
    account.redirectUri || 'http://127.0.0.1:53682/oauth2callback',
  );
  if (account.refreshToken) {
    oauth2.setCredentials({ refresh_token: account.refreshToken });
  }
  return oauth2;
}

export class GmailDestination {
  /**
   * @param {string} accountKey
   * @param {object} accountConfig
   * @param {{ gmail?: object, sleep?: Function, maxRetries?: number }} [deps]
   */
  constructor(accountKey, accountConfig, deps = {}) {
    this.accountKey = accountKey;
    this.accountConfig = accountConfig;
    this.auth = deps.gmail ? null : createOAuthClient(accountConfig);
    this.gmail = deps.gmail || google.gmail({ version: 'v1', auth: this.auth });
    this.sleep = deps.sleep || defaultSleep;
    this.maxAttempts = deps.maxRetries ?? 5;
    this.labelCache = new Map(); // name -> id
  }

  ensureConfigured() {
    if (!this.accountConfig.refreshToken) {
      throw new Error(
        `Gmail account "${this.accountKey}" has no refreshToken. Run: npm run auth -- --account ${this.accountKey}`,
      );
    }
  }

  #retryOpts() {
    return { maxAttempts: this.maxAttempts, sleep: this.sleep };
  }

  /**
   * Ensure labels exist (create missing ones) and return label IDs.
   * Supports nested-looking names like "Imported/Yahoo" as a single label name.
   */
  async resolveLabelIds(labelNames = []) {
    if (!labelNames.length) return [];

    if (this.labelCache.size === 0) {
      await this.refreshLabelCache();
    }

    const ids = [];
    for (const name of labelNames) {
      const key = name.trim();
      if (!key) continue;
      if (this.labelCache.has(key)) {
        ids.push(this.labelCache.get(key));
        continue;
      }
      const created = await this.createLabel(key);
      ids.push(created);
    }
    return ids;
  }

  async refreshLabelCache() {
    const res = await withRetry(
      () => this.gmail.users.labels.list({ userId: 'me' }),
      this.#retryOpts(),
    );
    this.labelCache.clear();
    for (const label of res.data.labels || []) {
      if (label.name && label.id) {
        this.labelCache.set(label.name, label.id);
      }
    }
  }

  async createLabel(name) {
    log.info(`[gmail:${this.accountKey}] Creating label "${name}"`);
    const res = await withRetry(
      () =>
        this.gmail.users.labels.create({
          userId: 'me',
          requestBody: {
            name,
            labelListVisibility: 'labelShow',
            messageListVisibility: 'show',
          },
        }),
      this.#retryOpts(),
    );
    const id = res.data.id;
    this.labelCache.set(name, id);
    return id;
  }

  /**
   * Insert or import a raw RFC822 message into Gmail via multipart media upload.
   * @param {Buffer|string} rawMessage - full MIME message
   * @param {string[]} labelNames
   * @param {{ mode?: 'insert' | 'import', neverMarkSpam?: boolean, processForCalendar?: boolean }} [opts]
   * @returns {Promise<{id: string, threadId: string}>}
   */
  async insertRaw(rawMessage, labelNames = [], opts = {}) {
    this.ensureConfigured();
    const mode = opts.mode === 'import' ? 'import' : 'insert';
    const buf = Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage, 'utf8');

    const sendWithLabels = async (labelIds) => {
      const requestBody = labelIds.length ? { labelIds } : {};
      const params = {
        userId: 'me',
        requestBody,
        media: {
          mimeType: 'message/rfc822',
          // Must construct a fresh Readable per attempt because googleapis-common pipes media.body.
          body: Readable.from([buf]),
        },
        internalDateSource: 'dateHeader',
      };
      if (mode === 'import') {
        if (typeof opts.neverMarkSpam === 'boolean') params.neverMarkSpam = opts.neverMarkSpam;
        if (typeof opts.processForCalendar === 'boolean') {
          params.processForCalendar = opts.processForCalendar;
        }
        return this.gmail.users.messages.import(params);
      }
      return this.gmail.users.messages.insert(params);
    };

    let labelIds = await this.resolveLabelIds(labelNames);
    try {
      const res = await withRetry(() => sendWithLabels(labelIds), this.#retryOpts());
      return { id: res.data.id, threadId: res.data.threadId };
    } catch (err) {
      if (labelNames.length > 0 && isInvalidLabelError(err)) {
        log.warn(
          `[gmail:${this.accountKey}] Label error (${err.message}); refreshing label cache and retrying once`,
        );
        this.labelCache.clear();
        labelIds = await this.resolveLabelIds(labelNames);
        const res = await withRetry(() => sendWithLabels(labelIds), this.#retryOpts());
        return { id: res.data.id, threadId: res.data.threadId };
      }
      throw err;
    }
  }
}

/**
 * Build a map of accountKey -> GmailDestination
 */
export function createGmailClients(gmailAccounts) {
  const map = new Map();
  for (const [key, cfg] of Object.entries(gmailAccounts || {})) {
    map.set(key, new GmailDestination(key, cfg));
  }
  return map;
}
