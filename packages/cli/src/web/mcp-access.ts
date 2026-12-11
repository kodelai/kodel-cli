/**
 * The node's MCP access as the window manages it (`docs/web.md`, "MCP access"): whether `/v1/node/mcp` is served, its
 * address, the groups a token may allow (the catalog, from the tools themselves) and the tokens. A paired device is the
 * person (TASK-PSBC), so it may do here what `kodel web token add|revoke` does at a terminal; every change is audited,
 * and a token's secret is shown once, in the answer that made it. A token never reaches these paths.
 *
 * Whether the endpoint is on is the node's own state, `<base>/web/mcp.json` (`v` 1), written when the person switches
 * it; while it was never switched, `kodel daemon run --mcp` says.
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { connectorRight, MCP_RIGHT_INFO, type McpRight } from "@kodel-ai/pipeline-core";
import type { AdminResult } from "./admin";
import { NODE_MCP_PATH } from "./mcp-http";
import { type McpToken, type TokenAccess, TokenStore } from "./tokens";

/** A group as the window shows it, with the tools it turns on (their names, for the person who looks). */
export interface McpRightView {
  id: string;
  label: string;
  description: string;
  always?: true;
  more?: true;
  warning?: string;
  tools: string[];
}

export interface McpAccessView {
  enabled: boolean;
  /** The address a client connects to; absent while the node knows none of its own. */
  url?: string;
  rights: McpRightView[];
  tokens: McpToken[];
}

export interface NodeMcpAccess {
  view(): Promise<AdminResult<{ access: McpAccessView }>>;
  setEnabled(enabled: boolean): Promise<AdminResult<{ access: McpAccessView }>>;
  add(
    input: { name: string } & TokenAccess,
  ): Promise<AdminResult<{ token: string; info: McpToken }>>;
  update(
    id: string,
    change: { name?: string } & Partial<TokenAccess>,
  ): Promise<AdminResult<{ info: McpToken }>>;
  revoke(id: string): Promise<AdminResult<{ revoked: string }>>;
}

/** Whether MCP access is on: the person's switch, else the flag the node was started with. */
export class McpSwitch {
  readonly file: string;
  constructor(
    dir: string,
    private readonly flag: boolean,
  ) {
    this.file = join(dir, "mcp.json");
  }

  async enabled(): Promise<boolean> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch {
      return this.flag;
    }
    try {
      const data = JSON.parse(text) as { v?: unknown; enabled?: unknown };
      return data.v === 1 && typeof data.enabled === "boolean" ? data.enabled : false;
    } catch {
      // A file that cannot be read keeps the endpoint closed: the narrower reading.
      return false;
    }
  }

  async set(enabled: boolean): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify({ v: 1, enabled }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
  }
}

const refused = (status: number, code: string, message: string) =>
  ({ ok: false, status, code, message }) as const;

export function nodeMcpAccess(input: {
  dir: string;
  flag: boolean;
  /** The node's address as a client reaches it (`--url`, else the first it listens on). */
  url: () => string | undefined;
  /** Every tool of the node's manager with its group (`rightOfTool`), and the connectors granted to it. */
  catalog: () => Promise<{ tools: { name: string; right: string }[]; connectors: string[] }>;
  tokens?: TokenStore;
  mcpSwitch?: McpSwitch;
}): NodeMcpAccess {
  const tokens = input.tokens ?? new TokenStore(input.dir);
  const mcpSwitch = input.mcpSwitch ?? new McpSwitch(input.dir, input.flag);
  const view = async (): Promise<McpAccessView> => {
    const { tools, connectors } = await input.catalog();
    const of = (right: string) => tools.filter((t) => t.right === right).map((t) => t.name);
    const rights: McpRightView[] = [
      ...MCP_RIGHT_INFO.map((info) => ({ ...info, tools: of(info.id as McpRight) })),
      ...connectors.map((id) => ({
        id: connectorRight(id),
        label: `Connector: ${id}`,
        description: "A connector granted to the node's manager.",
        more: true as const,
        tools: of(connectorRight(id)),
      })),
    ];
    const url = input.url();
    return {
      enabled: await mcpSwitch.enabled(),
      ...(url === undefined ? {} : { url: `${url.replace(/\/$/, "")}${NODE_MCP_PATH}` }),
      rights,
      tokens: await tokens.list(),
    };
  };
  return {
    view: async () => ({ ok: true, access: await view() }),
    setEnabled: async (enabled) => {
      await mcpSwitch.set(enabled);
      return { ok: true, access: await view() };
    },
    add: async (ask) => {
      const made = await tokens.add(ask);
      return { ok: true, ...made };
    },
    update: async (id, change) => {
      const info = await tokens.update(id, change);
      return info === undefined
        ? refused(404, "token_not_found", "No such token.")
        : { ok: true, info };
    },
    revoke: async (id) =>
      (await tokens.revoke(id))
        ? { ok: true, revoked: id }
        : refused(404, "token_not_found", "No such token."),
  };
}
