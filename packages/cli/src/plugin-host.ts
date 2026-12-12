/**
 * `kodel-plugin-host`: the process a plugin runs in (TASK-PC62, docs/plans/plugin_design.md, "The plugin
 * process"). Kodel starts it with Node under `--permission`, the plugin's verified copy as the only
 * code it may read, and only the variables the manifest declares. It speaks JSON-RPC 2.0, one message
 * per line, on stdin and stdout.
 *
 * It imports nothing but `node:` modules and uses only erasable TypeScript, so Node runs this file as it
 * is in development and the build bundles it as `dist/kodel-plugin-host.js`.
 *
 * argv: <entry file> <storage dir>
 */
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

type Json = unknown;
type Handler = (...args: Json[]) => Promise<Json>;

const API = 1;
const TASK_METHODS = [
  "resolveKey",
  "schema",
  "create",
  "get",
  "list",
  "update",
  "verify",
  "approve",
];
const CODE_METHODS = [
  "resolveRepo",
  "defaultBranch",
  "findPr",
  "openPr",
  "getPr",
  "checks",
  "failedLogs",
  "rerunFailed",
  "ready",
  "merge",
];
const MAX_LINE = 4 * 1024 * 1024;

// stdout is the protocol. Everything the plugin prints goes to stderr, which Kodel keeps as its log;
// a write to stdout that does not come from here is a protocol error, so it is sent to stderr too.
const out = process.stdout.write.bind(process.stdout);
const toErr = (...args: unknown[]): void => {
  process.stderr.write(`${args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" ")}\n`);
};
console.log = toErr;
console.info = toErr;
console.debug = toErr;
console.warn = toErr;
console.error = toErr;
console.trace = toErr;
(process.stdout as { write: unknown }).write = ((chunk: unknown, ...rest: unknown[]) =>
  process.stderr.write(chunk as string, ...(rest as []))) as unknown;

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const send = (message: Record<string, unknown>): void => {
  out(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};

const entry = process.argv[2];
const storageDir = process.argv[3] ?? "";
if (!entry) {
  toErr("kodel-plugin-host: no entry module given");
  process.exit(2);
}

const tasks = new Map<string, Handler>();
const code = new Map<string, Handler>();
const tools = new Map<string, Handler>();
let declaredTools: string[] = [];
let declaredEnv: string[] = [];
let declaredCredentials: string[] = [];
// Calls of the plugin to Kodel, by their string id; Kodel answers each on stdin.
const hostCalls = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextHostCall = 1;

function askKodel(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = `h${nextHostCall++}`;
  return new Promise((resolve, reject) => {
    hostCalls.set(id, { resolve, reject });
    send({ id, method, params });
  });
}
let initialized = false;
const calls = new Map<number, AbortController>();

interface PluginError {
  code?: unknown;
  message?: unknown;
  details?: unknown;
}

const failure = (id: number, rpcCode: number, e: unknown): void => {
  const err = (e ?? {}) as PluginError;
  const message = typeof err.message === "string" ? err.message : String(e);
  const data: Record<string, unknown> = {};
  if (typeof err.code === "string") data.code = err.code;
  if (err.details && typeof err.details === "object") data.details = err.details;
  send({ id, error: { code: rpcCode, message: message.slice(0, 4000), data } });
};

async function initialize(id: number, params: Record<string, unknown>): Promise<void> {
  const options = (params.options ?? {}) as Record<string, unknown>;
  // What the manifest declares, and what this process serves of it (one process per surface).
  const declared = Array.isArray(params.surfaces) ? (params.surfaces as string[]) : [];
  const surfaces = Array.isArray(params.serve)
    ? (params.serve as string[]).filter((s) => declared.includes(s))
    : declared;
  declaredEnv = Array.isArray(params.env) ? (params.env as string[]) : [];
  declaredCredentials = Array.isArray(params.credentials) ? (params.credentials as string[]) : [];
  declaredTools = Array.isArray(params.tools) ? (params.tools as string[]) : [];
  const mod = (await import(pathToFileURL(entry as string).href)) as { default?: unknown };
  const plugin = mod.default as { setup?: (host: unknown) => unknown } | undefined;
  if (!plugin || typeof plugin.setup !== "function") {
    throw Object.assign(new Error("the entry module has no default export with setup(host)"), {
      code: "PLUGIN_INVALID",
    });
  }
  const project = (params.project ?? {}) as { repos?: unknown };
  const repos = (Array.isArray(project.repos) ? project.repos : [])
    .filter(
      (r): r is { remote: string; url: string } =>
        typeof (r as { remote?: unknown })?.remote === "string" &&
        typeof (r as { url?: unknown })?.url === "string",
    )
    .map((r) => Object.freeze({ remote: r.remote, url: r.url }));
  // A surface the manifest declares but this process was not started for is accepted and left unused.
  const provider =
    (surface: string, methods: string[], into: Map<string, Handler>, what: string) =>
    (impl: Record<string, unknown>) => {
      if (!declared.includes(surface)) {
        throw Object.assign(new Error(`the manifest does not declare the ${surface} surface`), {
          code: "PLUGIN_INVALID",
        });
      }
      // A plain object or an instance of a class: its methods may live on the prototype, and its other
      // properties (a client, the options) are its own business. An own function that is not a method of the
      // surface is a mistake worth saying (a typo of a method's name).
      for (const [name, value] of Object.entries(impl)) {
        if (typeof value === "function" && !methods.includes(name)) {
          throw Object.assign(new Error(`${surface}.${name} is not a method of ${what}`), {
            code: "PLUGIN_INVALID",
          });
        }
      }
      if (!surfaces.includes(surface)) return;
      for (const name of methods) {
        const fn = impl[name];
        if (typeof fn === "function") into.set(name, (fn as Handler).bind(impl));
      }
    };
  const host = {
    options: Object.freeze({ ...options }),
    project: Object.freeze({ repos: Object.freeze(repos) }),
    ...(typeof params.prefix === "string" ? { prefix: params.prefix } : {}),
    env: (name: string): string | undefined =>
      declaredEnv.includes(name) ? process.env[name] : undefined,
    fetch: globalThis.fetch,
    credentials: Object.freeze({
      async get(name: string): Promise<string | undefined> {
        if (!declaredCredentials.includes(name)) {
          throw Object.assign(
            new Error(`the manifest does not declare the credential ${JSON.stringify(name)}`),
            { code: "PLUGIN_INVALID" },
          );
        }
        const r = (await askKodel("host.credential", { name })) as { token?: unknown } | null;
        return typeof r?.token === "string" ? r.token : undefined;
      },
    }),
    log: (...args: unknown[]) => toErr(...args),
    storageDir,
    tasks: { provide: provider("tasks", TASK_METHODS, tasks, "a tracker") },
    code: { provide: provider("code", CODE_METHODS, code, "a code host") },
    // One handler a declared tool (TASK-YX58): an undeclared name, or a name handled twice, is a mistake worth saying.
    tools: {
      handle(name: string, handler: unknown): void {
        if (!declared.includes("tools") || !declaredTools.includes(name)) {
          throw Object.assign(
            new Error(`the manifest does not declare the tool ${JSON.stringify(name)}`),
            {
              code: "PLUGIN_INVALID",
            },
          );
        }
        if (typeof handler !== "function") {
          throw Object.assign(new Error(`the handler of the tool ${name} is not a function`), {
            code: "PLUGIN_INVALID",
          });
        }
        if (tools.has(name)) {
          throw Object.assign(new Error(`the tool ${name} is handled twice`), {
            code: "PLUGIN_INVALID",
          });
        }
        if (surfaces.includes("tools")) tools.set(name, handler as Handler);
      },
    },
  };
  await plugin.setup(host);
  if (surfaces.includes("tasks")) {
    const missing = ["resolveKey", "schema", "create", "get", "list", "update"].filter(
      (m) => !tasks.has(m),
    );
    if (missing.length > 0) {
      throw Object.assign(new Error(`the tracker does not provide ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  if (surfaces.includes("code")) {
    const missing = CODE_METHODS.filter((m) => !code.has(m));
    if (missing.length > 0) {
      throw Object.assign(new Error(`the code host does not provide ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  if (surfaces.includes("tools")) {
    const missing = declaredTools.filter((t) => !tools.has(t));
    if (missing.length > 0) {
      throw Object.assign(new Error(`the plugin does not handle the tools ${missing.join(", ")}`), {
        code: "PLUGIN_INVALID",
      });
    }
  }
  initialized = true;
  const provides: Record<string, string[]> = {};
  if (surfaces.includes("tools")) provides.tools = [...tools.keys()];
  if (surfaces.includes("tasks")) provides.tasks = [...tasks.keys()];
  if (surfaces.includes("code")) provides.code = [...code.keys()];
  send({ id, result: { api: API, provides } });
}

async function call(id: number, method: string, params: unknown): Promise<void> {
  if (!initialized) return failure(id, -32600, new Error("not initialized"));
  if (method === "tools.call") return callTool(id, params);
  const fn = method.startsWith("tasks.")
    ? tasks.get(method.slice("tasks.".length))
    : method.startsWith("code.")
      ? code.get(method.slice("code.".length))
      : undefined;
  if (!fn) return failure(id, -32601, new Error(`${method} is not provided by this plugin`));
  const args = Array.isArray((params as { args?: unknown })?.args)
    ? (params as { args: Json[] }).args
    : [];
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const result = await fn(...args, { signal: controller.signal });
    send({ id, result: result === undefined ? null : result });
  } catch (e) {
    failure(id, -32000, e);
  } finally {
    calls.delete(id);
  }
}

/** `tools.call { name, args }`: MCP's `{ content }` as the handler gives it, else its JSON as one text part. */
async function callTool(id: number, params: unknown): Promise<void> {
  const p = (params ?? {}) as { name?: unknown; args?: unknown };
  const fn = typeof p.name === "string" ? tools.get(p.name) : undefined;
  if (!fn)
    return failure(
      id,
      -32601,
      new Error(`the tool ${String(p.name)} is not provided by this plugin`),
    );
  const args =
    p.args !== null && typeof p.args === "object" && !Array.isArray(p.args) ? p.args : {};
  const controller = new AbortController();
  calls.set(id, controller);
  try {
    const result = await fn(args, { signal: controller.signal });
    const content =
      result !== null &&
      typeof result === "object" &&
      Array.isArray((result as { content?: unknown }).content)
        ? result
        : {
            content: [
              {
                type: "text",
                text: typeof result === "string" ? result : safeJson(result ?? null),
              },
            ],
          };
    send({ id, result: content });
  } catch (e) {
    failure(id, -32000, e);
  } finally {
    calls.delete(id);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", (line) => {
  if (line.length > MAX_LINE) {
    toErr("kodel-plugin-host: a message from kodel is too long");
    process.exit(2);
  }
  let msg: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
  try {
    msg = JSON.parse(line);
  } catch {
    toErr("kodel-plugin-host: a line from kodel is not JSON");
    process.exit(2);
  }
  if (typeof msg.id === "string") {
    // Kodel's answer to a call of the plugin.
    const waiting = hostCalls.get(msg.id);
    if (!waiting) return;
    hostCalls.delete(msg.id);
    const error = msg.error as { message?: unknown; data?: { code?: unknown } } | undefined;
    if (error) {
      waiting.reject(
        Object.assign(new Error(String(error.message ?? "kodel refused the call")), {
          ...(typeof error.data?.code === "string" ? { code: error.data.code } : {}),
        }),
      );
    } else waiting.resolve(msg.result);
    return;
  }
  if (msg.method === "$/cancel") {
    const target = (msg.params as { id?: unknown } | undefined)?.id;
    if (typeof target === "number") calls.get(target)?.abort();
    return;
  }
  if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
  const id = msg.id;
  if (msg.method === "initialize") {
    initialize(id, (msg.params ?? {}) as Record<string, unknown>).catch((e) =>
      failure(id, -32000, e),
    );
    return;
  }
  void call(id, msg.method, msg.params);
});
lines.on("close", () => process.exit(0));

process.on("uncaughtException", (e) => {
  toErr("kodel-plugin-host: uncaught", e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(70);
});
process.on("unhandledRejection", (e) => {
  toErr(
    "kodel-plugin-host: unhandled rejection",
    e instanceof Error ? (e.stack ?? e.message) : String(e),
  );
  process.exit(70);
});
