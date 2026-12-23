// Everything the review writes down is derived from session text, which can
// hold a secret a command printed or a person pasted. Masking happens at the one
// writer every output file goes through (lib/writer.mjs), so a new field or a
// new file cannot skip it: text is passed through redact(), a JSON value through
// maskDeep() (keys included) and then stringified. excerpt() also masks before it
// truncates, so a cut cannot leave half a secret.
// The report stays under docs/tmp/ (gitignored); this is the second guard.
//
// Masking is by shape and by name, so it errs towards hiding. It is not a proof:
// a secret with neither a recognisable shape nor a telling name beside it passes.
// A bare UUID is one: session and agent ids are UUIDs and the report's references
// need them, so they are left alone.

const KEY_WORDS =
  'password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential|authorization|auth|dsn|cookie|session[_-]?id';
const KEY_RE = new RegExp(KEY_WORDS, 'i');
// NAME=value / NAME: value where NAME contains one of these.
const NAME_WORDS =
  '(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|DSN|COOKIE|AUTH)';
const FLAG_WORDS =
  '(?:token|password|passwd|passphrase|secret|api-?key|access-?key|private-?key|secret-?key|client-?secret|auth|authorization|credentials?|bearer)';
// Tools whose subcommand sets a secret from standard input.
const SECRET_SETTERS =
  '(?:npx\\s+)?(?:gh\\s+secret\\s+set|vercel\\s+env\\s+add|railway\\s+variables?\\s+set|wrangler\\s+secret\\s+put)';

const PATTERNS = [
  // PEM blocks, whole or cut off before the END line
  [/-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g, '<pem>'],
  // two or more consecutive lines of base64: a PEM body without its header
  [
    /(?:^|\n)(?:[A-Za-z0-9+/]{60,}={0,2}[ \t]*(?:\r?\n|$)){2,}/g,
    '\n<pem-body>\n',
  ],
  // URLs that carry credentials: user:pass@, bare key@ (Sentry DSN), webhooks
  [
    /\b(?:postgres(?:ql)?|redis|rediss|mongodb(?:\+srv)?|amqp|mysql):\/\/[^\s'"`]+/gi,
    '<url-with-credentials>',
  ],
  [
    /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:'"`]+:[^\s/@'"`]+@[^\s'"`]+/gi,
    '<url-with-credentials>',
  ],
  [/\bhttps?:\/\/[A-Za-z0-9]{16,}(?::[A-Za-z0-9]*)?@[^\s'"`]+/g, '<dsn>'],
  [
    /\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]+/g,
    '<slack-webhook>',
  ],
  [
    /\bhttps:\/\/(?:discord(?:app)?\.com)\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+/g,
    '<discord-webhook>',
  ],
  // HTTP headers: the whole value, whatever the scheme
  [
    /\b((?:Proxy-)?Authorization|x-api-key|x-auth-token|api-key|Cookie|Set-Cookie)(\s*[:=]\s*)[^\r\n'"`]+/gi,
    '$1$2<redacted>',
  ],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/g, '$1 <token>'],
  // flags: --token X, --token=X, --password X
  [
    new RegExp(
      `(--${FLAG_WORDS}(?:=|\\s+))(?!-)(?:"[^"]*"|'[^']*'|[^\\s\\x60]+)`,
      'gi',
    ),
    '$1<redacted>',
  ],
  // curl -u user:pass, --user user:pass
  [/(\s(?:-u|--user|--proxy-user)(?:=|\s+))[^\s:'"]+:[^\s`]+/g, '$1<redacted>'],
  // sshpass -p PASSWORD. Scoped to sshpass: a bare "-p X" is mkdir -p, ssh -p 22, tsc -p, docker -p everywhere.
  [
    /(\bsshpass\s+(?:-[A-Za-z]+\s+)*-p\s*)(?:"[^"]*"|'[^']*'|[^\s`]+)/g,
    '$1<redacted>',
  ],
  // mysql -pPASSWORD (no space allowed), and other attached -p<value> that look like a password
  [
    /\b((?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\b[^\n|;&]*?\s-p)(?=\S)[^\s`]+/gi,
    '$1<redacted>',
  ],
  [/(\s-p)(?=[^\s/.`]*[0-9!@#$%^&*])[^\s/.`]{4,}/g, '$1<redacted>'],
  // echo "secret" | tool --stdin, and echo/printf piped into a tool whose subcommand sets a secret
  // Both are bounded ({0,300}): unbounded, "echo" repeated along one line made every start scan to the end of the line.
  [
    /\b(echo|printf)\b([^|\n]{0,300})\|([^\n]{0,300}--stdin\b)/g,
    '$1 <redacted> |$3',
  ],
  [
    new RegExp(
      `\\b(echo|printf)\\b([^|\\n]{0,300})\\|(\\s*${SECRET_SETTERS}\\b)`,
      'g',
    ),
    '$1 <redacted> |$3',
  ],
  // tokens by prefix
  [
    /\b(?:sk|pk|rk)[-_](?:ant|live|test|proj)?[-_]?[A-Za-z0-9_-]{16,}/g,
    '<token>',
  ],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, '<token>'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '<token>'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '<token>'],
  [/\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g, '<token>'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, '<jwt>'],
  // NAME=value and NAME: value where NAME says it is a secret
  [
    new RegExp(
      `\\b([A-Za-z0-9_]*${NAME_WORDS}[A-Za-z0-9_]*)(\\s*[=:]\\s*)("[^"]*"|'[^']*'|[^\\s,;"'\\x60]+)`,
      'gi',
    ),
    '$1$2<redacted>',
  ],
  // long opaque strings: hex (32 and up), padded base64, long unbroken tokens. Paths contain "/", so they pass.
  [/\b[A-Fa-f0-9]{32,}\b/g, '<hex>'],
  [/[A-Za-z0-9+/]{32,}={1,2}/g, '<opaque>'],
  // A run followed by .jsonl is a transcript file name (a named agent's file is longer than 40 characters), and the
  // report's references need it. A function, not a lookahead, so the scan stays linear.
  [
    /\b[A-Za-z0-9_-]{40,}\b/g,
    (m, offset, whole) =>
      /^\.jsonl(?![A-Za-z0-9_])/.test(
        whole.slice(offset + m.length, offset + m.length + 7),
      )
        ? m
        : '<opaque>',
  ],
];

/** A bare 40-character AWS-style secret: mixed case and digits, may hold "/" and "+". */
function maskBareSecrets(text) {
  return text.replace(
    /(?<![A-Za-z0-9/+=_.-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_.-])/g,
    (m) =>
      /[a-z]/.test(m) && /[A-Z]/.test(m) && /[0-9]/.test(m) ? '<opaque>' : m,
  );
}

// ---- values under a secret-named key -------------------------------------------------
//
// "token": "x", 'password': 'x', "credentials": {"pass": "x"}, "secrets": ["x", 1],
// Python-repr dicts. A scalar value is masked; an object or array is masked
// scalar by scalar (strings and numbers) with its inner keys left readable. One
// forward pass over the text, no backtracking: each character is looked at a
// bounded number of times. A span whose closing bracket is missing (an excerpt or a
// capped raw input cut it off) is masked through the end of the text or up to the
// next blank line, whichever comes first; it never falls back to leaving the text
// alone. The blank line matters because the writer runs this over a whole Markdown
// file: without it one cut excerpt, whose quotes the report has turned into
// apostrophes, took every heading after it (the report's own structure) with it.
// A masked span is still a fixed point: masking it again ends at the same place.
// Brackets inside quoted strings do not end
// a span. Quotes may be plain (" ') or escaped (\" \'), the form JSON takes inside
// a shell string; see quoteAt. A plain string skips backslash escapes, so an
// escaped quote inside it does not end it.

const MAX_KEY_LENGTH = 200;
const NUMBER_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const WORD_RE = /[A-Za-z_$][\w$.-]*/y;
const KEEP_WORDS = new Set([
  'true',
  'false',
  'null',
  'None',
  'True',
  'False',
  'undefined',
]);
const MASK = '<redacted>';

/**
 * The quote token at `i`, or null. A plain quote (" or ') delimits a string; so
 * does an escaped one (\" or \'), which is how JSON looks inside a shell string:
 * curl -d "{\"api_key\": \"X\"}". A plain quote right after a backslash is the
 * second half of an escaped one and is not a token on its own.
 */
function quoteAt(text, i) {
  const ch = text[i];
  if (ch === '\\') {
    const q = text[i + 1];
    return q === '"' || q === "'"
      ? { quote: q, length: 2, escaped: true }
      : null;
  }
  if ((ch === '"' || ch === "'") && text[i - 1] !== '\\')
    return { quote: ch, length: 1, escaped: false };
  return null;
}

/**
 * Index where the closing token of the string opened by `tok` at `start` begins,
 * within `limit` characters and on one line; -1 if none. A plain string skips
 * backslash escapes, so an escaped quote inside it does not end it; an escaped-quote
 * string ends at the next escaped quote of the same kind.
 */
function keyEnd(text, start, tok, limit) {
  const stop = Math.min(text.length, start + tok.length + limit);
  for (let k = start + tok.length; k < stop; k++) {
    const ch = text[k];
    if (ch === '\n') return -1;
    if (tok.escaped) {
      if (ch === '\\' && text[k + 1] === tok.quote) return k;
    } else if (ch === '\\') k++;
    else if (ch === tok.quote) return k;
  }
  return -1;
}

/** True when the newline at `k` is followed, after spaces, tabs and carriage returns, by another newline: a blank line starts there. */
function blankLineAt(text, k) {
  if (text[k] !== '\n') return false;
  let j = k + 1;
  while (text[j] === ' ' || text[j] === '\t' || text[j] === '\r') j++;
  return text[j] === '\n';
}

/**
 * End (exclusive) of the string literal opened by `tok` at `start`, and whether it was closed. Long values are
 * fine, but a string that is still open at a blank line ends there, unclosed: a cut excerpt inside a Markdown
 * file must not take the rest of the file with it.
 */
function stringEnd(text, start, tok) {
  for (let k = start + tok.length; k < text.length; k++) {
    const ch = text[k];
    if (ch === '\n' && blankLineAt(text, k)) return { end: k, closed: false };
    if (tok.escaped) {
      if (ch === '\\' && text[k + 1] === tok.quote)
        return { end: k + 2, closed: true };
    } else if (ch === '\\') k++;
    else if (ch === tok.quote) return { end: k + 1, closed: true };
  }
  return { end: text.length, closed: false };
}

const nextSignificant = (text, from) => {
  let k = from;
  while (
    k < text.length &&
    (text[k] === ' ' ||
      text[k] === '\t' ||
      text[k] === '\r' ||
      text[k] === '\n')
  )
    k++;
  return k;
};

/** Mask the object or array starting at `start`. Returns the masked text and the index where the span ended. */
function maskSpan(text, start) {
  let out = '';
  let depth = 0;
  let k = start;
  const n = text.length;
  while (k < n) {
    const ch = text[k];
    if (ch === '\n' && blankLineAt(text, k)) return { masked: out, end: k }; // an unclosed span ends at a blank line
    const tok = quoteAt(text, k);
    if (tok) {
      const { end, closed } = stringEnd(text, k, tok);
      const isKey = closed && text[nextSignificant(text, end)] === ':';
      const mark = text.slice(k, k + tok.length); // the delimiter as written: " or \"
      out += isKey ? text.slice(k, end) : mark + MASK + (closed ? mark : '');
      k = end;
    } else if (ch === '{' || ch === '[') {
      depth++;
      out += ch;
      k++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      out += ch;
      k++;
      if (depth === 0) return { masked: out, end: k };
    } else if (
      (ch >= '0' && ch <= '9') ||
      (ch === '-' && text[k + 1] >= '0' && text[k + 1] <= '9')
    ) {
      NUMBER_RE.lastIndex = k;
      const m = NUMBER_RE.exec(text);
      out += `"${MASK}"`;
      k += m ? m[0].length : 1;
    } else if (
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= 'a' && ch <= 'z') ||
      ch === '_' ||
      ch === '$'
    ) {
      WORD_RE.lastIndex = k;
      const word = WORD_RE.exec(text)[0];
      const after = k + word.length;
      const isKey = text[nextSignificant(text, after)] === ':';
      out += isKey || KEEP_WORDS.has(word) ? word : `"${MASK}"`;
      k = after;
    } else {
      out += ch;
      k++;
    }
  }
  return { masked: out, end: n };
}

/** Mask the value that starts at `start` (just after a secret-named key and its colon). */
function maskValue(text, start) {
  const n = text.length;
  if (start >= n) return { masked: '', end: n };
  const ch = text[start];
  const tok = quoteAt(text, start);
  if (tok) {
    const { end, closed } = stringEnd(text, start, tok);
    const mark = text.slice(start, start + tok.length);
    return { masked: mark + MASK + (closed ? mark : ''), end };
  }
  if (ch === '{' || ch === '[') return maskSpan(text, start);
  let end = start;
  while (end < n && !/[\s,}\]]/.test(text[end])) end++;
  if (end === start) return { masked: '', end };
  const word = text.slice(start, end);
  return { masked: KEEP_WORDS.has(word) ? word : `"${MASK}"`, end };
}

function maskKeyedValues(text) {
  if (!KEY_RE.test(text)) return text;
  const n = text.length;
  let out = '';
  let copied = 0; // text before this index is already in `out`
  let i = 0;
  while (i < n) {
    const tok = quoteAt(text, i);
    if (tok) {
      const close = keyEnd(text, i, tok, MAX_KEY_LENGTH);
      if (close > 0 && KEY_RE.test(text.slice(i + tok.length, close))) {
        let j = close + tok.length;
        while (j < n && (text[j] === ' ' || text[j] === '\t')) j++;
        if (text[j] === ':') {
          const valueStart = nextSignificant(text, j + 1);
          const { masked, end } = maskValue(text, valueStart);
          out += text.slice(copied, valueStart) + masked;
          copied = end;
          i = Math.max(end, i + 1);
          continue;
        }
      }
    }
    i++;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

export function redact(text) {
  let out = maskKeyedValues(String(text ?? ''));
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return maskBareSecrets(out);
}

/**
 * The names of the masking rules that would still change this text. An empty
 * list means nothing maskable is left in it: the check to run over a finished
 * report (or any string of a finished JSON file). Counts only; it never returns
 * the matching text. Do not run it over serialized JSON text: a key named
 * "tokens" holding a count looks like a secret key to the keyed-value scan. Check
 * a JSON file as a value instead: maskDeep(JSON.parse(text)) must equal it.
 */
export function residualMasks(text) {
  const src = String(text ?? '');
  const hits = [];
  if (maskKeyedValues(src) !== src) hits.push('keyed value');
  PATTERNS.forEach(([re, to], i) => {
    if (src.replace(re, to) !== src) hits.push(`pattern ${i}`);
  });
  if (maskBareSecrets(src) !== src) hits.push('bare secret');
  return hits;
}

/** One-line, redacted, length-capped excerpt for the report. */
export function excerpt(text, max = 140) {
  const flat = redact(text).replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * A copy of any JSON-safe value with every string masked, keys included: a
 * secret-shaped model name or record type becomes a key in the output. Two keys
 * can mask to the same text; both are kept, the later ones with a numeric suffix
 * ("<token>", "<token>#2"), so an entry is never silently dropped.
 */
export function maskDeep(value) {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') {
    const used = new Set();
    const entries = [];
    for (const [k, v] of Object.entries(value)) {
      let key = redact(k);
      if (used.has(key)) {
        let n = 2;
        while (used.has(`${key}#${n}`)) n++;
        key = `${key}#${n}`;
      }
      used.add(key);
      entries.push([key, maskDeep(v)]);
    }
    return Object.fromEntries(entries);
  }
  return value;
}
