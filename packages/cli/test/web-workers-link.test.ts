import { describe, expect, test } from "bun:test";
import type { SessionEvent, SessionWorker } from "@kodel-ai/pipeline-core";
import { workerSessions } from "../src/web/workers";
import { bodyOf, fake, node, sessionId } from "./web-workers-support";

// TASK-FGVA: a session started by hand without a task is tied to one afterwards.

const WID = "w00000001";
const NAME = `kx-${WID}`;

const said = (seq: number, text: string): SessionEvent =>
  ({
    v: 2,
    id: "00000000-0000-7000-8000-000000000000",
    seq,
    ts: 1_795_000_000_000 + seq,
    type: "message.person",
    turn: 1,
    text,
  }) as SessionEvent;

function linkable(
  worker: SessionWorker = { title: "Fix the login", branch: `kodel/${WID}`, shared: false },
) {
  const linked: [string, string, string][] = [];
  const notes: [string, string][] = [];
  const f = fake();
  const row = f.add({ id: sessionId(1), name: NAME, worker });
  f.deps.adapter.linkTask = async (id, task, by) => {
    linked.push([id, task, by]);
    if (row.worker === undefined) throw new Error("no worker");
    row.worker = { ...row.worker, task, linked: { by, at: 1 } };
    return row.worker;
  };
  f.deps.tasks = {
    resolve: async (typed) => {
      const key = typed.toUpperCase();
      if (key !== "T-1") throw new Error(`there is no task "${typed}"`);
      return key;
    },
    note: async (key, text) => {
      notes.push([key, text]);
      return undefined;
    },
  };
  f.feed = [said(1, "fix the login, it times out"), said(2, "and add a test")];
  return { f, linked, notes, sessions: workerSessions(f.deps) };
}

describe("TASK-FGVA: a session linked to a task afterwards", () => {
  test("task_fgva_a_session_is_linked_by_the_key_as_the_tracker_resolves_it", async () => {
    const { linked, notes, sessions } = linkable();
    expect(await sessions.linkTask(WID, "t-1")).toEqual({ ok: true, key: "T-1", already: false });
    expect(linked).toEqual([[sessionId(1), "T-1", "person"]]);
    expect(notes[0]?.[0]).toBe("T-1");
    expect(notes[0]?.[1]).toContain(NAME);
    expect((await sessions.get(WID))?.task).toBe("T-1");
    // The same key again changes nothing.
    expect(await sessions.linkTask(WID, "T-1")).toEqual({ ok: true, key: "T-1", already: true });
    expect(linked).toHaveLength(1);
  });

  test("task_fgva_a_session_tied_to_a_task_or_an_unknown_key_is_refused", async () => {
    const tied = linkable({ task: "T-2", title: "x", branch: "b", shared: false });
    expect(await tied.sessions.linkTask(WID, "T-1")).toMatchObject({
      ok: false,
      code: "already_linked",
    });
    const fresh = linkable();
    expect(await fresh.sessions.linkTask(WID, "T-9")).toMatchObject({
      ok: false,
      code: "task_not_found",
    });
    expect(fresh.linked).toEqual([]);
    expect(await fresh.sessions.linkTask("w99999999", "T-1")).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

  test("task_fgva_the_draft_of_a_session_holds_what_the_person_asked", async () => {
    const { sessions } = linkable();
    const draft = await sessions.taskDraft(WID);
    expect(draft?.title).toBe("Fix the login");
    expect(draft?.body).toContain("fix the login, it times out");
    expect(draft?.body).toContain("- and add a test");
    expect(draft?.body).toContain(`kodel/${WID}`);
    expect(await sessions.taskDraft("w99999999")).toBeUndefined();
  });

  test("task_fgva_the_page_links_a_session_to_a_task_it_makes_from_the_draft", async () => {
    const { f, linked } = linkable();
    const n = await node(f);
    const call = n.call;
    const draft = await call("GET", `/workers/${WID}/task/draft`);
    expect(draft.status).toBe(200);
    expect((bodyOf(draft).draft as { title: string }).title).toBe("Fix the login");
    const byKey = await call("POST", `/workers/${WID}/task`, { key: "T-1" });
    expect(byKey.status).toBe(200);
    expect(bodyOf(byKey).result).toEqual({ status: "linked", key: "T-1" });
    expect(linked).toHaveLength(1);
    const bad = await call("POST", `/workers/${WID}/task`, { key: "" });
    expect(bad.status).toBe(400);
    expect(n.audit.some((line) => line.includes(`linked the session ${WID} to task T-1`))).toBe(
      true,
    );
    await n.cleanup();
  });
});
