/**
 * What codex's sandbox changes for kodel (TASK-FHXB, the codex spike): a command there may not run `ps`, so the guard
 * of a person's commands walks the parents one by one; and a command there runs in a process group of its own, so
 * the holder lists the groups of the engine's descendants before it signals the engine's group.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { descendantGroupsIn, descendantGroupsOf } from "../src/process-table";
import { type GuardView, insideSession, parentByLsof } from "../src/session-guard";

const children: ChildProcess[] = [];
const groups: number[] = [];
afterEach(() => {
  for (const group of groups.splice(0)) {
    try {
      process.kill(-group, "SIGKILL");
    } catch {
      // gone
    }
  }
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

const psWorks =
  spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)], { encoding: "utf8" }).status === 0;

describe("fhxb codex's sandbox and kodel's guards", () => {
  test("fhxb_guard_walks_the_parents_where_ps_is_refused", () => {
    // A sandbox that refuses `ps`: no table, but each process's parent can be asked.
    const parents = new Map([
      [400, 300],
      [300, 200],
      [200, 100],
      [100, 1],
    ]);
    const view = (asked: number[] = []): GuardView => ({
      rows: () => undefined,
      identity: () => undefined,
      parentOf: (pid) => {
        asked.push(pid);
        return parents.get(pid);
      },
    });
    // The holder's child (codex's app-server) is a grandparent of the command: inside.
    expect(insideSession({ pid: 400, sessions: [{ child: { pid: 200 } }], view: view() })).toBe(
      "inside",
    );
    expect(insideSession({ pid: 400, sessions: [{ holder: { pid: 100 } }], view: view() })).toBe(
      "inside",
    );
    // Nobody among the parents: not known (a holder of another state base is not found this way), never refused.
    const asked: number[] = [];
    expect(
      insideSession({ pid: 400, sessions: [{ holder: { pid: 999 } }], view: view(asked) }),
    ).toBe("unknown");
    expect(asked).toEqual([400, 300, 200, 100]);
    // Without a way to ask a parent: unknown, as before.
    expect(
      insideSession({
        pid: 400,
        sessions: [{ child: { pid: 200 } }],
        view: { rows: () => undefined, identity: () => undefined },
      }),
    ).toBe("unknown");
    // The real way to ask: this process's parent.
    expect(parentByLsof(process.pid)).toBe(process.ppid);
  });

  test("fhxb_engine_stop_reaches_the_groups_its_descendants_made", async () => {
    // pid ppid pgid: 10 leads its group; 11 is in it; 12 and its child 13 made a group of their own; 20 is a stranger.
    const table = ["10 1 10", "11 10 10", "12 11 12", "13 12 12", "14 10 14", "20 1 20"].join("\n");
    expect(descendantGroupsIn(table, 10).sort()).toEqual([12, 14]);
    expect(descendantGroupsIn(table, 20)).toEqual([]);
    if (!psWorks) {
      console.log("the live part skipped: ps cannot be run here");
      return;
    }
    // The real table: an engine whose child made a group of its own.
    const engine = spawn(
      process.execPath,
      [
        "-e",
        "const c=require('node:child_process').spawn('sleep',['600'],{detached:true,stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)",
      ],
      { detached: true, stdio: ["ignore", "pipe", "ignore"] },
    );
    children.push(engine);
    const grandchild = await new Promise<number>((resolve) => {
      engine.stdout?.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim())));
    });
    groups.push(grandchild, engine.pid as number);
    const found = descendantGroupsOf(engine.pid as number);
    expect(found).toContain(grandchild);
    // Killing the engine's group alone leaves it running; its own group is listed, and signalled.
    process.kill(-(engine.pid as number), "SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(grandchild, 0)).not.toThrow();
    for (const group of found) process.kill(-group, "SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });
});
