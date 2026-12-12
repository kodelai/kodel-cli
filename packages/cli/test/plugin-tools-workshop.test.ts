/** TASK-YX58 phase 8b: a plugin of tools from scratch: kodel plugin new --tools, then kodel plugin test --tool. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { runCli } from "../src/cli";

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-ptools-"));
  state = await mkdtemp(join(tmpdir(), "kodel-ptools-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[], extra: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: false,
    environment: {
      KODEL_STATE_DIR: state,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...extra,
    },
    confirm: async () => true,
    select: async () => [],
  });
  return { code, out, err };
}

describe("yx58 writing your own tools", () => {
  test("yx58_new_writes_a_plugin_of_tools_and_test_calls_it_untrusted", async () => {
    // Not a person's command: an agent writes the folder, without a terminal.
    const made = await cli(["plugin", "new", "mytools", "--tools", "--description", "My tools"]);
    expect(made.code, made.err).toBe(0);
    const folder = join(dir, ".kodel", "plugins", "mytools");
    const manifest = parseManifest(await readFile(join(folder, "kodel-plugin.json"), "utf8"));
    expect(manifest.tools?.map((t) => t.name)).toEqual(["hello"]);
    expect(made.out).toContain("kodel plugin test");

    const tried = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      '{"name":"Ann"}',
    ]);
    expect(tried.code, tried.out + tried.err).toBe(0);
    expect(tried.out).toContain('{"greeting":"Hello, Ann!"}');

    // A tool of your own: a variable from --env-file, never from the node's secrets.
    await writeFile(
      join(folder, "kodel-plugin.json"),
      JSON.stringify({
        ...JSON.parse(await readFile(join(folder, "kodel-plugin.json"), "utf8")),
        env: ["MY_TOKEN"],
      }),
    );
    await writeFile(
      join(folder, "plugin.mjs"),
      'export default { setup(host) { host.tools.handle("hello", async ({ name }) => `${name}:${(host.env("MY_TOKEN") ?? "").length}`); } };\n',
    );
    await writeFile(join(dir, "test.env"), "MY_TOKEN=abc\n");
    const withEnv = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      '{"name":"Bo"}',
      "--env-file",
      join(dir, "test.env"),
      "--json",
    ]);
    expect(withEnv.code, withEnv.out + withEnv.err).toBe(0);
    expect(JSON.parse(withEnv.out).result.content).toEqual([{ type: "text", text: "Bo:3" }]);
  });

  test("yx58_test_says_what_is_wrong", async () => {
    await cli(["plugin", "new", "mytools", "--tools"]);
    const folder = join(dir, ".kodel", "plugins", "mytools");
    const noTool = await cli(["plugin", "test", folder, "--tool", "nope"]);
    expect(noTool.code).not.toBe(0);
    expect(noTool.err).toContain('declares no tool "nope"');
    const badArgs = await cli(["plugin", "test", folder, "--tool", "hello", "--args", "{}"]);
    expect(badArgs.code).not.toBe(0);
    expect(badArgs.err).toContain("do not fit its input");
    await writeFile(join(folder, "plugin.mjs"), "export default { setup(host) {} };\n");
    const unhandled = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      '{"name":"x"}',
    ]);
    expect(unhandled.code).not.toBe(0);
    expect(unhandled.err).toContain("does not handle the tools hello");
    // A folder that has files already is not written over.
    const again = await cli(["plugin", "new", "mytools", "--tools"]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("is not empty");
    expect((await cli(["plugin", "new", "Bad", "--tools"])).code).not.toBe(0);
  });
});
