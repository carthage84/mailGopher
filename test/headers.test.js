import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseBasicHeaders, decodeMimeWords } from '../src/utils/headers.js';

describe('parseBasicHeaders', () => {
  it('extracts Message-ID and Subject from CRLF headers', () => {
    const raw = Buffer.from(
      [
        'From: sender@example.com',
        'Message-ID: <abc-123@example.com>',
        'Subject: Hello world',
        '',
        'Body text with Message-ID: <fake@evil.example>',
        'Subject: Fake subject',
      ].join('\r\n'),
      'utf8',
    );
    assert.deepEqual(parseBasicHeaders(raw), {
      messageId: '<abc-123@example.com>',
      subject: 'Hello world',
    });
  });

  it('supports LF line endings and case-insensitive header names', () => {
    const raw = 'message-id: <lf@example.com>\nsubject: Plain LF\n\nBody';
    assert.deepEqual(parseBasicHeaders(raw), {
      messageId: '<lf@example.com>',
      subject: 'Plain LF',
    });
  });

  it('unfolds multi-line Subject and Message-ID headers', () => {
    const raw = [
      'Subject: Part one',
      ' part two',
      '\tpart three',
      'Message-ID:',
      ' <folded-id@example.com>',
      '',
      'Body',
    ].join('\r\n');
    assert.deepEqual(parseBasicHeaders(raw), {
      messageId: '<folded-id@example.com>',
      subject: 'Part one part two part three',
    });
  });

  it('decodes RFC 2047 UTF-8 Base64 and Quoted-Printable Polish subjects', () => {
    const b64 = Buffer.from('Zażółć gęślą jaźń', 'utf8').toString('base64');
    assert.equal(decodeMimeWords(`=?UTF-8?B?${b64}?=`), 'Zażółć gęślą jaźń');

    const qp = '=?utf-8?Q?Faktura_nr_1/2026_=E2=80=94_op=C5=82acona?=';
    assert.equal(decodeMimeWords(qp), 'Faktura nr 1/2026 — opłacona');
  });

  it('decodes adjacent encoded words and ISO-8859-2 / windows-1250 charsets', () => {
    // "ć" in ISO-8859-2 is 0xE6, "ł" is 0xB3
    const iso = '=?ISO-8859-2?Q?Wiadomo=B6=E6?= =?windows-1250?Q?_testowa_z_=B3?=';
    // Note: 0xB6 in ISO-8859-2 is "ś", 0xE6 is "ć", 0xB3 in win-1250 is "ł"
    assert.equal(decodeMimeWords(iso), 'Wiadomość testowa z ł');
  });

  it('returns nulls for missing headers or empty input', () => {
    assert.deepEqual(parseBasicHeaders(''), { messageId: null, subject: null });
    assert.deepEqual(parseBasicHeaders(Buffer.alloc(0)), { messageId: null, subject: null });
    assert.deepEqual(parseBasicHeaders('From: a@b.com\r\n\r\nBody only'), {
      messageId: null,
      subject: null,
    });
  });

  it('respects maxHeaderBytes cap and ignores headers past the cap', () => {
    const padding = 'X-Pad: ' + 'a'.repeat(200) + '\r\n';
    const raw = Buffer.from(padding + 'Message-ID: <late@example.com>\r\n\r\nBody', 'utf8');
    assert.deepEqual(parseBasicHeaders(raw, { maxHeaderBytes: 64 }), {
      messageId: null,
      subject: null,
    });
  });
});
