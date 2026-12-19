#!/usr/bin/env node
/**
 * One-time OAuth helper: open browser, capture refresh token, write to a secret file.
 *
 * Usage:
 *   node src/cli/auth.js --account personal
 *   node src/cli/auth.js --account personal --out /etc/mailgopher/personal.refresh
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { URL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import open from 'open';
import YAML from 'yaml';
import { resolveConfigPath } from '../config.js';
import { createOAuthClient, SCOPES } from '../gmail/client.js';
import { log, setLogLevel } from '../logger.js';
import { isSecretRef, resolveSecretValue } from '../credentials/resolve.js';

const REDIRECT_PORT = 53682;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/oauth2callback`;
const DEFAULT_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return ch;
    }
  });
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function parseArgs(argv) {
  const out = { account: null, config: null, out: null, write: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--account' || a === '-a') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error(`Option ${a} requires an account name argument`);
      }
      out.account = next;
    } else if (a === '--config' || a === '-c') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error(`Option ${a} requires a file path argument`);
      }
      out.config = next;
    } else if (a === '--out' || a === '-o') {
      const next = argv[++i];
      if (!next || next.startsWith('-')) {
        throw new Error(`Option ${a} requires an output path argument`);
      }
      out.out = next;
    } else if (a === '--no-write') {
      out.write = false;
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    }
  }
  return out;
}

function usage() {
  console.log(`MailGopher Gmail OAuth

Usage:
  npm run auth -- --account <name>
  npm run auth -- --account personal --out /etc/mailgopher/personal.refresh

Prerequisites:
  1. Google Cloud project + Gmail API + OAuth client
     (Desktop, or Web with redirect ${REDIRECT_URI})
  2. clientSecret available via file: or env: in config.yaml
  3. After auth, point refreshToken at the written file:

       refreshToken: "file:./secrets/gmail.personal.refreshToken"

The token is written to a mode-0600 file (not into config.yaml).
`);
}

export async function waitForCode({
  expectedState,
  port = REDIRECT_PORT,
  timeoutMs = DEFAULT_CALLBACK_TIMEOUT_MS,
} = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      server.close();
      fn(value);
    };

    const server = http.createServer((req, res) => {
      try {
        const u = new URL(req.url, `http://127.0.0.1:${port}`);
        if (u.pathname !== '/oauth2callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }
        const err = u.searchParams.get('error');
        if (err) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<h1>Auth failed</h1><p>${escapeHtml(err)}</p>`);
          finish(reject, new Error(err));
          return;
        }
        const returnedState = u.searchParams.get('state');
        if (!expectedState || !constantTimeEquals(returnedState, expectedState)) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Auth failed</h1><p>Invalid or missing state parameter.</p>');
          finish(reject, new Error('OAuth state mismatch (possible CSRF)'));
          return;
        }
        const code = u.searchParams.get('code');
        if (!code) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<h1>Auth failed</h1><p>Missing authorization code.</p>');
          finish(reject, new Error('Missing OAuth authorization code'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          '<h1>MailGopher authorized</h1><p>You can close this tab and return to the terminal.</p>',
        );
        finish(resolve, code);
      } catch (e) {
        finish(reject, e);
      }
    });

    timer = setTimeout(() => {
      finish(reject, new Error('OAuth callback timed out'));
    }, timeoutMs);

    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      log.info(`Listening for OAuth callback on http://127.0.0.1:${actualPort}/oauth2callback`);
    });
    server.on('error', (err) => finish(reject, err));
  });
}

function loadRawConfig(configPath) {
  const raw = fs.readFileSync(configPath, 'utf8');
  return configPath.endsWith('.json') ? JSON.parse(raw) : YAML.parse(raw);
}

function writeAtomic(filePath, content, mode) {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  fs.renameSync(tmp, filePath);
  if (mode !== undefined) {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      /* windows */
    }
  }
}

function writeSecretFile(filePath, value) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeAtomic(filePath, value, 0o600);
}

export function writeConfigRefreshTokenRef(configPath, accountKey, fileRef) {
  const raw = fs.readFileSync(configPath, 'utf8');

  if (configPath.endsWith('.json')) {
    const data = JSON.parse(raw);
    if (!data.gmailAccounts?.[accountKey]) {
      throw new Error(`Account ${accountKey} not found in config`);
    }
    data.gmailAccounts[accountKey].refreshToken = fileRef;
    writeAtomic(configPath, JSON.stringify(data, null, 2));
    return;
  }

  const doc = YAML.parseDocument(raw);
  if (doc.errors.length > 0) {
    throw doc.errors[0];
  }
  if (!doc.hasIn(['gmailAccounts', accountKey])) {
    throw new Error(`Account ${accountKey} not found in config`);
  }
  doc.setIn(['gmailAccounts', accountKey, 'refreshToken'], fileRef);
  writeAtomic(configPath, doc.toString());
}

async function main() {
  setLogLevel('info');
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.account) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  const configPath = resolveConfigPath(args.config);
  if (!fs.existsSync(configPath)) {
    console.error(`Config not found: ${configPath}`);
    process.exit(1);
  }

  const config = loadRawConfig(configPath);
  const account = config.gmailAccounts?.[args.account];
  if (!account) {
    console.error(
      `Unknown account "${args.account}". Defined: ${Object.keys(config.gmailAccounts || {}).join(', ') || '(none)'}`,
    );
    process.exit(1);
  }
  if (!account.clientId) {
    console.error(`gmailAccounts.${args.account} needs clientId`);
    process.exit(1);
  }

  const baseDir = path.dirname(configPath);
  const allowPlaintext = config.settings?.allowPlaintextSecrets === true;
  let clientId = account.clientId;
  if (isSecretRef(clientId)) {
    clientId = resolveSecretValue(clientId, { baseDir });
  }
  let clientSecret = account.clientSecret;
  if (isSecretRef(clientSecret)) {
    clientSecret = resolveSecretValue(clientSecret, { baseDir });
  } else if (clientSecret && !allowPlaintext) {
    console.error(
      `gmailAccounts.${args.account}.clientSecret is plaintext in config. Use "file:..." or "env:..." (or set settings.allowPlaintextSecrets: true).`,
    );
    process.exit(1);
  }
  if (!clientSecret) {
    console.error(`gmailAccounts.${args.account}.clientSecret is empty`);
    process.exit(1);
  }

  const oauth2 = createOAuthClient({
    ...account,
    clientId,
    clientSecret,
    redirectUri: REDIRECT_URI,
  });
  const state = crypto.randomBytes(24).toString('hex');
  const { codeVerifier, codeChallenge } = await oauth2.generateCodeVerifierAsync();
  const authUrl = oauth2.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  log.info(`Authorize Gmail access for account "${args.account}" (${account.email || 'unknown'})`);
  log.info('Opening browser…');
  await open(authUrl);
  console.log('\nIf the browser did not open, visit:\n', authUrl, '\n');

  const code = await waitForCode({ expectedState: state });
  const { tokens } = await oauth2.getToken({ code, codeVerifier });
  if (!tokens.refresh_token) {
    console.error(
      'No refresh_token returned. Revoke prior grants at https://myaccount.google.com/permissions and try again.',
    );
    process.exit(1);
  }

  if (!args.write) {
    console.log('\n=== Refresh token (--no-write) ===\n');
    console.log(tokens.refresh_token);
    console.log('\nWrite it to a chmod 600 file and set refreshToken: "file:…"\n');
    return;
  }

  const stateDir = config.settings?.stateDir || './data';
  const defaultOut = path.resolve(baseDir, stateDir, 'secrets', `gmail.${args.account}.refreshToken`);
  const outPath = path.resolve(args.out || defaultOut);
  writeSecretFile(outPath, tokens.refresh_token);

  // Prefer path relative to config dir when possible
  let rel = path.relative(baseDir, outPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    rel = outPath;
  } else {
    rel = rel.split(path.sep).join('/'); // portable in yaml
  }
  const fileRef = `file:${rel.startsWith('/') || /^[A-Za-z]:/.test(rel) ? rel : `./${rel}`}`;

  writeConfigRefreshTokenRef(configPath, args.account, fileRef);
  log.info(`Wrote refresh token to ${outPath} (mode 0600)`);
  log.info(`Config refreshToken → ${fileRef}`);
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
