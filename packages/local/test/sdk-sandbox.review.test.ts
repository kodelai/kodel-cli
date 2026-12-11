/**
 * review: the sandbox of an sdk session is set up by the holder before the engine starts (TASK-M4CA,
 * `session-sdk.ts`). A sandbox that cannot be made fails the start closed: no engine runs, no session stays.
 * Real holder processes (the testkit's entry with the scripted engine adapter), real sockets.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { SessionError, type SessionSandbox, type SessionSpec } from "@kodel-ai/pipeline-core";
import type { FakeEngineCall } from "../../testkit/src/fake-engine-adapter";
import { type PipesAdapterOptions, PipesSessionAdapter } from "../src/session-pipes";
import { shortDir, socketSkipReason } from "./helpers/socket-env";

const entry = join(import.meta.dir, "../../testkit/src/fake-engine-holder-entry.ts");
const socketTest = test.skipIf(socketSkipReason !== undefined);
const PROMPT = "PROMPT-TEXT-review-sandbox-1234";

let base: string;
let root: string;
let state: string;
let tmpA: string;
let tmpB: string;
let log: string;
const made: string[] = [];
const adapters: PipesSessionAdapter[] = [];

const make = (over: Partial<PipesAdapterOptions> = {}): PipesSessionAdapter => {
  const adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 20,
    socket: { roots: { tmpDir: tmpA, systemTmp: tmpB } },
    ...over,
  });
  adapters.push(adapter);
  return adapter;
};

beforeEach(() => {
  base = shortDir("kd-rb-");
  root = shortDir("kd-rr-");
  state = shortDir("kd-rs-");
  tmpA = shortDir("kd-ra-");
  tmpB = shortDir("kd-rc-");
  log = join(root, "engine.log");
  made.push(base, root, state, tmpA, tmpB);
});

afterEach(async () => {
  for (const adapter of adapters.splice(0)) {
    for (const row of await adapter.list().catch(() => [])) {
      if (row.status.state === "running" || row.status.childAlive) {
        await adapter.stop(row.id).catch(() => {});
      }
    }
  }
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const spec = (sandbox: SessionSandbox): SessionSpec => ({
  argv: ["sleep", "600"],
  cwd: root,
  mode: "sdk",
  timeoutMs: 120_000,
  env: { FAKE_ENGINE_SCRIPT: JSON.stringify({}), FAKE_ENGINE_LOG: log },
  agent: { engine: "fake", session: "conv-0001" },
  sdk: { engine: "fake", permissions: "dontAsk", prompt: PROMPT, session: "conv-0001" },
  sandbox,
});

const calls = (): FakeEngineCall[] => {
  try {
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as FakeEngineCall);
  } catch {
    return [];
  }
};

const eventually = async (check: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not reached");
};

describe("review sdk session sandbox", () => {
  socketTest(
    "review_sdk_sandbox_a_sandbox_that_cannot_be_made_starts_no_engine_and_keeps_no_session",
    async () => {
      const adapter = make();
      // docker chosen with no image named: the holder cannot make the sandbox.
      const error = await adapter
        .start(
          spec({
            settings: { mode: "docker", read_paths: [], write_paths: [] },
            stateBase: state,
            area: root,
          }),
        )
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error).toBeInstanceOf(SessionError);
      expect((error as SessionError).code).toBe("HOLDER_BOOT_FAILED");
      expect((error as SessionError).message).toContain("executor.sandbox.docker");
      // Nothing ran and nothing stays: no engine call, no session record.
      expect(calls()).toEqual([]);
      expect(await adapter.list()).toEqual([]);
      expect(existsSync(adapter.place.dir) ? readdirSync(adapter.place.dir) : []).toEqual([]);
    },
    30_000,
  );

  socketTest(
    "review_sdk_sandbox_mode_none_still_starts_the_engine_and_runs_its_turn",
    async () => {
      const adapter = make();
      const { id } = await adapter.start(
        spec({
          settings: { mode: "none", read_paths: [], write_paths: [] },
          stateBase: state,
          area: root,
        }),
      );
      await eventually(async () =>
        (await adapter.feed(id)).some((e) => e.type === "turn.completed"),
      );
      expect(calls().some((c) => c.kind === "send")).toBe(true);
      expect((await adapter.stop(id)).state).toBe("killed");
    },
    30_000,
  );
});
