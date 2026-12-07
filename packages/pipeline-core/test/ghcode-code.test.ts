/** The code host contract and the `code` surface of a plugin's manifest. */
import { describe, expect, test } from "bun:test";
import {
  CODE_LOG_TAIL_BYTES,
  type KodelError,
  parseRemoteUrl,
  readChecks,
  readFailedLogs,
  readMergeResult,
  readPullRequest,
  readRepoRef,
  repoOfRemote,
} from "../src";
import {
  BUILT_SURFACES,
  formatFrom,
  PLUGIN_CODE_CODES,
  PLUGIN_TASK_CODES,
  parseFrom,
  parseManifest,
  trustSummary,
} from "../src/plugins";

const manifest = (extra: Record<string, unknown>) =>
  JSON.stringify({ id: "gh", version: "1.0.0", api: 1, entry: "plugin.ts", ...extra });

function refusal(work: () => unknown): KodelError {
  try {
    work();
  } catch (e) {
    return e as KodelError;
  }
  throw new Error("did not fail");
}

const SHA = "a".repeat(40);
const PR = {
  number: 3,
  url: "https://github.com/o/r/pull/3",
  head_sha: SHA,
  head_ref: "kodel/r_1",
  base_ref: "main",
  draft: true,
  state: "open",
  mergeable: null,
};

describe("the code surface of a manifest", () => {
  test("ghcode_manifest_code_surface_is_built", () => {
    expect(BUILT_SURFACES).toContain("code");
    const m = parseManifest(manifest({ code: { hosts: ["github.com"] }, credentials: ["github"] }));
    expect(m.code).toEqual({ hosts: ["github.com"] });
    expect(m.tasks).toBeUndefined();
  });

  test("ghcode_manifest_code_hosts_are_checked", () => {
    for (const code of [
      {},
      { hosts: [] },
      { hosts: ["*.github.com"] },
      { hosts: ["github.com:443"] },
    ]) {
      expect(refusal(() => parseManifest(manifest({ code }))).code).toBe("PLUGIN_INVALID");
    }
    const unknown = refusal(() =>
      parseManifest(manifest({ code: { hosts: ["a.b"], merge: true } })),
    );
    expect(unknown.message).toContain("code.merge is not a key of the code surface");
  });

  test("ghcode_trust_summary_names_the_code_hosts", () => {
    const m = parseManifest(manifest({ code: { hosts: ["github.com"] } }));
    const s = trustSummary({
      manifest: m,
      from: "builtin:github",
      options: {},
      source: {},
      hashes: { tree: "t", manifest: "m", config: "c" },
      files: 2,
      bytes: 10,
    });
    expect(s.surfaces).toEqual(["code"]);
    expect(s.code_hosts).toEqual(["github.com"]);
    expect(s.receives.some((r) => r.includes("pull requests"))).toBe(true);
  });

  test("ghcode_builtin_from_is_parsed_and_formatted", () => {
    expect(parseFrom("builtin:github")).toEqual({ kind: "builtin", name: "github" });
    expect(formatFrom({ kind: "builtin", name: "github" })).toBe("builtin:github");
    expect(refusal(() => parseFrom("builtin:gitlab")).code).toBe("CONFIG_INVALID");
  });

  test("ghcode_plugin_error_codes_stay_in_their_surface", () => {
    expect([...PLUGIN_CODE_CODES].sort()).toEqual([
      "CODE_ADAPTER_FAILED",
      "CODE_AUTH_FAILED",
      "CODE_NOT_FOUND",
      "CODE_RATE_LIMITED",
    ]);
    expect(PLUGIN_TASK_CODES.some((c) => c.startsWith("CODE_"))).toBe(false);
  });
});

describe("remotes", () => {
  test("ghcode_remote_urls_name_host_and_repository", () => {
    const want = { host: "github.com", owner: "acme", name: "app" };
    for (const url of [
      "git@github.com:acme/app.git",
      "https://github.com/acme/app",
      "https://github.com/acme/app.git/",
      "ssh://git@github.com:22/acme/app.git",
      "https://GitHub.com/acme/app",
    ]) {
      expect(repoOfRemote(url, "github.com")).toEqual(want);
    }
    expect(repoOfRemote("git@gitlab.com:acme/app.git", "github.com")).toBeUndefined();
    expect(repoOfRemote("https://github.com/acme/group/app", "github.com")).toBeUndefined();
    expect(parseRemoteUrl("/srv/git/app.git")).toBeUndefined();
    expect(parseRemoteUrl("C:\\repos\\app")).toBeUndefined();
    expect(parseRemoteUrl("https://github.com/acme/../x")).toBeUndefined();
    expect(parseRemoteUrl("https://gitlab.com/a/b/c.git")).toEqual({
      host: "gitlab.com",
      path: "a/b/c",
    });
  });
});

describe("what a plugin answers is read fail-closed", () => {
  test("ghcode_pull_request_is_checked", () => {
    expect(readPullRequest(PR)).toEqual(PR as never);
    for (const bad of [
      { ...PR, head_sha: "abc" },
      { ...PR, state: "draft" },
      { ...PR, number: 0 },
      { ...PR, mergeable: "yes" },
      null,
    ]) {
      expect(refusal(() => readPullRequest(bad, "p")).code).toBe("CODE_ADAPTER_FAILED");
    }
    expect(readRepoRef(null)).toBeUndefined();
    expect(refusal(() => readRepoRef({ host: "h", owner: "" })).code).toBe("CODE_ADAPTER_FAILED");
  });

  test("ghcode_checks_logs_and_merge_are_checked", () => {
    const checks = {
      checks: [{ id: "1", name: "b", status: "completed", conclusion: "success", required: true }],
      required_known: true,
    };
    expect(readChecks(checks)).toEqual(checks as never);
    expect(
      refusal(() =>
        readChecks({ ...checks, checks: [{ ...checks.checks[0], conclusion: "green" }] }),
      ).code,
    ).toBe("CODE_ADAPTER_FAILED");
    const long = readFailedLogs([{ name: "b", log: "x".repeat(CODE_LOG_TAIL_BYTES + 5) }]);
    expect(long[0]?.log.length).toBe(CODE_LOG_TAIL_BYTES);
    expect(readMergeResult({ merged: true, sha: SHA })).toEqual({ merged: true, sha: SHA });
    expect(readMergeResult({ merged: false, reason: "head_moved", message: "m" })).toEqual({
      merged: false,
      reason: "head_moved",
      message: "m",
    });
    for (const bad of [{ merged: true }, { merged: false, reason: "nope", message: "m" }, "yes"]) {
      expect(refusal(() => readMergeResult(bad)).code).toBe("CODE_ADAPTER_FAILED");
    }
  });
});
