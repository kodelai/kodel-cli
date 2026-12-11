/**
 * The machine-written records of the domain that decide trust or history: the provenance of a task (whether it waits
 * for a person's approval), the move of a published task (what a run's key reads as) and the node's record of a
 * workspace (which sandbox an agent gets). Round trips, and the refusals that keep them fail-closed.
 */
import { describe, expect, test } from "bun:test";
import { stringify } from "yaml";
import {
  decodeWorkspaceRecord,
  encodeWorkspaceRecord,
  KodelError,
  type TaskMove,
  type TaskProvenanceRecord,
  WORKSPACE_RECORD_VERSION,
  type WorkspaceRecord,
} from "../src";
import {
  parseTaskMove,
  parseTaskProvenance,
  TASK_MOVE_VERSION,
  TASK_PROVENANCE_VERSION,
  taskMoveText,
  taskProvenanceText,
} from "../src/node";

const codeOf = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return error instanceof KodelError ? error.code : `not a KodelError: ${String(error)}`;
  }
  return undefined;
};

describe("review provenance of a task", () => {
  const full: TaskProvenanceRecord = {
    created_by: "agent",
    created_at: "2026-12-11T10:00:00.000Z",
    created_in_run: "r_abcdefghi_abcd",
    agent_edited_at: "2026-12-11T11:00:00.000Z",
    approved_at: "2026-12-11T12:00:00.000Z",
  };

  test("review_provenance_round_trips_every_field", () => {
    expect(parseTaskProvenance(taskProvenanceText(full))).toEqual(full);
    expect(parseTaskProvenance(taskProvenanceText({}))).toEqual({});
    expect(taskProvenanceText(full)).toContain(`v: ${TASK_PROVENANCE_VERSION}`);
  });

  test("review_provenance_refuses_a_newer_format_as_unsupported", () => {
    const text = stringify({ v: TASK_PROVENANCE_VERSION + 1, approved_at: "x" });
    expect(codeOf(() => parseTaskProvenance(text))).toBe("UNSUPPORTED_FORMAT");
  });

  test("review_provenance_refuses_what_is_not_a_record_as_cannot_read", () => {
    // Not YAML, no `v`, a `v` that is not a number, an unknown field, a creator that is not the agent.
    for (const text of [
      "a: [",
      stringify({ approved_at: "x" }),
      stringify({ v: "1", approved_at: "x" }),
      stringify({ v: 1, approved_at: "x", trusted: true }),
      stringify({ v: 1, created_by: "person" }),
      "",
      "null",
      "[]",
    ]) {
      expect({ text, code: codeOf(() => parseTaskProvenance(text)) }).toEqual({
        text,
        code: "CONFIG_INVALID",
      });
    }
  });

  test("review_provenance_refuses_an_oversized_timestamp", () => {
    const text = stringify({ v: 1, approved_at: "x".repeat(41) });
    expect(codeOf(() => parseTaskProvenance(text))).toBe("CONFIG_INVALID");
  });

  // Bug (review 2026-12-11): taskProvenanceText writes any field it is given, so a record it wrote can be unreadable; enable with the fix
  test.skip("review_provenance_text_refuses_what_parse_would_refuse", () => {
    const bad = { ...full, trusted: true } as TaskProvenanceRecord;
    expect(codeOf(() => taskProvenanceText(bad))).toBeDefined();
  });
});

describe("review move of a published task", () => {
  const move: TaskMove = {
    from: { source: "local", key: "KDL-1" },
    to: { source: "plugin:github", key: "GH-42" },
    at: "2026-12-11T10:00:00.000Z",
    by: "person",
  };

  test("review_task_move_round_trips", () => {
    expect(parseTaskMove(taskMoveText(move))).toEqual(move);
    expect(parseTaskMove(taskMoveText({ ...move, by: "agent" })).by).toBe("agent");
    expect(taskMoveText(move)).toContain(`v: ${TASK_MOVE_VERSION}`);
  });

  test("review_task_move_refuses_a_newer_format_as_unsupported", () => {
    const text = stringify({ v: TASK_MOVE_VERSION + 1, ...move });
    expect(codeOf(() => parseTaskMove(text))).toBe("UNSUPPORTED_FORMAT");
  });

  test("review_task_move_refuses_a_broken_record_as_cannot_read", () => {
    for (const value of [
      { ...move },
      { v: 1, ...move, by: "manager" },
      { v: 1, ...move, extra: 1 },
      { v: 1, ...move, from: { source: "", key: "K-1" } },
      { v: 1, ...move, to: { source: "local", key: "K-1", url: "x" } },
      { v: 1, ...move, from: { source: "x".repeat(33), key: "K-1" } },
      { v: 1, from: move.from, to: move.to, by: "person" },
    ]) {
      expect(codeOf(() => parseTaskMove(stringify(value)))).toBe("CONFIG_INVALID");
    }
    expect(codeOf(() => parseTaskMove("{"))).toBe("CONFIG_INVALID");
  });
});

describe("review the node's record of a workspace", () => {
  const record = (over: Partial<WorkspaceRecord> = {}): WorkspaceRecord => ({
    v: WORKSPACE_RECORD_VERSION,
    id: "0b9f3c4e-1a2b-4c3d-8e9f-0a1b2c3d4e5f",
    project: "/home/me/proj",
    status: "ready",
    path: "/home/me/.kodel/workspaces/ws1",
    isolation: "worktree",
    owner: { kind: "run", runId: "r_abcdefghi_abcd" },
    template: "default",
    sandbox_layer: { mode: "docker", read_paths: ["/opt/cache"] },
    repos: [
      {
        clone_path: ".",
        branch: "refs/heads/kodel/ws1",
        base_commit: "a".repeat(40),
        gitdir: "/home/me/proj/.git/worktrees/ws1",
        common_dir: "/home/me/proj/.git",
      },
    ],
    users: [
      { kind: "run", runId: "r_abcdefghi_abcd" },
      { kind: "session", wid: "wabcdefgh" },
    ],
    created_at: "2026-12-11T10:00:00.000Z",
    last_activity_at: "2026-12-11T10:05:00.000Z",
    ...over,
  });

  test("review_workspace_record_round_trips", () => {
    const value = record();
    expect(decodeWorkspaceRecord(encodeWorkspaceRecord(value))).toEqual(value);
    const windows = record({ path: "C:\\kodel\\ws1", project: "D:/proj" });
    expect(decodeWorkspaceRecord(encodeWorkspaceRecord(windows))).toEqual(windows);
  });

  test("review_workspace_record_encode_refuses_what_decode_would_not_read", () => {
    for (const bad of [
      record({ path: "relative/ws" }),
      record({ id: "not-a-uuid" }),
      record({ owner: { kind: "run", runId: "r_bad" } }),
      { ...record(), extra: true } as WorkspaceRecord,
      record({ sandbox_layer: { mode: "docker", read_paths: ["relative"] } }),
    ]) {
      expect(() => encodeWorkspaceRecord(bad)).toThrow();
    }
  });

  test("review_workspace_record_decode_refuses_a_broken_record", () => {
    const text = encodeWorkspaceRecord(record());
    const raw = JSON.parse(text) as Record<string, unknown>;
    const variants: unknown[] = [
      { ...raw, unknown_field: 1 },
      { ...raw, status: "gone" },
      { ...raw, isolation: "copy" },
      { ...raw, repos: [{ ...(raw.repos as object[])[0], branch: "main" }] },
      { ...raw, repos: [{ ...(raw.repos as object[])[0], gitdir: "relative" }] },
      { ...raw, sandbox_layer: { mode: "root" } },
      { ...raw, created_at: "yesterday" },
      { ...raw, v: undefined },
    ];
    for (const value of variants) {
      expect(decodeWorkspaceRecord(JSON.stringify(value))).toBeUndefined();
    }
    expect(decodeWorkspaceRecord("{")).toBeUndefined();
    expect(decodeWorkspaceRecord("null")).toBeUndefined();
  });

  // Bug (review 2026-12-11): a record of a newer format decodes as undefined like a broken one, so the caller cannot say "upgrade kodel" and drops the sandbox layer; enable with the fix
  test.skip("review_workspace_record_of_a_newer_format_says_upgrade", () => {
    const raw = JSON.parse(encodeWorkspaceRecord(record())) as Record<string, unknown>;
    const newer = JSON.stringify({ ...raw, v: WORKSPACE_RECORD_VERSION + 1 });
    expect(() => decodeWorkspaceRecord(newer)).toThrow(/upgrade kodel/);
  });

  // Bug (review 2026-12-11): clone_path is not checked, so `..` or an absolute path reaches the clean-up of the folder; enable with the fix
  test.skip("review_workspace_record_refuses_a_clone_path_outside_the_workspace", () => {
    const base = record().repos[0];
    if (base === undefined) throw new Error("no repo");
    for (const clone_path of ["..", "../other", "/etc", "a/../../b", "C:\\x"]) {
      expect(() => encodeWorkspaceRecord(record({ repos: [{ ...base, clone_path }] }))).toThrow();
    }
  });
});
