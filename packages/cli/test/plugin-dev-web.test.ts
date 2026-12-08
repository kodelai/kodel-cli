/** TASK-YX58: the node's side of `/v1/node/plugins/dev…`: start, check, accept as a device, versions, restore. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { devPaths } from "@kodel-ai/local";
import type { AdminResult } from "../src/web/admin";
import { nodePluginDev } from "../src/web/plugin-dev";

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-pdweb-"));
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};
const port = () =>
  nodePluginDev({
    base,
    sessions: {
      of: async () => {
        throw new Error("no session in this test");
      },
    },
  });
const device = { kind: "device", device: "d_phone" } as const;

describe("TASK-YX58 the plugins developed on the node, from the window", () => {
  test("yx58_start_check_accept_as_a_device_and_go_back_from_the_window", async () => {
    const p = port();
    expect(ok(await p.list()).plugins).toEqual([]);
    expect(ok(await p.create({ id: "weather" })).plugin).toMatchObject({
      id: "weather",
      changed: 3,
    });
    expect(await p.create({ id: "weather" })).toMatchObject({ ok: false, status: 400 });
    expect(await p.check("nope")).toMatchObject({ ok: false, status: 404 });

    const first = ok(await p.check("weather")).check;
    expect(first.next).toBe(1);
    expect(first.tools).toEqual(["hello"]);
    expect(first.summary.surfaces).toContain("tools");
    const v1 = ok(await p.accept("weather", { shown: first.tree, note: "first" }, device)).version;
    expect(v1).toMatchObject({ version: 1, ref: "plugin:weather@v1", by: "device d_phone" });

    // The folder changes after it was shown: the acceptance of what was shown is refused.
    const code = join(devPaths(base, "weather").work, "plugin.mjs");
    const shown = ok(await p.check("weather")).check.tree;
    await writeFile(code, `${await readFile(code, "utf8")}// two\n`);
    expect(await p.accept("weather", { shown }, device)).toMatchObject({
      ok: false,
      status: 409,
      code: "changed_since_shown",
    });
    const second = ok(await p.check("weather")).check;
    expect(second.changes).toEqual([{ status: "M", path: "plugin.mjs" }]);
    expect(second.diff).toContain("+// two");
    ok(await p.accept("weather", { shown: second.tree }, device));
    expect(ok(await p.versions("weather")).versions.map((v) => v.version)).toEqual([1, 2]);
    expect(ok(await p.list()).plugins).toEqual([{ id: "weather", last: 2, changed: 0 }]);

    ok(await p.restore("weather", 1));
    expect(await readFile(code, "utf8")).not.toContain("// two");
    expect(await p.restore("weather", 9)).toMatchObject({ ok: false, status: 409 });
  });
});
