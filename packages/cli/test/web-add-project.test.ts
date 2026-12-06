import { describe, expect, test } from "bun:test";
import { repositoryName as cloneName } from "@kodel-ai/node-client";
import { preparationOf } from "../../ui/src/add-project-model";
import { sendsOn } from "../../ui/src/prompt-keys";

describe("the prompt's keys", () => {
  test("enter sends, shift+enter is a new line, a composing input method keeps its enter", () => {
    expect(sendsOn({ key: "Enter", shiftKey: false, isComposing: false })).toBe(true);
    expect(sendsOn({ key: "Enter", shiftKey: true, isComposing: false })).toBe(false);
    expect(sendsOn({ key: "Enter", shiftKey: false, isComposing: true })).toBe(false);
    expect(sendsOn({ key: "a", shiftKey: false, isComposing: false })).toBe(false);
  });
});

describe("adding a project", () => {
  test("a clone's folder is named from the address, as git names it", () => {
    expect(cloneName("https://github.com/owner/repo.git")).toBe("repo");
    expect(cloneName("git@github.com:owner/my-app.git ")).toBe("my-app");
    expect(cloneName("https://gitlab.com/group/sub/app/")).toBe("app");
    expect(cloneName("")).toBe("");
  });

  test("what the node will do to the folder is said before it adds it", () => {
    const base = { path: "/p", root: "/p", git: false, kodel: false, pipelines: [] };
    expect(preparationOf({ ...base, init: { git: true, kodel: true } })).toEqual([
      "make it a git repository (git init)",
      "write a basic .kodel/config.yaml",
    ]);
    expect(
      preparationOf({ ...base, git: true, kodel: true, init: { git: false, kodel: false } }),
    ).toEqual([]);
  });
});
