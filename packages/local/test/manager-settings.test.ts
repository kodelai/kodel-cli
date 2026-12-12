import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseRegistry } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { readRegistry, registryFile, setManagerSettings } from "../src";

let base: string;
beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "kodel-mgs-"));
});
afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

const PROJECTS = "projects: []\n";

describe("mgro the person's settings of the node's manager conversations", () => {
  test("mgro_registry_reads_instructions_sleep_and_wake_and_refuses_what_is_out_of_bounds", () => {
    const ok = parseRegistry(
      parse(
        `version: 3\nmanager:\n  instructions: "Answer in Russian."\n  idle_stop_s: 3600\n  wake: false\n${PROJECTS}`,
      ),
    );
    expect(ok.manager).toEqual({
      instructions: "Answer in Russian.",
      idle_stop_s: 3600,
      wake: false,
    });
    // blank instructions are none
    expect(
      parseRegistry(parse(`version: 3\nmanager:\n  instructions: "  "\n${PROJECTS}`)).manager,
    ).toEqual({});
    for (const [block, needle] of [
      [`  idle_stop_s: 10\n`, "manager.idle_stop_s"],
      [`  wake: maybe\n`, "manager.wake"],
      [`  instructions: "${"x".repeat(8 * 1024 + 1)}"\n`, "manager.instructions"],
    ] as const) {
      const read = parseRegistry(parse(`version: 3\nmanager:\n${block}${PROJECTS}`));
      expect(read.manager).toBeUndefined();
      expect(read.managerProblem).toContain(needle);
    }
  });

  test("mgro_settings_are_written_beside_the_grants_and_a_default_is_not_written", async () => {
    await writeFile(
      registryFile(base),
      `version: 3\nmanager:\n  connectors:\n    echo: { tools: [echo] }\n${PROJECTS}`,
    );
    await setManagerSettings(base, {
      instructions: "Answer in Russian.",
      idle_stop_s: 3600,
      wake: false,
    });
    let read = await readRegistry(base);
    expect(read.manager).toEqual({
      connectors: { echo: { tools: ["echo"] } },
      instructions: "Answer in Russian.",
      idle_stop_s: 3600,
      wake: false,
    });
    // back to the defaults: nothing of them is left in the file, the grant stays
    await setManagerSettings(base, { instructions: "", idle_stop_s: null, wake: true });
    read = await readRegistry(base);
    expect(read.manager).toEqual({ connectors: { echo: { tools: ["echo"] } } });
    expect(await readFile(registryFile(base), "utf8")).not.toContain("wake");
    // a block that cannot be read is not written over
    await writeFile(registryFile(base), `version: 3\nmanager:\n  extra: 1\n${PROJECTS}`);
    await expect(setManagerSettings(base, { wake: false })).rejects.toThrow("fix it first");
  });
});
