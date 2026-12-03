/**
 * The desktop window's path against a real node: `kodel daemon run` as a process, reached the way the desktop app
 * reaches it (over the node's unix socket, `transport` auth, no token), through `@kodel-ai/node-client` itself. An
 * empty folder becomes a project with tasks on; a task is created, read and commented on; its start asks first; a
 * session is opened on it; the board's reads (runs, inbox, workers) answer. Skipped with its reason where a socket
 * or a port cannot be bound or inside a kodel agent session; `KODEL_REQUIRE_NODE=1` makes a skip a failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { ApiError, createNodeClient } from "@kodel-ai/node-client";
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
      (e): e is [string, string] => !e[0].startsWith("KODEL_") && e[1] !== undefined,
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
      child = spawn("bun", [main, "daemon", "run", "--port", "0", "--host", "127.0.0.1"], {
        env: { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir },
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

      // Onboarding: the empty folder becomes a project, then its tracker is turned on.
      const added = await node.addProject(folder);
      expect(added.project.id).toBe("app");
      expect(added.init).toEqual({ git: true, kodel: true });
      await until("the project is open", async () => {
        try {
          await node.tasks("app");
          return true;
        } catch (error) {
          if (error instanceof ApiError && error.code === "tasks_off") return true;
          throw error;
        }
      });
      const set = await node.setProjectSettings("app", { tasks: true });
      expect(set.settings).toEqual({ tasks: true });
      node.setProject("app");
      await until("the tasks answer", async () => {
        const tasks = await node.tasks();
        return tasks.status === "ready" ? tasks : undefined;
      });

      // The board: a task is created, listed, read and commented on.
      const key = await node.createTask({ title: "Say hello", body: "Print hello." });
      const listed = await node.tasks();
      expect(JSON.stringify(listed)).toContain(key);
      const card = await node.task(key);
      expect(JSON.stringify(card)).toContain("Say hello");
      await node.commentTask(key, "Mention the board.");
      expect(JSON.stringify(await node.task(key))).toContain("Mention the board.");

      // A fresh project cannot start anything yet: its engines block is empty, so the pipeline's start needs a
      // terminal (refused under Bun) and no engine can open a session. The main scenario lifts both.
      const start = await node.startTask(key, {});
      expect(start.step === "done" && start.result.status).toBe("refused");
      expect(await node.workerEngines()).toEqual([]);
      const session = await node
        .startWorker({ text: "Say hello.", task: key, request_id: "e2e-1" })
        .catch((error: unknown) => error);
      expect(session instanceof ApiError && session.message).toContain("worker: sdk");

      // The reads of the workspace answer.
      expect(Array.isArray((await node.sessions()).sessions)).toBe(true);
      expect(Array.isArray(await node.workers())).toBe(true);
      expect(Array.isArray(await node.inbox())).toBe(true);
    },
    120_000,
  );
});
