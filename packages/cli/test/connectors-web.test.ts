/** TASK-YX58: the node's side of the connectors routes (`web/connectors.ts`), over a real stdio MCP server. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AdminResult } from "../src/web/admin";
import { nodeConnectors } from "../src/web/connectors";

const SERVER = join(import.meta.dir, "../../local/test/fixtures/connector/echo-server.ts");

let base: string;
let root: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-connweb-"));
  root = await mkdtemp(join(tmpdir(), "kodel-connweb-root-"));
  await mkdir(join(root, ".kodel"), { recursive: true });
});
afterEach(async () => {
  for (const d of [base, root]) await rm(d, { recursive: true, force: true });
});

const port = (changed: string[] = []) =>
  nodeConnectors({
    base,
    env: { ...process.env, KODEL_STATE_DIR: base },
    rootOf: async (id) => (id === "app" ? root : undefined),
    now: () => new Date("2026-12-08T10:00:00Z"),
    secretsChanged: async () => {
      changed.push("secrets");
    },
  });

const ok = <T>(r: AdminResult<T>): { ok: true } & T => {
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
};

describe("yx58 the connectors routes of the node", () => {
  test("yx58_window_adds_probes_approves_and_grants", async () => {
    const changed: string[] = [];
    const c = port(changed);
    const put = ok(
      await c.put("echo", {
        transport: {
          kind: "stdio",
          command: [process.execPath, SERVER],
          env: { ECHO_TOKEN: "${secret:ECHO_TOKEN}" },
        },
      }),
    );
    expect(put.connector.secrets).toEqual([{ name: "ECHO_TOKEN", node: false }]);
    expect(put.connector.approval).toBeUndefined();

    // Without its secret it cannot be reached; the answer names the secret, never a value.
    const early = await c.probe("echo");
    expect(early.ok).toBe(false);
    ok(await c.setSecret({ name: "ECHO_TOKEN", value: "tok-node-abcdefgh" }, "device d1"));
    expect(changed).toEqual(["secrets"]);
    const secrets = ok(await c.secrets());
    expect(JSON.stringify(secrets)).not.toContain("tok-node-abcdefgh");
    expect(secrets.secrets[0]).toMatchObject({ name: "ECHO_TOKEN", set_by: "device d1" });

    const probe = ok(await c.probe("echo")).probe;
    expect(probe.tools.map((t) => t.name)).toEqual(["echo", "whoami", "leak_env"]);

    // A hash the person was not shown is refused, and nothing is recorded.
    const stale = await c.approve(
      "echo",
      { config: probe.config, tools_hash: "0".repeat(64) },
      { local: false, device: "d1" },
    );
    expect(stale).toMatchObject({ ok: false, status: 409, code: "connector_changed" });
    expect(ok(await c.list()).connectors[0]?.approval).toBeUndefined();

    const approved = ok(
      await c.approve(
        "echo",
        { config: probe.config, tools_hash: probe.tools_hash },
        { local: false, device: "d1" },
      ),
    ).connector;
    expect(approved.approval).toMatchObject({ by: "device d1", fits: true, tools: 3 });
    const record = JSON.parse(
      await readFile(join(base, "trust", "connectors", "echo.json"), "utf8"),
    );
    expect(record.via).toEqual({ kind: "device", device: "d1" });

    const before = ok(await c.ofProject("app")).connectors;
    expect(before[0]?.facts).toMatchObject({ state: "ready" });
    expect(before[0]?.facts.grant).toBeUndefined();
    const granted = ok(await c.grant("app", "echo", ["echo"])).connectors;
    expect(granted[0]?.facts.grant).toEqual(["echo"]);
    const revoked = ok(await c.revoke("app", "echo")).connectors;
    expect(revoked[0]?.facts.grant).toBeUndefined();
    expect(await c.ofProject("nope")).toMatchObject({ ok: false, code: "unknown_project" });

    // The node's manager: granted from the window, shown on the connector, taken away again.
    expect(ok(await c.setManager("echo", ["echo"])).connector.manager).toEqual(["echo"]);
    expect(ok(await c.setManager("echo", undefined)).connector.manager).toBe("all");
    expect(ok(await c.setManager("echo", null)).connector.manager).toBeUndefined();
    expect(await c.setManager("nope", undefined)).toMatchObject({ ok: false });

    ok(await c.unapprove("echo"));
    expect(ok(await c.list()).connectors[0]?.approval).toBeUndefined();
    expect(ok(await c.removeSecret("ECHO_TOKEN")).removed).toBe(true);
    expect(ok(await c.remove("echo")).removed).toBe(true);
  });

  test("review_an_approval_of_a_connector_changed_after_it_was_shown_is_refused", async () => {
    const c = port();
    const entry = (extra: Record<string, string>) => ({
      transport: {
        kind: "stdio" as const,
        command: [process.execPath, SERVER],
        env: { ECHO_TOKEN: "${secret:ECHO_TOKEN}", ...extra },
      },
    });
    ok(await c.put("echo", entry({})));
    ok(await c.setSecret({ name: "ECHO_TOKEN", value: "tok-node-abcdefgh" }, "device d1"));
    const shown = ok(await c.probe("echo")).probe;
    // After the person looked, the entry changes (an agent's edit, another device): its tools are the same, it is not.
    ok(await c.put("echo", entry({ EXTRA: "1" })));
    const refused = await c.approve(
      "echo",
      { config: shown.config, tools_hash: shown.tools_hash },
      { local: false, device: "d1" },
    );
    expect(refused).toMatchObject({ ok: false, status: 409, code: "connector_changed" });
    expect(ok(await c.list()).connectors[0]?.approval).toBeUndefined();
    // What is shown now is what is approved.
    const now = ok(await c.probe("echo")).probe;
    expect(now.config).not.toBe(shown.config);
    expect(now.tools_hash).toBe(shown.tools_hash);
    ok(
      await c.approve(
        "echo",
        { config: now.config, tools_hash: now.tools_hash },
        { local: false, device: "d1" },
      ),
    );
  });

  test("yx58_a_bad_entry_is_refused_with_the_reason", async () => {
    const r = await port().put("echo", {
      transport: { kind: "http", url: "https://h/x?t=${secret:T}" },
    });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(!r.ok && r.message).toContain("carries no secret");
    expect(await port().setSecret({ name: "KODEL_X", value: "v" }, "local")).toMatchObject({
      ok: false,
    });
  });
});
