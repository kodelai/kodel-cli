/** @jsxImportSource preact */
/**
 * The engine, the model and the effort of a manager conversation, under its message field: chosen before it starts
 * (a new session) or changed for the next turns (a conversation that runs, where the engine is only shown).
 */
import type { Effort, ModelChoice } from "@kodel-ai/pipeline-core";
import { Picker } from "./picker";

const EFFORT_LABELS: Record<Effort, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export const effortLabel = (effort: Effort): string => EFFORT_LABELS[effort] ?? effort;

/** A model's name as the person reads it: the engine's label for it, else its id. */
const labelOf = (models: readonly ModelChoice[] | undefined, id: string | undefined): string =>
  models?.find((m) => m.id === id)?.label ?? id ?? "";

export function ManagerOptions(props: {
  /** The ids of the parts: `<pre>-engine`, `<pre>-model`, `<pre>-effort`. */
  pre: string;
  /** A list to pick from (a new session), or the engine a conversation runs on, only shown. */
  engine:
    | {
        pick: { value: string; label: string; note?: string }[];
        value: string | undefined;
        onChange: (v: string) => void;
      }
    | { shown: string };
  models?: readonly ModelChoice[];
  /** None: the engine's own default. */
  model?: string;
  onModel?: (model: string) => void;
  efforts?: readonly Effort[];
  /** None: the engine's own default. */
  effort?: Effort;
  onEffort?: (effort: Effort | undefined) => void;
  /** A conversation that runs cannot go back to the engine's default once a level is set. */
  noDefault?: boolean;
  disabled?: boolean;
  /** Where a change takes effect, for the title of the pickers. */
  when?: string;
}) {
  const { pre } = props;
  const models = props.models ?? [];
  const efforts = props.efforts ?? [];
  const defaultModel = models.find((m) => m.default === true);
  // a level the model does not take (set before the model changed) is not shown as if it were set
  const effort =
    props.effort !== undefined && efforts.includes(props.effort) ? props.effort : undefined;
  return (
    <span class="ws-cbar-opts" id={`${pre}-options`}>
      {"shown" in props.engine ? (
        <span class="ws-engine-tag" id={`${pre}-engine`} title="The engine of this conversation">
          {props.engine.shown}
        </span>
      ) : props.engine.pick.length > 0 ? (
        <Picker
          id={`${pre}-engine`}
          class="ws-opt ws-opt-chip"
          label="Engine"
          title="The engine is chosen when the conversation starts"
          value={props.engine.value}
          options={props.engine.pick}
          onChange={props.engine.onChange}
          disabled={props.disabled}
        />
      ) : null}
      {props.onModel !== undefined && models.length > 0 ? (
        <Picker
          id={`${pre}-model`}
          class="ws-opt ws-opt-chip"
          label="Model"
          title={props.when ? `The model ${props.when}` : "The model"}
          value={props.model ?? defaultModel?.id}
          placeholder={labelOf(models, props.model) || "Model"}
          options={[
            ...models.map((m) => ({
              value: m.id,
              label: m.label,
              ...(m.description ? { note: m.description } : {}),
            })),
            // a model set elsewhere that the list does not have is still shown as it is
            ...(props.model !== undefined && !models.some((m) => m.id === props.model)
              ? [{ value: props.model, label: props.model }]
              : []),
          ]}
          onChange={props.onModel}
          disabled={props.disabled}
        />
      ) : null}
      {props.onEffort !== undefined && efforts.length > 0 ? (
        <Picker
          id={`${pre}-effort`}
          class="ws-opt ws-opt-chip"
          label="Effort"
          title={props.when ? `How hard it reasons ${props.when}` : "How hard it reasons"}
          value={effort ?? ""}
          options={[
            ...(props.noDefault === true && effort !== undefined
              ? []
              : [{ value: "", label: "Default", note: "The engine's own" }]),
            ...efforts.map((e) => ({ value: e, label: effortLabel(e) })),
          ]}
          onChange={(v) => props.onEffort?.(v === "" ? undefined : (v as Effort))}
          disabled={props.disabled}
        />
      ) : null}
    </span>
  );
}
