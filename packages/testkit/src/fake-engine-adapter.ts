/**
 * A scripted engine adapter for sdk sessions (TASK-FHXB): no real engine, a real process. The engine's program is
 * whatever argv the session was given (`sleep 600`, say): it leads its own process group like a real engine, so a
 * stop, a signal and the end of the holder are real. What the "engine" says is a script: text in chunks, completed
 * messages, tool calls (kodel's among them), a permission it asks for, raw native events, an unknown event, an id
 * of its conversation it names itself, an exit.
 *
 * The script comes from the constructor, or from the session's environment (`FAKE_ENGINE_SCRIPT`, JSON) when the
 * holder runs in a process of its own (`fake-engine-holder-entry.ts`). With `FAKE_ENGINE_LOG` set to a path, every
 * call the holder makes (start, send, interrupt, end) is appended there as a JSON line.
 */
import type { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import {
  type EngineAdapter,
  type EngineAdapters,
  type EngineEvent,
  type EngineListener,
  type EngineReady,
  type EngineSession,
  type EngineStart,
  spawnEngine,
} from "@kodel-ai/local";
import {
  type Effort,
  type ModelChoice,
  type SdkCapabilities,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";

export type FakeEngineStep =
  /** Streamed text of the turn's message. */
  | { kind: "delta"; text: string }
  /** The completed message (after its deltas, if any). */
  | { kind: "message"; text: string }
  /** A tool call: started, then completed. */
  | { kind: "tool"; name: string; id?: string; ok?: boolean; summary?: string; output?: string }
  /** A call of a kodel tool (`mcp__kodel__<name>`), as the watcher's `lastCall` sees it. */
  | { kind: "kodel"; name?: string; summary?: string }
  /** The engine asks; the turn goes on only after the holder refused. */
  | { kind: "permission"; name: string; detail?: string }
  /** The engine refused something itself. */
  | { kind: "denied"; name: string; detail?: string }
  /** A raw event for the native channel; `whole: true` marks the kinds the adapter calls whole. */
  | { kind: "native"; event: Record<string, unknown> }
  /** An event the adapter cannot read. */
  | { kind: "unknown"; why?: string }
  | { kind: "usage"; windows: { name: string; used: number; resets_at?: number }[] }
  | { kind: "error"; message: string }
  /** Any event the adapter would say, as it is: a turn end in the middle of the steps, background work, a turn begun. */
  | { kind: "event"; event: EngineEvent }
  | { kind: "wait"; ms: number }
  /** Waits until the turn is interrupted. */
  | { kind: "hang" }
  /** The engine's process ends, with this code. */
  | { kind: "exit"; code?: number };

export interface FakeEngineTurn {
  steps: FakeEngineStep[];
  status?: "ok" | "error";
  cost?: number;
  tokens?: { input: number; output: number; cache_read?: number };
}

export interface FakeEngineScript {
  /** The conversation's id; by default the one the session was given (new or continued). */
  nativeId?: string;
  /** The engine names its conversation itself (as codex does): the holder writes it into `agent.json`. */
  observed?: boolean;
  /** How long the engine takes to answer before its conversation is known. */
  readyMs?: number;
  engineVersion?: string;
  capabilities?: Partial<SdkCapabilities>;
  /** The models it offers (with `capabilities.setModel`). */
  models?: ModelChoice[];
  /** One per turn, in order. */
  turns?: FakeEngineTurn[];
  /** Every turn past `turns`; by default a call of kodel and a short message. */
  rest?: FakeEngineTurn;
  /** Each turn begins with a message that repeats what the engine was sent. */
  echo?: boolean;
  /**
   * The engine can be given a message during a turn (with `capabilities.steer`): it takes each one into the turn
   * that runs (`take`), or answers that it did not (`refuse`, the holder then keeps it for the next turn).
   */
  steer?: "take" | "refuse";
}

export type FakeEngineCall =
  | { kind: "start"; session?: string; resume?: string; permissions: string; model?: string }
  | { kind: "send"; text: string }
  | { kind: "steer"; text: string; taken: boolean }
  | { kind: "interrupt" }
  | { kind: "model"; model: string }
  | { kind: "effort"; effort: Effort }
  | { kind: "end" };

const DEFAULT_TURN: FakeEngineTurn = {
  steps: [
    { kind: "kodel", name: "pipeline_next_step" },
    { kind: "message", text: "done" },
  ],
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class FakeEngineAdapter implements EngineAdapter {
  /** Set again at a start whose script comes from the environment: the holder reads it after the start. */
  capabilities: SdkCapabilities;
  /** What the holder asked of the engine, in order (this process only; `FAKE_ENGINE_LOG` for another). */
  readonly calls: FakeEngineCall[] = [];

  constructor(
    readonly engine: string = "fake",
    private readonly script?: FakeEngineScript,
  ) {
    this.capabilities = sdkCapabilities({ interrupt: true, ...script?.capabilities });
  }

  isWhole(raw: Record<string, unknown>): boolean {
    return raw.whole === true;
  }

  isKodelCall(name: string): boolean {
    return name.startsWith("mcp__kodel__");
  }

  async start(request: EngineStart, listener: EngineListener): Promise<EngineSession> {
    const script = this.script ?? scriptOf(request.env);
    if (this.script === undefined && script.capabilities !== undefined) {
      this.capabilities = sdkCapabilities({ interrupt: true, ...script.capabilities });
    }
    const logPath = request.env.FAKE_ENGINE_LOG;
    const record = (call: FakeEngineCall): void => {
      this.calls.push(call);
      if (logPath !== undefined) {
        try {
          appendFileSync(logPath, `${JSON.stringify(call)}\n`);
        } catch {
          // the test's folder is gone
        }
      }
    };
    record({
      kind: "start",
      ...(request.session !== undefined ? { session: request.session } : {}),
      ...(request.resume !== undefined ? { resume: request.resume } : {}),
      permissions: request.permissions,
      ...(request.model !== undefined ? { model: request.model } : {}),
    });
    const child: ChildProcess = await spawnEngine(request, ["ignore", "ignore", "ignore"]);
    let exitCode: number | undefined;
    let gone = false;
    child.once("exit", (code, signal) => {
      gone = true;
      listener.exit(
        exitCode !== undefined
          ? { code: exitCode, signal: null }
          : { code, signal: signal ?? null },
      );
    });
    let turnIndex = 0;
    let abort: (() => void) | undefined;
    let interrupted = false;
    const emit = (event: EngineEvent): void => {
      if (!gone) listener.event(event);
    };

    const runTurn = async (text: string): Promise<void> => {
      const turn = script.turns?.[turnIndex] ?? script.rest ?? DEFAULT_TURN;
      turnIndex++;
      interrupted = false;
      if (script.echo) emit({ type: "message.completed", text: `received: ${text}` });
      for (const [i, step] of turn.steps.entries()) {
        if (interrupted || gone) break;
        // One step a turn of the loop: the holder handles each before the next comes.
        await sleep(1);
        if (interrupted || gone) break;
        switch (step.kind) {
          case "delta":
            emit({ type: "message.delta", text: step.text });
            break;
          case "message":
            emit({ type: "message.completed", text: step.text });
            break;
          case "tool": {
            const id = step.id ?? `tool_${turnIndex}_${i}`;
            emit({ type: "tool.started", tool: id, name: step.name });
            if (step.output !== undefined)
              emit({ type: "tool.output.delta", tool: id, text: step.output });
            emit({
              type: "tool.completed",
              tool: id,
              ok: step.ok ?? true,
              ...(step.summary !== undefined ? { summary: step.summary } : {}),
            });
            break;
          }
          case "kodel": {
            const id = `kodel_${turnIndex}_${i}`;
            emit({
              type: "tool.started",
              tool: id,
              name: `mcp__kodel__${step.name ?? "pipeline_next_step"}`,
              ...(step.summary !== undefined ? { summary: step.summary } : {}),
            });
            emit({ type: "tool.completed", tool: id, ok: true });
            break;
          }
          case "permission":
            await new Promise<void>((resolve) => {
              listener.permission({
                name: step.name,
                ...(step.detail !== undefined ? { detail: step.detail } : {}),
                refuse: () => resolve(),
              });
            });
            break;
          case "denied":
            emit({
              type: "permission.denied",
              name: step.name,
              by: "engine",
              ...(step.detail !== undefined ? { detail: step.detail } : {}),
            });
            break;
          case "native":
            listener.native(step.event);
            break;
          case "unknown":
            listener.unknown(step.why ?? "an event of a type this adapter does not know");
            break;
          case "usage":
            emit({ type: "usage.limits", windows: step.windows });
            break;
          case "error":
            emit({ type: "error", message: step.message });
            break;
          case "event":
            emit(step.event);
            break;
          case "wait":
            await Promise.race([
              sleep(step.ms),
              new Promise<void>((resolve) => {
                abort = resolve;
              }),
            ]);
            break;
          case "hang":
            await new Promise<void>((resolve) => {
              abort = resolve;
            });
            break;
          case "exit":
            exitCode = step.code ?? 0;
            child.kill("SIGTERM");
            return;
        }
      }
      abort = undefined;
      if (gone) return;
      if (interrupted) {
        emit({ type: "turn.completed", status: "interrupted" });
        return;
      }
      emit({
        type: "turn.completed",
        status: turn.status ?? "ok",
        ...(turn.cost !== undefined ? { cost: { usd: turn.cost } } : {}),
        ...(turn.tokens !== undefined ? { tokens: turn.tokens } : {}),
      });
    };

    const nativeId = script.nativeId ?? request.session ?? request.resume ?? "fake-conversation";
    const ready: Promise<EngineReady> = (async () => {
      if (script.readyMs !== undefined) await sleep(script.readyMs);
      return {
        nativeId,
        ...(script.observed ? { observed: true } : {}),
        ...(script.engineVersion !== undefined ? { engineVersion: script.engineVersion } : {}),
        ...(script.models !== undefined ? { models: script.models } : {}),
      };
    })();

    return {
      pid: child.pid as number,
      ready,
      send: (text) => {
        record({ kind: "send", text });
        void runTurn(text);
      },
      ...(script.steer === undefined
        ? {}
        : {
            steer: async (text: string) => {
              const taken = script.steer === "take";
              record({ kind: "steer", text, taken });
              return taken;
            },
          }),
      interrupt: () => {
        record({ kind: "interrupt" });
        interrupted = true;
        abort?.();
      },
      setModel: (model: string) => record({ kind: "model", model }),
      setEffort: (effort: Effort) => record({ kind: "effort", effort }),
      end: () => {
        record({ kind: "end" });
        if (!gone) child.kill("SIGTERM");
      },
    };
  }
}

const scriptOf = (env: Record<string, string>): FakeEngineScript => {
  const text = env.FAKE_ENGINE_SCRIPT;
  if (text === undefined) return {};
  return JSON.parse(text) as FakeEngineScript;
};

/** The adapters a holder of the tests knows: the fake under every engine name, its script from the environment. */
export const fakeEngineAdapters: EngineAdapters = Object.fromEntries(
  ["fake", "claude", "codex", "opencode"].map((name) => [name, () => new FakeEngineAdapter(name)]),
);
