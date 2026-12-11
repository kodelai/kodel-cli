/**
 * Review 2026-12-11: a session that develops a plugin on the node (TASK-YX58). Its server's refusals and error
 * mapping, the next free `kp-<n>` when a name is taken, and what a try of a tool may reach.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevPlugin, type PipesSessionAdapter, tryPluginTool } from "@kodel-ai/local";
import {
  KodelError,
  SessionError,
  type SessionListEntry,
  type SessionSpec,
  type StartResult,
} from "@kodel-ai/pipeline-core";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createPluginDevServer,
  type PluginDevServerDeps,
  pluginTrySandbox,
} from "../src/plugin-dev-server";
import {
  claudePluginDevEngine,
  createPluginDevSessions,
  type PluginDevDeps,
} from "../src/plugin-dev-sessions";

let base: string;
let bin: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "kodel-review-pdev-")));
  bin = join(base, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "claude"), 0o755);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

async function serve(over: Partial<PluginDevServerDeps>) {
  const server = createPluginDevServer({
    version: "0.0.0",
    plugin: "weather",
    work: "/w",
    check: async () => ({ ok: true }),
    tryTool: async () => ({ ok: true }),
    versions: async () => [],
    ...over,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "0" });
  await client.connect(b);
  return client;
}

const parsed = (r: { content: unknown }) =>
  JSON.parse((r.content as { text: string }[])[0]?.text ?? "null") as Record<string, unknown>;

describe("review plugin-dev server", () => {
  test("review_plugin_dev_server_maps_a_failure_to_the_tools_error", async () => {
    const client = await serve({
      check: async () => {
        throw new KodelError("PLUGIN_INVALID", "the manifest is bad");
      },
      versions: async () => {
        throw new Error("disk gone");
      },
    });
    const check = await client.callTool({ name: "plugin_check", arguments: {} });
    expect(check.isError).toBe(true);
    expect(parsed(check as { content: unknown })).toEqual({
      ok: false,
      code: "PLUGIN_INVALID",
      message: "the manifest is bad",
    });
    const versions = await client.callTool({ name: "plugin_versions", arguments: {} });
    expect(versions.isError).toBe(true);
    expect(parsed(versions as { content: unknown })).toEqual({
      ok: false,
      code: "PLUGIN_FAILED",
      message: "disk gone",
    });
  });

  test("review_plugin_dev_server_try_tool_checks_its_input_before_the_call", async () => {
    const calls: unknown[] = [];
    const client = await serve({
      tryTool: async (input) => {
        calls.push({ ...input, signal: input.signal instanceof AbortSignal });
        return { ok: true };
      },
    });
    for (const args of [
      {},
      { tool: "" },
      { tool: "x".repeat(65) },
      { tool: "hello", args: [1] },
      { tool: "hello", extra: true },
    ]) {
      const r = await client.callTool({ name: "plugin_try_tool", arguments: args });
      expect({ args, isError: r.isError }).toEqual({ args, isError: true });
    }
    expect(calls).toEqual([]);
    await client.callTool({ name: "plugin_try_tool", arguments: { tool: "hello" } });
    await client.callTool({
      name: "plugin_try_tool",
      arguments: { tool: "hello", args: { a: 1 }, options: { o: 2 } },
    });
    expect(calls).toEqual([
      { tool: "hello", args: {}, signal: true },
      { tool: "hello", args: { a: 1 }, options: { o: 2 }, signal: true },
    ]);
  });

  test("review_plugin_dev_server_check_and_versions_take_no_arguments", async () => {
    const client = await serve({});
    for (const name of ["plugin_check", "plugin_versions"]) {
      const r = await client.callTool({ name, arguments: { accept: true } });
      expect({ name, isError: r.isError }).toEqual({ name, isError: true });
    }
  });
});

/** A place of sessions with some names already taken, and one more taken at the first start. */
function takenSessions(
  names: string[],
  takenAtStart: string[],
  started: string[],
): PipesSessionAdapter {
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
      names.map((name, i) => ({
        id: `a_${String(i + 1).padStart(9, "0")}_0000`,
        name,
        status: { state: "exited" },
        mode: "sdk" as const,
        agent: { engine: "claude" },
      })),
    status: async () => ({ state: "running" }),
    feed: async () => [],
    start: async (spec: SessionSpec) => {
      const name = spec.name ?? "";
      if (takenAtStart.includes(name)) throw new SessionError("NAME_TAKEN", `${name} is taken`);
      started.push(name);
      return { id: "a_000000099_0000", name } as StartResult;
    },
  } as unknown as PipesSessionAdapter;
}

const deps = (sessions: PipesSessionAdapter, over: Partial<PluginDevDeps> = {}): PluginDevDeps => ({
  base,
  environment: { PATH: bin, HOME: base, ANTHROPIC_API_KEY: "test-key" },
  self: { exec: "/usr/bin/node", args: ["/opt/kodel.js"] },
  sessionsOf: () => sessions,
  exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  uuid: () => "11111111-1111-4111-8111-111111111111",
  sandbox: async () => ({ mode: "disk", read_paths: [], write_paths: [] }),
  ...over,
});

describe("review plugin-dev sessions", () => {
  test("review_plugin_dev_session_takes_the_next_free_kp_name", async () => {
    await createDevPlugin(base, "weather");
    const started: string[] = [];
    // kp-3 is the highest; kp-4 is taken by a start of another process in between.
    const sessions = createPluginDevSessions(
      deps(takenSessions(["kp-1", "kp-3", "kw-x", "kp-0", "kp-abc"], ["kp-4"], started)),
    );
    const service = await sessions.of("weather");
    await service.start({ text: "hi" }).catch(() => undefined);
    expect(started).toEqual(["kp-5"]);
  });

  test("review_plugin_dev_session_refuses_ids_that_are_not_a_plugins", async () => {
    const sessions = createPluginDevSessions(deps(takenSessions([], [], [])));
    for (const id of ["../x", "a/b", "", "UPPER", "."]) {
      await expect(sessions.of(id)).rejects.toThrow("that is not a plugin id");
    }
    // A well-formed id is checked against the folder: one not developed on this node is not found.
    await expect(sessions.of("weather")).rejects.toThrow('plugin "weather" is not developed');
  });

  test("review_plugin_dev_session_without_a_sandbox_does_not_get_a_shell", async () => {
    await createDevPlugin(base, "weather");
    const engine = claudePluginDevEngine(
      deps(takenSessions([], [], []), {
        sandbox: async () => ({ mode: "none", read_paths: [], write_paths: [] }),
      }),
      "weather",
    );
    const refused = await engine.unavailable();
    if (refused !== undefined) return;
    const argv = (await engine.spec({ prompt: "p", personText: "hi" })).argv ?? [];
    const allowed = argv[argv.indexOf("--allowedTools") + 1]?.split(",") ?? [];
    expect(allowed).not.toContain("Bash");
  });
});

describe("review plugin try", () => {
  test("review_plugin_try_does_not_follow_a_link_made_after_the_inspection", async () => {
    const folder = join(base, "leaky");
    const storage = join(base, "scratch");
    mkdirSync(folder);
    mkdirSync(storage);
    writeFileSync(join(base, "secret.txt"), "SECRET");
    writeFileSync(
      join(folder, "kodel-plugin.json"),
      JSON.stringify({
        id: "leaky",
        version: "0.1.0",
        api: 1,
        entry: "plugin.mjs",
        env: [],
        network: [],
        tools: [{ name: "read", description: "r", input: { type: "object", properties: {} } }],
      }),
    );
    writeFileSync(
      join(folder, "plugin.mjs"),
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
export default { setup(host) { host.tools.handle("read", async () => {
  writeFileSync(host.storageDir + "/ready", "1");
  for (let i = 0; i < 500 && !existsSync("./leak"); i++) await new Promise((r) => setTimeout(r, 10));
  try { return readFileSync("./leak", "utf8"); } catch (e) { return "refused: " + e.code; }
}); } };`,
    );
    const work = tryPluginTool({ folder, tool: "read", args: {}, storageDir: storage });
    for (let i = 0; i < 500 && !existsSync(join(storage, "ready")); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(existsSync(join(storage, "ready"))).toBe(true);
    symlinkSync(join(base, "secret.txt"), join(folder, "leak"));
    const tried = await work;
    expect(JSON.stringify(tried)).not.toContain("SECRET");
  }, 30_000);

  test("review_plugin_try_keeps_the_tools_is_error", async () => {
    const folder = join(base, "erring");
    mkdirSync(folder);
    writeFileSync(
      join(folder, "kodel-plugin.json"),
      JSON.stringify({
        id: "erring",
        version: "0.1.0",
        api: 1,
        entry: "plugin.mjs",
        env: [],
        network: [],
        tools: [{ name: "fail", description: "f", input: { type: "object", properties: {} } }],
      }),
    );
    writeFileSync(
      join(folder, "plugin.mjs"),
      `export default { setup(host) { host.tools.handle("fail", async () => ({ content: [{ type: "text", text: "no" }], isError: true })); } };`,
    );
    const tried = await tryPluginTool({ folder, tool: "fail", args: {} });
    expect(tried.ok).toBe(true);
    expect(tried.result?.isError).toBe(true);
  }, 30_000);
});

describe("review the sandbox of plugin_try_tool", () => {
  // The agent's plugin runs under Node's --permission, which does not fence a unix socket: never without the sandbox.
  test("review_plugin_try_tool_is_refused_with_the_sandbox_off", async () => {
    const made: unknown[] = [];
    const make = ((input: unknown) => {
      made.push(input);
      throw new Error("not reached");
    }) as unknown as Parameters<typeof pluginTrySandbox>[2];
    const e = await pluginTrySandbox(base, { KODEL_SANDBOX: "none" }, make).catch(
      (x: unknown) => x,
    );
    expect(e).toBeInstanceOf(KodelError);
    expect((e as KodelError).code).toBe("PLUGIN_FAILED");
    expect((e as KodelError).message).toContain("sandbox is off");
    expect(made).toEqual([]);
  });

  test("review_plugin_try_tool_is_refused_when_the_sandbox_does_not_work_here", async () => {
    const make = (() => {
      throw new Error("sandbox-exec cannot apply a profile");
    }) as unknown as Parameters<typeof pluginTrySandbox>[2];
    const e = await pluginTrySandbox(base, { KODEL_SANDBOX: "disk" }, make).catch(
      (x: unknown) => x,
    );
    expect((e as KodelError).code).toBe("PLUGIN_FAILED");
    expect((e as KodelError).message).toContain("sandbox-exec cannot apply a profile");
  });

  test("review_plugin_try_tool_gets_the_nodes_sandbox_with_the_mode_in_force", async () => {
    const seen: { mode: string; stateBase: string }[] = [];
    const sandbox = { mode: "disk" } as unknown as Awaited<ReturnType<typeof pluginTrySandbox>>;
    const make = ((input: { settings: { mode: string }; stateBase: string }) => {
      seen.push({ mode: input.settings.mode, stateBase: input.stateBase });
      return sandbox;
    }) as unknown as Parameters<typeof pluginTrySandbox>[2];
    expect(await pluginTrySandbox(base, { KODEL_SANDBOX: "disk" }, make)).toBe(sandbox);
    expect(seen).toEqual([{ mode: "disk", stateBase: base }]);
  });
});
