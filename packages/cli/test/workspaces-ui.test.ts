// TASK-WS: the words and state of a workspace's card in the project's settings.
import { describe, expect, test } from "bun:test";
import type { WorkspaceItemView } from "@kodel-ai/node-client";
import { PROJECT_SECTIONS, projectSection } from "../../ui/src/settings-menu";
import {
  removeBlocked,
  userWords,
  workspaceBadge,
  workspaceFacts,
  workspaceName,
  workspacesLead,
} from "../../ui/src/workspaces-model";

const base: WorkspaceItemView = {
  id: "3f2a9c1e-5b7d-4e2a-9c1e-5b7d4e2a9c1e",
  status: "ready",
  path: "/Users/me/Code/app/.kodel/worktrees/r_0my3k2abc_7f1q",
  owner: "run:r_0my3k2abc_7f1q",
  task: "KDL-7K3Q",
  branch: "kodel/r_0my3k2abc_7f1q",
  created_at: "2026-12-08T10:00:00.000Z",
  last_activity_at: "2026-12-08T10:00:00.000Z",
  in_use_by: [],
};

describe("TASK-WS a workspace's card", () => {
  test("tws_card_says_the_state_in_the_persons_words", () => {
    expect(workspaceBadge(base)).toEqual({ text: "Free", tone: "ok" });
    expect(workspaceBadge({ ...base, in_use_by: ["session:wk3f9a2bc"] })).toEqual({
      text: "In use",
      tone: "ok",
    });
    expect(workspaceBadge({ ...base, status: "failed" }).tone).toBe("bad");
    expect(workspaceBadge({ ...base, status: "preparing" }).text).toBe("Preparing");
    expect(workspaceName(base)).toBe("Task KDL-7K3Q");
    const { task: _t, ...noTask } = base;
    expect(workspaceName(noTask)).toBe("Workspace of run r_0my3k2abc_7f1q");
    expect(userWords("session:wk3f9a2bc")).toBe("session wk3f9a2bc");
  });

  test("tws_card_shows_the_facts_and_why_removal_waits", () => {
    const now = Date.parse(base.last_activity_at) + 4 * 60_000;
    const facts = Object.fromEntries(workspaceFacts(base, now));
    expect(facts).toMatchObject({
      "Made for": "run r_0my3k2abc_7f1q",
      Branch: "kodel/r_0my3k2abc_7f1q",
      Template: "none",
      Folder: "~/Code/app/.kodel/worktrees/r_0my3k2abc_7f1q",
      "Last used": "4 min",
    });
    expect(facts["Working there"]).toBeUndefined();
    expect(removeBlocked(base)).toBeUndefined();
    const busy = { ...base, in_use_by: ["run:r_0my3k2abc_7f1q", "session:wk3f9a2bc"] };
    expect(removeBlocked(busy)).toBe("run r_0my3k2abc_7f1q, session wk3f9a2bc still work there.");
    expect(Object.fromEntries(workspaceFacts(busy, now))["Working there"]).toBe(
      "run r_0my3k2abc_7f1q, session wk3f9a2bc",
    );
    expect(workspacesLead([base, busy])).toContain("2 workspaces, 1 in use");
    expect(workspacesLead([])).toBe("");
  });

  test("tws_the_settings_have_a_workspaces_section", () => {
    expect(PROJECT_SECTIONS.map((s) => s.id)).toContain("workspaces");
    expect(projectSection("workspaces")).toBe("workspaces");
  });
});
