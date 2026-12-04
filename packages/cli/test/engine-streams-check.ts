/**
 * One set of checks for the recorded streams of every enabled engine, every version folder (TASK-FHXB, D-8): a new
 * version is a new folder, with no change of code. What a folder must show: its scenarios replay through the
 * engine's reader; a call of a kodel tool, from the agent and from a subagent; every turn ends; something the engine
 * asked or refused; and an event for each capability the adapter declares `true`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { EngineEvent } from "@kodel-ai/local";
import type { SdkCapabilities } from "@kodel-ai/pipeline-core";
import type { StreamReplay } from "../src/claude-sdk";
import type { SdkEngineEntry } from "../src/engine-adapters";

export const ENGINE_STREAMS = join(import.meta.dir, "../../../fixtures/engine-streams");

/** How a declared capability shows in a stream; a key declared `true` with no way to show it is a problem. */
const SHOWN_BY: Partial<
  Record<keyof SdkCapabilities, (events: EngineEvent[], replays: StreamReplay[]) => boolean>
> = {
  interrupt: (events) =>
    events.some((e) => e.type === "turn.completed" && e.status === "interrupted"),
  usageLimits: (events) => events.some((e) => e.type === "usage.limits"),
  // A message kodel sent during a turn, which the engine took into it.
  steer: (_events, replays) => replays.some((r) => (r.steered ?? 0) > 0),
  // A control request kodel writes between turns: the engine answers it with no event of the stream, so no recording
  // can show it. What is checked is the request itself (`claude-model.test.ts`).
  setModel: () => true,
};

export interface StreamsCheck {
  /** `<engine>/v<version>` of every folder checked. */
  versions: string[];
  problems: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function checkRecordedStreams(
  root: string,
  engines: Readonly<Record<string, SdkEngineEntry>>,
): StreamsCheck {
  const out: StreamsCheck = { versions: [], problems: [] };
  for (const [engine, entry] of Object.entries(engines)) {
    const dir = join(root, engine);
    const folders = existsSync(dir)
      ? readdirSync(dir).filter(
          (name) => /^v\d/.test(name) && statSync(join(dir, name)).isDirectory(),
        )
      : [];
    if (folders.length === 0) {
      out.problems.push(
        `${engine} is enabled and has no recorded streams (fixtures/engine-streams/${engine}/v<version>/)`,
      );
      continue;
    }
    const adapter = entry.adapter();
    for (const folder of folders.sort()) {
      const where = `${engine}/${folder}`;
      out.versions.push(where);
      const say = (problem: string) => out.problems.push(`${where}: ${problem}`);
      let meta: unknown;
      try {
        meta = JSON.parse(readFileSync(join(dir, folder, "meta.json"), "utf8"));
      } catch {
        say("meta.json is missing or is not JSON");
        continue;
      }
      if (!isObject(meta)) {
        say("meta.json is not an object");
        continue;
      }
      if (meta.engine !== engine) say(`meta.json names the engine ${String(meta.engine)}`);
      if (`v${String(meta.version)}` !== folder)
        say(`meta.json names the version ${String(meta.version)}`);
      const scenarios = Array.isArray(meta.scenarios)
        ? meta.scenarios.filter((s): s is string => typeof s === "string")
        : [];
      const files = readdirSync(join(dir, folder))
        .filter((name) => name.endsWith(".jsonl"))
        .map((name) => name.slice(0, -".jsonl".length));
      if (scenarios.length === 0) say("meta.json lists no scenario");
      if ([...scenarios].sort().join(",") !== [...files].sort().join(",")) {
        say(`meta.json lists ${scenarios.join(", ")}, the folder holds ${files.join(", ")}`);
      }
      const replays: StreamReplay[] = [];
      for (const scenario of files) {
        let replay: StreamReplay;
        try {
          replay = entry.replay(readFileSync(join(dir, folder, `${scenario}.jsonl`), "utf8"));
        } catch (error) {
          say(`${scenario} does not replay: ${(error as Error).message}`);
          continue;
        }
        replays.push(replay);
        const ends = replay.events.filter((e) => e.type === "turn.completed").length;
        if (ends === 0) say(`${scenario} has no turn that ends`);
      }
      const events = replays.flatMap((r) => r.events);
      const kodelCalls = events.filter(
        (e) => e.type === "tool.started" && adapter.isKodelCall(e.name),
      ).length;
      const fromSubagents = replays.flatMap((r) => r.subagentKodelCalls).length;
      if (kodelCalls - fromSubagents < 1) say("no call of a kodel tool by the agent is found");
      if (fromSubagents < 1) say("no call of a kodel tool by a subagent is found");
      const asked =
        replays.some((r) => r.permissions.length > 0) ||
        events.some((e) => e.type === "permission.denied");
      if (!asked) say("nothing the engine asked or refused is found");
      for (const [key, value] of Object.entries(adapter.capabilities)) {
        if (value !== true) continue;
        const shown = SHOWN_BY[key as keyof SdkCapabilities];
        if (shown === undefined) say(`the capability ${key} is declared and nothing checks it`);
        else if (!shown(events, replays))
          say(`the capability ${key} is declared and no event shows it`);
      }
    }
  }
  return out;
}
