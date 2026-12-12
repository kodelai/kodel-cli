/** @jsxImportSource preact */
/**
 * The windows of a working copy (RWSP), to read: its files (a tree of folders opened one level at a time, or only what
 * the work changed), its history (the branch's commits, the files each changed), and one file of it, whole, with
 * what the work or a commit did to it, in the viewer a gate's review uses. Nothing here writes.
 */
import type {
  ChangesData,
  CommitDetail,
  CommitView,
  TreeData,
  WebDiff,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Icon } from "./icons";
import { Viewer } from "./viewer";
import { openWorkspaceWindow, useWorkspacePlace } from "./where";
import {
  agoWords,
  branchWords,
  mainRepo,
  sizeWords,
  type WorkspaceFileRef,
  wfileWinId,
} from "./where-model";

type Load<T> = { ok: T } | { error: string } | undefined;

/** A read of the node, again when `key` changes; the error's words where it fails. */
function useRead<T>(read: () => Promise<T>, key: string): Load<T> {
  const [state, setState] = useState<{ key: string; load: Load<T> }>();
  useEffect(() => {
    let on = true;
    read().then(
      (ok) => on && setState({ key, load: { ok } }),
      (e: Error) => on && setState({ key, load: { error: e.message } }),
    );
    return () => {
      on = false;
    };
  }, [key]);
  return state?.key === key ? state.load : undefined;
}

export function openWorkspaceFile(project: string, file: WorkspaceFileRef): void {
  openWorkspaceWindow(project, wfileWinId(file), "wfile");
}

function Mark(props: { code: string | undefined }) {
  if (props.code === undefined) return null;
  const word =
    props.code === "A"
      ? "added"
      : props.code === "D"
        ? "deleted"
        : props.code === "?"
          ? "new, not known to git yet"
          : "changed";
  return (
    <span class={`wf-m wf-m-${props.code === "?" ? "u" : props.code}`} title={word}>
      {props.code === "?" ? "U" : props.code}
    </span>
  );
}

function Folder(props: {
  project: string;
  ws: string;
  path: string;
  depth: number;
  open: Set<string>;
  onFlip: (path: string) => void;
  filter: string;
}) {
  const api = useClient();
  const load = useRead<TreeData>(
    () => api.workspaceTree(props.ws, props.path, props.project),
    `${props.ws}\u0000${props.path}`,
  );
  if (load === undefined) {
    return (
      <div class="wf-row wf-note" style={{ "--d": props.depth }}>
        Reading…
      </div>
    );
  }
  if ("error" in load) {
    return (
      <div class="wf-row wf-note tf-bad" style={{ "--d": props.depth }}>
        {load.error}
      </div>
    );
  }
  const { entries } = load.ok;
  const filter = props.filter.toLowerCase();
  const left = load.ok.hidden + load.ok.ignored;
  return (
    <>
      {entries.map((e) => {
        const path = props.path === "" ? e.name : `${props.path}/${e.name}`;
        if (e.kind === "dir") {
          const open = props.open.has(path);
          return (
            <div key={path}>
              <button
                type="button"
                class="wf-row wf-dir"
                style={{ "--d": props.depth }}
                aria-expanded={open}
                onClick={() => props.onFlip(path)}
              >
                <span class="wf-tw">{open ? "▾" : "▸"}</span>
                <Icon name="folder" size={13} />
                <span class="wf-n">{e.name}</span>
                {e.change ? <span class="wf-dm" title="Something under it changed" /> : null}
              </button>
              {open ? <Folder {...props} path={path} depth={props.depth + 1} /> : null}
            </div>
          );
        }
        if (filter !== "" && !e.name.toLowerCase().includes(filter)) return null;
        return (
          <button
            type="button"
            key={path}
            class="wf-row"
            style={{ "--d": props.depth }}
            title={e.kind === "link" ? `${path} (a link)` : path}
            onClick={() => openWorkspaceFile(props.project, { ws: props.ws, path })}
          >
            <span class="wf-tw" />
            <span class="wf-n">{e.name}</span>
            {e.size !== undefined ? <span class="wf-size">{sizeWords(e.size)}</span> : null}
            <Mark code={e.change} />
          </button>
        );
      })}
      {left > 0 || load.ok.truncated ? (
        <div class="wf-row wf-note" style={{ "--d": props.depth }}>
          {[
            load.ok.truncated ? "more entries than shown" : "",
            load.ok.ignored > 0 ? `${load.ok.ignored} ignored by git` : "",
            load.ok.hidden > 0 ? `${load.ok.hidden} secret or git's own, not shown` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </div>
      ) : null}
    </>
  );
}

function ChangedList(props: { project: string; ws: string; changes: ChangesData; filter: string }) {
  const filter = props.filter.toLowerCase();
  const files = props.changes.files.filter(
    (f) => filter === "" || f.path.toLowerCase().includes(filter),
  );
  if (files.length === 0) {
    return (
      <div class="wf-row wf-note">
        {filter === "" ? "Nothing changed yet." : "No changed file matches."}
      </div>
    );
  }
  return (
    <>
      {files.map((f) => {
        const at = f.path.lastIndexOf("/");
        return (
          <button
            type="button"
            key={f.path}
            class="wf-row wf-flat"
            title={f.uncommitted ? `${f.path} · not committed` : f.path}
            onClick={() => openWorkspaceFile(props.project, { ws: props.ws, path: f.path })}
          >
            <Mark code={f.code} />
            <span class="wf-n">
              {at > 0 ? <span class="ws-faint">{f.path.slice(0, at + 1)}</span> : null}
              {f.path.slice(at + 1)}
            </span>
            {f.added ? <span class="wh-add">+{f.added}</span> : null}
            {f.removed ? <span class="wh-del">−{f.removed}</span> : null}
            {f.uncommitted ? <span class="wf-unc" title="Not committed" /> : null}
          </button>
        );
      })}
    </>
  );
}

/** The Files window: the folders of the working copy, or only what the work changed. */
export function FilesPanel(props: { project: string; ws: string }) {
  const api = useClient();
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const changes = useRead<ChangesData>(
    () => api.workspaceChanges(props.ws, props.project),
    `${props.ws}\u0000changes`,
  );
  const flip = (path: string) =>
    setOpen((old) => {
      const next = new Set(old);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  const count = changes && "ok" in changes ? changes.ok.files.length : undefined;
  return (
    <div class="wf-files" id="wf-files" data-ws={props.ws}>
      <div class="wf-filter">
        <input
          class="ws-input"
          type="search"
          placeholder={changedOnly ? "Find a changed file" : "Find a file in the open folders"}
          value={filter}
          onInput={(e) => setFilter((e.target as HTMLInputElement).value)}
        />
        <button
          type="button"
          class="ws-chip"
          id="wf-changed"
          aria-pressed={changedOnly}
          title="Only the files the work changed since it forked, committed or not"
          onClick={() => setChangedOnly(!changedOnly)}
        >
          Changed{count === undefined ? "" : ` ${count}`}
        </button>
      </div>
      <div class="wf-tree">
        {changedOnly ? (
          changes === undefined ? (
            <div class="wf-row wf-note">Reading…</div>
          ) : "error" in changes ? (
            <div class="wf-row wf-note tf-bad">{changes.error}</div>
          ) : (
            <ChangedList
              project={props.project}
              ws={props.ws}
              changes={changes.ok}
              filter={filter}
            />
          )
        ) : (
          <Folder
            project={props.project}
            ws={props.ws}
            path=""
            depth={0}
            open={open}
            onFlip={flip}
            filter={filter}
          />
        )}
      </div>
    </div>
  );
}

function CommitRow(props: {
  project: string;
  ws: string;
  commit: CommitView;
  open: boolean;
  onFlip: () => void;
  now: number;
}) {
  const api = useClient();
  const c = props.commit;
  const [detail, setDetail] = useState<Load<CommitDetail>>();
  useEffect(() => {
    if (!props.open || detail !== undefined) return;
    api.workspaceCommit(props.ws, c.sha, props.project).then(
      (ok) => setDetail({ ok }),
      (e: Error) => setDetail({ error: e.message }),
    );
  }, [props.open]);
  return (
    <div class={`wf-c${c.own ? " own" : ""}${props.open ? " on" : ""}`} data-sha={c.short}>
      <button type="button" class="wf-ch" aria-expanded={props.open} onClick={props.onFlip}>
        <span class="wf-cg" />
        <span class="wf-cs">{c.subject}</span>
        <span class="wh-mono ws-faint">{c.short}</span>
        <span class="wf-cw ws-faint">
          {c.author} · {agoWords(c.time, props.now)}
          {c.parents.length > 1 ? " · merge" : ""}
        </span>
      </button>
      {props.open ? (
        <div class="wf-cfiles">
          {detail === undefined ? (
            <span class="ws-faint">Reading…</span>
          ) : "error" in detail ? (
            <span class="tf-bad">{detail.error}</span>
          ) : detail.ok.files.length === 0 ? (
            <span class="ws-faint">It changed no file shown here.</span>
          ) : (
            detail.ok.files.map((f) => (
              <button
                type="button"
                key={f.path}
                class="wf-cf"
                onClick={() =>
                  openWorkspaceFile(props.project, { ws: props.ws, path: f.path, sha: c.sha })
                }
              >
                <span class="wf-n">{f.path}</span>
                {f.added ? <span class="wh-add">+{f.added}</span> : null}
                {f.removed ? <span class="wh-del">−{f.removed}</span> : null}
                {f.binary ? <span class="ws-faint">binary</span> : null}
              </button>
            ))
          )}
          {detail && "ok" in detail && detail.ok.message.includes("\n") ? (
            <pre class="wf-msg">{detail.ok.message}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** The History window: the branch against its base, what is not committed, and its commits, a page at a time. */
export function HistoryPanel(props: { project: string; ws: string; now: number }) {
  const api = useClient();
  const where = useWorkspacePlace(props.project, props.ws);
  const [pages, setPages] = useState<{ commits: CommitView[]; more: boolean; error?: string }>();
  const [openSha, setOpenSha] = useState<string>();
  const [showUnc, setShowUnc] = useState(false);
  const changes = useRead<ChangesData>(
    () => api.workspaceChanges(props.ws, props.project),
    `${props.ws}\u0000changes`,
  );
  const more = (skip: number) =>
    api.workspaceLog(props.ws, skip, 30, props.project).then(
      (page) =>
        setPages((old) => ({
          commits: [...(skip === 0 ? [] : (old?.commits ?? [])), ...page.commits],
          more: page.more,
        })),
      (e: Error) => setPages({ commits: [], more: false, error: e.message }),
    );
  useEffect(() => {
    void more(0);
  }, [props.ws]);
  const place = where && "place" in where ? where.place : undefined;
  const repo = place ? mainRepo(place) : undefined;
  const words = repo ? branchWords(repo) : undefined;
  const uncommitted =
    changes && "ok" in changes ? changes.ok.files.filter((f) => f.uncommitted) : [];
  const commits = pages?.commits ?? [];
  const firstOld = commits.findIndex((c) => !c.own);
  return (
    <div class="wf-hist" id="wf-history" data-ws={props.ws}>
      {words ? (
        <div class="wf-hhead">
          <span class="wh-mono wf-br">
            <Icon name="branch" size={13} />
            {words.branch}
          </span>
          {repo?.ahead !== undefined && words.base ? (
            <span class="ws-faint">
              {repo.ahead} ahead of <span class="wh-mono">{words.base}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      {uncommitted.length > 0 ? (
        <div class="wf-unc-box">
          <button
            type="button"
            class="wf-unc-row"
            id="wf-uncommitted"
            aria-expanded={showUnc}
            onClick={() => setShowUnc(!showUnc)}
          >
            <span class="wf-m wf-m-M">M</span>
            <span>
              {uncommitted.length} {uncommitted.length === 1 ? "file" : "files"} not committed
            </span>
            <span class="ws-sp" />
            <span class="ws-faint">{showUnc ? "▾" : "▸"}</span>
          </button>
          {showUnc
            ? uncommitted.map((f) => (
                <button
                  type="button"
                  key={f.path}
                  class="wf-cf"
                  onClick={() => openWorkspaceFile(props.project, { ws: props.ws, path: f.path })}
                >
                  <Mark code={f.code} />
                  <span class="wf-n">{f.path}</span>
                </button>
              ))
            : null}
        </div>
      ) : null}
      <div class="wf-log">
        {pages === undefined ? <p class="ws-faint tf-small">Reading the history…</p> : null}
        {pages?.error ? <p class="tf-bad tf-small">{pages.error}</p> : null}
        {pages && !pages.error && commits.length === 0 ? (
          <p class="ws-faint tf-small">No commit on this branch yet.</p>
        ) : null}
        {commits.map((c, i) => (
          <div key={c.sha}>
            {i === firstOld && i > 0 && words?.base ? (
              <div class="wf-base">
                base · {words.base}
                {repo?.base?.commit ? ` @ ${repo.base.commit}` : ""}
              </div>
            ) : null}
            <CommitRow
              project={props.project}
              ws={props.ws}
              commit={c}
              open={openSha === c.sha}
              onFlip={() => setOpenSha(openSha === c.sha ? undefined : c.sha)}
              now={props.now}
            />
          </div>
        ))}
        {pages?.more ? (
          <button type="button" class="ws-chip wf-more" onClick={() => void more(commits.length)}>
            Older commits
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** A file of a working copy, whole, in the viewer of a review: what the work, or a commit, did to it. */
export function WorkspaceFileView(props: { project: string; file: WorkspaceFileRef }) {
  const api = useClient();
  const { file } = props;
  const load = useRead<WebDiff>(
    () => api.workspaceView(file.ws, file.path, file.sha, props.project),
    wfileWinId(file),
  );
  const diff: WebDiff | undefined =
    load === undefined
      ? undefined
      : "error" in load
        ? { kind: "error", message: load.error }
        : load.ok;
  return (
    <Viewer
      runId={file.ws}
      project={props.project}
      file={{ path: file.path, artifact: true }}
      since={undefined}
      diff={diff}
      bare
    />
  );
}
