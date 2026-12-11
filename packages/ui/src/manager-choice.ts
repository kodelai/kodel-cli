/**
 * The engine, the model and the effort a new manager conversation starts with: the last choice on this device, kept
 * as long as the node still offers it, else the first ready engine with the model it starts with when it is given none.
 * Pure but for the device's storage, so a test reads it without a browser.
 */
import { EFFORTS, type Effort, type ModelChoice } from "@kodel-ai/pipeline-core";

/** The engines as the node lists them (`ManagerEngine` of the contract), what this choice reads of them. */
export interface EngineOffer {
  name: string;
  default?: true;
  ready: boolean;
  needs_model?: true;
  models?: ModelChoice[];
}

export interface ManagerChoice {
  engine?: string;
  /** None: the engine's own default. */
  model?: string;
  /** None: the engine's own default. */
  effort?: Effort;
}

/** The last choice, kept on this device. */
export const CHOICE_KEY = "kodel.manager.choice";

export function readChoice(): ManagerChoice {
  try {
    const raw = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? "{}") as Record<string, unknown>;
    return {
      ...(typeof raw.engine === "string" ? { engine: raw.engine } : {}),
      ...(typeof raw.model === "string" ? { model: raw.model } : {}),
      ...((EFFORTS as readonly unknown[]).includes(raw.effort)
        ? { effort: raw.effort as Effort }
        : {}),
    };
  } catch {
    return {};
  }
}

export function keepChoice(choice: ManagerChoice): void {
  try {
    localStorage.setItem(CHOICE_KEY, JSON.stringify(choice));
  } catch {
    // Kept for this page only.
  }
}

/** The model a choice stands on: the one picked, else the one the engine starts with (its `default` entry). */
export function modelOf(
  engine: { models?: readonly ModelChoice[] | undefined } | undefined,
  model: string | undefined,
): ModelChoice | undefined {
  const models = engine?.models ?? [];
  return models.find((m) => m.id === model) ?? models.find((m) => m.default === true);
}

/** The efforts a model takes; none when the engine did not say or the model takes none. */
export function effortsOf(engine: EngineOffer | undefined, model: string | undefined): Effort[] {
  return modelOf(engine, model)?.efforts ?? [];
}

/**
 * What a saved choice means on this node now: an engine that is not ready is replaced by the default one, a model the
 * engine no longer lists by its own default, an effort the model does not take by none.
 */
export function resolveChoice(
  engines: readonly EngineOffer[],
  saved: ManagerChoice,
): ManagerChoice {
  const ready = engines.filter((e) => e.ready);
  const engine =
    ready.find((e) => e.name === saved.engine) ?? ready.find((e) => e.default) ?? ready[0];
  if (engine === undefined) return {};
  // nothing is kept that cannot be checked or seen: with no list, neither picker shows, so neither is sent
  const keepsModel =
    engine.name === saved.engine &&
    saved.model !== undefined &&
    engine.models?.some((m) => m.id === saved.model) === true;
  const model = keepsModel ? saved.model : undefined;
  const efforts = effortsOf(engine, model);
  const keepsEffort =
    engine.name === saved.engine && saved.effort !== undefined && efforts.includes(saved.effort);
  return {
    engine: engine.name,
    ...(model === undefined ? {} : { model }),
    ...(keepsEffort && saved.effort !== undefined ? { effort: saved.effort } : {}),
  };
}

/** The engine lists models and none it starts with by itself (opencode): a conversation must name one. */
export function needsModel(engines: readonly EngineOffer[], choice: ManagerChoice): boolean {
  const engine = engines.find((e) => e.name === choice.engine);
  if (engine === undefined || choice.model !== undefined) return false;
  const models = engine.models ?? [];
  return (
    engine.needs_model === true || (models.length > 0 && !models.some((m) => m.default === true))
  );
}

/**
 * What the start of a conversation sends: the engine, and the model and effort only when they are not the engine's own
 * default (its `default` entry is sent as none, so the engine resolves it itself).
 */
export function startOptions(
  engines: readonly EngineOffer[],
  choice: ManagerChoice,
): { engine?: string; model?: string; effort?: Effort } {
  const engine = engines.find((e) => e.name === choice.engine);
  const model = engine?.models?.find((m) => m.id === choice.model);
  return {
    ...(choice.engine === undefined ? {} : { engine: choice.engine }),
    ...(choice.model === undefined || model?.default === true ? {} : { model: choice.model }),
    ...(choice.effort === undefined ? {} : { effort: choice.effort }),
  };
}
