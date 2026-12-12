/** TASK-YX58: a run whose pipeline needs a connector it cannot have is refused before anything is made. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { LocalPipelineHost } from "../src";

let dir: string;
let state: string;
const env = () => ({ ...process.env, KODEL_STATE_DIR: state });
const host = () => new LocalPipelineHost({ root: dir, heartbeatMs: 0, environment: env() });

const pipeline = (servers: string) =>
  [
    "version: 1",
    "name: dev",
    "mcp:",
    `  servers: ${servers}`,
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: x",
    "",
  ].join("\n");

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-cstart-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-cstart-state-")));
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(
    join(dir, ".kodel", "config.yaml"),
    "worktree:\n  mode: off\nhistory:\n  changes:\n    enabled: false\n",
  );
});
afterEach(async () => {
  for (const d of [dir, state]) await rm(d, { recursive: true, force: true });
});

describe("yx58 the start of a run that asks for connectors", () => {
  test("yx58_a_required_connector_not_available_refuses_the_start", async () => {
    await writeFile(join(dir, ".kodel", "pipelines", "dev.yaml"), pipeline("[{ name: github }]"));
    const refused = await host()
      .start({ pipeline: "dev", task: "t", restart: false })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(KodelError);
    expect((refused as KodelError).code).toBe("CONNECTOR_UNAVAILABLE");
    expect((refused as KodelError).message).toContain("github is not in the node's catalog");
    expect((refused as KodelError).details).toEqual({
      connectors: [{ name: "github", status: "not_configured" }],
    });
  });

  test("yx58_an_optional_connector_never_stops_a_start", async () => {
    await writeFile(
      join(dir, ".kodel", "pipelines", "dev.yaml"),
      pipeline("[{ name: github, optional: true }]"),
    );
    const started = await host().start({ pipeline: "dev", task: "t", restart: false });
    expect(started.status).toBe("started");
  });
});
