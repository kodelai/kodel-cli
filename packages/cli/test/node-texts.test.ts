import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireServeRecord, readServeStatus, servePlace } from "@kodel-ai/local";
import { CONTRACT_VERSION } from "@kodel-ai/pipeline-core/mcp";

const REPO = join(import.meta.dir, "../../..");

/** The source files whose words reach a person or an agent. */
const sources = (): string[] =>
  ["packages/cli/src", "packages/local/src", "packages/pipeline-core/src"].flatMap((dir) =>
    (readdirSync(join(REPO, dir), { recursive: true }) as string[])
      .filter((file) => /\.(ts|tsx)$/.test(file))
      .map((file) => join(dir, file)),
  );

/**
 * The texts that may still name the retired commands, each for its reason: the refusals that name the
 * replacement, the stored mark of a give-up (old task comments carry it), and the refusals of taking a serve
 * record, which are about another, older `kodel serve` process (R-11).
 */
const EXEMPT = [
  "was replaced by kodel daemon",
  "replaced by kodel daemon status --project <id>",
  "Replaced by kodel daemon",
  "kodel serve: not started after",
  "kodel serve is already running for this project",
  "another kodel serve took over the record",
];

describe("jegn the retired commands", () => {
  test("jegn_no_text_offers_the_retired_commands", () => {
    const found: string[] = [];
    for (const file of sources()) {
      const lines = readFileSync(join(REPO, file), "utf8").split("\n");
      lines.forEach((line, i) => {
        const code = line.trim();
        // Comments say what a thing was; they reach nobody.
        if (code.startsWith("//") || code.startsWith("*") || code.startsWith("/*")) return;
        const named =
          /kodel serve\b/.test(line) ||
          /kodel web\b(?! (pair|devices|revoke|token))/.test(
            line.replace(/kodel web (pair|devices|revoke|token)[^`"]*/g, ""),
          );
        if (!named) return;
        if (EXEMPT.some((text) => line.includes(text))) return;
        found.push(`${file}:${i + 1}: ${code.slice(0, 140)}`);
      });
    }
    expect(found).toEqual([]);
    // The tools changed only their words here: the contract keeps its version (10: the session tools).
    expect(CONTRACT_VERSION).toBe(12);
  });
});

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-spell-")));
  state = await realpath(await mkdtemp(join(tmpdir(), "kodel-spell-state-")));
  await mkdir(join(dir, "Project"), { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

describe("jegn the serve record of a registered project", () => {
  test("jegn_serve_record_is_found_from_every_spelling", async () => {
    const real = join(dir, "Project");
    await symlink(real, join(dir, "link"));
    // The node takes the record for the registry's path; the TUI, manager_serve_status and kodel monitor
    // look for it from the root they found, which may be a symlink or (on a file system that folds case)
    // another spelling.
    const record = await acquireServeRecord(servePlace({ base: state, root: real }), {
      now: Date.now(),
      build: "test",
    });
    const spellings = [real, join(dir, "link")];
    const folds = await realpath(join(dir, "project")).then(
      () => true,
      () => false,
    );
    if (folds) spellings.push(join(dir, "project"));
    const files = new Set(spellings.map((root) => servePlace({ base: state, root }).file));
    expect(files.size).toBe(1);
    for (const root of spellings) {
      const status = await readServeStatus(servePlace({ base: state, root }), Date.now());
      // A record not yet written by a cycle reads as idle; either way it is the node's.
      expect(["active", "idle"]).toContain(status.kind);
      if (status.kind === "active" || status.kind === "idle") {
        expect(status.record.pid).toBe(process.pid);
      }
    }
    await record.release();
  });
});
