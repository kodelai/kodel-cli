// TASK-WS: the words of the repositories of a project in its settings.
import { describe, expect, test } from "bun:test";
import { repositoriesLead, repositoryNameOf } from "../../ui/src/repositories-model";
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
