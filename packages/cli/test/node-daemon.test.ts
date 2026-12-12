import { describe, expect, test } from "bun:test";
import {
  type NodeRecordHandle,
  NodeRecordRefused,
  type ServeCycleResult,
  type ServeDaemon,
  type ServeRecordHandle,
  ServeRecordRefused,
} from "@kodel-ai/local";
import type { AutostartPause, RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";
import { createNodeDaemon, type NodeDaemonDeps } from "../src/node/daemon";

const EMPTY: ServeMemory = { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] };

/** A project as the node sees it: a scripted serve cycle and a config stamp the test changes. */
function world(entries: RegistryEntry[]) {
  let clock = 1_000;
  const registry: { entries: RegistryEntry[]; autostart: boolean; paused?: AutostartPause } = {
    entries,
    autostart: true,
  };
  /** The hold each project's last cycle was given. */
  const holds = new Map<string, string | undefined>();
  /** What each project's last cycle asks before a start: the hold as it is now. */
  const asks = new Map<string, () => string | undefined>();
  const stamps = new Map<string, string>();
  const exists = new Set(entries.map((e) => e.path));
  const cycles: string[] = [];
  const results = new Map<string, () => Promise<ServeCycleResult>>();
  const built: { id: string; memory: ServeMemory | undefined }[] = [];
  const closed: string[] = [];
  const retired: string[] = [];
  const released: string[] = [];
  const held = new Map<string, string>();
  const unreadable = new Set<string>();
  const log: string[] = [];
  const audit: string[] = [];
  const records: unknown[] = [];
  const memories = new Map<string, ServeMemory>();
  const writeAnswer: { next: { ok: true } | { ok: false; error: unknown } } = {
    next: { ok: true },
  };
  const deps: NodeDaemonDeps = {
    platform: "darwin",
    now: () => clock,
    sleep: async () => undefined,
    readRegistry: async () => ({
      projects: registry.entries,
      autostart: registry.autostart,
      ...(registry.paused === undefined ? {} : { paused: registry.paused }),
    }),
    exists: async (path) => exists.has(path),
    stamp: async (entry) => stamps.get(entry.id) ?? "a",
    open: async (entry) => {
      if (unreadable.has(entry.id)) throw new Error("unknown key: serv (secret=hunter2)");
      return {
        serveWith: (_record, memory) => {
          built.push({ id: entry.id, memory });
          const daemon: ServeDaemon = {
            plan: async () => ({ config: "error", reason: "-" }),
            cycle: async (_signal, options) => {
              cycles.push(entry.id);
              holds.set(entry.id, options?.hold?.());
              if (options?.hold !== undefined) asks.set(entry.id, options.hold);
              const next = results.get(entry.id);
              const result = next === undefined ? { kind: "active" as const } : await next();
              memories.set(entry.id, {
                ...(memories.get(entry.id) ?? memory ?? EMPTY),
                dead_in_a_row: (memories.get(entry.id) ?? memory ?? EMPTY).dead_in_a_row + 1,
              });
              return result;
            },
            run: async () => ({ exit: 0 }),
            memory: () => structuredClone(memories.get(entry.id) ?? memory ?? EMPTY),
          };
          return daemon;
        },
        close: async () => {
          closed.push(entry.id);
        },
      };
    },
    acquireServe: async (entry) => {
      const other = held.get(entry.id);
      if (other !== undefined) throw new ServeRecordRefused("running", other);
      return {
        release: async () => {
          released.push(entry.id);
        },
      } as unknown as ServeRecordHandle;
    },
    record: {
      write: async (update: unknown) => {
        records.push(update);
        return writeAnswer.next;
      },
    } as unknown as NodeRecordHandle,
    log: (line) => log.push(line),
    audit: (line) => audit.push(line),
    retired: async (id) => {
      retired.push(id);
    },
  };
  return {
    deps,
    registry,
    holds,
    asks,
    stamps,
    exists,
    cycles,
    results,
    built,
    closed,
    retired,
    released,
    held,
    unreadable,
    log,
    audit,
    records,
    memories,
    writeAnswer,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const entry = (id: string, paused = false): RegistryEntry => ({
  id,
  uuid: `00000000-0000-7000-8000-${id
    .padStart(12, "0")
    .slice(-12)
    .replace(/[^0-9a-f]/g, "a")}`,
  path: `/code/${id}`,
  ...(paused ? { paused: { by: "laptop", at: 1 } } : {}),
});

/** Lets the cycles started by a tick settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("the node's loop", () => {
  test("jegn_node_cycles_two_projects", async () => {
    const w = world([entry("etude"), entry("my-app")]);
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(w.cycles.sort()).toEqual(["etude", "my-app"]);
    expect(node.projects().map((p) => [p.id, p.state])).toEqual([
      ["etude", "active"],
      ["my-app", "active"],
    ]);
  });

  test("zdxq_every_project_cycles_and_the_node_holds_its_starts_by_its_setting_and_pauses", async () => {
    const w = world([entry("paused", true), entry("idle"), entry("on")]);
    w.results.set("idle", async () => ({
      kind: "idle",
      reason: "the config does not load: x",
    }));
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    // Every project has its cycle: resumes and notes go on under a pause; only new starts stop.
    expect([...w.cycles].sort()).toEqual(["idle", "on", "paused"]);
    expect(w.holds.get("paused")).toBe("the project's queue is paused by laptop");
    expect(w.holds.get("on")).toBeUndefined();
    const states = Object.fromEntries(node.projects().map((p) => [p.id, p]));
    expect(states.paused?.state).toBe("active");
    expect(states.paused?.autostart).toMatchObject({
      on: false,
      setting: true,
      paused: { by: "laptop", at: 1 },
      why: "the project's queue is paused by laptop",
    });
    expect(states.idle?.autostart).toMatchObject({ on: false, why: "the config does not load: x" });
    expect(states.on?.autostart).toEqual({ on: true, setting: true });
    expect(w.audit.some((l) => l.startsWith("paused: the queue is paused by laptop since"))).toBe(
      true,
    );
    // The node's queue, paused by a device: every project is held, and it is said once.
    w.registry.paused = { by: "phone", at: 2 };
    await node.tick();
    await settle();
    expect(w.holds.get("on")).toBe("the node's queue is paused by phone");
    expect(node.projects().find((p) => p.id === "on")?.autostart).toMatchObject({
      on: false,
      node_paused: { by: "phone", at: 2 },
    });
    expect(w.audit.filter((l) => l.startsWith("the node's queue is paused by phone"))).toHaveLength(
      1,
    );
    // The node's setting off holds every project too.
    delete w.registry.paused;
    w.registry.autostart = false;
    await node.tick();
    await settle();
    expect(w.holds.get("on")).toBe(
      "autostart is off in the node's settings (autostart: false in projects.yaml)",
    );
    expect(node.projects().find((p) => p.id === "on")?.autostart.setting).toBe(false);
    // No serve record is let go: the cycles go on.
    expect(w.released).toEqual([]);
  });

  test("zdxq_a_pause_from_a_device_holds_the_cycle_already_going", async () => {
    const w = world([entry("app")]);
    let finish: () => void = () => undefined;
    w.results.set(
      "app",
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ kind: "active" });
        }),
    );
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    const ask = w.asks.get("app");
    expect(ask?.()).toBeUndefined();
    // The device's pause, written to the registry while the cycle runs: held before the next look reads it.
    node.notePause({ project: "app", paused: { by: "laptop", at: 5 }, at: 5 });
    expect(ask?.()).toBe("the project's queue is paused by laptop");
    node.notePause({ paused: { by: "phone", at: 6 }, at: 6 });
    expect(ask?.()).toBe("the node's queue is paused by phone");
    node.notePause({ at: 7 });
    node.notePause({ project: "app", at: 7 });
    expect(ask?.()).toBeUndefined();
    finish();
    await settle();
  });

  test("jegn_every_turn_on_is_announced", async () => {
    const w = world([entry("etude")]);
    let enabled = false;
    w.results.set("etude", async () =>
      enabled ? { kind: "active" } : { kind: "idle", reason: "the config does not load: x" },
    );
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(w.audit).toEqual([]);
    enabled = true;
    await node.tick();
    await settle();
    expect(w.audit).toEqual([
      "etude: the node now starts tasks here on its own (autostart on, the queue not paused)",
    ]);
    expect(node.projects()[0]?.serving_since).toBeNumber();
    // Staying on says nothing more.
    await node.tick();
    await settle();
    expect(w.audit.length).toBe(1);
    // A new entry written into the file by hand is announced as well.
    w.registry.entries = [entry("etude"), entry("added")];
    w.exists.add("/code/added");
    await node.tick();
    await settle();
    expect(w.audit.at(-1)).toStartWith("added: the node now starts");
    const last = w.records.at(-1) as { projects: { id: string; serving_since?: number }[] };
    expect(last.projects.every((p) => p.serving_since !== undefined)).toBe(true);
  });

  test("jegn_project_with_another_serve_is_left_alone", async () => {
    const w = world([entry("etude"), entry("my-app")]);
    w.held.set("etude", "kodel serve is already running for this project (pid 4242, since x)");
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(w.cycles).toEqual(["my-app"]);
    const etude = node.projects().find((p) => p.id === "etude");
    expect(etude?.state).toBe("error");
    expect(w.log.join("\n")).toContain("pid 4242");
    // Taken over in the middle: nothing more is done there until the record is taken again.
    w.held.delete("etude");
    await node.tick();
    await settle();
    expect(node.projects().find((p) => p.id === "etude")?.state).toBe("active");
    w.results.set("etude", async () => ({
      kind: "refused",
      reason: "another kodel serve took over",
    }));
    w.held.set("etude", "kodel serve is already running for this project (pid 5151, since y)");
    await node.tick();
    await settle();
    const count = w.cycles.filter((c) => c === "etude").length;
    await node.tick();
    await settle();
    expect(w.cycles.filter((c) => c === "etude").length).toBe(count);
    expect(node.projects().find((p) => p.id === "etude")?.state).toBe("error");
    expect(node.projects().find((p) => p.id === "my-app")?.state).toBe("active");
  });

  test("jegn_one_project_failing_or_hanging_leaves_the_others", async () => {
    const w = world([entry("bad"), entry("hung"), entry("good")]);
    w.unreadable.add("bad");
    let wake: (() => void) | undefined;
    w.results.set(
      "hung",
      () =>
        new Promise<ServeCycleResult>((resolve) => {
          wake = () => resolve({ kind: "active" });
        }),
    );
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    const bad = node.projects().find((p) => p.id === "bad");
    expect(bad?.state).toBe("error");
    // The reason that goes out has no text of the exception.
    expect(bad?.reason).not.toContain("hunter2");
    expect(w.log.join("\n")).toContain("unknown key: serv");
    w.advance(11 * 60_000);
    w.stamps.set("hung", "b");
    await node.tick();
    await settle();
    expect(node.projects().find((p) => p.id === "hung")?.state).toBe("error");
    // No second cycle and no new build while it hangs.
    expect(w.cycles.filter((c) => c === "hung").length).toBe(1);
    expect(w.closed).not.toContain("hung");
    expect(w.cycles.filter((c) => c === "good").length).toBe(2);
    wake?.();
    await settle();
  });

  test("jegn_one_project_failing_or_hanging_leaves_the_others: removing or rebuilding one holds up none", async () => {
    const w = world([entry("hung"), entry("slow"), entry("good")]);
    w.results.set("hung", () => new Promise<ServeCycleResult>(() => undefined));
    // The old build of `slow` takes long to close (calls in hand).
    const open = w.deps.open;
    w.deps.open = async (e) => {
      const runtime = await open(e);
      return e.id === "slow"
        ? { ...runtime, close: () => new Promise<void>(() => undefined) }
        : runtime;
    };
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    // `hung` leaves the registry while its cycle hangs; `slow` is rebuilt while its old build drains.
    w.registry.entries = [entry("slow"), entry("good")];
    w.stamps.set("slow", "changed");
    const before = w.cycles.filter((c) => c === "good").length;
    const done = await Promise.race([
      node.tick().then(() => "done"),
      new Promise((resolve) => setTimeout(() => resolve("held up"), 500)),
    ]);
    expect(done).toBe("done");
    await settle();
    expect(w.cycles.filter((c) => c === "good").length).toBe(before + 1);
    // The new build of `slow` is there at once.
    expect(node.runtime("slow")).toBeDefined();
    expect(w.built.filter((b) => b.id === "slow").length).toBe(2);
    expect(node.projects().map((p) => p.id)).toEqual(["slow", "good"]);
  });

  test("jegn_every_turn_on_is_announced: a return from a hung or failed cycle is no turn-on", async () => {
    const w = world([entry("etude")]);
    let next: () => Promise<ServeCycleResult> = async () => ({ kind: "active" });
    w.results.set("etude", () => next());
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(w.audit.length).toBe(1);
    next = async () => ({ kind: "stopped", reason: "the runs could not be read" });
    await node.tick();
    await settle();
    next = async () => {
      throw new Error("boom");
    };
    await node.tick();
    await settle();
    expect(node.projects()[0]?.state).toBe("error");
    next = async () => ({ kind: "active" });
    await node.tick();
    await settle();
    expect(node.projects()[0]?.state).toBe("active");
    expect(w.audit.length).toBe(1);
    // The config's switch off and on again is a turn-on.
    next = async () => ({ kind: "idle", reason: "serve.enabled is not true in the config" });
    await node.tick();
    await settle();
    next = async () => ({ kind: "active" });
    await node.tick();
    await settle();
    expect(w.audit.length).toBe(2);
  });

  test("jegn_hung_cycle_waking_after_a_tui_resume_starts_nothing", async () => {
    const w = world([entry("etude")]);
    let wake: ((r: ServeCycleResult) => void) | undefined;
    w.results.set(
      "etude",
      () =>
        new Promise<ServeCycleResult>((resolve) => {
          wake = resolve;
        }),
    );
    const node = createNodeDaemon(w.deps);
    await node.tick();
    w.advance(11 * 60_000);
    await node.tick();
    expect(node.projects()[0]?.state).toBe("error");
    // The cycle wakes (the serve cycle itself re-reads the records under the start lock); the node
    // starts no second cycle beside it and only takes the project up again after it.
    wake?.({ kind: "active" });
    await settle();
    expect(w.cycles.length).toBe(1);
    w.results.delete("etude");
    await node.tick();
    await settle();
    expect(w.cycles.length).toBe(2);
    expect(node.projects()[0]?.state).toBe("active");
  });

  test("jegn_config_change_rebuilds_one_project", async () => {
    const w = world([entry("a"), entry("b")]);
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    const firstA = node.runtime("a");
    const firstB = node.runtime("b");
    w.stamps.set("a", "changed");
    await node.tick();
    await settle();
    expect(w.retired).toEqual(["a"]);
    expect(w.closed).toEqual(["a"]);
    expect(node.runtime("a")).not.toBe(firstA);
    expect(node.runtime("b")).toBe(firstB);
    // The serve record goes over without being freed, and the memory goes with it.
    expect(w.released).toEqual([]);
    const rebuilt = w.built.filter((b) => b.id === "a");
    expect(rebuilt.length).toBe(2);
    expect(rebuilt[1]?.memory?.dead_in_a_row).toBe(1);
    // The serve cycle saying the config changed builds it again at the next look too.
    w.results.set("a", async () => ({ kind: "restart", reason: "the config changed" }));
    await node.tick();
    await settle();
    w.results.delete("a");
    await node.tick();
    await settle();
    expect(w.closed).toEqual(["a", "a"]);
    // A person resumes the queue (`project resume`, Start on the board): the memory starts empty.
    w.registry.entries = [{ ...entry("a"), resumed_at: 7 }, entry("b")];
    await node.tick();
    await settle();
    expect(w.built.filter((b) => b.id === "a").at(-1)?.memory).toBeUndefined();
  });

  test("jegn_unregistered_project_is_not_served", async () => {
    const w = world([entry("a"), entry("b")]);
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    w.registry.entries = [entry("b")];
    const before = w.cycles.length;
    await node.tick();
    await settle();
    expect(node.runtime("a")).toBeUndefined();
    expect(w.retired).toContain("a");
    expect(w.released).toContain("a");
    expect(w.cycles.length - before).toBe(1);
    expect(node.projects().map((p) => p.id)).toEqual(["b"]);
  });

  test("jegn_status_is_read_from_the_nodes_record: a project whose starts are blocked says why", async () => {
    const w = world([entry("etude")]);
    w.results.set("etude", async () => ({
      kind: "active",
      blocked: "claude is not on PATH; nothing is started",
    }));
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(node.projects()[0]).toMatchObject({
      state: "active",
      reason: "starts are blocked: claude is not on PATH; nothing is started",
    });
    const last = w.records.at(-1) as { projects: { reason?: string }[] };
    expect(last.projects[0]?.reason).toStartWith("starts are blocked: ");
  });

  test("jegn_second_node_refuses_with_78: a node whose record another node took over stops", async () => {
    const w = world([entry("etude")]);
    w.deps.sleep = async () => {
      w.writeAnswer.next = {
        ok: false,
        error: new NodeRecordRefused("taken_over", "another kodel daemon took over the record"),
      };
    };
    const node = createNodeDaemon(w.deps);
    const result = await node.run(new AbortController().signal);
    expect(result.exit).toBe(78);
    expect(w.log.join("\n")).toContain(
      "another kodel daemon took over the record; this kodel daemon stops",
    );
    // It lets the project go as at any stop.
    expect(w.released).toEqual(["etude"]);
  });

  test("a node record that cannot be written is said once and the node goes on", async () => {
    const w = world([entry("etude")]);
    w.writeAnswer.next = { ok: false, error: new Error("disk full") };
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await node.tick();
    expect(
      w.log.filter((l) => l.includes("the node record was not written: disk full")).length,
    ).toBe(1);
  });

  test("jegn_config_change_rebuilds_one_project: a pause and a resume between two looks lifts the pause", async () => {
    const w = world([{ ...entry("a"), resumed_at: 1 }]);
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    await node.tick();
    await settle();
    expect(w.built.filter((b) => b.id === "a").length).toBe(1);
    // `kodel project pause`, then `resume`, both before the next look: only `resumed_at` changed.
    w.registry.entries = [{ ...entry("a"), resumed_at: 2 }];
    await node.tick();
    await settle();
    const builds = w.built.filter((b) => b.id === "a");
    expect(builds.length).toBe(2);
    expect(builds[1]?.memory).toBeUndefined();
    // The serve record was kept, not let go and taken again.
    expect(w.released).toEqual([]);
  });

  test("jegn_status_is_read_from_the_nodes_record: an error keeps its detail for the status only", async () => {
    const w = world([entry("bad")]);
    w.unreadable.add("bad");
    const node = createNodeDaemon(w.deps);
    await node.tick();
    const last = w.records.at(-1) as { projects: { reason?: string; detail?: string }[] };
    expect(last.projects[0]?.reason).toBe("the project cannot be opened; see kodel daemon status");
    expect(last.projects[0]?.detail).toContain("unknown key: serv");
    // The built-in redaction runs on it.
    expect(last.projects[0]?.detail).not.toContain("hunter2");
  });

  test("jegn_windows_node_serves_web_without_agents", async () => {
    const w = world([entry("etude")]);
    w.deps.platform = "win32";
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(w.cycles).toEqual([]);
    expect(w.built).toEqual([]);
    expect(node.runtime("etude")).toBeDefined();
    expect(node.projects()[0]).toMatchObject({ state: "idle", reason: "no agents run on Windows" });
  });

  test("a registry that cannot be read leaves the last one read", async () => {
    const w = world([entry("etude")]);
    const node = createNodeDaemon(w.deps);
    await node.tick();
    w.deps.readRegistry = async () => {
      throw new Error("version 2: written by a newer kodel, upgrade kodel");
    };
    await node.tick();
    await settle();
    expect(node.projects().map((p) => p.id)).toEqual(["etude"]);
    expect(w.log.join("\n")).toContain("the last one read stays");
  });

  test("jegn_node_tells_its_addresses_once_the_projects_are_open", async () => {
    const w = world([entry("etude"), entry("broken")]);
    w.unreadable.add("broken");
    const opened = w.deps.open;
    let open = 0;
    w.deps.open = async (e) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const runtime = await opened(e);
      open++;
      return runtime;
    };
    const controller = new AbortController();
    let cycles = 0;
    w.deps.sleep = async () => {
      if (++cycles === 3) controller.abort();
    };
    const seen: { open: number; runtime: boolean; broken: string | undefined }[] = [];
    w.deps.ready = () => {
      seen.push({
        open,
        runtime: node.runtime("etude") !== undefined,
        broken: node.projects().find((p) => p.id === "broken")?.state,
      });
    };
    const node = createNodeDaemon(w.deps);
    await node.run(controller.signal);
    // Once, after the first look: the project that opens is open, the one that cannot says so.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toEqual({ open: 1, runtime: true, broken: "error" });
  });

  test("jegn_stop_and_build_change_drain_the_same_way", async () => {
    for (const how of ["signal", "build"] as const) {
      const w = world([entry("etude")]);
      let build = "1";
      w.deps.buildStamp = async () => build;
      let finished = false;
      w.results.set("etude", async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished = true;
        return { kind: "active" };
      });
      const controller = new AbortController();
      w.deps.sleep = async () => {
        if (how === "signal") controller.abort();
        else build = "2";
      };
      const node = createNodeDaemon(w.deps);
      const result = await node.run(controller.signal);
      expect(result.exit).toBe(how === "signal" ? 0 : 75);
      // The action in hand was finished, the project let go, the record released.
      expect(finished).toBe(true);
      expect(w.closed).toEqual(["etude"]);
      expect(w.released).toEqual(["etude"]);
    }
  });
});

/** The node's own sleep: a timer, cut short by the signal. */
const timerSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });

/** The loop as `kodel daemon run` runs it, with a look a minute apart: only `settle` makes it look sooner. */
async function looping(w: ReturnType<typeof world>) {
  w.deps.sleep = timerSleep;
  w.deps.cycleMs = 60_000;
  let ready!: () => void;
  const first = new Promise<void>((resolve) => {
    ready = resolve;
  });
  w.deps.ready = () => ready();
  const node = createNodeDaemon(w.deps);
  const controller = new AbortController();
  const ran = node.run(controller.signal);
  await first;
  return {
    node,
    stop: async () => {
      controller.abort();
      await ran;
    },
  };
}

describe("an add and a remove wait for the node", () => {
  test("settle_add_answers_once_the_project_is_served", async () => {
    const w = world([entry("etude")]);
    const { node, stop } = await looping(w);
    // The project opens slowly: the answer waits for it, not for the next look a minute away.
    let open!: () => void;
    const slow = new Promise<void>((resolve) => {
      open = resolve;
    });
    const opener = w.deps.open;
    w.deps.open = async (e) => {
      if (e.id === "app") await slow;
      return opener(e);
    };
    w.exists.add("/code/app");
    w.registry.entries = [entry("etude"), entry("app")];
    let answered: string | undefined;
    const settled = node.settle("app", "open", 30_000).then((status) => {
      answered = status;
      return status;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBeUndefined();
    expect(node.runtime("app")).toBeUndefined();
    open();
    expect(await settled).toBe("served");
    expect(node.runtime("app")).toBeDefined();
    expect(node.projects().map((p) => p.id)).toEqual(["etude", "app"]);
    await stop();
  });

  test("settle_add_says_opening_when_the_wait_runs_out", async () => {
    const w = world([]);
    const { node, stop } = await looping(w);
    let open!: () => void;
    const never = new Promise<void>((resolve) => {
      open = resolve;
    });
    const opener = w.deps.open;
    w.deps.open = async (e) => {
      await never;
      return opener(e);
    };
    w.exists.add("/code/app");
    w.registry.entries = [entry("app")];
    const started = Date.now();
    expect(await node.settle("app", "open", 50)).toBe("opening");
    // Bounded: it did not hang on the open in hand.
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(node.runtime("app")).toBeUndefined();
    open();
    await stop();
  });

  test("settle_add_says_error_when_the_project_cannot_be_opened", async () => {
    const w = world([]);
    const { node, stop } = await looping(w);
    w.unreadable.add("app");
    w.exists.add("/code/app");
    w.registry.entries = [entry("app")];
    expect(await node.settle("app", "open", 30_000)).toBe("error");
    expect(node.projects()[0]).toMatchObject({
      id: "app",
      state: "error",
      reason: "the project cannot be opened; see kodel daemon status",
    });
    await stop();
  });

  test("settle_remove_answers_once_the_project_is_gone", async () => {
    const w = world([entry("etude"), entry("app")]);
    const { node, stop } = await looping(w);
    expect(node.runtime("app")).toBeDefined();
    w.registry.entries = [entry("etude")];
    // Before the look the node still has it: the answer comes after one.
    expect(await node.settle("app", "gone", 30_000)).toBe("gone");
    expect(node.projects().map((p) => p.id)).toEqual(["etude"]);
    expect(node.runtime("app")).toBeUndefined();
    await stop();
  });

  test("settle_remove_says_removing_when_the_wait_runs_out", async () => {
    // A node that never looks again (its look hangs on the registry): the remove still answers.
    const w = world([entry("app")]);
    const { node, stop } = await looping(w);
    let read!: () => void;
    const stuck = new Promise<void>((resolve) => {
      read = resolve;
    });
    const reader = w.deps.readRegistry;
    w.deps.readRegistry = async () => {
      await stuck;
      return reader();
    };
    w.registry.entries = [];
    expect(await node.settle("app", "gone", 50)).toBe("removing");
    read();
    await stop();
  });
});

describe("TASK-WS the node sweeps idle workspaces", () => {
  test("tws_node_sweeps_each_projects_workspaces_every_ten_minutes", async () => {
    const w = world([entry("etude")]);
    let calls = 0;
    const open = w.deps.open;
    w.deps.open = async (e) => ({
      ...(await open(e)),
      sweepWorkspaces: async () => {
        calls++;
        return calls === 1 ? ["00000000-0000-4000-8000-000000000001"] : [];
      },
    });
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    expect(calls).toBe(1);
    expect(w.log.join("\n")).toContain(
      "etude: 1 idle workspace(s) removed, their branches kept: 00000000-0000-4000-8000-000000000001",
    );
    w.advance(5 * 60_000);
    await node.tick();
    await settle();
    expect(calls).toBe(1);
    w.advance(6 * 60_000);
    await node.tick();
    await settle();
    expect(calls).toBe(2);
    expect(w.log.filter((l) => l.includes("idle workspace")).length).toBe(1);
  });
});

describe("the node keeps checkouts up to date", () => {
  test("sync_node_asks_each_project_at_every_look", async () => {
    const w = world([entry("etude")]);
    let calls = 0;
    const open = w.deps.open;
    w.deps.open = async (e) => ({
      ...(await open(e)),
      syncCheckout: async () => {
        calls++;
      },
    });
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    await node.tick();
    await settle();
    // The project's runtime decides by its settings whether the interval is up; the node only asks.
    expect(calls).toBe(2);
  });

  test("review_a_slow_sync_holds_up_no_look_and_is_not_started_twice", async () => {
    const w = world([entry("etude"), entry("other")]);
    let syncs = 0;
    let drives = 0;
    let release: () => void = () => undefined;
    const fetching = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open = w.deps.open;
    w.deps.open = async (e) => ({
      ...(await open(e)),
      drive: async () => {
        drives++;
      },
      syncCheckout: async () => {
        syncs++;
        await fetching;
      },
    });
    const node = createNodeDaemon(w.deps);
    await node.tick();
    await settle();
    await node.tick();
    await settle();
    // Both looks ended while the fetches still run; each project fetches once at a time.
    expect(drives).toBe(4);
    expect(syncs).toBe(2);
    release();
    await settle();
    await node.tick();
    await settle();
    expect(syncs).toBe(4);
  });
});

describe("TASK-M4CA the node sweeps the sandbox's leftovers", () => {
  test("m4ca_node_sweeps_at_most_every_ten_minutes_and_says_what_it_removed", async () => {
    const w = world([entry("etude")]);
    let calls = 0;
    const node = createNodeDaemon({
      ...w.deps,
      sweepSandbox: () => {
        calls++;
        return calls === 1
          ? { homes: 2, containers: 1, envFiles: 0 }
          : { homes: 0, containers: 0, envFiles: 0 };
      },
    });
    await node.tick();
    await settle();
    expect(calls).toBe(1);
    expect(w.log.join("\n")).toContain(
      "the sandbox's leftovers removed: 2 private home(s), 1 container(s), 0 env file(s)",
    );
    w.advance(5 * 60_000);
    await node.tick();
    await settle();
    expect(calls).toBe(1);
    w.advance(6 * 60_000);
    await node.tick();
    await settle();
    expect(calls).toBe(2);
    // A sweep that removed nothing says nothing.
    expect(w.log.filter((l) => l.includes("leftovers")).length).toBe(1);
  });

  test("m4ca_node_goes_on_when_the_sweep_fails", async () => {
    const w = world([entry("etude")]);
    const node = createNodeDaemon({
      ...w.deps,
      sweepSandbox: () => {
        throw new Error("docker hangs");
      },
    });
    await node.tick();
    await settle();
    expect(w.log.join("\n")).toContain(
      "the sandbox's leftovers could not be removed (docker hangs)",
    );
    expect(w.cycles).toEqual(["etude"]);
  });
});
