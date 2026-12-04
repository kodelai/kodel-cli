import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type NodeRecordHandle,
  projectStamp,
  readRegistry,
  type ServeDaemon,
  type ServeRecordHandle,
} from "@kodel-ai/local";
import type { RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";
import { createNodeDaemon, type NodeDaemonDeps } from "../src/node/daemon";
import { createNodeAdmin } from "../src/node/project-admin";

const EMPTY: ServeMemory = { attempts: {}, mine: [], dead_in_a_row: 0, logged: [], unlaunched: [] };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let tmp: string;
let base: string;
let home: string;

beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-onboard-node-")));
  base = join(tmp, "state");
  home = join(tmp, "home");
  await mkdir(base);
  await mkdir(home);
  await mkdir(join(tmp, "app"));
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

/** The node's loop over the real registry and the real config stamp, with the builds and cycles scripted. */
function node() {
  let clock = 1_000;
  const opened: string[] = [];
  const changed: string[] = [];
  const cycles: string[] = [];
  const hold: { release?: () => void; pending?: Promise<void> } = {};
  const deps: NodeDaemonDeps = {
    platform: "darwin",
    now: () => clock++,
    sleep: async () => undefined,
    readRegistry: async () => (await readRegistry(base)).projects,
    exists: async (path) => (await stat(path).catch(() => undefined))?.isDirectory() === true,
    stamp: (entry: RegistryEntry) => projectStamp(entry.path, base),
    open: async (entry) => {
      opened.push(entry.id);
      return {
        serveWith: (_record, memory) => {
          const daemon: ServeDaemon = {
            plan: async () => ({ config: "error", reason: "-" }),
            cycle: async () => {
              cycles.push(entry.id);
              if (hold.pending !== undefined) await hold.pending;
              return { kind: "active" as const };
            },
            run: async () => ({ exit: 0 }),
            memory: () => structuredClone(memory ?? EMPTY),
          };
          return daemon;
        },
        close: async () => undefined,
      };
    },
    acquireServe: async () => ({ release: async () => undefined }) as unknown as ServeRecordHandle,
    record: { write: async () => ({ ok: true }) } as unknown as NodeRecordHandle,
    log: () => undefined,
    audit: () => undefined,
    changed: (id) => changed.push(id),
  };
  return {
    daemon: createNodeDaemon(deps),
    opened,
    changed,
    cycles,
    hold,
  };
}

describe("the node meets the calls of the window", () => {
  test("onboard_change_is_announced_by_the_next_look_of_the_node (the real loop)", async () => {
    const admin = createNodeAdmin({ base, home });
    const world = node();
    const added = await admin.add({ path: join(tmp, "app") });
    expect(added.ok).toBe(true);
    // The call asked for no look: the node has not opened anything yet.
    expect(world.opened).toEqual([]);
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(1);
    expect(world.daemon.projects().map((p) => p.id)).toEqual(["app"]);
    expect(world.changed).toContain("app");
  });

  test("onboard_serve_in_the_registry_starts_nothing_without_enabled", async () => {
    const admin = createNodeAdmin({ base, home });
    await admin.add({ path: join(tmp, "app") });
    const config = join(tmp, "app", ".kodel", "config.yaml");
    const before = await readFile(config);
    const turned = await admin.serve("app", true);
    expect(turned.ok).toBe(true);
    // Only the registry changed: the config the node reads for `serve.enabled` is the person's and untouched.
    expect(Buffer.compare(before, await readFile(config))).toBe(0);
    expect(await readFile(config, "utf8")).not.toContain("serve:");
    const entry = (await readRegistry(base)).projects[0];
    expect(entry?.serve).toBe(true);
    expect(entry?.serve_on_at).toBeNumber();
    // Without `serve.enabled: true` the real daemon is idle with this reason (serve.test.ts, `jegn_*`).
  });

  test("onboard_settings_change_is_picked_up_by_the_next_look_of_the_node", async () => {
    const admin = createNodeAdmin({ base, home });
    const world = node();
    await admin.add({ path: join(tmp, "app") });
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(1);
    const stamp = await projectStamp(join(tmp, "app"), base);
    const changedBefore = world.changed.length;

    // TASK-SCVH: the settings are a file under the state base, not the config; the node watches both.
    const set = await admin.setSettings("app", { tasks: { store: "project" } });
    expect(set.ok).toBe(true);
    // The call starts no look, and the real stamp (the file the call wrote) moved.
    expect(world.opened.length).toBe(1);
    expect(await projectStamp(join(tmp, "app"), base)).not.toBe(stamp);

    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(2);
    // The node sends no `event: node` for a rebuild with the same state: the window polls.
    expect(world.changed.length).toBe(changedBefore);
  });

  test("onboard_settings_rebuild_waits_for_the_serve_cycle_in_hand", async () => {
    const admin = createNodeAdmin({ base, home });
    const world = node();
    await admin.add({ path: join(tmp, "app") });
    await admin.serve("app", true);
    let release: () => void = () => undefined;
    world.hold.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(1);
    expect(world.cycles.length).toBe(1);

    await admin.setSettings("app", { tasks: { store: "project" } });
    await world.daemon.tick();
    await settle();
    // The cycle is still in hand: the node does not rebuild the project under it.
    expect(world.opened.length).toBe(1);

    release();
    await settle();
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(2);
  });
});
