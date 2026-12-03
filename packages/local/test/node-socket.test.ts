/**
 * The bind of the node's unix socket (`<state base>/run/node.sock`): the modes of the folder and the file, what is
 * never changed (a folder that is not ours or is open to others, a file that is no socket, a socket that answers),
 * and that no reason of the machine is thrown at the caller. What needs a unix socket is skipped, with its reason
 * printed, where none can be bound (`KODEL_REQUIRE_SOCKET=1` makes the skip a failure).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  bindNodeSocket,
  hostSessionOfGroup,
  NODE_SOCKET_NAME,
  nodeSocketPlace,
  probeSocket,
  runningSessions,
  sessionPlace,
  socketPathLimit,
  sweepSessionSockets,
} from "../src";

/** A short folder that can be written: the path of a unix socket is limited to about a hundred bytes. */
function shortDir(): string {
  for (const root of ["/tmp", process.env.TMPDIR ?? ""].filter((r) => r !== "")) {
    try {
      const made = mkdtempSync(join(root, "kns-"));
      if (Buffer.byteLength(join(made, "run", NODE_SOCKET_NAME)) <= 100) return made;
      rmSync(made, { recursive: true, force: true });
    } catch {
      // the next root
    }
  }
  throw new Error("no short folder that can be written");
}

const unixProbe = await new Promise<string | undefined>((resolve) => {
  let base: string;
  try {
    base = shortDir();
  } catch (error) {
    resolve(`a unix socket cannot be bound here (${(error as Error).message})`);
    return;
  }
  const probe = createServer();
  probe.once("error", (error) => {
    rmSync(base, { recursive: true, force: true });
    resolve(`a unix socket cannot be bound here (${error.message})`);
  });
  probe.listen(join(base, "p.sock"), () =>
    probe.close(() => {
      rmSync(base, { recursive: true, force: true });
      resolve(undefined);
    }),
  );
});
if (unixProbe !== undefined) {
  if (process.env.KODEL_REQUIRE_SOCKET === "1") throw new Error(unixProbe);
  console.log(`skipped: the node socket tests: ${unixProbe}`);
}
const socketTest = test.skipIf(unixProbe !== undefined);

let base: string;
beforeEach(() => {
  base = shortDir();
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const modeOf = (path: string) => statSync(path).mode & 0o777;

/** A server whose `listen` fails as a machine's would. */
const failing = (code: string): Server => {
  const server = createServer();
  server.listen = (() => {
    queueMicrotask(() =>
      server.emit("error", Object.assign(new Error(`listen ${code}`), { code })),
    );
    return server;
  }) as Server["listen"];
  return server;
};

/** A socket file nobody listens on: made by a process that ended without cleaning up. */
const abandoned = (path: string) =>
  execFileSync(process.execPath, [
    "-e",
    `const s=require("node:net").createServer();s.listen(${JSON.stringify(path)},()=>process.exit(0));`,
  ]);

describe("lsok the bind of the node's socket", () => {
  test("lsok_the_place_is_run_node_sock_under_the_state_base", () => {
    expect(nodeSocketPlace("/x/y")).toEqual({ dir: "/x/y/run", path: "/x/y/run/node.sock" });
  });

  test("lsok_not_on_windows", async () => {
    const answer = await bindNodeSocket(createServer(), { base, platform: "win32" });
    expect(answer.ok).toBe(false);
    expect(existsSync(join(base, "run"))).toBe(false);
  });

  test("lsok_failures_are_not_fatal", async () => {
    // A path too long is named with its size, at the edge of each platform's limit.
    expect(socketPathLimit("darwin")).toBe(103);
    expect(socketPathLimit("linux")).toBe(107);
    for (const [platform, limit] of [
      ["darwin", 103],
      ["linux", 107],
    ] as const) {
      const room = limit - Buffer.byteLength(join("", "run", NODE_SOCKET_NAME)) - 1;
      const tooLong = join(base, "x".repeat(Math.max(1, room + 1 - Buffer.byteLength(base))));
      const answer = await bindNodeSocket(createServer(), { base: tooLong, platform });
      expect(answer.ok).toBe(false);
      if (!answer.ok) expect(answer.reason).toContain("too long for a unix socket");
      expect(existsSync(tooLong)).toBe(false);
    }
    // What `listen` says is the reason, with its code; nothing is thrown.
    for (const code of ["EPERM", "EACCES", "EROFS", "ENOSPC"]) {
      const answer = await bindNodeSocket(failing(code), { base });
      expect([code, answer.ok]).toEqual([code, false]);
      if (!answer.ok) expect(answer.reason).toContain(code);
    }
    expect(existsSync(join(base, "run", NODE_SOCKET_NAME))).toBe(false);
  });

  test("lsok_a_folder_that_is_not_ours_or_is_open_is_left_as_it_is", async () => {
    const run = join(base, "run");
    mkdirSync(run, { mode: 0o755 });
    chmodSync(run, 0o755);
    const open = await bindNodeSocket(createServer(), { base });
    expect(open.ok).toBe(false);
    if (!open.ok) expect(open.reason).toContain("not private");
    expect(modeOf(run)).toBe(0o755);
    chmodSync(run, 0o700);
    // Another user's folder (a uid that is not this process's).
    const foreign = await bindNodeSocket(createServer(), {
      base,
      uid: (process.getuid?.() ?? 0) + 1,
    });
    expect(foreign.ok).toBe(false);
    if (!foreign.ok) expect(foreign.reason).toContain("not owned by this user");
    expect(modeOf(run)).toBe(0o700);
  });

  test("lsok_a_file_that_is_no_socket_is_kept", async () => {
    mkdirSync(join(base, "run"), { mode: 0o700 });
    const path = join(base, "run", NODE_SOCKET_NAME);
    writeFileSync(path, "mine");
    const answer = await bindNodeSocket(createServer(), { base });
    expect(answer.ok).toBe(false);
    if (!answer.ok) expect(answer.reason).toContain("is in the way");
    expect(lstatSync(path).isFile()).toBe(true);
    // A directory there is kept too.
    rmSync(path);
    mkdirSync(path);
    const dir = await bindNodeSocket(createServer(), { base });
    expect(dir.ok).toBe(false);
    expect(lstatSync(path).isDirectory()).toBe(true);
  });

  socketTest("lsok_modes", async () => {
    const server = createServer();
    const answer = await bindNodeSocket(server, { base });
    if (!answer.ok) throw new Error(answer.reason);
    try {
      expect(answer.path).toBe(join(base, "run", NODE_SOCKET_NAME));
      expect(modeOf(join(base, "run"))).toBe(0o700);
      expect(lstatSync(answer.path).isSocket()).toBe(true);
      expect(modeOf(answer.path)).toBe(0o600);
    } finally {
      server.close();
      answer.close();
    }
    expect(existsSync(answer.path)).toBe(false);
  });

  socketTest("lsok_a_run_folder_made_before_by_the_sessions_is_taken_as_it_is", async () => {
    mkdirSync(join(base, "run"), { mode: 0o700 });
    mkdirSync(join(base, "run", "501"), { mode: 0o700 });
    const server = createServer();
    const answer = await bindNodeSocket(server, { base });
    if (!answer.ok) throw new Error(answer.reason);
    server.close();
    answer.close();
    expect(existsSync(join(base, "run", "501"))).toBe(true);
  });

  socketTest("lsok_dead_replaced_nonsocket_kept", async () => {
    mkdirSync(join(base, "run"), { mode: 0o700 });
    const path = join(base, "run", NODE_SOCKET_NAME);
    abandoned(path);
    expect(lstatSync(path).isSocket()).toBe(true);
    const server = createServer();
    const answer = await bindNodeSocket(server, { base });
    if (!answer.ok) throw new Error(answer.reason);
    try {
      expect(await probeSocket(path)).toBe("live");
    } finally {
      server.close();
      answer.close();
    }
  });

  socketTest("lsok_live_listener_kept_and_off", async () => {
    mkdirSync(join(base, "run"), { mode: 0o700 });
    const first = createServer();
    const one = await bindNodeSocket(first, { base });
    if (!one.ok) throw new Error(one.reason);
    try {
      const second = createServer();
      const two = await bindNodeSocket(second, { base });
      expect(two.ok).toBe(false);
      if (!two.ok) expect(two.reason).toContain("another process listens on");
      // The first node's socket is where it was and still answers.
      expect(await probeSocket(one.path)).toBe("live");
    } finally {
      first.close();
      one.close();
    }
  });

  socketTest("lsok_close_removes_only_its_own_file", async () => {
    const first = createServer();
    const one = await bindNodeSocket(first, { base });
    if (!one.ok) throw new Error(one.reason);
    first.close();
    // Closing the server may already have removed the file (Linux does it at once).
    rmSync(one.path, { force: true });
    const second = createServer();
    const two = await bindNodeSocket(second, { base });
    if (!two.ok) throw new Error(two.reason);
    one.close();
    expect(lstatSync(two.path).isSocket()).toBe(true);
    second.close();
    two.close();
    expect(existsSync(two.path)).toBe(false);
  });

  test("lsok_session_sweeps_leave_the_node_socket", async () => {
    // The records of the sessions are under `run/<uid>/`; the node's socket is a sibling of that folder, and
    // nothing that lists, sweeps or guards sessions walks `run/` itself.
    const run = join(base, "run");
    mkdirSync(join(run, String(process.getuid?.() ?? 0)), { recursive: true, mode: 0o700 });
    const path = join(run, NODE_SOCKET_NAME);
    writeFileSync(path, "held");
    const place = sessionPlace({ base, root: base });
    expect(await sweepSessionSockets(place, "a_000000000_aaaa")).toEqual([]);
    expect(runningSessions(base)).toEqual([]);
    expect(hostSessionOfGroup(base, 1)).toBeUndefined();
    expect(lstatSync(path).isFile()).toBe(true);
    expect(statSync(path).size).toBe(4);
  });
});
