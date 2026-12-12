/** TASK-YX58: `kodel connector …`, the person's commands and the reads, over a real stdio MCP server. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";

const SERVER = join(import.meta.dir, "../../local/test/fixtures/connector/echo-server.ts");

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-cliconn-"));
  state = await mkdtemp(join(tmpdir(), "kodel-cliconn-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(
  args: string[],
  o: { interactive?: boolean; stdin?: string; answers?: boolean[] } = {},
) {
  let out = "";
  let err = "";
  const questions: string[] = [];
  const answers = [...(o.answers ?? [])];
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
      // The fixture lives in the repository, which a sandboxed connector cannot read (connector-sandbox.test.ts).
      KODEL_SANDBOX: "none",
    },
    confirm: async (question: string) => {
      questions.push(question);
      return answers.shift() ?? true;
    },
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
  });
  return { code, out, err, questions };
}

describe("yx58 kodel connector", () => {
  test("yx58_persons_commands_refuse_without_a_terminal", async () => {
    for (const args of [
      ["connector", "add", "echo", "--url", "https://h/mcp"],
      ["connector", "approve", "echo"],
      ["connector", "grant", "echo"],
      ["connector", "revoke", "echo"],
      ["connector", "unapprove", "echo"],
      ["connector", "rm", "echo"],
    ]) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).not.toBe(0);
    }
    const ls = await cli(["connector", "ls"]);
    expect(ls.code).toBe(0);
    expect(ls.out).toContain("no connector in the node's catalog");
  });

  test("yx58_add_approve_grant_then_the_agent_reads", async () => {
    const add = await cli(
      [
        "connector",
        "add",
        "echo",
        "--env",
        "ECHO_TOKEN=${secret:ECHO_TOKEN}",
        "--",
        process.execPath,
        SERVER,
      ],
      { interactive: true },
    );
    expect(add.code, add.err).toBe(0);
    expect(add.out).toContain("kodel connector approve echo");
    expect(add.out).toContain("kodel secret set ECHO_TOKEN");
    expect(await readFile(join(state, "connectors", "catalog.yaml"), "utf8")).toContain(
      "${secret:ECHO_TOKEN}",
    );

    let ls = await cli(["connector", "ls"]);
    expect(ls.out).toContain("echo  stdio  not approved, not granted here");

    const secret = await cli(["secret", "set", "ECHO_TOKEN", "--node"], {
      interactive: true,
      stdin: "tok-123456789",
    });
    expect(secret.code, secret.err).toBe(0);
    expect(await readFile(join(state, "secrets", "node.json"), "utf8")).toContain("ECHO_TOKEN");

    // A refused start: the person said no to running the command; nothing is approved.
    const no = await cli(["connector", "approve", "echo"], { interactive: true, answers: [false] });
    expect(no.code).not.toBe(0);
    expect(no.questions[0]).toContain("Start");

    const approve = await cli(["connector", "approve", "echo"], { interactive: true });
    expect(approve.code, approve.err).toBe(0);
    expect(approve.out).toContain("echo  (read-only)  Echo the text.");
    expect(approve.questions).toHaveLength(2);
    expect(approve.questions[1]).toContain('Approve connector "echo" with these 3 tools?');

    const grant = await cli(["connector", "grant", "echo", "--tools", "echo"], {
      interactive: true,
    });
    expect(grant.code, grant.err).toBe(0);
    ls = await cli(["connector", "ls"]);
    expect(ls.out).toContain("echo  stdio  ready  granted: echo");

    const tools = await cli(["connector", "tools", "echo"]);
    expect(tools.out.trim()).toBe("echo  (read-only)  Echo the text.");

    const doctor = await cli(["connector", "doctor"]);
    expect(doctor.code, doctor.out).toBe(0);
    expect(doctor.out).toContain("echo  answers; 3 tools served");

    const manager = await cli(["connector", "grant", "echo", "--manager", "--tools", "echo"], {
      interactive: true,
    });
    expect(manager.code, manager.err).toBe(0);
    expect(manager.out).toContain("granted echo to the node's manager: echo");
    expect(await readFile(join(state, "projects.yaml"), "utf8")).toContain("connectors:");
    const unmanaged = await cli(["connector", "revoke", "echo", "--manager"], {
      interactive: true,
    });
    expect(unmanaged.out).toContain("revoked echo from the node's manager");

    const revoke = await cli(["connector", "revoke", "echo"], { interactive: true });
    expect(revoke.out).toContain("revoked echo");
    const rm = await cli(["connector", "rm", "echo"], { interactive: true });
    expect(rm.out).toContain("removed echo");
  });

  test("yx58_add_refuses_a_bad_entry", async () => {
    const both = await cli(["connector", "add", "x1", "--url", "https://h/mcp", "--", "a"], {
      interactive: true,
    });
    expect(both.code).not.toBe(0);
    expect(both.err).toContain("give one of --url");
    const header = await cli(
      ["connector", "add", "x1", "--header", "nocolon", "--url", "https://h/mcp"],
      {
        interactive: true,
      },
    );
    expect(header.code).not.toBe(0);
    const kodel = await cli(["connector", "add", "kodel", "--url", "https://h/mcp"], {
      interactive: true,
    });
    expect(kodel.code).not.toBe(0);
    expect(kodel.err).toContain("kodel's own server");
  });
});
