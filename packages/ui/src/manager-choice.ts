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
  /** None: the engine listed no models. */
  model?: string;
  /** None: the model takes none, or the engine listed no models. */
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
 * The effort a model reasons with when none is picked, as one the person can see and the start sends: the one the
 * engine says the model uses, else `high` where the model takes it, else the middle of what it takes.
 */
export function usualEffort(model: ModelChoice | undefined): Effort | undefined {
  const efforts = model?.efforts ?? [];
  if (model?.default_effort !== undefined && efforts.includes(model.default_effort))
    return model.default_effort;
  if (efforts.includes("high")) return "high";
  return efforts[Math.floor(efforts.length / 2)];
}

/**
 * What a saved choice means on this node now: an engine that is not ready is replaced by the default one, a model the
 * engine no longer lists by the one it marks as its default, an effort the model does not take by its usual one. With a
 * list, the choice always names a model and an effort, so what is shown is what is sent.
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
  const model = keepsModel ? saved.model : engine.models?.find((m) => m.default === true)?.id;
  const efforts = effortsOf(engine, model);
  const effort =
    engine.name === saved.engine && saved.effort !== undefined && efforts.includes(saved.effort)
      ? saved.effort
      : model === undefined
        ? undefined
        : usualEffort(modelOf(engine, model));
  return {
    engine: engine.name,
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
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

/** What the start of a conversation sends: the engine, the model and the effort as chosen. */
export function startOptions(choice: ManagerChoice): {
  engine?: string;
  model?: string;
  effort?: Effort;
} {
  return {
    ...(choice.engine === undefined ? {} : { engine: choice.engine }),
    ...(choice.model === undefined ? {} : { model: choice.model }),
    ...(choice.effort === undefined ? {} : { effort: choice.effort }),
  };
}
