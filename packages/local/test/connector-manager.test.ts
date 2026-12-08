/** TASK-YX58: connectors granted to the node's manager: the registry's manager block, the node's secrets only. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRegistry } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import {
  ConnectorGateway,
  ConnectorStore,
  connectorConfigHash,
  managerConnectorSource,
  NodeSecrets,
  readRegistry,
  setManagerConnectorGrant,
} from "../src";

const SERVER = join(import.meta.dir, "fixtures", "connector", "echo-server.ts");
let base: string;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-conn-mgr-"));
  const store = new ConnectorStore(base);
  await store.put("echo", {
    transport: {
      kind: "stdio",
      command: [process.execPath, SERVER],
      env: { ECHO_TOKEN: "${secret:ECHO_TOKEN}" },
    },
  });
  await new NodeSecrets(base).set("ECHO_TOKEN", {
    value: "tok-manager-12345678",
    by: "local",
    at: 1,
  });
  const { source, scope } = managerConnectorSource(base, process.env);
  const entry = (await store.readCatalog()).connectors.echo;
  if (entry === undefined) throw new Error("no entry");
  const tools = await source.probe("echo", scope, { signal: AbortSignal.timeout(60_000) });
  await store.approve(
    "echo",
    { config: connectorConfigHash(entry), tools },
    { kind: "terminal" },
    new Date(),
  );
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("yx58 the node's manager and its connectors", () => {
  test("yx58_a_manager_block_may_hold_connectors_alone", () => {
    const registry = parseRegistry({
      version: 3,
      manager: { connectors: { echo: { tools: ["echo"] } } },
      projects: [],
    });
    expect(registry.manager).toEqual({ engines: {}, connectors: { echo: { tools: ["echo"] } } });
    expect(registry.managerProblem).toBeUndefined();
  });

  test("yx58_the_manager_reaches_only_what_the_registry_grants", async () => {
    const { source, scope } = managerConnectorSource(base, process.env);
    const o = { signal: AbortSignal.timeout(60_000) };
    expect((await source.facts(["echo"], scope, o))[0]?.grant).toBeUndefined();
    await setManagerConnectorGrant(base, "echo", { tools: ["echo"] });
    expect((await readRegistry(base)).manager?.connectors).toEqual({ echo: { tools: ["echo"] } });
    expect(parse(await readFile(join(base, "projects.yaml"), "utf8")).manager).toEqual({
      connectors: { echo: { tools: ["echo"] } },
    });
    const gateway = new ConnectorGateway({
      source,
      scope,
      granted: async () => ["echo"],
      journalDir: join(base, "connectors", "calls", "manager"),
      session: "m-1",
    });
    try {
      expect((await gateway.tools()).map((t) => t.name)).toEqual(["echo__echo"]);
      expect((await gateway.call("echo__echo", { text: "hi" })).content).toEqual([
        { type: "text", text: "hi" },
      ]);
      await expect(gateway.call("echo__whoami", {})).rejects.toThrow("not available");
    } finally {
      await gateway.close();
    }
    expect(
      await readFile(join(base, "connectors", "calls", "manager", "sessions.jsonl"), "utf8"),
    ).toContain('"session":"m-1"');
    // Taking the grant away leaves no manager block behind.
    await setManagerConnectorGrant(base, "echo", undefined);
    expect((await readRegistry(base)).manager).toBeUndefined();
  });

  test("yx58_a_manager_block_that_cannot_be_read_is_not_written_over", async () => {
    const other = await mkdtemp(join(tmpdir(), "kodel-conn-mgr-bad-"));
    try {
      const { writeFile } = await import("node:fs/promises");
      await writeFile(
        join(other, "projects.yaml"),
        "version: 3\nmanager:\n  engines: 3\nprojects: []\n",
      );
      await expect(setManagerConnectorGrant(other, "echo", {})).rejects.toThrow("fix it first");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});
