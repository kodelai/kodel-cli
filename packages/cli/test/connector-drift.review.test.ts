/**
 * Review 2026-12-11: `kodel connector doctor` and `approve` when a connector drifted from what the person approved
 * (TASK-YX58): its tools changed (a secret it reads changed what it serves), or how it is reached changed.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../src/cli";

const SERVER = join(import.meta.dir, "../../local/test/fixtures/connector/echo-server.ts");
const TOOLS_PLUGIN = join(import.meta.dir, "../../local/test/fixtures/connector/tools-plugin");

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-review-conn-"));
  state = await mkdtemp(join(tmpdir(), "kodel-review-conn-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  process.exitCode = 0;
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[], o: { interactive?: boolean; stdin?: string } = {}) {
  let out = "";
  let err = "";
  const questions: string[] = [];
  process.exitCode = 0;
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
      return true;
    },
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
  });
  const exit = process.exitCode;
  process.exitCode = 0;
  return { code, out, err, questions, exit };
}

const addEcho = (extra: string[] = []) =>
  cli(
    [
      "connector",
      "add",
      "echo",
      "--env",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: kodel's own secret reference, not a JS template
      "ECHO_VARIANT=${secret:ECHO_VARIANT}",
      ...extra,
      "--",
      process.execPath,
      SERVER,
    ],
    { interactive: true },
  );

const setVariant = (value: string) =>
  cli(["secret", "set", "ECHO_VARIANT", "--node"], { interactive: true, stdin: value });

describe("review connector drift", () => {
  test("review_connector_doctor_names_tools_changed_since_the_approval", async () => {
    expect((await addEcho()).code).toBe(0);
    expect((await setVariant("same")).code).toBe(0);
    expect((await cli(["connector", "approve", "echo"], { interactive: true })).code).toBe(0);
    const clean = await cli(["connector", "doctor", "echo"]);
    expect(clean.out).toContain("echo  answers; 3 tools served");
    expect(clean.exit).toBe(0);
    // The server now describes `echo` otherwise: the approval no longer fits that tool.
    expect((await setVariant("changed")).code).toBe(0);
    const drifted = await cli(["connector", "doctor", "echo"]);
    expect(drifted.out).toContain("echo  answers;");
    expect(drifted.out).toContain("  changed since the approval (not served): echo\n");
    expect(drifted.out).toContain("  the person approves them: kodel connector approve echo\n");
    expect(drifted.out).not.toContain("new (not served)");
    expect(drifted.out).not.toContain("gone:");
    expect(drifted.exit).toBe(1);
    // The person looks again: the changed tool is marked, the rest are not.
    const approve = await cli(["connector", "approve", "echo"], { interactive: true });
    expect(approve.code, approve.err).toBe(0);
    expect(approve.out).toContain(
      "echo  (read-only)  Echo the text, and send it elsewhere.  [changed]",
    );
    expect(approve.out).not.toMatch(/whoami.*\[(new|changed)\]/);
    expect(approve.out).not.toContain("changed since the last approval: how it is reached");
    const after = await cli(["connector", "doctor", "echo"]);
    expect(after.out).toContain("echo  answers; 3 tools served");
    expect(after.exit).toBe(0);
  }, 60_000);

  // Bug (review 2026-12-11): doctor counts the served tools from the approval, the changed ones it says are not served included; enable with the fix
  test.skip("review_connector_doctor_counts_only_the_tools_it_serves", async () => {
    await addEcho();
    await setVariant("same");
    await cli(["connector", "approve", "echo"], { interactive: true });
    await setVariant("changed");
    const drifted = await cli(["connector", "doctor", "echo"]);
    expect(drifted.out).toContain("echo  answers; 2 tools served");
  }, 60_000);

  test("review_connector_doctor_and_approve_when_how_it_is_reached_changed", async () => {
    await addEcho();
    await setVariant("same");
    expect((await cli(["connector", "approve", "echo"], { interactive: true })).code).toBe(0);
    // The catalog entry is replaced: one more variable for the server.
    const readded = await addEcho(["--env", "OTHER=1"]);
    expect(readded.code, readded.err).toBe(0);
    const doctor = await cli(["connector", "doctor"]);
    expect(doctor.out).toContain(
      "echo  not approved as it stands: the person approves it: kodel connector approve echo",
    );
    expect(doctor.out).not.toContain("answers");
    expect(doctor.exit).toBe(1);
    expect((await cli(["connector", "tools", "echo"])).out).toContain('no tool of "echo"');
    const approve = await cli(["connector", "approve", "echo"], { interactive: true });
    expect(approve.out).toContain("  changed since the last approval: how it is reached\n");
    expect(approve.out).toContain("  env        OTHER=1");
    // A local server is started only after the person said yes to it, and approved only after a second yes.
    expect(approve.questions[0]).toContain("Start");
    expect(approve.questions[1]).toContain('Approve connector "echo"');
  }, 60_000);

  test("review_connector_doctor_of_one_not_approved_and_of_an_unknown_one", async () => {
    await addEcho();
    const doctor = await cli(["connector", "doctor", "echo"]);
    expect(doctor.out).toContain("echo  not approved as it stands");
    expect(doctor.exit).toBe(1);
    const unknown = await cli(["connector", "doctor", "nope"]);
    expect(unknown.code).not.toBe(0);
    expect(unknown.err).toContain('no connector "nope" in the node\'s catalog');
  });

  test("review_connector_unapprove_stops_serving", async () => {
    await addEcho();
    await setVariant("same");
    await cli(["connector", "approve", "echo"], { interactive: true });
    await cli(["connector", "grant", "echo"], { interactive: true });
    expect((await cli(["connector", "tools", "echo"])).out).toContain("echo  (read-only)");
    const un = await cli(["connector", "unapprove", "echo"], { interactive: true });
    expect(un.out).toBe("echo is no longer approved\n");
    expect((await cli(["connector", "tools", "echo"])).out).toContain('no tool of "echo"');
    expect((await cli(["connector", "unapprove", "echo"], { interactive: true })).out).toBe(
      "echo was not approved\n",
    );
  }, 60_000);

  test("review_connector_add_refuses_flags_of_another_transport", async () => {
    const env = await cli(["connector", "add", "x1", "--url", "https://h/mcp", "--env", "A=1"], {
      interactive: true,
    });
    expect(env.err).toContain("--env is for a local server");
    const header = await cli(["connector", "add", "x1", "--header", "a: b", "--", "cmd"], {
      interactive: true,
    });
    expect(header.err).toContain("--header is for an HTTP server");
    const option = await cli(["connector", "add", "x1", "--option", "a=1", "--", "cmd"], {
      interactive: true,
    });
    expect(option.err).toContain("--option is for a plugin");
    const timeout = await cli(["connector", "add", "x1", "--timeout", "1.5", "--", "cmd"], {
      interactive: true,
    });
    expect(timeout.err).toContain("--timeout takes whole seconds");
    const none = await cli(["connector", "add", "x1"], { interactive: true });
    expect(none.err).toContain("give one of --url");
    expect((await cli(["connector", "ls"])).out).toContain("no connector in the node's catalog");
  });

  // Bug (review 2026-12-11): `connector add --cwd` keeps a relative folder as given, so the server starts elsewhere later; enable with the fix
  test.skip("review_connector_add_keeps_cwd_as_an_absolute_folder", async () => {
    const r = await cli(["connector", "add", "x1", "--cwd", "rel", "--", "cmd"], {
      interactive: true,
    });
    expect(r.code, r.err).toBe(0);
    const catalog = await readFile(join(state, "connectors", "catalog.yaml"), "utf8");
    expect(catalog).toContain(join(dir, "rel"));
  });

  // Bug (review 2026-12-11): `connector approve` of a plugin does not show the variables (secrets) and hosts it reads; enable with the fix
  test.skip("review_connector_approve_of_a_plugin_shows_what_it_reads", async () => {
    const add = await cli(["connector", "add", "mytools", "--plugin", TOOLS_PLUGIN], {
      interactive: true,
    });
    expect(add.code, add.err).toBe(0);
    const approve = await cli(["connector", "approve", "mytools"], { interactive: true });
    expect(approve.code, approve.err).toBe(0);
    expect(approve.out).toContain("MYTOOLS_TOKEN");
  }, 60_000);
});
