/**
 * Phase 1 of the move to hosts and executors: a project has a global id and a list of repositories, every stored
 * record has a globally unique id, the records that change state carry the host's epoch, and no record may carry a
 * credential (the secrets boundary of the formats).
 */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  assertNoSecrets,
  cloneUrlProblem,
  decide,
  decodeEvent,
  decodeJournalRecord,
  decodeRecord,
  derivedRecordId,
  encodeEvent,
  encodeJournalRecord,
  encodeRecord,
  encodeRunState,
  isSecretFieldName,
  isUuid,
  type JournalRecord,
  KodelError,
  newProjectIdentity,
  parsePipeline,
  parseProjectIdentity,
  type RecordStamp,
  type RunState,
  readRunState,
  sdkCapabilities,
  secretProblem,
} from "../src";
import { parseProjectSettings, parseRegistry, projectSettingsText } from "../src/node";

const P = "0190a1b2-c3d4-7e5f-8a6b-000000000001";
const SPEC = parsePipeline("name: p\nnodes:\n  - { slug: a, kind: agent, prompt: do it }\n");
const START = { type: "start", runId: "r_0mvu1vxry_4ggv", task: "a thing", specHash: "h" } as const;

const stampOf = (epoch = 1): RecordStamp & { made: string[] } => {
  const made: string[] = [];
  return {
    project: P,
    epoch,
    made,
    newId: () => {
      const id = `0190a1b2-c3d4-7e5f-8a6b-${String(made.length + 100).padStart(12, "0")}`;
      made.push(id);
      return id;
    },
  };
};

const refusal = (fn: () => unknown): KodelError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof KodelError) return error;
    throw error;
  }
  throw new Error("not refused");
};

describe("ph1ids a project has a global id and its repositories", () => {
  test("ph1ids_project_identity_has_a_uuid_an_epoch_and_one_primary_repository", () => {
    const identity = newProjectIdentity({
      uuid: P,
      folderName: "My App",
      cloneUrl: "https://github.com/acme/my-app.git",
      defaultBranch: "main",
    });
    expect(identity).toEqual({
      uuid: P,
      epoch: 1,
      repositories: [
        {
          name: "my-app",
          clone_url: "https://github.com/acme/my-app.git",
          default_branch: "main",
          primary: true,
        },
      ],
    });
    // a checkout with no origin is still a project: its repository is named by the folder, with no URL
    const local = newProjectIdentity({ uuid: P, folderName: "My App" });
    expect(local.repositories).toEqual([{ name: "my-app", default_branch: "main", primary: true }]);
  });

  test("ph1ids_project_identity_is_refused_without_one_primary_or_with_twins", () => {
    const repo = { name: "a", default_branch: "main", primary: true };
    expect(refusal(() => parseProjectIdentity({ uuid: P, epoch: 1, repositories: [] })).code).toBe(
      "CONFIG_INVALID",
    );
    expect(
      refusal(() =>
        parseProjectIdentity({
          uuid: P,
          epoch: 1,
          repositories: [repo, { ...repo, name: "b" }],
        }),
      ).message,
    ).toContain("exactly one repository is primary");
    expect(
      refusal(() =>
        parseProjectIdentity({
          uuid: P,
          epoch: 1,
          repositories: [repo, { ...repo, primary: false }],
        }),
      ).message,
    ).toContain("is the name of another repository");
    expect(
      refusal(() => parseProjectIdentity({ uuid: "etude", epoch: 1, repositories: [repo] }))
        .message,
    ).toContain("project.uuid");
    expect(
      refusal(() => parseProjectIdentity({ uuid: P, epoch: 0, repositories: [repo] })).message,
    ).toContain("project.epoch");
  });

  test("ph1ids_project_settings_keep_the_identity_and_older_files_are_not_read", () => {
    const project = newProjectIdentity({ uuid: P, folderName: "etude" });
    const settings = parseProjectSettings({
      version: 3,
      project,
      tasks: { store: "home", sources: [{ kind: "local" }] },
    });
    expect(settings.project).toEqual(project);
    const text = projectSettingsText(settings);
    expect(parseProjectSettings(parse(text))).toEqual(settings);
    expect(text.indexOf("uuid:")).toBeLessThan(text.indexOf("tasks:"));
    // a missing file is the defaults, with no identity yet
    expect(parseProjectSettings(undefined).project).toBeUndefined();
    expect(refusal(() => parseProjectSettings({ version: 1 })).message).toContain(
      "reads version 3 only",
    );
  });

  test("ph1ids_registry_entries_carry_the_project_uuid", () => {
    const registry = parseRegistry(
      parse(`version: 3\nprojects:\n  - id: etude\n    uuid: ${P}\n    path: /code/etude\n`),
    );
    expect(registry.projects).toEqual([
      { id: "etude", uuid: P, path: "/code/etude", serve: false },
    ]);
    expect(
      refusal(() => parseRegistry(parse("version: 3\nprojects:\n  - id: a\n    path: /a\n")))
        .message,
    ).toContain("projects[0].uuid");
    expect(
      refusal(() =>
        parseRegistry(
          parse(
            `version: 3\nprojects:\n  - id: a\n    uuid: ${P}\n    path: /a\n  - id: b\n    uuid: ${P}\n    path: /b\n`,
          ),
        ),
      ).message,
    ).toContain("is already the uuid of projects[0]");
  });
});

describe("ph1ids every record has a global id and the host's epoch", () => {
  test("ph1ids_every_journal_record_has_an_id_and_the_epoch_and_the_run_names_its_project", () => {
    const stamp = stampOf();
    const started = decide(SPEC, undefined, START, 1, { stamp });
    if (!started.ok) throw started.error;
    expect(started.state.project).toBe(P);
    expect(started.state.epoch).toBe(1);
    expect(started.journal.length).toBeGreaterThan(1);
    expect(started.journal.map((r) => r.id)).toEqual(stamp.made);
    expect(started.journal.every((r) => r.epoch === 1 && r.v === 3)).toBe(true);
    expect(started.journal.find((r) => r.event === "run_started")?.project).toBe(P);
    // what the store writes is what the codec of format 3 made, ids and epoch included
    expect(started.encoded?.journal.map((r) => r.id)).toEqual(stamp.made);
    expect((started.encoded?.state as { project?: string } | undefined)?.project).toBe(P);
  });

  test("ph1ids_a_host_without_a_stamp_gets_ids_derived_from_the_run", () => {
    const started = decide(SPEC, undefined, START, 1);
    if (!started.ok) throw started.error;
    expect(started.state.project).toBeUndefined();
    const ids = started.journal.map((r) => r.id);
    expect(ids.every(isUuid)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids[0]).toBe(derivedRecordId(START.runId, 1));
    expect(derivedRecordId("r_a", 1)).not.toBe(derivedRecordId("r_b", 1));
  });

  test("ph1ids_a_host_of_an_older_epoch_is_refused_and_a_newer_one_moves_the_run_on", () => {
    const started = decide(SPEC, undefined, START, 1, { stamp: stampOf(1) });
    if (!started.ok) throw started.error;
    const moved = decide(SPEC, started.state, { type: "tick" }, 2, { stamp: stampOf(2) });
    if (!moved.ok) throw moved.error;
    expect(moved.state.epoch).toBe(2);
    const old = decide(SPEC, moved.state, { type: "tick" }, 3, { stamp: stampOf(1) });
    expect(old.ok).toBe(false);
    if (!old.ok) {
      expect(old.error.code).toBe("STALE_EPOCH");
      expect(old.error.message).toContain("epoch 2");
    }
  });

  test("ph1ids_the_codec_reads_format_3_only_and_needs_the_id_and_the_epoch", () => {
    const started = decide(SPEC, undefined, START, 1, { stamp: stampOf() });
    if (!started.ok) throw started.error;
    const text = JSON.stringify(started.encoded?.state);
    expect(readRunState(text, START.runId)).toEqual(started.state);
    for (const v of [1, 2]) {
      const old = JSON.stringify({ ...(started.encoded?.state as object), v });
      expect(refusal(() => readRunState(old, START.runId)).code).toBe("UNSUPPORTED_FORMAT");
    }
    const { epoch: _epoch, ...noEpoch } = started.state;
    expect(refusal(() => readRunState(JSON.stringify(noEpoch), START.runId)).message).toContain(
      "epoch",
    );
    const record = started.journal[0] as JournalRecord;
    expect(decodeJournalRecord(encodeJournalRecord(record))).toEqual(record);
    const { id: _id, ...noId } = record;
    expect(refusal(() => encodeJournalRecord(noId as JournalRecord)).message).toContain(
      "no record id",
    );
    // a line of an older format is not read; the journal is history, so a line of format 3 is read as it is
    // (the seal says whether it was changed) and only what this engine writes is held to the format
    expect(refusal(() => decodeJournalRecord({ ...record, v: 2 })).code).toBe("UNSUPPORTED_FORMAT");
  });

  test("ph1ids_session_records_name_the_project_and_carry_the_epoch", () => {
    const session = {
      v: 2,
      id: "a_000000000_0000",
      mode: "pipes" as const,
      spec: { cwd: "/p", envNames: [] },
      started: 1,
      root: "/p",
      project: P,
      epoch: 1,
    };
    const read = decodeRecord("session", JSON.parse(encodeRecord("session", session)));
    expect(read).toEqual({ ok: true, record: session });
    const { epoch: _e, ...noEpoch } = session;
    expect(() => encodeRecord("session", noEpoch as never)).toThrow();
    expect(decodeRecord("session", { ...session, v: 1 })).toMatchObject({
      ok: false,
      code: "CANNOT_READ",
    });
    const stop = { v: 2, by: "stop", at: 1, epoch: 1 };
    expect(decodeRecord("stop", JSON.parse(encodeRecord("stop", stop)))).toEqual({
      ok: true,
      record: stop,
    });
  });

  test("ph1ids_every_session_event_has_an_id", () => {
    const event = {
      v: 2 as const,
      id: "0190a1b2-c3d4-7e5f-8a6b-000000000009",
      seq: 1,
      ts: 1,
      type: "message.completed" as const,
      turn: 1,
      text: "done",
    };
    expect(decodeEvent(JSON.parse(encodeEvent(event)))).toEqual({ ok: true, event });
    const { id: _id, ...noId } = event;
    expect(() => encodeEvent(noId as never)).toThrow();
    expect(decodeEvent({ ...event, v: 1 })).toMatchObject({ ok: false, code: "SKIP" });
  });
});

describe("ph1ids no stored record carries a credential", () => {
  test("ph1ids_secret_field_names_are_told_by_their_last_word", () => {
    for (const name of [
      "password",
      "api_key",
      "apiKey",
      "claim_token",
      "authToken",
      "client_secret",
      "Authorization",
      "privateKey",
      "aws-access-key",
      "credentials",
    ]) {
      expect(isSecretFieldName(name), name).toBe(true);
    }
    for (const name of [
      "tokens",
      "max_tokens",
      "token_hash",
      "tokenHash",
      "secret_ref",
      "key",
      "task_key",
      "taskKey",
      "cache_read",
      "keys",
    ]) {
      expect(isSecretFieldName(name), name).toBe(false);
    }
  });

  test("ph1ids_a_record_with_a_field_for_a_credential_is_refused_whatever_its_value", () => {
    const record = {
      v: 3,
      id: derivedRecordId("r", 1),
      epoch: 1,
      seq: 1,
      ts: 1,
      event: "manager_command",
      env: { API_TOKEN: "[REDACTED:assignment]" },
    } as unknown as JournalRecord;
    const error = refusal(() => encodeJournalRecord(record));
    expect(error.code).toBe("SECRET_IN_RECORD");
    expect(error.message).toContain("env.API_TOKEN");
    // the message names the field, never the value
    expect(secretProblem({ nested: [{ password: "hunter2" }] })).toBe(
      "nested[0].password: a field for a credential is not allowed in a stored record",
    );
  });

  test("ph1ids_a_record_with_an_unredacted_credential_is_refused", () => {
    const token = `ghp_${"a1B2c3D4".repeat(5)}`;
    const error = refusal(() =>
      encodeJournalRecord({
        v: 3,
        id: derivedRecordId("r", 1),
        epoch: 1,
        seq: 1,
        ts: 1,
        event: "feedback_reported",
        message: `use ${token}`,
      } as unknown as JournalRecord),
    );
    expect(error.code).toBe("SECRET_IN_RECORD");
    expect(error.message).toContain("github-token");
    expect(error.message).not.toContain(token);
    // what redaction left is no secret
    expect(secretProblem({ message: "use [REDACTED:github-token]" })).toBeUndefined();
    expect(secretProblem({ url: "https://user:pa55word@example.com/x" })).toContain("url-password");
  });

  test("ph1ids_a_decision_that_would_store_a_credential_writes_nothing", () => {
    // the host redacts every event first; a credential that still reaches the core refuses the whole decision
    const token = `ghp_${"a1B2c3D4".repeat(5)}`;
    const started = decide(SPEC, undefined, { ...START, task: `fix it with ${token}` }, 1);
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error.code).toBe("SECRET_IN_RECORD");
  });

  test("ph1ids_the_state_holds_the_hash_of_a_claim_never_the_token", () => {
    const state = { v: 3, runId: "r", epoch: 1, nodes: {}, active: [], pauses: [] };
    expect(() =>
      encodeRunState({
        ...state,
        nodes: { a: { claim: { token: "x", at: 1, until: 2, by: "w" } } },
      } as unknown as RunState),
    ).toThrow("a field for a credential");
    expect(() =>
      encodeRunState({
        ...state,
        nodes: { a: { claim: { tokenHash: "x", at: 1, until: 2, by: "w" } } },
      } as unknown as RunState),
    ).not.toThrow();
  });

  test("ph1ids_session_records_and_events_are_held_to_the_same_rule", () => {
    expect(() =>
      encodeRecord("stop", { v: 2, by: "stop", at: 1, epoch: 1, via: "web" }),
    ).not.toThrow();
    const started = {
      v: 2 as const,
      id: "0190a1b2-c3d4-7e5f-8a6b-000000000009",
      seq: 1,
      ts: 1,
      type: "message.person" as const,
      turn: 1,
      text: `my key is sk-ant-${"x".repeat(30)}`,
    };
    expect(() => encodeEvent(started)).toThrow("api-key");
    expect(() =>
      encodeEvent({
        v: 2,
        id: "0190a1b2-c3d4-7e5f-8a6b-000000000009",
        seq: 1,
        ts: 1,
        type: "session.started",
        engine: "claude",
        nativeId: "abc",
        permissions: "dontAsk",
        capabilities: sdkCapabilities({}),
      }),
    ).not.toThrow();
  });

  test("ph1ids_a_clone_url_never_keeps_a_credential", () => {
    expect(cloneUrlProblem("https://github.com/acme/app.git")).toBeUndefined();
    expect(cloneUrlProblem("git@github.com:acme/app.git")).toBeUndefined();
    expect(cloneUrlProblem("ssh://git@github.com/acme/app.git")).toBeUndefined();
    expect(cloneUrlProblem("https://x-access-token:abc@github.com/acme/app.git")).toContain(
      "credential",
    );
    expect(cloneUrlProblem("https://ghp_abc@github.com/acme/app.git")).toContain("credential");
    // the identity made from a checkout keeps the URL without the credential
    const identity = newProjectIdentity({
      uuid: P,
      folderName: "app",
      cloneUrl: "https://x-access-token:abc@github.com/acme/app.git",
    });
    expect(identity.repositories[0]?.clone_url).toBe("https://github.com/acme/app.git");
    expect(() =>
      parseProjectIdentity({
        uuid: P,
        epoch: 1,
        repositories: [
          {
            name: "app",
            clone_url: "https://user:pw@example.com/app.git",
            default_branch: "main",
            primary: true,
          },
        ],
      }),
    ).toThrow("credential");
    expect(() =>
      assertNoSecrets({ clone_url: "https://github.com/acme/app.git" }, "x"),
    ).not.toThrow();
  });
});
