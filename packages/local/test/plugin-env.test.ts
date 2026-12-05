import { afterEach, describe, expect, test } from "bun:test";
import { engineEnv } from "../src/host";
import { sessionEnv, setWithheldVariables } from "../src/session-env";

afterEach(() => setWithheldVariables([]));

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
});
