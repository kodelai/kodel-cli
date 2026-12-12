import { describe, expect, test } from "bun:test";
import { claudeManagerMcpConfig } from "../src/manager-claude";
import {
  CODEX_MANAGER_CLOSURE,
  codexManagerArgv,
  codexManagerArgvProblem,
  codexManagerVersionProblem,
  codexModelsOf,
} from "../src/manager-codex";

const mcpConfig = claudeManagerMcpConfig({
  exec: "/bin/node",
  args: ["/x/kodel.js"],
  env: { KODEL_STATE_DIR: "/state" },
});

describe("mgro a manager of the node over codex", () => {
  test("mgro_codex_manager_argv_has_its_tools_off_and_the_nodes_server_only", () => {
    const argv = codexManagerArgv({ mcpConfig });
    expect(argv.slice(0, 6)).toEqual([
      "codex",
      "app-server",
      "--listen",
      "ws://127.0.0.1:0",
      "--ws-auth",
      "capability-token",
    ]);
    for (const key of [
      "features.shell_tool=false",
      "features.unified_exec=false",
      'web_search="disabled"',
    ])
      expect(argv).toContain(key);
    const server = argv.find((a) => a.startsWith("mcp_servers.kodel={")) ?? "";
    expect(server).toContain('"--role","manager"');
    expect(server).toContain('"--session-required"');
    expect(server).toContain('KODEL_STATE_DIR="/state"');
    expect(codexManagerArgvProblem(argv)).toBeUndefined();
  });

  test("mgro_codex_manager_argv_read_back_refuses_what_is_not_kodels_or_left_out", () => {
    const argv = codexManagerArgv({ mcpConfig });
    // a switch of the closure taken out
    const without = argv.filter(
      (a, i) => !(a === "features.shell_tool=false" || argv[i + 1] === "features.shell_tool=false"),
    );
    expect(codexManagerArgvProblem(without)).toContain("features.shell_tool=false");
    // a key of the person's
    expect(codexManagerArgvProblem([...argv, "-c", "features.shell_tool=true"])).toContain(
      "is not kodel's own",
    );
    // a worker's server, not a manager's
    const worker = argv.map((a) => a.replace('"--role","manager"', '"--role","worker"'));
    expect(codexManagerArgvProblem(worker)).toContain("not a manager's");
    expect(codexManagerArgvProblem(["sh", ...argv.slice(1)])).toContain("the program");
    expect(CODEX_MANAGER_CLOSURE.length).toBeGreaterThan(5);
  });

  test("mgro_codex_on_by_default_tools_are_off_and_only_a_checked_version_manages", () => {
    // what codex 0.165.0 `features list` has on by default and could hand a manager a tool
    for (const key of [
      "in_app_browser",
      "in_app_local_automation",
      "browser_use_external",
      "browser_use_full_cdp_access",
      "workspace_dependencies",
      "skill_mcp_dependency_install",
      "remote_plugin",
      "shell_snapshot",
    ]) {
      expect(CODEX_MANAGER_CLOSURE).toContain(`features.${key}=false`);
    }
    expect(codexManagerVersionProblem("0.165.0")).toBeUndefined();
    expect(codexManagerVersionProblem("0.165.3")).toBeUndefined();
    expect(codexManagerVersionProblem("0.166.0")).toContain("not a version");
    expect(codexManagerVersionProblem(undefined)).toContain("could not be read");
  });

  test("mgro_codex_models_come_from_model_list_with_their_efforts_and_default", () => {
    // as codex 0.165.0 answers `model/list`: `ultra` is not an effort kodel knows, a hidden model is left out
    expect(
      codexModelsOf({
        data: [
          {
            id: "gpt-6.1-terra",
            model: "gpt-6.1-terra",
            displayName: "GPT-6.1 Terra",
            description: "Efficient model.",
            hidden: false,
            supportedReasoningEfforts: [
              { reasoningEffort: "low" },
              { reasoningEffort: "high" },
              { reasoningEffort: "ultra" },
            ],
            defaultReasoningEffort: "high",
            isDefault: true,
          },
          { id: "secret", model: "secret", hidden: true },
          {
            id: "gpt-6-astra",
            model: "gpt-6-astra",
            displayName: "GPT-6 Astra",
            defaultReasoningEffort: "medium",
            isDefault: false,
          },
        ],
      }),
    ).toEqual([
      {
        id: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        description: "Efficient model.",
        efforts: ["low", "high"],
        default_effort: "high",
        default: true,
      },
      // a default effort it does not list is not kept
      { id: "gpt-6-astra", label: "GPT-6 Astra" },
    ]);
    expect(codexModelsOf(undefined)).toEqual([]);
  });
});
