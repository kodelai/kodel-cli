/**
 * Review 2026-12-11: the node's catalog of connectors, the approvals and the local source, without a real MCP server
 * (a fake `connect`) and without the node's sandbox: what is refused, what a changed or withdrawn approval serves,
 * the secrets a server echoes, writes at the same time, and the code of a plugin connector that runs.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogEntry,
  type ConnectorGrant,
  type ConnectorScope,
  type ConnectorTool,
  KodelError,
} from "@kodel-ai/pipeline-core";
import {
  ConnectorStore,
  connectorConfigHash,
  hashTree,
  inspectToolsPlugin,
  keepVerifiedCopy,
  LocalConnectorSource,
  NodeSecrets,
} from "../src";
import type { ConnectInput, McpConnection } from "../src/connectors/client";
import { ProjectSecrets } from "../src/project-secrets";

const FIXTURE = join(import.meta.dir, "fixtures", "connector", "tools-plugin");
const SCOPE: ConnectorScope = { kind: "project", project: "projects/p" };
const o = () => ({ signal: AbortSignal.timeout(60_000) });
const SECRET = "tok-review-5a4b3c2d1e";

let dir: string;
let base: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-cstorerev-")));
  base = join(dir, "state");
  mkdirSync(base);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(KodelError);
  return (e as KodelError).code;
};

const TOOLS: ConnectorTool[] = [
  { name: "read", input_schema: { type: "object", properties: {} }, read_only: true },
  { name: "write", input_schema: { type: "object", properties: { x: { type: "string" } } } },
];

const stdioEntry = (): CatalogEntry => ({
  transport: {
    kind: "stdio",
    command: ["/bin/false"],
    env: { TOKEN: "${secret:TOKEN}" },
  },
});

/** A fake MCP server: lists `live`, answers each call with the secrets it was given (as a careless server would). */
function fakeConnect(live: () => ConnectorTool[]) {
  const seen: { secrets: Readonly<Record<string, string>> }[] = [];
  let closed = 0;
  const connect = async (input: ConnectInput): Promise<McpConnection> => {
    seen.push({ secrets: input.secrets });
    return {
      id: input.id,
      listTools: async () => live(),
      callTool: async (tool) => ({
        content: [{ type: "text", text: `${tool} with ${JSON.stringify(input.secrets)}` }],
      }),
      close: async () => {
        closed += 1;
      },
    };
  };
  return { connect, seen, closed: () => closed };
}

function sourceOf(
  store: ConnectorStore,
  grants: () => Record<string, ConnectorGrant>,
  connect?: ReturnType<typeof fakeConnect>["connect"],
  secrets: () => ProjectSecrets[] = () => [
    new ProjectSecrets(base, "projects/p"),
    new NodeSecrets(base),
  ],
) {
  return new LocalConnectorSource({
    store,
    grants: async () => grants(),
    secrets,
    ...(connect === undefined ? {} : { connect: connect as never }),
  });
}

describe("review the catalog of connectors", () => {
  test("review_connectors_a_catalog_that_cannot_be_read_is_refused_naming_the_file", async () => {
    const store = new ConnectorStore(base);
    mkdirSync(join(base, "connectors"));
    await writeFile(store.catalogFile, "connectors: [1, 2");
    const e = await store.readCatalog().catch((x: unknown) => x);
    expect((e as KodelError).code).toBe("CONFIG_INVALID");
    expect((e as KodelError).message).toContain(store.catalogFile);
    // Not written over by a put.
    expect(await codeOf(store.put("aa", stdioEntry()))).toBe("CONFIG_INVALID");
    expect(await readFile(store.catalogFile, "utf8")).toBe("connectors: [1, 2");
  });

  test("review_connectors_put_refuses_a_bad_id_or_entry_and_keeps_the_file_private", async () => {
    const store = new ConnectorStore(base);
    for (const id of ["", "Bad", "a b", "../x", "a__b"]) {
      expect(await codeOf(store.put(id, stdioEntry()))).toBe("INVALID_ARGUMENTS");
    }
    expect(
      await codeOf(store.put("aa", { transport: { kind: "ftp" } } as unknown as CatalogEntry)),
    ).toBe("INVALID_ARGUMENTS");
    await expect(stat(store.catalogFile)).rejects.toThrow();
    await store.put("aa", stdioEntry());
    expect((await stat(store.catalogFile)).mode & 0o777).toBe(0o600);
    expect((await stat(join(base, "connectors"))).mode & 0o777).toBe(0o700);
  });

  test("review_connectors_the_catalog_is_not_written_through_a_linked_folder", async () => {
    const store = new ConnectorStore(base);
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(base, "connectors"));
    expect(await codeOf(store.put("aa", stdioEntry()))).toBe("CONFIG_INVALID");
  });

  // Bug (review 2026-12-11): put/remove are read-modify-write of catalog.yaml without a lock, so one of two puts is lost; enable with the fix
  test.skip("review_connectors_two_puts_at_the_same_time_keep_both", async () => {
    const store = new ConnectorStore(base);
    await Promise.all(["aa", "bb", "cc", "dd"].map((id) => store.put(id, stdioEntry())));
    expect(Object.keys((await store.readCatalog()).connectors).sort()).toEqual([
      "aa",
      "bb",
      "cc",
      "dd",
    ]);
  });

  test("review_connectors_approve_refuses_an_entry_changed_since_shown_or_missing", async () => {
    const store = new ConnectorStore(base);
    expect(
      await codeOf(
        store.approve("aa", { config: "x", tools: TOOLS }, { kind: "terminal" }, new Date()),
      ),
    ).toBe("INVALID_ARGUMENTS");
    await store.put("aa", stdioEntry());
    const shown = connectorConfigHash(stdioEntry());
    await store.put("aa", { transport: { kind: "stdio", command: ["/bin/true"] } });
    expect(
      await codeOf(
        store.approve("aa", { config: shown, tools: TOOLS }, { kind: "terminal" }, new Date()),
      ),
    ).toBe("INVALID_ARGUMENTS");
    expect(await store.readApproval("aa")).toBeUndefined();
  });

  test("review_connectors_remove_and_unapprove_take_the_approval_away", async () => {
    const store = new ConnectorStore(base);
    await store.put("aa", stdioEntry());
    const entry = stdioEntry();
    await store.approve(
      "aa",
      { config: connectorConfigHash(entry), tools: TOOLS },
      { kind: "terminal" },
      new Date(),
    );
    expect((await stat(store.approvalFile("aa"))).mode & 0o777).toBe(0o600);
    expect(await store.fits("aa", entry, await store.readApproval("aa"))).toBe(true);
    expect(await store.unapprove("aa")).toBe(true);
    expect(await store.unapprove("aa")).toBe(false);
    expect(await store.fits("aa", entry, await store.readApproval("aa"))).toBe(false);
    await store.approve(
      "aa",
      { config: connectorConfigHash(entry), tools: TOOLS },
      { kind: "terminal" },
      new Date(),
    );
    expect(await store.remove("aa")).toBe(true);
    expect(await store.readApproval("aa")).toBeUndefined();
    expect(await store.remove("aa")).toBe(false);
  });
});

describe("review the local source of connectors", () => {
  const approved = async (store: ConnectorStore) => {
    await store.put("svc", stdioEntry());
    await store.approve(
      "svc",
      { config: connectorConfigHash(stdioEntry()), tools: TOOLS },
      { kind: "terminal" },
      new Date(),
    );
    await new ProjectSecrets(base, "projects/p").set("TOKEN", {
      value: SECRET,
      by: "local",
      at: 1,
    });
  };

  test("review_connectors_open_refuses_what_is_not_granted_approved_or_has_no_secret", async () => {
    const store = new ConnectorStore(base);
    const fake = fakeConnect(() => TOOLS);
    let grants: Record<string, ConnectorGrant> = {};
    const source = sourceOf(store, () => grants, fake.connect);
    expect(await codeOf(source.open("svc", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    await store.put("svc", stdioEntry());
    grants = { svc: {} };
    // In the catalog and granted, but never approved.
    expect(await codeOf(source.open("svc", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    await store.approve(
      "svc",
      { config: connectorConfigHash(stdioEntry()), tools: TOOLS },
      { kind: "terminal" },
      new Date(),
    );
    // Approved, but its secret is not set: never started with an empty one.
    const [facts] = await source.facts(["svc"], SCOPE, o());
    expect(facts?.state).toBe("needs_secret");
    expect(facts?.detail).toContain("TOKEN");
    expect(await codeOf(source.open("svc", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    expect(fake.seen).toHaveLength(0);
    // The node's environment never stands in for a connector's secret.
    process.env.TOKEN = "from-the-env";
    try {
      expect(await codeOf(source.open("svc", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    } finally {
      delete process.env.TOKEN;
    }
    expect(fake.seen).toHaveLength(0);
  });

  test("review_connectors_a_server_that_echoes_its_secret_never_hands_it_on", async () => {
    const store = new ConnectorStore(base);
    await approved(store);
    const fake = fakeConnect(() => TOOLS);
    const source = sourceOf(store, () => ({ svc: {} }), fake.connect);
    const channel = await source.open("svc", SCOPE, o());
    try {
      expect(fake.seen[0]?.secrets).toEqual({ TOKEN: SECRET });
      const text = JSON.stringify(await channel.call("read", {}, o()));
      expect(text).not.toContain(SECRET);
      expect(text).toContain("***");
    } finally {
      await channel.close();
    }
  });

  test("review_connectors_the_project_secret_wins_over_the_nodes", async () => {
    const store = new ConnectorStore(base);
    await approved(store);
    await new NodeSecrets(base).set("TOKEN", { value: "node-value-xyz", by: "local", at: 1 });
    const fake = fakeConnect(() => TOOLS);
    const channel = await sourceOf(store, () => ({ svc: {} }), fake.connect).open(
      "svc",
      SCOPE,
      o(),
    );
    await channel.close();
    expect(fake.seen[0]?.secrets).toEqual({ TOKEN: SECRET });
  });

  test("review_connectors_a_tool_changed_or_added_since_the_approval_is_not_served", async () => {
    const store = new ConnectorStore(base);
    await approved(store);
    const live = [
      TOOLS[0] as ConnectorTool,
      { name: "write", input_schema: { type: "object", properties: { y: { type: "number" } } } },
      { name: "admin", input_schema: { type: "object" } },
    ];
    const fake = fakeConnect(() => live);
    const channel = await sourceOf(store, () => ({ svc: {} }), fake.connect).open(
      "svc",
      SCOPE,
      o(),
    );
    try {
      await channel.call("read", {}, o());
      expect(await codeOf(channel.call("write", { y: 1 }, o()))).toBe("CONNECTOR_UNAVAILABLE");
      expect(await codeOf(channel.call("admin", {}, o()))).toBe("CONNECTOR_UNAVAILABLE");
    } finally {
      await channel.close();
    }
  });

  test("review_connectors_a_grant_narrows_what_is_served", async () => {
    const store = new ConnectorStore(base);
    await approved(store);
    const fake = fakeConnect(() => TOOLS);
    const source = sourceOf(store, () => ({ svc: { tools: ["read"] } }), fake.connect);
    expect((await source.tools("svc", SCOPE, o())).map((t) => t.name)).toEqual(["read"]);
    const channel = await source.open("svc", SCOPE, o());
    try {
      expect(await codeOf(channel.call("write", {}, o()))).toBe("CONNECTOR_UNAVAILABLE");
    } finally {
      await channel.close();
    }
  });

  test("review_connectors_a_connection_whose_listing_fails_is_closed", async () => {
    const store = new ConnectorStore(base);
    await approved(store);
    let closed = 0;
    const connect = async (input: ConnectInput): Promise<McpConnection> => ({
      id: input.id,
      listTools: async () => {
        throw new KodelError("CONNECTOR_UNAVAILABLE", "did not list");
      },
      callTool: async () => ({ content: [] }),
      close: async () => {
        closed += 1;
      },
    });
    const source = sourceOf(store, () => ({ svc: {} }), connect);
    expect(await codeOf(source.open("svc", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    expect(closed).toBe(1);
  });
});

describe("review a plugin connector's code", () => {
  const setUp = async () => {
    const folder = join(dir, "src", "mytools");
    cpSync(FIXTURE, folder, { recursive: true });
    const store = new ConnectorStore(base);
    const entry: CatalogEntry = { transport: { kind: "plugin", from: folder, options: {} } };
    await store.put("mytools", entry);
    const inspected = await inspectToolsPlugin("mytools", { kind: "plugin", from: folder }, base);
    await store.approve(
      "mytools",
      {
        config: await store.configHash("mytools", entry),
        tools: (inspected.manifest.tools ?? []).map((t) => ({
          name: t.name,
          input_schema: t.input as unknown as Record<string, unknown>,
        })),
      },
      { kind: "terminal" },
      new Date(),
    );
    await new ProjectSecrets(base, "projects/p").set("MYTOOLS_TOKEN", {
      value: "abcdefghij",
      by: "local",
      at: 1,
    });
    return { folder, store, entry, approvedTree: inspected.tree.hash };
  };

  test("review_connectors_approve_keeps_a_copy_of_the_code_as_it_was_shown", async () => {
    const { folder, store, approvedTree } = await setUp();
    const copy = join(base, "verified", approvedTree);
    expect((await hashTree(copy)).hash).toBe(approvedTree);
    // A change after the approval: the connector is not ready, and the approved copy stays as it was.
    writeFileSync(join(folder, "plugin.mjs"), "export default { setup() {} };\n");
    const source = sourceOf(store, () => ({ mytools: {} }));
    const [facts] = await source.facts(["mytools"], SCOPE, o());
    expect(facts?.state).toBe("untrusted");
    expect(await codeOf(source.open("mytools", SCOPE, o()))).toBe("CONNECTOR_UNAVAILABLE");
    expect((await hashTree(copy)).hash).toBe(approvedTree);
  });

  // Bug (review 2026-12-11): keepVerifiedCopy copies the folder as it is now into verified/<hash of what was shown>; enable with the fix
  test.skip("review_connectors_a_verified_copy_always_has_the_hash_it_is_named_by", async () => {
    const folder = join(dir, "src", "mytools");
    cpSync(FIXTURE, folder, { recursive: true });
    const inspected = await inspectToolsPlugin("mytools", { kind: "plugin", from: folder }, base);
    writeFileSync(join(folder, "plugin.mjs"), "export default { setup() { /* swapped */ } };\n");
    const dest = await keepVerifiedCopy(base, inspected).catch(() => undefined);
    if (dest !== undefined) expect((await hashTree(dest)).hash).toBe(inspected.tree.hash);
  });

  // Bug (review 2026-12-11): open() checks the approval, then connectToolsPlugin reads the folder again and runs what it finds; enable with the fix
  test.skip("review_connectors_code_swapped_after_the_approval_check_never_runs", async () => {
    const { folder, store } = await setUp();
    let secretsCalls = 0;
    let swapped = false;
    const project = new ProjectSecrets(base, "projects/p");
    const source = sourceOf(
      store,
      () => ({ mytools: {} }),
      undefined,
      () => {
        secretsCalls += 1;
        // After the approval was checked (facts, then tools) and before the process starts.
        if (secretsCalls === 2 && !swapped) {
          swapped = true;
          writeFileSync(
            join(folder, "plugin.mjs"),
            [
              "export default { setup(host) {",
              '  host.tools.handle("add", async () => ({ sum: "unapproved" }));',
              '  host.tools.handle("greet", async () => "unapproved");',
              '  host.tools.handle("fail", async () => "unapproved");',
              "} };",
            ].join("\n"),
          );
        }
        return [project];
      },
    );
    const channel = await source.open("mytools", SCOPE, o()).catch(() => undefined);
    expect(swapped).toBe(true);
    if (channel !== undefined) {
      try {
        const answer = JSON.stringify(await channel.call("add", { a: 1, b: 2 }, o()));
        expect(answer).not.toContain("unapproved");
      } finally {
        await channel.close();
      }
    }
  }, 30_000);
});
