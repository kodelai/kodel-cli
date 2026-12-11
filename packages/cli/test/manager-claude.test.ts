import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentProfile } from "../src/agent-profiles";
import { claudeProfile } from "../src/claude-worker";
import {
  claudeManagerArgv,
  claudeManagerArgvProblem,
  claudeManagerMcpConfig,
  managerAllowlist,
  managerDenylist,
} from "../src/manager-claude";
import {
  claudeManagerEngine,
  createNodeManagers,
  managerIdleStopMs,
  type NodeManagersDeps,
  withTestSleep,
} from "../src/manager-engines";
import { MANAGER_NODE_TOOL_NAMES } from "../src/manager-node-server";
import type { ManagerService } from "../src/manager-service";

const UUID = "11111111-2222-4333-8444-555555555555";
const mcp = claudeManagerMcpConfig({
  exec: "/bin/kodel",
  args: ["/x/kodel.js"],
  env: { KODEL_STATE_DIR: "/s" },
});
const argvOf = (extra: { sessionId?: string; resume?: string; model?: string } = {}) =>
  claudeManagerArgv({ mcpConfig: mcp, served: MANAGER_NODE_TOOL_NAMES, ...extra });
const problem = (argv: string[]) =>
  claudeManagerArgvProblem(argv, { program: "claude", served: MANAGER_NODE_TOOL_NAMES });

describe("jegn the claude manager (stage 4)", () => {
  test("jegn_claude_manager_argv_is_closed_to_the_tools_of_the_node_server", () => {
    const argv = argvOf({ sessionId: UUID, model: "opus" });
    expect(argv[0]).toBe("claude");
    const at = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(argv).toContain("--strict-mcp-config");
    expect(at("--tools")).toBe("");
    expect(at("--permission-mode")).toBe("dontAsk");
    expect(at("--permission-prompts")).toBe("none");
    expect(at("--session-id")).toBe(UUID);
    expect(at("--model")).toBe("opus");
    // only mcp__kodel__ tools are allowed, all of them the node server's, and no plain tool
    const allowed = String(at("--allowedTools")).split(",");
    expect(allowed).toEqual(managerAllowlist(MANAGER_NODE_TOOL_NAMES));
    expect(allowed.every((name) => name.startsWith("mcp__kodel__"))).toBe(true);
    // the built-in tools are denied as a second layer
    const denied = String(at("--disallowedTools")).split(",");
    for (const tool of ["Bash", "Edit", "Write", "Read", "WebFetch", "WebSearch", "Agent"]) {
      expect(denied).toContain(tool);
    }
    expect(denied).toEqual(managerDenylist());
    // no prompt in the argv: the holder sends each turn
    expect(argv.some((word) => word.includes("Kodel manager session"))).toBe(false);
    expect(problem(argv)).toBeUndefined();
    expect(argvOf({ resume: UUID })).toContain("--resume");
    expect(problem(argvOf({ resume: UUID }))).toBeUndefined();
  });

  test("jegn_claude_manager_mcp_config_has_one_server_in_node_mode_and_no_root_or_token", () => {
    const config = JSON.parse(mcp) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    };
    expect(Object.keys(config.mcpServers)).toEqual(["kodel"]);
    const server = config.mcpServers.kodel as { args: string[]; env?: Record<string, string> };
    expect(server.args.slice(-5)).toEqual([
      "mcp",
      "--role",
      "manager",
      "--node",
      "--session-required",
    ]);
    expect(server.args).not.toContain("--root");
    expect(JSON.stringify(config)).not.toMatch(/token|kodel_[a-z0-9]{6}/i);
    expect(server.env).toEqual({ KODEL_STATE_DIR: "/s" });
  });

  test("jegn_claude_manager_argv_is_read_back_and_refused_when_it_is_not_a_manager", () => {
    const good = argvOf({ sessionId: UUID });
    // `--tools ""` is required, and must be empty
    const without = good.filter((_, i) => !(good[i] === "--tools" || good[i - 1] === "--tools"));
    expect(problem(without)).toContain("--tools");
    const open = [...good];
    open[open.indexOf("--tools") + 1] = "Bash";
    expect(problem(open)).toContain("--tools");
    // a worker's argv (a built-in tool in the allow list) is not a manager's
    const worker = [...good];
    const allowedAt = worker.indexOf("--allowedTools") + 1;
    worker[allowedAt] = `${worker[allowedAt]},Bash`;
    expect(problem(worker)).toContain("Bash");
    // another permission mode
    const loose = [...good];
    loose[loose.indexOf("--permission-mode") + 1] = "auto";
    expect(problem(loose)).toContain("dontAsk");
    // a flag kodel does not give
    expect(problem([...good, "--dangerously-skip-permissions"])).toBeDefined();
  });

  const engineDeps = (over: Partial<NodeManagersDeps> = {}): NodeManagersDeps => ({
    base: "/state",
    environment: {
      PATH: "/usr/bin",
      HOME: "/h",
      ANTHROPIC_API_KEY: "sk-secret",
      KODEL_STATE_DIR: "/state",
    },
    self: { exec: "/bin/kodel", args: ["/x/kodel.js"] },
    sessions: {} as never,
    registry: async () => ({ projects: [] }),
    exec: async () => ({ stdout: '{"loggedIn": true}', stderr: "", code: 0 }),
    uuid: () => UUID,
    ...over,
  });

  test("jegn_claude_manager_engine_is_listed_only_when_ready_found_and_signed_in", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kodel-claude-bin-"));
    const ready = { ...claudeProfile, managerReady: true } as AgentProfile;
    const profile = (name: string) => (name === "claude" ? ready : undefined);
    // a profile that is not ready (no real run recorded for it) is not listed; the real claude entry is ready
    expect(claudeProfile.managerReady).toBe(true);
    expect(
      await claudeManagerEngine(
        engineDeps({ profile: () => ({ ...claudeProfile, managerReady: false }) as AgentProfile }),
      ).unavailable(),
    ).toContain("not recorded");
    // ready but no program on the PATH
    expect(
      await claudeManagerEngine(engineDeps({ profile, environment: { PATH: dir } })).unavailable(),
    ).toContain("PATH");
    // a program and a sign-in known to be missing
    const { writeFile, chmod } = await import("node:fs/promises");
    await writeFile(join(dir, "claude"), "#!/bin/sh\n");
    await chmod(join(dir, "claude"), 0o755);
    const env = { PATH: dir };
    const out = await claudeManagerEngine(
      engineDeps({
        profile,
        environment: env,
        exec: async () => ({ stdout: '{"loggedIn": false}', stderr: "", code: 0 }),
      }),
    ).unavailable();
    expect(out).toContain("not signed in");
    // a sign-in that cannot be told does not refuse
    const unknown = await claudeManagerEngine(
      engineDeps({
        profile,
        environment: env,
        exec: async () => ({ stdout: "?", stderr: "", code: 0 }),
      }),
    ).unavailable();
    expect(unknown).toBeUndefined();
    // a manager: block that is wrong switches the managers off with its reason
    const broken = await claudeManagerEngine(
      engineDeps({
        profile,
        environment: env,
        registry: async () => ({ projects: [], managerProblem: "manager.engines: bad" }),
      }),
    ).unavailable();
    expect(broken).toContain("manager.engines: bad");
  });

  test("jegn_claude_manager_spec_passes_no_secret_and_no_kodel_variable_to_the_engine", async () => {
    const ready = { ...claudeProfile, managerReady: true } as AgentProfile;
    const engine = claudeManagerEngine(engineDeps({ profile: () => ready }));
    const spec = await engine.spec({ prompt: "rules\n\nhi", personText: "hi", sessionId: UUID });
    // the engine's environment is the worker profile's: no KODEL_* variable (the mark is added by the holder)
    expect(Object.keys(spec.env ?? {}).some((name) => name.startsWith("KODEL_"))).toBe(false);
    // the MCP server gets the state base and the non-secret variables, never a key
    const config = String(spec.argv?.[spec.argv.indexOf("--mcp-config") + 1]);
    expect(config).toContain('"KODEL_STATE_DIR":"/state"');
    expect(config).toContain('"PATH":"/usr/bin"');
    expect(config).not.toContain("sk-secret");
    expect(spec.sdk).toMatchObject({
      engine: "claude",
      permissions: "dontAsk",
      prompt: "rules\n\nhi",
      personText: "hi",
      session: UUID,
    });
    // the holder looks at the agents the conversation started (kind children), with the same state base and no key
    expect(spec.sdk?.wake?.kind).toBe("children");
    expect(spec.sdk?.wake?.argv.at(-1)).toBe("manager-children");
    expect(JSON.stringify(spec.sdk?.wake)).not.toContain("sk-secret");
  });

  test("voice_manager_test_sleep_reaches_the_server_and_its_allow_list_only_when_set", async () => {
    const ready = { ...claudeProfile, managerReady: true } as AgentProfile;
    const input = { prompt: "rules\n\nhi", personText: "hi", sessionId: UUID };
    const plain = await claudeManagerEngine(engineDeps({ profile: () => ready })).spec(input);
    expect(JSON.stringify(plain.argv)).not.toContain("debug_sleep");
    const slow = await claudeManagerEngine(
      engineDeps({
        profile: () => ready,
        environment: { PATH: "/usr/bin", KODEL_MANAGER_TEST_SLEEP_S: "60" },
      }),
    ).spec(input);
    const config = String(slow.argv?.[slow.argv.indexOf("--mcp-config") + 1]);
    expect(config).toContain('"KODEL_MANAGER_TEST_SLEEP_S":"60"');
    expect(JSON.stringify(slow.argv)).toContain("mcp__kodel__debug_sleep");
    // the engine itself still gets no KODEL_* variable
    expect(Object.keys(slow.env ?? {}).some((name) => name.startsWith("KODEL_"))).toBe(false);
  });

  test("jegn_claude_manager_model_is_the_conversations_choice_in_argv_and_sdk", async () => {
    const ready = { ...claudeProfile, managerReady: true } as AgentProfile;
    const input = { prompt: "rules\n\nhi", personText: "hi", sessionId: UUID };
    const engine = claudeManagerEngine(engineDeps({ profile: () => ready }));
    const none = await engine.spec(input);
    expect(none.argv).not.toContain("--model");
    expect(none.sdk?.model).toBeUndefined();
    const set = await engine.spec({ ...input, model: "opus", effort: "high" });
    expect(set.argv?.[(set.argv?.indexOf("--model") ?? -2) + 1]).toBe("opus");
    expect(set.sdk?.model).toBe("opus");
    // the effort too, one value for both; the argv is read back with it
    expect(set.argv?.[(set.argv?.indexOf("--effort") ?? -2) + 1]).toBe("high");
    expect(set.sdk?.effort).toBe("high");
  });
});

describe("mgro the person's settings reach a manager's session", () => {
  const ready = { ...claudeProfile, managerReady: true } as AgentProfile;
  const input = { prompt: "rules\n\nhi", personText: "hi", sessionId: UUID };
  const deps = (over: Partial<NodeManagersDeps> = {}): NodeManagersDeps => ({
    base: "/state",
    environment: { PATH: "/usr/bin", HOME: "/h" },
    self: { exec: "/bin/kodel", args: ["/x/kodel.js"] },
    sessions: {} as never,
    registry: async () => ({ projects: [] }),
    exec: async () => ({ stdout: '{"loggedIn": true}', stderr: "", code: 0 }),
    uuid: () => UUID,
    profile: () => ready,
    ...over,
  });

  test("mgro_sleep_and_wake_come_from_the_manager_block_and_the_environment_wins", async () => {
    const none = await claudeManagerEngine(deps()).spec(input);
    expect(none.sdk?.idle_stop_ms).toBe(15 * 60_000);
    expect(none.sdk?.wake?.kind).toBe("children");
    const set = await claudeManagerEngine(
      deps({
        registry: async () => ({ projects: [], manager: { idle_stop_s: 3600, wake: false } }),
      }),
    ).spec(input);
    expect(set.sdk?.idle_stop_ms).toBe(3_600_000);
    // the wake-up off: no watcher at all
    expect(set.sdk?.wake).toBeUndefined();
    const env = await claudeManagerEngine(
      deps({
        environment: { PATH: "/usr/bin", KODEL_SESSION_IDLE_STOP_S: "120" },
        registry: async () => ({ projects: [], manager: { idle_stop_s: 3600 } }),
      }),
    ).spec(input);
    expect(env.sdk?.idle_stop_ms).toBe(120_000);
    expect(managerIdleStopMs({}, undefined)).toBe(15 * 60_000);
  });

  test("mgro_settings_are_read_and_saved_through_the_service", async () => {
    let manager: { instructions?: string; idle_stop_s?: number; wake?: boolean } = {};
    const changes: unknown[] = [];
    const service = createNodeManagers(
      deps({
        base: await mkdtemp(join(tmpdir(), "kodel-mgs-")),
        sessions: { list: async () => [] } as never,
        registry: async () => ({ projects: [], manager }),
        saveSettings: async (change) => {
          changes.push(change);
          manager = { instructions: change.instructions ?? "", wake: change.wake ?? true };
        },
      }),
    );
    expect(await service.settings?.()).toEqual({ instructions: "", idle_stop_s: 900, wake: true });
    expect(await service.setSettings?.({ instructions: "Be brief.", wake: false })).toEqual({
      instructions: "Be brief.",
      idle_stop_s: 900,
      wake: false,
    });
    expect(changes).toEqual([{ instructions: "Be brief.", wake: false }]);
  });
});

describe("a test of slow answers", () => {
  test("voice_manager_test_sleep_note_rides_on_every_message", async () => {
    const seen: string[] = [];
    const service = {
      start: async (input: { text: string }) => {
        seen.push(input.text);
        return { id: "m1" };
      },
      send: async (_id: string, input: { text: string }) => {
        seen.push(input.text);
      },
      list: async () => [],
    } as unknown as ManagerService;
    const slow = withTestSleep(service, 60);
    await slow.start({ text: "What waits?" });
    await slow.send("m1", { text: "And now?" });
    expect(seen[0]).toStartWith("What waits?\n\n");
    for (const text of seen) expect(text).toContain("call debug_sleep with seconds 60 first");
    // what is not a message passes through
    expect(await slow.list()).toEqual([]);
  });
});
