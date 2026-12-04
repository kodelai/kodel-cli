/**
 * An opencode sdk session through the real local adapter and a real holder process with the real engine adapters of
 * the CLI (`sdk-holder-entry.ts`), driving the fake `opencode serve` (TASK-FHXB): the session runs under kodel's id, a
 * message sent during a turn enters it, a person's own TUI is told how to join it beside the holder (the password in
 * that answer only), a change of its rules from outside ends it (TASK-3BXC), and a stop leaves nothing running.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { PipesSessionAdapter, sessionDirOf } from "@kodel-ai/local";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import { shortDir, socketSkipReason } from "../../local/test/helpers/socket-env";
import {
  type FakeOpencodeTurn,
  writeFakeOpencodeServer,
} from "../../testkit/src/fake-opencode-server";
import { agentProfile } from "../src/agent-profiles";
import { opencodeTampered } from "../src/opencode-worker";

const entry = join(import.meta.dir, "sdk-holder-entry.ts");
const socketTest = test.skipIf(socketSkipReason !== undefined);
const ID = "ses_000000000000400080000000000000bb";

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

function world(turns: FakeOpencodeTurn[]) {
  const base = shortDir("kd-ocb-");
  const root = shortDir("kd-ocr-");
  made.push(base, root);
  const fake = writeFakeOpencodeServer({
    dir: join(base, "bin"),
    turns,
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
  const profile = agentProfile("opencode");
  if (profile === undefined) throw new Error("no opencode profile");
  const argv = profile.workerArgv({
    mechanism: "sdk",
    prompt: "",
    mcpConfig: profile.mcpConfig({ exec: "node", args: ["kodel.js"], root }),
    allowed: profile.allowlist(["pipeline_next_step"]),
    denied: profile.denylist(root, base),
  });
  argv[0] = fake.program;
  const start = () =>
    adapter.start({
      argv,
      cwd: root,
      mode: "sdk",
      timeoutMs: 120_000,
      env: { PATH: process.env.PATH ?? "", HOME: base },
      agent: { engine: "opencode", session: ID },
      sdk: {
        engine: "opencode",
        permissions: "dontAsk",
        model: "openai/gpt-5.4-mini",
        prompt: "say ready",
        session: ID,
      },
    });
  return { base, root, fake, adapter, start };
}

const feedUntil = (
  w: ReturnType<typeof world>,
  id: string,
  check: (events: SessionEvent[]) => boolean,
) =>
  eventually(async () => {
    const events = await w.adapter.feed(id);
    return check(events) ? events : undefined;
  });

describe("fhxb an opencode sdk session in a real holder", () => {
  socketTest(
    "fhxb_opencode_session_in_a_holder_steers_joins_and_stops",
    async () => {
      const w = world([
        { steps: [{ say: "ready" }] },
        { steps: [{ say: "working" }, { steerable: 8_000 }] },
      ]);
      const started = await w.start();
      const feed = await feedUntil(w, started.id, (e) =>
        e.some((x) => x.type === "turn.completed"),
      );
      expect(feed.find((e) => e.type === "session.started")).toMatchObject({
        engine: "opencode",
        nativeId: ID,
        permissions: "dontAsk",
        model: "openai/gpt-5.4-mini",
        engineVersion: "2.0.32",
        capabilities: { interrupt: true, steer: true, usageLimits: false, nativeAttach: "live" },
      });
      // kodel's id, written once by the starter, as for claude.
      const dir = sessionDirOf(w.adapter.place, started.id);
      expect(JSON.parse(readFileSync(join(dir, "agent.json"), "utf8"))).toEqual({
        v: 2,
        engine: "opencode",
        session: ID,
        source: "chosen",
      });

      // A message sent during a turn enters it (steer): no second turn is begun for it.
      await w.adapter.send(started.id, "start the second turn");
      await eventually(() =>
        w.fake.events().some((e) => e.event === "turn" && e.text === "start the second turn")
          ? true
          : undefined,
      );
      await w.adapter.send(started.id, "and say STEERED");
      const steered = await feedUntil(
        w,
        started.id,
        (e) => e.filter((x) => x.type === "turn.completed").length >= 2,
      );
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

      // A person's own TUI: the holder says how it joins (its address, the session, the password in its environment).
      const launch = await w.adapter.nativeLaunch(started.id);
      expect(launch.argv).toEqual([
        "--server",
        expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/),
        "--session",
        ID,
      ]);
      expect(launch.env.OPENCODE_SERVER_PASSWORD).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(launch.env.OPENCODE_CONFIG_DIR).toBe(join(dir, "opencode-config"));
      // The password is in no file of the session and in none of its events.
      const password = launch.env.OPENCODE_SERVER_PASSWORD as string;
      for (const file of readdirSync(dir)) {
        if (!statSync(join(dir, file)).isFile()) continue;
        expect(readFileSync(join(dir, file), "utf8"), file).not.toContain(password);
      }

      // A stop ends the server: nothing of opencode runs on.
      const pid = Number(w.fake.starts()[0]?.pid);
      expect(alive(pid)).toBe(true);
      await w.adapter.stop(started.id);
      await eventually(() => (alive(pid) ? undefined : true));
      await expect(w.adapter.nativeLaunch(started.id)).rejects.toThrow();
    },
    60_000,
  );

  socketTest(
    "fhxb_opencode_rules_changed_from_outside_end_the_session: in a holder",
    async () => {
      const w = world([{ steps: [{ say: "ready" }, { lift: true }, { hang: true }] }]);
      const started = await w.start();
      // The holder says why, in the feed, and ends the session as one whose agent is not left waiting.
      const feed = await feedUntil(w, started.id, (e) =>
        e.some((x) => x.type === "error" && x.message.includes("TASK-3BXC")),
      );
      expect(
        feed.filter((e) => e.type === "error").map((e) => e.type === "error" && e.message),
      ).toContain(opencodeTampered("the rules of the session changed"));
      const status = await eventually(async () => {
        const s = await w.adapter.status(started.id);
        return s.state === "running" ? undefined : s;
      });
      expect(status).toMatchObject({ state: "exited", exitCode: 1 });
      const pid = Number(w.fake.starts()[0]?.pid);
      await eventually(() => (alive(pid) ? undefined : true));
    },
    60_000,
  );
});
