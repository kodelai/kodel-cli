/**
 * `kodel web`: the server, the pairing code a person scans, and the list of paired devices. The server
 * itself may run with no terminal (under a service manager); a pairing code is shown only to a person
 * at one, so a program that starts the server gets no way in from it.
 */
import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { claudeConfigDir, findSessionLog, firstCwd } from "@kodel-ai/local/history";
import type { DecidedVia, Decision, RunState } from "@kodel-ai/pipeline-core";
import { renderUnicodeCompact } from "uqr";
import { type CancelPorts, cancelRun } from "../cancel-run";
import { plain } from "../plain";
import type { DecisionSource, DecisionTools } from "../tui/decide";
import { addComment, type GateSource, loadDiff, loadRunCard, removeComment } from "../tui/gate";
import { loadSessions, type SessionSource } from "../tui/load";
import type { TuiOptions } from "../tui/run";
import type { GateDetail, LogEntry } from "../tui/session";
import {
  AskError,
  type Asker,
  type AskRef,
  type AskTarget,
  type AskThread,
  type AskTurn,
} from "./ask";
import { type Device, DeviceStore } from "./devices";
import type { WebApi } from "./handler";
import { NODE_MCP_PATH } from "./mcp-http";
import { type McpToken, type TokenAccess, TokenStore } from "./tokens";

export const DEFAULT_PORT = 4317;

/** A run as `kodel ack` reads and accepts it; `LocalRun` fits it. */
export interface AckSource {
  open(runId: string): Promise<
    | {
        state(): Promise<RunState>;
        integrityStatus(): Promise<"ok" | "modified" | "unknown">;
        acknowledge(note?: string, source?: DecidedVia): Promise<Decision>;
      }
    | undefined
  >;
}

/** The longest text of a state shown to a person; the rest is cut. */
const STATE_SHOWN = 40_000;

/** The fingerprint of a state as a look read it: what an acceptance must still find. */
const seenOf = (state: RunState): string =>
  createHash("sha256").update(JSON.stringify(state)).digest("hex");

/** A run changed outside kodel, as the page shows it and accepts it (`kodel ack`). */
export function handEditApi(host: AckSource): NonNullable<WebApi["handEdit"]> {
  return {
    async look(runId) {
      const run = await host.open(runId).catch(() => undefined);
      if (!run) return { kind: "missing" };
      const state = await run.state();
      if (
        state.status === "completed" ||
        state.status === "failed" ||
        state.status === "canceled"
      ) {
        return { kind: "ended" };
      }
      if ((await run.integrityStatus()) !== "modified") return { kind: "ok" };
      const text = JSON.stringify(state, null, 2);
      return {
        kind: "modified",
        look: {
          message: `The state of run ${runId} is not the one kodel wrote last: it was changed outside kodel. kodel keeps only a fingerprint of what it wrote, so the earlier state cannot be shown; this is the state as it reads now.`,
          status: state.status,
          at: state.active.map((v) => `${v.node}#${v.attempt}`),
          state: text.length > STATE_SHOWN ? `${text.slice(0, STATE_SHOWN)}\n…` : text,
        },
        seen: seenOf(state),
      };
    },
    async accept(runId, note, source, seen) {
      const run = await host.open(runId);
      if (!run) return { ok: false, code: "unknown_run", message: "There is no such run." };
      // The person accepts the state they were shown: one changed again since then (or that no longer reads) was never
      // seen, so it is not taken.
      const now = await run.state().catch(() => undefined);
      if (now === undefined || seenOf(now) !== seen) {
        return {
          ok: false,
          code: "state_changed",
          message: `The state of run ${runId} changed again after it was shown; look at it again before accepting it.`,
        };
      }
      const done = await run.acknowledge(note, source);
      return done.ok
        ? { ok: true }
        : { ok: false, code: done.error.code, message: done.error.message };
    },
  };
}

/** What a project's server reads and does: the same functions the terminal UI is given. */
export function projectApi(
  host: SessionSource & GateSource & DecisionSource & AckSource,
  root: string,
  tools: Pick<DecisionTools, "check" | "decide">,
  asker?: Asker,
  tasks?: TaskReaders,
  cancelPorts?: () => Promise<CancelPorts>,
): WebApi {
  return {
    ...(cancelPorts
      ? {
          cancel: async (runId: string, reason: string, source?: DecidedVia) => {
            const answer = await cancelRun(await cancelPorts(), {
              runId,
              reason,
              ...(source === undefined ? {} : { source }),
            });
            return answer.ok
              ? answer
              : { ok: false as const, code: answer.error.code, message: answer.error.message };
          },
        }
      : {}),
    ...(tasks ? webTasks(tasks) : {}),
    ...(asker
      ? {
          ask: (runId: string, question: string, refs: AskRef[]) =>
            asker.ask(runId, question, refs),
          askThread: (runId: string) => asker.thread(runId),
        }
      : {}),
    handEdit: handEditApi(host),
    source: "project",
    project: root.split(/[\\/]/).filter(Boolean).pop() ?? root,
    sessions: () => loadSessions(host, Date.now()),
    detail: (runId, pick) => loadRunCard(host, runId, Date.now(), pick),
    diff: (runId, path, options) => loadDiff(host, runId, path, options),
    addComment: (runId, node, attempt, comment) => addComment(host, runId, node, attempt, comment),
    deleteComment: (runId, node, attempt, index) =>
      removeComment(host, runId, node, attempt, index),
    check: tools.check,
    decide: tools.decide,
  };
}

/**
 * The Claude Code session a run was last worked in, and the directory it ran in: Claude Code keeps a
 * session under the folder of that directory, so a resume must start there.
 */
export async function locateRunSession(
  host: SessionSource,
  root: string,
  runId: string,
  store: string = join(claudeConfigDir(), "projects"),
): Promise<AskTarget> {
  const { sessions } = await loadSessions(host, Date.now());
  const run = sessions.find((s) => s.id === runId);
  if (!run) return { ok: false, message: "There is no such run." };
  const id = run.agentSession?.id;
  if (!id) {
    return {
      ok: false,
      message: "No Claude Code session is known for this run: there is no one to ask.",
    };
  }
  const log = await findSessionLog(store, [root, ...(run.workdir ? [run.workdir] : [])], id);
  if (!log) {
    return {
      ok: false,
      message: "The log of the run's Claude Code session is not on this machine.",
    };
  }
  const cwd = await firstCwd(log);
  if (!cwd) return { ok: false, message: "The log of the run's session names no directory." };
  const there = await stat(cwd).then(
    (info) => info.isDirectory(),
    () => false,
  );
  if (!there) {
    return { ok: false, message: `The directory the session ran in is gone: ${plain(cwd)}` };
  }
  return { ok: true, sessionId: id, cwd };
}

/** Sample answers: the demo has no agent, so a question gets a reply that says so, after a pause. */
function demoAsker(): Pick<WebApi, "ask" | "askThread"> {
  const threads = new Map<string, AskTurn[]>();
  const thread = async (runId: string): Promise<AskThread> => ({
    turns: (threads.get(runId) ?? []).map((t) => ({ ...t, tools: [...t.tools] })),
  });
  return {
    askThread: thread,
    ask: async (runId, question, refs) => {
      const turns = threads.get(runId) ?? [];
      if (turns.some((t) => t.state === "running")) {
        throw new AskError("busy", "The agent is still answering the last question.");
      }
      const turn: AskTurn = {
        question,
        ...(refs.length > 0 ? { refs } : {}),
        at: Date.now(),
        state: "running",
        answer: "",
        tools: [],
      };
      turns.push(turn);
      threads.set(runId, turns);
      setTimeout(() => turn.tools.push("Read packages/cli/src/format.ts"), 700);
      setTimeout(() => {
        turn.state = "done";
        turn.answer =
          "This is sample data, so no agent answers here. In a project with `web: { ask: true }` " +
          "a read-only copy of the run's Claude Code session answers, with what it read listed above.";
      }, 2_000);
      return thread(runId);
    },
  };
}

/** The sample run that is going on, with a subagent in its log: the terminal's sample has none. */
function withSampleSubagent(d: GateDetail | undefined): GateDetail | undefined {
  const log = d?.agentLog;
  if (!d || !log || log.length < 3) return d;
  const at = Math.round(((log.at(-2)?.ts ?? 0) + (log.at(-3)?.ts ?? 0)) / 2);
  const call = (ts: number, tool: string, text: string): LogEntry => ({
    ts,
    kind: "call",
    tool,
    text,
    result: { ok: true, ms: 40 },
  });
  const subagent: LogEntry = {
    ts: at,
    kind: "subagent",
    text: "Find every place that counts the wait timeout",
    children: [
      { ts: at - 40_000, kind: "text", text: "I will search for the timeout in the wait command." },
      call(at - 35_000, "Grep", "timeout packages/cli/src"),
      call(at - 25_000, "Read", "packages/cli/src/wait.ts"),
      {
        ts: at - 5_000,
        kind: "text",
        text: "Two places: `waitFor` starts the clock, and `poll` restarts it after each answer.",
      },
    ],
  };
  const agentLog = [...log, subagent].sort((a, b) => a.ts - b.ts);
  return { ...d, agentLog };
}

/** A plan the sample run changed: a Markdown file, so the web app can show it rendered. */
function sampleMarkdownDiff(path: string): string {
  const lines = [
    "# Make `kodel status` readable",
    "",
    "## Goal",
    "",
    "One short line per run, so twenty runs fit on a screen.",
    "",
    "## Plan",
    "",
    "1. Add `shortLine(task, max)` to `format.ts`.",
    "2. Use it in `status`; keep the old output behind `--full`.",
    "3. Test a long task, a task with new lines and an empty task.",
    "",
    "## Out of scope",
    "",
    "- Colours: the table stays plain.",
  ];
  return [
    `diff --git a/${path} b/${path}`,
    "@@ -1,12 +1,15 @@",
    ...lines.slice(0, 6).map((l) => ` ${l}`),
    ...lines.slice(6, 12).map((l) => `+${l}`),
    "-Nothing planned yet.",
    ...lines.slice(12).map((l) => ` ${l}`),
    "",
  ].join("\n");
}

/** What the terminal reads and writes of tasks (`tuiTaskOptions`). */
export type TaskReaders = Pick<
  TuiOptions,
  "loadTasks" | "loadTask" | "addTaskComment" | "createTask" | "publishTask" | "approveTask"
>;

/** The tasks part of the web API, from the terminal's readers. */
function webTasks(
  t: TaskReaders,
): Pick<
  WebApi,
  "tasks" | "task" | "addTaskComment" | "createTask" | "publishTask" | "approveTask"
> {
  const { loadTasks, loadTask, addTaskComment, createTask, publishTask, approveTask } = t;
  if (!loadTasks || !loadTask) return {};
  return {
    tasks: loadTasks,
    task: loadTask,
    ...(addTaskComment ? { addTaskComment } : {}),
    ...(createTask ? { createTask } : {}),
    ...(publishTask ? { publishTask } : {}),
    ...(approveTask ? { approveTask } : {}),
  };
}

/** Sample runs: comments move them around in memory, and nothing can be decided. */
export async function demoApi(start: number): Promise<WebApi> {
  const demo = await import("../tui/demo");
  return {
    source: "demo",
    project: "demo",
    ...webTasks((await import("../tui/tasks-open")).tuiTaskOptions("demo", start)),
    ...demoAsker(),
    sessions: async () => demo.demoSessions(start),
    detail: async (runId) =>
      demo.demoGateDetail(runId, start) ?? withSampleSubagent(demo.demoRunningDetail(runId, start)),
    diff: async (_runId, path) =>
      path.endsWith(".md")
        ? { kind: "text", text: sampleMarkdownDiff(path), truncated: false }
        : demo.demoDiff(path),
    addComment: (runId, _node, _attempt, comment) => demo.demoAddComment(runId, comment),
    deleteComment: (runId, _node, _attempt, index) => demo.demoDeleteComment(runId, index),
  };
}

export interface WebIo {
  out(text: string): void;
  err(text: string): void;
  interactive: boolean;
}

/** Where the devices and the server's address are kept: `<state base>/web`. */
export const webDir = (base: string) => join(base, "web");

/** The threads of questions of one project: runs are named per project, so each has its own folder. */
export const askDir = (base: string, root: string) =>
  join(webDir(base), "asks", createHash("sha256").update(root).digest("hex").slice(0, 16));

export const isLoopback = (host: string) =>
  host === "127.0.0.1" || host === "::1" || host === "localhost" || host.startsWith("127.");

/** Tailscale hands out addresses from 100.64.0.0/10: such an address is the one a phone reaches. */
const isTailscale = (ip: string) => {
  const [a, b] = ip.split(".").map(Number);
  return a === 100 && b !== undefined && b >= 64 && b < 128;
};

/** The addresses the server can be opened at, the likeliest first. */
export function addressesOf(host: string, port: number): string[] {
  if (host !== "0.0.0.0" && host !== "::") {
    const shown = host.includes(":") ? `[${host}]` : host;
    return [`http://${shown}:${port}`];
  }
  const found: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === "IPv4" && !a.internal) found.push(a.address);
    }
  }
  found.sort((x, y) => Number(isTailscale(y)) - Number(isTailscale(x)));
  return [...found, "127.0.0.1"].map((ip) => `http://${ip}:${port}`);
}

/** The address of the server that runs now, kept so that `kodel web pair` can put it in the code. */
export async function rememberAddress(dir: string, url: string): Promise<void> {
  await writeFile(
    join(dir, "server.json"),
    `${JSON.stringify({ v: 1, url, pid: process.pid })}\n`,
    { mode: 0o600 },
  ).catch(() => undefined);
}

export async function rememberedAddress(dir: string): Promise<string | undefined> {
  try {
    const data = JSON.parse(await readFile(join(dir, "server.json"), "utf8")) as { url?: unknown };
    return typeof data.url === "string" ? data.url : undefined;
  } catch {
    return undefined;
  }
}

/** Devices are kept in the state base, not in the project: a paired device opens every project of the machine. */
export const PAIRING_SCOPE =
  "Pairing is for this machine: a paired device opens the web UI of every project here, not only this one.";

export async function printPairing(io: WebIo, devices: DeviceStore, url: string | undefined) {
  const { code, expiresAt } = await devices.createPairing();
  const minutes = Math.round((expiresAt - Date.now()) / 60_000);
  if (url === undefined) {
    io.out(
      `Pairing code (one use, ${minutes} minutes): ${code}\nOpen the web UI's address with #pair=${code} at the end.\n${PAIRING_SCOPE}\n`,
    );
    return;
  }
  const link = `${url.replace(/\/+$/, "")}/#pair=${code}`;
  io.out(`\nScan with your phone to pair a new device (one use, ${minutes} minutes):\n\n`);
  io.out(`${renderUnicodeCompact(link, { border: 2 })}\n\n`);
  io.out(`or open ${link}\n${PAIRING_SCOPE}\n\n`);
}

export async function pairCommand(io: WebIo, base: string, url: string | undefined) {
  const dir = webDir(base);
  const devices = new DeviceStore(dir);
  await printPairing(io, devices, url ?? (await rememberedAddress(dir)));
}

export function formatDevices(list: Device[]): string {
  if (list.length === 0) return "No devices are paired. Pair one with `kodel web pair`.\n";
  const when = (ts: number | undefined) =>
    ts === undefined ? "-" : new Date(ts).toISOString().slice(0, 16).replace("T", " ");
  const lines = list.map(
    (d) =>
      `${d.id}  ${plain(d.name).padEnd(20)}  paired ${when(d.createdAt)}  seen ${when(d.lastSeenAt)}`,
  );
  return `${lines.join("\n")}\n`;
}

/** Makes a token for an MCP client and shows it once, with the line that connects Claude Code. */
export async function tokenAddCommand(
  io: WebIo,
  base: string,
  input: { name: string } & TokenAccess,
): Promise<void> {
  const dir = webDir(base);
  const { token, info } = await new TokenStore(dir).add(input);
  const address = (await rememberedAddress(dir)) ?? "http://<this machine>:4317";
  io.out(
    `Token ${info.id} for "${plain(info.name)}" (${accessLine(info)}). It is shown once:\n\n  ${token}\n\n` +
      `Claude Code on the other machine:\n\n  claude mcp add --transport http --scope user kodel ${address}${NODE_MCP_PATH} --header "Authorization: Bearer ${token}"\n\n` +
      `The node serves it while MCP access is on (its window, or kodel daemon run --mcp). Revoke it with: kodel web token revoke ${info.id}\n`,
  );
}

/** What a token allows, in one line. */
export function accessLine(t: TokenAccess): string {
  const rights =
    t.rights === "all" ? "everything" : ["see", ...t.rights.filter((r) => r !== "see")].join(", ");
  const projects = t.projects === "all" ? "every project" : t.projects.join(", ");
  return `${rights}; ${projects}`;
}

export function formatTokens(list: McpToken[]): string {
  if (list.length === 0) return "No tokens. Make one with: kodel web token add --name <client>\n";
  const when = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  return `${list
    .map(
      (t) =>
        `${t.id}  ${plain(t.name)}  ${plain(accessLine(t))}  made ${when(t.createdAt)}${t.lastUsedAt === undefined ? "" : `  used ${when(t.lastUsedAt)}`}`,
    )
    .join("\n")}\n`;
}
