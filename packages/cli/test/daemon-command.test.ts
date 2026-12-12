import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireNodeRecord, nodePlace, readRegistry } from "@kodel-ai/local";
import { runCli } from "../src/cli";
import { printNodeStatus, stopNode } from "../src/daemon-command";
import { HUMAN_ONLY_COMMANDS } from "../src/human-only";
import { withRoot } from "../src/node/runtime";

const SECRET = `sk-ant-${"q".repeat(10)}${"Z9".repeat(8)}`;

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-node-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-node-state-")));
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "serve:\n  enabled: true\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

interface Opts {
  interactive?: boolean;
  engine?: boolean;
  inside?: () => "inside" | "outside" | "unknown";
  yes?: boolean;
}

async function cli(opts: Opts, args: string[]) {
  let out = "";
  let err = "";
  const questions: string[] = [];
  const code = await runCli(["--root", dir, ...args], {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: opts.interactive ?? true,
    environment: { KODEL_STATE_DIR: state, ...(opts.engine ? { KODEL_ENGINE: "1" } : {}) },
    confirm: async (question) => {
      questions.push(question);
      return opts.yes ?? false;
    },
    select: async () => [],
    ...(opts.inside === undefined ? {} : { insideSession: opts.inside }),
  });
  return { code, out, err, questions };
}

describe("kodel serve and kodel web", () => {
  test("jegn_serve_and_web_only_name_their_replacement", async () => {
    const serve = await cli({}, ["serve"]);
    expect(serve.code).toBe(78);
    expect(serve.err).toBe(
      "kodel: kodel serve was replaced by kodel daemon: run `kodel project add` here once, then `kodel daemon run` (status: kodel daemon status)\n",
    );
    const status = await cli({}, ["serve", "--status"]);
    expect(status.code).toBe(78);
    expect(status.err).toContain("kodel daemon status --project <id>");
    // Any flag of the old command is taken and nothing is opened.
    const web = await cli({}, ["web", "--ask", "--mcp", "--port", "1"]);
    expect(web.code).toBe(78);
    expect(web.err).toContain("kodel web was replaced by kodel daemon");
    expect(web.err).toContain("kodel web pair|devices|revoke|token work as before");
    // The pairing commands are as they were: a person's, and the list of tokens only reads.
    const pair = await cli({ interactive: false }, ["web", "pair"]);
    expect(pair.code).not.toBe(0);
    expect(pair.err).toContain("for a person at a terminal");
    const tokens = await cli({}, ["web", "token", "ls"]);
    expect(tokens.code).toBe(0);
  });
});

describe("the node's commands", () => {
  test("jegn_node_commands_refuse_for_an_agent", async () => {
    const engine = await cli({ engine: true }, ["daemon", "run", "--port", "0"]);
    expect(engine.code).toBe(78);
    expect(engine.err).toContain("KODEL_ENGINE is set");
    const inside = await cli({ inside: () => "inside" }, ["daemon", "run", "--port", "0"]);
    expect(inside.code).toBe(78);
    expect(inside.err).toContain("inside a kodel agent session");
    for (const args of [
      ["daemon", "stop"],
      ["project", "add"],
      ["project", "rm", "x"],
      ["project", "pause", "x"],
      ["project", "resume", "--node"],
    ]) {
      const result = await cli({ interactive: false }, args);
      expect(result.code).not.toBe(0);
      expect(result.err).toContain("for a person at a terminal");
    }
    for (const command of [
      "daemon stop",
      "project add",
      "project rm",
      "project pause",
      "project resume",
    ]) {
      expect(HUMAN_ONLY_COMMANDS).toContain(command);
    }
    // AGENTS.md and the server's instructions say it too.
    const agents = await readFile(join(import.meta.dir, "../../../AGENTS.md"), "utf8");
    expect(agents).toContain("Do not run `kodel daemon run`");
    expect(agents).toContain("never write the node's registry");
    const tools = await readFile(
      join(import.meta.dir, "../../pipeline-core/src/mcp/tools.ts"),
      "utf8",
    );
    expect(tools).toContain("never run `kodel daemon run` or `kodel project add|rm|pause|resume`");
  });

  test("jegn_registry_change_is_picked_up through the commands", async () => {
    const added = await cli({}, ["project", "add", "--id", "etude"]);
    expect(added.code).toBe(0);
    expect(added.out).toContain(
      `added etude: ${dir} (the node starts its ready tasks by the serve.start rules; pause with kodel project pause)`,
    );
    expect(added.out).toContain("0 paired devices and 0 tokens can now reach this project");
    expect(added.out).toContain(
      `no kodel daemon runs for this state base (${state}): start it with kodel daemon run`,
    );
    // TASK-ZDXQ: `project pause` stops the queue of this project, with who and when; `resume` lifts it.
    const paused = await cli({}, ["project", "pause"]);
    expect(paused.out).toContain("etude: the queue is paused: nothing new starts on its own");
    expect((await readRegistry(state)).projects[0]?.paused?.by).toBe("terminal");
    const ls = await cli({}, ["project", "ls"]);
    expect(ls.out).toContain("etude");
    expect(ls.out).toContain("paused by terminal");
    const resumed = await cli({}, ["project", "resume"]);
    expect(resumed.out).toContain("etude: the queue is resumed");
    expect((await readRegistry(state)).projects[0]?.paused).toBeUndefined();
    // The node's queue, every project's.
    await cli({}, ["project", "pause", "--node"]);
    expect((await readRegistry(state)).paused?.by).toBe("terminal");
    expect((await cli({}, ["project", "ls"])).out).toContain(
      "the node's queue is paused by terminal",
    );
    await cli({}, ["project", "resume", "--node"]);
    expect((await readRegistry(state)).paused).toBeUndefined();
    const removed = await cli({ yes: true }, ["project", "rm"]);
    expect(removed.out).toBe("removed etude\n");
    expect((await readRegistry(state)).projects).toEqual([]);
  });

  test("jegn_status_is_read_from_the_nodes_record", async () => {
    await cli({ yes: true }, ["project", "add", "--id", "etude"]);
    await writeFile(
      join(state, "projects.yaml"),
      `version: 3\nprojects:\n  - id: etude\n    uuid: 00000000-0000-7000-8000-000000000001\n    path: ${dir}\n  - id: my-app\n    uuid: 00000000-0000-7000-8000-000000000002\n    path: ${dir}-other\n    paused: { by: laptop, at: 1000 }\n  - id: docs\n    uuid: 00000000-0000-7000-8000-000000000003\n    path: ${dir}-docs\n`,
    );
    // No node.
    let out = "";
    await printNodeStatus({ base: state, platform: "darwin", now: 0, out: (t) => (out += t) });
    expect(out).toContain(`kodel daemon: not running for this state base (${state})`);
    expect(out).toContain("etude");
    // A node: the table comes from its record.
    const record = await acquireNodeRecord(nodePlace({ base: state }), {
      now: 1_000,
      build: "0.1.0+abc",
      listen: { host: "127.0.0.1", port: 4317 },
      url: "http://127.0.0.1:4317",
      mcp: false,
      ask: false,
    });
    await record.write({
      cycle_at: 2_000,
      projects: [
        { id: "etude", path: dir, state: "active", serving_since: 1_500 },
        {
          id: "docs",
          path: `${dir}-docs`,
          state: "error",
          reason: "the project cannot be opened; see kodel daemon status",
          detail: "the config does not load: unknown key: serv",
        },
        {
          id: "my-app",
          path: `${dir}-other`,
          state: "idle",
          reason: `starts are blocked: claude is not on PATH; ${SECRET}`,
        },
      ],
    });
    out = "";
    await printNodeStatus({
      base: state,
      platform: "darwin",
      now: 2_000 + 3 * 60_000,
      out: (t) => (out += t),
    });
    expect(out).toContain(`kodel daemon: running (pid ${process.pid}`);
    expect(out).toContain("http://127.0.0.1:4317");
    expect(out).toContain("no cycle finished since 1970-01-01T00:00:02.000Z");
    expect(out).toContain("serving since 1970-01-01T00:00:01.500Z");
    expect(out).toContain("starts are blocked: claude is not on PATH");
    // A secret in a reason is not printed.
    expect(out).not.toContain(SECRET);
    expect(out).toContain(
      "queue paused by laptop since 1970-01-01T00:00:01.000Z: kodel project resume, in the project",
    );
    // A project in error shows its detail here, and only here.
    expect(out).toContain("the config does not load: unknown key: serv");
    // One project.
    out = "";
    await printNodeStatus({
      base: state,
      platform: "darwin",
      now: 2_000,
      out: (t) => (out += t),
      project: "nope",
    });
    expect(out).toContain('no project "nope" in the registry');
    await record.release();
  });

  test("lsok_status_shows_the_socket", async () => {
    const record = await acquireNodeRecord(nodePlace({ base: state }), {
      now: 1_000,
      build: "0.1.0+abc",
      listen: { host: "127.0.0.1", port: 4317 },
      url: "http://127.0.0.1:4317",
      mcp: false,
      ask: false,
    });
    await record.write({ cycle_at: 1_000, projects: [] });
    const status = async (platform: NodeJS.Platform) => {
      let out = "";
      await printNodeStatus({ base: state, platform, now: 1_000, out: (t) => (out += t) });
      return out;
    };
    // Nothing answers at `run/node.sock`: said so, with no reason (the reason is in the node's own output).
    expect(await status("darwin")).toContain("local sign-in: off\n");
    // There is no such socket on Windows, so nothing is said of it.
    expect(await status("win32")).not.toContain("local sign-in");
    // Where something answers, its path is shown.
    const path = join(state, "run", "node.sock");
    await mkdir(join(state, "run"), { recursive: true, mode: 0o700 });
    const server = createServer();
    const listening = await new Promise<string | undefined>((resolve) => {
      server.once("error", (error) => resolve(error.message));
      server.listen(path, () => resolve(undefined));
    });
    if (listening === undefined) {
      try {
        expect(await status("darwin")).toContain(`local sign-in: ${path}\n`);
      } finally {
        server.close();
      }
    } else if (process.env.KODEL_REQUIRE_SOCKET === "1") {
      throw new Error(listening);
    } else {
      console.log(`skipped: the live socket of lsok_status_shows_the_socket: ${listening}`);
    }
    await record.release();
  });

  test("jegn_inbox_lists_every_project: a command of the shared list names its project's root", () => {
    expect(
      withRoot({ kind: "gate", command: "kodel gate approve r_1" }, "/home/me/code/etude"),
    ).toEqual({
      kind: "gate",
      command: "kodel --root /home/me/code/etude gate approve r_1",
    });
    expect(withRoot({ kind: "gate", command: "kodel ack r_1" }, "/home/me/my code")).toEqual({
      kind: "gate",
      command: "kodel --root '/home/me/my code' ack r_1",
    });
    // What names no command, or one that has its root already, stays as it is.
    expect(withRoot({ kind: "worker_gone" }, "/x")).toEqual({ kind: "worker_gone" });
    expect(withRoot({ kind: "gate", command: "kodel --root /y gate r" }, "/x").command).toBe(
      "kodel --root /y gate r",
    );
  });

  test("jegn_stop_signals_only_the_recorded_process", async () => {
    const said: string[] = [];
    // No node: nothing is signalled.
    const killed: number[] = [];
    await stopNode({
      base: state,
      platform: "darwin",
      out: (t) => said.push(t),
      confirm: async () => true,
      kill: (pid) => killed.push(pid),
    });
    expect(said.at(-1)).toContain("no kodel daemon runs for this state base");
    expect(killed).toEqual([]);
    // A record whose pid is now another process is not the node: it is not signalled.
    const place = nodePlace({ base: state });
    const foreign = await acquireNodeRecord(place, {
      now: 1,
      build: "b",
      listen: { host: "127.0.0.1", port: 1 },
      mcp: false,
      ask: false,
    });
    await stopNode({
      base: state,
      platform: "darwin",
      out: (t) => said.push(t),
      confirm: async () => true,
      kill: (pid) => killed.push(pid),
      // The pid now names another process than the one that wrote the record.
      isSame: () => false,
    });
    expect(killed).toEqual([]);
    await foreign.release();
    // The node exits while the person reads the question: its pid is checked again, nothing is signalled.
    const leaving = await acquireNodeRecord(place, {
      now: 1,
      build: "b",
      listen: { host: "127.0.0.1", port: 1 },
      mcp: false,
      ask: false,
    });
    let asked = false;
    await stopNode({
      base: state,
      platform: "darwin",
      out: (t) => said.push(t),
      confirm: async () => {
        asked = true;
        await leaving.release();
        return true;
      },
      kill: (pid) => killed.push(pid),
    });
    expect(asked).toBe(true);
    expect(killed).toEqual([]);
    expect(said.at(-1)).toContain("is gone already; nothing was signalled");
    // The node itself: a confirmation, one SIGTERM, and a wait for it to leave.
    const node = await acquireNodeRecord(place, {
      now: 1,
      build: "b",
      listen: { host: "127.0.0.1", port: 1 },
      mcp: false,
      ask: false,
    });
    const questions: string[] = [];
    await stopNode({
      base: state,
      platform: "darwin",
      out: (t) => said.push(t),
      confirm: async (q) => {
        questions.push(q);
        return true;
      },
      kill: (pid) => {
        killed.push(pid);
        void node.release();
      },
      sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
      waitMs: 3_000,
    });
    expect(questions).toEqual([`Stop kodel daemon (pid ${process.pid})? Agents keep running.`]);
    expect(killed).toEqual([process.pid]);
    expect(said.at(-1)).toContain("stopped; the agents go on");
  });

  test("jegn_stop_says_how_many_manager_sessions_are_still_live", async () => {
    const place = nodePlace({ base: state });
    for (const [count, expected] of [
      [2, "2 manager sessions still live: kodel agent ls"],
      [0, undefined],
    ] as const) {
      const node = await acquireNodeRecord(place, {
        now: 1,
        build: "b",
        listen: { host: "127.0.0.1", port: 1 },
        mcp: false,
        ask: false,
      });
      const said: string[] = [];
      await stopNode({
        base: state,
        platform: "darwin",
        out: (t) => said.push(t),
        confirm: async () => true,
        kill: () => void node.release(),
        sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
        waitMs: 3_000,
        liveManagers: async () => count,
      });
      expect(said.some((line) => line.includes("manager sessions still live"))).toBe(
        expected !== undefined,
      );
      if (expected !== undefined) expect(said.at(-1)).toContain(expected);
    }
  });

  test("jegn_windows_node_serves_web_without_agents: stop names Ctrl-C", async () => {
    const node = await acquireNodeRecord(nodePlace({ base: state }), {
      now: 1,
      build: "b",
      listen: { host: "127.0.0.1", port: 1 },
      mcp: false,
      ask: false,
      platform: "win32",
    });
    const said: string[] = [];
    const killed: number[] = [];
    await stopNode({
      base: state,
      platform: "win32",
      out: (t) => said.push(t),
      confirm: async () => true,
      kill: (pid) => killed.push(pid),
    });
    expect(killed).toEqual([]);
    expect(said.join("")).toContain(
      "stop it with Ctrl-C in its terminal, or through its service manager",
    );
    await node.release();
  });
});

describe("kodel daemon status --json and kodel daemon unit --self-update (TASK-7P95)", () => {
  async function linux(args: string[]) {
    let out = "";
    let err = "";
    const code = await runCli(["--root", dir, ...args], {
      cwd: dir,
      out: (t) => {
        out += t;
      },
      err: (t) => {
        err += t;
      },
      interactive: false,
      environment: { KODEL_STATE_DIR: state, PATH: "/usr/bin:/bin" },
      platform: "linux",
      confirm: async () => false,
      select: async () => [],
    });
    return { code, out, err };
  }

  test("task_7p95_status_json_without_a_node", async () => {
    await cli({ yes: true }, ["project", "add", "--id", "etude"]);
    const { code, out } = await cli({}, ["daemon", "status", "--json"]);
    expect(code).toBe(0);
    const status = JSON.parse(out);
    expect(status).toMatchObject({
      running: false,
      state_base: state,
      socket: join(state, "run", "node.sock"),
      pid: null,
      host: null,
      port: null,
      url: null,
      self_update: null,
      projects: [{ id: "etude", path: dir, state: null }],
    });
    expect(typeof status.version).toBe("string");
    expect(status.problem).toBeUndefined();
  });

  test("task_7p95_status_json_reads_the_running_nodes_record", async () => {
    await cli({ yes: true }, ["project", "add", "--id", "etude"]);
    const record = await acquireNodeRecord(nodePlace({ base: state }), {
      now: 1_000,
      build: "0.1.0+abc",
      listen: { host: "100.101.102.103", port: 4318 },
      url: "https://kodel.example.com",
      mcp: true,
      ask: false,
      selfUpdate: "beta",
    });
    await record.write({
      cycle_at: 1_000,
      projects: [{ id: "etude", path: dir, state: "active" }],
    });
    try {
      const { code, out } = await cli({}, ["daemon", "status", "--json"]);
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({
        running: true,
        pid: process.pid,
        started: "1970-01-01T00:00:01.000Z",
        build: "0.1.0+abc",
        host: "100.101.102.103",
        port: 4318,
        url: "https://kodel.example.com",
        self_update: "beta",
        socket: join(state, "run", "node.sock"),
        projects: [{ id: "etude", path: dir, state: "active" }],
      });
    } finally {
      await record.release();
    }
  });

  test("task_7p95_status_json_names_an_unreadable_record_and_refuses_project", async () => {
    await mkdir(nodePlace({ base: state }).dir, { recursive: true });
    await writeFile(nodePlace({ base: state }).file, "{ not json");
    const { out } = await cli({}, ["daemon", "status", "--json"]);
    const status = JSON.parse(out);
    expect(status.running).toBe(false);
    expect(status.problem).toContain("the node's record cannot be read");
    const both = await cli({}, ["daemon", "status", "--json", "--project", "etude"]);
    expect(both.code).not.toBe(0);
    expect(both.err).toContain("--json does not go with --project");
  });

  test("task_7p95_unit_passes_self_update_to_daemon_run", async () => {
    const { code, out } = await linux(["daemon", "unit", "--self-update", "alpha"]);
    expect(code).toBe(0);
    expect(out).toMatch(/^ExecStart=.* daemon run --port 4317 --self-update alpha$/m);
    const bad = await linux(["daemon", "unit", "--self-update", "nightly"]);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("--self-update takes alpha, beta or stable (got nightly)");
    const none = await linux(["daemon", "unit"]);
    expect(none.out).not.toContain("--self-update");
  });
});
