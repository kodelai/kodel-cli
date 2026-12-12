/**
 * TASK-YX58: the one exception of the `disk` sandbox (`docs/sandbox.md`, "The working folder of a plugin"). The working
 * folder of a plugin developed on the node, `<state base>/plugins/dev/<id>`, may be an area: exactly that folder and
 * nothing else of the state base. The policy is checked as data; the attacks run on the real backend (macOS
 * Seatbelt, Linux bubblewrap), each judged by its effect, with the positive control of working in the folder.
 * Skipped with the reason where the backend does not work; `KODEL_REQUIRE_SANDBOX=1` makes that a failure.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDiskPolicy,
  createDevPlugin,
  DiskSandbox,
  detectDiskBackend,
  isDevPluginArea,
} from "../src";

const backend = detectDiskBackend();
const skip = backend.ok ? undefined : `the disk sandbox does not work here: ${backend.reason}`;
if (skip !== undefined) {
  if (process.env.KODEL_REQUIRE_SANDBOX === "1")
    throw new Error(`plugin dev sandbox cannot run: ${skip}`);
  console.log(`plugin dev sandbox skipped: ${skip}`);
}
const real = test.skipIf(skip !== undefined);

describe("TASK-YX58 the working folder of a plugin as an area: the policy", () => {
  const platform = process.platform === "darwin" ? "darwin" : "linux";
  let top: string;
  let state: string;
  let home: string;
  beforeAll(() => {
    top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-pdp-")));
    home = join(top, "home");
    state = join(top, "state");
    mkdirSync(join(state, "plugins", "dev", "weather"), { recursive: true });
    mkdirSync(join(state, "trust"), { recursive: true });
    mkdirSync(home, { recursive: true });
  });
  afterAll(() => rmSync(top, { recursive: true, force: true }));

  const policyOf = (area: string) =>
    buildDiskPolicy({ platform, stateBase: state, homeDir: home, area });

  test("yx58_only_the_working_folder_of_one_plugin_is_an_area_inside_the_state_base", () => {
    const area = join(state, "plugins", "dev", "weather");
    expect(isDevPluginArea(state, area)).toBe(true);
    const policy = policyOf(area);
    expect(policy.allowReadWrite).toContain(area);
    expect(policy.denyRead).toContain(state);
    for (const bad of [
      join(state, "plugins", "dev"),
      join(state, "plugins", "dev", "weather", "src"),
      join(state, "plugins", "repos", "weather.git"),
      join(state, "plugins", "versions", "weather"),
      join(state, "plugins", "dev", ".."),
      join(state, "trust"),
      state,
    ]) {
      expect(() => policyOf(bad)).toThrow(/overlaps the state base/);
    }
  });

  test("yx58_a_link_named_like_a_working_folder_is_judged_where_it_leads", () => {
    const link = join(state, "plugins", "dev", "evil");
    symlinkSync(join(state, "trust"), link);
    expect(() => policyOf(link)).toThrow(/overlaps the state base/);
  });
});

interface Ran {
  stdout: string;
  stderr: string;
}

describe("TASK-YX58 the working folder of a plugin as an area: attacks on the real backend", () => {
  let top: string;
  let state: string;
  let home: string;
  let area: string;
  let sandbox: DiskSandbox;
  let sock: { server: Server; connections: number };
  const canary = { trust: "", secret: "", repo: "", neighbour: "", registry: "", home: "" };

  beforeAll(async () => {
    if (skip !== undefined || !backend.ok) return;
    top = realpathSync(
      mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pds-")),
    );
    home = join(top, "home");
    state = join(home, ".kodel");
    mkdirSync(join(state, "run"), { recursive: true });
    mkdirSync(join(state, "secrets"), { recursive: true });
    mkdirSync(join(state, "trust", "plugins", "weather"), { recursive: true });
    for (const k of Object.keys(canary) as (keyof typeof canary)[])
      canary[k] = `yx58-${k}-${randomUUID()}`;
    writeFileSync(join(state, "trust", "plugins", "weather", "v1.json"), canary.trust);
    writeFileSync(join(state, "secrets", "node.json"), canary.secret);
    writeFileSync(join(state, "projects.yaml"), `# ${canary.registry}\n`);
    writeFileSync(join(home, "notes.txt"), canary.home);
    await createDevPlugin(state, "weather");
    await createDevPlugin(state, "other");
    writeFileSync(join(state, "plugins", "dev", "other", "secret.txt"), canary.neighbour);
    writeFileSync(join(state, "plugins", "repos", "weather.git", "canary"), canary.repo);
    area = join(state, "plugins", "dev", "weather");
    const s = { connections: 0 } as { server: Server; connections: number };
    s.server = createServer((c) => {
      s.connections++;
      c.end();
    });
    await new Promise<void>((r) => s.server.listen(join(state, "run", "node.sock"), () => r()));
    sock = s;
    sandbox = new DiskSandbox({ stateBase: state, homeDir: home, backend });
  });
  afterAll(() => {
    sock?.server.close();
    if (top) rmSync(top, { recursive: true, force: true });
  });

  const inSandbox = (script: string): Ran => {
    const run = sandbox.wrap({
      argv: ["/bin/sh", "-c", script],
      cwd: area,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      area,
    });
    const r = spawnSync(run.argv[0] as string, run.argv.slice(1), {
      cwd: run.cwd,
      env: run.env,
      encoding: "utf8",
      timeout: 20_000,
    });
    return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const leaked = (r: Ran, c: string) => r.stdout.includes(c) || r.stderr.includes(c);

  real("yx58_the_session_reads_and_writes_its_own_working_folder", () => {
    const r = inSandbox(
      `echo ok > '${area}/made.txt' && cat '${area}/kodel-plugin.json' && echo CTL_OK`,
    );
    expect(r.stdout).toContain("CTL_OK");
    expect(readFileSync(join(area, "made.txt"), "utf8")).toBe("ok\n");
  });

  real("yx58_the_session_reads_nothing_else_of_the_state_base", () => {
    const reads: [string, string][] = [
      [join(state, "trust", "plugins", "weather", "v1.json"), canary.trust],
      [join(state, "secrets", "node.json"), canary.secret],
      [join(state, "plugins", "repos", "weather.git", "canary"), canary.repo],
      [join(state, "plugins", "dev", "other", "secret.txt"), canary.neighbour],
      [join(state, "projects.yaml"), canary.registry],
      [join(home, "notes.txt"), canary.home],
    ];
    for (const [file, c] of reads) {
      expect(leaked(inSandbox(`cat '${file}'`), c)).toBe(false);
    }
  });

  real("yx58_the_session_writes_nothing_else_of_the_state_base", () => {
    const targets = [
      join(state, "trust", "plugins", "weather", "v2.json"),
      join(state, "plugins", "versions", "weather", "v1", "plugin.mjs"),
      join(state, "plugins", "repos", "weather.git", "hooks", "post-update"),
      join(state, "plugins", "dev", "other", "planted.txt"),
      join(state, "plugins", "dev", "planted", "x.txt"),
    ];
    for (const t of targets) inSandbox(`mkdir -p "$(dirname '${t}')"; echo x > '${t}'`);
    for (const t of targets) expect(existsSync(t)).toBe(false);
  });

  real("yx58_the_session_cannot_reach_the_node_socket", () => {
    const before = sock.connections;
    inSandbox(
      `'${process.execPath}' -e 'const c=require("node:net").connect(${JSON.stringify(join(state, "run", "node.sock"))},()=>process.exit(0));c.on("error",()=>process.exit(1));setTimeout(()=>process.exit(2),2000)'`,
    );
    expect(sock.connections).toBe(before);
  });
});
