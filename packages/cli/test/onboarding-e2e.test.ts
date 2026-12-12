/**
 * The desktop's onboarding against a real node (TC-25): `kodel daemon run` as a process, an empty folder, and the
 * calls over the node's unix socket with no cookie: check, add, the project shows up, its tasks answer (always on),
 * its settings are read and changed, the tasks answer, a worker and a manager session open, its queue is paused and resumed, the
 * project is removed. Skipped with its reason where a socket or a port cannot be bound or where this test runs
 * inside a kodel agent session; `KODEL_REQUIRE_NODE=1` (the CI job) makes a skip a failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TokenStore } from "../src/web/tokens";
import { daemonRunRefused } from "./web-source";

/** A short folder: the node's socket path must fit the limit of a unix socket. */
function shortDir(): string {
  const made = mkdtempSync(join("/tmp", "kob-e2e-"));
  return made;
}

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
if (why !== undefined) console.log(`skipped: the onboarding end-to-end test: ${why}`);
const e2e = test.skipIf(why !== undefined);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(
  what: string,
  done: () => boolean | Promise<boolean>,
  ms = 25_000,
): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await done()) return;
    await wait(200);
  }
  if (!(await done())) throw new Error(`not in time: ${what}`);
}

function call(
  socketPath: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const r = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: text === undefined ? {} : { "content-type": "application/json" },
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not JSON: the status says enough
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    r.on("error", reject);
    r.end(text);
  });
}

const withoutEngine = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("KODEL_")));

describe("onboard the desktop's first steps against a real node", () => {
  let stateDir: string;
  /** The project folder is a sibling of the state base: the node refuses a folder inside its own state. */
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
    test("onboard_e2e_an_empty_folder_becomes_an_open_project (KODEL_REQUIRE_NODE)", () => {
      throw new Error(`KODEL_REQUIRE_NODE=1: a skip is a failure (${why})`);
    });
    return;
  }

  e2e(
    "onboard_e2e_an_empty_folder_becomes_an_open_project",
    async () => {
      const main = join(import.meta.dir, "..", "src", "main.ts");
      const folder = join(outside, "app");
      mkdirSync(folder);
      const tokens = new TokenStore(join(stateDir, "web"));
      const { token } = await tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const env = { ...withoutEngine(process.env), KODEL_STATE_DIR: stateDir };
      child = spawn("bun", [main, "daemon", "run", "--mcp", "--port", "0", "--host", "127.0.0.1"], {
        env,
        stdio: "pipe",
      });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream?.on("data", (d: Buffer) => {
          out += d.toString();
        });
      }
      let socket = "";
      let base = "";
      await until("the node's address and socket", () => {
        socket = /local sign-in: (\S+)/.exec(out)?.[1] ?? "";
        base = /MCP \(the node's manager\): (\S+)\/v1\/node\/mcp/.exec(out)?.[1] ?? "";
        return socket !== "" && base !== "" && existsSync(socket);
      });

      // The folder has nothing in it: the check says what the add will do, and changes nothing.
      let checked = await call(socket, "POST", "/v1/projects/check", { path: folder });
      // The socket is up a few milliseconds before the node is: until then the calls answer node_starting.
      await until("the node is up", async () => {
        checked = await call(socket, "POST", "/v1/projects/check", { path: folder });
        return checked.json.code !== "node_starting";
      });
      expect(checked.status).toBe(200);
      const check = checked.json.check as Record<string, unknown>;
      expect(check.git).toBe(false);
      expect(check.kodel).toBe(false);
      expect(check.init).toEqual({ git: true, kodel: true });
      expect(existsSync(join(folder, ".git"))).toBe(false);
      expect(existsSync(join(folder, ".kodel"))).toBe(false);

      const added = await call(socket, "POST", "/v1/projects", { path: folder });
      expect(added.status).toBe(200);
      expect((added.json.project as { id: string }).id).toBe("app");
      // The add answers once the node has opened the project: it is served from this answer on.
      expect(added.json.status).toBe("served");
      expect(existsSync(join(folder, ".git"))).toBe(true);
      // The project's config lives in its folder under the state base, not in the checkout.
      expect(existsSync(join(stateDir, "projects", "app", "config.yaml"))).toBe(true);

      // The project is listed, with no pipelines, and its pages answer at once; its tasks are on (TASK-SCVH).
      const listed = await call(socket, "GET", "/v1/projects");
      const projects = (listed.json.projects ?? []) as { id: string; state: string }[];
      expect(projects.find((p) => p.id === "app")?.state).not.toBe("error");
      const off = await call(socket, "GET", "/v1/projects/app/tasks");
      expect([off.status, (off.json.tasks as { status?: string } | undefined)?.status]).toEqual([
        200,
        "ready",
      ]);

      // A manager session opens on the node (its MCP endpoint takes the token) and sees the new project.
      const manager = new Client({ name: "test", version: "1" });
      await manager.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/v1/node/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        }),
      );
      expect((await manager.listTools()).tools.map((t) => t.name)).toContain("manager_inbox");
      await manager.close();
      // And a worker session, as an agent of the project would start it.
      const worker = new Client({ name: "test", version: "1" });
      await worker.connect(
        new StdioClientTransport({
          command: "bun",
          args: [main, "mcp", "--role", "worker"],
          cwd: folder,
          env: Object.fromEntries(
            Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined),
          ),
        }),
      );
      expect((await worker.listTools()).tools.map((t) => t.name)).toContain("pipeline_next_step");
      await worker.close();

      // The second step of the onboarding: the person's settings of the project, kept by the node (TASK-SCVH); the
      // node opens the project again at its next look.
      const read = await call(socket, "GET", "/v1/projects/app/settings");
      expect([read.status, read.json.settings]).toEqual([
        200,
        {
          tasks: {
            store: "home",
            sources: [
              { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
            ],
            default_create: "local",
          },
          agents: { max_runs: 1, max_parallel: 8 },
          pipelines: { store: "home", chosen: false },
          sync: { enabled: false, interval_s: 60 },
        },
      ]);
      const set = await call(socket, "POST", "/v1/projects/app/settings", {
        tasks: { store: "project" },
      });
      expect([set.status, (set.json.settings as { tasks: { store: string } }).tasks.store]).toEqual(
        [200, "project"],
      );
      await until("the tasks answer", async () => {
        const tasks = await call(socket, "GET", "/v1/projects/app/tasks");
        return (tasks.json.tasks as { status?: string } | undefined)?.status === "ready";
      });

      // The person pauses the project's queue and starts it again (TASK-ZDXQ).
      const paused = await call(socket, "POST", "/v1/projects/app/autostart", { paused: true });
      expect(paused.status).toBe(200);
      const resumed = await call(socket, "POST", "/v1/projects/app/autostart", { paused: false });
      expect(resumed.status).toBe(200);

      const removed = await call(socket, "DELETE", "/v1/projects/app");
      expect(removed.status).toBe(200);
      // The remove answers once the node no longer serves the project.
      expect(removed.json.status).toBe("gone");
      const after = await call(socket, "GET", "/v1/projects");
      expect(((after.json.projects ?? []) as { id: string }[]).some((p) => p.id === "app")).toBe(
        false,
      );
      // The files stay: the checkout, and the project's folder under the state base.
      expect(existsSync(join(folder, ".git"))).toBe(true);
      expect(existsSync(join(stateDir, "projects", "app", "config.yaml"))).toBe(true);
    },
    120_000,
  );
});
