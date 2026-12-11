/**
 * Review 2026-12-11: the secrets of a project and of the node on disk: what a file of another version or shape gives,
 * the limits, a link to the node's sign-in, and two writes at the same time.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { NodeSecrets, VoiceSecrets } from "../src/connectors/store";
import { writeGitHubCredential } from "../src/github-credential";
import { ProjectSecrets, secretNameProblem } from "../src/project-secrets";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-secrev-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const at = { by: "local", at: 1 };

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

const writeRaw = async (s: ProjectSecrets, data: unknown) => {
  await mkdir(join(s.file, ".."), { recursive: true });
  await writeFile(s.file, typeof data === "string" ? data : JSON.stringify(data));
};

describe("review the secrets of a project", () => {
  test("review_secrets_a_file_of_a_newer_version_says_upgrade_and_a_broken_one_cannot_be_read", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await writeRaw(s, { v: 2, secrets: {} });
    const newer = await s.list().catch((e: unknown) => e);
    expect((newer as KodelError).code).toBe("UNSUPPORTED_FORMAT");
    expect((newer as KodelError).message).toContain("upgrade kodel");
    // A write refuses too: a newer file is never written over.
    expect(await codeOf(s.set("A", { value: "x", ...at }))).toBe("UNSUPPORTED_FORMAT");
    expect(JSON.parse(await readFile(s.file, "utf8")).v).toBe(2);
    for (const bad of ["{", "null", { v: 1 }, { v: 1, secrets: null }, { secrets: {} }]) {
      await writeRaw(s, bad);
      expect(await codeOf(s.values())).toBe("UNSUPPORTED_FORMAT");
    }
  });

  test("review_secrets_names_values_and_limits_are_checked_before_anything_is_written", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    for (const name of ["lower", "KODEL_TOKEN", "1ABC", "A-B", ""]) {
      expect(secretNameProblem(name)).toBeDefined();
      expect(await codeOf(s.set(name, { value: "x", ...at }))).toBe("INVALID_ARGUMENTS");
    }
    for (const value of ["", "a\nb", "a\rb", "a\0b", "x".repeat(16 * 1024 + 1)]) {
      expect(await codeOf(s.set("A", { value, ...at }))).toBe("INVALID_ARGUMENTS");
    }
    expect(await codeOf(s.set("A", { value: "v", link: "github", ...at }))).toBe(
      "INVALID_ARGUMENTS",
    );
    expect(await codeOf(s.set("A", { agents: true, ...at }))).toBe("INVALID_ARGUMENTS");
    await expect(stat(s.file)).rejects.toThrow();
    await s.set("A", { value: "x".repeat(16 * 1024), ...at });
    expect(await s.status(["A", "B"])).toEqual({ A: true, B: false });
  });

  test("review_secrets_a_project_keeps_at_most_200_and_a_change_of_one_is_still_allowed", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    const secrets: Record<string, unknown> = {};
    for (let i = 0; i < 200; i++) {
      secrets[`S${i}`] = { value: `v${i}`, set_by: "local", set_at: 1, agents: false };
    }
    await writeRaw(s, { v: 1, secrets });
    expect(await codeOf(s.set("NEW", { value: "x", ...at }))).toBe("INVALID_ARGUMENTS");
    await s.set("S0", { value: "changed", ...at });
    expect((await s.list()).length).toBe(200);
  });

  test("review_secrets_list_never_shows_a_value_and_the_file_is_private", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await s.set("TOKEN", { value: "tok-very-secret-1", agents: true, expires_at: 99, ...at });
    const listed = JSON.stringify(await s.list());
    expect(listed).not.toContain("tok-very-secret-1");
    expect(await s.list()).toEqual([
      { name: "TOKEN", set_by: "local", set_at: 1, expires_at: 99, agents: true },
    ]);
    expect((await stat(s.file)).mode & 0o777).toBe(0o600);
    expect(s.file.startsWith(join(base, "secrets", "projects"))).toBe(true);
    // A project name cannot step out of the secrets folder.
    const odd = new ProjectSecrets(base, "../../etc/x");
    expect(odd.file.startsWith(join(base, "secrets", "projects"))).toBe(true);
    await odd.set("A", { value: "x", ...at });
    expect((await odd.list()).map((x) => x.name)).toEqual(["A"]);
  });

  test("review_secrets_entries_of_another_shape_are_skipped_on_read", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await writeRaw(s, {
      v: 1,
      secrets: {
        GOOD: { value: "g", set_by: "local", set_at: 1, agents: true },
        NO_AT: { value: "x", set_by: "local" },
        NO_VALUE: { set_by: "local", set_at: 1 },
        NULL: null,
      },
    });
    expect((await s.list()).map((x) => x.name)).toEqual(["GOOD"]);
    expect(await s.forAgents()).toEqual({ GOOD: "g" });
  });

  // Bug (review 2026-12-11): an entry `read` skips (of a newer shape) is dropped from disk by the next write; enable with the fix
  test.skip("review_secrets_an_entry_that_cannot_be_read_survives_a_write_of_another", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await writeRaw(s, {
      v: 1,
      secrets: { LATER: { link: "gitlab", set_by: "local", set_at: 1, agents: false } },
    });
    await s.set("OTHER", { value: "x", ...at });
    const raw = JSON.parse(await readFile(s.file, "utf8")) as { secrets: Record<string, unknown> };
    expect(Object.keys(raw.secrets).sort()).toEqual(["LATER", "OTHER"]);
  });

  // Bug (review 2026-12-11): set is read-modify-write without a lock and with one tmp per pid, so concurrent sets lose secrets; enable with the fix
  test.skip("review_secrets_two_sets_at_the_same_time_keep_both", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await s.set("FIRST", { value: "1", ...at });
    const names = ["A", "B", "C", "D", "E"];
    await Promise.all(names.map((n) => s.set(n, { value: n.toLowerCase(), ...at })));
    expect((await s.list()).map((x) => x.name)).toEqual(["A", "B", "C", "D", "E", "FIRST"]);
  });

  test("review_secrets_a_link_follows_the_sign_in_and_never_the_environment", async () => {
    const s = new ProjectSecrets(base, "projects/p");
    await s.set("GH", { link: "github", agents: true, ...at });
    expect(await s.list()).toEqual([
      { name: "GH", link: "github", set_by: "local", set_at: 1, agents: true },
    ]);
    // Signed out: not set, and the node's environment does not stand in for it.
    expect(await s.valuesFor(["GH"], { GH: "from-env" })).toEqual({});
    expect(await s.forAgents()).toEqual({});
    expect(await s.values()).toEqual([]);
    await writeGitHubCredential(base, {
      token: "gho_linked",
      login: "octo",
      scope: "repo",
      set_by: "local",
      set_at: 1,
    });
    expect(await s.valuesFor(["GH", "MISSING"], { MISSING: "env-value" })).toEqual({
      GH: "gho_linked",
      MISSING: "env-value",
    });
    expect(await s.values()).toEqual(["gho_linked"]);
    // A change of `agents` alone keeps the link.
    await s.set("GH", { agents: false, by: "device d1", at: 2 });
    expect((await s.list())[0]).toMatchObject({ link: "github", set_by: "local", agents: false });
  });

  test("review_secrets_node_and_voice_keep_their_own_files_apart_from_projects", async () => {
    const node = new NodeSecrets(base);
    const voice = new VoiceSecrets(base);
    const project = new ProjectSecrets(base, "node");
    await node.set("N", { value: "n", ...at });
    await voice.set("V", { value: "v", ...at });
    expect(node.file).toBe(join(base, "secrets", "node.json"));
    expect(voice.file).toBe(join(base, "secrets", "voice.json"));
    // A project named `node` is not the node.
    expect(await project.list()).toEqual([]);
    expect(await node.status(["N", "V"])).toEqual({ N: true, V: false });
    expect(await voice.status(["N", "V"])).toEqual({ N: false, V: true });
  });
});
