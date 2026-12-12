/**
 * The sessions a person starts by hand, with no run, through the node's API (the web UI's Worker mode): the start
 * with and without a task, the worktree the start chooses, the list, the calls on one session, the engines offered.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { ManagerService } from "../src/manager-service";
import { ENDED_SESSIONS_LISTED, titleOf } from "../src/web/workers";
import { bodyOf, fake, node, session, sessionId } from "./web-workers-support";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
const open = async (f = fake(), opts: { readOnly?: boolean } = {}) => {
  const n = await node(f, opts);
  cleanups.push(n.cleanup);
  return n;
};

describe("a session started by hand, through the API", () => {
  test("wrk_worker_starts_without_task_or_run", async () => {
    const f = fake();
    const { call } = await open(f);
    expect(bodyOf(await call("GET", "/me")).canWorkers).toBe(true);
    const answer = await call("POST", "/workers", { text: "look at the failing test\nand fix it" });
    expect(answer.status).toBe(200);
    const worker = bodyOf(answer).worker as Record<string, unknown>;
    // no task, no run, no gate; the first message is the person's words, as written
    expect(f.started).toHaveLength(1);
    expect(f.started[0]?.text).toBe("look at the failing test\nand fix it");
    expect(f.started[0]?.worker.task).toBeUndefined();
    expect(f.prepared[0]?.sharedWith).toBeUndefined();
    expect(worker).toMatchObject({
      name: `kx-${worker.wid}`,
      title: "look at the failing test",
      shared: false,
      engine: "claude",
      state: "running",
    });
    expect(String(worker.wid)).toMatch(/^w[0-9a-z]{8}$/);
    expect(worker.branch).toBe(`kodel/${worker.wid}`);
    expect(worker.task).toBeUndefined();
    // listed and read back by its wid
    const listed = bodyOf(await call("GET", "/workers")).workers as Record<string, unknown>[];
    expect(listed.map((w) => w.wid)).toEqual([worker.wid]);
    expect((bodyOf(await call("GET", `/workers/${worker.wid}`)).worker as { id: string }).id).toBe(
      worker.id as string,
    );
  });

  test("wrk_start_refusals", async () => {
    const f = fake();
    const { call } = await open(f);
    // no worktrees: refused, and nothing was started
    f.worktree.mode = "none";
    let answer = await call("POST", "/workers", { text: "hi" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "no_worktree"]);
    // a worktree that could not be made
    f.worktree.mode = new Error("fatal: not a git repository");
    answer = await call("POST", "/workers", { text: "hi" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "refused"]);
    f.worktree.mode = "own";
    expect(f.started).toHaveLength(0);
    // an unknown task, and a project with no tasks
    answer = await call("POST", "/workers", { text: "hi", task: "T-404" });
    expect([answer.status, bodyOf(answer).code]).toEqual([404, "not_found"]);
    f.tasks = "off";
    answer = await call("POST", "/workers", { text: "hi", task: "T-1" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "refused"]);
    // a message that is empty or too long, an engine that is not offered, a body that is not understood
    for (const body of [
      { text: "  " },
      { text: "x".repeat(16_001) },
      { text: "hi", engine: "nonesuch" },
      { text: "hi", branch: "elsewhere" },
      { text: "hi", task: "../etc" },
      { nothing: true },
    ]) {
      expect((await call("POST", "/workers", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(f.started).toHaveLength(0);
    // where nothing is written the routes refuse
    const ro = await open(fake(), { readOnly: true });
    expect((await ro.call("POST", "/workers", { text: "hi" })).status).toBe(403);
    expect((await ro.call("GET", "/workers")).status).toBe(403);
    expect(bodyOf(await ro.call("GET", "/me")).canWorkers).toBe(false);
  });

  test("wrk_worker_workdir_follows_open_run", async () => {
    // `same`: the one open run's worktree; two open runs refuse; none (or the root) and `own` make their own
    const f = fake();
    f.worktree.sharedPath = "/proj/.kodel/worktrees/r_one";
    f.runs["T-1"] = [{ runId: "r_one", workdir: "/proj/.kodel/worktrees/r_one" }];
    f.runs["T-2"] = [
      { runId: "r_a", workdir: "/proj/.kodel/worktrees/r_a" },
      { runId: "r_b", workdir: "/proj/.kodel/worktrees/r_b" },
    ];
    const { call } = await open(f);
    let answer = await call("POST", "/workers", { text: "go", task: "T-1", branch: "same" });
    expect(answer.status).toBe(200);
    expect(f.prepared.at(-1)?.sharedWith).toBe("/proj/.kodel/worktrees/r_one");
    expect(bodyOf(answer).worker).toMatchObject({
      shared: true,
      branch: "kodel/r_shared",
      task: "T-1",
    });
    // the same, while the run's own agent works: nothing here looks at it
    answer = await call("POST", "/workers", { text: "go", task: "T-2", branch: "same" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "run_ambiguous"]);
    expect(String(bodyOf(answer).message)).toContain("r_a");
    // `own`, no branch said, and no task: a worktree of its own
    for (const body of [
      { text: "go", task: "T-1", branch: "own" },
      { text: "go", task: "T-1" },
      { text: "go", branch: "same" },
    ]) {
      const before = f.prepared.length;
      expect((await call("POST", "/workers", body)).status).toBe(200);
      expect(f.prepared[before]?.sharedWith, JSON.stringify(body)).toBeUndefined();
    }
    // a task with no open run (or one working in the root): its own
    f.tasks = new Set(["T-3"]);
    const before = f.prepared.length;
    expect(
      (await call("POST", "/workers", { text: "go", task: "T-3", branch: "same" })).status,
    ).toBe(200);
    expect(f.prepared[before]?.sharedWith).toBeUndefined();
  });

  test("wrk_worker_title_is_first_line_redacted", async () => {
    const redact = (t: string) => t.replace(/sk-[A-Za-z0-9-]{12,}/g, "[REDACTED:api-key]");
    expect(titleOf("\n  \nfix sk-ant-api03-abcdefghijkl now\nsecond", redact)).toBe(
      "fix [REDACTED:api-key] now",
    );
    expect(titleOf("   \n\t\n", redact)).toBe("");
    // cut at 80 characters, never inside one (a character of four bytes, and one made of two code units)
    const long = `${"😀".repeat(79)}éé tail`;
    const title = titleOf(long, redact);
    expect(Array.from(title)).toHaveLength(80);
    expect(title.endsWith("é")).toBe(true);
    // biome-ignore lint/suspicious/noControlCharactersInRegex: the characters that must be gone
    expect(titleOf("a\u0007b\u001b[31mc", redact)).not.toMatch(/[\u0000-\u001f]/);
    // what is stored is the redacted title, and a later read redacts it again
    const f = fake();
    const { call } = await open(f);
    const answer = await call("POST", "/workers", { text: "use sk-ant-api03-abcdefghijkl please" });
    expect(f.started[0]?.worker.title).toBe("use [REDACTED:api-key] please");
    expect((bodyOf(answer).worker as { title: string }).title).not.toContain("sk-ant");
  });

  test("wrk_list_has_live_and_last_twenty", async () => {
    const f = fake();
    // 25 ended sessions, 2 live ones among them (older than all), and sessions that are not ours
    for (let i = 1; i <= 25; i++) {
      f.records.push(
        session(`w${String(i).padStart(8, "0")}`, 100 + i, {
          status: { state: "exited", exitCode: 0 },
        }),
      );
    }
    f.records.push(session("wlive0001", 1), session("wlive0002", 2));
    f.records.push({
      id: sessionId(500),
      name: "kw-r_0mwwhh8jl_8hsz",
      mode: "sdk",
      status: { state: "running" },
      agent: { engine: "claude" },
    });
    f.records.push({ ...session("wpipes001", 501), mode: "pipes" });
    f.records.push({ id: sessionId(502), status: { state: "lost" }, problem: "CANNOT_READ" });
    const { call } = await open(f);
    const workers = bodyOf(await call("GET", "/workers")).workers as {
      wid: string;
      state: string;
    }[];
    expect(workers).toHaveLength(2 + ENDED_SESSIONS_LISTED);
    expect(workers.slice(0, 2).map((w) => w.wid)).toEqual(["wlive0002", "wlive0001"]);
    // the ended ones, the newest first
    expect(workers[2]?.wid).toBe("w00000025");
    expect(workers.at(-1)?.wid).toBe("w00000006");
    expect(workers.some((w) => w.wid.startsWith("wpipes"))).toBe(false);
    // the branch is what the record says, not read again
    expect((workers[0] as unknown as { branch: string }).branch).toBe("kodel/wlive0002");
  });

  test("wrk_worker_routes_act_on_own_sessions_only", async () => {
    const f = fake();
    f.records.push(session("wown00001", 10));
    f.records.push(session("wdone0001", 11, { status: { state: "exited", exitCode: 0 } }));
    f.records.push({
      id: sessionId(12),
      name: "kw-r_0mwwhh8jl_8hsz",
      mode: "sdk",
      status: { state: "running" },
      agent: { engine: "claude" },
    });
    const { call, audit } = await open(f);
    // one call each, no confirmation
    expect((await call("POST", "/workers/wown00001/send", { text: "carry on" })).status).toBe(200);
    expect(f.sends).toEqual([[sessionId(10), "carry on"]]);
    expect((await call("POST", "/workers/wown00001/interrupt", {})).status).toBe(200);
    expect(f.interrupts).toEqual([sessionId(10)]);
    expect((await call("POST", "/workers/wown00001/stop", {})).status).toBe(200);
    expect(f.stops).toEqual([sessionId(10)]);
    // the words stay out of the log
    expect(audit.join("\n")).not.toContain("carry on");
    expect(
      audit.some((l) => l.includes("sent a message to the session wown00001 (8 characters)")),
    ).toBe(true);
    // an ended session is not running; one that is not ours (a run's agent, an unknown id) is not there
    const first = f.records[0];
    if (first === undefined) throw new Error("no record");
    first.status = { state: "exited", exitCode: 0 };
    for (const path of ["send", "interrupt", "stop"]) {
      const body = path === "send" ? { text: "hi" } : {};
      const ended = await call("POST", `/workers/wdone0001/${path}`, body);
      expect([ended.status, bodyOf(ended).code], path).toEqual([409, "not_running"]);
      for (const wid of ["kw-r_0mwwhh8jl_8hsz", "wnone0001", "w0"]) {
        const gone = await call("POST", `/workers/${wid}/${path}`, body);
        expect([gone.status, bodyOf(gone).code], `${path} ${wid}`).toEqual([404, "not_found"]);
      }
    }
    expect((await call("GET", "/workers/kw-r_0mwwhh8jl_8hsz")).status).toBe(404);
    expect((await call("POST", "/workers/wown00001/send", { text: "  " })).status).toBe(400);
    // another site, not JSON, and a token are refused before anything is done
    const before = f.sends.length;
    expect(
      (
        await call(
          "POST",
          "/workers/wown00001/send",
          { text: "hi" },
          { origin: "http://evil.example" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          "POST",
          "/workers/wown00001/send",
          { text: "hi" },
          { "content-type": "text/plain" },
        )
      ).status,
    ).toBe(415);
    expect(f.sends).toHaveLength(before);
  });

  test("wrk_worker_routes_are_device_only", async () => {
    const f = fake();
    f.records.push(session("wown00001", 10));
    const { as, call } = await open(f);
    const routes: [string, string, unknown][] = [
      ["GET", "/workers", undefined],
      ["POST", "/workers", { text: "go" }],
      ["GET", "/workers/wown00001", undefined],
      ["POST", "/workers/wown00001/send", { text: "hi" }],
      ["POST", "/workers/wown00001/interrupt", {}],
      ["POST", "/workers/wown00001/stop", {}],
      ["GET", "/engines", undefined],
    ];
    for (const [method, path, body] of routes) {
      const label = `${method} ${path}`;
      // a token of the MCP endpoint is no device; so is a call with no cookie or a cookie nobody was given
      const token = await as("")(method, path, body, {
        authorization: "Bearer kt_0123456789abcdef0123456789abcdef",
      });
      expect([label, token.status, bodyOf(token).code]).toEqual([label, 401, "not_paired"]);
      const none = await as("")(method, path, body);
      expect([label, none.status]).toEqual([label, 401]);
      const forged = await as("kodel_device=not-a-credential")(method, path, body);
      expect([label, forged.status]).toEqual([label, 401]);
      // a device does what it asks
      expect((await call(method, path, body)).status, label).toBe(200);
      // a write from another site is refused before anything is read
      if (method === "POST") {
        const foreign = await call(method, path, body, { origin: "http://evil.example" });
        expect([label, foreign.status]).toEqual([label, 403]);
      }
    }
    // nothing was started, sent or stopped by the refused calls
    expect(f.started).toHaveLength(1);
    expect(f.sends).toHaveLength(1);
  });

  test("wrk_engines_flag_is_per_engine", async () => {
    const f = fake();
    const { call } = await open(f);
    // the engines installed here (one that is not is listed too, not ready: pscr_e)
    const list = async () =>
      ((bodyOf(await call("GET", "/engines")).engines as Record<string, unknown>[]) ?? []).filter(
        (e) => e.installed !== false || e.name === "codex",
      );
    // committed: both offered, the default first, nothing asks
    expect(await list()).toMatchObject([{ name: "claude", default: true }, { name: "codex" }]);
    expect((await list()).map((e) => e.needs_confirm)).toEqual([undefined, undefined]);
    // one engine's block edited: only it asks
    f.engines.found = {
      state: "differs",
      engines: { claude: { worker: "sdk", permissions: "auto" }, codex: { worker: "sdk" } },
      head: { claude: { worker: "sdk" }, codex: { worker: "sdk" } },
    };
    expect(await list()).toMatchObject([
      { name: "claude", default: true, needs_confirm: true },
      { name: "codex" },
    ]);
    expect((await list())[1]?.needs_confirm).toBeUndefined();
    // a file git does not track, or a committed one that cannot be read: every engine asks
    f.engines.found = {
      state: "untracked",
      engines: { claude: { worker: "sdk" }, codex: { worker: "sdk" } },
    };
    expect((await list()).map((e) => e.needs_confirm)).toEqual([true, true]);
    f.engines.found = {
      state: "failed",
      reason: "git failed",
      engines: { claude: { worker: "sdk" }, codex: { worker: "sdk" } },
    };
    expect((await list()).map((e) => e.needs_confirm)).toEqual([true, true]);
    // only `worker: sdk` engines are offered; one not installed is listed as not ready (PSCR-E), never the default
    f.engines.found = { state: "committed", engines: { claude: { worker: "terminal" } } };
    expect(await list()).toMatchObject([{ name: "codex", default: true, ready: true }]);
    f.engines.found = {
      state: "committed",
      engines: { claude: { worker: "terminal" }, codex: { worker: "sdk" } },
    };
    f.installed = ["claude"];
    expect(await list()).toMatchObject([{ name: "codex", installed: false, ready: false }]);
    expect((await list())[0]?.default).toBeUndefined();
    // a working copy that does not load is a refusal with its words
    f.engines.found = new Error("config.yaml: engines.x is wrong");
    const refused = await call("GET", "/engines");
    expect([refused.status, bodyOf(refused).code]).toEqual([409, "refused"]);
    expect(String(bodyOf(refused).message)).toContain("config.yaml");
  });
});

describe("pscr_e the engines a run can be driven with", () => {
  const facts = {
    claude: { installed: true, version: "2.1.0", signed_in: "yes" as const },
    codex: { installed: true, signed_in: "no" as const },
  };

  test("pscr_e_project_engines_say_installed_signed_in_and_ready", async () => {
    const f = fake({ facts: async () => facts });
    const { call } = await open(f);
    const engines = bodyOf(await call("GET", "/engines")).engines;
    expect(engines).toEqual([
      {
        name: "claude",
        default: true,
        installed: true,
        version: "2.1.0",
        signed_in: "yes",
        ready: true,
      },
      {
        name: "codex",
        installed: true,
        signed_in: "no",
        ready: false,
        why: "codex is not signed in: run `kodel agent login codex`",
      },
      {
        name: "opencode",
        installed: false,
        signed_in: "unknown",
        ready: false,
        why: "opencode is not installed on the node's machine",
      },
    ]);
    // An engine that is not installed is listed with why, and the default is the first one ready.
    const g = fake({
      facts: async () => ({
        claude: { installed: false, signed_in: "unknown" as const },
        codex: { installed: true, signed_in: "unknown" as const },
      }),
    });
    const other = await open(g);
    expect(bodyOf(await other.call("GET", "/engines")).engines).toEqual([
      {
        name: "claude",
        installed: false,
        signed_in: "unknown",
        ready: false,
        why: "claude is not installed on the node's machine",
      },
      { name: "codex", default: true, installed: true, signed_in: "unknown", ready: true },
      {
        name: "opencode",
        installed: false,
        signed_in: "unknown",
        ready: false,
        why: "opencode is not installed on the node's machine",
      },
    ]);
  });

  test("pscr_e_project_engines_take_models_from_the_engine_probe", async () => {
    const f = fake({ facts: async () => facts });
    const models = [
      { id: "claude-opus-5-5", label: "Opus 5.5", default: true },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
    ];
    const managers = {
      engines: async () => [
        {
          name: "claude",
          ready: true,
          installed: true,
          signed_in: "yes" as const,
          models,
          models_at: 1_795_000_000_000,
        },
        { name: "codex", ready: false, installed: true, signed_in: "no" as const },
      ],
    } as unknown as ManagerService;
    const n = await node(f, { managers: () => managers });
    try {
      const engines = bodyOf(await n.call("GET", "/engines")).engines as Record<string, unknown>[];
      expect(engines[0]).toMatchObject({ name: "claude", models, models_at: 1_795_000_000_000 });
      // An engine whose probe said no models has none: the window offers its own default.
      expect(engines[1]?.models).toBeUndefined();
    } finally {
      await n.cleanup();
    }
  });
});
