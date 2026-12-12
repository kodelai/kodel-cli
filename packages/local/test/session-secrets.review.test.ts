/**
 * review: the values a project gives its agents (TASK-PSBC) reach only the agents under its root, and never what a
 * session writes, in any of the forms a program may print them (`session-env.ts`, `session-pipes.ts`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  sessionEnv,
  setSuppliedVariables,
  setWithheldVariables,
  suppliedIn,
  withheldIn,
} from "../src/session-env";
import { PipesSessionAdapter } from "../src/session-pipes";

const entry = join(import.meta.dir, "../src/session-holder-entry.ts");

let base: string;
let root: string;
let adapter: PipesSessionAdapter;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "kd-rsec-base-"));
  root = mkdtempSync(join(tmpdir(), "kd-rsec-root-"));
  adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: [entry, "holder"] },
    intermediate: { exec: process.execPath, args: [entry] },
    pollMs: 50,
  });
});

afterEach(() => {
  setSuppliedVariables([]);
  setWithheldVariables([]);
  rmSync(base, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("review project secrets of a session", () => {
  test("review_session_secrets_a_folder_that_only_starts_like_the_root_gets_nothing", () => {
    setSuppliedVariables([{ name: "TOKEN", root: "/work/p1", value: "secret-value-123456" }]);
    expect(suppliedIn("/work/p1")).toEqual({ TOKEN: "secret-value-123456" });
    expect(suppliedIn("/work/p1-other")).toEqual({});
    expect(suppliedIn("/work/p")).toEqual({});
    expect(suppliedIn("/work")).toEqual({});
  });

  test("review_session_secrets_an_empty_value_is_never_passed_on", () => {
    setSuppliedVariables([
      { name: "TOKEN", root: "/work/p1", value: "" },
      { name: "OTHER", root: "/work/p1", value: "other-value-123456" },
    ]);
    expect(suppliedIn("/work/p1")).toEqual({ OTHER: "other-value-123456" });
    const env = sessionEnv(undefined, false, {}, "/work/p1");
    expect(env.TOKEN).toBeUndefined();
    expect(env.KODEL_SECRET_NAMES).toBe("OTHER");
  });

  test("review_session_secrets_a_withheld_name_is_withheld_where_the_folder_is_not_known", () => {
    setWithheldVariables([{ name: "ACME", passUnder: ["/work/p1"] }]);
    expect([...withheldIn(undefined)]).toEqual(["ACME"]);
    expect([...withheldIn("/work/p1/x")]).toEqual([]);
    // A spec that names a KODEL_ variable never sets it, and the engine mark is always forced.
    const env = sessionEnv({ KODEL_ENGINE: "0", KODEL_STATE_DIR: "/evil" }, false, {}, "/w");
    expect(env.KODEL_ENGINE).toBe("1");
    expect(env.KODEL_STATE_DIR).toBeUndefined();
  });

  // Bug (review 2026-12-11): the root test is a string prefix of an unnormalized cwd, so `<root>/../other` gets the root's secrets; enable with the fix
  test.skip("review_session_secrets_a_folder_that_climbs_out_of_the_root_gets_nothing", () => {
    setSuppliedVariables([{ name: "TOKEN", root: "/work/p1", value: "secret-value-123456" }]);
    setWithheldVariables([{ name: "ACME", passUnder: ["/work/p1"] }]);
    expect(suppliedIn("/work/p1/../p2")).toEqual({});
    expect([...withheldIn("/work/p1/../p2")]).toEqual(["ACME"]);
  });

  test("review_session_secrets_a_value_printed_raw_or_json_escaped_never_reaches_the_output", async () => {
    // A value with characters JSON escapes: a quote, a backslash and a slash.
    const value = 'stored"value\\with/slash-0123456789';
    setSuppliedVariables([{ name: "DEMO_PASS", root, value }]);
    const script = [
      `node -e 'process.stdout.write("len=" + (process.env.DEMO_PASS ?? "").length + "\\n")'`,
      'printf "raw=%s\\n" "$DEMO_PASS"',
      `node -e 'process.stdout.write("json=" + JSON.stringify(process.env.DEMO_PASS) + "\\n")'`,
      `node -e 'process.stdout.write("slashes=" + JSON.stringify(process.env.DEMO_PASS).replaceAll("/", "\\\\/") + "\\n")'`,
      'echo "done"',
    ].join("; ");
    const { id } = await adapter.start({
      argv: ["sh", "-c", script],
      cwd: root,
      timeoutMs: 20_000,
      inheritEnv: false,
      env: { PATH: process.env.PATH ?? "/bin" },
    });
    await adapter.wait(id, { timeoutMs: 15_000 });
    const { text } = await adapter.tail(id);
    expect(text).toContain("done");
    // The value did reach the session: only its printed forms are hidden.
    expect(text).toContain(`len=${value.length}`);
    expect(text).toContain("raw=");
    expect(text).toContain("json=");
    expect(text).toContain("slashes=");
    expect(text).not.toContain(value);
    expect(text).not.toContain(JSON.stringify(value).slice(1, -1));
    expect(text).not.toContain(JSON.stringify(value).slice(1, -1).replaceAll("/", "\\/"));
  }, 30_000);

  test("review_session_secrets_a_session_outside_the_root_does_not_get_the_value", async () => {
    const other = mkdtempSync(join(tmpdir(), "kd-rsec-other-"));
    try {
      setSuppliedVariables([
        { name: "DEMO_PASS", root: other, value: "other-project-value-0123456789" },
      ]);
      const { id } = await adapter.start({
        argv: ["sh", "-c", 'printf "value=[%s]\\n" "$DEMO_PASS"'],
        cwd: root,
        timeoutMs: 20_000,
        inheritEnv: false,
        env: { PATH: process.env.PATH ?? "/bin" },
      });
      await adapter.wait(id, { timeoutMs: 15_000 });
      expect((await adapter.tail(id)).text).toContain("value=[]");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }, 30_000);
});
