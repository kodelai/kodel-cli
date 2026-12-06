/**
 * The node, `kodel daemon`, on disk (TASK-JEGN): the registry of its projects (`projects.yaml`) and
 * the record one node per user holds (`daemon/<uid>.json`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError, UUID_PATTERN } from "@kodel-ai/pipeline-core";
import { decodeNodeRecord } from "@kodel-ai/pipeline-core/node";
import {
  type AcquireNodeInput,
  acquireNodeRecord,
  addProject,
  NodeRecordRefused,
  nodePlace,
  type ProcessIdentity,
  readNodeRecord,
  readRegistry,
  registryFile,
  removeProject,
  setAutostartPause,
  updateRegistry,
} from "../src";

let tmp: string;
let base: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-node-files-")));
  base = join(tmp, "state");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** A project folder with a config. */
async function project(name: string, config = "version: 1\n"): Promise<string> {
  const root = join(tmp, name);
  await mkdir(join(root, ".kodel"), { recursive: true });
  await writeFile(join(root, ".kodel", "config.yaml"), config);
  return root;
}

const refusalOf = async <E extends Error>(
  work: Promise<unknown>,
  kind: new (...args: never[]) => E,
) => {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(kind);
    return error as E;
  }
  throw new Error("not refused");
};

describe("jegn the registry of the node", () => {
  test("jegn_registry_change_is_picked_up", async () => {
    expect(await readRegistry(base)).toEqual({ version: 3, projects: [] });
    const etude = await project("Etude");
    const app = await project("my_app");
    expect(await addProject(base, { root: etude })).toEqual({
      id: "etude",
      uuid: expect.stringMatching(UUID_PATTERN),
      path: etude,
    });
    expect(await addProject(base, { root: app, id: "app" })).toEqual({
      id: "app",
      uuid: expect.stringMatching(UUID_PATTERN),
      path: app,
    });
    expect((await readRegistry(base)).projects.map((entry) => entry.id)).toEqual(["etude", "app"]);
    const text = await readFile(registryFile(base), "utf8");
    expect(text).toContain("version: 3");
    expect(text).toContain(`path: ${etude}`);

    // TASK-ZDXQ: a pause says who and when; a resume removes it and says when, so the node lifts what it held.
    const pause = { by: "laptop", at: 11 };
    expect(
      await setAutostartPause(base, { project: "etude", paused: true, by: "laptop", at: 11 }),
    ).toEqual(pause);
    expect((await readRegistry(base)).projects[0]?.paused).toEqual(pause);
    await setAutostartPause(base, { project: "etude", paused: false, by: "laptop", at: 12 });
    expect((await readRegistry(base)).projects[0]?.paused).toBeUndefined();
    expect((await readRegistry(base)).projects[0]?.resumed_at).toBe(12);
    // The node's queue: every project's.
    await setAutostartPause(base, { paused: true, by: "terminal", at: 13 });
    expect((await readRegistry(base)).paused).toEqual({ by: "terminal", at: 13 });
    await setAutostartPause(base, { paused: false, by: "terminal", at: 14 });
    expect((await readRegistry(base)).paused).toBeUndefined();
    expect((await removeProject(base, "app")).path).toBe(app);
    expect(await readRegistry(base)).toEqual({
      version: 3,
      projects: [
        { id: "etude", uuid: expect.stringMatching(UUID_PATTERN), path: etude, resumed_at: 12 },
      ],
    });

    // An unknown id names it and points at the list.
    // One at a time: a change started and not awaited would still be running when the next one begins.
    for (const work of [
      () => removeProject(base, "nope"),
      () => setAutostartPause(base, { project: "nope", paused: true, by: "x", at: 1 }),
    ]) {
      const error = await refusalOf(work(), KodelError);
      expect(error.message).toContain("nope");
      expect(error.message).toContain("kodel project ls");
    }
    // A file a person broke is refused, naming the file and the key.
    await writeFile(
      registryFile(base),
      "version: 3\nprojects:\n  - id: a\n    uuid: 00000000-0000-7000-8000-000000000001\n    path: /a\n    serv: true\n",
    );
    const broken = await refusalOf(readRegistry(base), KodelError);
    expect(broken.code).toBe("CONFIG_INVALID");
    expect(broken.message).toContain(registryFile(base));
    expect(broken.message).toContain("projects[0].serv: unknown key");
    await writeFile(registryFile(base), "version: [1\n");
    expect((await refusalOf(readRegistry(base), KodelError)).message).toContain(registryFile(base));
  });

  test("jegn_registry_concurrent_writers_lose_nothing", async () => {
    const roots = await Promise.all(["a", "b", "c", "d"].map((name) => project(name)));
    await Promise.all(roots.map((root) => addProject(base, { root })));
    expect((await readRegistry(base)).projects.map((entry) => entry.id).sort()).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    // A change that throws changes nothing and lets the lock go.
    await refusalOf(
      updateRegistry(base, () => {
        throw new Error("no");
      }),
      Error,
    );
    await Promise.all([
      setAutostartPause(base, { project: "a", paused: true, by: "x", at: 1 }),
      removeProject(base, "b"),
    ]);
    const after = await readRegistry(base);
    const sorted = [...after.projects].sort((x, y) => x.id.localeCompare(y.id));
    expect(sorted.map((entry) => [entry.id, entry.paused !== undefined])).toEqual([
      ["a", true],
      ["c", false],
      ["d", false],
    ]);
    expect(existsSync(`${registryFile(base)}.lock`)).toBe(false);
  });

  test("jegn_registry_refuses_bad_files_and_duplicates", async () => {
    const root = await project("etude");
    await addProject(base, { root });

    // Another spelling of the same checkout: a symlink, and a case the file system folds.
    const link = join(tmp, "link");
    await symlink(root, link);
    const viaLink = await refusalOf(addProject(base, { root: link, id: "other" }), KodelError);
    expect(viaLink.message).toContain(`${root} is already registered as etude`);
    expect(viaLink.details).toEqual({ reason: "already_registered" });
    const upper = join(tmp, "ETUDE");
    if (existsSync(upper)) {
      const viaCase = await refusalOf(addProject(base, { root: upper, id: "other" }), KodelError);
      expect(viaCase.message).toContain("already registered as etude");
      expect(viaCase.details).toEqual({ reason: "already_registered" });
    }

    // A taken id, an id that is not one, and a folder name that makes none.
    const second = await project("x/etude");
    const taken = await refusalOf(addProject(base, { root: second }), KodelError);
    expect(taken.message).toContain("the id etude is taken");
    expect(taken.message).toContain("--id");
    expect(taken.details).toEqual({ reason: "id_taken" });
    expect((await addProject(base, { root: second, id: "etude-2" })).id).toBe("etude-2");
    const odd = await project("___");
    const nameless = await refusalOf(addProject(base, { root: odd }), KodelError);
    expect(nameless.message).toContain("--id");
    expect(nameless.details).toEqual({ reason: "no_id_from_name" });
    const badId = await refusalOf(addProject(base, { root: odd, id: "Bad_Id" }), KodelError);
    expect(badId.details).toEqual({ reason: "bad_id" });

    // Two clones of one `storage: home` project: one history, so one is registered.
    const home = "storage: home\nproject_id: demo-aaaa1111\n";
    const first = await project("clone-1", home);
    const clone = await project("clone-2", home);
    await addProject(base, { root: first });
    const twin = await refusalOf(addProject(base, { root: clone }), KodelError);
    expect(twin.message).toContain("project_id demo-aaaa1111");
    expect(twin.message).toContain("clone-1");
    expect(twin.details).toEqual({ reason: "same_history" });
    // A config that does not load still keeps its settings in the same folder: the same uuid, the same project.
    const unreadable = await project("clone-3", `${home}not_a_key: 1\n`);
    const same = await refusalOf(addProject(base, { root: unreadable }), KodelError);
    expect(same.details).toEqual({ reason: "same_history" });

    expect((await readRegistry(base)).projects.map((entry) => entry.id)).toEqual([
      "etude",
      "etude-2",
      "clone-1",
    ]);

    // The codes stay the same; the reason is what a caller answers with.
    for (const refusal of [
      await refusalOf(removeProject(base, "nope"), KodelError),
      await refusalOf(
        setAutostartPause(base, { project: "nope", paused: true, by: "x", at: 1 }),
        KodelError,
      ),
    ]) {
      expect(refusal.code).toBe("INVALID_ARGUMENTS");
      expect(refusal.message).toContain("no project nope is registered");
      expect(refusal.details).toEqual({ reason: "unknown_project" });
    }
  });
});

const id = (value: string): ProcessIdentity => ({ method: "ps-lstart", value });

/** Processes by pid: alive ones, with the identity they have now. */
function processes(alive: Record<number, ProcessIdentity | undefined>) {
  return (pid: number, identity: ProcessIdentity | undefined): boolean => {
    if (!(pid in alive)) return false;
    const now = alive[pid];
    if (identity === undefined || now === undefined) return true;
    return now.value === identity.value;
  };
}

const T0 = Date.UTC(2026, 11, 1, 10);
const input = (pid: number, extra: Partial<AcquireNodeInput> = {}): AcquireNodeInput => ({
  pid,
  identity: id(String(pid)),
  now: T0,
  build: "test",
  listen: { host: "127.0.0.1", port: 4317 },
  url: "http://127.0.0.1:4317/",
  mcp: true,
  ask: true,
  platform: "darwin",
  ...extra,
});

describe("jegn the record of the node", () => {
  const place = () => nodePlace({ base, uid: 501 });

  test("jegn_two_nodes_at_once_one_wins", async () => {
    expect(place()).toEqual({
      base,
      dir: join(base, "daemon"),
      file: join(base, "daemon", "501.json"),
    });
    const isSame = processes({ 4242: id("4242"), 5151: id("5151") });
    const tries = await Promise.allSettled([
      acquireNodeRecord(place(), input(4242, { isSame })),
      acquireNodeRecord(place(), input(5151, { isSame })),
    ]);
    const won = tries.filter((t) => t.status === "fulfilled");
    const lost = tries.filter((t) => t.status === "rejected");
    expect(won.length).toBe(1);
    expect(lost.length).toBe(1);
    expect(lost[0]?.status === "rejected" && lost[0].reason).toBeInstanceOf(NodeRecordRefused);
    const holder = won[0]?.status === "fulfilled" ? won[0].value : undefined;
    if (holder === undefined) throw new Error("no winner");

    // The winner rewrites the whole record each cycle; the status reads it and its process.
    const projects = [{ id: "etude", path: "/e", state: "active" as const, serving_since: T0 }];
    expect(await holder.write({ cycle_at: T0 + 5000, projects })).toEqual({ ok: true });
    const read = await readNodeRecord(place(), { isSame });
    expect(read).toEqual({ kind: "record", record: holder.current(), alive: true });
    expect(holder.current().projects).toEqual(projects);
    expect(await readNodeRecord(place(), { isSame: () => false })).toMatchObject({ alive: false });
    await holder.release();
    expect(await readNodeRecord(place())).toBeUndefined();
  });

  test("jegn_second_node_refuses_with_78", async () => {
    const isSame = processes({ 4242: id("4242"), 5151: id("5151") });
    const first = await acquireNodeRecord(place(), input(4242, { isSame }));
    const refused = await refusalOf(
      acquireNodeRecord(place(), input(5151, { isSame, now: T0 + 1000 })),
      NodeRecordRefused,
    );
    expect(refused.why).toBe("running");
    expect(refused.record?.pid).toBe(4242);
    expect(refused.message).toBe(
      `kodel daemon is already running (pid 4242, since ${new Date(T0).toISOString()}, http://127.0.0.1:4317/)`,
    );
    // The first keeps its record.
    const kept = decodeNodeRecord(JSON.parse(await readFile(place().file, "utf8")));
    expect(kept.ok && kept.record.pid).toBe(4242);

    // Windows: no identity is read or checked, and the refusal names the file to remove.
    await first.release();
    const win = await acquireNodeRecord(
      place(),
      input(4242, { isSame, identity: undefined, platform: "win32" }),
    );
    expect(win.current().identity).toBeUndefined();
    const onWindows = await refusalOf(
      acquireNodeRecord(place(), input(5151, { isSame, platform: "win32" })),
      NodeRecordRefused,
    );
    expect(onWindows.message).toContain("pid 4242");
    expect(onWindows.message).toEndWith(`; if no kodel daemon runs, remove ${place().file}`);
    await win.release();

    // A record that cannot be read, or that a newer kodel wrote, refuses and names the file.
    for (const text of ['{ "v": 1 }', JSON.stringify({ v: 9, pid: 1 })]) {
      await writeFile(place().file, text);
      const bad = await refusalOf(
        acquireNodeRecord(place(), input(5151, { isSame })),
        NodeRecordRefused,
      );
      expect(bad.why).toBe("unreadable");
      expect(bad.message).toContain(place().file);
      expect(await readNodeRecord(place())).toMatchObject({ kind: "unreadable" });
    }
  });

  test("jegn_dead_node_record_is_reclaimed", async () => {
    const gone = await acquireNodeRecord(place(), input(4242, { isSame: processes({}) }));
    const next = await acquireNodeRecord(
      place(),
      input(5151, { isSame: processes({ 5151: id("5151") }) }),
    );
    expect(next.current().pid).toBe(5151);
    // The old holder can neither write nor remove the new record.
    const late = await gone.write({ cycle_at: T0 + 1 });
    expect(late.ok).toBe(false);
    expect(!late.ok && late.error).toBeInstanceOf(NodeRecordRefused);
    await gone.release();
    const kept = decodeNodeRecord(JSON.parse(await readFile(place().file, "utf8")));
    expect(kept.ok && kept.record.pid).toBe(5151);

    // A pid that now names another process is not the node.
    const reused = await acquireNodeRecord(
      place(),
      input(6161, { isSame: processes({ 5151: id("someone else"), 6161: id("6161") }) }),
    );
    expect(reused.current().pid).toBe(6161);

    // A record left empty by a node that died while making it is taken once it is old.
    await rm(place().file);
    await writeFile(place().file, "");
    const old = new Date(Date.now() - 60_000);
    await utimes(place().file, old, old);
    const taken = await acquireNodeRecord(place(), input(7171, { isSame: processes({}) }));
    expect(taken.current().pid).toBe(7171);
  });
});

describe("jegn the registry write guard of the manager block (stage 4)", () => {
  const BLOCK = "version: 3\nmanager:\n  engines:\n    claude: { model: opus }\nprojects: []\n";
  const writeBlock = async () => {
    await mkdir(base, { recursive: true });
    await writeFile(registryFile(base), BLOCK);
  };
  const node = async (extra: Partial<AcquireNodeInput> = {}, isSame = () => true) => {
    const handle = await acquireNodeRecord(nodePlace({ base }), input(4242, { isSame, ...extra }));
    return handle;
  };
  const add = (isSame: () => boolean) =>
    updateRegistry(base, (registry) => registry, { node: { isSame, platform: "darwin" } });

  test("jegn_registry_write_refused_while_an_old_node_runs_and_kept_block", async () => {
    await writeBlock();
    // no node record: nothing to protect
    await add(() => true);
    const written = await readFile(registryFile(base), "utf8");
    await node({}, () => true); // no `registry` field: a node of an older build
    const refused = await refusalOf(
      add(() => true),
      KodelError,
    );
    expect(refused.message).toContain(
      "restart the node first: kodel daemon stop, then kodel daemon run",
    );
    // the file is untouched by the refusal
    expect(await readFile(registryFile(base), "utf8")).toBe(written);
  });

  test("jegn_registry_write_allowed_when_the_node_reads_version_2_or_is_gone", async () => {
    await writeBlock();
    const handle = await node({ registry: 3 }, () => true);
    await add(() => true);
    await handle.release();
    await node({}, () => false); // an old record whose process is gone
    await add(() => false);
  });

  test("jegn_registry_write_refused_when_liveness_cannot_be_checked", async () => {
    await writeBlock();
    // a record with no identity, on a platform that reads one: the check cannot be made
    await acquireNodeRecord(nodePlace({ base }), {
      ...input(4242),
      identity: undefined,
      isSame: () => false,
    });
    const refused = await refusalOf(
      updateRegistry(base, (r) => r, { node: { platform: "darwin" } }),
      KodelError,
    );
    expect(refused.message).toContain("restart the node first");
  });

  test("jegn_registry_without_a_block_is_never_guarded", async () => {
    await mkdir(base, { recursive: true });
    await writeFile(registryFile(base), "version: 3\nprojects: []\n");
    await node({}, () => true);
    await add(() => true);
  });
});
