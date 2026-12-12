import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeClaudeModels } from "../src/engine-models-probe";

/** A program that reads one request and answers it as claude answers `initialize`, then waits to be ended. */
const ANSWERS = `
process.stdin.once("data", (chunk) => {
  const request = JSON.parse(String(chunk).split("\\n")[0]);
  const models = [
    { value: "default", displayName: "Default (recommended)", supportsEffort: true, supportedEffortLevels: ["low", "high"] },
  ];
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init" }) + "\\n");
  process.stdout.write(JSON.stringify({
    type: "control_response",
    response: { subtype: "success", request_id: request.request_id, response: { models } },
  }) + "\\n");
});
setInterval(() => {}, 1000);
`;

const program = async (text: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "kodel-probe-"));
  const file = join(dir, "fake-claude.cjs");
  await writeFile(file, text);
  return file;
};

describe("the models an engine lists, asked without a turn", () => {
  test("mgro_claude_models_come_from_its_answer_to_initialize_and_it_is_ended", async () => {
    const file = await program(ANSWERS);
    const models = await probeClaudeModels({
      argv: [process.execPath, file],
      env: { PATH: process.env.PATH ?? "" },
      cwd: tmpdir(),
      timeoutMs: 10_000,
    });
    expect(models).toEqual([
      { id: "default", label: "Default (recommended)", efforts: ["low", "high"], default: true },
    ]);
  });

  test("mgro_an_engine_that_does_not_answer_or_is_missing_gives_nothing", async () => {
    const file = await program("setInterval(() => {}, 1000);");
    const silent = await probeClaudeModels({
      argv: [process.execPath, file],
      env: {},
      cwd: tmpdir(),
      timeoutMs: 300,
    });
    expect(silent).toBeUndefined();
    const missing = await probeClaudeModels({
      argv: [join(tmpdir(), "no-such-claude")],
      env: {},
      cwd: tmpdir(),
      timeoutMs: 2_000,
    });
    expect(missing).toBeUndefined();
  });
});
