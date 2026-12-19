import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { escapeHtml, writeConfigRefreshTokenRef, parseArgs as parseAuthArgs } from '../src/cli/auth.js';
import { parseArgs as parseMainArgs } from '../src/index.js';
import { loadConfig } from '../src/config.js';

describe('auth & config security', () => {
  const dirs = [];
  function makeTmpDir() {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-auth-'));
    dirs.push(d);
    return d;
  }

  after(() => {
    for (const d of dirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('escapeHtml neutralizes XSS characters', () => {
    assert.equal(
      escapeHtml(`<script>alert("x&y'z")</script>`),
      '&lt;script&gt;alert(&quot;x&amp;y&#39;z&quot;)&lt;/script&gt;',
    );
  });

  it('writeConfigRefreshTokenRef updates only the target account and preserves comments', () => {
    const dir = makeTmpDir();
    const cfg = path.join(dir, 'config.yaml');
    const initial = [
      '# Top comment',
      'gmailAccounts:',
      '  first:',
      '    email: first@gmail.com',
      '    clientId: id-1',
      '    clientSecret: "file:./s1"',
      '    # no refreshToken yet',
      '  second:',
      '    email: second@gmail.com',
      '    clientId: id-2',
      '    clientSecret: "file:./s2"',
      '    refreshToken: "file:./secrets/second.rt"',
      '',
    ].join('\n');
    fs.writeFileSync(cfg, initial, 'utf8');

    writeConfigRefreshTokenRef(cfg, 'first', 'file:./secrets/first.rt');

    const updatedRaw = fs.readFileSync(cfg, 'utf8');
    assert.match(updatedRaw, /# Top comment/);
    assert.match(updatedRaw, /# no refreshToken yet/);

    const parsed = YAML.parse(updatedRaw);
    assert.equal(parsed.gmailAccounts.first.refreshToken, 'file:./secrets/first.rt');
    assert.equal(parsed.gmailAccounts.second.refreshToken, 'file:./secrets/second.rt');
  });

  it('loadConfig with onlyJobs validates previously disabled jobs', () => {
    const dir = makeTmpDir();
    const secretFile = path.join(dir, 'secret');
    fs.writeFileSync(secretFile, 'top-secret\n', 'utf8');

    const cfg = path.join(dir, 'config.yaml');
    fs.writeFileSync(
      cfg,
      YAML.stringify({
        gmailAccounts: {
          personal: {
            email: 'me@gmail.com',
            clientId: 'id-1',
            clientSecret: `file:${secretFile}`,
            refreshToken: `file:${secretFile}`,
          },
        },
        jobs: [
          {
            id: 'missing-pw',
            enabled: false,
            source: { protocol: 'imap', host: 'imap.example.com', user: 'u' },
            destination: { gmailAccount: 'personal' },
          },
          {
            id: 'bad-mode',
            enabled: false,
            source: {
              protocol: 'imap',
              host: 'imap.example.com',
              user: 'u',
              password: `file:${secretFile}`,
            },
            destination: { gmailAccount: 'personal', mode: 'bogus' },
          },
        ],
      }),
      'utf8',
    );

    assert.throws(() => loadConfig(cfg, { onlyJobs: ['missing-pw'] }), /source\.password is required/);
    assert.throws(() => loadConfig(cfg, { onlyJobs: ['bad-mode'] }), /destination\.mode must be/);
  });

  it('parseArgs rejects options missing their argument', () => {
    assert.throws(() => parseMainArgs(['--config']), /requires a file path/);
    assert.throws(() => parseMainArgs(['--job', '--once']), /requires a job id/);
    assert.throws(() => parseAuthArgs(['--account']), /requires an account name/);
  });
});
