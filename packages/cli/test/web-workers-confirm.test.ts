/**
 * The settings of an engine for a session started by hand (D-3): they come from the working copy, and the start waits
 * for the person's confirmation unless they are the committed ones. What is shown is what starts; a repeat of a request
 * is the same session; every other start of an agent still takes the block only as committed.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  ENGINES_ONLY_AS_COMMITTED,
  type EnginesAgainstHead,
  unattendedEngines,
} from "@kodel-ai/local";
import { bodyOf, type Fake, fake, node } from "./web-workers-support";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});
const open = async (f: Fake, opts: Parameters<typeof node>[1] = {}) => {
  const n = await node(f, opts);
  cleanups.push(n.cleanup);
  return n;
};

const BLOCK = { claude: { worker: "sdk" as const }, codex: { worker: "sdk" as const } };
const differs = (permissions: "auto" | "dontAsk" = "auto"): EnginesAgainstHead => ({
  state: "differs",
  engines: { ...BLOCK, claude: { worker: "sdk", permissions } },
  head: BLOCK,
});

describe("the settings of a session started by hand are confirmed unless committed", () => {
  test("wrk_confirmation_covers_all_non_committed_states", async () => {
    const f = fake();
    const { call } = await open(f);
    // committed: no step
    expect((await call("POST", "/workers", { text: "go" })).status).toBe(200);
    expect(f.started).toHaveLength(1);

    const states: [string, EnginesAgainstHead, string][] = [
      ["differs", differs(), "differs"],
      ["untracked", { state: "untracked", engines: BLOCK }, "untracked"],
      [
        "git failed",
        { state: "failed", reason: "git is gone sk-ant-api03-abcdefghijkl", engines: BLOCK },
        "unreadable",
      ],
      // the committed block cannot be read as one: nothing to compare with
      ["no committed block", { state: "differs", engines: BLOCK }, "unreadable"],
    ];
    for (const [label, found, state] of states) {
      f.engines.found = found;
      const before = f.started.length;
      const asked = await call("POST", "/workers", { text: "go" });
      const body = bodyOf(asked);
      expect(asked.status, label).toBe(200);
      expect(body.step, label).toBe("confirm");
      expect(f.started, label).toHaveLength(before);
      const diffs = body.diffs as { engine: string; state: string; reason?: string }[];
      expect(
        diffs.map((d) => [d.engine, d.state]),
        label,
      ).toEqual([["claude", state]]);
      // the words of git go through the redaction
      expect(JSON.stringify(diffs), label).not.toContain("sk-ant");
      // the second call starts, with the block as it was compared
      const done = await call("POST", "/workers", { text: "go", flow: body.flow });
      expect(done.status, label).toBe(200);
      expect(f.started, label).toHaveLength(before + 1);
      expect(f.started.at(-1)?.settings, label).toEqual(found.engines.claude);
    }

    // another engine's edit does not ask for this one
    f.engines.found = differs();
    const before = f.started.length;
    expect((await call("POST", "/workers", { text: "go", engine: "codex" })).status).toBe(200);
    expect(f.started).toHaveLength(before + 1);
    expect(f.started.at(-1)?.engine).toBe("codex");

    // a working copy that does not load is a refusal, never a step
    f.engines.found = new Error("config.yaml is not valid");
    const refused = await call("POST", "/workers", { text: "go" });
    expect([refused.status, bodyOf(refused).code]).toEqual([409, "refused"]);
  });

  test("wrk_confirmation_never_shows_env_values", async () => {
    const f = fake();
    f.engines.found = {
      state: "differs",
      engines: { claude: { worker: "sdk", env: { TOKEN: "a-secret-value-0123456789" } } as never },
      head: { claude: { worker: "sdk" } },
    };
    const { call } = await open(f);
    const asked = await call("POST", "/workers", { text: "go" });
    expect(String(asked.body)).not.toContain("a-secret-value");
    const diffs = bodyOf(asked).diffs as {
      keys: { key: string; committed?: string; working: string }[];
    }[];
    expect(diffs[0]?.keys).toEqual([{ key: "env", committed: "absent", working: "changed" }]);
  });

  test("wrk_launched_settings_are_the_compared_ones", async () => {
    // the file changes after the comparison: what starts is what was compared, or a new question is asked
    const f = fake();
    const first = differs("auto");
    const second = differs("dontAsk");
    let reads = 0;
    f.deps.engines = async () => (reads++ === 0 ? first : second);
    const { call } = await open(f);
    const asked = bodyOf(await call("POST", "/workers", { text: "go" }));
    expect(asked.step).toBe("confirm");
    // answered after the file changed: not started, and a new step with the block that is there now
    const again = bodyOf(await call("POST", "/workers", { text: "go", flow: asked.flow }));
    expect(again.step).toBe("confirm");
    expect(again.flow).not.toBe(asked.flow);
    expect(f.started).toHaveLength(0);
    expect(JSON.stringify(again.diffs)).toContain("dontAsk");
    // without a confirmation: one read, and that read is what starts, whatever the file says after
    const g = fake();
    let seen = 0;
    g.deps.engines = async () =>
      seen++ === 0 ? { state: "committed", engines: BLOCK } : differs();
    const { call: callG } = await open(g);
    expect((await callG("POST", "/workers", { text: "go" })).status).toBe(200);
    expect(seen).toBe(1);
    expect(g.started[0]?.settings).toEqual(BLOCK.claude);
  });

  test("wrk_other_starts_stay_committed_only", () => {
    // the daemon, the TUI and the web start of a task still take the block only as committed
    expect(unattendedEngines(differs())).toEqual({ ok: false, reason: ENGINES_ONLY_AS_COMMITTED });
    expect(unattendedEngines({ state: "failed", reason: "x", engines: BLOCK }).ok).toBe(false);
    expect(unattendedEngines({ state: "differs", engines: BLOCK }).ok).toBe(false);
    expect(unattendedEngines({ state: "committed", engines: BLOCK }).ok).toBe(true);
    // an untracked file stays as it was: never `permissions: auto` or a terminal command
    expect(
      unattendedEngines({
        state: "untracked",
        engines: { claude: { worker: "sdk", permissions: "auto" } },
      }).ok,
    ).toBe(false);
  });

  test("wrk_start_is_idempotent_by_request_id", async () => {
    const f = fake();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const real = f.deps.startSession;
    let hold = false;
    f.deps.startSession = async (input) => {
      if (hold) await gate;
      return real(input);
    };
    const { call } = await open(f);
    const body = { text: "go", request_id: "req-1" };
    // a repeat after the answer: the same session, one start
    const first = bodyOf(await call("POST", "/workers", body));
    const repeat = bodyOf(await call("POST", "/workers", body));
    expect((repeat.worker as { wid: string }).wid).toBe((first.worker as { wid: string }).wid);
    expect(f.started).toHaveLength(1);
    // the same id with another request is refused
    const other = await call("POST", "/workers", { text: "something else", request_id: "req-1" });
    expect([other.status, bodyOf(other).code]).toEqual([409, "request_id_reused"]);
    // a repeat while the start goes joins it
    hold = true;
    const a = call("POST", "/workers", { text: "slow", request_id: "req-2" });
    const b = call("POST", "/workers", { text: "slow", request_id: "req-2" });
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [one, two] = [bodyOf(await a), bodyOf(await b)];
    expect((one.worker as { wid: string }).wid).toBe((two.worker as { wid: string }).wid);
    expect(f.started).toHaveLength(2);
    hold = false;
    // a failed start does not take the id: the person asks again and it starts
    f.failStart = { error: new Error("engine said no") };
    const failed = await call("POST", "/workers", { text: "retry me", request_id: "req-3" });
    expect(failed.status).toBe(409);
    f.failStart = undefined;
    expect((await call("POST", "/workers", { text: "retry me", request_id: "req-3" })).status).toBe(
      200,
    );
    // a confirmation does not take it either: the answer to the step is the start
    f.engines.found = differs();
    const step = bodyOf(
      await call("POST", "/workers", { text: "confirm me", request_id: "req-4" }),
    );
    expect(step.step).toBe("confirm");
    const done = await call("POST", "/workers", {
      text: "confirm me",
      request_id: "req-4",
      flow: step.flow,
    });
    expect(done.status).toBe(200);
    // after a restart of the node nothing is remembered: a repeat starts another session (stated, accepted)
    const count = f.started.length;
    f.engines.found = { state: "committed", engines: BLOCK };
    const restarted = await open(f);
    expect((await restarted.call("POST", "/workers", body)).status).toBe(200);
    expect(f.started).toHaveLength(count + 1);
  });

  test("wrk_confirmation_flow_binding_and_expiry", async () => {
    let now = 1_000_000;
    const f = fake();
    f.engines.found = differs();
    const n = await open(f, { clock: () => now });
    const { call } = n;
    const ask = async (body: Record<string, unknown> = { text: "go" }) =>
      bodyOf(await call("POST", "/workers", body));
    const stale = async (body: Record<string, unknown>) => {
      const answer = await call("POST", "/workers", body);
      expect([answer.status, bodyOf(answer).code]).toEqual([409, "flow_stale"]);
    };
    // another device cannot use it
    const tablet = n.as(await n.pair("tablet"));
    let step = await ask();
    const stolen = await tablet("POST", "/workers", { text: "go", flow: step.flow });
    expect([stolen.status, bodyOf(stolen).code]).toEqual([409, "flow_stale"]);
    // another body cannot (the text, the task, the engine, the branch)
    step = await ask();
    await stale({ text: "go, but different", flow: step.flow });
    for (const other of [{ task: "T-1" }, { engine: "codex" }, { branch: "same" }]) {
      step = await ask();
      await stale({ text: "go", ...other, flow: step.flow });
    }
    // one use: the second finds nothing, and so does a start that failed under it
    step = await ask();
    expect((await call("POST", "/workers", { text: "go", flow: step.flow })).status).toBe(200);
    await stale({ text: "go", flow: step.flow });
    step = await ask();
    f.failStart = { error: new Error("refused by the engine") };
    expect((await call("POST", "/workers", { text: "go", flow: step.flow })).status).toBe(409);
    f.failStart = undefined;
    await stale({ text: "go", flow: step.flow });
    // thirty minutes, by the clock the node was given
    step = await ask();
    now += 30 * 60_000 + 1;
    await stale({ text: "go", flow: step.flow });
    // a flow that was never given
    await stale({ text: "go", flow: 9999 });
    // a restart of the node forgets it
    step = await ask();
    const restarted = await open(f, { clock: () => now });
    const gone = await restarted.call("POST", "/workers", { text: "go", flow: step.flow });
    expect([gone.status, bodyOf(gone).code]).toEqual([409, "flow_stale"]);
  });
});
