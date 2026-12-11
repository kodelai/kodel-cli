/**
 * Secret redaction. Every write path into history goes through this module: a secret that reaches
 * a git-tracked run history is leaked for good. The built-in rules are tuned to miss as little as
 * possible without eating ordinary text (commit hashes, UUIDs, prose); a project adds its own.
 */

export interface RedactRule {
  name: string;
  pattern: RegExp;
  /**
   * Replace only part of the match; the default replaces all of it. A group that took no part in the match is
   * `undefined`.
   */
  replace?: (match: string, ...groups: string[]) => string;
}

const tag = (name: string) => `[REDACTED:${name}]`;

/** Shannon entropy in bits per character. */
export function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/** More specific rules come first so the generic ones see what is left. */
export const BUILTIN_RULES: RedactRule[] = [
  {
    name: "private-key",
    // A header with no footer after it takes the rest of the text and is put back as it was: the search ends
    // there, where it used to read on to the end of the text from every such header (quadratic).
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)|[\s\S]*$)/g,
    replace: (match, footer: string | undefined) =>
      footer === undefined ? match : tag("private-key"),
  },
  { name: "aws-key", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  { name: "slack-token", pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: "api-key", pattern: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
  { name: "stripe-key", pattern: /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { name: "google-key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  {
    name: "jwt",
    // A first part that no second and third follow is matched too, and put back as it was: the search goes on
    // after it. Left unmatched, every `-eyJ` inside one long word read that word to its end again (quadratic);
    // none of them can be a token when the first is not, the word ends at the same character for all.
    pattern: /\beyJ[A-Za-z0-9_-]{8,}(\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b)?/g,
    replace: (match, rest: string | undefined) => (rest === undefined ? match : tag("jwt")),
  },
  {
    name: "url-password",
    // Every part is bounded: an open-ended scheme made a long run of letters and dashes quadratic.
    pattern: /\b([a-z][a-z0-9+.-]{0,31}:\/\/[^\s:@/]{1,256}:)([^\s@/]{1,512})(@)/gi,
    replace: (_m, head: string, _secret: string, at: string) =>
      `${head}${tag("url-password")}${at}`,
  },
  {
    name: "bearer",
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
    replace: (_m, head: string) => `${head}${tag("bearer")}`,
  },
  {
    name: "assignment",
    // A name that contains a secret word (DB_PASSWORD, api-key, githubToken), then : or =, then a
    // value of six or more characters that is not a plain number or a JSON literal (max_tokens=100000,
    // "cache_tokens":15602} and, in JSON text, "tokens: 5227\ntool_uses" are not secret).
    // The name parts are bounded: an open-ended prefix made a long run of name characters quadratic.
    pattern:
      /([A-Za-z0-9_.-]{0,64}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?)[A-Za-z0-9_.-]{0,64}["']?\s*[:=]\s*["']?)(?!(?:\d+|null|true|false)(?:[\s"',;&}\]\\]|$))([^\s"',;&]{6,})/gi,
    replace: (match, head: string, value: string) =>
      value.startsWith("[REDACTED:") ||
      /^(?:bearer|basic|token)$/i.test(value) ||
      !namesASecret(head)
        ? match
        : `${head}${tag("assignment")}`,
  },
];

const SECRET_WORD =
  /password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?/gi;

/** What may follow a secret word in the same run of letters and still name the secret (SECRETKEY, authkey). */
const FUSED_SECRET_TAIL = /^(?:keys?|values?|ids?)$/i;

/**
 * Whether the name of an assignment holds a secret word as a word of its own: where the word ends, the name ends,
 * goes on past a separator or a plural `s`, starts a camel-case part (githubToken, authKey), or is fused with a
 * word that still names the secret (SECRETKEY, AUTHKEY, secretvalue). A word that goes on in other letters is
 * another word ("Co-Authored-By", "author", "tokenizer", "secretary") and names no secret.
 */
function namesASecret(head: string): boolean {
  const name = /^[A-Za-z0-9_.-]*/.exec(head)?.[0] ?? "";
  for (const m of name.matchAll(SECRET_WORD)) {
    const end = m.index + m[0].length;
    const next = name[end];
    if (next === undefined || !/[A-Za-z]/.test(next)) return true;
    if (/[A-Z]/.test(next) && /[a-z]/.test(m[0].at(-1) ?? "")) return true;
    if ((next === "s" || next === "S") && !/[A-Za-z]/.test(name[end + 1] ?? "")) return true;
    // The letters up to the next separator or camel-case part.
    const tail = /^[a-z]+|^[A-Z]+(?![a-z])|^[A-Z][a-z]+/.exec(name.slice(end))?.[0] ?? "";
    if (FUSED_SECRET_TAIL.test(tail) && !/[A-Za-z]/.test(name[end + tail.length] ?? "")) {
      return true;
    }
  }
  return false;
}

/** Long, high-entropy words that no rule named: random tokens, base64 blobs. */
const ENTROPY_WORD = /[A-Za-z0-9+/_=-]{32,}/g;
const ENTROPY_BITS = 4.3;

function looksRandom(word: string): boolean {
  if (word.startsWith("[REDACTED")) return false;
  const mixed = /[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word);
  return mixed && entropy(word) >= ENTROPY_BITS;
}

/** A known secret shorter than this is not redacted as a literal: it would eat ordinary words. */
export const KNOWN_SECRET_MIN = 8;
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
let known: RedactRule[] = [];

/**
 * The values this process knows to be secrets (TASK-PSBC: the projects' secrets on a node, the passed-on ones in an
 * agent's kodel): redacted as literals by every `redactText` from now on, before any other rule, in their plain
 * and JSON-escaped forms. Replaces what was set before.
 */
export function setKnownSecrets(values: readonly string[]): void {
  const rules: RedactRule[] = [];
  const seen = new Set<string>();
  // The longest first, so a secret that holds another is taken whole.
  for (const value of [...values].sort((a, b) => b.length - a.length)) {
    if (value.length < KNOWN_SECRET_MIN) continue;
    const json = JSON.stringify(value).slice(1, -1);
    for (const form of [value, json, json.replaceAll("/", "\\/")]) {
      if (seen.has(form)) continue;
      seen.add(form);
      rules.push({ name: "secret", pattern: new RegExp(escapeRegExp(form), "g") });
    }
  }
  known = rules;
}

export function redactText(text: string, extra: RedactRule[] = []): string {
  let out = text;
  for (const rule of [...known, ...BUILTIN_RULES, ...extra]) {
    out = out.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string;
      if (rule.replace) {
        // The groups end where the offset (a number) stands; a group that took no part stays `undefined`.
        const offsetAt = args.findIndex((a, i) => i > 0 && typeof a === "number");
        const groups = args.slice(1, offsetAt < 0 ? args.length : offsetAt) as string[];
        return rule.replace(match, ...groups);
      }
      return tag(rule.name);
    });
  }
  return out.replace(ENTROPY_WORD, (word) => (looksRandom(word) ? tag("high-entropy") : word));
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;

/**
 * For text whose beginning was cut off: a private key whose header went with the cut leaves its
 * body and footer, which no rule matches. Everything up to such a footer is replaced; a footer that
 * has its header in the text is left for `redactText`. Other secrets are short enough for the
 * margin the caller keeps before the cut.
 */
export function redactCutPrivateKey(text: string): string {
  const end = PRIVATE_KEY_END.exec(text);
  if (!end) return text;
  const begin = PRIVATE_KEY_BEGIN.exec(text);
  if (begin && begin.index < end.index) return text;
  return `${tag("private-key")}${text.slice(end.index + end[0].length)}`;
}

/** Redact every string inside a JSON-like value (keys are left alone). */
export function redactDeep<T>(value: T, extra: RedactRule[] = []): T {
  if (typeof value === "string") return redactText(value, extra) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, extra)) as T;
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, extra)]),
    ) as T;
  }
  return value;
}

/** Project rules from `config.yaml`: `{ name, pattern }` with a regular expression source. */
export function compileRules(custom: { name: string; pattern: string }[]): RedactRule[] {
  return custom.map(({ name, pattern }) => {
    try {
      return { name, pattern: new RegExp(pattern, "g") };
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`redaction rule "${name}" is not a valid regular expression: ${why}`);
    }
  });
}

const utf8 = new TextEncoder();
const utf8Length = (text: string): number => utf8.encode(text).length;

/** The most a completed text (a message, a tool's summary, an error) carries after it was redacted. */
export const COMPLETED_TEXT_LIMIT = 32 * 1024;

/** The longest prefix of `text` that is at most `limit` bytes of UTF-8 and cuts no character. */
const cutToBytes = (text: string, limit: number): string => {
  const bytes = utf8.encode(text);
  if (bytes.length <= limit) return text;
  let end = limit;
  // a continuation byte (10xxxxxx) is inside a character: step back to its first byte
  while (end > 0 && ((bytes[end] as number) & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.subarray(0, end));
};

/**
 * A completed text as it may leave the holder (TASK-FHXB): redacted whole, then cut to `limit` bytes. The cut
 * comes after the redaction, so it can neither split a secret nor leave half of one.
 */
export function redactCompleted(
  text: string,
  extra: RedactRule[] = [],
  limit: number = COMPLETED_TEXT_LIMIT,
): { text: string; truncated?: true } {
  const redacted = redactText(text, extra);
  const cut = cutToBytes(redacted, limit);
  return cut.length === redacted.length ? { text: cut } : { text: cut, truncated: true };
}

/** The least a stream keeps back before the end of what arrived. */
export const STREAM_MIN_MARGIN = 1024;
/** Unreleased text of one stream past which no more of it is released at all (the completed event carries it). */
export const STREAM_HOLD_LIMIT = 64 * 1024;
/** How many places to cut a release tries before it waits for more text. */
const STREAM_CUT_TRIES = 8;
/** Characters a stream must grow by before a search that found no place to cut is made again. */
const STREAM_RETRY_GROWTH = 64;

/** The margin a stream keeps: 1024 bytes, or the longest secret of the environment and one more. */
export const streamMargin = (secretLengths: readonly number[]): number =>
  Math.max(STREAM_MIN_MARGIN, ...secretLengths.map((length) => length + 1));

export interface StreamRedactor {
  /** Takes raw text of the stream; returns what may be released now, redacted (often nothing). */
  push(chunk: string): string;
  /** The end of the stream: what is left, redacted whole. Nothing once the stream has `stopped`. */
  flush(): string;
  /** The stream held `STREAM_HOLD_LIMIT` unreleased: nothing more of it is released, nothing more is kept. */
  stopped(): boolean;
  /** Characters kept and not released yet. */
  held(): number;
}

const WHITESPACE = /\s/;

/**
 * Streamed text (`*.delta`, for live readers only) released piece by piece under the one rule of the holder
 * (TASK-FHXB): a piece ends at a place that (1) is a whitespace character, (2) stands at least `margin` before the
 * end of what arrived, and (3) cuts no match: the redaction of the whole equals the redactions of the two parts
 * put together. Otherwise the place moves back, and when none fits the text waits. A private key header that has
 * no footer yet holds everything from it on. Once `STREAM_HOLD_LIMIT` bytes wait unreleased the stream stops:
 * what is held is dropped and nothing more of it goes out (the completed text, redacted whole, comes with the
 * completed event). The margin is counted in UTF-16 units, never more than the bytes it stands for.
 */
export function streamRedactor(
  extra: RedactRule[] = [],
  margin: number = STREAM_MIN_MARGIN,
): StreamRedactor {
  let buffer = "";
  let stopped = false;
  // A failed search is not repeated for every small delta: only once the text grew by this much more.
  let triedAt = -STREAM_RETRY_GROWTH;
  const release = (): string => {
    if (buffer.length - triedAt < STREAM_RETRY_GROWTH) return "";
    // nothing at or after an open private key header may go
    let limit = buffer.length - margin;
    const header = openKeyHeader(buffer);
    if (header !== undefined) limit = Math.min(limit, header);
    let whole: string | undefined;
    let tries = 0;
    for (let at = limit - 1; at >= 0 && tries < STREAM_CUT_TRIES; at--) {
      if (!WHITESPACE.test(buffer[at] as string)) continue;
      tries++;
      whole ??= redactText(buffer, extra);
      const left = buffer.slice(0, at + 1);
      const right = buffer.slice(at + 1);
      const redactedLeft = redactText(left, extra);
      if (redactedLeft + redactText(right, extra) !== whole) continue;
      buffer = right;
      triedAt = -STREAM_RETRY_GROWTH;
      return redactedLeft;
    }
    triedAt = buffer.length;
    return "";
  };
  return {
    push(chunk) {
      if (stopped) return "";
      buffer += chunk;
      const out = release();
      if (utf8Length(buffer) >= STREAM_HOLD_LIMIT) {
        stopped = true;
        buffer = "";
      }
      return out;
    },
    flush() {
      if (stopped) return "";
      const out = redactText(buffer, extra);
      buffer = "";
      return out;
    },
    stopped: () => stopped,
    held: () => buffer.length,
  };
}

const KEY_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;

/** Where the first private key header with no footer after it starts, if there is one. */
const openKeyHeader = (text: string): number | undefined => {
  let open: number | undefined;
  for (const match of text.matchAll(KEY_HEADER)) {
    const after = text.slice((match.index ?? 0) + match[0].length);
    if (!PRIVATE_KEY_END.test(after)) {
      open = match.index;
      break;
    }
  }
  return open;
};

/** The most one raw event of the native channel may be, redacted. */
export const NATIVE_EVENT_LIMIT = 32 * 1024;

/** Every string redacted whole, keys too: a raw event of an engine names nothing kodel can trust. */
const redactAll = (value: unknown, extra: RedactRule[]): unknown => {
  if (typeof value === "string") return redactText(value, extra);
  if (Array.isArray(value)) return value.map((v) => redactAll(v, extra));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [redactText(k, extra), redactAll(v, extra)]),
    );
  }
  return value;
};

/**
 * A raw event of the engine as the native channel may release it (D-12), or `undefined`. Only a kind the engine's
 * adapter calls whole (`isWhole`: the event carries a finished value, not a part of a text) is released; any
 * other kind, partial or unknown (a newer engine), is not. Every string is redacted whole, and an event longer
 * than `NATIVE_EVENT_LIMIT` is not released.
 */
export function redactNativeEvent(
  raw: unknown,
  isWhole: (raw: Record<string, unknown>) => boolean,
  extra: RedactRule[] = [],
): Record<string, unknown> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const event = raw as Record<string, unknown>;
  if (!isWhole(event)) return undefined;
  let size: number;
  try {
    size = utf8Length(JSON.stringify(event));
  } catch {
    return undefined; // a cycle or a value JSON cannot carry
  }
  if (size > NATIVE_EVENT_LIMIT) return undefined;
  const redacted = redactAll(event, extra) as Record<string, unknown>;
  return utf8Length(JSON.stringify(redacted)) > NATIVE_EVENT_LIMIT ? undefined : redacted;
}
