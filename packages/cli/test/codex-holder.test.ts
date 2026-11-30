/**
 * A codex sdk session through the real local adapter and a real holder process with the real engine adapters of the
 * CLI (`sdk-holder-entry.ts`), driving the fake `codex app-server` (TASK-FHXB): the thread's id is written once by the
 * holder, a message sent during a turn enters it, and a stop leaves no process of the engine behind.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PipesSessionAdapter, sessionDirOf } from "@kodel-ai/local";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { shortDir, socketSkipReason } from "../../local/test/helpers/socket-env";
import { writeFakeCodexServer } from "../../testkit/src/fake-codex-server";
import { agentProfile } from "../src/agent-profiles";

const entry = join(import.meta.dir, "sdk-holder-entry.ts");
const socketTest = test.skipIf(socketSkipReason !== undefined);
const THREAD = "019a0000-0000-7000-8000-0000000000aa";

const made: string[] = [];
const adapters: PipesSessionAdapter[] = [];
afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.childAlive) {
        await adapter.stop(row.id).catch(() => {});
      }
    }
  }
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const eventually = async <T>(check: () => T | undefined | Promise<T | undefined>, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((r) => setTimeout(r, 25));
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function world() {
  const base = shortDir("kd-cxb-");
  const root = shortDir("kd-cxr-");
  made.push(base, root);
  const fake = writeFakeCodexServer({
    dir: join(base, "bin"),
    threadId: THREAD,
    turns: [{ steps: [{ say: "ready" }] }, { steps: [{ say: "working" }, { steerable: 8_000 }] }],
    rest: { steps: [{ say: "more" }] },
  });
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 20,
  });
  adapters.push(adapter);
  const profile = agentProfile("codex");
  if (profile === undefined) throw new Error("no codex profile");
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: profile.mcpConfig({ exec: "node", args: ["kodel.js"], root }),
    allowed: [],
    denied: [],
  });
  argv[0] = fake.program;
  return { base, root, fake, adapter, argv };
}

describe("fhxb a codex sdk session in a real holder", () => {
  socketTest(
    "fhxb_observed_conversation_id_is_written_once_by_the_holder: codex's thread",
    async () => {
      const w = world();
      const started = await w.adapter.start({
        argv: w.argv,
        cwd: w.root,
        mode: "sdk",
        timeoutMs: 120_000,
        env: { PATH: process.env.PATH ?? "", HOME: w.base },
        // The starter knows no id: codex names its thread.
        agent: { engine: "codex" },
        sdk: { engine: "codex", permissions: "dontAsk", prompt: "say ready" },
      });
      const dir = sessionDirOf(w.adapter.place, started.id);
      const read = () =>
        JSON.parse(readFileSync(join(dir, "agent.json"), "utf8")) as Record<string, unknown>;
      await eventually(() => (read().session !== undefined ? true : undefined));
      expect(read()).toEqual({ v: 1, engine: "codex", session: THREAD, source: "observed" });
      const golden = JSON.parse(
        readFileSync(
          join(import.meta.dir, "../../../fixtures/session-formats/v1/agent-observed.json"),
          "utf8",
        ),
      ) as Record<string, unknown>;
      expect({ ...read(), session: "MASKED" }).toEqual({ ...golden, session: "MASKED" });
      const replaced = statSync(join(dir, "agent.json")).ino;

      // The feed: the session began with codex's thread and what codex declares.
      const feed = await eventually(async () => {
        const events = await w.adapter.feed(started.id);
        return events.some((e) => e.type === "turn.completed") ? events : undefined;
      });
      const begun = feed.find((e) => e.type === "session.started") as
        | Extract<SessionEvent, { type: "session.started" }>
        | undefined;
      expect(begun).toMatchObject({
        engine: "codex",
        nativeId: THREAD,
        permissions: "dontAsk",
        engineVersion: "0.165.0",
        capabilities: {
          interrupt: true,
          steer: true,
          usageLimits: true,
          nativeAttach: "sequential",
        },
      });

      // A message sent during a turn enters it (steer): no second turn is begun for it.
      await w.adapter.send(started.id, "start the second turn");
      await eventually(() =>
        w.fake.events().some((e) => e.event === "turn" && e.text === "start the second turn")
          ? true
          : undefined,
      );
      await w.adapter.send(started.id, "and say STEERED");
      const steered = await eventually(async () => {
        const events = await w.adapter.feed(started.id);
        return events.filter((e) => e.type === "turn.completed").length >= 2 ? events : undefined;
      });
      expect(
        steered
          .filter((e) => e.type === "turn.started")
          .map((e) => e.type === "turn.started" && e.origin),
      ).toEqual(["start", "person"]);
      expect(
        steered.some(
          (e) => e.type === "message.completed" && e.text === "steered: and say STEERED",
        ),
      ).toBe(true);
      expect(
        w.fake
          .events()
          .filter((e) => e.event === "steer")
          .map((e) => e.text),
      ).toEqual(["and say STEERED"]);
      // Once: the record that names the thread is never replaced again.
      expect(statSync(join(dir, "agent.json")).ino).toBe(replaced);

      // A stop ends the app-server: nothing of codex runs on.
      const pid = Number(w.fake.starts()[0]?.pid);
      expect(alive(pid)).toBe(true);
      await w.adapter.stop(started.id);
      await eventually(() => (alive(pid) ? undefined : true));
    },
    60_000,
  );
});
