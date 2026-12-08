/** TASK-YX58 phase 8: a plugin's tools surface served as a connector: the person's own tools. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import { type ConnectorPlace, connectorPlace, grantConnector, hashTree, PluginStore } from "../src";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");
let state: string;
let root: string;
let folder: string;
let place: ConnectorPlace;
const o = () => ({ signal: AbortSignal.timeout(60_000) });

beforeAll(async () => {
  state = realpathSync(mkdtempSync(join(tmpdir(), "kodel-cplug-state-")));
  root = realpathSync(mkdtempSync(join(tmpdir(), "kodel-cplug-root-")));
  folder = join(realpathSync(mkdtempSync(join(tmpdir(), "kodel-cplug-src-"))), "mytools");
  mkdirSync(join(root, ".kodel"), { recursive: true });
  cpSync(FIXTURE, folder, { recursive: true });
  place = await connectorPlace(root, { ...process.env, KODEL_STATE_DIR: state });
});
afterAll(() => {
  for (const d of [state, root, join(folder, "..")]) rmSync(d, { recursive: true, force: true });
});

const approve = async (id: string) => {
  const entry = (await place.store.readCatalog()).connectors[id];
  if (entry === undefined) throw new Error("no entry");
  const tools = await place.source.probe(id, place.scope, o());
  await place.store.approve(
    id,
    { config: await place.store.configHash(id, entry), tools },
    { kind: "terminal" },
    new Date(),
  );
  return tools;
};

describe("yx58 own tools: a plugin as a connector", () => {
  test("yx58_a_manifest_declares_tools_with_their_input", () => {
    const m = parseManifest(
      JSON.stringify({
        id: "t1",
        version: "1",
        api: 1,
        entry: "p.mjs",
        tools: [{ name: "go", description: "Go.", input: { type: "object", properties: {} } }],
      }),
    );
    expect(m.tools?.[0]?.name).toBe("go");
    const bad = (tools: unknown) => () =>
      parseManifest(JSON.stringify({ id: "t1", version: "1", api: 1, entry: "p.mjs", tools }));
    expect(bad([])).toThrow("at least one tool");
    expect(
      bad([{ name: "Go", description: "x", input: { type: "object", properties: {} } }]),
    ).toThrow("lowercase");
    expect(bad([{ name: "go", description: "x", input: { type: "string" } }])).toThrow("input");
    expect(
      bad([{ name: "go", description: "x", input: { type: "object", properties: {} }, run: 1 }]),
    ).toThrow("not a key of a tool");
  });

  test("yx58_its_tools_are_listed_from_the_manifest_and_called_in_its_process", async () => {
    await place.store.put("mytools", {
      transport: { kind: "plugin", from: folder, options: { greeting: "Hi" } },
    });
    await place.projectSecrets.set("MYTOOLS_TOKEN", { value: "abcdefghij", by: "local", at: 1 });
    const tools = await approve("mytools");
    expect(tools.map((t) => [t.name, t.read_only === true])).toEqual([
      ["add", true],
      ["greet", false],
      ["fail", false],
    ]);
    await grantConnector(place, "mytools", {});
    // The approved code is kept as it was seen: that copy is what runs.
    const tree = (await place.store.readApproval("mytools"))?.config;
    expect(tree).toMatch(/^[0-9a-f]{64}$/);
    const channel = await place.source.open("mytools", place.scope, o());
    try {
      expect((await channel.call("add", { a: 2, b: 3 }, o())).content).toEqual([
        { type: "text", text: '{"sum":5}' },
      ]);
      expect((await channel.call("greet", { name: "Ann" }, o())).content).toEqual([
        { type: "text", text: "Hi, Ann (10)" },
      ]);
      const failed = await channel.call("fail", {}, o());
      expect(failed.isError).toBe(true);
      expect(JSON.stringify(failed.content)).toContain("this tool always fails");
    } finally {
      await channel.close();
    }
  });

  test("yx58_a_changed_file_of_the_plugin_needs_a_new_approval", async () => {
    const [before] = await place.source.facts(["mytools"], place.scope, o());
    expect(before?.state).toBe("ready");
    writeFileSync(join(folder, "plugin.mjs"), "export default { setup() {} };\n");
    const [after] = await place.source.facts(["mytools"], place.scope, o());
    expect(after?.state).toBe("untrusted");
    await expect(place.source.open("mytools", place.scope, o())).rejects.toThrow("approves it");
    // The copy the person approved is still there, as it was: the code of the fixture, not the change.
    const approved = await hashTree(FIXTURE, "mytools");
    const copy = new PluginStore(state).verifiedDir(approved.hash);
    expect(existsSync(copy)).toBe(true);
    expect((await hashTree(copy, "mytools")).hash).toBe(approved.hash);
  });

  test("yx58_a_plugin_without_tools_is_not_a_connector", async () => {
    const other = join(folder, "..", "tracker");
    mkdirSync(other, { recursive: true });
    writeFileSync(
      join(other, "kodel-plugin.json"),
      JSON.stringify({
        id: "tracker",
        version: "1",
        api: 1,
        entry: "p.mjs",
        code: { hosts: ["git.example.com"] },
      }),
    );
    writeFileSync(join(other, "p.mjs"), "export default { setup() {} };\n");
    await place.store.put("tracker", { transport: { kind: "plugin", from: other } });
    await expect(place.source.probe("tracker", place.scope, o())).rejects.toThrow(
      "declares no tools",
    );
  });
});
