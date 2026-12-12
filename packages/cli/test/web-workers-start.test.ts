/**
 * What a start of a session by hand leaves behind when it fails, and what stopping one never touches (AC-14): a
 * worktree made for the session goes only while no record of it exists; the worktree of a run is never taken away; the
 * log, the failure and the stream are clean of the person's words and of secrets (AC-13).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { bodyOf, fake, node, session, started } from "./web-workers-support";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
const open = async (f = fake()) => {
  const n = await node(f);
  cleanups.push(n.cleanup);
  return n;
};

describe("a start that fails, and a stop", () => {
  test("wrk_failed_start_leaves_nothing", async () => {
    const f = fake();
    f.failStart = { error: new Error("claude is not signed in (claude auth status)") };
    const { call } = await open(f);
    const answer = await call("POST", "/workers", { text: "go" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "refused"]);
    expect(String(bodyOf(answer).message)).toContain("not signed in");
    // no record was made, so the worktree this start made is taken away
    expect(f.records).toHaveLength(0);
    expect(f.discarded).toHaveLength(1);
    expect(f.discarded[0]).toMatchObject({ created: true, shared: false });
    // and the list shows nothing
    expect(bodyOf(await call("GET", "/workers")).workers).toEqual([]);
  });

  test("wrk_failed_start_after_publish_keeps_worktree", async () => {
    // the record was published and the start failed after it: the record points at the folder, so it stays, and the
    // person is told where it is
    const f = fake();
    f.failStart = { error: new Error("the holder did not answer"), after: true };
    const { call } = await open(f);
    const answer = await call("POST", "/workers", { text: "go" });
    expect([answer.status, bodyOf(answer).code]).toEqual([409, "refused"]);
    expect(String(bodyOf(answer).message)).toContain("stays");
    expect(String(bodyOf(answer).message)).toContain("/proj/.kodel/worktrees/");
    expect(f.records).toHaveLength(1);
    expect(f.discarded).toEqual([]);
    // when the records cannot be looked at the folder stays as well: nothing is taken away on a guess
    const g = fake();
    g.failStart = { error: new Error("boom") };
    const real = g.deps.adapter.list;
    g.deps.adapter.list = async (filter) => {
      if (g.started.length > 0) throw new Error("the records cannot be read");
      return real(filter);
    };
    const unread = await (await open(g)).call("POST", "/workers", { text: "go" });
    expect(unread.status).toBe(409);
    expect(g.discarded).toEqual([]);
  });

  test("wrk_failed_shared_start_keeps_run_worktree", async () => {
    const f = fake();
    f.worktree.sharedPath = "/proj/.kodel/worktrees/r_one";
    f.runs["T-1"] = [{ runId: "r_one", workdir: "/proj/.kodel/worktrees/r_one" }];
    f.failStart = { error: new Error("the engine refused") };
    const { call } = await open(f);
    const answer = await call("POST", "/workers", { text: "go", task: "T-1", branch: "same" });
    expect(answer.status).toBe(409);
    // the run's own worktree is not ours to take away, whatever happened
    expect(f.prepared[0]?.sharedWith).toBe("/proj/.kodel/worktrees/r_one");
    expect(f.discarded).toEqual([]);
  });

  test("wrk_stop_of_shared_worker_keeps_run_worktree", async () => {
    const f = fake();
    f.records.push(
      session("wshared01", 5, {
        cwd: "/proj/.kodel/worktrees/r_one",
        worker: { shared: true, branch: "kodel/r_one" },
      }),
    );
    f.records.push(session("wown00001", 6));
    const { call } = await open(f);
    expect((await call("POST", "/workers/wshared01/stop", {})).status).toBe(200);
    expect((await call("POST", "/workers/wown00001/stop", {})).status).toBe(200);
    // stopping ends the session and nothing else: no worktree is removed, the own one included
    expect(f.discarded).toEqual([]);
    expect(f.stops).toHaveLength(2);
    const listed = (
      bodyOf(await call("GET", "/workers")).workers as { wid: string; state: string }[]
    ).map((w) => [w.wid, w.state]);
    expect(listed.sort()).toEqual([
      ["wown00001", "killed"],
      ["wshared01", "killed"],
    ]);
  });

  test("wrk_worker_audit_and_feed_are_clean", async () => {
    const f = fake();
    const secret = "sk-ant-api03-abcdefghijklmnop";
    f.feed = [
      started(1),
      {
        v: 2,
        id: "00000000-0000-7000-8000-000000000000",
        seq: 2,
        ts: 1_795_000_000_002,
        type: "message.person",
        turn: 1,
        text: `use ${secret}`,
      } as never,
    ];
    f.failStart = { error: new Error(`could not start with ${secret}`) };
    const { call, audit, api } = await open(f);
    // a failure's words are redacted, and the log holds no text
    const failed = await call("POST", "/workers", { text: `please use ${secret} now` });
    expect(String(failed.body)).not.toContain(secret);
    expect(String(failed.body)).toContain("REDACTED");
    f.failStart = undefined;
    const done = await call("POST", "/workers", { text: `please use ${secret} now` });
    const worker = bodyOf(done).worker as { wid: string; title: string };
    expect(worker.title).not.toContain(secret);
    expect(audit.join("\n")).not.toContain("please use");
    expect(audit.join("\n")).not.toContain(secret);
    expect(
      audit.some((l) => /started the session kx-w[0-9a-z]{8} \(\d+ characters\)/.test(l)),
    ).toBe(true);
    // the stream: the feed's words are redacted again on their way out
    const stream = await api.workers?.events(worker.wid, { native: false });
    expect(stream).toBeDefined();
    const seen: string[] = [];
    stream?.onEvent((e) => seen.push(JSON.stringify(e)));
    await new Promise((r) => setTimeout(r, 30));
    stream?.close();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.join("\n")).not.toContain(secret);
    // the cursor's first half is the record's id, not the name
    expect(stream?.agent.id).toBe(f.records[0]?.id as string);
    expect(stream?.agent.wid).toBe(worker.wid);
    // an unknown or foreign wid has no stream
    expect(await api.workers?.events("wnone0001", { native: false })).toBeUndefined();
  });
});
