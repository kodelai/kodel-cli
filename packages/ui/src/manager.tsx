/** @jsxImportSource preact */
/**
 * A manager session of the node (TASK-W6WY) in the centre of the workspace (`conversation.tsx`). The manager acts
 * through its own tools and the rules of `decisions.agent`; nothing here decides for it.
 */
import type { ManagerView } from "@kodel-ai/node-client";
import { useMemo } from "preact/hooks";
import { useClient } from "./context";
import { Conversation, type ConversationOps } from "./conversation";
import type { NodeData } from "./node-data";

export function ManagerScreen(props: { id: string; data: NodeData }) {
  const api = useClient();
  const { id, data } = props;
  const ops = useMemo<ConversationOps<ManagerView>>(
    () => ({
      events: (handlers) => api.managerEvents(id, handlers),
      get: () => api.manager(id),
      send: (text) => api.managerSend(id, text),
      setModel: (model) => api.managerModel(id, model),
      interrupt: () => api.managerInterrupt(id),
    }),
    [api, id],
  );
  return (
    <Conversation
      kind="manager"
      id={id}
      listed={data.managers?.find((m) => m.id === id)}
      ops={ops}
      data={data}
      fallback="Manager"
      whom="the manager"
    />
  );
}
