/** @jsxImportSource preact */
/**
 * The settings of a project: the person's, kept by the node under its state base and never in the repository
 * (`GET` and `POST /v1/projects/{id}/settings`, open to a call from the node's own machine only). Today one section,
 * the tasks: where they are kept and the adapter that keeps them.
 */
import type { ProjectSettingsView, TaskStore } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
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
      {view === undefined || draft === undefined ? (
        <div class="ws-set">
          <SettingsHead project={project} />
          {error === undefined ? (
            <p class="ws-faint">Reading the settings…</p>
          ) : (
            <p class="ws-bad" id="ws-set-error">
              {error}
            </p>
          )}
        </div>
      ) : (
        <form
          class="ws-set"
          id="ws-set-tasks"
          onSubmit={(e) => {
            e.preventDefault();
            if (changed && problem === undefined && !busy) void save();
          }}
        >
          <SettingsHead project={project}>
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
          </SettingsHead>
          {error !== undefined ? (
            <p class="ws-bad" id="ws-set-error">
              {error}
            </p>
          ) : null}
          <section class="ws-set-sec">
            <h2 class="ws-set-h">Tasks</h2>
            <Row
              name="Where they are kept"
              tip={STORES.map((s) => `${s.title}: ${s.text}`).join("\n")}
            >
              <fieldset class="ws-seg" aria-label="Where the tasks are kept">
                {STORES.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    data-store={s.value}
                    aria-pressed={draft.store === s.value}
                    title={s.text}
                    onClick={() => change({ store: s.value })}
                  >
                    {s.title}
                  </button>
                ))}
              </fieldset>
              <span class="ws-faint ws-set-note" id="ws-set-folder">
                Now in <code>{view.tasks_folder}</code>
              </span>
              {storeMoved ? (
                <span class="ws-faint ws-set-note" id="ws-set-moved">
                  The tasks already kept in the other place are not moved.
                </span>
              ) : null}
            </Row>
            <Row
              name="Adapter"
              tip="The program that keeps the tasks: local keeps one file per task."
            >
              <Picker
                id="ws-set-adapter"
                label="Adapter"
                value={draft.adapter}
                options={[...new Set([...view.adapters, draft.adapter])].map((name) => ({
                  value: name,
                  label: name,
                }))}
                onChange={(adapter) => change({ adapter })}
              />
            </Row>
            {draft.adapter === "local" ? (
              <Row
                name="Prefix of the keys"
                tip={`New tasks get keys like ${draft.prefix || "TASK"}-7KQ2: 2 to 10 capital letters.`}
              >
                <input
                  id="ws-set-prefix"
                  class="ws-ap-input ws-set-short"
                  placeholder="TASK"
                  aria-label="Prefix of the keys"
                  value={draft.prefix}
                  {...PLAIN_TEXT}
                  onInput={(e) =>
                    change({ prefix: (e.target as HTMLInputElement).value.trim().toUpperCase() })
                  }
                />
                {problem !== undefined ? <span class="ws-bad ws-set-note">{problem}</span> : null}
              </Row>
            ) : null}
          </section>
        </form>
      )}
    </div>
  );
}

function SettingsHead(props: { project: string; children?: ComponentChildren }) {
  return (
    <header class="ws-set-head">
      <div>
        <h1>Settings of {props.project}</h1>
        <p class="ws-faint">Yours, kept by the node on its machine: not in the repository.</p>
      </div>
      {props.children ? <div class="ws-set-acts">{props.children}</div> : null}
    </header>
  );
}

/** One setting: its name and a hint behind (i) on the left, its value on the right. */
function Row(props: { name: string; tip: string; children: ComponentChildren }) {
  return (
    <div class="ws-srow">
      <div class="ws-srow-name">
        <span>{props.name}</span>
        {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the hint opens on focus as well as on hover */}
        <span class="ws-info" tabIndex={0} role="note" aria-label={props.tip} data-tip={props.tip}>
          i
        </span>
      </div>
      <div class="ws-srow-val">{props.children}</div>
    </div>
  );
}
