import { describe, expect, test } from "bun:test";
import { probeEngines } from "../src/engine-probe";

const base = { environment: { PATH: "/bin" }, platform: "linux" as const };
const at = (names: string[]) => async (program: string) =>
  names.includes(program) ? `/bin/${program}` : undefined;

describe("engine probe", () => {
  test("onboard_engines_lists_the_three_with_found_version_and_problem", async () => {
    const answers: Record<string, string> = {
      "/bin/claude": "2.1.3 (Claude Code)\n",
      "/bin/opencode": "no version here",
    };
    const engines = await probeEngines({
      ...base,
      find: at(["claude", "opencode"]),
      exec: async (program) => ({ stdout: answers[`/bin/${program}`] ?? answers[program] ?? "" }),
    });
    expect(engines).toEqual([
      { name: "claude", found: true, path: "/bin/claude", version: "2.1.3" },
      { name: "codex", found: false, problem: "codex is not on the PATH of the node" },
      {
        name: "opencode",
        found: true,
        path: "/bin/opencode",
        problem: "`opencode --version` printed no version",
      },
    ]);
  });

  test("onboard_engines_version_is_dropped_when_it_is_not_a_version", async () => {
    for (const stdout of [
      "1.2.3\x1b[31m",
      "1.2.3\x00",
      `sk-ant-api03-SECRETSECRET 1.2.3 ${"x".repeat(100)}`,
      `1.2.3${"a".repeat(1_000_000)}`,
      "1.2.3-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]) {
      const [claude] = await probeEngines({
        ...base,
        find: at(["claude"]),
        exec: async () => ({ stdout }),
      });
      expect(claude?.version).toBeUndefined();
      expect(claude?.found).toBe(true);
      expect(claude?.problem).toBe("`claude --version` printed no version");
      expect(JSON.stringify(claude)).not.toContain("SECRET");
    }
  });

  test("onboard_engines_a_program_that_fails_is_found_without_version", async () => {
    const [claude] = await probeEngines({
      ...base,
      find: at(["claude"]),
      exec: async () => {
        throw new Error("boom: /secret/path");
      },
    });
    expect(claude).toEqual({
      name: "claude",
      found: true,
      path: "/bin/claude",
      problem: "`claude --version` printed no version",
    });
  });

  test("onboard_engines_none_run_on_windows", async () => {
    let ran = 0;
    const engines = await probeEngines({
      ...base,
      platform: "win32",
      find: async () => {
        ran++;
        return "x";
      },
    });
    expect(engines.map((e) => [e.name, e.found, e.problem])).toEqual([
      ["claude", false, "agents do not run on Windows"],
      ["codex", false, "agents do not run on Windows"],
      ["opencode", false, "agents do not run on Windows"],
    ]);
    expect(ran).toBe(0);
  });

  test("onboard_engines_probe_times_out_and_kills_the_program", async () => {
    const started: string[] = [];
    const given: number[] = [];
    const t0 = Date.now();
    const engines = await probeEngines({
      ...base,
      timeoutMs: 20,
      find: at(["claude", "codex", "opencode"]),
      // Never answers, as a hung program does; the probe gives up by itself.
      exec: (program, _args, timeoutMs) => {
        started.push(program);
        given.push(timeoutMs);
        return new Promise(() => {});
      },
    });
    // The three were started before any of them answered: they run in parallel.
    expect(started.sort()).toEqual(
      ["/bin/claude", "/bin/codex", "/bin/opencode"].map((p) => p.slice(5)),
    );
    expect(given).toEqual([20, 20, 20]);
    expect(Date.now() - t0).toBeLessThan(3_000);
    for (const engine of engines) {
      expect(engine.found).toBe(true);
      expect(engine.version).toBeUndefined();
      expect(engine.problem).toContain("printed no version");
    }
  });

  test("onboard_engines_timed_out_exec_gives_no_version", async () => {
    const [claude] = await probeEngines({
      ...base,
      find: at(["claude"]),
      exec: async () => ({ stdout: "9.9.9", timedOut: true }),
    });
    expect(claude?.version).toBeUndefined();
  });

  test("onboard_probe_never_runs_a_program_from_an_uncommitted_engines_block", async () => {
    const ran: string[] = [];
    const looked: string[] = [];
    // A project whose block names a planted program: the probe takes no project at all.
    await probeEngines({
      ...base,
      find: async (program) => {
        looked.push(program);
        return `/bin/${program}`;
      },
      exec: async (program) => {
        ran.push(program);
        return { stdout: "1.0.0" };
      },
    });
    expect(looked.sort()).toEqual(["claude", "codex", "opencode"]);
    expect(ran.sort()).toEqual(["claude", "codex", "opencode"]);
    expect(ran.join()).not.toContain("planted");
  });
});
