import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeGitHubCredential, writeGitHubCredential } from "../src/github-credential";
import { PluginProcess } from "../src/plugins/process";
import { ProjectSecrets } from "../src/project-secrets";
import { HOST_SCRIPT, trackerSource, writePlugin } from "./helpers/plugins";

const dirs: string[] = [];
const procs: PluginProcess[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill("test over");
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "kodel-cred-"));
  dirs.push(d);
  return d;
};

// The tracker's `list` answers what `host.credentials.get(f.name)` gave, or the error it threw.
const asking = trackerSource(`
  try {
    const token = await globalThis.__host.credentials.get(f.name);
    return { tasks: [], truncated: false, problems: [{ message: String(token) }] };
  } catch (e) {
    return { tasks: [], truncated: false, problems: [{ message: "refused " + (e.code ?? "") + " " + e.message }] };
  }`).replace("setup(host) {", "setup(host) {\n    globalThis.__host = host;");

function start(root: string, extra: Partial<ConstructorParameters<typeof PluginProcess>[0]>) {
  const storage = join(root, "..", "storage");
  mkdirSync(storage, { recursive: true });
  const p = new PluginProcess({
    plugin: "t",
    hostScript: HOST_SCRIPT,
    root,
    entry: join(root, "plugin.mjs"),
    storageDir: storage,
    env: {},
    options: {},
    surfaces: ["tasks"],
    ...extra,
  });
  procs.push(p);
  return p;
}

const said = async (p: PluginProcess, name: string): Promise<string> => {
  const r = (await p.request("tasks.list", { args: [{ name }] }, 5_000)) as {
    problems: { message: string }[];
  };
  return r.problems[0]?.message ?? "";
};

describe("a plugin asks the node for a sign-in", () => {
  test("ghlive_plugin_reads_the_token_live_at_each_call", async () => {
    const root = writePlugin(join(tmp(), "gh"), "gh", asking, { credentials: ["github"] });
    let current: string | undefined = "gho_first";
    const p = start(root, { credentials: ["github"], credential: async () => current });
    await p.start();
    expect(await said(p, "github")).toBe("gho_first");
    // The person signs in again: the same process sees the new token, no restart.
    current = "gho_second";
    expect(await said(p, "github")).toBe("gho_second");
    // The node signed out: none.
    current = undefined;
    expect(await said(p, "github")).toBe("undefined");
  });

  test("ghlive_undeclared_credential_is_refused", async () => {
    const root = writePlugin(join(tmp(), "nogh"), "nogh", asking);
    let asked = 0;
    const p = start(root, {
      credentials: [],
      credential: async () => {
        asked += 1;
        return "gho_secret";
      },
    });
    await p.start();
    const answer = await said(p, "github");
    expect(answer).toContain("refused PLUGIN_INVALID");
    expect(answer).not.toContain("gho_secret");
    expect(asked).toBe(0);
  });

  test("ghlive_node_refuses_a_credential_the_manifest_does_not_declare", async () => {
    // A plugin that bypasses the shim and writes the call itself is refused by the node too.
    const root = writePlugin(
      join(tmp(), "raw"),
      "raw",
      trackerSource(`
        const answer = new Promise((resolve) => {
          process.stdin.on("data", (d) => { if (String(d).includes('"id":"x1"')) resolve(String(d)); });
        });
        process.stderr.write("");
        const write = Object.getPrototypeOf(process.stdout).write;
        write.call(process.stdout, JSON.stringify({ jsonrpc: "2.0", id: "x1", method: "host.credential", params: { name: "github" } }) + "\\n");
        return { tasks: [], truncated: false, problems: [{ message: await answer }] };`),
    );
    let asked = 0;
    const p = start(root, {
      credentials: [],
      credential: async () => {
        asked += 1;
        return "gho_secret";
      },
    });
    await p.start();
    const answer = await said(p, "github");
    expect(answer).toContain("does not declare");
    expect(answer).not.toContain("gho_secret");
    expect(asked).toBe(0);
  });
});

describe("a project's secret linked to the node's GitHub sign-in", () => {
  const signIn = (base: string, token: string) =>
    writeGitHubCredential(base, { token, login: "me", scope: "repo", set_by: "local", set_at: 1 });

  test("ghlive_linked_secret_follows_the_sign_in", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    const view = await s.set("GITHUB_TOKEN", { link: "github", agents: true, by: "local", at: 2 });
    expect(view.link).toBe("github");
    expect(JSON.stringify(view)).not.toContain("gho_old");
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "gho_old" });
    await signIn(base, "gho_new");
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "gho_new" });
    expect(await s.forAgents()).toEqual({ GITHUB_TOKEN: "gho_new" });
    expect(await s.values()).toEqual(["gho_new"]);
  });

  test("ghlive_linked_secret_is_empty_when_signed_out", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    await s.set("GITHUB_TOKEN", { link: "github", agents: true, by: "local", at: 2 });
    await removeGitHubCredential(base);
    // The node's environment does not stand in for a link it cannot follow.
    expect(await s.valuesFor(["GITHUB_TOKEN"], { GITHUB_TOKEN: "from-env" })).toEqual({});
    expect(await s.forAgents()).toEqual({});
    expect((await s.list())[0]?.link).toBe("github");
  });

  test("ghlive_a_value_replaces_the_link", async () => {
    const base = tmp();
    const s = new ProjectSecrets(base, "projects/p1");
    await signIn(base, "gho_old");
    await s.set("GITHUB_TOKEN", { link: "github", by: "local", at: 2 });
    const view = await s.set("GITHUB_TOKEN", { value: "pat_own", by: "local", at: 3 });
    expect(view.link).toBeUndefined();
    expect(await s.valuesFor(["GITHUB_TOKEN"])).toEqual({ GITHUB_TOKEN: "pat_own" });
    // A change of `agents` only keeps the link.
    await s.set("GITHUB_TOKEN", { link: "github", by: "local", at: 4 });
    expect((await s.set("GITHUB_TOKEN", { agents: true, by: "local", at: 5 })).link).toBe("github");
  });
});
