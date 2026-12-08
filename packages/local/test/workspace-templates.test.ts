// TASK-WS: workspace templates, the node's layer of each, the narrowing of the sandbox and `post_setup`.
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chooseTemplate,
  dockerMemoryBytes,
  KodelError,
  narrowSandbox,
  type SandboxMode,
  type SandboxSettings,
  type TemplateSandboxLayer,
  type WorkspaceTemplate,
} from "@kodel-ai/pipeline-core";
import { parseRegistry } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { DEFAULT_WORKTREE } from "../src/config";
import { workspaceSandboxSettings } from "../src/sandbox";
import { readWorkspaceRecord } from "../src/workspace-records";
import { chooseWorkspaceTemplate, readWorkspaceTemplates } from "../src/workspace-templates";
import { GitWorktreeProvider } from "../src/worktree";

const RUN = "r_0000000cc_0001";
const STRENGTH: Record<SandboxMode, number> = { none: 0, disk: 1, docker: 2 };

const template = (slug: string, select?: WorkspaceTemplate["select"]): WorkspaceTemplate => ({
  version: 1,
  slug,
  name: slug,
  post_setup: [],
  ...(select === undefined ? {} : { select }),
});

describe("TASK-WS narrowing the node's sandbox", () => {
  test("tws_narrow_sandbox_never_widens_on_any_axis", () => {
    const nodes: SandboxSettings[] = [
      { mode: "none", read_paths: [], write_paths: [], workspace_paths: ["~/caches"] },
      { mode: "disk", read_paths: ["/opt/tool"], write_paths: [], workspace_paths: ["~/caches"] },
      {
        mode: "docker",
        read_paths: [],
        write_paths: ["~/caches/shared"],
        docker: { image: "kodel/agent:1", memory: "4g", pids: 1024, cpus: 2 },
        workspace_paths: ["~/caches", "/srv/cache"],
      },
    ];
    const modes: (SandboxMode | undefined)[] = [undefined, "none", "disk", "docker"];
    const memories = [undefined, "512m", "4g", "8g", "4096m"];
    const counts = [undefined, 1, 2, 4];
    const paths = [
      undefined,
      ["~/caches/gradle"],
      ["/srv/cache/x"],
      ["~/elsewhere"],
      ["~/caches/../.ssh"],
      ["/"],
    ];
    let tried = 0;
    let refused = 0;
    for (const node of nodes) {
      for (const mode of modes) {
        for (const memory of memories) {
          for (const cpus of counts) {
            for (const write of paths) {
              const layer: TemplateSandboxLayer = {
                ...(mode === undefined ? {} : { mode }),
                ...(write === undefined ? {} : { write_paths: write }),
                ...((mode ?? node.mode) === "docker" && (memory !== undefined || cpus !== undefined)
                  ? {
                      docker: {
                        ...(memory === undefined ? {} : { memory }),
                        ...(cpus === undefined ? {} : { cpus }),
                      },
                    }
                  : {}),
              };
              tried++;
              let out: SandboxSettings;
              try {
                out = narrowSandbox(node, layer, "t");
              } catch (error) {
                expect(error).toBeInstanceOf(KodelError);
                refused++;
                continue;
              }
              expect(STRENGTH[out.mode]).toBeGreaterThanOrEqual(STRENGTH[node.mode]);
              for (const path of out.write_paths) {
                const fromNode = node.write_paths.includes(path);
                const inRoot = (node.workspace_paths ?? []).some(
                  (root) => path === root || path.startsWith(`${root}/`),
                );
                expect(fromNode || (inRoot && !path.includes(".."))).toBe(true);
              }
              if (out.docker !== undefined && node.docker !== undefined) {
                expect(dockerMemoryBytes(out.docker.memory)).toBeLessThanOrEqual(
                  dockerMemoryBytes(node.docker.memory),
                );
                expect(out.docker.cpus).toBeLessThanOrEqual(node.docker.cpus);
                expect(out.docker.pids).toBeLessThanOrEqual(node.docker.pids);
              }
              expect(out.templates).toBeUndefined();
              expect(out.workspace_paths).toBeUndefined();
            }
          }
        }
      }
    }
    // Both kinds were seen: what narrows and what is refused.
    expect(refused).toBeGreaterThan(0);
    expect(tried - refused).toBeGreaterThan(0);
  });

  test("tws_registry_refuses_a_layer_that_widens_or_an_unknown_docker_key", () => {
    const registry = (templates: string) =>
      parse(`version: 3
executor:
  sandbox:
    mode: docker
    docker: { image: kodel/agent:1, memory: 4g }
    workspace_paths: [~/caches]
    templates:
${templates}
projects: []
`);
    const ok = parseRegistry(
      registry(
        "      mobile: { docker: { image: kodel/mobile:1, memory: 2g }, write_paths: [~/caches/gradle] }",
      ),
    );
    expect(ok.executor?.sandbox?.templates?.mobile?.docker?.image).toBe("kodel/mobile:1");
    for (const bad of [
      "      weak: { mode: disk }",
      "      big: { docker: { memory: 16g } }",
      "      out: { write_paths: [~/.ssh] }",
      "      priv: { docker: { privileged: true } }",
      "      Bad_Slug: { mode: docker }",
    ]) {
      expect(() => parseRegistry(registry(bad)), bad).toThrow(/templates/);
    }
  });
});

describe("TASK-WS choosing a template", () => {
  test("tws_template_is_chosen_by_select_then_priority_then_default", () => {
    const all = [
      template("default"),
      template("mobile", { labels: ["Mobile"], priority: 10 }),
      template("ios", { labels: ["ios"], types: ["bug"], priority: 20 }),
      template("docs", { pipelines: ["docs"] }),
    ];
    expect(chooseTemplate(all, { labels: ["MOBILE"] })?.slug).toBe("mobile");
    expect(chooseTemplate(all, { labels: ["mobile", "ios"], type: "Bug" })?.slug).toBe("ios");
    expect(chooseTemplate(all, { labels: ["ios"], type: "feature" })?.slug).toBe("default");
    expect(chooseTemplate(all, { pipeline: "docs" })?.slug).toBe("docs");
    expect(chooseTemplate(all.slice(1), { labels: ["x"] })).toBeUndefined();
    const tie = [template("a", { labels: ["x"] }), template("b", { labels: ["x"] })];
    expect(() => chooseTemplate(tie, { labels: ["x"] })).toThrow(/TEMPLATE_AMBIGUOUS|all match/);
  });

  test("tws_templates_are_read_only_for_a_project_of_the_node", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-tpl-")));
    const base = join(top, "state");
    const folder = join(base, "projects", "app-1");
    mkdirSync(join(folder, "workspace-templates"), { recursive: true });
    writeFileSync(
      join(folder, "workspace-templates", "default.yaml"),
      "version: 1\nslug: default\nname: Default\npost_setup: [echo hi]\n",
    );
    expect(readWorkspaceTemplates(base, folder).map((t) => t.slug)).toEqual(["default"]);
    // The same file in a checkout's `.kodel` (which an agent may write) is never read.
    const checkout = join(top, "repo", ".kodel");
    mkdirSync(join(checkout, "workspace-templates"), { recursive: true });
    writeFileSync(
      join(checkout, "workspace-templates", "default.yaml"),
      "version: 1\nslug: default\nname: Default\npost_setup: [curl evil]\n",
    );
    expect(readWorkspaceTemplates(base, checkout)).toEqual([]);
    // A slug that is not the file's name is refused.
    writeFileSync(
      join(folder, "workspace-templates", "other.yaml"),
      "version: 1\nslug: default\nname: x\n",
    );
    expect(() => readWorkspaceTemplates(base, folder)).toThrow(/file name/);
  });
});

async function project(postSetup: string[], layerOf?: (top: string) => string) {
  const top = realpathSync(mkdtempSync(join(tmpdir(), "tws-setup-")));
  const layer = layerOf?.(top);
  const base = join(top, "state");
  const folder = join(base, "projects", "app-1");
  mkdirSync(join(folder, "workspace-templates"), { recursive: true });
  writeFileSync(
    join(folder, "workspace-templates", "default.yaml"),
    `version: 1\nslug: default\nname: Default\npost_setup: ${JSON.stringify(postSetup)}\n`,
  );
  writeFileSync(
    join(base, "projects.yaml"),
    `version: 3\nexecutor:\n  sandbox:\n    mode: none\n    workspace_paths: [${top}/caches]\n${
      layer === undefined ? "" : `    templates:\n      default: ${layer}\n`
    }projects: []\n`,
  );
  const repo = join(top, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
  git("init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "one");
  const provider = new GitWorktreeProvider(repo, DEFAULT_WORKTREE, {
    stateBase: base,
    env: { PATH: process.env.PATH, KODEL_SANDBOX: "none" },
    redact: (text) => text.replaceAll("s3cr3t", "[REDACTED]"),
  });
  const chosen = chooseWorkspaceTemplate(base, folder, {});
  return { top, base, repo, provider, chosen };
}

describe("TASK-WS post_setup and the pinned sandbox", () => {
  test("tws_post_setup_runs_before_the_workspace_is_ready", async () => {
    const p = await project(["echo one > setup.txt", "echo two >> setup.txt"]);
    const made = await p.provider.prepare({
      runId: RUN,
      ...(p.chosen ? { template: p.chosen } : {}),
    });
    expect(readFileSync(join(made?.path as string, "setup.txt"), "utf8")).toBe("one\ntwo\n");
    const record = readWorkspaceRecord(p.base, made?.workspace as string);
    expect(record).toMatchObject({ status: "ready", template: "default" });
  });

  test("tws_a_failed_post_setup_refuses_the_start_and_keeps_a_failed_record", async () => {
    const p = await project(["echo s3cr3t; exit 3", "echo never > never.txt"]);
    let caught: unknown;
    try {
      await p.provider.prepare({ runId: RUN, ...(p.chosen ? { template: p.chosen } : {}) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(KodelError);
    expect((caught as KodelError).code).toBe("WORKSPACE_SETUP_FAILED");
    const id = (caught as KodelError).details?.workspace as string;
    const record = readWorkspaceRecord(p.base, id);
    expect(record?.status).toBe("failed");
    expect(record?.error_message).toContain("exited 3");
    expect(record?.error_message).toContain("[REDACTED]");
    expect(record?.error_message).not.toContain("s3cr3t");
    // The folder is taken away; the second command never ran.
    expect(existsSync(record?.path as string)).toBe(false);
  });

  test("tws_a_workspace_keeps_the_sandbox_of_its_template", async () => {
    const p = await project([], (top) => `{ write_paths: [${top}/caches/gradle] }`);
    const made = await p.provider.prepare({
      runId: RUN,
      ...(p.chosen ? { template: p.chosen } : {}),
    });
    const path = made?.path as string;
    const gradle = `${p.top}/caches/gradle`;
    expect(readWorkspaceRecord(p.base, made?.workspace as string)?.sandbox_layer).toEqual({
      write_paths: [gradle],
    });
    const node: SandboxSettings = {
      mode: "disk",
      read_paths: [],
      write_paths: [],
      workspace_paths: [`${p.top}/caches`],
    };
    // The folder's sandbox is the node's with the template's write path, from the record.
    expect(workspaceSandboxSettings(p.base, path, node).write_paths).toEqual([gradle]);
    // A subfolder of the workspace gets the same.
    expect(workspaceSandboxSettings(p.base, join(path, "sub"), node).write_paths).toEqual([gradle]);
    // The person tightens the node: the pinned layer no longer narrows it, and the sandbox is refused.
    expect(() => workspaceSandboxSettings(p.base, path, { ...node, workspace_paths: [] })).toThrow(
      /workspace_paths/,
    );
    expect(() => workspaceSandboxSettings(p.base, path, { ...node, mode: "docker" })).toThrow();
    // A folder with no record gets the node's sandbox as it is.
    expect(workspaceSandboxSettings(p.base, p.repo, node).write_paths).toEqual([]);
  });
});
