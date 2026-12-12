// TASK-M4CA: `kodel agent login` signs an engine in for the sandbox, in a folder of its own in the state base.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { AgentContext } from "../src/agent-commands";
import { askPastedToken, runAgentLogin } from "../src/agent-login";

const context = () => {
  const base = mkdtempSync(join(tmpdir(), "m4ca-login-"));
  const out: string[] = [];
  const ctx = {
    environment: { KODEL_STATE_DIR: base, PATH: "/usr/bin" },
    out: (text: string) => out.push(text),
    fail: (message: string): never => {
      throw new Error(message);
    },
  } as unknown as AgentContext;
  return { base, out, ctx };
};

describe("TASK-M4CA kodel agent login", () => {
  test("m4ca_login_claude_keeps_the_pasted_token_private", async () => {
    const { base, ctx, out } = context();
    const ran: string[][] = [];
    await runAgentLogin(
      ctx,
      "claude",
      {},
      {
        run: (argv) => (ran.push(argv), 0),
        readToken: async () => `  sk-ant-oat01-${"x".repeat(100)} \n`,
      },
    );
    expect(ran).toEqual([["claude", "setup-token"]]);
    const file = join(base, "engines", "claude", "oauth-token");
    expect(readFileSync(file, "utf8")).toBe(`sk-ant-oat01-${"x".repeat(100)}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(out.join("")).toContain("signed in for the sandbox");
  });

  test("m4ca_login_claude_joins_a_wrapped_paste_and_refuses_a_cut_one", async () => {
    const { base, ctx } = context();
    const full = `sk-ant-oat01-${"a".repeat(66)}${"b".repeat(29)}`;
    await runAgentLogin(
      ctx,
      "claude",
      { tokenStdin: true },
      { readToken: async () => `${full.slice(0, 79)}\n ${full.slice(79)}\n` },
    );
    expect(readFileSync(join(base, "engines", "claude", "oauth-token"), "utf8")).toBe(`${full}\n`);
    await expect(
      runAgentLogin(
        ctx,
        "claude",
        { tokenStdin: true },
        { readToken: async () => full.slice(0, 79) },
      ),
    ).rejects.toThrow(/looks cut/);
  });

  test("m4ca_login_reads_the_lines_of_a_paste_until_an_empty_one", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const read = askPastedToken("Token: ", input, output);
    input.write("sk-ant-oat01-first\n");
    // The second line comes much later than the first (pasted on its own): still the same token.
    await new Promise((done) => setTimeout(done, 700));
    input.write(" second\n");
    input.write("\n");
    expect(await read).toBe("sk-ant-oat01-first second");
  });

  test("m4ca_login_claude_refuses_what_is_no_token", async () => {
    const { ctx } = context();
    await expect(
      runAgentLogin(ctx, "claude", { tokenStdin: true }, { readToken: async () => "two words" }),
    ).rejects.toThrow(/not a token/);
  });

  test("m4ca_login_codex_runs_codex_login_in_its_own_folder", async () => {
    const { base, ctx } = context();
    const seen: Record<string, string | undefined>[] = [];
    await runAgentLogin(
      ctx,
      "codex",
      {},
      {
        run: (argv, env) => {
          expect(argv).toEqual(["codex", "login"]);
          seen.push(env);
          const file = join(env.CODEX_HOME as string, "auth.json");
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, "{}");
          return 0;
        },
      },
    );
    expect(seen[0]?.CODEX_HOME).toBe(join(base, "engines", "codex"));
    expect(existsSync(join(base, "engines", "codex", "auth.json"))).toBe(true);
  });

  test("m4ca_login_says_when_the_engine_left_no_signin", async () => {
    const { ctx } = context();
    await expect(runAgentLogin(ctx, "opencode", {}, { run: () => 0 })).rejects.toThrow(
      /left no sign-in/,
    );
    await expect(runAgentLogin(ctx, "nope", {}, { run: () => 0 })).rejects.toThrow(
      /knows no sign-in/,
    );
  });
});
