/** TASK-YX58: the connectors kodel's server serves: the tools of a run's steps, each call checked, redacted, recorded. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError, type McpServerRef, parseConnectorCall } from "@kodel-ai/pipeline-core";
import {
  ConnectorGateway,
  type ConnectorPlace,
  connectorConfigHash,
  connectorPlace,
  grantConnector,
} from "../src";

const SERVER = join(import.meta.dir, "fixtures", "connector", "echo-server.ts");
const SECRET = "tok-gateway-9f8e7d6c5b";

let state: string;
let root: string;
let place: ConnectorPlace;
let journal: string;

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-gw-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-gw-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  place = await connectorPlace(root, { ...process.env, KODEL_STATE_DIR: state });
  journal = join(state, "journal");
  await place.store.put("echo", {
    transport: {
      kind: "stdio",
      command: [process.execPath, SERVER],
      env: { ECHO_TOKEN: "${secret:ECHO_TOKEN}" },
    },
  });
  await place.projectSecrets.set("ECHO_TOKEN", { value: SECRET, by: "local", at: 1 });
  const entry = (await place.store.readCatalog()).connectors.echo;
  if (entry === undefined) throw new Error("no entry");
  const tools = await place.source.probe("echo", place.scope, {
    signal: AbortSignal.timeout(60_000),
  });
  await place.store.approve(
    "echo",
    { config: connectorConfigHash(entry), tools },
    { kind: "terminal" },
    new Date(),
  );
  await grantConnector(place, "echo", {});
});
afterAll(async () => {
  for (const d of [state, root]) await rm(d, { recursive: true, force: true });
});

/** A run of three steps: `plan` asks for echo's `echo`, `impl` for `whoami` too, `review` for nothing. */
function runOf(open: { slug: string; attempt: number }[]) {
  const steps: { slug: string; refs: McpServerRef[] }[] = [
    { slug: "plan", refs: [{ name: "echo", tools: ["echo"] }] },
    { slug: "impl", refs: [{ name: "echo", tools: ["echo", "whoami"] }] },
    { slug: "review", refs: [] },
  ];
  return { id: "r_0mxyz1234_abcd", steps: async () => steps, open: async () => open };
}

const gatewayOf = (open: { slug: string; attempt: number }[]) =>
  new ConnectorGateway({
    source: place.source,
    scope: place.scope,
    run: runOf(open),
    granted: async () => ["echo"],
    journalDir: journal,
    session: "kw-test",
  });

const records = async () =>
  (await readFile(join(journal, "r_0mxyz1234_abcd.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => parseConnectorCall(JSON.parse(line)));

describe("yx58 the gateway of kodel's server", () => {
  test("yx58_tools_are_the_union_of_the_runs_steps_from_the_approval", async () => {
    const tools = await gatewayOf([]).tools();
    expect(tools.map((t) => t.name)).toEqual(["echo__echo", "echo__whoami"]);
    expect(tools[0]?.description).toContain("[connector echo]");
    expect(tools[0]?.input_schema).toMatchObject({ properties: { text: { type: "string" } } });
  });

  test("yx58_a_call_is_checked_against_the_step_being_worked", async () => {
    const plan = gatewayOf([{ slug: "plan", attempt: 1 }]);
    try {
      expect((await plan.call("echo__echo", { text: "hi" })).content).toEqual([
        { type: "text", text: "hi" },
      ]);
      // `whoami` belongs to impl: refused in plan, naming the step and what it may call.
      const refused = await plan.call("echo__whoami", {}).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(KodelError);
      expect((refused as KodelError).code).toBe("CONNECTOR_NOT_IN_STEP");
      expect((refused as KodelError).message).toContain('step "plan"');
    } finally {
      await plan.close();
    }
    const impl = gatewayOf([{ slug: "impl", attempt: 2 }]);
    try {
      expect((await impl.call("echo__whoami", {})).content).toEqual([
        { type: "text", text: "***" },
      ]);
    } finally {
      await impl.close();
    }
    // No step worked (at a gate, between steps): nothing is reached.
    const idle = gatewayOf([{ slug: "review", attempt: 1 }]);
    await expect(idle.call("echo__echo", { text: "x" })).rejects.toThrow("not available");
    const none = gatewayOf([]);
    await expect(none.call("echo__echo", { text: "x" })).rejects.toThrow("no step of run");
    await Promise.all([idle.close(), none.close()]);
  });

  test("yx58_a_secret_never_reaches_the_agent_or_the_record", async () => {
    const g = gatewayOf([{ slug: "plan", attempt: 1 }]);
    try {
      // The server echoes the token back: the agent gets it redacted.
      const echoed = await g.call("echo__echo", { text: `token=${SECRET}`, api_key: "k-123" });
      expect(JSON.stringify(echoed)).not.toContain(SECRET);
    } finally {
      await g.close();
    }
    const text = await readFile(join(journal, "r_0mxyz1234_abcd.jsonl"), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("k-123");
    const all = await records();
    expect(all.map((r) => [r.tool, r.status, r.node_slug])).toContainEqual([
      "whoami",
      "denied",
      "plan",
    ]);
    expect(all.map((r) => [r.tool, r.status, r.node_slug, r.attempt])).toContainEqual([
      "whoami",
      "ok",
      "impl",
      2,
    ]);
    const last = all[all.length - 1];
    expect(last).toMatchObject({
      connector: "echo",
      tool: "echo",
      status: "ok",
      session: "kw-test",
      run: "r_0mxyz1234_abcd",
    });
    expect(last?.args).toContain('"api_key":"***"');
  });

  test("yx58_a_session_with_no_run_reaches_what_the_project_grants", async () => {
    const g = new ConnectorGateway({
      source: place.source,
      scope: place.scope,
      granted: async () => ["echo"],
    });
    try {
      expect((await g.tools()).map((t) => t.name)).toEqual([
        "echo__echo",
        "echo__whoami",
        "echo__leak_env",
      ]);
      expect((await g.call("echo__echo", { text: "ok" })).content).toEqual([
        { type: "text", text: "ok" },
      ]);
      await expect(g.call("other__x", {})).rejects.toThrow("not available");
    } finally {
      await g.close();
    }
  });
});
