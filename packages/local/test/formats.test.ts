import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePipeline, RECORD_VERSION } from "@kodel-ai/pipeline-core";
import { listOpenRuns } from "../../../scripts/list-v1-runs.mjs";
import { FileStore, LocalHost, LocalPipelineHost, META_VERSION, readStoredAgentLog } from "../src";

/** A host of one pipeline over the store, as the MCP server would build it for a run. */
const plainHost = (root: string, tmp: string) =>
  new LocalHost(parsePipeline("name: dev\nnodes:\n  - { slug: a, kind: agent, prompt: a }\n"), {
    root,
    heartbeatMs: 0,
    integrityDir: join(tmp, "integrity"),
  });

/** The golden runs: one directory per stored format, `fixtures/formats/v<N>/<run id>/`. */
const FORMATS = resolve(
  fileURLToPath(import.meta.url),
  "..",
  "..",
  "..",
  "..",
  "fixtures",
  "formats",
);

/**
 * The two finished runs of an early build of format 1 (`fixtures/formats/v1/`). Format 1 is read and
 * written by its own codec: they open like any run.
 */
const V1_RUNS = ["r_0mviewgvl_i1ig", "r_0mvimyn54_tc9o"];
/**
 * The three open runs of format 1 made by the real engine at 12f8578 (`fixtures/formats/v1-open/`):
 * `gate` waits at a human gate, `paused-change` is paused after an accepted change of its pipeline,
 * `dup-edge` is past a failed check and a pipeline with two edges for one label.
 */
const V1_OPEN_GATE = "r_0mvxulus6_0m28";
const V1_OPEN_PAUSED = "r_0mvxulvel_5xgk";
const V1_OPEN_DUP_EDGE = "r_0mvxulxyp_gmed";
const V1_OPEN_RUNS = [V1_OPEN_GATE, V1_OPEN_PAUSED, V1_OPEN_DUP_EDGE];

/**
 * The two format-2 runs of the `dev` pipeline, written by this engine through the real local host
 * (`scripts/take-v2-fixtures.mjs`): `r_0mvu1vxry_4ggv` (the agent's proposal accepted mid-run and the
 * critique step restarted on it, a note from the agent, three gate decisions, the whole path to
 * `publish`) and `r_0mvu1w1ng_dk6c` (a change made in the pipeline file accepted with nothing redone,
 * a note, `nothing_to_change` with its gate rejected once).
 */
const DEV_RUNS = ["r_0mvu1vxry_4ggv", "r_0mvu1w1ng_dk6c"];
/** The format-2 fork run: `verify` and `test` at once, `test` failing once, the join `fix` restarting it. */
const FORK_RUN = "r_0mvu1w2tp_ssyf";
/** The format-2 fork run whose `test` branch paused while `verify` went on, resumed by a person. */
const PAUSED_FORK_RUN = "r_0mvu1w4w6_w0iy";
const V2_RUNS = [...DEV_RUNS, FORK_RUN, PAUSED_FORK_RUN];
/**
 * The format-2 runs with an engine step (T-42, `scripts/take-v2-engine-fixture.mjs`): a finished one (the
 * step failed once and passed on its second session), one left open while its session ran (the state
 * holds the open record with the session's id), and one whose first outcome was unknown and that a person
 * resumed (`source: session`, `run_resumed.session`).
 */
const V2_ENGINE_FINISHED = "r_0mw18z041_oscj";
const V2_ENGINE_OPEN = "r_0mw18z17b_0uiy";
const V2_ENGINE_UNKNOWN = "r_0mw18z1td_qe4s";
const V2_ENGINE_RUNS = [V2_ENGINE_FINISHED, V2_ENGINE_OPEN, V2_ENGINE_UNKNOWN];
/**
 * The format-2 runs with a `worker_note` (T-44, `fixtures/formats/v2-worker/`), started by a real
 * `kodel serve` daemon with a scripted launcher: one whose worker's holder was lost (another agent then
 * finished it), one left open after a launch that threw before it made a record (`not_started`).
 */
const V2_WORKER_LOST = "r_0mwq65e84_mwmp";
const V2_WORKER_OPEN = "r_0mwq65epm_wgg7";
const V2_WORKER_RUNS = [V2_WORKER_LOST, V2_WORKER_OPEN];
/**
 * The format-2 run with steps that ask for a model, worked by two workers of a fork (T-43,
 * `scripts/take-v2-model-fixture.mjs`): the hand-in of each worker carries `worker_models`.
 */
const V2_MODEL_RUN = "r_0mwplbn3u_f9l6";
/**
 * The format-2 runs whose records carry the role of the server (5M9D, `scripts/take-v2-roles-fixture.mjs`,
 * real `kodel mcp` servers): one started by a server with no role and worked by a worker's, one started
 * by the worker's and left open at its first step.
 */
const V2_ROLES_FINISHED = "r_0mwsbvbls_qkaa";
const V2_ROLES_OPEN = "r_0mwsbvf52_q1cs";
const V2_ROLES_RUNS = [V2_ROLES_FINISHED, V2_ROLES_OPEN];
/**
 * The format-2 runs with a decision an agent made for the person (5M9D,
 * `scripts/take-v2-manager-fixture.mjs`, real `kodel mcp` servers with `decisions.agent` on), all left
 * open: a gate and a pipeline change decided through a manager's server (`decided_via: manager`), and a
 * gate decided by an agent where the run is worked (no `decided_via`).
 */
const V2_MANAGER_GATE = "r_0mwtbx5bv_kyns";
const V2_MANAGER_CHANGE = "r_0mwtbx7v2_cye8";
const V2_MANAGER_OWN = "r_0mwtbx9p5_lbl7";
const V2_MANAGER_RUNS = [V2_MANAGER_GATE, V2_MANAGER_CHANGE, V2_MANAGER_OWN];

/**
 * The format-2 runs with `run_started.origin` and the event `agent_stopped` (`fixtures/formats/v2-origin/`,
 * `scripts/take-v2-origin-fixture.mjs`, a real host): one started as an agent through a manager and left open at
 * its first step, one started by a person at the TUI and finished.
 */
const V2_ORIGIN_OPEN = "r_0mwx8a4t9_l1xz";
const V2_ORIGIN_DONE = "r_0mwx8a4z5_uhx1";
const V2_ORIGIN_RUNS = [V2_ORIGIN_OPEN, V2_ORIGIN_DONE];
/**
 * The format-2 runs a person decided over the node's local socket (`fixtures/formats/v2-local/`,
 * `scripts/take-v2-local-fixture.mjs`, a real host): one started over it (`origin.via: local`) with its gate
 * approved over it (`decided_via: local`) and left open at its last step, one canceled over it.
 */
const V2_LOCAL_OPEN = "r_0mx5ybxva_3npn";
const V2_LOCAL_CANCELED = "r_0mx5ybyjy_isk4";
const V2_LOCAL_RUNS = [V2_LOCAL_OPEN, V2_LOCAL_CANCELED];
/**
 * The format-2 run with attachments (T-45, `scripts/take-v2-attachment-fixture.mjs`): two versions of a plan (the
 * first too short for the step's `attachment` check), a PNG, the gate and a later step.
 */
const V2_ATTACHMENT_RUN = "r_0mwrset3s_actm";
/**
 * The canceled runs (NE3N, `scripts/take-cancel-fixtures.mjs`): a run of format 1 (a copy of the paused run of
 * `v1-open`) and one of format 2 canceled through a real manager's server, and one of format 2 canceled by the
 * person.
 */
const V1_CANCEL_AGENT = "r_0mvxulvel_5xgk";
const V2_CANCEL_AGENT = "r_0mx08u614_ol5w";
const V2_CANCEL_PERSON = "r_0mx08u6cx_t0j2";
const V2_CANCEL_RUNS = [V2_CANCEL_AGENT, V2_CANCEL_PERSON];
/** The format-2 run that stands in for "a finished run of this engine" in the tests of how a run that is read behaves. */
const V2_RUN = DEV_RUNS[1] as string;

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

/** Every file under `dir`, as `a/b` paths (the same on every system) with the hash of its bytes. */
async function hashTree(dir: string, base = dir): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(found, await hashTree(path, base));
    else found[relative(base, path).split("\\").join("/")] = sha256(await readFile(path));
  }
  return found;
}

/** The files of a format directory that differ from its `hashes.json`, missing or extra ones too. */
async function changedFixtureFiles(formatDir: string): Promise<string[]> {
  const expected = JSON.parse(await readFile(join(formatDir, "hashes.json"), "utf8")) as Record<
    string,
    string
  >;
  const actual = await hashTree(formatDir);
  delete actual["hashes.json"];
  const names = new Set([...Object.keys(expected), ...Object.keys(actual)]);
  return [...names].filter((name) => expected[name] !== actual[name]).sort();
}

/** A person's path in a file: Unix or Windows, the latter also as it is written inside JSON. */
const PERSONAL_PATH = /\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users/;

/** Fails with the rule when a fixture file differs from `hashes.json`. */
async function expectFixturesUntouched(formatDir: string): Promise<void> {
  const changed = await changedFixtureFiles(formatDir);
  if (changed.length > 0) {
    throw new Error(
      `fixture changed: add v2 instead of editing v1 (${changed.join(", ")}); see fixtures/formats/README.md`,
    );
  }
}

async function formatDirs(root = FORMATS): Promise<string[]> {
  return (await readdir(root, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && /^v\d+(-[a-z0-9-]+)?$/.test(e.name))
    .map((e) => e.name)
    .sort();
}

/** The run directories of a format; other directories (`history/`, golden events) are not runs. */
async function runIds(format: string, root = FORMATS): Promise<string[]> {
  return (await readdir(join(root, format), { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith("r_"))
    .map((e) => e.name)
    .sort();
}

let tmp: string;
/** The repository root of a store made from the fixtures; the name has a space on purpose. */
let root: string;
const runsDir = () => join(root, ".kodel", "runs");

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), "kodel formats-"));
  root = join(tmp, "a repo");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function copyRuns(format: string, only?: string, from = FORMATS): Promise<void> {
  for (const id of await runIds(format, from)) {
    if (only && id !== only) continue;
    await cp(join(from, format, id), join(runsDir(), id), { recursive: true });
  }
}

const hostFor = () =>
  new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "integrity") });
const storeFor = () => new FileStore({ root: join(root, ".kodel") });

const statePath = (id: string) => join(runsDir(), id, "state.json");
const readState = async (id: string) =>
  JSON.parse(await readFile(statePath(id), "utf8")) as Record<string, unknown>;
const writeState = (id: string, state: Record<string, unknown>) =>
  writeFile(statePath(id), `${JSON.stringify(state, null, 2)}\n`);

const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e as { code?: string; message?: string; name?: string },
  );

describe("the golden runs of the stored formats", () => {
  test("formats_fixtures_have_a_known_set_of_formats_and_runs", async () => {
    expect(await formatDirs()).toEqual([
      "v1",
      "v1-cancel",
      "v1-open",
      "v2",
      "v2-attachment",
      "v2-cancel",
      "v2-engine",
      "v2-local",
      "v2-manager",
      "v2-model",
      "v2-origin",
      "v2-roles",
      "v2-worker",
    ]);
    expect(await runIds("v2-attachment")).toEqual([V2_ATTACHMENT_RUN]);
    expect(await runIds("v1")).toEqual([...V1_RUNS].sort());
    expect(await runIds("v1-open")).toEqual([...V1_OPEN_RUNS].sort());
    expect(await runIds("v2")).toEqual([...V2_RUNS].sort());
    expect(await runIds("v2-engine")).toEqual([...V2_ENGINE_RUNS].sort());
    expect(await runIds("v2-worker")).toEqual([...V2_WORKER_RUNS].sort());
    expect(await runIds("v2-model")).toEqual([V2_MODEL_RUN]);
    expect(await runIds("v2-roles")).toEqual([...V2_ROLES_RUNS].sort());
    expect(await runIds("v2-manager")).toEqual([...V2_MANAGER_RUNS].sort());
    expect(await runIds("v1-cancel")).toEqual([V1_CANCEL_AGENT]);
    expect(await runIds("v2-cancel")).toEqual([...V2_CANCEL_RUNS].sort());
    expect(await runIds("v2-origin")).toEqual([...V2_ORIGIN_RUNS].sort());
    expect(await runIds("v2-local")).toEqual([...V2_LOCAL_RUNS].sort());
  });

  test("formats_a_fixture_file_that_was_edited_fails_the_hash_list", async () => {
    for (const format of await formatDirs()) {
      await expectFixturesUntouched(join(FORMATS, format));
    }
    // The check itself: a copy with one file edited, one removed and one added is reported.
    const copy = join(tmp, "copy");
    await cp(join(FORMATS, "v1"), copy, { recursive: true });
    const id = V1_RUNS[0] as string;
    await writeFile(join(copy, id, "state.json"), "{}");
    await rm(join(copy, id, "snapshots.json"));
    await writeFile(join(copy, id, "extra.txt"), "x");
    await expect(expectFixturesUntouched(copy)).rejects.toThrow(
      "fixture changed: add v2 instead of editing v1",
    );
    expect(await changedFixtureFiles(copy)).toEqual([
      `${id}/extra.txt`,
      `${id}/snapshots.json`,
      `${id}/state.json`,
    ]);
  });

  test("formats_no_fixture_holds_a_path_of_a_person_or_a_seal", async () => {
    for (const format of await formatDirs()) {
      for (const name of Object.keys(await hashTree(join(FORMATS, format)))) {
        expect(name.endsWith("seal.json")).toBe(false);
        const text = await readFile(join(FORMATS, format, name), "utf8");
        expect(text).not.toMatch(PERSONAL_PATH);
        // a run taken on a person's machine must not carry their agent session either: the runs are
        // made with no `CLAUDE_CODE_SESSION_ID` in the environment, and nothing is observed from it
        expect(text, name).not.toContain("observed-env");
        expect(text, name).not.toMatch(/"session"\s*:\s*\{\s*"value"/);
      }
    }
  });

  test("formats_v1_keeps_every_report_file_of_the_runs", async () => {
    // 3 and 2: the task text said 4 and 2, but the source run directories hold these.
    const count = async (id: string) => (await readdir(join(FORMATS, "v1", id, "reports"))).length;
    expect([await count("r_0mvimyn54_tc9o"), await count("r_0mviewgvl_i1ig")]).toEqual([3, 2]);
  });
});

/**
 * Every format directory, against the current engine: every run opens with `status` and `report`
 * and reading changes no byte. Returns how many were opened.
 */
async function checkFormats(from: string): Promise<{ opened: number }> {
  let opened = 0;
  for (const format of await formatDirs(from)) {
    await rm(join(root, ".kodel"), { recursive: true, force: true });
    await copyRuns(format, undefined, from);
    await mkdir(runsDir(), { recursive: true });
    const before = await hashTree(runsDir());
    const host = hostFor();
    const store = storeFor();
    const listed = (await store.listRuns()).map((m) => m.runId).sort();
    expect(listed).toEqual(await runIds(format, from));
    for (const id of listed) {
      const run = await host.open(id);
      expect(run).toBeDefined();
      const status = (await run?.state())?.status;
      expect(
        format === "v1-open" ||
          id === V2_ENGINE_OPEN ||
          id === V2_WORKER_OPEN ||
          id === V2_ROLES_OPEN ||
          id === V2_ORIGIN_OPEN ||
          id === V2_LOCAL_OPEN ||
          V2_MANAGER_RUNS.includes(id)
          ? ["running", "paused"]
          : format === "v1-cancel" || format === "v2-cancel" || id === V2_LOCAL_CANCELED
            ? ["canceled"]
            : ["completed"],
      ).toContain(String(status));
      expect((await store.readJournal(id)).length).toBeGreaterThan(0);
      expect((await run?.report())?.runId).toBe(id);
      expect(await run?.integrityStatus()).toBe("unknown");
      const summary = (await host.runSummaries()).find((r) => r.meta.runId === id);
      expect(summary?.state).toBeDefined();
      expect(summary?.unreadable).toBeUndefined();
      opened += 1;
    }
    expect(await hashTree(runsDir())).toEqual(before);
  }
  return { opened };
}

describe("every stored format against the current engine", () => {
  test("t41_formats_loop_opens_every_run_of_every_format", async () => {
    const { opened } = await checkFormats(FORMATS);
    expect(opened).toBe(
      V1_RUNS.length +
        V1_OPEN_RUNS.length +
        V2_RUNS.length +
        V2_ENGINE_RUNS.length +
        V2_WORKER_RUNS.length +
        V2_ROLES_RUNS.length +
        V2_MANAGER_RUNS.length +
        1 +
        V2_CANCEL_RUNS.length +
        V2_ORIGIN_RUNS.length +
        V2_LOCAL_RUNS.length +
        2,
    );
  });

  test("t41_formats_loop_passes_with_empty_v2_dir", async () => {
    // the loop is not fooled by a format directory with no run in it (the state before the first
    // run of a new format is kept there)
    const copy = join(tmp, "formats");
    await cp(FORMATS, copy, { recursive: true });
    await rm(join(copy, "v2"), { recursive: true, force: true });
    await mkdir(join(copy, "v2"), { recursive: true });
    expect(await checkFormats(copy)).toEqual({
      opened:
        V1_RUNS.length +
        V1_OPEN_RUNS.length +
        V2_ENGINE_RUNS.length +
        V2_WORKER_RUNS.length +
        V2_ROLES_RUNS.length +
        V2_MANAGER_RUNS.length +
        1 +
        V2_CANCEL_RUNS.length +
        V2_ORIGIN_RUNS.length +
        V2_LOCAL_RUNS.length +
        2,
    });
  });

  test("5m9d_role_fixture_opens_and_its_open_run_goes_on", async () => {
    await copyRuns("v2-roles");
    const before = await hashTree(runsDir());
    const reader = hostFor();
    const finished = await reader.open(V2_ROLES_FINISHED);
    expect((await finished?.state())?.status).toBe("completed");
    // `status` and `report` read the role the records carry.
    expect((await finished?.report())?.server_roles).toEqual({
      started_by: "all",
      steps: ["all", "worker"],
    });
    const opened = await reader.open(V2_ROLES_OPEN);
    expect((await opened?.state())?.status).toBe("running");
    expect((await opened?.report())?.server_roles).toEqual({
      started_by: "worker",
      steps: ["worker"],
    });
    expect(await hashTree(runsDir())).toEqual(before);

    // The open run goes on in format 2; its workdir, a placeholder in the fixture, is made real.
    await mkdir(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    await writeState(V2_ROLES_OPEN, { ...(await readState(V2_ROLES_OPEN)), workdir: root });
    const metaPath = join(runsDir(), V2_ROLES_OPEN, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, `${JSON.stringify({ ...meta, workdir: root }, null, 2)}\n`);
    const run = await hostFor().open(V2_ROLES_OPEN);
    if (!run) throw new Error("the open run does not open");
    // A hand-in through a server of another role: the record carries that role, the run decides as ever.
    const done = await run.completeStep("write", 1, "done", undefined, {
      name: "agent",
      version: "1",
      role: "manager",
    });
    expect(done.ok).toBe(true);
    const state = await readState(V2_ROLES_OPEN);
    expect(state.v).toBe(2);
    expect((state.active as { node: string }[]).map((v) => v.node)).toEqual(["ship"]);
    const journal = (await readFile(join(runsDir(), V2_ROLES_OPEN, "journal.jsonl"), "utf8"))
      .split("\n")
      .filter((line) => line.trim())
      .map(
        (line) => JSON.parse(line) as { event: string; v: number; executor?: { role?: string } },
      );
    expect(journal.every((record) => record.v === 2)).toBe(true);
    expect(journal.findLast((r) => r.event === "agent_completed")?.executor?.role).toBe("manager");
  });

  test("5m9d_manager_decision_fixture_opens_and_its_open_run_goes_on", async () => {
    await copyRuns("v2-manager");
    const before = await hashTree(runsDir());
    const reader = hostFor();
    const journalOf = async (id: string) =>
      (await readFile(join(runsDir(), id, "journal.jsonl"), "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    // `status` and `report` read the runs; the report says what the agent decided for the person.
    const gate = await reader.open(V2_MANAGER_GATE);
    expect((await gate?.state())?.status).toBe("running");
    expect((await gate?.report())?.agent_decisions).toEqual([
      {
        at: expect.any(Number),
        what: "gate",
        node: "approve",
        decision: "approved",
        instruction: "approve it",
      },
    ]);
    expect((await gate?.report())?.server_roles).toEqual({
      started_by: "worker",
      steps: ["worker"],
    });
    const change = await reader.open(V2_MANAGER_CHANGE);
    expect((await change?.state())?.status).toBe("running");
    expect((await change?.report())?.agent_decisions).toEqual([
      { at: expect.any(Number), what: "pipeline_change", instruction: "accept the change" },
    ]);
    const own = await reader.open(V2_MANAGER_OWN);
    expect((await own?.state())?.status).toBe("running");
    expect((await own?.report())?.agent_decisions).toHaveLength(1);
    // The stored key itself: on the decisions made through the manager's server, and only there.
    const via = async (id: string) =>
      (await journalOf(id)).filter((r) => r.decided_by === "agent").map((r) => r.decided_via);
    expect(await via(V2_MANAGER_GATE)).toEqual(["manager"]);
    expect(await via(V2_MANAGER_CHANGE)).toEqual(["manager"]);
    expect(await via(V2_MANAGER_OWN)).toEqual([undefined]);
    // reading changed nothing on disk
    expect(await hashTree(runsDir())).toEqual(before);

    // The run a manager decided goes on in format 2; its workdir, a placeholder in the fixture, is made
    // real. The journal is only appended to: the decision keeps its key.
    await mkdir(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    await writeState(V2_MANAGER_GATE, { ...(await readState(V2_MANAGER_GATE)), workdir: root });
    const metaPath = join(runsDir(), V2_MANAGER_GATE, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, `${JSON.stringify({ ...meta, workdir: root }, null, 2)}\n`);
    const journalBefore = await readFile(join(runsDir(), V2_MANAGER_GATE, "journal.jsonl"), "utf8");
    const run = await hostFor().open(V2_MANAGER_GATE);
    if (!run) throw new Error("the open run does not open");
    const done = await run.completeStep("ship", 1, "done", undefined, {
      name: "agent",
      version: "1",
      role: "worker",
    });
    expect(done.ok).toBe(true);
    const state = await readState(V2_MANAGER_GATE);
    expect(state.v).toBe(2);
    expect(state.status).toBe("completed");
    const journalAfter = await readFile(join(runsDir(), V2_MANAGER_GATE, "journal.jsonl"), "utf8");
    expect(journalAfter.startsWith(journalBefore)).toBe(true);
    const journal = await journalOf(V2_MANAGER_GATE);
    expect(journal.every((record) => record.v === 2)).toBe(true);
    expect(journal.find((r) => r.event === "gate_decided")).toMatchObject({
      decided_by: "agent",
      decided_via: "manager",
    });
  });

  test("lsok_format_fixture_round_trip", async () => {
    await copyRuns("v2-local");
    const before = await hashTree(runsDir());
    const reader = hostFor();
    const journalOf = async (id: string) =>
      (await readFile(join(runsDir(), id, "journal.jsonl"), "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    // `status` and `report` read both runs; the report names no agent decision, because none was made.
    const open = await reader.open(V2_LOCAL_OPEN);
    expect((await open?.state())?.status).toBe("running");
    expect((await open?.report())?.agent_decisions ?? []).toEqual([]);
    const canceled = await reader.open(V2_LOCAL_CANCELED);
    expect((await canceled?.state())?.status).toBe("canceled");
    // The stored marks: a person's decision over the socket says `local` and never names an agent.
    const started = (await journalOf(V2_LOCAL_OPEN)).find((r) => r.event === "run_started");
    expect(started).toMatchObject({ origin: { by: "person", via: "local" } });
    const gate = (await journalOf(V2_LOCAL_OPEN)).find((r) => r.event === "gate_decided");
    expect(gate).toMatchObject({ decision: "approved", decided_via: "local" });
    expect(gate).not.toHaveProperty("decided_by");
    const finished = (await journalOf(V2_LOCAL_CANCELED)).find((r) => r.event === "run_finished");
    expect(finished).toMatchObject({ status: "canceled", decided_via: "local" });
    expect(finished).not.toHaveProperty("decided_by");
    // reading changed nothing on disk
    expect(await hashTree(runsDir())).toEqual(before);

    // The open run goes on in format 2 with its workdir made real; the journal is only appended to.
    await mkdir(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    await writeState(V2_LOCAL_OPEN, { ...(await readState(V2_LOCAL_OPEN)), workdir: root });
    const metaPath = join(runsDir(), V2_LOCAL_OPEN, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, `${JSON.stringify({ ...meta, workdir: root }, null, 2)}\n`);
    const journalBefore = await readFile(join(runsDir(), V2_LOCAL_OPEN, "journal.jsonl"), "utf8");
    const run = await hostFor().open(V2_LOCAL_OPEN);
    if (!run) throw new Error("the open run does not open");
    const done = await run.completeStep("ship", 1, "done", undefined, {
      name: "agent",
      version: "1",
    });
    expect(done.ok).toBe(true);
    const state = await readState(V2_LOCAL_OPEN);
    expect(state.v).toBe(2);
    expect(state.status).toBe("completed");
    const journalAfter = await readFile(join(runsDir(), V2_LOCAL_OPEN, "journal.jsonl"), "utf8");
    expect(journalAfter.startsWith(journalBefore)).toBe(true);
  });

  test("tne3n_cancel_fixtures_open_and_report_who_canceled", async () => {
    const journalOf = async (id: string) =>
      (await readFile(join(runsDir(), id, "journal.jsonl"), "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const [format, id, v, byAgent] of [
      ["v1-cancel", V1_CANCEL_AGENT, 1, true],
      ["v2-cancel", V2_CANCEL_AGENT, 2, true],
      ["v2-cancel", V2_CANCEL_PERSON, 2, false],
    ] as const) {
      await rm(join(root, ".kodel"), { recursive: true, force: true });
      await copyRuns(format, id);
      const before = await hashTree(runsDir());
      // `status` and `report` read the run; the report lists the agent's cancel with its decisions.
      const run = await hostFor().open(id);
      const state = await run?.state();
      expect(state?.v).toBe(v);
      expect(state?.status).toBe("canceled");
      const summary = (await hostFor().runSummaries()).find((r) => r.meta.runId === id);
      expect(summary?.state?.status).toBe("canceled");
      const report = await run?.report();
      expect(report?.status).toBe("canceled");
      expect(report?.agent_decisions ?? []).toEqual(
        byAgent ? [{ at: expect.any(Number), what: "cancel", instruction: "cancel that run" }] : [],
      );
      const finished = (await journalOf(id)).find((r) => r.event === "run_finished");
      expect(finished?.status).toBe("canceled");
      expect(typeof finished?.reason).toBe("string");
      expect(finished?.decided_by).toBe(byAgent ? "agent" : undefined);
      expect(finished?.decided_via).toBe(byAgent && v === 2 ? "manager" : undefined);
      // reading changed nothing on disk
      expect(await hashTree(runsDir())).toEqual(before);

      // An older engine that drops the new keys and writes the journal back leaves the run canceled.
      const path = join(runsDir(), id, "journal.jsonl");
      const stripped = (await journalOf(id)).map((record) => {
        if (record.event !== "run_finished") return record;
        const { reason: _r, decided_by: _b, instruction: _i, decided_via: _v, ...rest } = record;
        return rest;
      });
      await writeFile(path, `${stripped.map((r) => JSON.stringify(r)).join("\n")}\n`);
      const again = await hostFor().open(id);
      expect((await again?.state())?.status).toBe("canceled");
      const after = await again?.report();
      expect(after?.status).toBe("canceled");
      expect(after?.agent_decisions ?? []).toEqual([]);
      // and a cancel of it is still a repeat, nothing written
      const repeat = await again?.cancel({ reason: "again" });
      expect(repeat?.ok).toBe(true);
      expect(repeat?.ok === true ? repeat.noop : undefined).toBe(true);
    }
  });

  test("mstart_origin_fixture_opens_and_its_open_run_goes_on", async () => {
    await copyRuns("v2-origin");
    const before = await hashTree(runsDir());
    const reader = hostFor();
    const journalOf = async (id: string) =>
      (await readFile(join(runsDir(), id, "journal.jsonl"), "utf8"))
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    // `status` and `report` read both runs, with the field and the event.
    const open = await reader.open(V2_ORIGIN_OPEN);
    expect((await open?.state())?.status).toBe("running");
    expect((await open?.report())?.runId).toBe(V2_ORIGIN_OPEN);
    const done = await reader.open(V2_ORIGIN_DONE);
    expect((await done?.state())?.status).toBe("completed");
    expect((await done?.report())?.runId).toBe(V2_ORIGIN_DONE);
    expect((await journalOf(V2_ORIGIN_OPEN))[0]?.origin).toMatchObject({
      by: "agent",
      via: "manager",
      forced: ["full", "conflict"],
    });
    expect((await journalOf(V2_ORIGIN_DONE))[0]?.origin).toEqual({ by: "person", via: "tui" });
    // reading changed nothing on disk
    expect(await hashTree(runsDir())).toEqual(before);

    // The open run goes on in format 2, journal appended to; its workdir, a placeholder in the fixture, is made real.
    await mkdir(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    await writeState(V2_ORIGIN_OPEN, { ...(await readState(V2_ORIGIN_OPEN)), workdir: root });
    const metaPath = join(runsDir(), V2_ORIGIN_OPEN, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, `${JSON.stringify({ ...meta, workdir: root }, null, 2)}\n`);
    const journalBefore = await readFile(join(runsDir(), V2_ORIGIN_OPEN, "journal.jsonl"), "utf8");
    const run = await hostFor().open(V2_ORIGIN_OPEN);
    if (!run) throw new Error("the open run does not open");
    const completed = await run.completeStep("write", 1, "done", undefined, {
      name: "agent",
      version: "1",
    });
    expect(completed.ok).toBe(true);
    // a second stop of the agent is journaled too, and the run's own format is kept
    expect((await run.noteAgentStopped({ instruction: "stop again" })).written).toBe(true);
    const state = await readState(V2_ORIGIN_OPEN);
    expect(state.v).toBe(2);
    const journalAfter = await readFile(join(runsDir(), V2_ORIGIN_OPEN, "journal.jsonl"), "utf8");
    expect(journalAfter.startsWith(journalBefore)).toBe(true);
    const journal = await journalOf(V2_ORIGIN_OPEN);
    expect(journal.every((record) => record.v === 2)).toBe(true);
    expect(journal.filter((r) => r.event === "agent_stopped")).toHaveLength(2);
    expect(journal[0]?.origin).toMatchObject({ by: "agent", via: "manager" });
  });

  test("t45_v2_attachment_fixture_opens_and_its_attachments_read", async () => {
    await copyRuns("v2-attachment");
    const before = await hashTree(runsDir());
    const run = await hostFor().open(V2_ATTACHMENT_RUN);
    if (!run) throw new Error("the fixture does not open");
    // the latest of each name, verified against the journal by the hash of the stored file
    expect(
      (await run.listAttachments()).map((a) => [a.name, a.version, a.type, a.scanned, a.state]),
    ).toEqual([
      ["plan.md", 2, "text", true, "ok"],
      ["shot.png", 1, "png", false, "ok"],
    ]);
    // the history of the plan: the first version was too short for the check, the second passed
    expect(
      (await run.listAttachments({ name: "plan.md" })).map((a) => [a.version, a.attempt, a.lines]),
    ).toEqual([
      [1, 1, 2],
      [2, 2, 5],
    ]);
    expect((await run.readAttachment({ name: "plan.md" })).content).toContain("3. Test it.");
    expect((await run.readAttachment({ name: "plan.md", version: 1 })).content).toBe(
      "# Plan\n1. Read the command.\n",
    );
    expect((await run.readAttachment({ name: "shot.png" })).content).toBeUndefined();
    expect((await run.attachmentDiff("plan.md"))?.text).toContain("+3. Test it.");
    const journal = await storeFor().readJournal(V2_ATTACHMENT_RUN);
    const checks = journal.filter((r) => r.event === "check_finished" && r.node === "plan");
    expect(checks.map((r) => r.passed)).toEqual([false, true]);
    expect(String(checks[0]?.reason)).toContain("has 2 lines, at least 3 required");
    // the kept pipeline names the check kind, and is read with it
    expect((await run.currentSpec()).nodes[0]?.checks[0]).toMatchObject({
      kind: "attachment",
      params: { name: "plan.md", min_lines: 3 },
    });
    // the report and the status read it as any run; reading changes no byte
    expect((await run.report()).runId).toBe(V2_ATTACHMENT_RUN);
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t44_v2_worker_fixtures_open_and_report_the_gone_worker", async () => {
    await copyRuns("v2-worker");
    const before = await hashTree(runsDir());
    const host = hostFor();
    const lost = await host.open(V2_WORKER_LOST);
    expect((await lost?.state())?.status).toBe("completed");
    expect((await lost?.report())?.workers_gone).toEqual([
      {
        at: expect.any(Number),
        worker: `kw-${V2_WORKER_LOST}`,
        id: "a_000000001_test",
        reason: "lost",
      },
    ]);
    const open = await host.open(V2_WORKER_OPEN);
    expect((await open?.state())?.status).toBe("running");
    expect((await open?.report())?.workers_gone).toEqual([
      { at: expect.any(Number), worker: `kw-${V2_WORKER_OPEN}`, reason: "not_started" },
    ]);
    // reading changed nothing on disk
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t44_v2_worker_open_run_goes_on_in_format_2", async () => {
    // The open run (no agent was started for it) is continued by any agent; its workdir, a placeholder
    // in the fixture, is made real.
    await mkdir(root, { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    git("init", "-q");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    git("commit", "-q", "--allow-empty", "-m", "initial");
    await copyRuns("v2-worker", V2_WORKER_OPEN);
    await writeState(V2_WORKER_OPEN, { ...(await readState(V2_WORKER_OPEN)), workdir: root });
    const metaPath = join(runsDir(), V2_WORKER_OPEN, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<string, unknown>;
    await writeFile(metaPath, `${JSON.stringify({ ...meta, workdir: root }, null, 2)}\n`);
    const run = await hostFor().open(V2_WORKER_OPEN);
    if (!run) throw new Error("the open run does not open");
    const next = await run.nextStep({ serve: {} });
    expect("node" in next && next.node.slug).toBe("write");
    const done = await run.completeStep("write", 1, "done");
    expect(done.ok).toBe(true);
    // a later worker's death is noted once, in format 2
    const worker = `kw-${V2_WORKER_OPEN}-d1`;
    expect(
      await run.noteWorker({ worker, id: "a_000000002_test", reason: "exited", exit_code: 1 }),
    ).toEqual({ written: true });
    expect(
      await run.noteWorker({ worker, id: "a_000000002_test", reason: "exited", exit_code: 1 }),
    ).toEqual({ written: false });
    const journal = await storeFor().readJournal(V2_WORKER_OPEN);
    expect(journal.every((r) => r.v === RECORD_VERSION)).toBe(true);
    expect(journal.filter((r) => r.event === "worker_note").map((r) => r.reason)).toEqual([
      "not_started",
      "exited",
    ]);
    expect(journal.map((r) => r.event)).toContain("gate_waiting");
    expect((await run.state()).v).toBe(RECORD_VERSION);
  });

  test("t40_v2_fixtures_open", async () => {
    await copyRuns("v2");
    const before = await hashTree(runsDir());
    const host = hostFor();
    const store = storeFor();
    for (const id of DEV_RUNS) {
      const run = await host.open(id);
      expect(run).toBeDefined();
      if (!run) continue;
      const state = await run.state();
      expect(state.v).toBe(RECORD_VERSION);
      expect(state.status).toBe("completed");
      expect(state.pauses).toEqual([]);
      expect(state.active).toEqual([]);
      const report = await run.report();
      expect(report.runId).toBe(id);
      expect(report.status).toBe("completed");
      expect(report.pipeline_changes).toHaveLength(1);
      expect(report.feedback).toBe(1);
      const journal = await store.readJournal(id);
      expect(journal.every((r) => r.v === RECORD_VERSION)).toBe(true);
      expect(journal.filter((r) => r.event === "gate_decided").length).toBeGreaterThanOrEqual(2);
      expect(journal.filter((r) => r.event === "feedback_reported")).toHaveLength(1);
      expect(Array.isArray(journal.find((r) => r.event === "pipeline_accepted")?.effects)).toBe(
        true,
      );
    }
    // the proposal accepted while the critique step was being worked restarted that step
    const proposal = (await host.open(DEV_RUNS[0] as string)) as NonNullable<
      Awaited<ReturnType<typeof host.open>>
    >;
    const { versions } = await proposal.history();
    expect(versions.map((v) => [v.how, v.effects])).toEqual([
      ["started", []],
      ["proposal", [{ kind: "restart", node: "plan-critique" }]],
    ]);
    expect((await proposal.report()).pipeline_changes[0]).toMatchObject({
      source: "proposal",
      nodes: [{ slug: "plan-critique", changes: ["work"] }],
      effects: [{ kind: "restart", node: "plan-critique" }],
    });
    // the change made in the file touched a step the run had not reached: nothing was redone
    const file = (await host.open(V2_RUN)) as NonNullable<Awaited<ReturnType<typeof host.open>>>;
    expect((await file.report()).pipeline_changes[0]).toMatchObject({
      source: "file",
      nodes: [{ slug: "review", changes: ["work"] }],
      effects: [],
    });
    expect((await store.readJournal(V2_RUN)).map((r) => r.event)).toContain("gate_decided");
    // reading changed nothing on disk
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t40_v2_fixtures_are_real_runs", async () => {
    // the runs were made through the real host, not a stand-in: every agent step that was completed
    // had been handed out (a `step_served` record and a served file each), the engine stamped its
    // version, the commands wrote their output, and the agent's commits in the worktree made the
    // hand-ins' `head` and `tree` move and the run's `commits` non-empty
    await copyRuns("v2");
    const store = storeFor();
    for (const id of V2_RUNS) {
      const state = await (await hostFor().open(id))?.state();
      expect(state?.engineVersion, id).toBe("0.1.0");
      const journal = await store.readJournal(id);
      const started = journal.find((r) => r.event === "run_started");
      expect(started?.engine, id).toMatchObject({ version: "0.1.0", commit: "fixture" });
      expect(started?.executor, id).toEqual({
        client: { value: { name: "take-v2-fixtures", version: "0.1.0" }, source: "observed" },
      });
      const served = journal.filter((r) => r.event === "step_served");
      expect(served.length, id).toBeGreaterThan(0);
      const handIns = journal.filter((r) => r.event === "agent_completed");
      for (const handIn of handIns) {
        expect(
          served.some((r) => r.node === handIn.node && r.attempt === handIn.attempt),
          `${id}: ${handIn.node} #${handIn.attempt} was served`,
        ).toBe(true);
        expect(typeof handIn.head, id).toBe("string");
        expect(typeof handIn.tree, id).toBe("string");
      }
      expect(Object.keys(state?.served ?? {}).length, id).toBe(served.length);
      const servedFiles = await readdir(join(runsDir(), id, "served"));
      expect(servedFiles.length, id).toBe(served.length);
      const finished = journal.find((r) => r.event === "run_finished");
      const commits = (finished?.commits ?? []) as string[];
      expect(commits.length, id).toBeGreaterThan(0);
      expect(finished?.head, id).toBe(commits[0]);
    }
    // the dev run to `publish`: the commands really ran, and the agent committed between hand-ins
    const dev = DEV_RUNS[0] as string;
    const devJournal = await store.readJournal(dev);
    const heads = new Set(
      devJournal.filter((r) => r.event === "agent_completed").map((r) => r.head as string),
    );
    const trees = new Set(
      devJournal.filter((r) => r.event === "agent_completed").map((r) => r.tree as string),
    );
    expect(heads.size).toBeGreaterThan(3);
    expect(trees.size).toBe(heads.size);
    expect(devJournal.find((r) => r.event === "run_finished")?.commits).toHaveLength(5);
    const commands = devJournal.filter((r) => r.event === "command_finished");
    expect(commands.map((r) => [r.node, r.passed])).toEqual([
      ["verify", true],
      ["test", true],
      ["build", true],
      ["sync", true],
    ]);
    for (const record of commands) {
      expect((record.output as { ref: string }).ref).toMatch(/^artifacts\//);
    }
    expect(
      await readFile(join(runsDir(), dev, "artifacts", "sync-1-command.txt"), "utf8"),
    ).toContain("no conflicts with origin/main");
    // the publish checks that need GitHub were left out of the scratch copy of the pipeline: four ran
    expect(
      devJournal.filter((r) => r.event === "check_finished" && r.node === "publish"),
    ).toHaveLength(4);
  });

  test("t40_fork_run_fixture_in_v2_shows_forks", async () => {
    // a real fork run of this engine: the state carries the fork instance, every branch visit was
    // attributed to its branch, the journal shows the overlap and the join entered after a failure,
    // and the run (no pause left, none ever taken) reads with `status`, `report` and the fork summary
    await copyRuns("v2", FORK_RUN);
    const before = await hashTree(runsDir());
    const host = hostFor();
    const run = await host.open(FORK_RUN);
    expect(run).toBeDefined();
    if (!run) return;
    const state = await run.state();
    expect(state.v).toBe(RECORD_VERSION);
    expect(state.status).toBe("completed");
    expect(state.pauses).toEqual([]);
    expect(state.active).toEqual([]);
    expect(state.trail).toEqual(["impl", "verify", "test", "fix", "test", "fix"]);
    expect(state.forks?.f1).toMatchObject({
      from: "impl",
      label: "passed",
      join: "fix",
      branches: ["verify", "test"],
      joined: 2,
    });
    expect(Object.keys(state.forks?.f1?.arrived ?? {}).sort()).toEqual(["test", "verify"]);
    const journal = await storeFor().readJournal(FORK_RUN);
    expect(journal.every((r) => r.v === RECORD_VERSION)).toBe(true);
    const entered = journal.filter((r) => r.event === "node_entered");
    expect(entered.map((r) => [r.node, r.branch])).toEqual([
      ["impl", undefined],
      ["verify", "verify"],
      ["test", "test"],
      ["fix", undefined],
      ["test", "test"],
      ["fix", undefined],
    ]);
    // the two branches ran at the same time: `test` settled before `verify` finished
    const events = journal.map((r) => r.event);
    const settledTest = journal.findIndex(
      (r) => r.event === "branch_settled" && r.branch === "test",
    );
    const finishedVerify = journal.findIndex(
      (r) => r.event === "node_finished" && r.node === "verify",
    );
    expect(settledTest).toBeGreaterThan(0);
    expect(settledTest).toBeLessThan(finishedVerify);
    expect(events.filter((e) => e === "join_reached")).toHaveLength(2);
    expect(journal.find((r) => r.event === "join_reached")?.failed).toEqual(["test"]);
    expect(journal.filter((r) => r.event === "run_paused")).toHaveLength(0);
    expect(journal.find((r) => r.event === "agent_completed" && r.node === "fix")?.outcome).toBe(
      "restart_failed",
    );
    const report = await run.report();
    expect(report.status).toBe("completed");
    // the failed branch was run again by `restart_failed` and passed: the run does not stand on it
    expect(report.failed_branches).toBe(false);
    expect(report.forks).toHaveLength(1);
    expect(report.forks[0]).toMatchObject({
      fork: "f1",
      branches: ["verify", "test"],
      arrived: ["verify", "test"],
      failed: [],
      unfinished: [],
      joined: 2,
    });
    expect(report.forks[0]?.overlaps).toEqual([
      { branches: ["verify", "test"], seconds: expect.any(Number) },
    ]);
    expect(report.critical_path).toHaveLength(1);
    expect(report.critical_path[0]?.fork).toBe("f1");
    expect(report.busy_wall_s).toBeGreaterThan(0);
    expect(report.busy_wall_s).toBeLessThanOrEqual(report.work_s);
    expect(report.pauses).toBe(0);
    expect(await run.integrityStatus()).toBe("unknown");
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t40_paused_fork_run_fixture_pins_pauses", async () => {
    // a real fork run whose `test` branch ran out of its one attempt while `verify` went on: the
    // branch paused with its fork attribution, a person resumed that node, the branch's fix step ran
    // and `test` passed. `end()` clears `pauses` on the final state, so what the fixture pins is the
    // journal's `run_paused` (with `fork` and `branch`) and `run_resumed` (with the node), the
    // report's count of pauses, and the `forks` of the state; the run opens with `status` and `report`
    await copyRuns("v2", PAUSED_FORK_RUN);
    const before = await hashTree(runsDir());
    const host = hostFor();
    const run = await host.open(PAUSED_FORK_RUN);
    expect(run).toBeDefined();
    if (!run) return;
    const state = await run.state();
    expect(state.v).toBe(RECORD_VERSION);
    expect(state.status).toBe("completed");
    expect(state.pauses).toEqual([]);
    expect(state.active).toEqual([]);
    expect(state.trail).toEqual(["impl", "verify", "test", "fix-test", "test", "fix"]);
    expect(state.forks).toEqual({
      f1: {
        id: "f1",
        from: "impl",
        label: "passed",
        join: "fix",
        branches: ["verify", "test"],
        arrived: {
          verify: { node: "verify", label: "passed", seq: expect.any(Number) },
          test: { node: "test", label: "passed", seq: expect.any(Number) },
        },
        joined: 1,
      },
    });
    const journal = await storeFor().readJournal(PAUSED_FORK_RUN);
    expect(journal.every((r) => r.v === RECORD_VERSION)).toBe(true);
    const paused = journal.filter((r) => r.event === "run_paused");
    expect(paused).toHaveLength(1);
    expect(paused[0]).toMatchObject({
      reason: "consecutive",
      node: "test",
      fork: "f1",
      branch: "test",
    });
    const resumed = journal.filter((r) => r.event === "run_resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({
      reason: "consecutive",
      node: "test",
      fork: "f1",
      branch: "test",
    });
    // the sibling went on and arrived while the branch was paused; the join was entered once, after
    // the resumed branch passed
    const seqOf = (match: (r: (typeof journal)[number]) => boolean) =>
      journal.find(match)?.seq as number;
    const verifyArrived = seqOf((r) => r.event === "branch_settled" && r.branch === "verify");
    expect(seqOf((r) => r.event === "run_paused")).toBeLessThan(verifyArrived);
    expect(verifyArrived).toBeLessThan(seqOf((r) => r.event === "run_resumed"));
    expect(journal.filter((r) => r.event === "join_reached")).toEqual([
      expect.objectContaining({ fork: "f1", join: "fix", failed: [] }),
    ]);
    expect(
      journal.filter((r) => r.event === "node_entered").map((r) => [r.node, r.attempt, r.branch]),
    ).toEqual([
      ["impl", 1, undefined],
      ["verify", 1, "verify"],
      ["test", 1, "test"],
      ["fix-test", 1, "test"],
      ["test", 2, "test"],
      ["fix", 1, undefined],
    ]);
    const report = await run.report();
    expect(report.status).toBe("completed");
    expect(report.pauses).toBe(1);
    expect(report.failed_branches).toBe(false);
    expect(report.forks).toHaveLength(1);
    expect(report.forks[0]).toMatchObject({
      fork: "f1",
      branches: ["verify", "test"],
      failed: [],
      unfinished: [],
      joined: 1,
    });
    expect(report.nodes.find((n) => n.node === "test")?.attempts).toHaveLength(2);
    expect(await run.integrityStatus()).toBe("unknown");
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t41_v1_history_fixtures_are_not_runs", async () => {
    expect(await readdir(join(FORMATS, "v1"))).toContain("history");
    expect(await runIds("v1")).not.toContain("history");
  });

  test("t41_v1_run_opens_where_it_was_refused", async () => {
    await copyRuns("v1");
    for (const id of V1_RUNS) {
      const run = plainHost(root, tmp).open(id);
      const state = await run.state();
      // the model keeps the format the run lives in
      expect(state.v).toBe(1);
      expect(state.status).toBe("completed");
      expect(state.pauses).toEqual([]);
      expect((await run.report()).runId).toBe(id);
      expect(await run.nextStep()).toBeDefined();
      expect(await storeFor().readState(id)).toBeDefined();
    }
  });

  test("t41_v1_note_names_the_config_keys_the_older_kodel_refuses", async () => {
    // an older kodel refuses a project config with an `agents:` block (forks): the note says so when
    // the config has one, and only then
    const store = storeFor();
    await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n").catch(
      async () => {
        await mkdir(join(root, ".kodel"), { recursive: true });
        await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
      },
    );
    expect(await store.olderKodelNote()).toBe("");
    await writeFile(
      join(root, ".kodel", "config.yaml"),
      "worktree:\n  mode: off\nagents:\n  claim_ttl_s: 120\n",
    );
    const note = await store.olderKodelNote();
    expect(note).toContain("`agents:` block");
    expect(note).toContain("config.yaml");
  });

  test("t41_v1_clean_run_is_never_modified", async () => {
    await copyRuns("v1");
    const id = V1_RUNS[0] as string;
    const run = plainHost(root, tmp).open(id);
    // the format is read by its codec and the hash is only what it is: unknown on this machine
    expect(await run.integrityStatus()).toBe("unknown");
    expect(await storeFor().checkSeal(id)).toBe("unsealed");
  });

  test("t41_v1_run_accepts_ack_seal_wait_changes", async () => {
    await copyRuns("v1");
    const host = hostFor();
    const id = V1_RUNS[1] as string;
    // each one succeeds as it does for a run of the current format; none throws
    expect(await host.seal(id)).toBeUndefined();
    const run = await host.open(id);
    if (!run) throw new Error("the fixture does not open");
    await expect(run.acknowledge()).resolves.toBeDefined();
    expect(await run.pendingChange()).toBeUndefined();
    expect(await run.history()).toBeDefined();
  });

  test("t41_cancel_of_a_finished_v1_run_says_it_is_over", async () => {
    // `run.cancel()` of the host API on a finished run of format 1 answers as for a finished run of
    // format 2: it is over; it is not "format 1", and nothing on disk changes. Since NE3N the answer
    // names it (`RUN_FINISHED`) instead of a silent ok; what T-41 holds here is unchanged.
    await copyRuns("v1");
    const id = V1_RUNS[0] as string;
    const before = await hashTree(runsDir());
    const decision = await plainHost(root, tmp).open(id).cancel();
    expect(decision.ok).toBe(false);
    if (!decision.ok) {
      expect(decision.error.code).toBe("RUN_FINISHED");
      expect(decision.error.message).not.toContain("format");
    }
    expect(await hashTree(runsDir())).toEqual(before);
  });

  test("t41_find_active_and_latest_follow_v2_for_v1_runs", async () => {
    await copyRuns("v1");
    const store = storeFor();
    const meta = await store.readMeta(V1_RUNS[0] as string);
    const { pipeline, task } = meta as { pipeline: string; task: string };
    // a finished run of format 1 is found like a finished run of format 2: it is the latest, it is not active
    expect((await store.findLatest(pipeline, task))?.state.v).toBe(1);
    expect(await store.findActive(pipeline, task)).toBeUndefined();
  });

  test("t41_d3_start_finds_an_open_v1_run_as_it_finds_an_open_v2_run", async () => {
    await copyRuns("v1-open", V1_OPEN_GATE);
    await copyRuns("v2", V2_RUN);
    const store = storeFor();
    const v1 = (await store.readMeta(V1_OPEN_GATE)) as { pipeline: string; task: string };
    const v2 = (await store.readMeta(V2_RUN)) as { pipeline: string; task: string };
    // the baseline: an open run of format 2 for its pipeline and task is the active one
    await writeState(V2_RUN, { ...(await readState(V2_RUN)), status: "running" });
    expect((await store.findActive(v2.pipeline, v2.task))?.meta.runId).toBe(V2_RUN);
    // and so is an open run of format 1: it is neither skipped nor refused
    const found = await store.findActive(v1.pipeline, v1.task);
    expect(found?.meta.runId).toBe(V1_OPEN_GATE);
    expect(found?.state.v).toBe(1);
  });

  test("t41_status_lists_v1_runs_like_others", async () => {
    await copyRuns("v1");
    await copyRuns("v1-open");
    const summaries = await hostFor().runSummaries();
    expect(summaries.map((r) => r.meta.runId).sort()).toEqual([...V1_RUNS, ...V1_OPEN_RUNS].sort());
    for (const summary of summaries) {
      expect(summary.state?.v).toBe(1);
      expect(summary.unreadable).toBeUndefined();
    }
  });

  test("t41_report_without_run_picks_latest_readable", async () => {
    await copyRuns("v1");
    await copyRuns("v2", V2_RUN);
    const summaries = await hostFor().runSummaries();
    expect(summaries.every((r) => r.state !== undefined)).toBe(true);
    expect(summaries.map((r) => r.meta.runId).sort()).toEqual([...V1_RUNS, V2_RUN].sort());
  });

  test("t41_meta_version_unchanged_and_messages_distinct", async () => {
    expect(META_VERSION).toBe(2);
    expect(RECORD_VERSION).toBe(2);
    await copyRuns("v2", V2_RUN);
    const id = V2_RUN;
    // a state of the current format with a meta of an old one: the message names the meta format
    const metaPath = join(runsDir(), id, "meta.json");
    const meta = JSON.parse(await readFile(metaPath, "utf8"));
    await writeFile(metaPath, JSON.stringify({ ...meta, v: 1 }));
    const error = await refusal(hostFor().open(id));
    expect(error?.code).toBe("UNSUPPORTED_FORMAT");
    expect(error?.message ?? "").toContain("meta format 1");
    expect(error?.message ?? "").not.toContain("run-state format");
    // the engine never advises deleting history (decision 1 of T-40)
    expect(error?.message ?? "").not.toContain("remove");
  });

  test("t41_v1_agent_log_fixture_opens_and_its_streams_read", async () => {
    // a real run of this engine with the agent's log kept, taken once before forks; it lives outside
    // the hashed formats directory (the format of `agent_log/` is frozen with the others at the
    // first release). Its state is of format 1: the run opens, and the stored streams read.
    const fixtures = resolve(FORMATS, "..", "agent-log");
    const [id] = (await readdir(fixtures)).filter((name) => name.startsWith("r_"));
    expect(id).toBeDefined();
    await cp(join(fixtures, id as string), join(runsDir(), id as string), { recursive: true });
    expect(await refusal(hostFor().open(id as string))).toBeUndefined();
    const raw = JSON.parse(await readFile(statePath(id as string), "utf8")) as {
      v: number;
      agentLog?: { sessions: Record<string, { length: number; entries: number }> };
    };
    expect(raw.v).toBe(1);
    const store = storeFor();
    const streams = Object.entries(raw.agentLog?.sessions ?? {});
    expect(streams).toHaveLength(2);
    for (const [session, kept] of streams) {
      const read = await readStoredAgentLog(store, id as string, session, kept.length);
      expect(read.ok).toBe(true);
      expect(read.events.length).toBe(kept.entries);
    }
    // no path of the machine that took it
    for (const file of await readdir(join(fixtures, id as string), { recursive: true })) {
      const path = join(fixtures, id as string, file);
      if (!/\.(json|jsonl|yaml)$/.test(path)) continue;
      expect(await readFile(path, "utf8")).not.toMatch(
        /\/Users\/|\/home\/|\/var\/folders|[A-Za-z]:\\{1,2}Users/,
      );
    }
  });

  test("hp9r_v1_journals_have_no_check_id_and_params_hash", async () => {
    // the journal of a format-1 run is read as records (the store refuses only the state); the
    // fields that came later are absent, not made up
    await copyRuns("v1");
    const store = storeFor();
    let seen = 0;
    for (const id of V1_RUNS) {
      const finished = (await store.readJournal(id)).filter((r) => r.event === "check_finished");
      for (const record of finished) {
        expect(record.check_id).toBeUndefined();
        expect(record.params_hash).toBeUndefined();
      }
      seen += finished.length;
    }
    expect(seen).toBeGreaterThan(0);
  });

  test("formats_a_fixture_reads_as_unsealed_never_as_modified", async () => {
    await copyRuns("v1");
    const store = storeFor();
    for (const id of V1_RUNS) expect(await store.checkSeal(id)).toBe("unsealed");
  });

  test("formats_a_finished_run_opens_with_no_git_repository_and_no_workdir", async () => {
    await copyRuns("v2", V2_RUN);
    const id = V2_RUN;
    // The root is not a repository, the snapshots name git objects that exist nowhere, and the
    // workdir in the state is a placeholder path that does not exist.
    expect((await readdir(root)).includes(".git")).toBe(false);
    const run = await hostFor().open(id);
    const workdir = (await run?.report())?.workdir as string;
    expect(workdir).toStartWith("/kodel-fixture/");
    expect(await readdir(workdir).catch(() => undefined)).toBeUndefined();
    expect((await run?.state())?.status).toBe("completed");
    expect(await run?.sealStatus()).toBe("unsealed");
  });

  test("formats_a_field_the_engine_does_not_know_is_kept_not_an_error", async () => {
    await copyRuns("v2", V2_RUN);
    const id = V2_RUN;
    const journalPath = join(runsDir(), id, "journal.jsonl");
    await writeState(id, { ...(await readState(id)), from_the_future: { n: 1 } });
    const lines = (await readFile(journalPath, "utf8")).trimEnd().split("\n");
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0] as string), from_the_future: true });
    await writeFile(journalPath, `${lines.join("\n")}\n`);
    const before = await hashTree(runsDir());

    const run = await hostFor().open(id);
    expect((await run?.report())?.status).toBe("completed");
    expect(await hashTree(runsDir())).toEqual(before);
    expect(await readFile(statePath(id), "utf8")).toContain("from_the_future");
  });

  test("formats_a_run_in_a_format_the_engine_does_not_know_is_unsupported_not_modified", async () => {
    await copyRuns("v1");
    const id = V1_RUNS[0] as string;
    await writeState(id, { ...(await readState(id)), v: 99 });
    const error = await refusal(hostFor().open(id));
    expect(error?.code).toBe("UNSUPPORTED_FORMAT");
    expect(error?.message ?? "").toContain("run-state format 99");
    expect(error?.message ?? "").toContain("upgrade");
    expect(error?.message ?? "").not.toContain("modified");
  });

  test("formats_a_state_that_is_not_json_is_modified_not_unsupported", async () => {
    await copyRuns("v1");
    const id = V1_RUNS[0] as string;
    await writeFile(statePath(id), "{ not json");
    const error = await refusal(hostFor().open(id));
    expect(error?.code).toBe("STATE_MODIFIED_EXTERNALLY");
  });

  test("formats_a_state_without_a_format_version_is_modified_not_unsupported", async () => {
    await copyRuns("v1");
    const id = V1_RUNS[0] as string;
    const { v: _v, ...rest } = await readState(id);
    await writeState(id, rest);
    const error = await refusal(hostFor().open(id));
    expect(error?.code).toBe("STATE_MODIFIED_EXTERNALLY");
    expect(error?.message ?? "").toContain("no run-state format version");
  });

  test("t40_scripts_list_v1_runs_finds_them", async () => {
    await copyRuns("v1");
    // both finished: nothing to list
    expect(await listOpenRuns(root)).toEqual([]);
    // one running and one paused in format 1, one running in the current format
    const [running, paused] = V1_RUNS as [string, string];
    await writeState(running, { ...(await readState(running)), status: "running" });
    await writeState(paused, { ...(await readState(paused)), status: "paused" });
    const current = V2_RUN;
    await copyRuns("v2", current);
    await writeState(current, { ...(await readState(current)), status: "running" });
    const found = await listOpenRuns(root);
    expect(found.map((r) => [r.runId, r.status, r.pipeline])).toEqual([
      [running, "running", "dev"],
      [paused, "paused", "dev"],
    ]);
    expect(found[0]?.task).toContain("pipeline_docs");
    expect(await listOpenRuns(root, RECORD_VERSION)).toMatchObject([
      { runId: current, status: "running" },
    ]);
    // a project without runs
    expect(await listOpenRuns(tmp)).toEqual([]);
    // and the command itself, on this store
    const { execFileSync } = await import("node:child_process");
    const script = resolve(FORMATS, "..", "..", "scripts", "list-v1-runs.mjs");
    let out = "";
    let code = 0;
    try {
      out = execFileSync("node", [script, root], { encoding: "utf8" });
    } catch (error) {
      const failed = error as { status: number; stdout: string };
      code = failed.status;
      out = failed.stdout;
    }
    expect(code).toBe(1);
    expect(out).toContain(`${running}  running  dev`);
    expect(out).toContain(`${paused}  paused  dev`);
    expect(out).not.toContain(current);
  });
});
