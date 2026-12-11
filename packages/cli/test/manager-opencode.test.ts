import { describe, expect, test } from "bun:test";
import { claudeManagerMcpConfig } from "../src/manager-claude";
import {
  opencodeManagerArgv,
  opencodeManagerArgvProblem,
  opencodeManagerRules,
  opencodeModelsOf,
} from "../src/manager-opencode";
import { OPENCODE_RULES_FLAG } from "../src/opencode-worker";

const mcpConfig = claudeManagerMcpConfig({
  exec: "/bin/node",
  args: ["/x/kodel.js"],
  env: { KODEL_STATE_DIR: "/state" },
});
const served = ["manager_projects", "manager_inbox"];

describe("mgro a manager of the node over opencode", () => {
  test("mgro_opencode_manager_rules_deny_everything_but_the_managers_tools", () => {
    expect(opencodeManagerRules(served)).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "kodel_manager_projects", resource: "*", effect: "allow" },
      { action: "kodel_manager_inbox", resource: "*", effect: "allow" },
    ]);
    const argv = opencodeManagerArgv({ mcpConfig, served });
    expect(opencodeManagerArgvProblem(argv, served)).toBeUndefined();
  });

  test("mgro_opencode_manager_argv_read_back_refuses_a_tool_or_a_server_that_is_not_the_managers", () => {
    const argv = opencodeManagerArgv({ mcpConfig, served });
    const at = argv.indexOf(OPENCODE_RULES_FLAG) + 1;
    const withShell = [...argv];
    withShell[at] = JSON.stringify([
      ...opencodeManagerRules(served),
      { action: "shell", resource: "*", effect: "allow" },
    ]);
    expect(opencodeManagerArgvProblem(withShell, served)).toContain("shell");
    const open = [...argv];
    open[at] = JSON.stringify([{ action: "*", resource: "*", effect: "allow" }]);
    expect(opencodeManagerArgvProblem(open, served)).toContain("deny everything first");
    const worker = argv.map((a) => a.replace('"--role","manager"', '"--role","worker"'));
    expect(opencodeManagerArgvProblem(worker, served)).toContain("not a manager's");
  });

  test("mgro_opencode_models_are_the_lines_of_opencode_models", () => {
    expect(
      opencodeModelsOf("openai/gpt-5.4-mini\nopencode/big-pickle\n\nnot a model\nWARN something\n"),
    ).toEqual([
      { id: "openai/gpt-5.4-mini", label: "openai/gpt-5.4-mini" },
      { id: "opencode/big-pickle", label: "opencode/big-pickle" },
    ]);
  });
});
