/** TASK-PC62: `kodel plugin …`, the person's commands and the reads. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { runCli } from "../src/cli";
import { readHiddenLine } from "../src/secret-prompt";

let dir: string;
let state: string;
let plugin: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-cliplug-"));
  state = await mkdtemp(join(tmpdir(), "kodel-cliplug-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
  plugin = writePlugin(
    join(state, "plugins", "local", "acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      env: ["ACME_TOKEN"],
    },
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(
  args: string[],
  o: {
    interactive?: boolean;
    stdin?: string;
    env?: Record<string, string>;
    /** What the person types at the terminal's question; set when stdin is a terminal. */
    typed?: (question: string) => string | undefined;
  } = {},
) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: o.interactive ?? false,
    environment: {
      KODEL_STATE_DIR: state,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...o.env,
    },
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
    ...(o.typed === undefined
      ? {}
      : { readSecretLine: async (question: string) => o.typed?.(question) }),
  });
  return { code, out, err };
}

describe("kodel plugin", () => {
  test("pc62_trust_refuses_without_terminal", async () => {
    for (const args of [
      ["plugin", "add", plugin, "--prefix", "ACM"],
      ["plugin", "trust", "acme"],
      ["secret", "set", "ACME_TOKEN"],
      ["secret", "rm", "ACME_TOKEN"],
      ["plugin", "rm", "acme"],
    ]) {
      const r = await cli(args);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("for a person at a terminal");
    }
  });

  test("e2e_secret_set_asks_one_line_at_a_terminal_and_reads_a_pipe_to_its_end", async () => {
    const asked: string[] = [];
    const typed = await cli(["secret", "set", "ACME_TOKEN"], {
      interactive: true,
      stdin: "never read",
      typed: (question) => {
        asked.push(question);
        return "tok-typed";
      },
    });
    expect(typed.code).toBe(0);
    expect(asked).toEqual(["Value of ACME_TOKEN (not shown): "]);
    expect(typed.out).not.toContain("tok-typed");
    // Gave up at the question: nothing is set.
    const quit = await cli(["secret", "set", "OTHER"], {
      interactive: true,
      typed: () => undefined,
    });
    expect(quit.code).not.toBe(0);
    expect(quit.err).toContain("no value was given");
    expect((await cli(["secret", "ls"])).out).not.toContain("OTHER");
    // Piped: the whole input, its last newline dropped.
    const piped = await cli(["secret", "set", "PIPED"], { interactive: true, stdin: "a b\n" });
    expect(piped.code).toBe(0);
  });

  test("e2e_secret_prompt_reads_one_line_without_echo", async () => {
    const input = Object.assign(new EventEmitter(), {
      raw: [] as boolean[],
      setRawMode(raw: boolean) {
        this.raw.push(raw);
      },
      resume() {},
      pause() {},
    });
    let shown = "";
    const output = { write: (t: string) => (shown += t) };
    const line = readHiddenLine(input, output, "Value: ");
    input.emit("data", Buffer.from("abx"));
    input.emit("data", Buffer.from("\u007fc\rleft over"));
    expect(await line).toBe("abc");
    expect(shown).toBe("Value: \n");
    expect(input.raw).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
    const quit = readHiddenLine(input, output, "Value: ");
    input.emit("data", "\u0003");
    expect(await quit).toBeUndefined();
  });

  test("pc62_trust_refuses_under_kodel_engine", async () => {
    const r = await cli(["plugin", "trust", "acme"], {
      interactive: true,
      env: { KODEL_ENGINE: "1" },
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("for a person");
  });

  test("pc62_add_secret_trust_ls_as_the_person", async () => {
    const added = await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true });
    expect(added.code).toBe(0);
    expect(added.out).toContain("kodel plugin trust acme");
    expect(added.out).toContain("reads      ACME_TOKEN");
    const listed = await cli(["plugin", "ls"]);
    expect(listed.out).toContain("acme  0.1.0  untrusted  secrets not set: ACME_TOKEN");
    expect(
      (
        await cli(["secret", "set", "ACME_TOKEN", "--agents", "--expires", "2099-01-31"], {
          interactive: true,
          stdin: "tok-value-1\n",
        })
      ).code,
    ).toBe(0);
    const trusted = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(trusted.code).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted\n");
    const doctor = await cli(["plugin", "doctor"]);
    expect(doctor.out).toContain("verify: ok");
    // psbc: the secret is the project's; ls names it, never its value.
    const secrets = await cli(["secret", "ls"]);
    expect(secrets.out).toMatch(
      /^ACME_TOKEN {2}set by local on \d{4}-\d{2}-\d{2} {2}expires 2099-01-31 {2}agents\n$/,
    );
    expect(secrets.out).not.toContain("tok-value-1");
    expect((await cli(["secret", "rm", "ACME_TOKEN"], { interactive: true })).out).toContain(
      "ACME_TOKEN is removed",
    );
  });
});
