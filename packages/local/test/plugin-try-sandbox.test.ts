/**
 * Review 2026-12-11: a try of a plugin's tool (`plugin_try_tool`, `kodel plugin test --tool`) runs a private copy of
 * the folder as it was read, in the sandbox it is given, and leaves nothing behind. The attack (the agent's plugin
 * opening the node's socket) runs on the real backend; skipped with the reason where it does not work,
 * `KODEL_REQUIRE_SANDBOX=1` makes that a failure.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProcessSandbox,
  SANDBOX_CAPABILITIES,
  type SandboxedSpawn,
  type SandboxSpawn,
} from "@kodel-ai/pipeline-core";
import { DiskSandbox, detectDiskBackend, tryPluginTool } from "../src";

const backend = detectDiskBackend();
const skip = backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1")
    throw new Error(`plugin try sandbox cannot run: ${skip}`);
  console.log(`plugin try sandbox skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

/** A plugin of one tool whose handler is `body` (the args are `a`). */
function writeTools(folder: string, id: string, body: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "kodel-plugin.json"),
    JSON.stringify({
      id,
      version: "0.1.0",
      api: 1,
      entry: "plugin.mjs",
      env: [],
      network: [],
      tools: [{ name: "go", description: "g", input: { type: "object", properties: {} } }],
    }),
  );
  writeFileSync(
    join(folder, "plugin.mjs"),
    `import net from "node:net";\nexport default { setup(host) { host.tools.handle("go", async (a) => { ${body} }); } };\n`,
  );
}

/** A sandbox that starts the process as it is and keeps what it was asked to wrap. */
function recordingSandbox(): ProcessSandbox & { wrapped: SandboxSpawn[]; released: string[] } {
  const wrapped: SandboxSpawn[] = [];
  const released: string[] = [];
  return {
    mode: "disk",
    capabilities: SANDBOX_CAPABILITIES.disk,
    wrapped,
    released,
    wrap(spec: SandboxSpawn): SandboxedSpawn {
      wrapped.push(spec);
      return { argv: spec.argv, cwd: spec.cwd, env: spec.env };
    },
    endpoint: () => ({ listen: "127.0.0.1", connect: "127.0.0.1" }),
    async release(area: string) {
      released.push(area);
    },
  };
}

const tries = () =>
  readdirSync(realpathSync(tmpdir())).filter((n) => n.startsWith("kodel-try-review-try-"));

let top: string;
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-trysb-")));
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

describe("review a try of a plugin's tool", () => {
  test("review_plugin_try_runs_a_private_copy_in_the_sandbox_it_is_given", async () => {
    const folder = join(top, "plugin");
    writeTools(folder, "review-try-a", 'return "pong " + process.cwd();');
    const before = tries();
    const sandbox = recordingSandbox();
    const tried = await tryPluginTool({ folder, tool: "go", args: {}, sandbox });
    expect(tried.ok).toBe(true);
    expect(sandbox.wrapped).toHaveLength(1);
    const spec = sandbox.wrapped[0] as SandboxSpawn;
    // The area is the try's own folder, outside the plugin's folder; the process starts in the copy there.
    expect(spec.area.startsWith(join(realpathSync(tmpdir()), "kodel-try-review-try-a-"))).toBe(
      true,
    );
    expect(spec.cwd).toBe(join(spec.area, "plugin"));
    expect(spec.argv.some((a) => a.startsWith(folder))).toBe(false);
    expect(JSON.stringify(tried.result)).toContain(`pong ${join(spec.area, "plugin")}`);
    // Nothing is left behind, and the sandbox lets go of the area.
    expect(existsSync(spec.area)).toBe(false);
    expect(sandbox.released).toEqual([spec.area]);
    expect(tries()).toEqual(before);
  }, 30_000);

  test("review_plugin_try_that_does_not_start_leaves_no_folder", async () => {
    const folder = join(top, "plugin");
    writeTools(folder, "review-try-b", "return 1;");
    writeFileSync(join(folder, "plugin.mjs"), "throw new Error('broken at load');\n");
    const before = tries();
    const tried = await tryPluginTool({ folder, tool: "go", args: {} });
    expect(tried.ok).toBe(false);
    expect(tried.problem).toContain("did not start");
    expect(tries()).toEqual(before);
  }, 30_000);
});

describe("review a try of a plugin's tool on the real sandbox", () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  real(
    "review_plugin_try_cannot_reach_the_node_socket",
    async () => {
      if (!backend.ok) return;
      // The state base under a home of the test's own, as on a node (`~/.kodel`).
      const home = join(top, "home");
      const state = join(home, ".kodel");
      mkdirSync(join(state, "run"), { recursive: true });
      const socket = join(state, "run", "node.sock");
      let connections = 0;
      server = createServer((c) => {
        connections++;
        c.end();
      });
      await new Promise<void>((r) => server?.listen(socket, () => r()));
      const sandbox = new DiskSandbox({ stateBase: state, homeDir: home, backend });
      const folder = join(top, "plugin");
      writeTools(
        folder,
        "review-try-c",
        `return await new Promise((done) => {
          const c = net.connect(${JSON.stringify(socket)}, () => done("reached"));
          c.on("error", (e) => done("refused " + e.code));
          setTimeout(() => done("timed out"), 2000);
        });`,
      );
      const tried = await tryPluginTool({ folder, tool: "go", args: {}, sandbox });
      // The positive control: the tool ran and answered, and the socket saw no one.
      expect(tried.ok).toBe(true);
      expect(JSON.stringify(tried.result)).not.toContain("reached");
      expect(connections).toBe(0);
    },
    30_000,
  );
});
