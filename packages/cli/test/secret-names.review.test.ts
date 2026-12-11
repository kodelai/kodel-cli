/**
 * Review 2026-12-11 (cli-agents): the wiring of KODEL_SECRET_NAMES in `main.ts` (TASK-PSBC). A kodel an agent runs
 * redacts the values its project passed on: the node names them in KODEL_SECRET_NAMES and the values are in the
 * process's own environment. A real process loads `main.ts` and asks its redaction at exit.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MAIN = resolve(import.meta.dir, "../src/main.ts");
const CORE = resolve(import.meta.dir, "../../pipeline-core/src/index.ts");

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What `redactText` makes of `text` in a process that loaded `main.ts` with `env`. */
function redactedIn(env: Record<string, string>, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), "kodel-secret-names-"));
  made.push(dir);
  const out = join(dir, "out.txt");
  const driver = join(dir, "driver.ts");
  writeFileSync(
    driver,
    [
      `import { writeFileSync } from "node:fs";`,
      `import { redactText } from ${JSON.stringify(CORE)};`,
      `process.on("exit", () => writeFileSync(${JSON.stringify(out)}, redactText(${JSON.stringify(text)})));`,
      // A command of main.ts that only probes and exits: the CLI itself is not loaded.
      `process.argv = [process.argv[0] ?? "bun", ${JSON.stringify(MAIN)}, "pty-check"];`,
      `await import(${JSON.stringify(MAIN)});`,
    ].join("\n"),
  );
  const child = spawnSync(process.execPath, [driver], {
    env: { PATH: process.env.PATH ?? "", HOME: dir, ...env },
    encoding: "utf8",
    timeout: 30_000,
  });
  if (child.error) throw child.error;
  try {
    return readFileSync(out, "utf8");
  } catch {
    throw new Error(`the driver wrote nothing (exit ${child.status}): ${child.stderr}`);
  }
}

describe("review: KODEL_SECRET_NAMES in an agent's kodel", () => {
  test("review_secret_names_redacts_the_named_values_of_the_environment", () => {
    const secret = "plain-words-but-a-secret-value";
    const out = redactedIn(
      {
        KODEL_SECRET_NAMES: "MY_TOKEN,OTHER_TOKEN",
        MY_TOKEN: secret,
        OTHER_TOKEN: "another-one-long",
      },
      `token ${secret} and another-one-long here`,
    );
    expect(out).not.toContain(secret);
    expect(out).not.toContain("another-one-long");
    expect(out).toContain("token ");
  });

  test("review_without_secret_names_the_same_value_is_not_redacted", () => {
    const secret = "plain-words-but-a-secret-value";
    const out = redactedIn({ MY_TOKEN: secret }, `token ${secret}`);
    expect(out).toBe(`token ${secret}`);
  });

  test("review_secret_names_of_missing_or_short_values_redact_nothing_else", () => {
    // A name with no value, and a value too short to be redacted as a literal: ordinary words survive.
    const out = redactedIn(
      { KODEL_SECRET_NAMES: "ABSENT,SHORT", SHORT: "abc" },
      "abc is a word and so is this",
    );
    expect(out).toBe("abc is a word and so is this");
  });
});
