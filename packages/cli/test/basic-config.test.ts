import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeBasicConfig } from "../src/init/basic";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-basic-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const random = (size: number) => Buffer.alloc(size, 7);
const config = () => join(dir, ".kodel", "config.yaml");

describe("basic config", () => {
  test("onboard_basic_config_is_what_init_writes", async () => {
    const { runCli } = await import("../src/cli");
    for (const tasks of [false, true]) {
      const project = await mkdtemp(join(dir, "p-"));
      await mkdir(join(project, ".git"));
      expect(await writeBasicConfig(project, { tasks, storage: "home", random })).toEqual({
        created: true,
      });
      const mine = await readFile(join(project, ".kodel", "config.yaml"), "utf8");
      expect(mine).toContain("storage: home\nproject_id: ");
      expect(mine).toContain(`enabled: ${tasks}`);
      // `kodel init` writes the same text, apart from the random suffix of the id.
      const other = await mkdtemp(join(dir, "p-"));
      await mkdir(join(other, ".git"));
      const code = await runCli(
        ["init", "--yes", "--agent", "claude-code", "--no-hooks", ...(tasks ? ["--tasks"] : [])],
        {
          cwd: other,
          out: () => {},
          err: () => {},
          interactive: false,
          environment: { PATH: "" },
          confirm: async () => false,
          select: async () => [],
        },
      );
      expect(code).toBe(0);
      const theirs = await readFile(join(other, ".kodel", "config.yaml"), "utf8");
      const strip = (t: string) => t.replace(/project_id: .*/, "project_id: X");
      expect(strip(theirs)).toBe(strip(mine));
    }
  });

  test("onboard_basic_config_storage_project_writes_no_storage_lines", async () => {
    await writeBasicConfig(dir, { tasks: true, storage: "project" });
    expect(await readFile(config(), "utf8")).toBe(
      "# The Kodel project config. Every key is optional.\nversion: 1\ntasks:\n  enabled: true\n",
    );
  });

  test("onboard_basic_config_same_random_same_text", async () => {
    const a = await mkdtemp(join(dir, "same-"));
    const b = await mkdtemp(join(dir, "same-"));
    await writeBasicConfig(a, { tasks: false, storage: "home", random });
    await writeBasicConfig(b, { tasks: false, storage: "home", random });
    const text = (r: string) => readFile(join(r, ".kodel", "config.yaml"), "utf8");
    const strip = (t: string) => t.replace(/project_id: [a-z0-9.-]+-/, "project_id: ");
    expect(strip(await text(a))).toBe(strip(await text(b)));
  });

  test("onboard_basic_config_never_replaces_an_existing_file", async () => {
    await mkdir(join(dir, ".kodel"));
    await writeFile(config(), "version: 1\n# mine\n");
    expect(await writeBasicConfig(dir, { tasks: true, storage: "home" })).toEqual({
      created: false,
    });
    expect(await readFile(config(), "utf8")).toBe("version: 1\n# mine\n");
  });

  test("onboard_basic_config_exclusive_create_loses_to_a_file_that_appears_in_between", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => writeBasicConfig(dir, { tasks: false, storage: "project" })),
    );
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  test("onboard_basic_config_refuses_links", async () => {
    const elsewhere = await mkdtemp(join(dir, "elsewhere-"));
    const viaDir = await mkdtemp(join(dir, "a-"));
    await symlink(elsewhere, join(viaDir, ".kodel"));
    await expect(writeBasicConfig(viaDir, { tasks: false, storage: "project" })).rejects.toThrow(
      /not a plain folder/,
    );

    const dangling = await mkdtemp(join(dir, "b-"));
    await mkdir(join(dangling, ".kodel"));
    await symlink(join(elsewhere, "gone.yaml"), join(dangling, ".kodel", "config.yaml"));
    await expect(writeBasicConfig(dangling, { tasks: false, storage: "project" })).rejects.toThrow(
      /is a link/,
    );
    expect(await readlink(join(dangling, ".kodel", "config.yaml"))).toBe(
      join(elsewhere, "gone.yaml"),
    );
    await expect(readFile(join(elsewhere, "gone.yaml"))).rejects.toThrow();

    const file = await mkdtemp(join(dir, "c-"));
    await writeFile(join(file, ".kodel"), "x");
    await expect(writeBasicConfig(file, { tasks: false, storage: "project" })).rejects.toThrow();
  });
});
