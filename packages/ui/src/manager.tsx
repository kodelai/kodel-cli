/** @jsxImportSource preact */
/**
 * A manager session of the node (TASK-W6WY) in the centre of the workspace (`conversation.tsx`). The manager acts
 * through its own tools and the rules of `decisions.agent`; nothing here decides for it.
 */
import type { ManagerEngine, ManagerView } from "@kodel-ai/node-client";
import { useEffect, useMemo, useState } from "preact/hooks";
import { useClient } from "./context";
import { Conversation, type ConversationOps } from "./conversation";
import type { NodeData } from "./node-data";
import { MicButton, useVoicePast, VOICE_NEW, VoicePanel } from "./voice";
import { fromVoice } from "./voice-model";

/**
 * `id` absent: the manager is being started from the start of a session, whose first words (`seed`) show at once; the
 * same screen reads the manager once its id is there (`session-place.tsx`).
 */
export function ManagerScreen(props: { id: string | undefined; data: NodeData; seed?: string }) {
  const api = useClient();
  const { id, data } = props;
  const { asked, talks } = useVoicePast(id);
  // what the engine offers to switch to: codex and opencode name no models in the session's own feed
  const [engines, setEngines] = useState<ManagerEngine[]>([]);
  useEffect(() => {
    let live = true;
    api.managerEngines().then(
      (list) => {
        if (live) setEngines(list);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [api]);
  const listed = id === undefined ? undefined : data.managers?.find((m) => m.id === id);
  const models = engines.find((e) => e.name === listed?.engine)?.models;
  const ops = useMemo<ConversationOps<ManagerView>>(
    () =>
      id === undefined
        ? NOT_YET
        : {
            events: (handlers) => api.managerEvents(id, handlers),
            get: () => api.manager(id),
            send: (text) => api.managerSend(id, text),
            setModel: (model) => api.managerOptions(id, { model }),
            setEffort: (effort) => api.managerOptions(id, { effort }),
            interrupt: () => api.managerInterrupt(id),
          },
    [api, id],
  );
  return (
    <Conversation
      kind="manager"
      id={id ?? "starting"}
      listed={listed}
      ops={ops}
      {...(models === undefined ? {} : { models })}
      data={data}
      fallback="Manager"
      whom="the manager"
      {...(props.seed === undefined ? {} : { seed: props.seed })}
      starting={id === undefined}
      {...(id === undefined
        ? // A talk opened at the start of a session goes on while its conversation starts.
          { aboveComposer: <VoicePanel manager={VOICE_NEW} /> }
        : {
            composerTools: <MicButton manager={id} talks={talks} />,
            aboveComposer: <VoicePanel manager={id} />,
            personNote: (text: string) => (fromVoice(asked, text) ? "🎙 from voice" : undefined),
          })}
    />
  );
}

const notYet = () => Promise.reject(new Error("the manager is still being started"));

/** What a conversation can do before its session exists: nothing to read, nothing to send to. */
const NOT_YET: ConversationOps<ManagerView> = {
  events: () => ({ close: () => undefined }),
  get: notYet,
  send: notYet,
  setModel: notYet,
  interrupt: notYet,
};
