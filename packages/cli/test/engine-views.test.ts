/**
 * What people are shown of each recorded engine stream, kept beside the recording (`<scenario>.views.txt`): the
 * card of the step, the chat, the manager's lines, whether the agent counts as stopped. A new engine version is a
 * new folder; its snapshots are written once with `KODEL_UPDATE_ENGINE_VIEWS=1 bun test engine-views` and then read
 * as a diff against the version before.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SDK_ENGINES } from "../src/engine-adapters";
import { ENGINE_STREAMS } from "./engine-streams-check";
import { stampedSession, viewsText } from "./engine-views";

const UPDATE = process.env.KODEL_UPDATE_ENGINE_VIEWS === "1";

const recordings = Object.keys(SDK_ENGINES).flatMap((engine) => {
  const dir = join(ENGINE_STREAMS, engine);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((v) => /^v\d/.test(v) && statSync(join(dir, v)).isDirectory())
    .flatMap((version) =>
      readdirSync(join(dir, version))
        .filter((f) => f.endsWith(".jsonl"))
        .map((f) => ({ engine, version, scenario: f.slice(0, -".jsonl".length) })),
    );
});

/** The first lines where two texts part, for a failure a person can read. */
function firstDifference(want: string, got: string): string {
  const a = want.split("\n");
  const b = got.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] !== b[i])
      return `line ${i + 1}\n  kept: ${a[i] ?? "(none)"}\n  now:  ${b[i] ?? "(none)"}`;
  }
  return "";
}

describe("engine views: what people see of each recorded stream", () => {
  test("engine_views_every_recording_has_its_snapshot", () => {
    expect(recordings.length).toBeGreaterThan(0);
  });

  for (const { engine, version, scenario } of recordings) {
    test(`engine_views_${engine}_${version}_${scenario}`, () => {
      const folder = join(ENGINE_STREAMS, engine, version);
      const entry = SDK_ENGINES[engine];
      if (entry === undefined) throw new Error(`no engine ${engine}`);
      const text = readFileSync(join(folder, `${scenario}.jsonl`), "utf8");
      const got = viewsText(stampedSession(engine, text, entry.replay));
      const file = join(folder, `${scenario}.views.txt`);
      if (UPDATE) {
        writeFileSync(file, got);
        return;
      }
      if (!existsSync(file)) {
        throw new Error(
          `${engine}/${version}/${scenario} has no snapshot of its views: write it with ` +
            "KODEL_UPDATE_ENGINE_VIEWS=1 bun test packages/cli/test/engine-views.test.ts and read it",
        );
      }
      const want = readFileSync(file, "utf8");
      if (want !== got) {
        throw new Error(
          `what people see of ${engine}/${version}/${scenario} changed at ${firstDifference(want, got)}\n` +
            "If the change is meant, write the snapshot again (KODEL_UPDATE_ENGINE_VIEWS=1) and review its diff.",
        );
      }
    });
  }
});
