/** @jsxImportSource preact */
/**
 * The settings of a project: the person's, kept by the node under its state base and never in the repository
 * (`GET` and `POST /v1/projects/{id}/settings`, open to a call from the node's own machine only). Today one section,
 * the tasks: where they are kept and the adapter that keeps them.
 */
import type { ProjectSettingsView, TaskStore } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import { draftOf, draftProblem, patchOf, type SettingsDraft, sameDraft } from "./settings-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const STORES: { value: TaskStore; title: string; text: string }[] = [
  {
    value: "home",
    title: "On this machine",
    text: "Under the node's folder in your home. Nothing is written into the repository.",
  },
  {
    value: "project",
    title: "In the project",
    text: "In .kodel/tasks of the project, where they can be committed with it.",
  },
];

export function ProjectSettingsScreen(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [view, setView] = useState<ProjectSettingsView | undefined>(undefined);
  const [draft, setDraft] = useState<SettingsDraft | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let live = true;
    setView(undefined);
    setDraft(undefined);
    setError(undefined);
    setSaved(false);
    api.projectSettings(project).then(
      (v) => {
        if (!live) return;
        setView(v);
        setDraft(draftOf(v.settings));
      },
      (e) => {
        if (live) setError(messageOf(e));
      },
    );
    return () => {
      live = false;
    };
  }, [project]);

  const change = (part: Partial<SettingsDraft>) => {
    if (draft === undefined) return;
    setDraft({ ...draft, ...part });
    setSaved(false);
  };

  const save = async () => {
    if (view === undefined || draft === undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await api.setProjectSettings(project, patchOf(view.settings, draft));
      setView(next);
      setDraft(draftOf(next.settings));
      setSaved(true);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  const problem = draft === undefined ? undefined : draftProblem(draft);
  const changed =
    view !== undefined && draft !== undefined && !sameDraft(draftOf(view.settings), draft);
  const storeMoved =
    view !== undefined && draft !== undefined && draft.store !== view.settings.tasks.store;

  return (
    <div class="ws-view ws-set-place" id="ws-settings" data-project={project}>
      <div class="ws-ap ws-set">
        <div class="ws-ap-top">
          <h1>Settings of {project}</h1>
          <p class="ws-faint">Yours, kept by the node on its machine: not in the repository.</p>
        </div>
        {view === undefined || draft === undefined ? (
          error === undefined ? (
            <p class="ws-faint ws-ap-status">Reading the settings…</p>
          ) : (
            <p class="ws-bad" id="ws-set-error">
              {error}
            </p>
          )
        ) : (
          <form
            class="ws-ap-form"
            id="ws-set-tasks"
            onSubmit={(e) => {
              e.preventDefault();
              if (changed && problem === undefined && !busy) void save();
            }}
          >
            <h2 class="ws-set-h">Tasks</h2>
            <fieldset class="ws-ap-field ws-set-stores">
              <legend class="ws-ap-lbl">Where they are kept</legend>
              {STORES.map((s) => (
                <label key={s.value} class="ws-set-store">
                  <input
                    type="radio"
                    name="store"
                    value={s.value}
                    data-store={s.value}
                    checked={draft.store === s.value}
                    onChange={() => change({ store: s.value })}
                  />
                  <span>
                    <b>{s.title}</b>
                    <span class="ws-faint"> {s.text}</span>
                  </span>
                </label>
              ))}
              <span class="ws-faint" id="ws-set-folder">
                Now in <code>{view.tasks_folder}</code>.
              </span>
              {storeMoved ? (
                <span class="ws-faint" id="ws-set-moved">
                  The tasks already kept in the other place are not moved.
                </span>
              ) : null}
            </fieldset>
            <label class="ws-ap-field">
              <span class="ws-ap-lbl">Adapter</span>
              <select
                id="ws-set-adapter"
                class="ws-ap-input"
                value={draft.adapter}
                onChange={(e) => change({ adapter: (e.target as HTMLSelectElement).value })}
              >
                {[...new Set([...view.adapters, draft.adapter])].map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {draft.adapter === "local" ? (
              <label class="ws-ap-field">
                <span class="ws-ap-lbl">Prefix of the keys</span>
                <input
                  id="ws-set-prefix"
                  class="ws-ap-input"
                  placeholder="TASK"
                  value={draft.prefix}
                  {...PLAIN_TEXT}
                  onInput={(e) =>
                    change({ prefix: (e.target as HTMLInputElement).value.trim().toUpperCase() })
                  }
                />
                <span class="ws-faint">New tasks get keys like {draft.prefix || "TASK"}-7KQ2.</span>
              </label>
            ) : null}
            {problem !== undefined ? <p class="ws-bad">{problem}</p> : null}
            {error !== undefined ? (
              <p class="ws-bad" id="ws-set-error">
                {error}
              </p>
            ) : null}
            <div class="ws-ap-acts">
              <span class="ws-faint" id="ws-set-saved">
                {saved ? "Saved. The node reads them at its next look." : ""}
              </span>
              <button
                type="submit"
                class="ws-btn primary"
                id="ws-set-save"
                disabled={!changed || problem !== undefined || busy}
              >
                {busy ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
