/** @jsxImportSource preact */
/**
 * The workspaces of a project in its settings (TASK-WS, `docs/workspaces.md`, `docs/ui.md`): one card per folder the
 * node made for a run or a session, with what works there, its branch and template, and the person's actions: look at
 * its files, or take it away. Removing keeps the branch unless the person says otherwise, and asks before it acts.
 */
import type { WorkspaceItemView } from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { Switch } from "./ui";
import { WORKSPACE_WINDOW_EVENT, type WorkspaceWindowDetail } from "./where-model";
import {
  removeBlocked,
  workspaceBadge,
  workspaceFacts,
  workspaceName,
  workspacesLead,
} from "./workspaces-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function WorkspacesSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [list, setList] = useState<WorkspaceItemView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  // The project shown now: an answer about the one shown before is not drawn under this one.
  const shown = useRef(project);
  shown.current = project;
  const load = () => {
    const asked = project;
    return api.workspaces(asked).then(
      (v) => {
        if (shown.current !== asked) return;
        setList(v);
        setError(undefined);
      },
      (e) => {
        if (shown.current === asked) setError(messageOf(e));
      },
    );
  };
  useEffect(() => {
    setList(undefined);
    setError(undefined);
    void load();
  }, [project]);

  const remove = async (
    w: WorkspaceItemView,
    options: { force: boolean; deleteBranch: boolean },
  ): Promise<string | undefined> => {
    setBusy(true);
    try {
      await api.removeWorkspace(
        w.id,
        { force: options.force, delete_branch: options.deleteBranch },
        project,
      );
      await load();
      return undefined;
    } catch (e) {
      await load();
      return messageOf(e);
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  return (
    <section class="ws-set-sec" id="ws-set-workspaces">
      <div class="ws-src-head">
        <p class="ws-src-lead">
          The folders kodel made for this project's runs and sessions. A later run of a task works
          in the task's workspace when no other run holds it.
        </p>
      </div>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-workspaces-error">
          {error}
        </p>
      ) : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the workspaces…</p>
      ) : list.length === 0 ? (
        <p class="ws-src-empty" id="ws-workspaces-none">
          No workspace yet. Each run of a task, and each session you start in a folder of its own,
          gets one here; start a task from the board to make the first.
        </p>
      ) : (
        <>
          <p class="ws-src-why" id="ws-workspaces-lead">
            {workspacesLead(list)}
          </p>
          <div class="ws-src-list">
            {list.map((w) => (
              <WorkspaceCard
                key={w.id}
                workspace={w}
                project={project}
                now={now}
                busy={busy}
                onRemove={(options) => remove(w, options)}
              />
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function WorkspaceCard(props: {
  workspace: WorkspaceItemView;
  project: string;
  now: number;
  busy: boolean;
  onRemove(options: { force: boolean; deleteBranch: boolean }): Promise<string | undefined>;
}) {
  const w = props.workspace;
  const badge = workspaceBadge(w);
  const blocked = removeBlocked(w);
  const [asking, setAsking] = useState(false);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);

  const openFiles = () => {
    const detail: WorkspaceWindowDetail = {
      project: props.project,
      kind: "files",
      id: `ws:${w.id}`,
    };
    window.dispatchEvent(new CustomEvent(WORKSPACE_WINDOW_EVENT, { detail }));
  };

  const confirm = async () => {
    setProblem(await props.onRemove({ force: blocked !== undefined, deleteBranch }));
    setAsking(false);
  };

  return (
    <article class="ws-src-card" data-workspace={w.id} data-state={w.status}>
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{workspaceName(w)}</b>
          <span class="ws-src-origin ws-mono">ws:{w.id.slice(0, 8)}</span>
        </div>
        <span class={`ws-src-badge t-${badge.tone}`} data-badge={badge.tone}>
          <span class="ws-src-dot" />
          {badge.text}
        </span>
      </div>

      {w.status === "failed" && w.error_message !== undefined ? (
        <div class="ws-src-notice t-bad">
          <span>{w.error_message}</span>
        </div>
      ) : null}

      <dl class="ws-src-dl">
        {workspaceFacts(w, props.now).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd class={k === "Branch" || k === "Folder" ? "ws-mono" : undefined}>{v}</dd>
          </div>
        ))}
      </dl>

      {problem !== undefined ? (
        <div class="ws-src-notice t-bad" data-problem="remove">
          <span>{problem}</span>
        </div>
      ) : null}

      {asking ? (
        <div class="ws-src-review" data-confirm="remove">
          {blocked !== undefined ? (
            <div class="ws-src-notice t-wait" data-warning="in-use">
              <span>{blocked} Removing it now takes the folder from under them.</span>
            </div>
          ) : null}
          <p class="ws-wsp-say">
            {deleteBranch
              ? `The folder and the branch ${w.branch ?? ""} are removed, with any commits not pushed.`
              : `The folder is removed. The branch ${w.branch ?? ""} stays, with its commits.`}
          </p>
          <div class="ws-src-field">
            <div class="ws-src-label">
              <span>Delete the branch too</span>
            </div>
            <div class="ws-src-ctl">
              <Switch
                label="Delete the branch too"
                checked={deleteBranch}
                disabled={props.busy}
                onChange={setDeleteBranch}
              />
            </div>
          </div>
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn danger"
              disabled={props.busy}
              onClick={() => void confirm()}
            >
              {blocked === undefined ? "Remove" : "Remove anyway"}
            </button>
            <button
              type="button"
              class="ws-btn quiet"
              disabled={props.busy}
              onClick={() => setAsking(false)}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div class="ws-src-acts">
          {w.status === "ready" ? (
            <button type="button" class="ws-btn" onClick={openFiles}>
              Open files
            </button>
          ) : null}
          <button
            type="button"
            class="ws-btn quiet"
            disabled={props.busy || w.status === "deleting"}
            title={blocked}
            onClick={() => {
              setProblem(undefined);
              setAsking(true);
            }}
          >
            Remove…
          </button>
          {blocked !== undefined && w.status !== "deleting" ? (
            <span class="ws-src-why">{blocked}</span>
          ) : null}
        </div>
      )}
    </article>
  );
}
