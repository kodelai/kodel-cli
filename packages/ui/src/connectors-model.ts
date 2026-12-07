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
  return [
    ["Command", t.command.join(" ")],
    ...(t.cwd === undefined ? [] : ([["In", t.cwd]] as [string, string][])),
    ...Object.entries(t.env ?? {}).map(([k, v]): [string, string] => ["Variable", `${k}=${v}`]),
  ];
}
