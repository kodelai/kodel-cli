/** @jsxImportSource preact */
/**
 * The middle for the start of a session and for a session of a manager or a worker: one place, so a session started
 * here goes on here. A send to a manager hides the board at once and shows the person's words in the conversation
 * while the manager starts; once it has an id, the address names it and the same screen reads it. A worker's session
 * opens from its answer the same way, with the person's words shown before its feed has them.
 */

import type { ManagerRef } from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { writeDraft } from "./draft-store";
import { COMPOSER_DRAFT, Home, type ManagerStart } from "./home";
import { ManagerScreen } from "./manager";
import type { NodeData } from "./node-data";
import { useVoiceTalk } from "./voice";
import { WorkerScreen } from "./worker";
import { type ProjectFilter, type WsRoute, workerHash } from "./workspace-model";

/** The session started from this place, and the words it was started with. */
type Started =
  /** `id` absent while the manager is being started. */
  | { kind: "manager"; id?: string; text: string }
  | { kind: "worker"; project: string; wid: string; text: string };

const keyOf = (s: Started | undefined): string | undefined =>
  s === undefined ? undefined : s.kind === "manager" ? s.id : `${s.project}/${s.wid}`;

export function SessionPlace(props: {
  route: Extract<WsRoute, { kind: "home" | "manager" | "worker" }>;
  data: NodeData;
  filter: ProjectFilter;
}) {
  const api = useClient();
  const voice = useVoiceTalk();
  const { route, data } = props;
  const [started, setStarted] = useState<Started | undefined>();
  // Back at the start of a session (the person went there): what was started here is a session like any other now.
  const left = useRef(false);
  useEffect(() => {
    if (route.kind !== "home") left.current = true;
    else if (left.current) {
      left.current = false;
      setStarted(undefined);
    }
  }, [route]);

  // Which start is the last, and the address it was made at: a start answered after the person went elsewhere (another
  // screen, where this one is not even drawn) does not move them.
  const starts = useRef(0);
  const startManager = (text: string, refs: readonly ManagerRef[], choice: ManagerStart) => {
    const start = ++starts.current;
    const from = location.hash;
    setStarted({ kind: "manager", text });
    api
      .startManager(text, [...refs], choice.engine, choice.model, choice.effort)
      .then((manager) => {
        writeDraft(COMPOSER_DRAFT, undefined);
        // A talk opened here before the conversation goes on in it.
        voice?.bind(manager.id);
        if (location.hash !== from || start !== starts.current) {
          data.notify("The conversation started: it is in the left column", true);
          return;
        }
        setStarted({ kind: "manager", id: manager.id, text });
        location.hash = `#/manager/${encodeURIComponent(manager.id)}`;
      })
      .catch((e: unknown) => {
        // The board comes back with the words still in its field.
        setStarted(undefined);
        data.notify(e instanceof Error ? e.message : String(e), false);
      });
  };
  const workerOpened = (project: string, wid: string, text: string) => {
    setStarted({ kind: "worker", project, wid, text });
    location.hash = workerHash(project, wid);
  };

  if (route.kind === "manager") {
    const here = keyOf(started) === route.id;
    return (
      <ManagerScreen
        key={here ? "here" : route.id}
        id={route.id}
        data={data}
        {...(here && started ? { seed: started.text } : {})}
      />
    );
  }
  if (route.kind === "worker") {
    const key = `${route.project}/${route.wid}`;
    const here = keyOf(started) === key;
    return (
      <WorkerScreen
        key={here ? "here" : key}
        project={route.project}
        wid={route.wid}
        data={data}
        {...(here && started ? { seed: started.text } : {})}
      />
    );
  }
  // The session started here, before the address names it: the same screen it goes on in.
  if (started?.kind === "manager") {
    return <ManagerScreen key="here" id={started.id} data={data} seed={started.text} />;
  }
  if (started?.kind === "worker") {
    return (
      <WorkerScreen
        key="here"
        project={started.project}
        wid={started.wid}
        data={data}
        seed={started.text}
      />
    );
  }
  return (
    <Home
      data={data}
      filter={props.filter}
      onStartManager={startManager}
      onWorkerOpened={workerOpened}
    />
  );
}
