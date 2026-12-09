// TASK-WS: the ports of a workspace forwarded to a browser: the node's records, the one-time links, and the rule of who
// may listen on a forwarded port.
import { describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeForward,
  cookieAllowed,
  forwardTarget,
  listForwards,
  makeLoginToken,
  openForward,
  type ProcessProbe,
  readForward,
  systemProbe,
  useLoginToken,
} from "../src/forwards";
import { sessionPlace } from "../src/session-paths";
import { createWorkspaceRecord } from "../src/workspace-records";

function world() {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-fwd-")));
  const state = join(top, "state");
  mkdirSync(state, { recursive: true });
  const project = join(top, "shop");
  const path = join(top, "kodel-workspaces", "shop", "w1");
  mkdirSync(path, { recursive: true });
  const record = createWorkspaceRecord(state, {
    project,
    path,
    owner: { kind: "run", runId: "r_0000000fw_0001" },
    isolation: "worktree",
    status: "ready",
    repos: [],
  });
  return { top, state, project, path, id: record.id };
}

/** holder 100 → engine 101 → shell 102 → server 103; 900 is outside. */
const probe = (listeners: number[], holders = [100]): ProcessProbe => ({
  listeners: () => listeners,
  parents: () =>
    new Map([
      [101, 100],
      [102, 101],
      [103, 102],
      [100, 50],
      [900, 50],
    ]),
  holders: () => holders,
});

const open = (w: ReturnType<typeof world>, port: number, p: ProcessProbe = probe([103])) =>
  openForward({
    stateBase: w.state,
    workspace: w.id,
    port,
    visibility: "owner",
    createdVia: "agent",
    check: async () => forwardTarget(w.state, w.id, port, p),
  });

describe("TASK-WS forwards of the ports of a workspace", () => {
  test("tws_only_a_program_a_session_started_listens_on_a_forwarded_port", () => {
    const w = world();
    expect(forwardTarget(w.state, w.id, 3000, probe([103]))).toEqual({ ok: true, pid: 103 });
    expect(forwardTarget(w.state, w.id, 3000, probe([102]))).toEqual({ ok: true, pid: 102 });
    // The holder (its MCP bridge), the engine itself, and anything outside the session's tree are refused.
    for (const pid of [100, 101, 900]) {
      expect(forwardTarget(w.state, w.id, 3000, probe([pid])).ok, String(pid)).toBe(false);
    }
    // kodel's own process, a port with nothing on it, a workspace with no live session.
    expect(forwardTarget(w.state, w.id, 3000, probe([process.pid])).ok).toBe(false);
    expect(forwardTarget(w.state, w.id, 3000, probe([]))).toMatchObject({ ok: false });
    expect(forwardTarget(w.state, w.id, 3000, probe([103], []))).toMatchObject({ ok: false });
    // One listener of the port outside the tree is enough to refuse it.
    expect(forwardTarget(w.state, w.id, 3000, probe([103, 900])).ok).toBe(false);
  });

  test("tws_a_forward_is_opened_once_per_port_and_closed", async () => {
    const w = world();
    const first = await open(w, 3000);
    expect(first).toMatchObject({ port: 3000, status: "open", visibility: "owner" });
    expect((await open(w, 3000)).id).toBe(first.id);
    await expect(open(w, 3001, probe([900]))).rejects.toThrow("not listened on");
    expect(listForwards(w.state, w.id).map((f) => f.port)).toEqual([3000]);
    const closed = await closeForward(w.state, first.id);
    expect(closed?.status).toBe("closed");
    expect((await open(w, 3000)).id).not.toBe(first.id);
  });

  test("tws_a_login_link_is_taken_once_and_only_in_its_minute", async () => {
    const w = world();
    const f = await open(w, 3000);
    const token = (await makeLoginToken(w.state, f.id)) as string;
    const secret = (await useLoginToken(w.state, f.id, token)) as string;
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(cookieAllowed(readForward(w.state, f.id) as never, secret)).toBe(true);
    // Used once; a late one; one of another forward.
    expect(await useLoginToken(w.state, f.id, token)).toBeUndefined();
    const late = (await makeLoginToken(w.state, f.id, Date.now() - 61_000)) as string;
    expect(await useLoginToken(w.state, f.id, late)).toBeUndefined();
    const other = await open(w, 3002, probe([103]));
    const theirs = (await makeLoginToken(w.state, other.id)) as string;
    expect(await useLoginToken(w.state, f.id, theirs)).toBeUndefined();
    // The records keep hashes only.
    const text = readFileSync(join(w.state, "forwards", `${f.id}.json`), "utf8");
    expect(text).not.toContain(token);
    expect(text).not.toContain(secret);
    // A closed forward takes no link and its cookies go.
    await closeForward(w.state, f.id);
    expect(cookieAllowed(readForward(w.state, f.id) as never, secret)).toBe(false);
    expect(await makeLoginToken(w.state, f.id)).toBeUndefined();
  });

  test("tws_the_system_probe_finds_the_listener_in_a_real_session_tree", async () => {
    const w = world();
    const portFile = join(w.top, "port");
    const script = join(w.top, "server.js");
    writeFileSync(
      script,
      `const s=require("node:http").createServer((q,r)=>r.end("ok"));s.listen(0,"127.0.0.1",()=>require("node:fs").writeFileSync(${JSON.stringify(portFile)},String(s.address().port)));`,
    );
    // holder → shell → shell → server: the server is below the holder's own child.
    const holder: ChildProcess = spawn(
      "/bin/sh",
      ["-c", `/bin/sh -c '"${process.execPath}" "${script}" & wait' & wait`],
      { stdio: "ignore" },
    );
    const outside: ChildProcess = spawn(process.execPath, [
      "-e",
      `const s=require("node:http").createServer();s.listen(0,"127.0.0.1",()=>require("node:fs").writeFileSync(${JSON.stringify(`${portFile}2`)},String(s.address().port)));`,
    ]);
    try {
      for (let i = 0; i < 100 && !(existsSync(portFile) && existsSync(`${portFile}2`)); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const port = Number(readFileSync(portFile, "utf8"));
      const port2 = Number(readFileSync(`${portFile}2`, "utf8"));
      const { dir } = sessionPlace({ base: w.state, root: w.project });
      const session = join(dir, "a_000000000_0001");
      mkdirSync(session, { recursive: true });
      writeFileSync(join(session, "session.json"), JSON.stringify({ spec: { cwd: w.path } }));
      writeFileSync(
        join(session, "status.json"),
        JSON.stringify({ state: "running", holder: { pid: holder.pid } }),
      );
      expect(forwardTarget(w.state, w.id, port, systemProbe(w.state))).toMatchObject({ ok: true });
      // Positive control of the refusal: a server the session did not start.
      expect(forwardTarget(w.state, w.id, port2, systemProbe(w.state)).ok).toBe(false);
      // A session that works in another folder does not count.
      writeFileSync(join(session, "session.json"), JSON.stringify({ spec: { cwd: w.top } }));
      expect(forwardTarget(w.state, w.id, port, systemProbe(w.state)).ok).toBe(false);
    } finally {
      holder.kill("SIGKILL");
      outside.kill("SIGKILL");
      spawn("pkill", ["-f", script]);
    }
  });
});
