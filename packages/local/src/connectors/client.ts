/**
 * A connection to one connector over the MCP SDK's client (TASK-YX58): Streamable HTTP with a fall back to SSE for an
 * `http` connector, a child process for a `stdio` one. The secrets are put in here and nowhere else; they reach the
 * server in its headers or its environment, never an agent. A stdio connector gets only the variables its entry
 * names, and `PATH`, `HOME`, `LANG` and `TMPDIR` (the MCP SDK adds `LOGNAME`, `SHELL`, `TERM` and `USER`); its stderr is kept (its last 4 KB) for the reason of a failure,
 * with the secrets' values taken out.
 */
import { mkdir } from "node:fs/promises";
import {
  type CatalogEntry,
  type ConnectorCallResult,
  type ConnectorTool,
  fillSecrets,
  KodelError,
  MAX_CONNECTOR_TOOLS,
  type ProcessSandbox,
} from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/** How long a connection may take to open (a stdio server that installs itself with `npx` takes a while). */
export const CONNECT_TIMEOUT_MS = 60_000;
const STDERR_KEPT = 4 * 1024;
const PASSED_ENV = ["PATH", "HOME", "LANG", "TMPDIR"] as const;

export interface McpConnection {
  readonly id: string;
  listTools(signal?: AbortSignal): Promise<ConnectorTool[]>;
  callTool(
    tool: string,
    args: Record<string, unknown>,
    o: { signal: AbortSignal; timeoutMs: number },
  ): Promise<ConnectorCallResult>;
  close(): Promise<void>;
}

export interface ConnectInput {
  id: string;
  entry: CatalogEntry;
  /** The values of the secrets the entry names, by name. */
  secrets: Readonly<Record<string, string>>;
  /**
   * The folder a stdio connector starts in when its entry names none: its area, which the sandbox lets it write. It is
   * outside the state base (a sandboxed process never reaches that).
   */
  runDir: string;
  /**
   * The node's sandbox (TASK-M4CA) a stdio connector starts in: the person's `executor.sandbox`. A sandbox that cannot
   * be made refuses the connector (`CONNECTOR_UNAVAILABLE`), never starts it without one. Absent: no sandbox.
   */
  sandbox?: () => ProcessSandbox;
  /** The environment the stdio connector's `PATH`, `HOME`, `LANG` and `TMPDIR` come from. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

/** `text` with each secret's value replaced, so a server's error never carries one into a message. */
export function scrubSecrets(text: string, secrets: Readonly<Record<string, string>>): string {
  let out = text;
  for (const value of Object.values(secrets)) {
    if (value.length >= 4) out = out.split(value).join("***");
  }
  return out;
}

function failure(
  id: string,
  message: string,
  secrets: Readonly<Record<string, string>>,
): KodelError {
  return new KodelError(
    "CONNECTOR_UNAVAILABLE",
    `connector "${id}" ${scrubSecrets(message, secrets)}`,
    undefined,
    { connectors: [{ name: id, status: "unavailable" }] },
  );
}

/** The reason of a failure, with the HTTP status the SDK keeps apart from its message (`StreamableHTTPError.code`). */
const reason = (e: unknown): string => {
  if (e instanceof StreamableHTTPError && typeof e.code === "number" && e.code > 0) {
    return `HTTP ${e.code}: ${e.message}`;
  }
  return e instanceof Error ? e.message : String(e);
};

/** A refusal of the server (401, 403): an answer of a server that speaks this transport, not one that speaks SSE only. */
const refused = (e: unknown): boolean =>
  (e instanceof StreamableHTTPError && (e.code === 401 || e.code === 403)) ||
  /\b40[13]\b/.test(reason(e));

async function withTimeout<T>(what: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} took longer than ${Math.round(ms / 1000)} s`)),
      ms,
    );
  });
  try {
    return await Promise.race([what, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Open a connection; throws `CONNECTOR_UNAVAILABLE` with the reason (secrets taken out). */
export async function connectMcp(input: ConnectInput): Promise<McpConnection> {
  const { id, entry, secrets } = input;
  const timeoutMs = input.timeoutMs ?? CONNECT_TIMEOUT_MS;
  const fill = (template: string) => fillSecrets(template, secrets);
  let stderr = "";
  /** What the sandbox keeps for the connector's area, given back when the connection ends. */
  let release: () => Promise<void> = async () => {};
  const open = async (transport: Transport): Promise<Client> => {
    const client = new Client({ name: "kodel", version: "1" });
    try {
      await withTimeout(client.connect(transport), timeoutMs, "connecting");
      return client;
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  };
  let client: Client;
  const t = entry.transport;
  try {
    if (t.kind === "http") {
      const headers = Object.fromEntries(
        Object.entries(t.headers ?? {}).map(([k, v]) => [k, fill(v)]),
      );
      const url = new URL(t.url);
      try {
        client = await open(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
      } catch (error) {
        // An older server speaks SSE only; an answer of 401/403 is not that, and is reported as it is.
        if (refused(error)) throw error;
        client = await open(new SSEClientTransport(url, { requestInit: { headers } }));
      }
    } else if (t.kind === "stdio") {
      const base = input.env ?? process.env;
      const env: Record<string, string> = {};
      for (const name of PASSED_ENV) {
        const value = base[name];
        if (value !== undefined) env[name] = value;
      }
      for (const [k, v] of Object.entries(t.env ?? {})) env[k] = fill(v);
      const cwd = t.cwd ?? input.runDir;
      if (t.cwd === undefined) await mkdir(cwd, { recursive: true, mode: 0o700 });
      let spawn = { argv: [...t.command], cwd, env };
      if (input.sandbox !== undefined) {
        let sandbox: ProcessSandbox;
        try {
          sandbox = input.sandbox();
        } catch (error) {
          throw new Error(`the node's sandbox cannot start it: ${reason(error)}`);
        }
        spawn = sandbox.wrap({ ...spawn, area: cwd });
        release = () => sandbox.release(cwd);
      }
      const [command = "", ...args] = spawn.argv;
      const transport = new StdioClientTransport({
        command,
        args,
        env: spawn.env,
        cwd: spawn.cwd,
        stderr: "pipe",
      });
      transport.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_KEPT);
      });
      client = await open(transport);
    } else {
      throw new Error("a plugin's tools are reached through its process, not over MCP");
    }
  } catch (error) {
    await release().catch(() => undefined);
    if (error instanceof KodelError && error.code === "CONFIG_INVALID") {
      throw failure(id, `cannot be reached: ${error.message}`, secrets);
    }
    const tail = stderr.trim() === "" ? "" : `; its output: ${stderr.trim().slice(-500)}`;
    throw failure(id, `cannot be reached: ${reason(error)}${tail}`, secrets);
  }

  return {
    id,
    async listTools(signal) {
      const tools: ConnectorTool[] = [];
      let cursor: string | undefined;
      try {
        do {
          const page = await client.listTools(cursor === undefined ? {} : { cursor }, {
            ...(signal === undefined ? {} : { signal }),
            timeout: timeoutMs,
          });
          for (const tool of page.tools) {
            tools.push({
              name: tool.name,
              ...(tool.description === undefined ? {} : { description: tool.description }),
              input_schema: tool.inputSchema as Record<string, unknown>,
              ...(tool.annotations?.readOnlyHint === undefined
                ? {}
                : { read_only: tool.annotations.readOnlyHint }),
            });
          }
          cursor = page.nextCursor;
          if (tools.length > MAX_CONNECTOR_TOOLS) {
            throw new Error(`lists more than ${MAX_CONNECTOR_TOOLS} tools`);
          }
        } while (cursor !== undefined);
      } catch (error) {
        throw failure(id, `did not list its tools: ${reason(error)}`, secrets);
      }
      return tools;
    },
    async callTool(tool, args, o) {
      try {
        const result = await client.callTool({ name: tool, arguments: args }, undefined, {
          signal: o.signal,
          timeout: o.timeoutMs,
        });
        return {
          content: Array.isArray(result.content) ? result.content : [],
          ...(result.isError === true ? { isError: true } : {}),
          ...(result.structuredContent === undefined
            ? {}
            : { structuredContent: result.structuredContent as Record<string, unknown> }),
        };
      } catch (error) {
        throw failure(id, `failed to answer ${tool}: ${reason(error)}`, secrets);
      }
    },
    async close() {
      await client.close().catch(() => undefined);
      await release().catch(() => undefined);
    },
  };
}
