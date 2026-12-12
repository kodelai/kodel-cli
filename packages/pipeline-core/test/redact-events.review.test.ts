/**
 * Review 2026-12-11 (core-run): every text an event carries from outside is redacted before it reaches the state
 * and the journal (`redactRunEvent`), field by field; the structure of the event is left alone. And the names the
 * assignment rule reads as secret.
 */
import { describe, expect, test } from "bun:test";
import {
  assertNoSecrets,
  isSecretFieldName,
  type RunEvent,
  redactRunEvent,
  redactText,
  secretShapeOf,
} from "../src";

const SECRET = "sekret-abc123xyz";
const rules = [{ name: "token", pattern: /sekret-[a-z0-9]+/g }];
const REDACTED = "[REDACTED:token]";

const event = (fields: Record<string, unknown>): RunEvent => fields as unknown as RunEvent;

describe("review_redact every free-text field of an event", () => {
  const free = [
    "reason",
    "carried",
    "summary",
    "message",
    "suggestion",
    "note",
    "changesError",
    "changesNote",
    "instruction",
  ];
  for (const field of free) {
    test(`review_redact_event_field_${field}`, () => {
      const out = redactRunEvent(
        event({ type: "human_decided", node: "look", [field]: `see ${SECRET} here` }),
        rules,
      ) as unknown as Record<string, unknown>;
      expect(out[field]).toBe(`see ${REDACTED} here`);
      expect(out.type).toBe("human_decided");
      expect(out.node).toBe("look");
    });
  }

  test("review_redact_a_free_text_field_that_is_not_a_string_is_left_as_it_is", () => {
    const out = redactRunEvent(
      event({ type: "work_finished", reason: 42, summary: null }),
      rules,
    ) as unknown as Record<string, unknown>;
    expect(out.reason).toBe(42);
    expect(out.summary).toBeNull();
  });

  test("review_redact_structure_fields_are_not_rewritten", () => {
    // A slug or a run id is never free text: a rule that matches one must not change the event's address.
    const out = redactRunEvent(
      event({ type: "agent_completed", node: SECRET, runId: SECRET, attempt: 1 }),
      rules,
    ) as unknown as Record<string, unknown>;
    expect(out.node).toBe(SECRET);
    expect(out.runId).toBe(SECRET);
  });

  test("review_redact_only_a_manager_command_line_is_redacted_as_text", () => {
    const manager = redactRunEvent(
      event({ type: "manager_command", command: `curl -H ${SECRET}` }),
      rules,
    ) as unknown as Record<string, unknown>;
    expect(manager.command).toBe(`curl -H ${REDACTED}`);
    const other = redactRunEvent(
      event({ type: "check_finished", command: `echo ${SECRET}` }),
      rules,
    ) as unknown as Record<string, unknown>;
    expect(other.command).toBe(`echo ${SECRET}`);
  });

  test("review_redact_the_words_an_agent_says_the_person_gave_it", () => {
    const by = { engine: "claude", instruction: `the person said ${SECRET}` };
    const origin = { kind: "manager", agent_instruction: `start with ${SECRET}` };
    const input = event({ type: "human_decided", byAgent: by, origin });
    const out = redactRunEvent(input, rules) as unknown as {
      byAgent: typeof by;
      origin: typeof origin;
    };
    expect(out.byAgent).toEqual({ engine: "claude", instruction: `the person said ${REDACTED}` });
    expect(out.origin).toEqual({ kind: "manager", agent_instruction: `start with ${REDACTED}` });
    // the input is not changed in place
    expect(by.instruction).toContain(SECRET);
    expect(origin.agent_instruction).toContain(SECRET);
  });

  test("review_redact_what_a_code_host_reported_is_redacted_and_its_keys_kept", () => {
    const out = redactRunEvent(
      event({
        type: "work_finished",
        node: "pr",
        result: { url: `https://x/${SECRET}`, checks: [{ name: `ci ${SECRET}`, state: "ok" }] },
      }),
      rules,
    ) as unknown as { result: { url: string; checks: { name: string; state: string }[] } };
    expect(out.result).toEqual({
      url: `https://x/${REDACTED}`,
      checks: [{ name: `ci ${REDACTED}`, state: "ok" }],
    });
  });

  test("review_redact_the_built_in_rules_apply_without_project_rules", () => {
    const token = `ghp_${"a1B2c3D4".repeat(5)}`;
    const out = redactRunEvent(event({ type: "work_finished", reason: `push with ${token}` }), []);
    expect(JSON.stringify(out)).not.toContain(token);
  });
});

describe("review_redact names of an assignment", () => {
  test("review_redact_common_spellings_of_a_secret_name_are_redacted", () => {
    for (const name of [
      "SECRET_KEY",
      "secret-key",
      "authToken",
      "API_KEY",
      "db_password",
      "privateKey",
    ]) {
      const text = `${name}=hunter2hunter2`;
      expect(redactText(text)).not.toContain("hunter2hunter2");
      expect(secretShapeOf(text)).toBe("assignment");
    }
  });

  test("review_redact_fused_secret_names_are_redacted", () => {
    for (const text of [
      "SECRETKEY=hunter2hunter2",
      "AUTHKEY=hunter2hunter2",
      "secretkey: hunter2hunter2",
    ]) {
      expect(redactText(text)).not.toContain("hunter2hunter2");
      expect(secretShapeOf(text)).toBe("assignment");
    }
  });

  test("review_redact_a_fused_name_that_goes_on_into_another_word_is_not_a_secret", () => {
    for (const text of [
      "tokenizer=hunter2hunter2",
      "AUTHORKEY=hunter2hunter2",
      "secretkeyring=abcdefgh",
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  test("review_redact_a_record_field_with_a_fused_secret_name_is_refused", () => {
    for (const name of ["SECRETKEY", "authkey", "accessKey", "signingkey"]) {
      expect(isSecretFieldName(name)).toBe(true);
      expect(() => assertNoSecrets({ [name]: "x" }, "a record")).toThrow(name);
    }
    for (const name of ["tokens", "max_tokens", "token_hash", "keyring"]) {
      expect(isSecretFieldName(name)).toBe(false);
    }
  });
});
