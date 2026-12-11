/**
 * Review 2026-12-11: the `tools` surface of `kodel-plugin-host` (TASK-YX58), run as the real process under
 * `--permission`: what a plugin may declare and handle, how a handler's answer is wrapped, and the refusals.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { PluginProcess } from "../../local/src/plugins/process";
import { HOST_SCRIPT, writePlugin } from "../../local/test/helpers/plugins";

const dirs: string[] = [];
const procs: PluginProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-review-host-"));
  dirs.push(d);
  return d;
};

function start(
  source: string,
  extra: Partial<ConstructorParameters<typeof PluginProcess>[0]> = {},
): PluginProcess {
  const root = writePlugin(join(tmp(), "p"), "p", source);
  const storage = join(root, "..", "storage");
  mkdirSync(storage, { recursive: true });
  const p = new PluginProcess({
    plugin: "p",
    hostScript: HOST_SCRIPT,
    root,
    entry: join(root, "plugin.mjs"),
    storageDir: storage,
    env: {},
    options: {},
    surfaces: ["tools"],
    tools: ["echo"],
    ...extra,
  });
  procs.push(p);
  return p;
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

const call = (p: PluginProcess, name: string, args: unknown) =>
  p.request("tools.call", { name, args }, 5_000) as Promise<{
    content: { type: string; text?: string }[];
    isError?: boolean;
  }>;

describe("review plugin host: the tools surface", () => {
  test("review_plugin_host_wraps_a_handlers_answer_as_mcp_content", async () => {
    const p = start(
      `export default { setup(host) {
        host.tools.handle("plain", async (a) => ({ got: a }));
        host.tools.handle("text", async () => "hello");
        host.tools.handle("none", async () => undefined);
        host.tools.handle("mcp", async () => ({ content: [{ type: "text", text: "as is" }], isError: true }));
      } };`,
      { tools: ["plain", "text", "none", "mcp"] },
    );
    await p.start();
    expect([...(p.provides.tools ?? [])].sort()).toEqual(["mcp", "none", "plain", "text"]);
    expect((await call(p, "plain", { n: 1 })).content).toEqual([
      { type: "text", text: JSON.stringify({ got: { n: 1 } }) },
    ]);
    expect((await call(p, "text", {})).content).toEqual([{ type: "text", text: "hello" }]);
    expect((await call(p, "none", {})).content).toEqual([{ type: "text", text: "null" }]);
    // An answer that is already MCP content is passed on as it is, its isError included.
    const mcp = await call(p, "mcp", {});
    expect(mcp).toEqual({ content: [{ type: "text", text: "as is" }], isError: true });
  });

  test("review_plugin_host_gives_a_handler_an_object_whatever_args_come", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async (a) => ({ a })); } };`,
    );
    await p.start();
    for (const args of [[1, 2], null, "text", 7]) {
      const r = await call(p, "echo", args);
      expect(JSON.parse(r.content[0]?.text ?? "")).toEqual({ a: {} });
    }
  });

  test("review_plugin_host_refuses_a_tool_the_manifest_does_not_declare", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async () => 1); host.tools.handle("other", async () => 2); } };`,
    );
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain('does not declare the tool "other"');
    expect(p.alive).toBe(false);
  });

  test("review_plugin_host_refuses_tools_when_the_surface_is_not_declared", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async () => 1); } };`,
      { surfaces: ["tasks"] },
    );
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain('does not declare the tool "echo"');
  });

  test("review_plugin_host_refuses_a_tool_handled_twice_or_not_a_function", async () => {
    const twice = start(
      `export default { setup(host) { host.tools.handle("echo", async () => 1); host.tools.handle("echo", async () => 2); } };`,
    );
    const e1 = await failure(twice.start());
    expect(e1.code).toBe("PLUGIN_INVALID");
    expect(e1.message).toContain("the tool echo is handled twice");
    const notFn = start(`export default { setup(host) { host.tools.handle("echo", "nope"); } };`);
    const e2 = await failure(notFn.start());
    expect(e2.code).toBe("PLUGIN_INVALID");
    expect(e2.message).toContain("the handler of the tool echo is not a function");
  });

  test("review_plugin_host_refuses_a_declared_tool_left_without_a_handler", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async () => 1); } };`,
      { tools: ["echo", "missing"] },
    );
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("does not handle the tools missing");
  });

  test("review_plugin_host_refuses_an_unknown_tool_and_an_unprovided_method", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async () => 1); } };`,
    );
    await p.start();
    const unknown = await failure(call(p, "nope", {}));
    expect(unknown.code).toBe("TASK_ADAPTER_FAILED");
    expect(unknown.message).toContain("the tool nope is not provided by this plugin");
    const method = await failure(p.request("tasks.list", { args: [{}] }, 5_000));
    expect(method.message).toContain("tasks.list is not provided by this plugin");
    const other = await failure(p.request("shell.exec", {}, 5_000));
    expect(other.message).toContain("shell.exec is not provided by this plugin");
    // A refusal is an answer: the process stays and serves the next call.
    expect(p.alive).toBe(true);
    expect((await call(p, "echo", {})).content).toEqual([{ type: "text", text: "1" }]);
  });

  test("review_plugin_host_serves_only_the_surfaces_it_was_started_for", async () => {
    // Declared tools and a tracker, but this process serves the tracker only: the tools are accepted, never served.
    const p = start(
      `const none = async () => undefined;
      export default { setup(host) {
        host.tools.handle("echo", async () => "tool");
        host.tasks.provide({ resolveKey: async (i) => i, schema: none, create: none, get: none, list: async () => ({ tasks: [], truncated: false, problems: [] }), update: none });
      } };`,
      { surfaces: ["tools", "tasks"], serve: ["tasks"] },
    );
    await p.start();
    expect(p.provides.tools).toBeUndefined();
    expect(p.provides.tasks).toContain("list");
    const e = await failure(call(p, "echo", {}));
    expect(e.message).toContain("the tool echo is not provided by this plugin");
  });

  test("review_plugin_host_a_throwing_handler_fails_its_call_with_its_code_kept_aside", async () => {
    const p = start(
      `export default { setup(host) { host.tools.handle("echo", async () => { throw Object.assign(new Error("nope"), { code: "MY_CODE" }); }); } };`,
    );
    await p.start();
    const e = await failure(call(p, "echo", {}));
    expect(e.code).toBe("TASK_ADAPTER_FAILED");
    expect(e.message).toContain("nope");
    expect(e.details?.plugin_code).toBe("MY_CODE");
    expect(p.alive).toBe(true);
  });

  test("review_plugin_host_a_handler_reads_only_declared_variables_and_credentials", async () => {
    process.env.REVIEW_HOST_OTHER = "leak";
    try {
      const p = start(
        `export default { setup(host) { host.tools.handle("echo", async () => {
          let cred;
          try { await host.credentials.get("github"); cred = "given"; } catch (e) { cred = e.code; }
          return { declared: host.env("GOOD"), other: host.env("REVIEW_HOST_OTHER") ?? null, raw: process.env.REVIEW_HOST_OTHER ?? null, cred };
        }); } };`,
        { env: { GOOD: "yes" } },
      );
      await p.start();
      const r = await call(p, "echo", {});
      expect(JSON.parse(r.content[0]?.text ?? "")).toEqual({
        declared: "yes",
        other: null,
        raw: null,
        cred: "PLUGIN_INVALID",
      });
    } finally {
      delete process.env.REVIEW_HOST_OTHER;
    }
  });

  test("review_plugin_host_a_handler_gets_the_cancel_of_its_call", async () => {
    const p = start(
      `let seen = "no";
      export default { setup(host) {
        host.tools.handle("echo", async (_a, o) => { await new Promise((r) => o.signal.addEventListener("abort", r)); seen = "yes"; return 1; });
        host.tools.handle("seen", async () => seen);
      } };`,
      { tools: ["echo", "seen"] },
    );
    await p.start();
    const c = new AbortController();
    const work = p.request("tools.call", { name: "echo", args: {} }, 5_000, c.signal);
    c.abort();
    expect((await failure(work)).message).toContain("cancelled");
    let seen = "no";
    for (let i = 0; i < 50 && seen !== "yes"; i++) {
      seen = (await call(p, "seen", {})).content[0]?.text ?? "";
    }
    expect(seen).toBe("yes");
  });
});
