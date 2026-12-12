/**
 * Review 2026-12-11: `kodel plugin …` and `kodel secret …`, the refusals and branches the first tests left out
 * (TASK-PC62, TASK-YX58): a secret of the node never given to agents, a bad expiry, the trust of a changed plugin
 * with its diff, the doctor's exit code, and the checks of `plugin test`, `plugin new` and `plugin policy`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { runCli } from "../src/cli";

let dir: string;
let state: string;
let plugin: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-review-plug-"));
  state = await mkdtemp(join(tmpdir(), "kodel-review-plug-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
  plugin = writePlugin(
    join(state, "plugins", "local", "acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
  );
});
afterEach(async () => {
  process.exitCode = 0;
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[], o: { interactive?: boolean; stdin?: string } = {}) {
  let out = "";
  let err = "";
  const confirmed: string[] = [];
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
    },
    confirm: async (question: string) => {
      confirmed.push(question);
      return true;
    },
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
  });
  return { code, out, err, confirmed };
}

describe("review kodel secret", () => {
  test("review_secret_of_the_node_is_never_given_to_agents", async () => {
    const r = await cli(["secret", "set", "NODE_TOKEN", "--node", "--agents"], {
      interactive: true,
      stdin: "v\n",
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("a secret of the node is never given to agents");
    expect((await cli(["secret", "ls", "--node"])).out).toBe("no secret\n");
    expect((await cli(["secret", "ls"])).out).toBe("no secret\n");
  });

  test("review_secret_set_refuses_an_expiry_that_is_not_a_date", async () => {
    for (const expires of [
      "2099/01/31",
      "99-01-31",
      "2099-13-45",
      "tomorrow",
      "2099-01-31T10:00",
    ]) {
      const r = await cli(["secret", "set", "TOK", "--expires", expires], {
        interactive: true,
        stdin: "v\n",
      });
      expect({ expires, code: r.code }).toEqual({ expires, code: 1 });
      expect(r.err).toContain("--expires takes a date as YYYY-MM-DD");
    }
    expect((await cli(["secret", "ls"])).out).toBe("no secret\n");
  });

  test("review_secret_set_refuses_an_empty_value", async () => {
    for (const stdin of ["", "\n"]) {
      const r = await cli(["secret", "set", "TOK"], { interactive: true, stdin });
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("no value was given");
    }
    expect((await cli(["secret", "ls"])).out).toBe("no secret\n");
  });

  test("review_secret_of_the_node_is_kept_apart_from_the_projects", async () => {
    const set = await cli(["secret", "set", "NODE_TOKEN", "--node"], {
      interactive: true,
      stdin: "node-value\n",
    });
    expect(set.code).toBe(0);
    expect(set.out).not.toContain("node-value");
    expect((await cli(["secret", "ls", "--node"])).out).toMatch(/^NODE_TOKEN {2}set by local on /);
    expect((await cli(["secret", "ls"])).out).toBe("no secret\n");
    // Removing it from the project removes nothing of the node.
    expect((await cli(["secret", "rm", "NODE_TOKEN"], { interactive: true })).out).toContain(
      "NODE_TOKEN was not set",
    );
    expect(
      (await cli(["secret", "rm", "NODE_TOKEN", "--node"], { interactive: true })).out,
    ).toContain("NODE_TOKEN is removed");
  });

  test("review_secret_set_no_agents_keeps_it_from_them", async () => {
    await cli(["secret", "set", "TOK", "--agents"], { interactive: true, stdin: "v1\n" });
    expect((await cli(["secret", "ls"])).out).toContain("  agents\n");
    const again = await cli(["secret", "set", "TOK", "--no-agents"], {
      interactive: true,
      stdin: "v2\n",
    });
    expect(again.out).not.toContain("agents get it");
    expect((await cli(["secret", "ls"])).out).not.toContain("agents");
  });
});

describe("review kodel plugin", () => {
  test("review_plugin_trust_of_a_changed_plugin_shows_what_changed_then_asks", async () => {
    expect(
      (await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true })).code,
    ).toBe(0);
    expect((await cli(["plugin", "trust", "acme"], { interactive: true })).code).toBe(0);
    // The person's folder changes after the trust: a file changed, one added.
    await writeFile(
      join(plugin, "plugin.mjs"),
      trackerSource("return { tasks: [], truncated: true, problems: [] };"),
    );
    await writeFile(join(plugin, "extra.mjs"), "export const x = 1;\n");
    const listed = await cli(["plugin", "ls"]);
    expect(listed.out).toMatch(/acme {2}0\.1\.0 {2}changed \(/);
    const trusted = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(trusted.code).toBe(0);
    expect(trusted.out).toContain("changed since the last trust:");
    expect(trusted.out).toContain("    + extra.mjs\n");
    expect(trusted.out).toContain("    ~ plugin.mjs\n");
    expect(trusted.out).not.toContain("kodel-plugin.json");
    expect(trusted.confirmed).toEqual(["Run this plugin for this project?"]);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted\n");
    // Trusted as it is: nothing is asked.
    const again = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(again.out).toBe("acme is trusted as it is\n");
    expect(again.confirmed).toEqual([]);
  });

  test("review_plugin_trust_and_doctor_of_an_unknown_plugin_fail", async () => {
    const trust = await cli(["plugin", "trust", "nope"], { interactive: true });
    expect(trust.code).not.toBe(0);
    expect(trust.err).toContain('no task source of this project is the plugin "nope"');
    const doctor = await cli(["plugin", "doctor", "nope"]);
    expect(doctor.code).not.toBe(0);
    expect(doctor.err).toContain('no task source of this project is the plugin "nope"');
  });

  test("review_plugin_doctor_of_an_untrusted_plugin_says_the_person_turns_it_on", async () => {
    await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true });
    process.exitCode = 0;
    const doctor = await cli(["plugin", "doctor", "acme"]);
    expect(doctor.out).toContain("acme  0.1.0  untrusted");
    expect(doctor.out).toContain("the person turns it on");
    expect(doctor.out).not.toContain("verify: ok");
    // Not ok: the command ends with a failure, for a script that checks it.
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
    const json = await cli(["plugin", "doctor", "--json"]);
    const report = JSON.parse(json.out) as { ok: boolean; plugins: { id: string }[] };
    expect(report.ok).toBe(false);
    expect(report.plugins.map((p) => p.id)).toEqual(["acme"]);
  });

  test("review_plugin_add_refuses_a_bad_policy_or_option", async () => {
    const policy = await cli(["plugin", "add", plugin, "--prefix", "ACM", "--create", "anyone"], {
      interactive: true,
    });
    expect(policy.code).not.toBe(0);
    expect(policy.err).toContain('a policy is off, person or agent, not "anyone"');
    const option = await cli(["plugin", "add", plugin, "--prefix", "ACM", "--option", "=x"], {
      interactive: true,
    });
    expect(option.code).not.toBe(0);
    expect(option.err).toContain('--option takes name=value, not "=x"');
    expect((await cli(["plugin", "ls"])).out).toContain("no plugin source in this project");
  });

  test("review_plugin_policy_match_and_status_go_only_with_labels", async () => {
    await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true });
    const read = await cli(["plugin", "policy", "--match", "all"]);
    expect(read.code).not.toBe(0);
    expect(read.err).toContain("--match and --status go with --autostart <labels>");
    const all = await cli(["plugin", "policy", "acme", "--autostart", "all", "--status", "todo"], {
      interactive: true,
    });
    expect(all.code).not.toBe(0);
    expect(all.err).toContain("--match and --status go with --autostart <labels>");
    const match = await cli(["plugin", "policy", "acme", "--autostart", "bug", "--match", "some"], {
      interactive: true,
    });
    expect(match.code).not.toBe(0);
    expect(match.err).toContain('--match is any or all, not "some"');
    const noName = await cli(["plugin", "policy", "--create", "agent"], { interactive: true });
    expect(noName.code).not.toBe(0);
    expect(noName.err).toContain("name the task source");
    // A change is the person's.
    const agent = await cli(["plugin", "policy", "acme", "--create", "agent"]);
    expect(agent.code).not.toBe(0);
    expect(agent.err).toContain("for a person at a terminal");
  });

  test("review_plugin_new_and_test_check_their_input", async () => {
    const noKind = await cli(["plugin", "new", "tk"]);
    expect(noKind.code).not.toBe(0);
    expect(noKind.err).toContain("give --tools");
    const folder = join(dir, "tk");
    expect((await cli(["plugin", "new", "tk", "--tools", "--dir", folder])).code).toBe(0);
    // Into a folder that is not empty: refused.
    const again = await cli(["plugin", "new", "tk", "--tools", "--dir", folder]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("is not empty: a new plugin goes into a folder of its own");
    for (const args of ["[1]", "null", "nope", '"text"']) {
      const r = await cli(["plugin", "test", folder, "--tool", "hello", "--args", args]);
      expect({ args, code: r.code }).toEqual({ args, code: 1 });
      expect(r.err).toContain("--args takes a JSON object");
    }
  });
});
