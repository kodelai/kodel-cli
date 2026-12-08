/**
 * TASK-YX58: `kodel plugin dev new|ls|restore`, `plugin diff`, `plugin accept`, `plugin versions`: a plugin developed on
 * the node, from its working folder to a version a connector serves by name.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devPaths } from "@kodel-ai/local";
import { runCli } from "../src/cli";

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-pdevc-"));
  state = await mkdtemp(join(tmpdir(), "kodel-pdevc-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[], o: { interactive?: boolean; answers?: boolean[] } = {}) {
  let out = "";
  let err = "";
  const answers = [...(o.answers ?? [])];
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: o.interactive ?? false,
    environment: {
      KODEL_STATE_DIR: state,
      KODEL_SANDBOX: "none",
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
    },
    confirm: async () => answers.shift() ?? true,
    select: async () => [],
  });
  return { code, out, err };
}

describe("yx58 kodel plugin dev and accept", () => {
  test("yx58_starting_accepting_and_restoring_are_the_persons_diff_and_versions_are_the_agents", async () => {
    // Without a terminal (an agent), the person's commands refuse.
    expect((await cli(["plugin", "dev", "new", "weather"])).code).not.toBe(0);
    const made = await cli(["plugin", "dev", "new", "weather"], { interactive: true });
    expect(made.code, made.err).toBe(0);
    const work = devPaths(state, "weather").work;
    expect(made.out).toContain(work);

    const ls = await cli(["plugin", "dev", "ls"]);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toContain("weather  no version yet  3 files changed");

    const diff = await cli(["plugin", "diff", "weather"]);
    expect(diff.code, diff.err).toBe(0);
    expect(diff.out).toContain("first version: v1");
    expect(diff.out).toContain("A plugin.mjs");

    expect((await cli(["plugin", "accept", "weather"])).code).not.toBe(0);
    const no = await cli(["plugin", "accept", "weather"], { interactive: true, answers: [false] });
    expect(no.code).not.toBe(0);
    expect((await cli(["plugin", "versions", "weather"])).out).toContain("no accepted version");
    const yes = await cli(["plugin", "accept", "weather", "--note", "first"], {
      interactive: true,
    });
    expect(yes.code, yes.err).toBe(0);
    expect(yes.out).toContain("plugin:weather@v1");

    const code = join(work, "plugin.mjs");
    await writeFile(code, `${await readFile(code, "utf8")}// two\n`);
    expect((await cli(["plugin", "dev", "ls"])).out).toContain("v1  1 file changed");
    const second = await cli(["plugin", "accept", "weather"], { interactive: true });
    expect(second.code, second.err).toBe(0);
    const versions = await cli(["plugin", "versions", "weather"]);
    expect(versions.out).toContain("plugin:weather@v1  first");
    expect(versions.out).toContain("plugin:weather@v2");

    expect((await cli(["plugin", "dev", "restore", "weather", "--to", "v1"])).code).not.toBe(0);
    const back = await cli(["plugin", "dev", "restore", "weather", "--to", "v1"], {
      interactive: true,
    });
    expect(back.code, back.err).toBe(0);
    expect(await readFile(code, "utf8")).not.toContain("// two");
  });

  test("yx58_a_connector_serves_an_accepted_version_by_name", async () => {
    await cli(["plugin", "dev", "new", "weather"], { interactive: true });
    await cli(["plugin", "accept", "weather"], { interactive: true });
    const add = await cli(["connector", "add", "weather", "--plugin", "plugin:weather@v1"], {
      interactive: true,
    });
    expect(add.code, add.err).toBe(0);
    const approve = await cli(["connector", "approve", "weather"], { interactive: true });
    expect(approve.code, approve.err).toBe(0);
    expect(approve.out).toContain("hello");
    expect(approve.out).toContain("plugin:weather@v1");
    await cli(["connector", "add", "nope", "--plugin", "plugin:weather@v9"], { interactive: true });
    const missing = await cli(["connector", "approve", "nope"], { interactive: true });
    expect(missing.code).not.toBe(0);
    expect(missing.out + missing.err).toContain("never accepted");
  });
});
