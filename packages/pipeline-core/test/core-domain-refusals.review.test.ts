/**
 * Refusals of the domain that nothing else checked: the files a workspace read never returns, and the task sources of a
 * project's settings (whose a key is decides which source, and which policy, a task falls under).
 */
import { describe, expect, test } from "bun:test";
import { secretPathReason } from "../src";
import { PROJECT_SETTINGS_VERSION, parseProjectSettings } from "../src/node";

describe("review secret paths of a workspace", () => {
  test("review_secret_paths_refuse_nested_and_dot_prefixed_spellings", () => {
    for (const path of [
      "./.env",
      ".//.git/config",
      "a/b/.env.production",
      "deep/x/.ssh/id_ed25519",
      "svc/.aws/credentials",
      "app/.docker/config.json",
      "config/secrets.yaml",
      "certs/server.key",
    ]) {
      expect({ path, refused: secretPathReason(path) !== undefined }).toEqual({
        path,
        refused: true,
      });
    }
    for (const path of ["src/env.ts", "docs/keys.md", "credentials-guide/readme.md", "a.git/x"]) {
      expect({ path, refused: secretPathReason(path) !== undefined }).toEqual({
        path,
        refused: false,
      });
    }
  });

  // Bug (review 2026-12-11): common secret files are missing from SECRET_PATH_GLOBS; enable with the fix
  test.skip("review_secret_paths_refuse_more_credential_files", () => {
    for (const path of [
      ".git-credentials",
      "infra/terraform.tfstate",
      "home/.kube/config",
      "home/.gnupg/private-keys-v1.d/x.key",
      "deploy/prod.env",
      ".dockercfg",
    ]) {
      expect({ path, refused: secretPathReason(path) !== undefined }).toEqual({
        path,
        refused: true,
      });
    }
  });
});

const settings = (sources: unknown[], over: Record<string, unknown> = {}) =>
  parseProjectSettings({ version: PROJECT_SETTINGS_VERSION, tasks: { sources, ...over } });

describe("review task sources of a project's settings", () => {
  test("review_sources_put_the_local_source_first_when_not_listed", () => {
    const parsed = settings([{ kind: "plugin:github", prefix: "GH" }]);
    expect(parsed.tasks.sources.map((s) => s.kind)).toEqual(["local", "plugin:github"]);
    expect(parsed.tasks.default_create).toBe("local");
  });

  test("review_sources_refuse_what_makes_a_key_ambiguous", () => {
    const refusals: [unknown[], RegExp][] = [
      [[{ kind: "local" }, { kind: "local" }], /listed twice/],
      [[{ kind: "local", name: "mine" }], /always "local"/],
      [
        [
          { kind: "plugin:github", prefix: "GH" },
          { kind: "plugin:github", prefix: "GI" },
        ],
        /two sources are named/,
      ],
      [[{ kind: "plugin:github" }], /has no prefix/],
      [
        [
          { kind: "local", prefix: "GH" },
          { kind: "plugin:github", prefix: "GH" },
        ],
        /both have the prefix GH/,
      ],
      [[{ kind: "local", from: "x" }], /from is for a plugin/],
    ];
    for (const [sources, why] of refusals) {
      expect(() => settings(sources)).toThrow(why);
    }
  });

  test("review_sources_refuse_a_default_create_that_cannot_create", () => {
    expect(() =>
      settings([{ kind: "plugin:github", prefix: "GH" }], { default_create: "nope" }),
    ).toThrow(/is not a source/);
    expect(() =>
      settings([{ kind: "plugin:github", prefix: "GH", create: "off" }], {
        default_create: "github",
      }),
    ).toThrow(/create is off/);
  });

  test("review_settings_refuse_a_newer_version_with_upgrade", () => {
    expect(() => parseProjectSettings({ version: PROJECT_SETTINGS_VERSION + 1 })).toThrow(
      /upgrade kodel/,
    );
    expect(() => parseProjectSettings({ tasks: {} })).toThrow(/version: missing/);
  });
});
