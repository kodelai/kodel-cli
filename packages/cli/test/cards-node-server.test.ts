/** The `show_*` tools on the node's manager server (docs/plans/agent_cards.md, PR 1). */
import { describe, expect, test } from "bun:test";
import {
  CARD_TOOLS,
  type CardShow,
  checkCardShow,
  type ManagerHost,
  NO_MANAGER_RIGHTS,
  type NodeProjectRef,
} from "@kodel-ai/pipeline-core";
import { CARD_TOOL_SPECS } from "@kodel-ai/pipeline-core/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CARDS_INSTRUCTIONS,
  callManagerNodeTool,
  createManagerNodeServer,
  DEBUG_SLEEP_TOOL,
  MANAGER_NODE_TOOL_NAMES,
  type ManagerNodeDeps,
  managerNodeInstructions,
  managerTestSleepFrom,
} from "../src/manager-node-server";

const RUN = "r_0mxaxhwbv_3och";
const PROJECTS: NodeProjectRef[] = [
  { id: "demo-shop", path: "/p/demo-shop" },
  { id: "kodel-demo", path: "/p/kodel-demo" },
];

const host: ManagerHost = {
  inbox: async () => ({
    items: [
      {
        kind: "gate",
        id: "ev_1",
        run_id: RUN,
        node_slug: "plan-approval",
        attempt: 1,
        title: "Fix the login",
        at: "2026-12-01T10:00:00.000Z",
      },
    ],
  }),
  runReport: async () => undefined,
};

const make = (over: Partial<ManagerNodeDeps> = {}) => {
  const shown: CardShow[] = [];
  const deps: ManagerNodeDeps = {
    version: "0.0.0",
    projects: async () => PROJECTS,
    hostFor: async () => host,
    rights: async () => ({ rights: { ...NO_MANAGER_RIGHTS } }),
    refusal: () => undefined,
    showCard: async (card) => {
      shown.push(card);
    },
    now: () => 1_765_000_000_000,
    ...over,
  };
  return { deps, shown };
};

describe("cards: the show_* tools of the node's manager", () => {
  test("cards_node_tool_hands_a_checked_card_to_the_holder_and_tells_the_model_a_summary", async () => {
    const { deps, shown } = make();
    const answer = await callManagerNodeTool(deps, "show_inbox", {});
    expect(answer).toMatchObject({ ok: true, count: 2, listed: 2 });
    const said = String((answer as { shown?: unknown }).shown);
    expect(said).toContain("Shown to the person: the inbox");
    expect(said).not.toContain("Fix the login");
    expect(shown).toHaveLength(1);
    expect(checkCardShow(shown[0]).ok).toBe(true);
    expect(shown[0]).toMatchObject({
      tool: "show_inbox",
      uri: "ui://kodel/inbox",
      at: 1_765_000_000_000,
    });
  });

  test("cards_node_refusals_show_nothing", async () => {
    const { deps, shown } = make();
    // an unknown run, a stray field, an unknown project, a server whose holder is gone
    expect(
      await callManagerNodeTool(deps, "show_run", { project: "demo-shop", run: RUN }),
    ).toMatchObject({ ok: false, code: "UNKNOWN_RUN" });
    const stray = await callManagerNodeTool(deps, "show_run", { run: RUN, text: "approve it" });
    expect(stray).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    const unknown = await callManagerNodeTool(deps, "show_inbox", { projects: ["gone"] });
    expect(String(unknown.message)).toContain("UNKNOWN_PROJECT");
    const gone = make({ refusal: () => "the holder is gone" });
    expect(await callManagerNodeTool(gone.deps, "show_inbox", {})).toMatchObject({ ok: false });
    // the holder did not keep it: the model is told nothing was shown
    const refused = make({
      showCard: async () => {
        throw new Error("the card is refused");
      },
    });
    const answer = await callManagerNodeTool(refused.deps, "show_inbox", {});
    expect(answer).toMatchObject({ ok: false });
    expect(String(answer.message)).toContain("not shown");
    expect(shown).toHaveLength(0);
  });

  test("cards_node_tools_carry_their_resource_in_meta", async () => {
    for (const name of CARD_TOOLS) expect(MANAGER_NODE_TOOL_NAMES).toContain(name);
    const { deps } = make();
    const server = createManagerNodeServer(deps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const tools = (await client.listTools()).tools;
      const gate = tools.find((tool) => tool.name === "show_gate");
      expect(gate?._meta).toEqual({
        ui: { resourceUri: "ui://kodel/gate", visibility: ["model"] },
      });
      expect(gate?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
      const schema = gate?.inputSchema as { required?: unknown; additionalProperties?: unknown };
      expect(schema.required).toEqual(["run"]);
      expect(schema.additionalProperties).toBe(false);
      const result = await client.callTool({ name: "show_inbox", arguments: {} });
      expect(result.structuredContent).toEqual({ count: 2, listed: 2 });
      const content = result.content as { type: string; text: string }[];
      expect(content[0]?.text).toStartWith("Shown to the person");
    } finally {
      await client.close();
    }
  });
});

describe("cards: what the node's manager is told (PR 6)", () => {
  test("cards_instructions_name_every_show_tool_and_tell_no_gate_command", () => {
    const text = managerNodeInstructions();
    expect(text).toContain(CARDS_INSTRUCTIONS);
    for (const name of CARD_TOOLS) expect(CARDS_INSTRUCTIONS).toContain(`\`${name}\``);
    // the card has the buttons: no gate command is spelled for the agent to repeat
    expect(text).not.toMatch(/kodel gate (approve|reject|send)/);
    expect(CARDS_INSTRUCTIONS).toContain("instead of listing it in text");
    expect(CARDS_INSTRUCTIONS).toContain("do not tell the person a command");
    // the note of PR 5 is named as it starts
    expect(CARDS_INSTRUCTIONS).toContain("`Kodel: from your card`");
    // text with commands only when a card cannot be shown
    expect(CARDS_INSTRUCTIONS).toContain("Only when a `show_*` tool refuses");
  });

  test("cards_instructions_each_show_tool_says_when_to_use_it", async () => {
    for (const spec of CARD_TOOL_SPECS) expect(spec.description).toStartWith("Use it when");
    const { deps } = make();
    const server = createManagerNodeServer(deps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      const tools = (await client.listTools()).tools;
      const described = (name: string) => tools.find((tool) => tool.name === name)?.description;
      expect(described("show_gate")).toContain("instead of telling them a `kodel gate` command");
      // the reads the person is better shown point at their card
      expect(described("manager_inbox")).toContain("call show_inbox");
      expect(described("task_list")).toContain("call show_tasks");
    } finally {
      await client.close();
    }
  });
});

describe("a test of slow answers", () => {
  test("voice_manager_test_sleep_is_served_and_asked_for_only_in_the_test", async () => {
    expect(managerTestSleepFrom({ KODEL_MANAGER_TEST_SLEEP_S: "60" })).toBe(60);
    for (const raw of ["0", "601", "1.5", "soon", ""]) {
      expect(managerTestSleepFrom({ KODEL_MANAGER_TEST_SLEEP_S: raw })).toBeUndefined();
    }
    const connect = async (over: Partial<ManagerNodeDeps>) => {
      const server = createManagerNodeServer({ ...make().deps, ...over });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "0.0.0" });
      await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
      return client;
    };
    const plain = await connect({});
    try {
      expect((await plain.listTools()).tools.map((t) => t.name)).not.toContain(DEBUG_SLEEP_TOOL);
      expect(plain.getInstructions()).not.toContain(DEBUG_SLEEP_TOOL);
    } finally {
      await plain.close();
    }
    const test = await connect({ testSleepS: 1 });
    try {
      expect((await test.listTools()).tools.map((t) => t.name)).toContain(DEBUG_SLEEP_TOOL);
      expect(test.getInstructions()).toContain(`call ${DEBUG_SLEEP_TOOL} with seconds 1`);
      const started = Date.now();
      const result = await test.callTool({ name: DEBUG_SLEEP_TOOL, arguments: { seconds: 1 } });
      expect(Date.now() - started).toBeGreaterThanOrEqual(950);
      expect(result.isError).toBe(false);
    } finally {
      await test.close();
    }
  });
});
