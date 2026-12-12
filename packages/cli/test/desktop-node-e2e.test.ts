/**
 * The desktop window's path against a real node: `kodel daemon run` as a process, reached the way the desktop app
 * reaches it (over the node's unix socket, `transport` auth, no token), through `@kodel-ai/node-client` itself. An
 * empty folder becomes a project with tasks on; a task is created, read and commented on; its start asks first; a
 * session is opened on it; the board's reads (runs, inbox, workers) answer; a manager's tools open and stop a session that
 * the window lists. Skipped with its reason where a socket
 * or a port cannot be bound or inside a kodel agent session; `KODEL_REQUIRE_NODE=1` makes a skip a failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { createNodeClient } from "@kodel-ai/node-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { daemonRunRefused } from "./web-source";

const why: string | undefined = await new Promise<string | undefined>((resolve) => {
  if (process.platform === "win32") {
    resolve("the node has no unix socket on Windows");
    return;
  }
  const probe = createNetServer();
  probe.once("error", (error) =>
    resolve(`a loopback port cannot be bound here (${error.message})`),
  );
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(daemonRunRefused)));
});
const required = process.env.KODEL_REQUIRE_NODE === "1";
if (why !== undefined) console.log(`skipped: the desktop end-to-end test: ${why}`);
const e2e = test.skipIf(why !== undefined);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, get: () => Promise<T | undefined>, ms = 25_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const got = await get();
      if (got !== undefined) return got;
    } catch (error) {
      last = error;
    }
    await wait(200);
  }
  throw new Error(`not in time: ${what}${last instanceof Error ? ` (${last.message})` : ""}`);
}

/** A short folder: the node's socket path must fit the limit of a unix socket. */
const shortDir = () => mkdtempSync(join("/tmp", "kdk-e2e-"));

const withoutEngine = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      // The sandbox's mode passes (TASK-M4CA): the fake engine is not signed in for a sandbox.
      (e): e is [string, string] =>
        (!e[0].startsWith("KODEL_") || e[0] === "KODEL_SANDBOX") && e[1] !== undefined,
    ),
  );

describe("the desktop window's path against a real node", () => {
  let stateDir: string;
  let outside: string;
  let child: ChildProcess | undefined;
  beforeEach(() => {
    if (why === undefined) {
      stateDir = shortDir();
      outside = shortDir();
    }
  });
  afterEach(() => {
    child?.kill("SIGKILL");
    child = undefined;
    for (const dir of [stateDir, outside]) {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  });

  if (required && why !== undefined) {
    test("desktop_e2e_a_task_from_an_empty_folder_to_a_session (KODEL_REQUIRE_NODE)", () => {
      throw new Error(`KODEL_REQUIRE_NODE=1: a skip is a failure (${why})`);
    });
    return;
  }

  e2e(
    "desktop_e2e_a_task_from_an_empty_folder_to_a_session",
    async () => {
      const main = join(import.meta.dir, "..", "src", "main.ts");
      const folder = join(outside, "app");
      mkdirSync(folder);
      // A claude the node finds on its PATH, which says its version and starts nothing real.
      const bin = join(outside, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "claude"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.335 (Claude Code)"; exit 0; fi\nexec sleep 20\n',
        { mode: 0o755 },
      );
      // bun alone from its folder: other engines may be installed beside it.
      symlinkSync(process.execPath, join(bin, "bun"));
      const path = [bin, "/usr/bin", "/bin"].join(":");
      child = spawn("bun", [main, "daemon", "run", "--port", "0", "--host", "127.0.0.1"], {
        env: { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir, PATH: path },
        stdio: "pipe",
      });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (d: Buffer) => {
          out += d.toString();
        });
      }
      const socket = await until("the node's socket", async () => {
        const path = /local sign-in: (\S+)/.exec(out)?.[1];
        return path !== undefined && existsSync(path) ? path : undefined;
      });

      // As the desktop app: the transport is the way in, and nothing is added to a call.
      const node = createNodeClient({
        baseUrl: "http://node",
        auth: { kind: "transport" },
        fetch: (input, init) => fetch(input, { ...init, unix: socket } as RequestInit),
      });
      // The socket is up a few milliseconds before the node answers.
      await until("the node is up", () => node.projects());

      // Onboarding: the empty folder becomes a project; its tasks are on from the start (TASK-SCVH).
      const added = await node.addProject(folder);
      expect(added.project.id).toBe("app");
      expect(added.init).toEqual({ git: true, kodel: true });
      // The settings are the node's, read and kept under its state base; the default keeps the tasks in home.
      expect((await node.projectSettings("app")).settings).toEqual({
        tasks: {
          store: "home",
          sources: [
            { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
          ],
          default_create: "local",
        },
        agents: { max_runs: 1, max_parallel: 8 },
        pipelines: { store: "home", chosen: false },
        // A folder that was there is the person's to pull: only a checkout the node cloned is kept up to date.
        sync: { enabled: false, interval_s: 60 },
      });
      // A change of them opens the project again at the node's next look: made before it first opens it.
      const set = await node.setProjectSettings("app", {
        tasks: { sources: [{ kind: "local", prefix: "APP" }] },
      });
      expect(set.settings.tasks.sources).toEqual([
        {
          kind: "local",
          name: "local",
          prefix: "APP",
          options: {},
          create: "agent",
          transition: "agent",
        },
      ]);
      expect(set.tasks_folder).not.toContain(folder);
      await until("the project is open", async () => {
        return (await node.tasks("app")).status === "ready" ? true : undefined;
      });
      // A session works in a worktree of the project's commit: the person makes the first one (an unborn branch has
      // none to cut it from).
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd: folder,
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@t",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@t",
          },
        });
      mkdirSync(join(folder, ".kodel", "pipelines"), { recursive: true });
      copyFileSync(
        join(import.meta.dir, "..", "..", "..", "examples", "pipelines", "feature.yaml"),
        join(folder, ".kodel", "pipelines", "feature.yaml"),
      );
      git("add", "-A");
      git("commit", "-qm", "Start");
      node.setProject("app");
      // The start below is the person's, by hand: the queue of the project is paused first, so the node does not start
      // the task on its own once it sees the pipeline (autostart is on by default).
      await node.pauseQueue(true, "app");
      await until("the tasks answer", async () => {
        const tasks = await node.tasks();
        return tasks.status === "ready" ? tasks : undefined;
      });

      // The board: a task is created, listed, read and commented on.
      // The node may have opened the project before the settings changed, and opens it again at its next look: the
      // task is made once it reads them (its key has their prefix), so nothing below meets a project being rebuilt.
      const key = await until("the settings are read", async () => {
        const made = await node.createTask({ title: "Say hello", body: "Print hello." });
        return made.startsWith("APP-") ? made : undefined;
      });
      const listed = await node.tasks();
      expect(JSON.stringify(listed)).toContain(key);
      const card = await node.task(key);
      expect(JSON.stringify(card)).toContain("Say hello");
      await node.commentTask(key, "Mention the board.");
      expect(JSON.stringify(await node.task(key))).toContain("Mention the board.");

      // A fresh project starts agents with nothing in its config: the engines found on the node's machine, driven
      // over their own protocol (worker: sdk).
      expect(await node.workerEngines()).toEqual([{ name: "claude", default: true }]);
      // "Run pipeline": the start asks first, with the project's pipeline and no choice of engine (one is found).
      const asked = await node.startTask(key, {});
      if (asked.step !== "confirm")
        throw new Error(`no confirmation asked: ${JSON.stringify(asked)}`);
      expect(asked.pipelines).toEqual(["feature"]);
      expect(asked.engines).toBeUndefined();
      const started = await node.startTask(key, { flow: asked.flow });
      expect(started.step === "done" && started.result.status).toBe("started");

      // "Open session": a session on the task, with no pipeline.
      const opened = await node.startWorker({ text: "Say hello.", task: key, request_id: "e2e-1" });
      if (!("worker" in opened)) throw new Error(`no session: ${JSON.stringify(opened)}`);
      expect([opened.worker.mode, opened.worker.engine, opened.worker.task]).toEqual([
        "sdk",
        "claude",
        key,
      ]);
      expect((await node.workers()).map((w) => w.wid)).toContain(opened.worker.wid);

      // The reads of the workspace answer.
      expect(Array.isArray((await node.sessions()).sessions)).toBe(true);
      expect(Array.isArray(await node.inbox())).toBe(true);

      // A manager opens a session through its tools (TASK-W6WY), where the project lets it: the session is one like
      // any other, and the window lists it. The manager's own conversation needs a model; its tools do not.
      // A project of the node keeps its config in its folder under the state base, outside git.
      const config = join(stateDir, "projects", "app", "config.yaml");
      const text = readFileSync(config, "utf8");
      if (/^decisions:/m.test(text)) throw new Error("the config already has a decisions block");
      writeFileSync(
        config,
        `${text}${text.endsWith("\n") ? "" : "\n"}decisions:\n  agent:\n    start_task: true\n    stop_agent: true\ncommands:\n  hello: echo hello from the manager\n`,
      );
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [main, "--root", folder, "mcp", "--role", "manager"],
        cwd: folder,
        env: { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir, PATH: path },
        stderr: "pipe",
      });
      const manager = new Client({ name: "e2e-manager", version: "0" });
      await manager.connect(transport);
      try {
        const tool = async (name: string, args: Record<string, unknown>) => {
          const result = await manager.callTool({ name, arguments: args });
          const body = (result.content as { text?: string }[]).map((c) => c.text ?? "").join("");
          return JSON.parse(body) as Record<string, unknown>;
        };
        const byManager = await tool("manager_session_start", { task: key });
        expect(byManager).toMatchObject({ ok: true, started: true, task: key, engine: "claude" });
        const wid = String(byManager.wid);
        expect((await node.workers()).map((w) => w.wid)).toContain(wid);
        const listed = await tool("manager_sessions", {});
        expect(JSON.stringify(listed.sessions)).toContain(wid);
        expect(await tool("manager_session_log", { wid })).toMatchObject({ ok: true });
        // TASK-WSPC: the manager reads a file of the session's worktree and runs a named command there.
        const workspaces = await tool("manager_workspaces", {});
        expect(JSON.stringify(workspaces.workspaces)).toContain(`session:${wid}`);
        const read = await tool("manager_file_read", {
          workspace: `session:${wid}`,
          path: ".kodel/pipelines/feature.yaml",
          lines: 5,
        });
        expect(read).toMatchObject({ ok: true, workspace: `session:${wid}`, from: 1 });
        expect(String(read.text).length).toBeGreaterThan(0);
        const ran = await tool("manager_run_command", {
          workspace: `session:${wid}`,
          command: "hello",
        });
        expect(ran).toMatchObject({ ok: true, ran: true, name: "hello", exit: 0 });
        expect(String(ran.output)).toContain("hello from the manager");
        // Without decisions.agent.exec in the committed config, a command line of the manager's own is not served.
        const served = (await manager.listTools()).tools.map((t) => t.name);
        expect(served).toContain("manager_run_command");
        expect(served).not.toContain("manager_exec");
        expect(await tool("manager_session_stop", { wid })).toMatchObject({
          ok: true,
          stopped: true,
        });
      } finally {
        await manager.close();
      }
    },
    120_000,
  );
});
