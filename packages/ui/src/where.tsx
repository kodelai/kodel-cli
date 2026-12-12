/** @jsxImportSource preact */
/**
 * Where a run or a session works (RWSP): a line under the header of its feed (the node, the folder, the branch and
 * what it started from, how far it went) and the Workspace window it opens on the right. Reading only: the node says
 * which parts of the working copy it serves (`capabilities`), and a part it does not serve gets no button.
 */
import type { WorkspacePlace } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { Icon } from "./icons";
import { PortsSection } from "./ports";
import {
  aheadWords,
  branchWords,
  homeShort,
  mainRepo,
  placementWords,
  sharedWords,
  shortRoot,
  uncommittedWords,
  WORKSPACE_WINDOW_EVENT,
  type WorkspaceWindowDetail,
} from "./where-model";

/** How often a shown place is read again: the agent commits and changes files while it is looked at. */
const REFRESH_MS = 20_000;

type PlaceState = { place: WorkspacePlace } | { gone: string } | undefined;

/** The place of a workspace, read again while it is shown; `gone` when the node has no folder for it. */
export function useWorkspacePlace(project: string, ws: string): PlaceState {
  const api = useClient();
  const [state, setState] = useState<PlaceState>();
  useEffect(() => {
    let alive = true;
    setState(undefined);
    const read = () =>
      api.workspace(ws, project).then(
        (place) => {
          if (alive) setState({ place });
        },
        (error: Error & { status?: number; code?: string }) => {
          // An older node, or a node that reads no working copy (the demo): no line at all.
          if (!alive) return;
          if (error.code === "unknown_workspace") setState({ gone: error.message });
          else setState(undefined);
        },
      );
    void read();
    const timer = setInterval(() => void read(), REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, project, ws]);
  return state;
}

/** Opens the Workspace window of a run or a session, or brings the one already open to the top. */
export function openWorkspaceWindow(
  project: string,
  id: string,
  kind: WorkspaceWindowDetail["kind"] = "workspace",
): void {
  window.dispatchEvent(
    new CustomEvent<WorkspaceWindowDetail>(WORKSPACE_WINDOW_EVENT, {
      detail: { project, kind, id },
    }),
  );
}

function NodeName(props: { place: WorkspacePlace }) {
  const platform = usePlatform();
  return (
    <>
      <b>{platform.nodeName ?? props.place.machine.host}</b>
      {platform.remoteNode !== undefined ? <span class="ws-faint">remote</span> : null}
    </>
  );
}

/** The line under a feed's header: where its working copy is. Nothing while it is read or where the node has none. */
export function WhereLine(props: { project: string; ws: string; open?: boolean }) {
  const state = useWorkspacePlace(props.project, props.ws);
  if (state === undefined) return null;
  if ("gone" in state) {
    return (
      <div class="wh-line" id="wh-line" data-ws={props.ws} data-state="gone">
        <span class="ws-faint">The working copy is gone: its folder was removed.</span>
      </div>
    );
  }
  const { place } = state;
  const repo = mainRepo(place);
  const words = repo ? branchWords(repo) : undefined;
  const uncommitted = repo ? uncommittedWords(repo.uncommitted) : undefined;
  return (
    <div class="wh-line" id="wh-line" data-ws={props.ws}>
      <button
        type="button"
        class="wh-btn"
        id="wh-open"
        aria-pressed={props.open === true}
        title={`Where it works: ${place.root}`}
        onClick={() => openWorkspaceWindow(props.project, props.ws)}
      >
        <span class="wh-seg">
          <Icon name="server" size={13} />
          <NodeName place={place} />
        </span>
        <span class="wh-seg wh-mono" id="wh-root">
          <Icon name="folder" size={13} />
          {shortRoot(place.root, 32)}
        </span>
        {words ? (
          <span class="wh-seg wh-mono" id="wh-branch">
            <Icon name="branch" size={13} />
            {words.branch}
            {words.base ? <span class="ws-faint"> ← {words.base}</span> : null}
          </span>
        ) : null}
        {repo?.changes && (repo.changes.added > 0 || repo.changes.removed > 0 || uncommitted) ? (
          <span class="wh-seg" id="wh-changes">
            {repo.changes.added > 0 ? <span class="wh-add">+{repo.changes.added}</span> : null}
            {repo.changes.removed > 0 ? <span class="wh-del">−{repo.changes.removed}</span> : null}
            {uncommitted ? <span class="wh-warn">· {uncommitted}</span> : null}
          </span>
        ) : null}
      </button>
    </div>
  );
}

function Row(props: { k: string; children: ComponentChildren; id?: string }) {
  return (
    <div class="wh-kv" id={props.id}>
      <span class="ws-faint">{props.k}</span>
      <span class="wh-v">{props.children}</span>
    </div>
  );
}

/** The body of the Workspace window: the machine, the folder, each repository, and the parts the node serves. */
export function WorkspacePanel(props: { project: string; ws: string }) {
  const state = useWorkspacePlace(props.project, props.ws);
  const platform = usePlatform();
  const [copied, setCopied] = useState(false);
  if (state === undefined) return <p class="ws-faint tf-small">Reading where it works…</p>;
  if ("gone" in state) {
    return (
      <p class="ws-faint tf-small" id="wh-gone">
        The working copy is gone: its folder was removed when the run ended, or the session was
        cleaned up.
      </p>
    );
  }
  const { place } = state;
  const m = place.machine;
  const shared = sharedWords(place);
  const copy = () => {
    void navigator.clipboard?.writeText(place.root).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div class="wh-panel" id="wh-panel" data-ws={place.id}>
      <div class="wh-loc">
        <Row k="Node" id="wh-node">
          <NodeName place={place} />
          <span class="ws-faint">
            {/* The host is the name above where the app names no node. */}
            {[
              platform.nodeName === undefined ? m.user : m.user ? `${m.user}@${m.host}` : m.host,
              m.os,
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Row>
        <Row k="Kind" id="wh-kind">
          {placementWords(place)}
          {m.isolation ? <span class="ws-faint"> · {m.isolation}</span> : null}
          {shared ? <span class="ws-faint"> · {shared}</span> : null}
        </Row>
        <Row k="Folder" id="wh-folder">
          <span class="wh-mono wh-path" title={place.root}>
            {homeShort(place.root)}
          </span>
          <button type="button" class="ws-chip wh-copy" onClick={copy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </Row>
      </div>
      {place.repos.map((repo) => {
        const words = branchWords(repo);
        const ahead = aheadWords(repo);
        const uncommitted = uncommittedWords(repo.uncommitted, true);
        return (
          <div class="wh-repo" key={repo.path} data-repo={repo.name}>
            <div class="wh-rtop">
              <b>{repo.name}</b>
              <span class="wh-mono ws-faint">{words.branch}</span>
              <span class="ws-sp" />
              {repo.changes ? (
                <span class="wh-count">
                  <span class="wh-add">+{repo.changes.added}</span>{" "}
                  <span class="wh-del">−{repo.changes.removed}</span>
                </span>
              ) : null}
            </div>
            {repo.problem ? (
              <div class="wh-rmeta ws-faint">{repo.problem}</div>
            ) : (
              <>
                <div class="wh-rmeta wh-mono">
                  {repo.base ? (
                    <span>
                      from {repo.base.ref}
                      {repo.base.commit ? ` @ ${repo.base.commit}` : ""}
                    </span>
                  ) : null}
                  {repo.base && repo.head ? <span class="ws-faint">·</span> : null}
                  {repo.head ? <span>HEAD {repo.head}</span> : null}
                </div>
                {ahead || uncommitted ? (
                  <div class="wh-rmeta">
                    {ahead ? <span>{ahead}</span> : null}
                    {ahead && uncommitted ? <span class="ws-faint">·</span> : null}
                    {uncommitted ? <span class="wh-warn">{uncommitted}</span> : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        );
      })}
      <PortsSection project={props.project} workspace={place.workspace} />
      {place.capabilities.files || place.capabilities.git ? (
        <div class="wh-open">
          {place.capabilities.files ? (
            <button
              type="button"
              class="ws-btn wh-big"
              id="wh-files"
              onClick={() => openWorkspaceWindow(props.project, props.ws, "files")}
            >
              <Icon name="folder" size={15} />
              <span>
                <b>Files</b>
                <span class="ws-faint">
                  {place.capabilities.files === "edit" ? "view and edit" : "view"}
                </span>
              </span>
            </button>
          ) : null}
          {place.capabilities.git ? (
            <button
              type="button"
              class="ws-btn wh-big"
              id="wh-history"
              onClick={() => openWorkspaceWindow(props.project, props.ws, "history")}
            >
              <Icon name="branch" size={15} />
              <span>
                <b>History</b>
                <span class="ws-faint">commits, changes</span>
              </span>
            </button>
          ) : null}
        </div>
      ) : (
        <p class="ws-faint wh-note">
          This node serves where it works only: no files or history to read here.
        </p>
      )}
    </div>
  );
}
