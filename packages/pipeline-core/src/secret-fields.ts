/**
 * The secrets boundary of the stored formats: no record of the journal, the run history or a session may carry a
 * credential. Redaction (`redact.ts`) cleans the text that goes in; this is the rule of the format behind it. A
 * field whose name says it holds a credential is refused whatever its value, and so is a value that still has
 * the shape of one (a token, a key, a URL with a password): a record that breaks the rule is never written. The
 * codec of every family calls `assertNoSecrets` before it hands a record to a store.
 */
import { KodelError } from "./errors";
import { BUILTIN_RULES } from "./redact";

/** The last word of a field name that makes it a field for a credential. */
const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "credential",
  "credentials",
  "authorization",
  "cookie",
  "bearer",
  "apikey",
  "privatekey",
]);

/** The last two words of a field name that do the same (`api_key`, `privateKey`, `client_secret` is above). */
const SECRET_PAIRS = new Set([
  "api key",
  "access key",
  "private key",
  "secret key",
  "signing key",
  "encryption key",
  "auth key",
]);

/** The same pairs written as one word (`SECRETKEY`, `authkey`). */
const FUSED_PAIRS = new Set([...SECRET_PAIRS].map((pair) => pair.replace(" ", "")));

/** The words of a field name: `claimToken`, `claim_token` and `claim-token` are `claim`, `token`. */
const wordsOf = (name: string): string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/**
 * Whether a field of this name would hold a credential. Only the last word decides: `token_hash`, `tokens`,
 * `max_tokens` and `secret_ref` hold a hash, a count and a reference, never the secret.
 */
export function isSecretFieldName(name: string): boolean {
  const words = wordsOf(name);
  const last = words.at(-1);
  if (last === undefined) return false;
  if (SECRET_WORDS.has(last) || FUSED_PAIRS.has(last)) return true;
  const pair = words.slice(-2).join(" ");
  return SECRET_PAIRS.has(pair);
}

/** The rules whose match is a credential by its shape; the high-entropy guess is redaction's alone. */
const SHAPE_RULES = BUILTIN_RULES;

/** The name of the built-in rule a text still matches (it was not redacted), or `undefined`. */
export function secretShapeOf(text: string): string | undefined {
  for (const rule of SHAPE_RULES) {
    rule.pattern.lastIndex = 0;
    let found: string | undefined;
    text.replace(rule.pattern, (...args: unknown[]) => {
      const match = args[0] as string;
      if (found !== undefined) return match;
      if (rule.replace) {
        const offsetAt = args.findIndex((a, i) => i > 0 && typeof a === "number");
        const groups = args.slice(1, offsetAt < 0 ? args.length : offsetAt) as string[];
        if (rule.replace(match, ...groups) !== match) found = rule.name;
      } else {
        found = rule.name;
      }
      return match;
    });
    rule.pattern.lastIndex = 0;
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Where a value breaks the boundary (`path: why`), or `undefined` when it carries no credential. */
export function secretProblem(value: unknown, path = ""): string | undefined {
  if (typeof value === "string") {
    const shape = secretShapeOf(value);
    return shape === undefined ? undefined : `${path || "(value)"}: holds a ${shape}`;
  }
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const problem = secretProblem(item, `${path}[${index}]`);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      const at = path === "" ? key : `${path}.${key}`;
      if (isSecretFieldName(key) && item !== undefined) {
        return `${at}: a field for a credential is not allowed in a stored record`;
      }
      const problem = secretProblem(item, at);
      if (problem !== undefined) return problem;
    }
  }
  return undefined;
}

/**
 * Refuse a record that carries a credential (`SECRET_IN_RECORD`, naming the field and never the value). `what`
 * names the record for the message.
 */
export function assertNoSecrets(value: unknown, what: string): void {
  const problem = secretProblem(value);
  if (problem !== undefined) {
    throw new KodelError("SECRET_IN_RECORD", `${what} cannot be stored: ${problem}`);
  }
}
