/**
 * What the connectors screens work out without drawing (TASK-YX58, `docs/connectors.md`): an entry of the node's
 * catalog from the add form, the words of a state, and how a probe's tools differ from the last approval.
 */
import type {
  ConnectorEntryView,
  ConnectorProbeView,
  NodeConnectorView,
  ProjectConnectorView,
} from "@kodel-ai/node-client";

export const CONNECTOR_ID = /^[a-z][a-z0-9-]{1,30}$/;
const SECRET_IN = /\$\{secret:/;
/**
 * Names of headers and variables that carry a credential: the word ends the name (`GITHUB_TOKEN`, `X-Api-Key`), so a
 * setting about one (`AUTH_URL`, `TOKEN_ENDPOINT`) is kept.
 */
const CREDENTIAL_NAME =
  /(^|[_-])(auth|authorization|token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|credentials?|cookie)$/i;
/** The shapes of the tokens of the common hosts: a value like these is a secret whatever its name. */
const TOKEN_SHAPE =
  /\b(gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/;

/**
 * A header or a variable that holds a secret as it is, not by name (`${secret:NAME}`): the catalog is kept in plain
 * text and shown to every device, so the form refuses it.
 */
function literalSecretIn(values: Record<string, string>, what: string): string | undefined {
  for (const [name, value] of Object.entries(values)) {
    if (SECRET_IN.test(value)) continue;
    if (CREDENTIAL_NAME.test(name) || TOKEN_SHAPE.test(value)) {
      return `the ${what} ${name} holds a secret as it is; keep it in the secrets and write \${secret:NAME}`;
    }
  }
  return undefined;
}

export interface ConnectorForm {
  id: string;
  title: string;
  kind: "http" | "stdio";
  url: string;
  /** One `Name: value` a line. */
  headers: string;
  /** The program and its arguments, one a line, so an argument may hold spaces. */
  command: string;
  /** One `NAME=value` a line. */
  env: string;
  /** Masks, separated by commas or spaces. */
  allow: string;
}

export const emptyConnectorForm = (): ConnectorForm => ({
  id: "",
  title: "",
  kind: "http",
  url: "",
  headers: "",
  command: "",
  env: "",
  allow: "",
});

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");

function pairs(text: string, sep: string, what: string): Record<string, string> | string {
  const out: Record<string, string> = {};
  for (const line of lines(text)) {
    const at = line.indexOf(sep);
    if (at < 1) return `each ${what} is name${sep.trim()} value, not "${line}"`;
    out[line.slice(0, at).trim()] = line.slice(at + sep.length).trim();
  }
  return out;
}

/** The entry a form stands for, or what is wrong with it, in words. */
export function entryOfForm(
  form: ConnectorForm,
): { id: string; entry: ConnectorEntryView } | string {
  const id = form.id.trim();
  if (!CONNECTOR_ID.test(id)) {
    return "an id is lowercase letters, digits and dashes, 2 to 31 long, starting with a letter";
  }
  if (id === "kodel") return "kodel is the name of kodel's own server";
  const allow = form.allow.split(/[\s,]+/).filter((m) => m !== "");
  const common = {
    ...(form.title.trim() === "" ? {} : { title: form.title.trim() }),
    ...(allow.length === 0 ? {} : { tools: { allow } }),
  };
  if (form.kind === "http") {
    const url = form.url.trim();
    if (!/^https?:\/\/\S+$/.test(url)) return "the url is http:// or https://";
    if (SECRET_IN.test(url)) return "a url carries no secret; put it in a header";
    const headers = pairs(form.headers, ":", "header");
    if (typeof headers === "string") return headers;
    const literal = literalSecretIn(headers, "header");
    if (literal !== undefined) return literal;
    return {
      id,
      entry: {
        ...common,
        transport: { kind: "http", url, ...(Object.keys(headers).length ? { headers } : {}) },
      },
    };
  }
  const command = lines(form.command);
  if (command.length === 0) return "give the program and its arguments, one a line";
  if (command.some((w) => SECRET_IN.test(w)))
    return "a command carries no secret; pass it in a variable";
  const env = pairs(form.env, "=", "variable");
  if (typeof env === "string") return env;
  const literal = literalSecretIn(env, "variable");
  if (literal !== undefined) return literal;
  return {
    id,
    entry: {
      ...common,
      transport: { kind: "stdio", command, ...(Object.keys(env).length ? { env } : {}) },
    },
  };
}

/** The state of a connector of the catalog, in words: approved, changed since, or not yet. */
export function catalogState(c: NodeConnectorView): string {
  if (c.approval === undefined) return "not approved: serves nothing";
  if (!c.approval.fits)
    return "changed since you approved it: serves nothing until you approve it again";
  const n = c.approval.served.length;
  return `approved: ${n} tool${n === 1 ? "" : "s"} served`;
}

const PROJECT_STATES: Record<ProjectConnectorView["facts"]["state"], string> = {
  ready: "ready",
  untrusted: "not approved on the node",
  needs_secret: "needs a secret",
  needs_auth: "needs a sign-in",
  unavailable: "does not answer",
};

/** The state of a connector for one project, in words. */
export function projectState(c: ProjectConnectorView): string {
  const state = PROJECT_STATES[c.facts.state];
  if (c.facts.grant === undefined)
    return c.facts.state === "ready" ? "not granted" : `${state}; not granted`;
  return state;
}

/** The mark of a tool in a probe against the last approval: `new`, `changed`, or nothing. */
export function toolMark(probe: ConnectorProbeView, name: string): "new" | "changed" | undefined {
  if (probe.diff === undefined) return undefined;
  if (probe.diff.added.includes(name)) return "new";
  if (probe.diff.changed.includes(name)) return "changed";
  return undefined;
}

/** What a person reads of how a connector is reached: the url and headers, or the command and variables. */
export function transportLines(entry: ConnectorEntryView): [string, string][] {
  const t = entry.transport;
  if (t.kind === "http") {
    return [
      ["URL", t.url],
      ...Object.entries(t.headers ?? {}).map(([k, v]): [string, string] => [
        "Header",
        `${k}: ${v}`,
      ]),
    ];
  }
  if (t.kind === "plugin") {
    return [
      ["Plugin", t.from],
      ...Object.entries(t.options ?? {}).map(([k, v]): [string, string] => [
        "Option",
        `${k}=${JSON.stringify(v)}`,
      ]),
    ];
  }
  return [
    ["Command", t.command.join(" ")],
    ...(t.cwd === undefined ? [] : ([["In", t.cwd]] as [string, string][])),
    ...Object.entries(t.env ?? {}).map(([k, v]): [string, string] => ["Variable", `${k}=${v}`]),
  ];
}

/** The colour of a state's dot: `done` ready, `wait` needs the person, `off` serves nothing yet. */
export type Tone = "done" | "wait" | "off";

/** A connector of the catalog in a few words, with its tone: what a person scans a list for. */
export function catalogBadge(c: NodeConnectorView): { tone: Tone; text: string } {
  if (c.approval === undefined) return { tone: "off", text: "Not approved" };
  if (!c.approval.fits) return { tone: "wait", text: "Changed · approve again" };
  if (c.secrets.some((s) => !s.node))
    return { tone: "wait", text: `Approved · ${c.approval.served.length} tools` };
  return { tone: "done", text: `Approved · ${c.approval.served.length} tools` };
}

/** How a connector is reached, on one line: its url, or its command. */
export function reachLine(c: NodeConnectorView): string {
  const t = c.entry.transport;
  return t.kind === "http" ? t.url : t.kind === "plugin" ? t.from : t.command.join(" ");
}

/** A connector as a project sees it, in a few words, with its tone. */
export function projectBadge(c: ProjectConnectorView): { tone: Tone; text: string } {
  const f = c.facts;
  if (f.state === "untrusted") return { tone: "off", text: "Not approved on the node" };
  if (f.state === "needs_secret") return { tone: "wait", text: "Needs a secret" };
  if (f.state === "needs_auth") return { tone: "wait", text: "Needs a sign-in" };
  if (f.state === "unavailable") return { tone: "wait", text: "Does not answer" };
  if (f.grant === undefined) return { tone: "off", text: "Off" };
  return { tone: "done", text: f.grant === "all" ? "All tools" : f.grant.join(", ") };
}

/** The names of the secrets a project's state says are missing (`not set: A, B (…)`). */
export const missingSecrets = (c: ProjectConnectorView): string[] =>
  c.facts.state === "needs_secret" && c.facts.detail !== undefined
    ? c.facts.detail
        .replace(/^not set: /, "")
        .replace(/ \(.*\)$/, "")
        .split(/,\s*/)
        .filter((n) => n !== "")
    : [];
