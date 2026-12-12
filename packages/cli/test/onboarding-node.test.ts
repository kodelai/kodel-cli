import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type NodeRecordHandle,
  pluginPlace,
  projectStamp,
  readRegistry,
  type ServeDaemon,
  type ServeRecordHandle,
} from "@kodel-ai/local";
import { autostartOf, type RegistryEntry } from "@kodel-ai/pipeline-core/node";
import type { ServeMemory } from "@kodel-ai/pipeline-core/serve";
import { createNodeDaemon, type NodeDaemonDeps } from "../src/node/daemon";
import { createNodeAdmin } from "../src/node/project-admin";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebRequest } from "../src/web/handler";
import type { NodePlugins } from "../src/web/plugins";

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
function node(over: Partial<NodeDaemonDeps> = {}) {
  let clock = 1_000;
  const opened: string[] = [];
  const changed: string[] = [];
  const cycles: string[] = [];
  const hold: { release?: () => void; pending?: Promise<void> } = {};
  const deps: NodeDaemonDeps = {
    platform: "darwin",
    now: () => clock++,
    sleep: async () => undefined,
    readRegistry: async () => {
      const registry = await readRegistry(base);
      return {
        projects: registry.projects,
        autostart: autostartOf(registry),
        ...(registry.paused === undefined ? {} : { paused: registry.paused }),
      };
    },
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
    ...over,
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

  test("onboard_zdxq_adding_a_project_writes_no_serve_block_and_leaves_its_queue_unpaused", async () => {
    const admin = createNodeAdmin({ base, home });
    await admin.add({ path: join(tmp, "app") });
    const config = join(base, "projects", "app", "config.yaml");
    // The node's autostart decides, not a block of the person's config: none is written.
    expect(await readFile(config, "utf8")).not.toContain("serve:");
    const entry = (await readRegistry(base)).projects[0];
    expect(entry?.paused).toBeUndefined();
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

  test("e2e_plugin_trust_change_opens_the_project_again", async () => {
    const admin = createNodeAdmin({ base, home });
    const world = node();
    await admin.add({ path: join(tmp, "app") });
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(1);
    const stamp = await projectStamp(join(tmp, "app"), base);

    // Trusting a plugin writes its record under `trust/<project folder>/`: the project's task sources change.
    const place = await pluginPlace(join(tmp, "app"), { ...process.env, KODEL_STATE_DIR: base });
    const record = place.store.trustFile(place.project, "gh");
    await mkdir(dirname(record), { recursive: true });
    await writeFile(record, "{}");
    const trusted = await projectStamp(join(tmp, "app"), base);
    expect(trusted).not.toBe(stamp);
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(2);

    // Untrusting it opens the project again too.
    await rm(record);
    expect(await projectStamp(join(tmp, "app"), base)).not.toBe(trusted);
    await world.daemon.tick();
    await settle();
    expect(world.opened.length).toBe(3);
  });

  test("onboard_settings_rebuild_waits_for_the_serve_cycle_in_hand", async () => {
    const admin = createNodeAdmin({ base, home });
    const world = node();
    await admin.add({ path: join(tmp, "app") });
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

  test("settle_a_secret_set_right_after_the_add_answer_is_kept (the real loop and the real registry)", async () => {
    // The loop looks a minute apart: only the add's own look can open the project in time.
    let ready!: () => void;
    const first = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const world = node({
      cycleMs: 60_000,
      sleep: (ms, signal) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) return resolve();
          const timer = setTimeout(done, ms);
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
          signal.addEventListener("abort", done, { once: true });
        }),
      ready: () => ready(),
    });
    const controller = new AbortController();
    const ran = world.daemon.run(controller.signal);
    await first;
    const api = await demoApi(Date.now());
    const kept: string[] = [];
    const handler = createHandler({
      source: {
        projects: () => world.daemon.projects(),
        project: (id) =>
          world.daemon.runtime(id) === undefined
            ? undefined
            : { id, api, redact: (t) => t, inbox: async () => [] },
        node: () => ({ pid: 1, started: 1, build: "test", url: "", mcp: false, ask: false }),
        settle: (id, want) => world.daemon.settle(id, want),
      },
      devices: new DeviceStore(join(tmp, "web")),
      assets: { html: "<html></html>", js: "app()", css: "body{}" },
      secureCookie: false,
      audit: () => undefined,
      admin: createNodeAdmin({ base, home }),
      plugins: {
        setSecret: async (id: string, input: { name: string }) => {
          kept.push(`${id} ${input.name}`);
          return { ok: true, secret: { name: input.name, set: true, agents: true, used_by: [] } };
        },
      } as unknown as NodePlugins,
    });
    const call = (method: string, path: string, body?: unknown): WebRequest => ({
      method,
      path,
      query: new URLSearchParams(),
      headers: {
        host: "127.0.0.1:4317",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ip: "",
      local: true,
    });
    const added = await handler.handle(call("POST", "/v1/projects", { path: join(tmp, "app") }));
    expect(added.status).toBe(200);
    const answer = JSON.parse(String(added.body)) as {
      project: { id: string; state: string };
      status: string;
    };
    expect(answer.status).toBe("served");
    expect(answer.project.id).toBe("app");
    // Before the add waited for the node, this call answered 404 `unknown_project` until the node's next look.
    const secret = await handler.handle(
      call("POST", "/v1/projects/app/secrets", { name: "GITHUB_TOKEN", value: "x", agents: true }),
    );
    expect(secret.status).toBe(200);
    expect(kept).toEqual(["app GITHUB_TOKEN"]);
    // The remove answers once the node no longer serves it.
    const removed = await handler.handle(call("DELETE", "/v1/projects/app"));
    expect(JSON.parse(String(removed.body))).toMatchObject({ ok: true, status: "gone" });
    expect(world.daemon.projects()).toEqual([]);
    controller.abort();
    await ran;
  });
});
