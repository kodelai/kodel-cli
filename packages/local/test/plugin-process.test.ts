import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KodelError } from "@kodel-ai/pipeline-core";
import { PluginProcess } from "../src/plugins/process";
import { HOST_SCRIPT, trackerSource, writeMemoryTracker, writePlugin } from "./helpers/plugins";

const dirs: string[] = [];
const procs: PluginProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-plugin-"));
  dirs.push(d);
  return d;
};

function start(root: string, extra: Partial<ConstructorParameters<typeof PluginProcess>[0]> = {}) {
  const storage = join(root, "..", "storage");
  mkdirSync(storage, { recursive: true });
  const logs: string[] = [];
  const p = new PluginProcess({
    plugin: "t",
    hostScript: HOST_SCRIPT,
    root,
    entry: join(root, "plugin.mjs"),
    storageDir: storage,
    env: {},
    options: {},
    surfaces: ["tasks"],
    onLog: (l) => logs.push(l),
    ...extra,
  });
  procs.push(p);
  return { p, logs };
}

async function failure(work: Promise<unknown>): Promise<KodelError> {
  try {
    await work;
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

describe("plugin process", () => {
  test("pc62_tracker_answers_through_the_process_under_permission", async () => {
    const root = await writeMemoryTracker(join(tmp(), "mem"));
    const { p } = start(root);
    await p.start();
    expect(p.provides.tasks).toContain("list");
    const created = (await p.request("tasks.create", { args: [{ title: "hello" }] }, 5_000)) as {
      key: string;
    };
    const got = (await p.request("tasks.get", { args: [created.key] }, 5_000)) as {
      task: { title: string };
    };
    expect(got.task.title).toBe("hello");
  });

  test("pc62_stdout_noise_kills_plugin_not_server", async () => {
    const root = writePlugin(
      join(tmp(), "noisy"),
      "noisy",
      trackerSource(
        `process.stdout.write("hi\\n"); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p, logs } = start(root);
    await p.start();
    // process.stdout of the plugin is sent to stderr by the host shim, so the call still answers.
    const r = (await p.request("tasks.list", { args: [{}] }, 5_000)) as { tasks: unknown[] };
    expect(r.tasks).toEqual([]);
    expect(logs).toContain("hi");
  });

  test("pc62_console_log_goes_to_the_plugin_log", async () => {
    const root = writePlugin(
      join(tmp(), "logs"),
      "logs",
      trackerSource(
        `console.log("listing", 3); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p, logs } = start(root);
    await p.start();
    await p.request("tasks.list", { args: [{}] }, 5_000);
    expect(logs).toContain("listing 3");
  });

  test("pc62_deadline_kills_plugin_process", async () => {
    const root = writePlugin(
      join(tmp(), "slow"),
      "slow",
      trackerSource("await new Promise(() => {});"),
    );
    const ended: string[] = [];
    const { p } = start(root, { onExit: (r) => ended.push(r) });
    await p.start();
    const e = await failure(p.request("tasks.list", { args: [{}] }, 300));
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("did not answer");
    expect(p.alive).toBe(false);
    expect(ended.length).toBe(1);
  });

  test("pc62_crashing_plugin_fails_its_calls_only", async () => {
    const root = writePlugin(join(tmp(), "crash"), "crash", trackerSource("process.exit(3);"));
    const { p } = start(root);
    await p.start();
    const e = await failure(p.request("tasks.list", { args: [{}] }, 5_000));
    expect(e.code).toBe("PLUGIN_FAILED");
    expect(e.message).toContain("code 3");
  });

  test("pc62_plugin_error_code_kept_or_mapped", async () => {
    const root = writePlugin(
      join(tmp(), "err"),
      "err",
      trackerSource(`if (f.status === "auth") throw Object.assign(new Error("bad token"), { code: "TASK_AUTH_FAILED" });
        throw Object.assign(new Error("boom"), { code: "STATE_LOCKED" });`),
    );
    const { p } = start(root);
    await p.start();
    const auth = await failure(p.request("tasks.list", { args: [{ status: "auth" }] }, 5_000));
    expect(auth.code).toBe("TASK_AUTH_FAILED");
    expect(auth.details?.plugin).toBe("t");
    const other = await failure(p.request("tasks.list", { args: [{}] }, 5_000));
    expect(other.code).toBe("TASK_ADAPTER_FAILED");
    expect(other.details?.plugin_code).toBe("STATE_LOCKED");
  });

  test("pc62_handler_without_declaration_refused", async () => {
    const root = writePlugin(
      join(tmp(), "half"),
      "half",
      `export default { setup(host) { host.tasks.provide({ list: async () => ({ tasks: [] }) }); } };`,
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("does not provide");
  });

  test("pc62_plugin_that_does_not_start_is_ended", async () => {
    const root = writePlugin(
      join(tmp(), "refuses"),
      "refuses",
      `export default { setup() { throw new Error("no start"); } };`,
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.message).toContain("no start");
    expect(p.alive).toBe(false);
    const { child } = p as unknown as {
      child: { exitCode: number | null; signalCode: string | null };
    };
    // The process is gone, not left waiting on its input for a caller that has no handle on it.
    for (let i = 0; i < 50 && child.exitCode === null && child.signalCode === null; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(child.signalCode ?? child.exitCode).not.toBeNull();
  });

  test("pc62_class_tracker_and_source_prefix", async () => {
    const root = writePlugin(
      join(tmp(), "cls"),
      "cls",
      `class Tracker {
  constructor(prefix) { this.prefix = prefix; this.client = { secret: 1 }; }
  async resolveKey(i) { return \`\${this.prefix}-\${i}\`; }
  async schema() { return { statuses: [], fields: [] }; }
  async create() { return undefined; }
  async get() { return undefined; }
  async list() { return { tasks: [], truncated: false, problems: [] }; }
  async update() { return undefined; }
}
export default { setup(host) { host.tasks.provide(new Tracker(host.prefix)); } };`,
    );
    const { p } = start(root, { prefix: "GH" });
    await p.start();
    expect(p.provides.tasks).toContain("resolveKey");
    expect(await p.request("tasks.resolveKey", { args: ["12"] }, 5_000)).toBe("GH-12");
  });

  test("pc62_misspelt_tracker_method_refused", async () => {
    const root = writePlugin(
      join(tmp(), "typo"),
      "typo",
      trackerSource("return { tasks: [] };").replace(
        "list: async",
        "lsit: async () => [], list: async",
      ),
    );
    const { p } = start(root);
    const e = await failure(p.start());
    expect(e.code).toBe("PLUGIN_INVALID");
    expect(e.message).toContain("tasks.lsit");
  });

  test("pc62_plugin_cannot_read_outside_its_folder", async () => {
    const base = tmp();
    const root = writePlugin(
      join(base, "reader"),
      "reader",
      trackerSource(
        `const fs = await import("node:fs"); return { tasks: [], truncated: false, problems: [{ message: fs.readFileSync(${JSON.stringify(join(base, "secret.txt"))}, "utf8") }] };`,
      ),
    );
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(base, "secret.txt"), "s3cret");
    const { p } = start(root);
    await p.start();
    const e = await failure(p.request("tasks.list", { args: [{}] }, 5_000));
    expect(e.code).toBe("TASK_ADAPTER_FAILED");
    expect(e.message).toContain("Access to this API has been restricted");
  });

  test("pc62_plugin_gets_only_declared_variables", async () => {
    process.env.PC62_OTHER = "leak";
    const root = writePlugin(
      join(tmp(), "env"),
      "env",
      trackerSource(
        `return { tasks: [], truncated: false, problems: [{ message: String(host.env("MEM_TOKEN")) + "/" + String(process.env.PC62_OTHER) }] };`,
      ),
    );
    const { p } = start(root, { env: { MEM_TOKEN: "good" } });
    await p.start();
    const r = (await p.request("tasks.list", { args: [{}] }, 5_000)) as {
      problems: { message: string }[];
    };
    expect(r.problems[0]?.message).toBe("good/undefined");
    delete process.env.PC62_OTHER;
  });

  test("pc62_cancel_reaches_the_plugin", async () => {
    const root = writePlugin(
      join(tmp(), "cancel"),
      "cancel",
      trackerSource(
        `await new Promise((r) => o.signal.addEventListener("abort", r)); return { tasks: [], truncated: false, problems: [] };`,
      ),
    );
    const { p } = start(root);
    await p.start();
    const c = new AbortController();
    const work = p.request("tasks.list", { args: [{}] }, 5_000, c.signal);
    c.abort();
    const e = await failure(work);
    expect(e.message).toContain("cancelled");
    expect(p.alive).toBe(true);
  });
});

describe("a one-shot command", () => {
  test("pc62_stop_keeps_the_caller_alive_until_the_plugin_ends", async () => {
    const root = await writeMemoryTracker(join(tmp(), "stop"));
    const storage = join(root, "..", "storage");
    mkdirSync(storage, { recursive: true });
    const script = join(root, "..", "run.ts");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      script,
      `import { PluginProcess } from ${JSON.stringify(join(import.meta.dir, "../src/plugins/process.ts"))};
const p = new PluginProcess({ plugin: "t", hostScript: ${JSON.stringify(HOST_SCRIPT)}, root: ${JSON.stringify(root)}, entry: ${JSON.stringify(join(root, "plugin.mjs"))}, storageDir: ${JSON.stringify(storage)}, env: {}, options: {}, surfaces: ["tasks"] });
await p.start();
await p.request("tasks.list", { args: [{ state: ["todo"], limit: 1 }] }, 5000);
await p.stop();
console.log("stopped");
`,
    );
    const out = Bun.spawnSync([process.execPath, script], { stdout: "pipe", stderr: "pipe" });
    expect(out.stdout.toString()).toContain("stopped");
    expect(out.exitCode).toBe(0);
  });
});
