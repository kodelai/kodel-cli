// TASK-WS: the words of the repositories of a project in its settings.
import { describe, expect, test } from "bun:test";
import {
  branchProblem,
  repositoriesLead,
  repositoryNameOf,
  syncIntervalProblem,
} from "../../ui/src/repositories-model";
import { PROJECT_SECTIONS } from "../../ui/src/settings-menu";

describe("TASK-WS the repositories section", () => {
  test("tws_a_repository_is_named_from_its_address", () => {
    expect(repositoryNameOf("git@github.com:acme/web-app.git")).toBe("web-app");
    expect(repositoryNameOf("https://github.com/acme/API.git/")).toBe("api");
    expect(repositoryNameOf("https://example.com/a/b/My Repo?x=1")).toBe("my-repo");
    expect(repositoryNameOf("")).toBe("");
  });

  test("tws_the_lead_says_what_several_repositories_change", () => {
    const one = [{ name: "shop", default_branch: "main", primary: true }];
    expect(repositoriesLead(one)).toContain("worktrees");
    expect(
      repositoriesLead([...one, { name: "api", default_branch: "main", primary: false }]),
    ).toContain("2 repositories");
    expect(PROJECT_SECTIONS.map((s) => s.id)).toContain("repositories");
  });
});

describe("keeping the checkout up to date", () => {
  test("sync_interval_is_a_whole_number_of_seconds_from_ten_to_a_day", () => {
    expect(syncIntervalProblem("60")).toBeUndefined();
    expect(syncIntervalProblem(" 10 ")).toBeUndefined();
    expect(syncIntervalProblem("86400")).toBeUndefined();
    expect(syncIntervalProblem("9")).toContain("10 seconds");
    expect(syncIntervalProblem("86401")).toContain("a day");
    for (const bad of ["", "1.5", "-60", "1m"]) expect(syncIntervalProblem(bad)).toContain("whole");
  });
});

describe("the branch work starts from", () => {
  test("branch_a_name_git_takes_is_saved_and_another_is_explained", () => {
    for (const ok of ["main", "alpha", "release/1.2", "feature_x-y.z"]) {
      expect(branchProblem(ok)).toBeUndefined();
    }
    expect(branchProblem(" ")).toContain("Name the branch");
    for (const bad of ["-x", "a..b", "a b", "a;b"]) expect(branchProblem(bad)).toContain("letters");
  });
});
