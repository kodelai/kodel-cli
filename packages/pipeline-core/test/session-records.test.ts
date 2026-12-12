import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  agentRecordSchema,
  decodeRecord,
  deriveStatus,
  encodeRecord,
  nameMarkerSchema,
  type RecordKind,
  SESSION_FORMAT_VERSION,
  SESSION_RECORD_CAPABILITIES,
  STOP_BY,
  sessionRecordSchema,
  statusRecordSchema,
  stopAskerOf,
  stopRecordSchema,
  workerRecordSchema,
} from "../src";

const dir = join(import.meta.dir, "../../../fixtures/session-formats/v2");
const kindOf = (name: string): RecordKind => {
  // the goldens of a terminal session and of an sdk session are the same records, taken from their holders
  const file = name.replace("-pty.json", ".json").replace("-sdk.json", ".json");
  if (
    file === "session.json" ||
    file === "session-started.json" ||
    file === "session-with-parent.json"
  )
    return "session";
  if (file === "stop.json" || file === "stop-manager.json") return "stop";
  if (file === "name.json") return "name";
  if (file.startsWith("agent-")) return "agent";
  if (file === "worker.json") return "worker";
  if (file.startsWith("status-")) return "status";
  throw new Error(`fixture ${file} has no kind`);
};
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
const load = (file: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, file), "utf8"));

describe("session record codec (format v1)", () => {
  test("tA_session_fixture_directory_is_complete", () => {
    expect(files.sort()).toEqual([
      "agent-chosen.json",
      "agent-observed.json",
      "agent-resumed.json",
      "name.json",
      "session-pty.json",
      "session-sdk.json",
      "session-started.json",
      "session-with-parent-sdk.json",
      "session.json",
      "status-exited-pty.json",
      "status-exited-sdk.json",
      "status-exited.json",
      "status-killed-pty.json",
      "status-killed.json",
      "status-lost.json",
      "status-running-pty.json",
      "status-running-sdk.json",
      "status-running.json",
      "status-stopped-pty.json",
      "status-stopped-sdk.json",
      "stop-manager.json",
      "stop.json",
      "worker.json",
    ]);
    // the feed of an sdk session is the one file of another codec (`sessions/events.ts`)
    expect(readdirSync(dir).filter((f) => f.endsWith(".jsonl"))).toEqual(["events-sdk.jsonl"]);
  });

  test("tA_pipes_goldens_byte_identical: taking the goldens of a terminal session left the others as they were", () => {
    const pinned: Record<string, string> = {
      "agent-chosen.json": "e73b71aad284c9b0ce0442dc8e7a8b8c58597d33e37db5633ba53051721836b9",
      "agent-resumed.json": "dc7a7e3549e360f878b338eb5cfd8a5c92d0753a35dee8c37e3186361b37c5e8",
      "name.json": "6aa96d41e5c913e2698d972eea5919745c67af9cf1dbefd4670c801f60ce38bc",
      "session-started.json": "fee640a26a589f35add113564a63844236fcc4ba75911ebbfc57f2902a4917e7",
      "session.json": "2cb3ae56a650f5acf8005b6091f11edd1e84123b134c2ac18697474e1359bc92",
      "status-exited.json": "eaec92647954c555ff5eb82941fcde408d5f9bd934e411c44993f520c7feb9af",
      "status-killed.json": "e8abef96ba6024d32a48f83b16c3bdef6c4cf7bd74a988566f79ae73a748098e",
      "status-lost.json": "c347d56ff9b077f5786d28006e5f2af741c1a47b6c11ebf23dab633c62fbb8b9",
      "status-running.json": "a75869117bd7f555c0ca7243bbe6b20349512c602b4c3bc6c01070b008ccdd3c",
      "stop-manager.json": "aaeb68f6e5c1135a19b8dc9631ccb5bc3f125bfd57b8e032e79e6de36f48f1a5",
      "stop.json": "540ae1adde67750639c7e138ab95b39c0dd32c5a885f9fadb3f2332125d06d06",
      "worker.json": "1318aaea68a252cc95eff7bfffc02fea426b549d4a19adbe324377293dc2019f",
    };
    // the goldens of the terminal and the sdk holders (`agent-observed.json` is the sdk holder's) are taken apart
    const pipes = files.filter(
      (f) => !f.includes("-pty") && !f.includes("-sdk") && f !== "agent-observed.json",
    );
    expect(pipes.sort()).toEqual(Object.keys(pinned).sort());
    for (const [file, hash] of Object.entries(pinned)) {
      // a checkout that rewrites line ends would change the bytes, not the golden
      const text = readFileSync(join(dir, file), "utf8").replace(/\r\n/g, "\n");
      expect(createHash("sha256").update(text).digest("hex"), file).toBe(hash);
    }
  });

  for (const file of files) {
    test(`tA_session_fixture_${file}_decodes_and_writes_back_as_read`, () => {
      const raw = load(file);
      const kind = kindOf(file);
      const decoded = decodeRecord(kind, raw);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) return;
      const again = JSON.parse(encodeRecord(kind, decoded.record as never));
      expect(again).toEqual(raw);
    });
  }

  test("tA_session_key_tables_are_complete: every field of the model is in some fixture or listed as optional", () => {
    const seen = new Set<string>();
    const walk = (value: unknown, prefix: string) => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return;
      for (const [key, inner] of Object.entries(value)) {
        seen.add(`${prefix}${key}`);
        walk(inner, `${prefix}${key}.`);
      }
    };
    for (const file of files) walk(load(file), `${kindOf(file)}:`);
    const notInAnyFixture = new Set([
      // TASK-FGVA: written only when a session is linked to a task afterwards.
      "worker:linked",
      "session:machine",
      "session:spec.command",
      "session:spec.inheritEnv",
      "session:spec.input",
      "session:spec.timeoutMs",
      "session:spec.mode",
      "session:spec.lifetime",
      "session:spec.origin",
      "session:spec.parent",
      "status:build",
      "status:signal",
      "status:lastOutputAt",
      "stop:identity.boot",
      // Decision V13: only an agent the host drives has it.
      "agent:driver",
    ]);
    const shape = (schema: { shape: Record<string, unknown> }, kind: string) =>
      Object.keys(schema.shape).map((k) => `${kind}:${k}`);
    const topLevel = [
      ...shape(sessionRecordSchema, "session"),
      ...shape(statusRecordSchema, "status"),
      ...shape(stopRecordSchema, "stop"),
      ...shape(nameMarkerSchema, "name"),
      ...shape(agentRecordSchema, "agent"),
      ...shape(workerRecordSchema, "worker"),
    ];
    for (const key of topLevel) {
      const name = key.replace(/^(\w+):/, "$1:");
      expect(
        seen.has(name) || notInAnyFixture.has(name),
        `${name} is in no fixture and not listed`,
      ).toBe(true);
    }
  });

  test("tA_stop_record_names_who_asked_without_a_new_field", () => {
    // `by` was always a string: a record of kodel's own stop of a finished run is format 1 as it stands.
    const golden = load("stop.json");
    expect(golden.by).toBe(STOP_BY.person);
    for (const asker of ["person", "finish"] as const) {
      const raw = { ...golden, by: STOP_BY[asker] };
      const decoded = decodeRecord("stop", raw);
      expect(decoded.ok, asker).toBe(true);
      if (!decoded.ok) continue;
      expect(stopAskerOf(decoded.record.by), asker).toBe(asker);
      expect(JSON.parse(encodeRecord("stop", decoded.record)), asker).toEqual(raw);
    }
  });

  test("tA_session_newer_v_is_refused_with_upgrade_code", () => {
    for (const file of files) {
      const raw = { ...load(file), v: SESSION_FORMAT_VERSION + 1 };
      expect(decodeRecord(kindOf(file), raw)).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    }
  });

  test("tA_session_unreadable_is_cannot_read_and_names_the_field", () => {
    const status = { ...load("status-running.json"), state: "sleeping" };
    const r = decodeRecord("status", status);
    expect(r).toMatchObject({ ok: false, code: "CANNOT_READ" });
    if (!r.ok) expect(r.why).toContain("state");
    expect(decodeRecord("status", null)).toMatchObject({ ok: false, code: "CANNOT_READ" });
    expect(decodeRecord("session", { id: "x" })).toMatchObject({ ok: false, code: "CANNOT_READ" });
  });

  test("tA_session_decode_ignores_an_unknown_optional_field_of_a_known_v", () => {
    const raw = { ...load("status-running.json"), futureField: "x" };
    const r = decodeRecord("status", raw);
    expect(r.ok).toBe(true);
    if (r.ok) expect("futureField" in r.record).toBe(false);
  });

  test("tA_session_decode_is_tolerant_inside_nested_objects", () => {
    const raw = load("status-running.json") as {
      holder: { identity: Record<string, unknown> };
      child: Record<string, unknown>;
    };
    raw.holder.identity.futureKey = "x";
    raw.child.futureKey = 1;
    const r = decodeRecord("status", raw);
    expect(r.ok).toBe(true);
    if (r.ok)
      expect(r.record.holder?.identity && "futureKey" in r.record.holder.identity).toBe(false);
    const session = load("session.json") as { spec: Record<string, unknown> };
    session.spec.futureField = true;
    expect(decodeRecord("session", session).ok).toBe(true);
  });

  test("tA_session_unknown_identity_method_is_dropped_not_unreadable", () => {
    const raw = load("status-running.json") as { holder: { identity: { method: string } } };
    raw.holder.identity.method = "windows-creation-time";
    const r = decodeRecord("status", raw);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.record.holder?.identity).toBeUndefined();
  });

  test("tA_session_encode_refuses_an_unknown_or_missing_field", () => {
    const decoded = decodeRecord("status", load("status-running.json"));
    if (!decoded.ok) throw new Error("fixture");
    expect(() => encodeRecord("status", { ...decoded.record, extra: 1 } as never)).toThrow();
    const { since: _since, ...missing } = decoded.record;
    expect(() => encodeRecord("status", missing as never)).toThrow();
  });

  test("tA_mstart_session_record_started", () => {
    // `startedBy` is at the top level, beside the `spec` whose `origin` means cli or host, and holds no text.
    const golden = load("session-started.json") as { spec: Record<string, unknown> };
    expect(golden).toMatchObject({ startedBy: { by: "agent", via: "manager" } });
    expect(golden.spec.origin).toBeUndefined();
    expect(JSON.stringify(golden.spec)).not.toContain("manager");
    const decoded = decodeRecord("session", golden);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.record.startedBy).toEqual({ by: "agent", via: "manager" });
    // the same record without the field is the format as it stood
    const { startedBy: _drop, ...without } = golden as Record<string, unknown>;
    expect(decodeRecord("session", without).ok).toBe(true);
    // `spec` stays closed: a note in the spec is not read as `startedBy`
    const inSpec = {
      ...without,
      spec: { ...golden.spec, startedBy: { by: "agent", via: "manager" } },
    };
    const tolerated = decodeRecord("session", inSpec);
    expect(tolerated.ok && "startedBy" in tolerated.record.spec).toBe(false);
    // strict on write: only the two kinds, no text
    expect(() =>
      encodeRecord("session", {
        ...decoded.record,
        startedBy: { by: "agent", via: "manager", text: "start it" },
      } as never),
    ).toThrow();
    expect(SESSION_RECORD_CAPABILITIES[2].startedBy).toBe(true);
  });

  test("tA_mstart_old_build_reads_started_record", () => {
    // A build from before the field drops it and reads the rest: `decode` removes a key the schema does
    // not know. The old schema is the current one without the field.
    const oldSchema = sessionRecordSchema.omit({ startedBy: true });
    const raw = load("session-started.json");
    const refused = oldSchema.safeParse(raw);
    // the one thing it says is the key it does not know, which its `decode` removes before it reads again
    expect(refused.success).toBe(false);
    if (!refused.success) {
      expect(refused.error.issues.map((i) => i.code)).toEqual(["unrecognized_keys"]);
      expect(refused.error.issues[0]).toMatchObject({ keys: ["startedBy"] });
    }
    const { startedBy: _drop, ...rest } = raw;
    expect(oldSchema.safeParse(rest).success).toBe(true);
    const stop = load("stop-manager.json");
    // the stop is read as the person's by a reader that does not know `via`, and by this one
    expect(stopAskerOf(stop.by as string)).toBe("person");
    const { via: _via, ...oldStop } = stop;
    expect(stopAskerOf(oldStop.by as string)).toBe("person");
    const decoded = decodeRecord("stop", stop);
    expect(decoded.ok && decoded.record.via).toBe("manager");
    expect(SESSION_RECORD_CAPABILITIES[2].stopVia).toBe(true);
    // a newer path's value is read, not refused
    expect(decodeRecord("stop", { ...stop, via: "server" }).ok).toBe(true);
    expect(decodeRecord("session", { ...raw, startedBy: { by: "person", via: "server" } }).ok).toBe(
      true,
    );
  });

  test("tA_agent_record_round_trips", () => {
    // The two goldens a real starter wrote, and a record this run never writes: another engine, whose id was
    // read after the start. The schema holds it now so that such an engine needs no change of the format.
    const observed = { v: 2, engine: "codex", session: "thread_0a1b:2", source: "observed" };
    for (const raw of [load("agent-chosen.json"), load("agent-resumed.json"), observed]) {
      const decoded = decodeRecord("agent", raw);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(JSON.parse(encodeRecord("agent", decoded.record))).toEqual(raw);
    }
    expect(load("agent-chosen.json")).toMatchObject({ engine: "claude", source: "chosen" });
    expect(load("agent-resumed.json").resumes).toBe("a_000000000_0000");
    // an engine alone is a record: the id may not be known
    expect(decodeRecord("agent", { v: 2, engine: "claude" }).ok).toBe(true);
    // tolerant on read, strict on write
    const future = decodeRecord("agent", { ...observed, futureField: 1 });
    expect(future.ok && "futureField" in future.record).toBe(false);
    expect(() => encodeRecord("agent", { ...observed, prompt: "do it" } as never)).toThrow();
    expect(() => encodeRecord("agent", { v: 1 } as never)).toThrow();
    for (const bad of [
      { v: 2, engine: "Claude Code" },
      { v: 2, engine: "claude", session: "--resume x" },
      { v: 2, engine: "claude", session: "a b" },
      { v: 2, engine: "claude", session: "id", source: "guessed" },
      { v: 2, engine: "claude", resumes: "../x" },
    ]) {
      expect(decodeRecord("agent", bad), JSON.stringify(bad)).toMatchObject({
        ok: false,
        code: "CANNOT_READ",
      });
    }
    expect(SESSION_RECORD_CAPABILITIES[2].kinds).toContain("agent");
    expect(SESSION_RECORD_CAPABILITIES[2].agent).toBe(true);
  });

  test("tA_agent_record_newer_format_is_refused", () => {
    for (const file of ["agent-chosen.json", "agent-resumed.json"]) {
      const newer = { ...load(file), v: SESSION_FORMAT_VERSION + 1 };
      expect(decodeRecord("agent", newer)).toMatchObject({ ok: false, code: "NEWER_FORMAT" });
    }
  });

  const SOCK = "/masked/run/a_000000000_0000-00000000.sock";
  const at = 1_700_000_100_000;
  /** The status an engine decides from a stored record: the whole decoded record goes in, `sock` with it. */
  const derive = (status: Record<string, unknown>, holderAlive: boolean) => {
    const decoded = decodeRecord("status", status);
    if (!decoded.ok) throw new Error(decoded.why);
    return deriveStatus(
      {
        exists: true,
        session: { v: 1, started: 1_700_000_000_000 },
        status: decoded.record,
        holderAlive,
        childAlive: holderAlive,
        stop: "missing",
      },
      at,
    );
  };
  const statusFiles = files.filter((f) => f.startsWith("status-"));

  test("tA_status_sock_roundtrip", () => {
    const raw = { ...load("status-running.json"), sock: SOCK };
    const decoded = decodeRecord("status", raw);
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.record.sock).toBe(SOCK);
    expect(JSON.parse(encodeRecord("status", decoded.record))).toEqual(raw);
    expect(decodeRecord("status", { ...raw, sock: 7 })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
    expect(decodeRecord("status", { ...raw, v: SESSION_FORMAT_VERSION + 1 })).toMatchObject({
      ok: false,
      code: "NEWER_FORMAT",
    });
    expect(SESSION_RECORD_CAPABILITIES[2].sock).toBe(true);
    expect(SESSION_RECORD_CAPABILITIES[2].pty).toBe(true);
  });

  test("tA_status_sock_ignored_same_status", () => {
    for (const file of statusFiles) {
      for (const alive of [true, false]) {
        const { sock: _sock, ...without } = { ...load(file), sock: SOCK };
        const withSock = decodeRecord("status", { ...load(file), sock: SOCK });
        // the record that is judged does carry the field: the decision is the same with it and without
        expect(withSock.ok && withSock.record.sock).toBe(SOCK);
        expect("sock" in without).toBe(false);
        expect(derive({ ...load(file), sock: SOCK }, alive)).toEqual(derive(without, alive));
      }
    }
  });

  test("tA_status_sock_dropped_reencode_same_status", () => {
    // An older build: its schema has no `sock`. Its decode drops the field (an unknown field of a known `v` is
    // ignored) and its encode writes the rest. What `attachable` then answers is in the test of this name in
    // `packages/local/test/session-socket.test.ts`.
    const older = statusRecordSchema.omit({ sock: true }).strip();
    for (const file of statusFiles) {
      const stored = { ...load(file), sock: SOCK };
      const read = older.safeParse(stored);
      expect(read.success, file).toBe(true);
      if (!read.success) continue;
      const rewritten = JSON.parse(JSON.stringify(read.data)) as Record<string, unknown>;
      expect("sock" in rewritten, file).toBe(false);
      // nothing but `sock` was lost on the way through the older build
      expect({ ...rewritten, sock: SOCK }).toEqual(stored);
      const again = decodeRecord("status", rewritten);
      expect(again.ok, file).toBe(true);
      expect(again.ok && again.record.sock, file).toBeUndefined();
      for (const alive of [true, false]) {
        expect(derive(rewritten, alive), file).toEqual(derive(stored, alive));
      }
    }
  });

  test("tA_session_key_table_has_sock", () => {
    expect(Object.keys(statusRecordSchema.shape)).toContain("sock");
    expect(Object.keys(sessionRecordSchema.shape.spec.shape)).not.toContain("size");
    const withSize = { ...(load("session.json").spec as object), size: { cols: 80, rows: 24 } };
    const decoded = decodeRecord("session", { ...load("session.json"), spec: withSize });
    expect(decoded.ok && "size" in decoded.record.spec).toBe(false);
    if (!decoded.ok) return;
    expect(() => encodeRecord("session", { ...decoded.record, spec: withSize } as never)).toThrow();
  });

  // The goldens of a terminal session are taken from a real holder: the built artifact under Node, with a PTY.
  const ptyFiles = files.filter((f) => f.includes("-pty"));
  test("tA_pty_fixtures_roundtrip", () => {
    for (const file of ptyFiles) {
      const raw = load(file);
      const decoded = decodeRecord(kindOf(file), raw);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) continue;
      expect(JSON.parse(encodeRecord(kindOf(file), decoded.record as never))).toEqual(raw);
      if (file !== "status-running-pty.json") expect("sock" in raw).toBe(false);
    }
    expect(ptyFiles.sort()).toEqual([
      "session-pty.json",
      "status-exited-pty.json",
      "status-killed-pty.json",
      "status-running-pty.json",
      "status-stopped-pty.json",
    ]);
    // the mask reaches the socket path: no folder of a person, no uid, no real id or hash
    expect(load("status-running-pty.json").sock).toBe(SOCK);
    // a holder that failed before the child existed names no child and no socket
    expect("child" in load("status-killed-pty.json")).toBe(false);
    expect(load("session-pty.json").spec).not.toHaveProperty("size");
    expect(load("session-pty.json").mode).toBe("pty");
    expect(load("status-killed-pty.json")).toMatchObject({ reason: "holder_error" });
    // a session a person stopped: killed, with the reason, and the child it had
    expect(load("status-stopped-pty.json")).toMatchObject({ state: "killed", reason: "stopped" });
    expect(load("status-stopped-pty.json")).toHaveProperty("child");
  });
});
