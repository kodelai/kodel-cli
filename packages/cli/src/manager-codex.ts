/**
 * The manager session of the node over codex (written against codex 0.165.0): the argv, the check that reads it back,
 * and the models codex lists. A manager has no run, no worktree and no tool of its own: its only tools are those of the
 * node's manager server. codex has no allow list a flag reaches, so the closure is its feature switches, tried on a
 * real codex (2026-12-11, `docs/engines.md`):
 *
 * - `features.shell_tool` and `features.unified_exec` off: there is no shell; codex's own `exec` (its code mode, through
 *   which it calls MCP tools, so it stays on) has no file system, no process and no network;
 * - every turn read-only (`sdk.readOnly`): the `apply_patch` that code mode still offers is refused by the sandbox
 *   (`include_apply_patch_tool=false` takes it off the top level only);
 * - web search, images, the browsers, computer use, local automation, sleep, skills and their installs, tool
 *   suggestions, goals, multi-agent, remote plugins, workspace dependencies and shell snapshots off;
 * - only a codex of a checked version (`CODEX_MANAGER_VERSIONS`): a newer one may bring a tool on by default;
 * - the person's hooks, notify, plugins and apps off (`CODEX_ISOLATION`), and every MCP server of the person's config
 *   off for the thread, as for a worker; `approvalPolicy: never`: what codex still asks is refused by the holder.
 *
 * What remains: codex's collaboration tools (a sub-agent gets the same switches and sandbox, and could run nothing when
 * tried), and its MCP resource tools over the node's server only.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EFFORTS, type Effort, type ModelChoice } from "@kodel-ai/pipeline-core";
import {
  CODEX_ENGINE,
  CODEX_ISOLATION,
  CodexRpc,
  codexEnv,
  codexKodelServer,
  openEngineSocket,
} from "./codex-worker";

/** The switches that take codex's own tools away from a manager. */
export const CODEX_MANAGER_CLOSURE: readonly string[] = [
  "features.shell_tool=false",
  "features.unified_exec=false",
  "include_apply_patch_tool=false",
  'web_search="disabled"',
  "features.view_image=false",
  "features.image_generation=false",
  "features.computer_use=false",
  "features.browser_use=false",
  "features.sleep_tool=false",
  "features.skill_search=false",
  "features.tool_suggest=false",
  "features.goals=false",
  "features.multi_agent=false",
  "features.multi_agent_v2=false",
  "features.in_app_browser=false",
  "features.in_app_local_automation=false",
  "features.browser_use_external=false",
  "features.browser_use_full_cdp_access=false",
  "features.workspace_dependencies=false",
  "features.skill_mcp_dependency_install=false",
  "features.remote_plugin=false",
  "features.shell_snapshot=false",
];

/**
 * The versions of codex the closure was checked against (`major.minor`): the closure switches named features off, so a
 * codex that adds one on by default could hand a manager a tool. Another version is refused until it is checked.
 */
export const CODEX_MANAGER_VERSIONS: readonly string[] = ["0.165"];

/** Why a codex of this version cannot be a manager; none when its closure was checked against it. */
export function codexManagerVersionProblem(version: string | undefined): string | undefined {
  if (version === undefined) return "the version of codex could not be read";
  const minor = version.split(".").slice(0, 2).join(".");
  if (CODEX_MANAGER_VERSIONS.includes(minor)) return undefined;
  return `codex ${version} is not a version the manager's closure was checked against (${CODEX_MANAGER_VERSIONS.map((v) => `${v}.x`).join(", ")}): docs/engines.md`;
}

const CODEX_SERVE = ["app-server", "--listen", "ws://127.0.0.1:0", "--ws-auth", "capability-token"];

/** The words that make the kodel server of the argv a manager's of the node. */
const MANAGER_SERVER_WORDS = ['"mcp"', '"--role","manager"', '"--node"', '"--session-required"'];

/** The argv of a manager over codex: its app-server, the person's own off, codex's own tools off, kodel's server. */
export function codexManagerArgv(input: { mcpConfig: string }): string[] {
  return [
    CODEX_ENGINE,
    ...CODEX_SERVE,
    ...CODEX_ISOLATION.flatMap((key) => ["-c", key]),
    ...CODEX_MANAGER_CLOSURE.flatMap((key) => ["-c", key]),
    "-c",
    codexKodelServer(input.mcpConfig),
  ];
}

/** Reads a manager's codex argv back: every element kodel's own, every switch of the closure there, the server a manager's. */
export function codexManagerArgvProblem(argv: readonly string[]): string | undefined {
  if (argv[0] !== CODEX_ENGINE) return `the program is not ${CODEX_ENGINE}`;
  for (const [i, element] of CODEX_SERVE.entries()) {
    if (argv[i + 1] !== element) return `"${element}" is missing`;
  }
  const rest = argv.slice(CODEX_SERVE.length + 1);
  const seen = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    const value = rest[i + 1];
    if (flag !== "-c" || value === undefined) return `"${flag ?? ""}" is not kodel's own`;
    if (CODEX_ISOLATION.includes(value) || CODEX_MANAGER_CLOSURE.includes(value)) {
      seen.add(value);
      continue;
    }
    if (value.startsWith("mcp_servers.kodel={")) {
      for (const word of MANAGER_SERVER_WORDS) {
        if (!value.includes(word))
          return `the kodel server is not a manager's (${word} is missing)`;
      }
      seen.add("kodel");
      continue;
    }
    return `"-c ${value.split("=")[0] ?? ""}" is not kodel's own`;
  }
  for (const key of [...CODEX_ISOLATION, ...CODEX_MANAGER_CLOSURE, "kodel"]) {
    if (!seen.has(key)) return `"${key}" is missing`;
  }
  return undefined;
}

/**
 * codex's `model/list` as kodel's models: the hidden ones left out, the efforts kodel knows, the default model and each
 * one's default effort marked.
 */
export function codexModelsOf(answer: unknown): ModelChoice[] {
  const data =
    typeof answer === "object" &&
    answer !== null &&
    Array.isArray((answer as { data?: unknown }).data)
      ? ((answer as { data: unknown[] }).data as Record<string, unknown>[])
      : [];
  const out: ModelChoice[] = [];
  for (const m of data.slice(0, 64)) {
    if (typeof m !== "object" || m === null || m.hidden === true) continue;
    const id = typeof m.model === "string" ? m.model : typeof m.id === "string" ? m.id : undefined;
    if (id === undefined || id === "") continue;
    const levels = Array.isArray(m.supportedReasoningEfforts)
      ? (m.supportedReasoningEfforts as unknown[]).map((e) =>
          typeof e === "object" && e !== null
            ? (e as { reasoningEffort?: unknown }).reasoningEffort
            : e,
        )
      : [];
    const efforts = EFFORTS.filter((e: Effort) => levels.includes(e));
    const usual = efforts.find((e) => e === m.defaultReasoningEffort);
    out.push({
      id,
      label: typeof m.displayName === "string" && m.displayName !== "" ? m.displayName : id,
      ...(typeof m.description === "string" && m.description !== ""
        ? { description: m.description }
        : {}),
      ...(efforts.length === 0 ? {} : { efforts }),
      ...(usual === undefined ? {} : { default_effort: usual }),
      ...(m.isDefault === true ? { default: true as const } : {}),
    });
  }
  return out;
}

const PORT = /ws:\/\/127\.0\.0\.1:(\d+)/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the escape is what is stripped
const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * codex's models, asked without a thread: its app-server (the person's own off) answers `initialize` and `model/list`
 * and is ended. Nothing when it did not answer in time.
 */
export async function probeCodexModels(input: {
  env: Record<string, string | undefined>;
  cwd: string;
  timeoutMs?: number;
}): Promise<ModelChoice[] | undefined> {
  const timeoutMs = input.timeoutMs ?? 20_000;
  const token = randomBytes(32).toString("base64url");
  const hash = createHash("sha256").update(token).digest("hex");
  const child = spawn(
    CODEX_ENGINE,
    [...CODEX_SERVE, ...CODEX_ISOLATION.flatMap((key) => ["-c", key]), "--ws-token-sha256", hash],
    { cwd: input.cwd, env: codexEnv(input.env), stdio: ["ignore", "ignore", "pipe"] },
  );
  let rpc: CodexRpc | undefined;
  const end = () => {
    rpc?.close();
    child.kill("SIGTERM");
  };
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("codex did not say where it listens")),
        timeoutMs,
      );
      let heard = "";
      child.once("error", reject);
      child.once("close", () => reject(new Error("codex ended")));
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        heard = (heard + chunk.replace(ANSI, "")).slice(-4096);
        const found = PORT.exec(heard)?.[1];
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(Number(found));
        }
      });
    });
    const ws = await openEngineSocket(`ws://127.0.0.1:${port}`, token, timeoutMs);
    rpc = new CodexRpc(ws, { message: () => {}, close: () => {} }, timeoutMs);
    await rpc.request("initialize", {
      clientInfo: { name: "kodel", title: "kodel", version: "1" },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    rpc.notify("initialized");
    const models = codexModelsOf(await rpc.request("model/list", {}));
    return models.length > 0 ? models : undefined;
  } catch {
    return undefined;
  } finally {
    end();
  }
}
