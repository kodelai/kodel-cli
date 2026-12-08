/** @jsxImportSource preact */
/**
 * The cards a manager shows in its conversation (`docs/plans/agent_cards.md`, "Rendering / Native"). A card line is
 * drawn by the component its URI names in the catalogue, after the window checked the event again with the schemas of
 * `@kodel-ai/pipeline-core`; anything else is one quiet line. A card shows the snapshot the server took when the agent
 * showed it, marks what became of it since from the node, and acts only on the live state, with the person's rights.
 * No text of the agent is drawn inside a card, but for a plugin's proposal, whose words are the agent's by nature and
 * are marked as such (`card-plugin.tsx`).
 */
import {
  type CardShow,
  type CardSnapshot,
  type CardUri,
  cardVia,
} from "@kodel-ai/pipeline-core/cards";
import type { ComponentType } from "preact";
import { useMemo } from "preact/hooks";
import { CardVia, GateBody } from "./card-gate";
import { RunBody, TaskBody } from "./card-items";
import { InboxCard, TasksCard } from "./card-lists";
import { PluginProposalCard } from "./card-plugin";
import { cannotShowText, checkCardLine } from "./cards-model";
import type { CardLine } from "./chat-model";
import type { NodeData } from "./node-data";

export interface CardProps {
  show: CardShow;
  data: NodeData;
  /** The id of the card's `ui.show` event: the decisions made from it carry it (`via`). */
  id: string;
}

/** `ui://kodel/gate`: one gate, as `show_gate` took it. */
function GateCard(props: CardProps) {
  return (
    <GateBody
      snap={props.show.snapshot as CardSnapshot<"show_gate">}
      data={props.data}
      uri={props.show.uri}
    />
  );
}

/** `ui://kodel/run`: one run, as `show_run` took it. */
function RunCard(props: CardProps) {
  const snap = props.show.snapshot as CardSnapshot<"show_run">;
  return (
    <RunBody
      project={snap.project}
      runId={snap.run_id}
      snap={snap}
      data={props.data}
      uri={props.show.uri}
    />
  );
}

/** `ui://kodel/task`: one task, as `show_task` took it. */
function TaskCard(props: CardProps) {
  const snap = props.show.snapshot as CardSnapshot<"show_task">;
  return (
    <TaskBody
      project={snap.project}
      taskKey={snap.key}
      snap={snap}
      data={props.data}
      uri={props.show.uri}
    />
  );
}

/** The cards this window draws, by the resource their tool points at. */
export const CARD_CATALOGUE: Partial<Record<CardUri, ComponentType<CardProps>>> = {
  "ui://kodel/gate": GateCard,
  "ui://kodel/run": RunCard,
  "ui://kodel/task": TaskCard,
  "ui://kodel/tasks": TasksCard,
  "ui://kodel/inbox": InboxCard,
  "ui://kodel/plugin-proposal": PluginProposalCard,
};

/** A card line of a conversation: its card, or the quiet line when this window cannot draw it. */
export function ChatCard(props: { line: CardLine; data: NodeData }) {
  const { line } = props;
  const checked = useMemo(() => checkCardLine(line), [line]);
  const Card = checked.ok ? CARD_CATALOGUE[checked.value.uri] : undefined;
  if (!checked.ok || Card === undefined) {
    return (
      <div class="ws-feedline uc-cannot" data-ui={typeof line.uri === "string" ? line.uri : ""}>
        {cannotShowText(line.uri)}
      </div>
    );
  }
  return (
    <CardVia.Provider value={cardVia(line.id)}>
      <Card show={checked.value} data={props.data} id={line.id} />
    </CardVia.Provider>
  );
}
