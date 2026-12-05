/** TASK-PC62: `kodel plugin …`, the person's commands and the reads. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { runCli } from "../src/cli";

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
  o: { interactive?: boolean; stdin?: string; env?: Record<string, string> } = {},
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
  });
  return { code, out, err };
}

describe("kodel plugin", () => {
  test("pc62_trust_refuses_without_terminal", async () => {
    for (const args of [
      ["plugin", "add", plugin, "--prefix", "ACM"],
      ["plugin", "trust", "acme"],
      ["plugin", "secret", "set", "acme", "ACME_TOKEN"],
      ["plugin", "trust-from-devices", "on"],
      ["plugin", "rm", "acme"],
    ]) {
      const r = await cli(args);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("for a person at a terminal");
    }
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
        await cli(["plugin", "secret", "set", "acme", "ACME_TOKEN"], {
          interactive: true,
          stdin: "tok\n",
        })
      ).code,
    ).toBe(0);
    const trusted = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(trusted.code).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted\n");
    const doctor = await cli(["plugin", "doctor"]);
    expect(doctor.out).toContain("verify: ok");
  });

  test("pc62_trust_from_devices_switch_changed_only_on_node", async () => {
    const r = await cli(["plugin", "trust-from-devices", "on"], { interactive: true });
    expect(r.code).toBe(0);
    expect(await readFile(join(state, "projects.yaml"), "utf8")).toContain(
      "trust_from_devices: true",
    );
    await cli(["plugin", "trust-from-devices", "off"], { interactive: true });
    expect(await readFile(join(state, "projects.yaml"), "utf8")).not.toContain(
      "trust_from_devices",
    );
  });
});
