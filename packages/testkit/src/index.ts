/**
 * Test support: the conformance scenario DSL and runner, matchers, and the engines that run
 * scenarios (in memory, on the local host) plus a scripted one for testing the runner itself.
 * An engine under test implements `ScenarioEngine`; scenarios are plain data.
 * Not published.
 */
export * from "./agent-history-contract";
export * from "./claude-log-builder";
export * from "./dsl";
export * from "./engine-fakes";
export * from "./engine-step-sketch";
export * from "./fake-agent-history";
export * from "./fake-claude-stream";
export * from "./fake-codex-server";
export * from "./fake-engine-adapter";
export * from "./fake-opencode-server";
export * from "./fake-terminal-agent";
export * from "./history-fixtures";
export * from "./latch-runner";
export * from "./load";
export * from "./local-engine";
export * from "./matchers";
export * from "./memory-engine";
export * from "./memory-task-adapter";
export * from "./run";
export * from "./scenarios/feature";
export * from "./scripted-engine";
export * from "./scripted-launcher";
export * from "./session-contract";
export * from "./session-fake";
export * from "./task-adapter-contract";
export * from "./types";
export * from "./validate";
