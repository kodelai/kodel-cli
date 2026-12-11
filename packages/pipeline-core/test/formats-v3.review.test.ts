/**
 * Review 2026-12-11 (core-run): the refusals of run-state format 3 and of the registry in front of it. "Cannot
 * read" (names the field), "written by a newer kodel" (upgrade), "not a format this kodel reads" and "changed
 * outside kodel" are different errors, and nothing that holds a credential is written.
 */
import { describe, expect, test } from "bun:test";
import {
  codecFor,
  decide,
  decodeJournalRecord,
  encodeJournalRecord,
  encodeRunState,
  type JournalRecord,
  KodelError,
  parsePipeline,
  type RunState,
  readRunState,
} from "../src";
import { v3Codec } from "../src/formats/v3";

const spec = parsePipeline("name: p\nnodes:\n  - { slug: a, kind: agent, prompt: x }\n");

function started(): { state: RunState; journal: JournalRecord[]; raw: Record<string, unknown> } {
  const result = decide(
    spec,
    undefined,
    { type: "start", runId: "r_x", task: "t", specHash: "h" },
    1_000,
  );
  if (!result.ok) throw result.error;
  return {
    state: result.state,
    journal: result.journal,
    raw: JSON.parse(JSON.stringify(result.encoded?.state)) as Record<string, unknown>,
  };
}

const refusal = (fn: () => unknown): KodelError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof KodelError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
};

describe("review_v3 the state of a run", () => {
  test("review_v3_a_state_written_by_the_engine_reads_back_equal", () => {
    const { state, raw } = started();
    const back = readRunState(JSON.stringify(raw), "r_x");
    expect(back).toEqual(raw as unknown as RunState);
    expect(encodeRunState(back)).toEqual(encodeRunState(state));
  });

  test("review_v3_a_state_that_does_not_fit_the_format_names_the_field", () => {
    const { raw } = started();
    const cases: [string, (r: Record<string, unknown>) => void, string][] = [
      ["runId", (r) => delete r.runId, "it has no run id"],
      ["epoch", (r) => delete r.epoch, "it has no epoch"],
      ["epoch 0", (r) => (r.epoch = 0), "it has no epoch"],
      ["epoch 1.5", (r) => (r.epoch = 1.5), "it has no epoch"],
      ["project", (r) => (r.project = "not-a-uuid"), "its project is not a uuid"],
      ["nodes", (r) => (r.nodes = []), "it has no nodes"],
      ["active", (r) => (r.active = {}), "it has no list of active visits"],
      ["pauses", (r) => delete r.pauses, "it has no list of pauses"],
    ];
    for (const [, change, why] of cases) {
      const copy = structuredClone(raw);
      change(copy);
      const error = refusal(() => readRunState(JSON.stringify(copy), "r_x"));
      expect(error.code).toBe("UNSUPPORTED_FORMAT");
      expect(error.message).toContain("cannot be read");
      expect(error.message).toContain(why);
      expect(error.message).not.toContain("outside kodel");
    }
  });

  test("review_v3_a_newer_format_says_upgrade_and_an_older_one_is_not_read", () => {
    const { raw } = started();
    const newer = refusal(() => readRunState(JSON.stringify({ ...raw, v: 4 }), "r_x"));
    expect(newer.code).toBe("UNSUPPORTED_FORMAT");
    expect(newer.message).toContain("newer kodel");
    expect(newer.message).toContain("upgrade kodel");
    for (const v of [1, 2]) {
      const older = refusal(() => readRunState(JSON.stringify({ ...raw, v }), "r_x"));
      expect(older.code).toBe("UNSUPPORTED_FORMAT");
      expect(older.message).toContain(`run-state format ${v}`);
      expect(older.message).not.toContain("upgrade kodel");
    }
    expect(codecFor(2)).toBeUndefined();
    expect(codecFor("3")).toBeUndefined();
  });

  test("review_v3_a_state_that_is_not_json_or_has_no_format_was_changed_outside_kodel", () => {
    const { raw } = started();
    const texts = ["{not json", "[1,2]", "null", "42", JSON.stringify({ ...raw, v: "3" })];
    for (const text of texts) {
      const error = refusal(() => readRunState(text, "r_x"));
      expect(error.code).toBe("STATE_MODIFIED_EXTERNALLY");
      expect(error.message).toContain("r_x");
    }
  });

  test("review_v3_encode_refuses_what_the_format_cannot_hold", () => {
    const { state } = started();
    const wrongFormat = refusal(() =>
      v3Codec.encodeState({ ...state, v: 2 } as unknown as RunState),
    );
    expect(wrongFormat.code).toBe("UNSUPPORTED_FORMAT_FEATURE");
    const noEpoch = refusal(() => encodeRunState({ ...state, epoch: 0 } as RunState));
    expect(noEpoch.code).toBe("UNSUPPORTED_FORMAT_FEATURE");
    expect(noEpoch.message).toContain("without an epoch");
    const badProject = refusal(() => encodeRunState({ ...state, project: "p1" } as RunState));
    expect(badProject.message).toContain("not a uuid");
    const unknown = refusal(() => encodeRunState({ ...state, v: 9 } as unknown as RunState));
    expect(unknown.code).toBe("UNSUPPORTED_FORMAT");
    expect(unknown.message).toContain("upgrade kodel");
  });

  test("review_v3_a_state_that_carries_a_credential_is_never_written", () => {
    const { state } = started();
    const byField = { ...state, task: "t", apiToken: "abc" } as unknown as RunState;
    const field = refusal(() => encodeRunState(byField));
    expect(field.code).toBe("SECRET_IN_RECORD");
    expect(field.message).toContain("apiToken");
    expect(field.message).not.toContain("abc");
    const token = `ghp_${"a1B2c3D4".repeat(5)}`;
    const byShape = refusal(() => encodeRunState({ ...state, task: `use ${token}` }));
    expect(byShape.code).toBe("SECRET_IN_RECORD");
    expect(byShape.message).not.toContain(token);
  });
});

describe("review_v3 the journal", () => {
  test("review_v3_a_journal_line_is_read_by_its_own_format", () => {
    const { journal } = started();
    const record = journal[0] as JournalRecord;
    expect(decodeJournalRecord(encodeJournalRecord(record))).toEqual(record);
    // A line with no `v` is read as it is: the seal and the hashes say whether it was changed.
    const bare = { seq: 7, event: "note" };
    expect(decodeJournalRecord(bare)).toEqual(bare as unknown as JournalRecord);
    const newer = refusal(() => decodeJournalRecord({ ...record, v: 4 }));
    expect(newer.code).toBe("UNSUPPORTED_FORMAT");
    expect(newer.message).toContain("upgrade kodel");
    const notNumber = refusal(() => decodeJournalRecord({ ...record, v: "3" }));
    expect(notNumber.code).toBe("UNSUPPORTED_FORMAT");
    for (const raw of [null, "line", 3, [record]]) {
      expect(refusal(() => decodeJournalRecord(raw)).code).toBe("STATE_MODIFIED_EXTERNALLY");
    }
  });

  test("review_v3_the_engine_never_writes_a_record_that_does_not_fit_the_format", () => {
    const { journal } = started();
    const record = journal[0] as JournalRecord;
    const raw = record as unknown as Record<string, unknown>;
    const cases: [Record<string, unknown>, string][] = [
      [{ ...raw, id: "nope" }, "no record id"],
      [{ ...raw, epoch: 0 }, "no epoch"],
      [{ ...raw, seq: "1" }, "no seq or event"],
      [{ ...raw, event: undefined }, "no seq or event"],
      [{ ...raw, project: "p" }, "project is not a uuid"],
    ];
    for (const [bad, why] of cases) {
      const error = refusal(() => encodeJournalRecord(bad as unknown as JournalRecord));
      expect(error.code).toBe("UNSUPPORTED_FORMAT_FEATURE");
      expect(error.message).toContain(why);
    }
    // the codec of format 3 refuses a record that names another format, though the registry chose it
    const other = refusal(() => v3Codec.encodeRecord({ ...raw, v: 2 } as unknown as JournalRecord));
    expect(other.message).toContain("its format is 2");
    const secret = refusal(() =>
      encodeJournalRecord({
        ...raw,
        reason: "Bearer abcdefghijklmnopqrstuvwxyz",
      } as unknown as JournalRecord),
    );
    expect(secret.code).toBe("SECRET_IN_RECORD");
  });
});
