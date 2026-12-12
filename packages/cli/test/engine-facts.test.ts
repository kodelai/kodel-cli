/** The facts of the engines a project offers (PSCR-E): on the PATH, the version, signed in as the doctor checks it. */
import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineFacts } from "../src/engine-facts";

const probe = {
  find: async (program: string) => (program === "codex" ? undefined : `/bin/${program}`),
  exec: async () => ({ stdout: "1.2.3\n" }),
};

describe("pscr_e the facts of the engines", () => {
  test("pscr_e_engine_facts_say_installed_version_and_sandbox_sign_in", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "kodel-facts-")));
    try {
      const facts = await engineFacts({
        base,
        environment: { KODEL_SANDBOX: "disk", ANTHROPIC_API_KEY: "x" },
        platform: "linux",
        probe,
        exec: async () => {
          throw new Error("not run under the sandbox");
        },
      });
      expect(facts.claude).toEqual({ installed: true, version: "1.2.3", signed_in: "yes" });
      expect(facts.codex).toEqual({ installed: false, signed_in: "unknown" });
      // opencode may sign in by a key kodel cannot see.
      expect(facts.opencode?.signed_in).toBe("unknown");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("pscr_e_engine_facts_without_a_sandbox_ask_the_engines_own_sign_in", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "kodel-facts-")));
    try {
      const asked: string[] = [];
      const facts = await engineFacts({
        base,
        environment: { KODEL_SANDBOX: "none" },
        platform: "linux",
        probe,
        exec: async (file, args) => {
          asked.push([file, ...args].join(" "));
          throw new Error("no answer");
        },
      });
      // A probe that does not answer leaves the sign-in unknown, never "no".
      expect(facts.claude).toMatchObject({ installed: true, signed_in: "unknown" });
      expect(asked.some((line) => line.startsWith("claude"))).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
