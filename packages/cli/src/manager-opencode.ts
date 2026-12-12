/**
 * The manager session of the node over opencode (written against opencode 2.0.32): the argv, the check that reads it
 * back, and the models opencode lists. A manager has no tool of its own: the rules of its session deny everything and
 * allow only the tools of the node's manager server (`kodel_<tool>`), the one MCP server of its config; the person's
 * own config and the project's are kept out as for a worker (`opencode-worker.ts`).
 *
 * What remains (TASK-3BXC, as for a worker): an agent that could read the password of its server could lift its
 * rules; reading it takes a shell, which the rules deny, and the holder ends the session as soon as its stream shows
 * the rules changed from outside kodel.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelChoice } from "@kodel-ai/pipeline-core";
import {
  OPENCODE_CONFIG_FLAG,
  OPENCODE_ENGINE,
  OPENCODE_KODEL_PREFIX,
  OPENCODE_RULES_FLAG,
  OPENCODE_SERVE,
  type OpencodeRule,
  opencodeConfig,
  opencodeEnv,
  opencodeLaunchOf,
} from "./opencode-worker";

/** The rules of a manager's session: everything denied, then each tool of the node's manager server allowed. */
export function opencodeManagerRules(served: readonly string[]): OpencodeRule[] {
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...served.map((name) => ({
      action: `${OPENCODE_KODEL_PREFIX}${name}`,
      resource: "*",
      effect: "allow" as const,
    })),
  ];
}

/** The argv of a manager over opencode: its server, kodel's config (the manager server only) and the manager's rules. */
export function opencodeManagerArgv(input: {
  mcpConfig: string;
  served: readonly string[];
}): string[] {
  return [
    OPENCODE_ENGINE,
    ...OPENCODE_SERVE,
    OPENCODE_CONFIG_FLAG,
    JSON.stringify(opencodeConfig(input.mcpConfig)),
    OPENCODE_RULES_FLAG,
    JSON.stringify(opencodeManagerRules(input.served)),
  ];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads a manager's opencode argv back: kodel's config with the manager's server only, and rules that allow nothing else. */
export function opencodeManagerArgvProblem(
  argv: readonly string[],
  served: readonly string[],
): string | undefined {
  if (argv[0] !== OPENCODE_ENGINE) return `the program is not ${OPENCODE_ENGINE}`;
  const launch = opencodeLaunchOf(argv);
  if (!launch.ok) return launch.problem;
  const extra = Object.keys(launch.config).filter(
    (key) => !["mcp", "snapshots", "share"].includes(key),
  );
  if (extra.length > 0) return `"${extra[0]}" of the config is not kodel's own`;
  const mcp = isObject(launch.config.mcp) ? launch.config.mcp : {};
  const servers = isObject(mcp.servers) ? mcp.servers : {};
  const names = Object.keys(servers);
  if (names.length !== 1 || names[0] !== "kodel")
    return "the config holds a server that is not kodel's";
  const server = servers.kodel;
  const command = isObject(server) && Array.isArray(server.command) ? server.command : [];
  const joined = command.map(String).join(" ");
  if (!joined.includes("mcp --role manager --node --session-required")) {
    return "the kodel server is not a manager's of the node";
  }
  if (isObject(server) && server.codemode !== false) return "the kodel server is in Code Mode";
  const [first, ...rest] = launch.rules;
  if (first?.action !== "*" || first.resource !== "*" || first.effect !== "deny") {
    return "the rules do not deny everything first";
  }
  const allowed = new Set(served.map((name) => `${OPENCODE_KODEL_PREFIX}${name}`));
  const bad = rest.find(
    (r) => r.effect !== "allow" || !allowed.has(r.action) || r.resource !== "*",
  );
  if (bad !== undefined) return `the rule ${bad.action} ${bad.resource} is not a manager's`;
  return undefined;
}

/** The lines of `opencode models` as kodel's models: each `provider/model`, its own name; opencode marks no default. */
export function opencodeModelsOf(printed: string): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const line of printed.split("\n")) {
    const id = line.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:@+/-]*$/.test(id)) continue;
    out.push({ id, label: id });
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * opencode's models, asked without a session: `opencode models --standalone` (a private server, not the person's
 * background one) with the person's config and the project's kept out, as a manager's session has them.
 */
export function probeOpencodeModels(input: {
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs?: number;
}): Promise<ModelChoice[] | undefined> {
  // an empty config folder of its own: the manager's folder stays empty
  const config = mkdtempSync(join(tmpdir(), "kodel-opencode-models-"));
  const env = {
    ...opencodeEnv(input.env),
    OPENCODE_CONFIG_DIR: config,
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
  };
  return new Promise((resolve) => {
    execFile(
      OPENCODE_ENGINE,
      ["models", "--standalone"],
      { cwd: input.cwd, env, timeout: input.timeoutMs ?? 30_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        rmSync(config, { recursive: true, force: true });
        if (error !== null) return resolve(undefined);
        const models = opencodeModelsOf(String(stdout));
        resolve(models.length > 0 ? models : undefined);
      },
    );
  });
}
