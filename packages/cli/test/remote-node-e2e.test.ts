/**
 * The desktop window's path against a real node on another machine: `kodel daemon run` as a process, opened at an
 * outside address (`--url`), reached over TCP the way the desktop app reaches a remote node: a pairing code of the
 * node redeemed at `POST /v1/pair` from the node's own origin, then the device's credential as
 * `Authorization: Bearer` on every call and stream, through `@kodel-ai/node-client`'s `bearer` auth. The person at
 * that machine adds the project over its socket (as `kodel project add` does); from afar a task is created, its
 * pipeline started, a session opened on it and its stream read, the node's stream read; the person's local commands
 * answer it too (TASK-PSBC), the answers hold to the contract of `/v1` (`checkContract`), an MCP token opens nothing,
 * and a revoked device is refused at its next call. Skipped
 * with its reason where a socket or a port cannot be bound or inside a kodel agent session; `KODEL_REQUIRE_NODE=1`
 * makes a skip a failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { ApiError, createNodeClient } from "@kodel-ai/node-client";
import { checkContract } from "@kodel-ai/node-client/contract-check";
import { DeviceStore } from "../src/web/devices";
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
if (why !== undefined) console.log(`skipped: the remote node end-to-end test: ${why}`);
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

/** A free loopback port: the node is opened at `--url`, so its port must be known before it starts. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/** A short folder: the node's socket path must fit the limit of a unix socket. */
const shortDir = () => mkdtempSync(join("/tmp", "kdr-e2e-"));

const withoutEngine = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(
    Object.entries(env).filter(
      // The sandbox's mode passes (TASK-M4CA): the fake engine is not signed in for a sandbox.
      (e): e is [string, string] =>
        (!e[0].startsWith("KODEL_") || e[0] === "KODEL_SANDBOX") && e[1] !== undefined,
    ),
  );

/** The node's public address: what a TLS proxy in front of it would serve. */
const PUBLIC = "https://node.example";

describe("the desktop window's path against a remote node", () => {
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
    test("remote_node_e2e_paired_device_walks_the_main_scenario (KODEL_REQUIRE_NODE)", () => {
      throw new Error(`KODEL_REQUIRE_NODE=1: a skip is a failure (${why})`);
    });
    return;
  }

  e2e(
    "remote_node_e2e_paired_device_walks_the_main_scenario",
    async () => {
      const main = join(import.meta.dir, "..", "src", "main.ts");
      const folder = join(outside, "app");
      mkdirSync(folder);
      const bin = join(outside, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "claude"),
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.335 (Claude Code)"; exit 0; fi\nexec sleep 20\n',
        { mode: 0o755 },
      );
      const path = [bin, "/usr/bin", "/bin", join(process.execPath, "..")].join(":");
      const port = await freePort();
      child = spawn(
        "bun",
        [main, "daemon", "run", "--port", String(port), "--host", "127.0.0.1", "--url", PUBLIC],
        {
          env: { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir, PATH: path },
          stdio: "pipe",
        },
      );
      let out = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (d: Buffer) => {
          out += d.toString();
        });
      }
      const socket = await until("the node's socket", async () => {
        const at = /local sign-in: (\S+)/.exec(out)?.[1];
        return at !== undefined && existsSync(at) ? at : undefined;
      });
      const address = `http://127.0.0.1:${port}`;

      // The person at the node's machine adds the project, over the socket.
      const here = createNodeClient({
        baseUrl: "http://node",
        auth: { kind: "transport" },
        fetch: (input, init) => fetch(input, { ...init, unix: socket } as RequestInit),
      });
      await until("the node is up", () => here.projects());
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
      // An empty folder becomes a project; its first commit is the person's; then its tracker is turned on.
      expect((await here.addProject(folder)).project.id).toBe("app");
      mkdirSync(join(folder, ".kodel", "pipelines"), { recursive: true });
      copyFileSync(
        join(import.meta.dir, "..", "..", "..", "examples", "pipelines", "feature.yaml"),
        join(folder, ".kodel", "pipelines", "feature.yaml"),
      );
      git("add", "-A");
      git("commit", "-qm", "Start");
      // Tasks are always on (TASK-SCVH): the project is open once its tasks answer.
      await until("the project is open", async () =>
        (await here.tasks("app")).status === "ready" ? true : undefined,
      );

      // `kodel web pair` there: a code, which the app redeems from the node's own (public) origin, as Rust does.
      const devices = new DeviceStore(join(stateDir, "web"));
      const { code } = await devices.createPairing();
      const paired = await fetch(`${address}/v1/pair`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: PUBLIC },
        body: JSON.stringify({ code, name: "Kodel desktop on a laptop" }),
      });
      expect(paired.status).toBe(200);
      const credential = /kodel_device=([^;]+)/.exec(paired.headers.get("set-cookie") ?? "")?.[1];
      if (credential === undefined) throw new Error("the pairing set no credential");
      const device = ((await paired.json()) as { device: { id: string } }).device.id;

      // From afar, with the credential and nothing else.
      const node = createNodeClient({
        baseUrl: address,
        auth: { kind: "bearer", token: credential },
      });
      expect((await node.projects()).map((p) => p.id)).toEqual(["app"]);
      node.setProject("app");
      expect((await node.me()).device.id).toBe(device);
      await until("the tasks answer", async () => {
        const tasks = await node.tasks();
        return tasks.status === "ready" ? tasks : undefined;
      });

      // The node's stream, with the credential as its header.
      const events: string[] = [];
      const stream = node.nodeEvents({
        events: {
          node: () => events.push("node"),
          runs: () => events.push("runs"),
        },
      });
      try {
        // The node would start the task on its own (one pipeline, no rule): the device pauses the project's queue
        // first, and the person starts the task by hand (TASK-ZDXQ).
        await node.pauseQueue(true, "app");
        // The board: a task created, read and commented on.
        const key = await node.createTask({ title: "Say hello", body: "Print hello." });
        expect(JSON.stringify(await node.task(key))).toContain("Say hello");
        await node.commentTask(key, "From afar.");
        expect(JSON.stringify(await node.task(key))).toContain("From afar.");

        // "Run pipeline": asked first, then started.
        const asked = await node.startTask(key, {});
        if (asked.step !== "confirm")
          throw new Error(`no confirmation asked: ${JSON.stringify(asked)}`);
        const started = await node.startTask(key, { flow: asked.flow });
        expect(started.step === "done" && started.result.status).toBe("started");

        // "Open session": a session on the task, and its stream.
        const opened = await node.startWorker({ text: "Say hello.", task: key, request_id: "r-1" });
        if (!("worker" in opened)) throw new Error(`no session: ${JSON.stringify(opened)}`);
        expect((await node.workers()).map((w) => w.wid)).toContain(opened.worker.wid);
        let opens = 0;
        const session = node.workerEvents(opened.worker.wid, {
          open: () => {
            opens += 1;
          },
          events: {},
        });
        await until("the session's stream opens", async () => (opens > 0 ? true : undefined));
        session.close();

        // The manager sessions of the node answer (none here: no manager engine is set up).
        expect(Array.isArray(await node.managers())).toBe(true);

        // The contract of `/v1` holds here, for this device, with the run and the session the scenario made: the same
        // check Kodel Server is held to once it serves this API (`@kodel-ai/node-client/contract-check`).
        const run =
          started.step === "done" && started.result.status === "started"
            ? started.result.run_id
            : undefined;
        expect(run).toBeDefined();
        expect(
          await checkContract({ baseUrl: address, token: credential, project: "app", run }),
        ).toEqual([]);
        await until("the node's stream speaks", async () => (events.length > 0 ? true : undefined));
      } finally {
        stream.close();
      }

      // A paired device has the rights of the socket (TASK-PSBC): the person's commands answer it, and it brings in
      // another device with a code of its own.
      expect(Array.isArray(await node.engines())).toBe(true);
      const issued = await node.pairingCode();
      expect(issued.code.length).toBeGreaterThan(10);
      // An MCP token is no device.
      const token = await fetch(`${address}/v1/projects`, {
        headers: { authorization: "Bearer kodel_abc_def" },
      });
      expect(token.status).toBe(401);
      // A device revoked there is refused at its next call.
      expect(await devices.revoke(device)).toBe(true);
      const after = await node.projects().catch((e: unknown) => e);
      expect(after instanceof ApiError && after.status).toBe(401);
    },
    120_000,
  );
});
