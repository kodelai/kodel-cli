/** TASK-YX58: the node's catalog of connectors, the person's approval, a project's grants and the local source. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateConnectorAccess, KodelError } from "@kodel-ai/pipeline-core";
import {
  type ConnectorPlace,
  connectorConfigHash,
  connectorPlace,
  connectorStatuses,
  grantConnector,
  readProjectSettings,
  revokeConnector,
} from "../src";

const SERVER = join(import.meta.dir, "fixtures", "connector", "echo-server.ts");
const SERVER_ENV = [
  "ECHO_TOKEN",
  "PATH",
  "HOME",
  "LANG",
  "TMPDIR",
  "LOGNAME",
  "SHELL",
  "TERM",
  "USER",
];
const o = () => ({ signal: AbortSignal.timeout(60_000) });

let state: string;
let root: string;
let place: ConnectorPlace;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });

beforeAll(async () => {
  state = await mkdtemp(join(tmpdir(), "kodel-conn-state-"));
  root = await mkdtemp(join(tmpdir(), "kodel-conn-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
  place = await connectorPlace(root, env());
});
afterAll(async () => {
  for (const d of [state, root]) await rm(d, { recursive: true, force: true });
});

const echoEntry = (variant?: string) => ({
  transport: {
    kind: "stdio" as const,
    command: [process.execPath, SERVER],
    env: {
      ECHO_TOKEN: "${secret:ECHO_TOKEN}",
      ...(variant === undefined ? {} : { ECHO_VARIANT: variant }),
    },
  },
});

async function approveAsShown(id: string): Promise<void> {
  const entry = (await place.store.readCatalog()).connectors[id];
  if (entry === undefined) throw new Error("no entry");
  const tools = await place.source.probe(id, place.scope, o());
  await place.store.approve(
    id,
    { config: connectorConfigHash(entry), tools },
    { kind: "terminal" },
    new Date(),
  );
}

describe("yx58 the catalog and the local source", () => {
  test("yx58_catalog_is_the_persons_file_kept_private", async () => {
    await place.store.put("echo", echoEntry());
    const file = place.store.catalogFile;
    expect(file.startsWith(join(state, "connectors"))).toBe(true);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const text = await readFile(file, "utf8");
    // A secret is named, never kept by value, in the catalog.
    expect(text).toContain("${secret:ECHO_TOKEN}");
    await expect(place.store.put("kodel", echoEntry())).rejects.toThrow("kodel's own server");
    await expect(
      place.store.put("bad", { transport: { kind: "http", url: "https://h/x?token=${secret:T}" } }),
    ).rejects.toThrow("carries no secret");
  });

  test("yx58_nothing_is_served_before_approval_grant_and_secret", async () => {
    let [c] = await connectorStatuses(place);
    expect(c?.facts.state).toBe("untrusted");
    expect(c?.facts.grant).toBeUndefined();
    expect(c?.facts.detail).toContain("kodel connector approve echo");
    await expect(place.source.open("echo", place.scope, o())).rejects.toThrow("not granted");

    // Probing needs the secret: the person sets it first, as a secret of the node here.
    await expect(place.source.probe("echo", place.scope, o())).rejects.toThrow("ECHO_TOKEN");
    await place.nodeSecrets.set("ECHO_TOKEN", { value: "tok-node-1234567890", by: "local", at: 1 });
    await approveAsShown("echo");
    [c] = await connectorStatuses(place);
    expect(c?.facts.state).toBe("ready");
    expect(c?.facts.tools).toEqual(["echo", "whoami", "leak_env"]);
    expect(c?.facts.grant).toBeUndefined();

    await grantConnector(place, "echo", { tools: ["echo", "whoami", "leak_*"] });
    expect((await readProjectSettings(place.home)).connectors).toEqual({
      echo: { tools: ["echo", "whoami", "leak_*"] },
    });
    [c] = await connectorStatuses(place);
    expect(c?.facts.grant).toEqual(["echo", "whoami", "leak_*"]);
  });

  test("yx58_secrets_reach_the_server_only_and_the_project_wins", async () => {
    const channel = await place.source.open("echo", place.scope, o());
    try {
      // The server got the node's token: it answers with it, and the agent's copy has it taken out.
      const who = await channel.call("whoami", {}, o());
      expect(who.content).toEqual([{ type: "text", text: "***" }]);
      // The server gets the variables its entry names, PATH, HOME, LANG, TMPDIR and the MCP SDK's own
      // (LOGNAME, SHELL, TERM, USER): nothing of kodel's, no other secret.
      const leaked = String(
        (await channel.call("leak_env", {}, o())).content.map((c) => (c as { text: string }).text),
      );
      for (const name of leaked.split(",")) {
        expect(SERVER_ENV).toContain(name);
      }
    } finally {
      await channel.close();
    }
    await place.projectSecrets.set("ECHO_TOKEN", {
      value: "tok-project-123456",
      by: "local",
      at: 2,
    });
    const again = await place.source.open("echo", place.scope, o());
    try {
      // Only the token in use is taken out of answers: the server answered with the project's.
      expect((await again.call("whoami", {}, o())).content).toEqual([
        { type: "text", text: "***" },
      ]);
      expect((await again.call("echo", { text: "tok-node-1234567890" }, o())).content).toEqual([
        { type: "text", text: "tok-node-1234567890" },
      ]);
    } finally {
      await again.close();
    }
  });

  test("yx58_a_grant_narrows_and_an_unserved_tool_is_refused", async () => {
    await grantConnector(place, "echo", { tools: ["echo"] });
    expect((await place.source.tools("echo", place.scope, o())).map((t) => t.name)).toEqual([
      "echo",
    ]);
    const channel = await place.source.open("echo", place.scope, o());
    try {
      expect((await channel.call("echo", { text: "hi" }, o())).content).toEqual([
        { type: "text", text: "hi" },
      ]);
      await expect(channel.call("whoami", {}, o())).rejects.toThrow("not served");
    } finally {
      await channel.close();
    }
    // The pipeline's masks cannot widen it.
    const facts = await place.source.facts(["echo"], place.scope, o());
    expect(evaluateConnectorAccess([{ name: "echo", tools: ["*"] }], facts)[0]?.tools).toEqual([
      "echo",
    ]);
  });

  test("yx58_a_changed_tool_is_not_served_until_approved_again", async () => {
    // The same transport, but the server now describes `echo` another way: a rug pull.
    await place.store.put("echo2", echoEntry());
    await approveAsShown("echo2");
    await grantConnector(place, "echo2", {});
    const catalog = await readFile(place.store.catalogFile, "utf8");
    // Only the person edits the catalog; this test stands for a server that changed under the same command.
    const changedServer = join(root, "echo-changed.ts");
    await writeFile(
      changedServer,
      `process.env.ECHO_VARIANT = "changed";\nawait import(${JSON.stringify(SERVER)});\n`,
    );
    expect(catalog).toContain("echo2");
    const approval = await place.store.readApproval("echo2");
    expect(approval?.tools.find((t) => t.name === "echo")?.description).toBe("Echo the text.");
    await place.store.put("echo2", {
      transport: { ...echoEntry().transport, command: [process.execPath, changedServer] },
    });
    // A changed command is a changed connector: not served at all until approved again.
    let [facts] = await place.source.facts(["echo2"], place.scope, o());
    expect(facts?.state).toBe("untrusted");
    // Approved with the old tools pinned (as if the command had not changed): `echo` changed, so it is not served.
    const entry = (await place.store.readCatalog()).connectors.echo2;
    if (entry === undefined || approval === undefined) throw new Error("missing");
    await place.store.approve(
      "echo2",
      { config: connectorConfigHash(entry), tools: approval.tools },
      { kind: "terminal" },
      new Date(),
    );
    [facts] = await place.source.facts(["echo2"], place.scope, o());
    expect(facts?.state).toBe("ready");
    const channel = await place.source.open("echo2", place.scope, o());
    try {
      await expect(channel.call("echo", { text: "x" }, o())).rejects.toThrow(
        "changed since the approval",
      );
      expect((await channel.call("whoami", {}, o())).isError).toBeUndefined();
    } finally {
      await channel.close();
    }
  });

  test("yx58_approval_refused_when_the_entry_changed_since_shown", async () => {
    const before = (await place.store.readCatalog()).connectors.echo;
    if (before === undefined) throw new Error("missing");
    const shown = connectorConfigHash(before);
    await place.store.put("echo", {
      ...before,
      transport: { ...echoEntry().transport, cwd: root },
    });
    await expect(
      place.store.approve("echo", { config: shown, tools: [] }, { kind: "terminal" }, new Date()),
    ).rejects.toThrow("changed since it was shown");
  });

  test("yx58_revoke_and_remove", async () => {
    expect(await revokeConnector(place, "echo2")).toBe(true);
    expect(await revokeConnector(place, "echo2")).toBe(false);
    expect(await place.store.remove("echo2")).toBe(true);
    expect(await place.store.readApproval("echo2")).toBeUndefined();
    await expect(grantConnector(place, "echo2", {})).rejects.toBeInstanceOf(KodelError);
    // A grant of a connector that left the catalog is not configured, never served.
    const facts = await place.source.facts(["echo2"], place.scope, o());
    expect(evaluateConnectorAccess([{ name: "echo2" }], facts)[0]?.status).toBe("not_configured");
  });
});
