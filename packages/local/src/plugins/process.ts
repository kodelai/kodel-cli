/**
 * The Kodel side of a plugin process (TASK-PC62): starts `kodel-plugin-host` on Node under
 * `--permission`, speaks JSON-RPC over its stdin and stdout, and keeps the deadline of every call by
 * killing the process group. A plugin cannot write on Kodel's own stdout (it has none of it), cannot
 * crash the caller (a dead process only fails its calls) and cannot outlive its deadline.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  HOST_METHODS,
  type InitializeResult,
  MAX_HOST_CALLS,
  PLUGIN_API_SUPPORTED,
  PLUGIN_CODE_CODES,
  PLUGIN_TASK_CODES,
  PROTOCOL_LIMITS,
  type ProjectRepo,
  parsePluginLine,
  type RpcError,
  type RpcPluginRequest,
} from "@kodel-ai/pipeline-core/plugins";
import { killTree } from "../command";

/** The oldest Node that runs a plugin: it strips the types of a `.ts` entry and has a stable `--permission`. */
export const MIN_NODE = [22, 18] as const;

/** The variables of the caller a plugin process always gets, besides the ones its manifest declares. */
export const BASE_ENV = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TZ",
  "SYSTEMROOT",
  "USERPROFILE",
];

export interface NodeInfo {
  path: string;
  version: string;
}

const nodeCache = new Map<string, NodeInfo>();

/** The Node that runs plugins: `KODEL_NODE`, else `node` on `PATH`; refused when missing or too old. */
export function findNode(env: NodeJS.ProcessEnv = process.env): NodeInfo {
  const path = env.KODEL_NODE || "node";
  const cached = nodeCache.get(path);
  if (cached) return cached;
  let version: string;
  try {
    version = execFileSync(path, ["--version"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
      env,
    }).trim();
  } catch {
    throw new KodelError(
      "PLUGIN_FAILED",
      `no Node to run plugins: "${path}" cannot be started (set KODEL_NODE to a node of ${MIN_NODE.join(".")} or later)`,
      undefined,
      { plugin: null },
    );
  }
  const m = /^v(\d+)\.(\d+)\./.exec(version);
  const major = Number(m?.[1] ?? 0);
  const minor = Number(m?.[2] ?? 0);
  if (major < MIN_NODE[0] || (major === MIN_NODE[0] && minor < MIN_NODE[1])) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugins need Node ${MIN_NODE.join(".")} or later; "${path}" is ${version}`,
      undefined,
      { plugin: null },
    );
  }
  const info = { path, version };
  nodeCache.set(path, info);
  return info;
}

export interface PluginProcessOptions {
  plugin: string;
  /** The host script (`kodel-plugin-host.js`, or `plugin-host.ts` in development). */
  hostScript: string;
  /** The verified copy of the plugin: the only code the process may read. */
  root: string;
  /** The entry module, absolute, inside `root`. */
  entry: string;
  /** The plugin's own writable folder. */
  storageDir: string;
  /** The values of the variables the manifest declares (from the secret store or the node's environment). */
  env: Record<string, string>;
  options: Record<string, unknown>;
  /** The surfaces the manifest declares. */
  surfaces: string[];
  /** The surfaces this process serves, of those; all of them when absent. */
  serve?: string[];
  /** The tools the manifest declares (`tools` surface): the process serves these and no other (TASK-YX58). */
  tools?: string[];
  /** The git remotes of the project's checkout, given to the plugin as `host.project.repos`. */
  repos?: ProjectRepo[];
  /** The prefix of the task source the plugin serves (`ABC` of `ABC-12`), which its keys must carry. */
  prefix?: string;
  /** The node's sign-ins the manifest declares; the plugin may ask for these and no other. */
  credentials?: readonly string[];
  /** The current token of one of them, read when the plugin asks; undefined when the node is not signed in. */
  credential?: (name: string) => Promise<string | undefined>;
  node?: NodeInfo;
  /** Each line the plugin writes on stderr, already capped; the caller redacts and keeps it. */
  onLog?: (line: string) => void;
  /** Called once when the process ends, for whatever reason. */
  onExit?: (reason: string) => void;
  startTimeoutMs?: number;
  /** For tests: no `--permission` (Bun cannot run the host under it). */
  noPermission?: boolean;
  /**
   * What to start in place of the process (the node's sandbox around an untried plugin, TASK-M4CA); the process as it
   * is when absent. `--permission` stays inside it as a second fence.
   */
  wrap?: (spawn: { argv: string[]; cwd: string; env: Record<string, string> }) => {
    argv: string[];
    cwd: string;
    env: Record<string, string>;
  };
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

const failed = (plugin: string, message: string, extra: Record<string, unknown> = {}) =>
  new KodelError("PLUGIN_FAILED", `plugin "${plugin}": ${message}`, undefined, {
    plugin,
    ...extra,
  });

/** A started plugin process. `start` resolves once `initialize` answered. */
export class PluginProcess {
  private child: ChildProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private ended: string | undefined;
  private hostCalls = 0;
  provides: InitializeResult["provides"] = {};

  constructor(private readonly o: PluginProcessOptions) {}

  get alive(): boolean {
    return this.child !== undefined && this.ended === undefined;
  }

  async start(): Promise<void> {
    const o = this.o;
    const node = o.node ?? findNode();
    const env: Record<string, string> = {};
    for (const name of BASE_ENV) {
      const v = process.env[name];
      if (v !== undefined) env[name] = v;
    }
    Object.assign(env, o.env);
    // The permission model compares real paths (a temporary folder on macOS is behind a symlink).
    const real = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };
    const root = real(o.root);
    const hostScript = real(o.hostScript);
    const storage = real(o.storageDir);
    const entry = real(o.entry);
    const args = o.noPermission
      ? []
      : [
          "--permission",
          `--allow-fs-read=${root}`,
          `--allow-fs-read=${hostScript}`,
          `--allow-fs-read=${storage}`,
          `--allow-fs-write=${storage}`,
        ];
    args.push("--disable-warning=ExperimentalWarning", hostScript, entry, storage);
    const plain = { argv: [node.path, ...args], cwd: root, env };
    const started = o.wrap === undefined ? plain : o.wrap(plain);
    const child = spawn(started.argv[0] as string, started.argv.slice(1), {
      cwd: started.cwd,
      env: started.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    this.child = child;
    // An idle plugin does not keep a one-shot command alive; a call in flight does (`hold`).
    this.release();
    child.on("error", (e) => this.end(`it cannot be started: ${e.message}`));
    child.on("exit", (code, signal) =>
      this.end(signal ? `it was ended by ${signal}` : `it exited with code ${code}`),
    );
    child.stdin?.on("error", () => {});
    const lines = createInterface({
      input: child.stdout as NodeJS.ReadableStream,
      crlfDelay: Infinity,
    });
    lines.on("line", (line) => this.onLine(line));
    const errs = createInterface({
      input: child.stderr as NodeJS.ReadableStream,
      crlfDelay: Infinity,
    });
    errs.on("line", (line) => o.onLog?.(line.slice(0, 4_000)));
    let result: InitializeResult | undefined;
    try {
      result = (await this.request(
        "initialize",
        {
          api: PLUGIN_API_SUPPORTED[1],
          options: o.options,
          surfaces: o.surfaces,
          ...(o.serve === undefined ? {} : { serve: o.serve }),
          ...(o.tools === undefined ? {} : { tools: o.tools }),
          project: { repos: o.repos ?? [] },
          env: Object.keys(o.env),
          credentials: [...(o.credentials ?? [])],
          ...(o.prefix === undefined ? {} : { prefix: o.prefix }),
        },
        o.startTimeoutMs ?? PROTOCOL_LIMITS.startMs,
      )) as InitializeResult | undefined;
    } catch (error) {
      // A plugin that refused to start is ended here: its caller keeps no handle on it, and a process left
      // running would be started again by the next call, one more each time.
      this.kill(`it did not start: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
    const api = (result as { api?: unknown } | undefined)?.api;
    if (typeof api !== "number" || api < PLUGIN_API_SUPPORTED[0] || api > PLUGIN_API_SUPPORTED[1]) {
      this.kill("it answered initialize with an api this kodel does not speak");
      throw new KodelError(
        "PLUGIN_API_UNSUPPORTED",
        `plugin "${o.plugin}" answered with api ${String(api)}; this kodel supports ${PLUGIN_API_SUPPORTED.join("-")}`,
        undefined,
        { plugin: o.plugin, api, supported: [...PLUGIN_API_SUPPORTED] },
      );
    }
    this.provides = result?.provides ?? {};
  }

  /**
   * One call. Past `timeoutMs` the process is killed and every call in flight fails: a plugin that
   * does not answer in time cannot be trusted to answer the next one either.
   */
  request(
    method: string,
    params: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.ended !== undefined) return Promise.reject(failed(this.o.plugin, this.ended));
    const child = this.child;
    if (!child?.stdin) return Promise.reject(failed(this.o.plugin, "it is not started"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.kill(`${method} did not answer within ${Math.round(timeoutMs / 1000)} s`);
      }, timeoutMs);
      timer.unref?.();
      const cancel = () => {
        this.notify("$/cancel", { id });
        const p = this.pending.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(failed(this.o.plugin, `${method} was cancelled`));
      };
      // A long-lived signal (a session's) outlives many calls: each call takes its listener away when it settles.
      const settled = () => signal?.removeEventListener("abort", cancel);
      this.pending.set(id, {
        resolve: (v) => {
          settled();
          resolve(v);
          this.release();
        },
        reject: (e) => {
          settled();
          reject(e);
          this.release();
        },
        timer,
        method,
      });
      this.hold();
      if (signal) {
        if (signal.aborted) cancel();
        else signal.addEventListener("abort", cancel, { once: true });
      }
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private handles(): { ref?: () => void; unref?: () => void }[] {
    const c = this.child;
    if (!c) return [];
    return [c, c.stdin, c.stdout, c.stderr] as unknown as {
      ref?: () => void;
      unref?: () => void;
    }[];
  }

  private hold(): void {
    for (const h of this.handles()) h?.ref?.();
  }

  private release(): void {
    if (this.pending.size > 0) return;
    for (const h of this.handles()) h?.unref?.();
  }

  private notify(method: string, params: unknown): void {
    if (this.ended !== undefined) return;
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private onLine(line: string): void {
    const msg = parsePluginLine(line);
    if (msg === undefined) {
      this.kill("it wrote something on stdout that is not a protocol message");
      return;
    }
    if (!("id" in msg)) return; // a notification from the plugin; none are defined yet
    if ("method" in msg) {
      void this.answerHost(msg);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(msg.id);
    if ("error" in msg) p.reject(this.toError(p.method, msg.error));
    else p.resolve(msg.result);
  }

  /** A call of the plugin to Kodel. A failure is an answer to the plugin, never a failure of Kodel's call. */
  private async answerHost(req: RpcPluginRequest): Promise<void> {
    const reply = (body: { result: unknown } | { error: RpcError }) => {
      if (this.ended !== undefined) return;
      this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, ...body })}\n`);
    };
    if (this.hostCalls >= MAX_HOST_CALLS) {
      this.kill(`it asked kodel more than ${MAX_HOST_CALLS} things at once`);
      return;
    }
    if (!(HOST_METHODS as readonly string[]).includes(req.method)) {
      reply({ error: { code: -32601, message: `${req.method} is not a method of kodel` } });
      return;
    }
    const name = (req.params as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string" || !(this.o.credentials ?? []).includes(name)) {
      reply({
        error: {
          code: -32602,
          message: `the manifest does not declare the credential ${JSON.stringify(name)}`,
          data: { code: "PLUGIN_INVALID" },
        },
      });
      return;
    }
    this.hostCalls += 1;
    try {
      const token = await (this.o.credential?.(name) ?? Promise.resolve(undefined));
      reply({ result: { token: token ?? null } });
    } catch (e) {
      reply({
        error: {
          code: -32000,
          message: `kodel could not read its ${name} sign-in: ${(e as Error).message ?? String(e)}`,
        },
      });
    } finally {
      this.hostCalls -= 1;
    }
  }

  private toError(method: string, e: RpcError): KodelError {
    const code = e.data?.code;
    const plugin = this.o.plugin;
    if (method === "initialize") {
      return new KodelError(
        code === "PLUGIN_INVALID" ? "PLUGIN_INVALID" : "PLUGIN_FAILED",
        `plugin "${plugin}" did not start: ${e.message}`,
        undefined,
        { plugin, issues: [e.message] },
      );
    }
    // A code host answers with the code host's codes, a tracker with the task codes; never one of the other's.
    const surfaceCodes = method.startsWith("code.") ? PLUGIN_CODE_CODES : PLUGIN_TASK_CODES;
    if (code !== undefined && (surfaceCodes as readonly string[]).includes(code)) {
      return new KodelError(code as KodelError["code"], e.message, undefined, {
        ...(e.data?.details ?? {}),
        plugin,
      });
    }
    const fallback = method.startsWith("code.") ? "CODE_ADAPTER_FAILED" : "TASK_ADAPTER_FAILED";
    return new KodelError(fallback, `plugin "${plugin}": ${e.message}`, undefined, {
      plugin,
      ...(code !== undefined ? { plugin_code: code } : {}),
    });
  }

  /** End the process and fail every call in flight. */
  kill(reason: string): void {
    const child = this.child;
    if (child && this.ended === undefined) {
      if (process.platform === "win32" || !child.pid) child.kill("SIGKILL");
      else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          killTree(child);
        }
      }
    }
    this.end(reason);
  }

  /** Close stdin and give the plugin a moment to end on its own. */
  async stop(graceMs = 1_000): Promise<void> {
    const child = this.child;
    if (!child || this.ended !== undefined) return;
    // Held while it ends, so a command that waits for it is not left with nothing to wait on.
    this.hold();
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        this.kill("it did not end after its input closed");
        resolve();
      }, graceMs);
      child.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
      child.stdin?.end();
    });
  }

  private end(reason: string): void {
    if (this.ended !== undefined) return;
    this.ended = reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(failed(this.o.plugin, reason));
      this.pending.delete(id);
    }
    this.o.onExit?.(reason);
  }
}
