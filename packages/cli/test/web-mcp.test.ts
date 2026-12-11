/**
 * The node's manager over HTTP (T-44, `/v1/node/mcp`): a client carries a token a person made in the window or at a
 * terminal; a token is kept only as a hash; a session belongs to the token that opened it; a page of another site, a
 * wrong token and a revoked one are refused; the server a token gets is the node's manager, as far as the token allows.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runCli } from "../src/cli";
import { createMcpEndpoint, type McpEndpoint } from "../src/web/mcp-http";
import { type McpToken, TokenStore } from "../src/web/tokens";
import { daemonRunRefused } from "./web-source";

const daemonTest = test.skipIf(daemonRunRefused !== undefined);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-mcp-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("tokens", () => {
  test("t44_mcp_token_is_kept_only_as_a_hash", async () => {
    const store = new TokenStore(dir);
    const { token, info } = await store.add({ name: "laptop", rights: ["see"], projects: "all" });
    expect(token.startsWith("kodel_")).toBe(true);
    expect(await readFile(join(dir, "tokens.json"), "utf8")).not.toContain(token.split("_")[2]);
    expect(await store.verify(token)).toMatchObject({
      id: info.id,
      rights: ["see"],
      projects: "all",
    });
    expect(await store.verify(`${token}x`)).toBeUndefined();
    expect(await store.verify(undefined)).toBeUndefined();
    expect(await store.revoke(info.id)).toBe(true);
    expect(await store.verify(token)).toBeUndefined();
  });

  test("mcpa_token_rights_and_projects_change_in_place", async () => {
    const store = new TokenStore(dir);
    const { token, info } = await store.add({ name: "laptop", rights: "all", projects: "all" });
    const changed = await store.update(info.id, { rights: ["tasks"], projects: ["etude"] });
    expect(changed).toMatchObject({ id: info.id, rights: ["tasks"], projects: ["etude"] });
    // the same secret still works, with what it allows now
    expect(await store.verify(token)).toMatchObject({ rights: ["tasks"], projects: ["etude"] });
    expect(await store.update("000000000000", { name: "x" })).toBeUndefined();
  });

  test("mcpa_a_token_kept_before_rights_is_read_narrowly", async () => {
    const at = 1_765_000_000_000;
    await writeFile(
      join(dir, "tokens.json"),
      JSON.stringify({
        v: 1,
        tokens: [
          { id: "aaaaaaaaaaaa", name: "phone", hash: "00", createdAt: at, readOnly: true },
          { id: "bbbbbbbbbbbb", name: "laptop", hash: "00", createdAt: at, readOnly: false },
          { id: "cccccccccccc", name: "odd", hash: "00", createdAt: at, rights: ["root"] },
        ],
      }),
    );
    const list = await new TokenStore(dir).list();
    expect(list.map((t) => [t.name, t.rights, t.projects])).toEqual([
      ["phone", [], "all"],
      ["laptop", "all", "all"],
      ["odd", [], "all"],
    ]);
  });

  test("t44_mcp_token_file_of_a_newer_kodel_is_refused", async () => {
    await writeFile(join(dir, "tokens.json"), JSON.stringify({ v: 2, tokens: [] }));
    await expect(new TokenStore(dir).list()).rejects.toThrow("upgrade kodel");
  });

  test("t44_mcp_token_is_made_only_by_a_person", async () => {
    const out: string[] = [];
    const code = await runCli(["web", "token", "add", "--name", "laptop"], {
      cwd: dir,
      out: (t) => out.push(t),
      err: (t) => out.push(t),
      interactive: false,
      environment: { KODEL_STATE_DIR: join(dir, "state") },
      select: async () => [],
      confirm: async () => true,
    });
    expect(code).not.toBe(0);
    expect(out.join("")).toContain("for a person");
  });
});

/** An endpoint whose server serves one tool that says which token it was made for. */
async function endpoint(audit: string[] = [], sweepMs?: number) {
  const tokens = new TokenStore(join(dir, "web"));
  const made: McpToken[] = [];
  const mcp: McpEndpoint = createMcpEndpoint({
    tokens,
    serverFor: async (token) => {
      made.push(token);
      const server = new McpServer({ name: "kodel", version: "test" });
      server.registerTool("who", { description: "who" }, async () => ({
        content: [
          { type: "text", text: `${token.name}${token.rights === "all" ? "" : " limited"}` },
        ],
      }));
      return server;
    },
    originAllowed: (origin, host) => {
      try {
        return new URL(origin).host === host;
      } catch {
        return false;
      }
    },
    audit: (line) => audit.push(line),
    ...(sweepMs === undefined ? {} : { sweepMs }),
  });
  const http: Server = createServer((req, res) => void mcp.handle(req, res));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  const address = http.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = new URL(`http://127.0.0.1:${port}/v1/node/mcp`);
  const close = async () => {
    await mcp.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  };
  return { tokens, made, url, close, mcp };
}

const connect = async (url: URL, token: string | undefined) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: token === undefined ? {} : { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
};

const post = (url: URL, headers: Record<string, string>, body: unknown) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
};

describe("the /v1/node/mcp endpoint", () => {
  test("t44_mcp_needs_a_token_and_says_so", async () => {
    const e = await endpoint();
    try {
      const none = await post(e.url, {}, INIT);
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toContain("Bearer");
      expect((await post(e.url, { authorization: "Bearer kodel_x_y" }, INIT)).status).toBe(401);
      expect(e.made).toEqual([]);
    } finally {
      await e.close();
    }
  });

  test("t44_mcp_wrong_tokens_are_limited", async () => {
    const e = await endpoint();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) {
        codes.push((await post(e.url, { authorization: "Bearer kodel_a_b" }, INIT)).status);
      }
      expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
      expect(codes.at(-1)).toBe(429);
    } finally {
      await e.close();
    }
  });

  test("t44_mcp_page_of_another_site_is_refused", async () => {
    const e = await endpoint();
    try {
      const { token } = await e.tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const answer = await post(
        e.url,
        { authorization: `Bearer ${token}`, origin: "https://evil.example" },
        INIT,
      );
      expect(answer.status).toBe(403);
      expect(e.made).toEqual([]);
    } finally {
      await e.close();
    }
  });

  test("t44_mcp_session_serves_its_token_and_audits_calls", async () => {
    const audit: string[] = [];
    const e = await endpoint(audit);
    try {
      const { token } = await e.tokens.add({ name: "laptop", rights: ["see"], projects: "all" });
      const client = await connect(e.url, token);
      const answer = await client.callTool({ name: "who", arguments: {} });
      expect(JSON.stringify(answer.content)).toContain("laptop limited");
      expect(e.made.map((t) => t.rights)).toEqual([["see"]]);
      expect(audit.some((l) => l.includes("opened an MCP session"))).toBe(true);
      expect(audit.some((l) => l.endsWith("called who"))).toBe(true);
      expect(e.mcp.size()).toBe(1);
      await client.close();
    } finally {
      await e.close();
    }
  });

  test("tne3n_web_mcp_cancel_is_audited_with_token_and_run", async () => {
    const audit: string[] = [];
    const e = await endpoint(audit);
    try {
      const { info, token } = await e.tokens.add({
        name: "laptop",
        rights: "all",
        projects: "all",
      });
      const id = info.id;
      const client = await connect(e.url, token);
      // The fake server does not serve the tool: the call is audited all the same, before it is answered.
      await client
        .callTool({
          name: "manager_cancel_run",
          arguments: { run_id: "r_0mwaaaaaa_aaaa", reason: "a duplicate", instruction: "x" },
        })
        .catch(() => undefined);
      await client
        .callTool({ name: "manager_cancel_run", arguments: { run_id: "$(rm -rf ~)" } })
        .catch(() => undefined);
      expect(audit).toContain(
        `token ${id} "laptop" called manager_cancel_run (run r_0mwaaaaaa_aaaa)`,
      );
      expect(audit).toContain(`token ${id} "laptop" called manager_cancel_run (no valid run id)`);
      // the reason and the instruction are never written
      expect(audit.join("\n")).not.toContain("a duplicate");
      await client.close();
    } finally {
      await e.close();
    }
  });

  test("t44_mcp_session_belongs_to_the_token_that_opened_it", async () => {
    const e = await endpoint();
    try {
      const mine = await e.tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const other = await e.tokens.add({ name: "other", rights: "all", projects: "all" });
      const opened = await post(e.url, { authorization: `Bearer ${mine.token}` }, INIT);
      const sid = opened.headers.get("mcp-session-id") ?? "";
      expect(sid).not.toBe("");
      const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
      const stolen = await post(
        e.url,
        { authorization: `Bearer ${other.token}`, "mcp-session-id": sid },
        list,
      );
      expect(stolen.status).toBe(404);
      // Revoked: the session's own token is refused at its next call.
      await e.tokens.revoke(mine.info.id);
      const after = await post(
        e.url,
        { authorization: `Bearer ${mine.token}`, "mcp-session-id": sid },
        list,
      );
      expect(after.status).toBe(401);
    } finally {
      await e.close();
    }
  });
});

describe("revoking a token", () => {
  test("t44_mcp_revoked_token_loses_its_open_sessions", async () => {
    const e = await endpoint([], 20);
    try {
      const { token, info } = await e.tokens.add({
        name: "laptop",
        rights: ["see"],
        projects: "all",
      });
      const client = await connect(e.url, token);
      expect(e.mcp.size()).toBe(1);
      await e.tokens.revoke(info.id);
      for (let i = 0; i < 100 && e.mcp.size() > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(e.mcp.size()).toBe(0);
      await client.close().catch(() => undefined);
    } finally {
      await e.close();
    }
  });
});

/** The environment of a person's shell: a test run under kodel's own engine carries its mark. */
const withoutEngine = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith("KODEL_")));

describe("kodel daemon run --mcp", () => {
  let child: ChildProcess | undefined;
  afterEach(() => {
    child?.kill("SIGKILL");
    child = undefined;
  });

  /**
   * The node over the one project at `root`, registered first as a person does; the address of `/v1/node/mcp` and what
   * the node printed so far.
   */
  const startNode = async (root: string, state: string) => {
    const registered = await runCli(["--root", root, "project", "add"], {
      cwd: root,
      out: () => undefined,
      err: () => undefined,
      interactive: true,
      environment: { KODEL_STATE_DIR: state },
      select: async () => [],
      confirm: async () => true,
    });
    expect(registered).toBe(0);
    const main = join(import.meta.dir, "..", "src", "main.ts");
    child = spawn("bun", [main, "daemon", "run", "--mcp", "--port", "0", "--host", "127.0.0.1"], {
      env: { ...withoutEngine(process.env), KODEL_STATE_DIR: state },
      stdio: "pipe",
    });
    let out = "";
    child.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
    });
    child.stderr?.on("data", (d: Buffer) => {
      out += d.toString();
    });
    const url = await new Promise<URL>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no address: ${out}`)), 20_000);
      const look = setInterval(() => {
        const m = /MCP \(the node's manager\): (\S+\/v1\/node\/mcp)/.exec(out);
        if (m?.[1]) {
          clearTimeout(timer);
          clearInterval(look);
          resolve(new URL(m[1]));
        }
      }, 50);
    });
    return { url, out: () => out };
  };

  daemonTest(
    "t44_mcp_over_http_serves_the_manager_and_no_worker_tool",
    async () => {
      const root = join(dir, "project");
      await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root });
      await writeFile(join(root, ".kodel", "config.yaml"), "version: 1\n");
      const state = join(dir, "state");
      const tokens = new TokenStore(join(state, "web"));
      const full = await tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const reader = await tokens.add({ name: "phone", rights: ["see"], projects: "all" });
      const { url } = await startNode(root, state);
      const names = async (token: string) => {
        const client = await connect(url, token);
        const { tools } = await client.listTools();
        await client.close();
        return tools.map((t) => t.name);
      };
      const manager = await names(full.token);
      // TASK-VAKC: a manager on another machine is not told to start `kodel monitor` here.
      const remote = await connect(url, full.token);
      expect(remote.getInstructions() ?? "").toContain("MCP access");
      expect(remote.getInstructions() ?? "").not.toContain("--initial");
      await remote.close();
      expect(manager).toContain("manager_inbox");
      expect(manager).toContain("pipeline_propose_change");
      for (const worker of ["pipeline_start", "pipeline_next_step", "pipeline_complete_step"]) {
        expect(manager).not.toContain(worker);
      }
      const readOnly = await names(reader.token);
      expect(readOnly).toContain("manager_inbox");
      expect(readOnly).toContain("history_runs");
      expect(readOnly).not.toContain("pipeline_propose_change");
      // the token decides, not decisions.agent: everything includes the cancel, a token that only sees does not
      expect(manager).toContain("manager_cancel_run");
      expect(readOnly).not.toContain("manager_cancel_run");
      // no card: a client over HTTP has no feed to show one in
      expect(manager).not.toContain("show_inbox");
    },
    60_000,
  );

  daemonTest(
    "tne3n_web_mcp_cancel_only_for_a_token_that_allows_it",
    async () => {
      const root = join(dir, "project");
      await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root });
      await writeFile(
        join(root, ".kodel", "config.yaml"),
        "version: 1\ndecisions:\n  agent:\n    cancel_run: true\n",
      );
      const state = join(dir, "state");
      const tokens = new TokenStore(join(state, "web"));
      const full = await tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const reader = await tokens.add({ name: "phone", rights: ["see"], projects: "all" });
      const node = await startNode(root, state);
      const { url } = node;
      const readerClient = await connect(url, reader.token);
      const readOnly = (await readerClient.listTools()).tools.map((t) => t.name);
      await readerClient.close();
      expect(readOnly).toContain("manager_inbox");
      expect(readOnly).not.toContain("manager_cancel_run");

      const client = await connect(url, full.token);
      const served = (await client.listTools()).tools.map((t) => t.name);
      expect(served).toContain("manager_cancel_run");
      // a run that does not exist is refused; the call is audited with the token and the run
      const answer = await client.callTool({
        name: "manager_cancel_run",
        arguments: { run_id: "r_0mwaaaaaa_aaaa", reason: "a duplicate", instruction: "cancel it" },
      });
      expect(JSON.stringify(answer.content)).toContain("UNKNOWN_RUN");
      await client.close();
      expect(node.out()).toContain(
        `token ${full.info.id} "laptop" called manager_cancel_run (run r_0mwaaaaaa_aaaa)`,
      );
      expect(node.out()).not.toContain("a duplicate");
    },
    60_000,
  );

  daemonTest(
    "mstart_web_mcp_token_tools",
    async () => {
      const root = join(dir, "project");
      await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: root });
      // Tasks are always on, so a call can name a task; the keys are what serves the two acting tools.
      await writeFile(
        join(root, ".kodel", "config.yaml"),
        [
          "version: 1",
          "decisions:",
          "  agent:",
          "    start_task: true",
          "    stop_agent: true",
          "",
        ].join("\n"),
      );
      const state = join(dir, "state");
      const tokens = new TokenStore(join(state, "web"));
      const full = await tokens.add({ name: "laptop", rights: "all", projects: "all" });
      const reader = await tokens.add({ name: "phone", rights: ["see"], projects: "all" });
      const { url } = await startNode(root, state);
      const names = async (token: string) => {
        const client = await connect(url, token);
        const { tools } = await client.listTools();
        await client.close();
        return tools;
      };
      const manager = await names(full.token);
      const start = manager.find((t) => t.name === "manager_start_task");
      expect(start?.annotations?.readOnlyHint).toBe(false);
      expect(manager.map((t) => t.name)).toContain("manager_stop_agent");
      // A token that only reads is given neither; a client that asks for one is told there is none.
      expect((await names(reader.token)).map((t) => t.name)).not.toContain("manager_start_task");
      expect((await names(reader.token)).map((t) => t.name)).not.toContain("manager_stop_agent");
      const client = await connect(url, full.token);
      const missing = await client.callTool({
        name: "manager_start_task",
        arguments: { key: "KDL-999" },
      });
      await client.close();
      const text = (missing.content as { text: string }[])[0]?.text ?? "";
      expect(JSON.parse(text)).toMatchObject({ ok: false, code: "TASK_NOT_FOUND" });
    },
    60_000,
  );
});
