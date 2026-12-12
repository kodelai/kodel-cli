/**
 * TASK-YX58: a session that develops a plugin on the node. Its engine's start (the sandbox's area is the plugin's
 * working folder, the file tools and the plugin-dev server's tools, nothing that decides), its first prompt (the skill
 * `kodel-plugin` first), its name `kp-<n>`, and its server: check the folder, try a tool, list the versions.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acceptDevPlugin,
  createDevPlugin,
  devPaths,
  listVersions,
  type PipesSessionAdapter,
  snapshotDevPlugin,
  tryPluginTool,
} from "@kodel-ai/local";
import {
  type SessionEvent,
  type SessionListEntry,
  type SessionSpec,
  type StartResult,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PLUGIN_DEV_RULES } from "../src/plugin-dev-rules";
import { createPluginDevServer, PLUGIN_DEV_TOOL_NAMES } from "../src/plugin-dev-server";
import {
  claudePluginDevEngine,
  createPluginDevSessions,
  type PluginDevDeps,
  pluginDevAllowlist,
  pluginDevDenylist,
} from "../src/plugin-dev-sessions";

let base: string;
let bin: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kodel-pdsess-")));
  bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "claude"), 0o755);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

/** A place of sessions that remembers what it was asked to start, and whose sessions answer at once. */
function fakeSessions(started: SessionSpec[]): PipesSessionAdapter {
  const rows: { id: string; name?: string; feed: SessionEvent[] }[] = [];
  return {
    capabilities: () => ({
      pty: false,
      send: true,
      attach: false,
      lastOutputAt: true,
      streams: true,
      sdk: true,
    }),
    list: async (): Promise<SessionListEntry[]> =>
      rows.map((r) => ({
        id: r.id,
        ...(r.name === undefined ? {} : { name: r.name }),
        status: { state: "running" },
        mode: "sdk" as const,
        agent: { engine: "claude" },
      })),
    status: async () => ({ state: "running" }),
    feed: async (id: string) => rows.find((r) => r.id === id)?.feed ?? [],
    start: async (spec: SessionSpec) => {
      started.push(spec);
      const id = `a_${String(rows.length + 1).padStart(9, "0")}_0000`;
      const ev = (seq: number, type: string, extra: Record<string, unknown>) =>
        ({
          v: 2,
          id: "00000000-0000-7000-8000-000000000000",
          seq,
          ts: 1,
          type,
          ...extra,
        }) as SessionEvent;
      rows.push({
        id,
        ...(spec.name === undefined ? {} : { name: spec.name }),
        feed: [
          ev(1, "session.started", {
            engine: "claude",
            nativeId: "x",
            permissions: "dontAsk",
            capabilities: sdkCapabilities(),
          }),
          ev(2, "message.completed", { turn: 1, text: "ok" }),
        ],
      });
      return { id, ...(spec.name === undefined ? {} : { name: spec.name }) } as StartResult;
    },
  } as unknown as PipesSessionAdapter;
}

const deps = (over: Partial<PluginDevDeps> = {}, started: SessionSpec[] = []): PluginDevDeps => ({
  base,
  environment: { PATH: bin, HOME: base, ANTHROPIC_API_KEY: "test-key" },
  self: { exec: "/usr/bin/node", args: ["/opt/kodel.js"] },
  sessionsOf: () => fakeSessions(started),
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  uuid: () => "11111111-1111-4111-8111-111111111111",
  sandbox: async () => ({ mode: "disk", read_paths: [], write_paths: [] }),
  ...over,
});

describe("TASK-YX58 a session that develops a plugin", () => {
  test("yx58_its_engine_works_in_the_plugins_folder_in_the_sandbox_with_its_tools_only", async () => {
    await createDevPlugin(base, "weather");
    const engine = claudePluginDevEngine(deps(), "weather");
    expect(await engine.unavailable()).toBeUndefined();
    const spec = await engine.spec({
      prompt: "p",
      personText: "hi",
      sessionId: "11111111-1111-4111-8111-111111111111",
    });
    expect(spec.sandbox?.area).toBe(devPaths(base, "weather").work);
    expect(spec.sandbox?.stateBase).toBe(base);
    // Its server is the plugin-dev role of this build, run by the holder outside the sandbox.
    expect(spec.sdk?.mcp?.argv).toEqual([
      "/usr/bin/node",
      "/opt/kodel.js",
      "mcp",
      "--role",
      "plugin-dev",
      "--plugin",
      "weather",
    ]);
    expect(spec.sdk?.mcp?.env.KODEL_STATE_DIR).toBe(base);
    expect(JSON.stringify(spec.sdk?.mcp?.env)).not.toContain("test-key");
    const argv = spec.argv ?? [];
    const allowed = argv[argv.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    expect(allowed).toEqual(pluginDevAllowlist());
    expect(allowed).toContain("mcp__kodel__plugin_try_tool");
    expect(allowed.some((t) => t.includes("decide") || t === "Agent" || t === "WebFetch")).toBe(
      false,
    );
    const denied = argv[argv.indexOf("--disallowedTools") + 1] ?? "";
    expect(denied).toContain("mcp__kodel__pipeline_decide_gate");
    expect(denied).toContain("Bash(*kodel* plugin accept*)");
    expect(denied).toContain("Bash(*node.sock*)");
    expect(pluginDevDenylist()).toContain("WebFetch");
  });

  test("yx58_with_the_sandbox_off_it_has_no_area_and_without_a_sign_in_it_does_not_start", async () => {
    await createDevPlugin(base, "weather");
    const none = claudePluginDevEngine(
      deps({ sandbox: async () => ({ mode: "none", read_paths: [], write_paths: [] }) }),
      "weather",
    );
    expect((await none.spec({ prompt: "p", personText: "hi" })).sandbox).toBeUndefined();
    const unsigned = claudePluginDevEngine(
      deps({ environment: { PATH: bin, HOME: base } }),
      "weather",
    );
    expect(await unsigned.unavailable()).toContain("kodel agent login claude");
  });

  test("yx58_a_conversation_starts_with_the_skill_as_kp_1_in_the_working_folder", async () => {
    await createDevPlugin(base, "weather");
    const started: SessionSpec[] = [];
    const sessions = createPluginDevSessions(deps({}, started));
    const service = await sessions.of("weather");
    const view = await service.start({ text: "a tool that says the weather" });
    expect(view.name).toBe("kp-1");
    const spec = started[0];
    expect(spec?.name).toBe("kp-1");
    expect(spec?.cwd).toBe(devPaths(base, "weather").work);
    expect(spec?.sdk?.prompt.startsWith(PLUGIN_DEV_RULES)).toBe(true);
    expect(spec?.sdk?.prompt.endsWith("a tool that says the weather")).toBe(true);
    expect(spec?.sdk?.personText).toBe("a tool that says the weather");
    await expect(sessions.of("nope")).rejects.toThrow(/not developed/);
    await expect(sessions.of("../x")).rejects.toThrow(/not a plugin id/);
  });

  test("yx58_its_server_checks_the_folder_tries_a_tool_and_lists_the_versions", async () => {
    await createDevPlugin(base, "weather");
    const work = devPaths(base, "weather").work;
    const server = createPluginDevServer({
      version: "0.0.0",
      plugin: "weather",
      work,
      check: async () => {
        const snap = await snapshotDevPlugin(base, "weather");
        await snap.dispose();
        return { next: snap.next, tools: (snap.inspected.manifest.tools ?? []).map((t) => t.name) };
      },
      tryTool: (input) =>
        tryPluginTool({ folder: work, tool: input.tool, args: input.args, signal: input.signal }),
      versions: () => listVersions(base, "weather"),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(b);
    const listed = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(listed).toEqual([...PLUGIN_DEV_TOOL_NAMES].sort());
    const said = async (name: string, args: Record<string, unknown> = {}) =>
      JSON.parse(
        ((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]
          ?.text ?? "null",
      );
    expect(await said("plugin_check")).toEqual({ next: 1, tools: ["hello"] });
    const tried = await said("plugin_try_tool", { tool: "hello", args: { name: "Ann" } });
    expect(tried.ok).toBe(true);
    expect(JSON.stringify(tried.result)).toContain("Hello, Ann!");
    expect(await said("plugin_versions")).toEqual([]);
    await acceptDevPlugin(base, "weather", { via: { kind: "terminal" }, now: new Date() });
    expect((await said("plugin_versions")).length).toBe(1);
    await client.close();
  });
});
