const DEFAULT_MAX_HEADER_BYTES = 256 * 1024;

const CHARSET_ALIASES = {
  utf8: 'utf-8',
  latin1: 'iso-8859-1',
  latin2: 'iso-8859-2',
  cp1250: 'windows-1250',
  cp1251: 'windows-1251',
  cp1252: 'windows-1252',
  ascii: 'utf-8',
  'us-ascii': 'utf-8',
};

const ENCODED_WORD_RE = /=\?([^?\s]+)\?([BbQq])\?([^?\s]*)\?=/g;
const ADJACENT_ENCODED_WORDS_RE = /(\?=)[ \t\r\n]+(=\?)/g;

function normalizeCharset(charset) {
  const lower = String(charset || 'utf-8').trim().toLowerCase();
  return CHARSET_ALIASES[lower] || lower;
}

function decodeBytes(bytes, charset) {
  const normalized = normalizeCharset(charset);
  try {
    return new TextDecoder(normalized, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

function decodeQuotedPrintableBytes(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '_') {
      out.push(0x20);
    } else if (
      ch === '=' &&
      i + 2 < text.length &&
      /^[0-9A-Fa-f]{2}$/.test(text.slice(i + 1, i + 3))
    ) {
      out.push(parseInt(text.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(text.charCodeAt(i) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/**
 * Decode RFC 2047 encoded words (e.g. =?UTF-8?Q?...?= or =?ISO-8859-2?B?...?=).
 */
export function decodeMimeWords(value) {
  if (typeof value !== 'string' || !value.includes('=?')) return value;

  // Collapse linear whitespace strictly between adjacent encoded words (RFC 2047 §6.2)
  let collapsed = value;
  let prev;
  do {
    prev = collapsed;
    collapsed = collapsed.replace(ADJACENT_ENCODED_WORDS_RE, '$1$2');
  } while (collapsed !== prev);

  return collapsed.replace(ENCODED_WORD_RE, (full, charset, encoding, text) => {
    try {
      const enc = encoding.toUpperCase();
      if (enc === 'B') {
        const bytes = Buffer.from(text, 'base64');
        return decodeBytes(bytes, charset);
      }
      if (enc === 'Q') {
        const bytes = decodeQuotedPrintableBytes(text);
        return decodeBytes(bytes, charset);
      }
      return full;
    } catch {
      return full;
    }
  });
}

function sliceHeaderBlock(raw, maxHeaderBytes) {
  if (!raw) return '';

  if (Buffer.isBuffer(raw)) {
    const limit = Math.min(raw.length, maxHeaderBytes);
    const view = raw.subarray(0, limit);
    const crlfEnd = view.indexOf('\r\n\r\n');
    const lfEnd = view.indexOf('\n\n');
    let end = limit;
    if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)) {
      end = crlfEnd;
    } else if (lfEnd !== -1) {
      end = lfEnd;
    }
    return view.subarray(0, end).toString('latin1');
  }

  const str = String(raw);
  const limit = Math.min(str.length, maxHeaderBytes);
  const view = str.slice(0, limit);
  const crlfEnd = view.indexOf('\r\n\r\n');
  const lfEnd = view.indexOf('\n\n');
  if (crlfEnd !== -1 && (lfEnd === -1 || crlfEnd <= lfEnd)) {
    return view.slice(0, crlfEnd);
  }
  if (lfEnd !== -1) {
    return view.slice(0, lfEnd);
  }
  return view;
}

/**
 * Lightweight RFC 5322 header parser that inspects only the header block
 * (bounded by maxHeaderBytes) and extracts Message-ID and Subject.
 *
 * @param {Buffer|string} raw
 * @param {{ maxHeaderBytes?: number }} [opts]
 * @returns {{ messageId: string | null, subject: string | null }}
 */
export function parseBasicHeaders(raw, opts = {}) {
  const maxHeaderBytes = opts.maxHeaderBytes ?? DEFAULT_MAX_HEADER_BYTES;
  const headerBlock = sliceHeaderBlock(raw, maxHeaderBytes);
  if (!headerBlock) {
    return { messageId: null, subject: null };
  }

  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  const lines = unfolded.split(/\r?\n/);

  let messageId = null;
  let subject = null;

  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!val) continue;

    if (name === 'message-id' && messageId === null) {
      messageId = val;
    } else if (name === 'subject' && subject === null) {
      subject = decodeMimeWords(val);
    }

    if (messageId !== null && subject !== null) break;
  }

  return { messageId, subject };
}
