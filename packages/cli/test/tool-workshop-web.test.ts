/** TASK-YX58 phase 8c: the node's side of the tool workshop: write, try, and make a connector of your own tools. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminResult } from "../src/web/admin";
import { nodeConnectors } from "../src/web/connectors";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-tw-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};
const port = () =>
  nodeConnectors({
    base,
    env: { ...process.env, KODEL_STATE_DIR: base },
    rootOf: async () => undefined,
  });

describe("yx58 the tool workshop of the window", () => {
  test("yx58_write_try_and_connect_a_tool_from_the_window", async () => {
    const c = port();
    expect(ok(await c.ownTools()).tools).toEqual([]);
    // A new id comes with the files to start from; nothing is written until it is saved.
    const fresh = ok(await c.ownTool("mytools")).tool;
    expect(fresh).toMatchObject({ exists: false, tools: ["hello"], connector: false });
    expect(fresh.folder).toBe(join(base, "plugins", "local", "mytools"));
    const code = fresh.code.replace(
      "({ greeting: `Hello, ${name}!` })",
      '({ greeting: `Hello, ${name}!`, key: (host.env("MY_KEY") ?? "").length })',
    );
    const manifest = fresh.manifest.replace('"env": []', '"env": ["MY_KEY"]');
    const saved = ok(await c.saveOwnTool("mytools", { manifest, code })).tool;
    expect(saved.exists).toBe(true);
    expect(await readFile(join(saved.folder, "plugin.mjs"), "utf8")).toContain("MY_KEY");
    expect(ok(await c.ownTools()).tools.map((t) => t.id)).toEqual(["mytools"]);

    // Tried as the files are, with a test value of its variable.
    const tried = ok(
      await c.tryOwnTool("mytools", {
        tool: "hello",
        args: { name: "Ann" },
        env: { MY_KEY: "abcd" },
      }),
    ).tried;
    expect(tried.ok).toBe(true);
    expect(tried.result?.content).toEqual([
      { type: "text", text: '{"greeting":"Hello, Ann!","key":4}' },
    ]);
    const bad = ok(await c.tryOwnTool("mytools", { tool: "hello", args: {} })).tried;
    expect(bad.ok).toBe(false);
    expect(bad.problem).toContain("do not fit its input");

    // A manifest that cannot be used is kept and said, and cannot become a connector.
    const broken = ok(await c.saveOwnTool("mytools", { manifest: "{", code })).tool;
    expect(broken.problem).toContain("not JSON");
    expect(await c.connectOwnTool("mytools")).toMatchObject({ ok: false });
    ok(await c.saveOwnTool("mytools", { manifest, code }));

    // Made a connector: kind plugin, its folder; not approved until the person approves it.
    const connector = ok(await c.connectOwnTool("mytools")).connector;
    expect(connector.entry.transport).toEqual({ kind: "plugin", from: saved.folder });
    expect(connector.approval).toBeUndefined();
    expect(ok(await c.ownTool("mytools")).tool.connector).toBe(true);
    const probe = ok(await c.probe("mytools")).probe;
    expect(probe.tools.map((t) => t.name)).toEqual(["hello"]);
  });

  test("yx58_a_bad_id_is_refused", async () => {
    expect(await port().ownTool("Bad")).toMatchObject({ ok: false });
    expect(await port().saveOwnTool("../x", { manifest: "{}", code: "" })).toMatchObject({
      ok: false,
    });
  });
});
