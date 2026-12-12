import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  decodeRecord,
  encodeRecord,
  SESSION_FORMAT_VERSION,
  SESSION_RECORD_CAPABILITIES,
  type SessionSpec,
  validateSpec,
} from "../src";

const golden = JSON.parse(
  readFileSync(join(import.meta.dir, "../../../fixtures/session-formats/v2/worker.json"), "utf8"),
) as Record<string, unknown>;

describe("worker.json, the record of a session started by hand (no run)", () => {
  test("wrk_worker_record_roundtrip", () => {
    const decoded = decodeRecord("worker", golden);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(JSON.parse(encodeRecord("worker", decoded.record))).toEqual(golden);
    expect(SESSION_RECORD_CAPABILITIES[2].worker).toBe(true);
    expect(SESSION_RECORD_CAPABILITIES[2].kinds).toContain("worker");
    // a session with no task is as valid as one with
    const { task: _task, ...bare } = golden;
    expect(decodeRecord("worker", bare).ok).toBe(true);
  });

  test("wrk_worker_record_unknown_optional_field_ignored", () => {
    const decoded = decodeRecord("worker", { ...golden, later: { nested: 1 } });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    // what this build does not know is not written back
    expect(JSON.parse(encodeRecord("worker", decoded.record))).toEqual(golden);
    // `encode` is an allow-list: it refuses a field of the model it does not hold
    expect(() => encodeRecord("worker", { ...decoded.record, prompt: "do it" } as never)).toThrow();
  });

  test("wrk_worker_record_newer_v_is_refused", () => {
    const newer = decodeRecord("worker", { ...golden, v: SESSION_FORMAT_VERSION + 1 });
    expect(newer).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
  });

  test("wrk_worker_record_bad_shape_is_cannot_read", () => {
    for (const bad of [
      { ...golden, shared: "yes" },
      { ...golden, branch: "" },
      { ...golden, title: 5 },
      { v: 1, title: "x", branch: "b" },
      "text",
      null,
    ]) {
      expect(decodeRecord("worker", bad), JSON.stringify(bad)).toMatchObject({
        ok: false,
        code: "CANNOT_READ",
      });
    }
    expect(() => encodeRecord("worker", { v: 1 } as never)).toThrow();
  });

  test("wrk_golden_without_worker_json_reads_same", () => {
    // the other records of the format are as they were: a session without `worker.json` decodes as it did
    const dir = join(import.meta.dir, "../../../fixtures/session-formats/v2");
    for (const [kind, file] of [
      ["session", "session.json"],
      ["status", "status-running.json"],
      ["agent", "agent-chosen.json"],
    ] as const) {
      const raw = JSON.parse(readFileSync(join(dir, file), "utf8"));
      expect(decodeRecord(kind, raw).ok, file).toBe(true);
    }
  });

  test("wrk_spec_takes_worker_and_person_first_only_in_their_shape", () => {
    const spec = (extra: Partial<SessionSpec>): SessionSpec => ({
      argv: ["x"],
      cwd: "/work",
      ...extra,
    });
    const worker = { title: "t", branch: "kodel/w1", shared: false };
    expect(validateSpec(spec({ worker }))).toBeUndefined();
    expect(validateSpec(spec({ worker: { ...worker, shared: "no" } as never }))).toBe(
      "worker.shared is not a boolean",
    );
    expect(validateSpec(spec({ worker: { ...worker, extra: 1 } as never }))).toBe(
      "worker.extra is not known",
    );
    const sdk = (person_first: unknown) =>
      spec({
        mode: "sdk",
        sdk: { engine: "claude", permissions: "dontAsk", prompt: "hi", person_first } as never,
      });
    expect(validateSpec(sdk(true))).toBeUndefined();
    expect(validateSpec(sdk("yes"))).toBe("sdk.person_first is not a boolean");
  });
});
