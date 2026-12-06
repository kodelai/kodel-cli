import { afterEach, describe, expect, test } from "bun:test";
import { engineEnv } from "../src/host";
import {
  sessionEnv,
  setSuppliedVariables,
  setWithheldVariables,
  suppliedIn,
} from "../src/session-env";

afterEach(() => {
  setWithheldVariables([]);
  setSuppliedVariables([]);
});

const base = { PATH: "/bin", ACME_TOKEN: "t", GITHUB_TOKEN: "g", HOME: "/h" };

describe("plugin variables and agents", () => {
  test("pc62_node_worker_does_not_inherit_plugin_env", () => {
    setWithheldVariables([{ name: "ACME_TOKEN", passUnder: [] }]);
    const env = sessionEnv(undefined, true, base, "/work/p1");
    expect(env.ACME_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBe("g");
    expect(
      engineEnv({ runId: "r", node: "n", attempt: 1, workdir: "/work/p1" }, base).ACME_TOKEN,
    ).toBeUndefined();
  });

  test("pc62_pass_env_reaches_worker_only_under_its_project", () => {
    setWithheldVariables([{ name: "GITHUB_TOKEN", passUnder: ["/work/p1"] }]);
    expect(sessionEnv(undefined, true, base, "/work/p1/sub").GITHUB_TOKEN).toBe("g");
    expect(sessionEnv(undefined, true, base, "/work/p10").GITHUB_TOKEN).toBeUndefined();
    expect(sessionEnv(undefined, true, base).GITHUB_TOKEN).toBeUndefined();
  });

  test("pc62_nothing_withheld_without_plugins", () => {
    expect(sessionEnv(undefined, true, base, "/x").ACME_TOKEN).toBe("t");
  });

  test("psbc_a_stored_value_reaches_the_agents_of_its_project_only", () => {
    setWithheldVariables([{ name: "GITHUB_TOKEN", passUnder: ["/work/p1"] }]);
    setSuppliedVariables([{ name: "GITHUB_TOKEN", root: "/work/p1", value: "stored" }]);
    // Under the project: the stored value, also for a worker started with an environment of its own.
    expect(sessionEnv(undefined, true, base, "/work/p1/.kodel/worktrees/r").GITHUB_TOKEN).toBe(
      "stored",
    );
    expect(sessionEnv({ PATH: "/bin" }, false, base, "/work/p1").GITHUB_TOKEN).toBe("stored");
    expect(
      engineEnv({ runId: "r", node: "n", attempt: 1, workdir: "/work/p1" }, base).GITHUB_TOKEN,
    ).toBe("stored");
    // Anywhere else, or where the folder is not known: nothing.
    expect(sessionEnv(undefined, true, base, "/work/p10").GITHUB_TOKEN).toBeUndefined();
    expect(sessionEnv(undefined, true, base).GITHUB_TOKEN).toBeUndefined();
    expect(suppliedIn(undefined)).toEqual({});
    // What the spec says itself still wins.
    expect(sessionEnv({ GITHUB_TOKEN: "spec" }, true, base, "/work/p1").GITHUB_TOKEN).toBe("spec");
  });

  test("psbc_an_agent_is_told_the_names_of_its_secrets_never_their_values", () => {
    setSuppliedVariables([{ name: "GITHUB_TOKEN", root: "/work/p1", value: "stored-value" }]);
    const env = sessionEnv(undefined, false, base, "/work/p1");
    expect(env.KODEL_SECRET_NAMES).toBe("GITHUB_TOKEN");
    // A name the spec sets itself is not the project's secret.
    expect(sessionEnv({ GITHUB_TOKEN: "own" }, false, base, "/work/p1").KODEL_SECRET_NAMES).toBe(
      undefined,
    );
    expect(sessionEnv(undefined, true, base, "/elsewhere").KODEL_SECRET_NAMES).toBeUndefined();
  });

  test("psbc_the_deepest_project_passes_its_own_value_and_kodel_names_never", () => {
    setSuppliedVariables([
      { name: "GITHUB_TOKEN", root: "/work", value: "outer" },
      { name: "GITHUB_TOKEN", root: "/work/inner", value: "inner" },
      { name: "KODEL_STATE_DIR", root: "/work", value: "/evil" },
    ]);
    expect(suppliedIn("/work/inner/x")).toEqual({ GITHUB_TOKEN: "inner" });
    expect(suppliedIn("/work/other")).toEqual({ GITHUB_TOKEN: "outer" });
    expect(sessionEnv(undefined, false, base, "/work").KODEL_STATE_DIR).toBeUndefined();
  });
});
