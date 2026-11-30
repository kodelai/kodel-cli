/**
 * The engines kodel drives over their own protocol (`worker: sdk`, TASK-FHXB), by name: the adapter a holder makes
 * for a session, and the replay of the engine's recorded streams (`fixtures/engine-streams/<engine>/v<version>/`)
 * through the same reader. An engine listed here is enabled: its recorded streams of every version are replayed by
 * the tests, and an enabled engine without them fails there.
 */
import type { EngineAdapter, EngineAdapters } from "@kodel-ai/local";
import { claudeEngineAdapter, replayClaudeStream, type StreamReplay } from "./claude-sdk";
import { codexEngineAdapter, replayCodexStream } from "./codex-worker";
import { opencodeEngineAdapter, replayOpencodeStream } from "./opencode-worker";

export interface SdkEngineEntry {
  adapter: () => EngineAdapter;
  /** Plays a recorded stream (one scenario file) through the adapter's reader. */
  replay: (text: string) => StreamReplay;
}

export const SDK_ENGINES: Readonly<Record<string, SdkEngineEntry>> = {
  claude: { adapter: claudeEngineAdapter, replay: replayClaudeStream },
  codex: { adapter: codexEngineAdapter, replay: replayCodexStream },
  opencode: { adapter: opencodeEngineAdapter, replay: replayOpencodeStream },
};

/** What `holderMain` is given: an adapter maker per enabled engine. */
export const sdkEngineAdapters = (): EngineAdapters =>
  Object.fromEntries(Object.entries(SDK_ENGINES).map(([name, entry]) => [name, entry.adapter]));
