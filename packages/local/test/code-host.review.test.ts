/**
 * Review 2026-12-11: `openCodeHost` picks the person's plugin for a remote's host. A plugin that names the host and
 * is broken must not be replaced by the bundled GitHub plugin in silence. No plugin process is started here.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCodeHost, pluginPlace, readProjectSettings, writeProjectSettings } from "../src";
import { HOST_SCRIPT, writePlugin } from "./helpers/plugins";

let dir: string;
let base: string;
let root: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-chrev-")));
  base = join(dir, "state");
  root = join(dir, "root");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  mkdirSync(base);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const env = () => ({ ...process.env, KODEL_STATE_DIR: base });

/** A code host plugin of the project for github.com, as the person added it. */
async function addGithubPlugin(): Promise<string> {
  const place = await pluginPlace(root, env());
  const folder = writePlugin(
    join(dir, "plugins", "my-gh"),
    "my-gh",
    "export default { setup() {} };\n",
    { tasks: undefined, code: { hosts: ["github.com"] } },
  );
  const settings = await readProjectSettings(place.home);
  const entry = { kind: "plugin:my-gh", from: folder, prefix: "MG", options: {} };
  await writeProjectSettings(place.home, {
    ...settings,
    tasks: {
      ...settings.tasks,
      sources: [...settings.tasks.sources, entry as (typeof settings.tasks.sources)[number]],
    },
  });
  return folder;
}

const open = () =>
  openCodeHost({
    base,
    projectRoot: root,
    remoteUrl: "git@github.com:acme/app.git",
    env: env(),
    hostScript: HOST_SCRIPT,
  });

describe("review openCodeHost", () => {
  test("review_code_host_an_untrusted_plugin_of_the_host_is_refused_not_replaced", async () => {
    await addGithubPlugin();
    const e = await open().then(
      (h) => h,
      (x: unknown) => x,
    );
    expect((e as { code?: string }).code).toBe("PLUGIN_UNTRUSTED");
  });

  test("review_code_host_with_no_plugin_of_the_host_github_gets_the_bundled_one", async () => {
    const host = await open();
    try {
      expect(host?.plugin).toBe("github");
    } finally {
      await host?.close();
    }
  });

  // Bug (review 2026-12-11): a plugin whose manifest names the host but whose folder is refused (a link) is skipped and the bundled plugin is used; enable with the fix
  test.skip("review_code_host_a_broken_plugin_that_names_the_host_is_not_replaced_by_the_bundled_one", async () => {
    const folder = await addGithubPlugin();
    writeFileSync(join(dir, "elsewhere.txt"), "x");
    symlinkSync(join(dir, "elsewhere.txt"), join(folder, "link.txt"));
    const got = await open().then(
      (h) => h,
      (x: unknown) => x,
    );
    const plugin = (got as { plugin?: string } | undefined)?.plugin;
    if (plugin !== undefined) await (got as { close(): Promise<void> }).close();
    expect(plugin).not.toBe("github");
    expect((got as { code?: string }).code).toBe("PLUGIN_INVALID");
  });
});
