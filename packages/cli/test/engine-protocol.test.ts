/**
 * The protocol of each engine version (`protocol.txt` beside its recordings) and what changed in it from the version
 * before. A kind of message a new version starts to send, or stops sending, fails here until someone has looked at
 * what kodel does with it and written that down in `REVIEWED`: an engine that grows a message kodel drops without a
 * word (claude's `system:task_*`, background work kodel did not see) is caught when the version is recorded, not when
 * a person wonders why the window says the agent stopped.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SDK_ENGINES } from "../src/engine-adapters";
import { byVersion, protocolOf, protocolText } from "./engine-protocol";
import { ENGINE_STREAMS } from "./engine-streams-check";

const UPDATE = process.env.KODEL_UPDATE_ENGINE_VIEWS === "1";

/**
 * What was looked at when a version changed the protocol: `<engine>/<version>` to each signature it added (or, with a
 * leading `-`, stopped sending) and what kodel does with it.
 */
const REVIEWED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  "claude/v2.1.335": {
    "system:background_tasks_changed":
      "Not read (the reader keeps only system:init). Like system:task_*, it tells of background work kodel does not " +
      "see yet: an agent that ended its turn while that work goes reads as stopped (background.views.txt).",
  },
};

/** The scenarios a person wrote by hand (`hand_written` of meta.json): what kodel was given, not what the engine sends. */
const handWritten = (folder: string): Set<string> => {
  try {
    const meta = JSON.parse(readFileSync(join(folder, "meta.json"), "utf8")) as {
      hand_written?: unknown;
    };
    return new Set(Array.isArray(meta.hand_written) ? meta.hand_written.map(String) : []);
  } catch {
    return new Set();
  }
};

const versionsOf = (engine: string): string[] => {
  const dir = join(ENGINE_STREAMS, engine);
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((v) => /^v\d/.test(v) && statSync(join(dir, v)).isDirectory())
        .sort(byVersion)
    : [];
};

const protocolOfVersion = (engine: string, version: string): Set<string> => {
  const folder = join(ENGINE_STREAMS, engine, version);
  const out = new Set<string>();
  const byHand = handWritten(folder);
  for (const file of readdirSync(folder).filter(
    (f) => f.endsWith(".jsonl") && !byHand.has(f.slice(0, -".jsonl".length)),
  )) {
    for (const s of protocolOf(engine, readFileSync(join(folder, file), "utf8"))) out.add(s);
  }
  return out;
};

describe("engine protocol: the kinds of messages each engine version sends", () => {
  for (const engine of Object.keys(SDK_ENGINES)) {
    const versions = versionsOf(engine);
    test(`engine_protocol_${engine}_is_kept_per_version`, () => {
      expect(versions.length).toBeGreaterThan(0);
      for (const version of versions) {
        const got = protocolText(protocolOfVersion(engine, version));
        const file = join(ENGINE_STREAMS, engine, version, "protocol.txt");
        if (UPDATE) {
          writeFileSync(file, got);
          continue;
        }
        expect(
          existsSync(file),
          `${engine}/${version}/protocol.txt (KODEL_UPDATE_ENGINE_VIEWS=1)`,
        ).toBe(true);
        expect(readFileSync(file, "utf8"), `${engine}/${version}/protocol.txt`).toBe(got);
      }
    });

    test(`engine_protocol_${engine}_changes_between_versions_are_reviewed`, () => {
      const seen = new Set<string>();
      const unreviewed: string[] = [];
      versions.forEach((version, i) => {
        const now = protocolOfVersion(engine, version);
        if (i > 0) {
          const notes = REVIEWED[`${engine}/${version}`] ?? {};
          const previous = protocolOfVersion(engine, versions[i - 1] as string);
          for (const s of now)
            if (!seen.has(s) && notes[s] === undefined) unreviewed.push(`${version} sends ${s}`);
          for (const s of previous)
            if (!now.has(s) && notes[`-${s}`] === undefined)
              unreviewed.push(`${version} no longer sends ${s}`);
        }
        for (const s of now) seen.add(s);
      });
      if (unreviewed.length > 0) {
        throw new Error(
          `${engine}: the protocol changed and nobody wrote down what kodel does with it ` +
            `(REVIEWED in engine-protocol.test.ts):\n  ${unreviewed.join("\n  ")}`,
        );
      }
    });
  }

  test("engine_protocol_a_new_kind_is_caught_and_a_reviewed_one_passes", () => {
    const old = protocolOf("claude", '{"type":"system","subtype":"init"}');
    const next = protocolOf(
      "claude",
      '{"type":"system","subtype":"init"}\n{"type":"system","subtype":"task_started"}\n{"kodel_sent":{"type":"user"}}',
    );
    expect([...next].filter((s) => !old.has(s))).toEqual(["system:task_started"]);
    expect(
      protocolOf("codex", '{"method":"item/started","params":{"item":{"type":"mcpToolCall"}}}'),
    ).toEqual(new Set(["item/started:mcpToolCall"]));
    expect(protocolOf("opencode", '{"type":"session.tool.called"}\nnot json')).toEqual(
      new Set(["session.tool.called", "(not JSON)"]),
    );
  });
});
