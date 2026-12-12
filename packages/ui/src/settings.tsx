/** @jsxImportSource preact */
/**
 * The settings of a project: the person's, kept by the node under its state base and never in the repository
 * (`GET` and `POST /v1/projects/{id}/settings`, open to a call from the node's own machine only): the tasks (where
 * they are kept, their sources and where a new one goes) and the limits of the project's agents at the host.
 */
import type { PipelineStore, ProjectSettingsView, TaskStore } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { ProjectConnectorsSection } from "./connectors";
import { useClient } from "./context";
import { Picker } from "./picker";
import { PluginsSection } from "./plugins";
import { PLAIN_TEXT } from "./prompt";
import { RepositoriesSection } from "./repositories";
import { SecretsSection } from "./secrets";
import { InfoTip, SectionHead, SettingsFrame } from "./settings-frame";
import { FORM_SECTIONS, PROJECT_SECTIONS, type ProjectSection } from "./settings-menu";
import {
  agentsProblem,
  draftOf,
  draftProblem,
  patchOf,
  pipelinesLeft,
  type SettingsDraft,
  sameDraft,
} from "./settings-model";
import { WorkspacesSection } from "./workspaces";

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

const PIPELINE_STORES: { value: PipelineStore; title: string; text: string }[] = [
  {
    value: "home",
    title: "On this machine",
    text: "Kept by the node with the project's settings. Saving needs no commit; the node keeps every version.",
  },
  {
    value: "project",
    title: "In the project",
    text: "In .kodel/pipelines of the repository, where they are committed with the code.",
  },
];

/** The limits of the project's agents (`docs/serve.md`, "The limits"). */
const LIMITS: { field: "max" | "maxRuns" | "maxParallel"; name: string; tip: string }[] = [
  {
    field: "max",
    name: "At work at once",
    tip: "The most agents of this project at work at once, sessions started by hand included. Empty: only the machine's limit (max_agents of the node).",
  },
  {
    field: "maxRuns",
    name: "Open runs",
    tip: "Runs of this project that have an agent, waiting at a gate too: how many reviews may pile up.",
  },
  {
    field: "maxParallel",
    name: "Steps of a fork",
    tip: "Steps of one fork that the subagents of one session work at once.",
  },
];

export function ProjectSettingsScreen(props: {
  project: string;
  section: ProjectSection;
  projects: string[];
}) {
  const api = useClient();
  const { project, section } = props;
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
  const left =
    view === undefined || draft === undefined
      ? undefined
      : pipelinesLeft(view, view.settings.pipelines?.store, draft.pipelines);
  const changed =
    view !== undefined && draft !== undefined && !sameDraft(draftOf(view.settings), draft);
  const storeMoved =
    view !== undefined && draft !== undefined && draft.store !== view.settings.tasks.store;

  const form = FORM_SECTIONS.has(section);
  const lead: Record<ProjectSection, string> = {
    tasks: "Where the project's tasks are kept and what their keys look like.",
    sources: "",
    pipelines: "Where the project's pipelines are kept.",
    agents: "How many agents of this project work at once.",
    repositories: "",
    workspaces: "",
    secrets: "",
    connectors: "",
    remove: "",
  };
  const title = PROJECT_SECTIONS.find((x) => x.id === section)?.label ?? "";

  return (
    <SettingsFrame scope="project" project={project} projects={props.projects} section={section}>
      <div id="ws-settings" data-project={project} data-section={section}>
        {!form ? null : view === undefined || draft === undefined ? (
          <>
            <SectionHead title={title} lead={lead[section]} />
            {error === undefined ? (
              <p class="ws-faint">Reading the settings…</p>
            ) : (
              <p class="ws-bad" id="ws-set-error">
                {error}
              </p>
            )}
          </>
        ) : (
          <form
            id="ws-set-tasks"
            onSubmit={(e) => {
              e.preventDefault();
              if (changed && problem === undefined && !busy) void save();
            }}
          >
            <SectionHead title={title} lead={lead[section]}>
              <span class="ws-faint" id="ws-set-saved">
                {saved ? "Saved." : changed ? "Not saved yet" : ""}
              </span>
              <button
                type="submit"
                class="ws-btn primary"
                id="ws-set-save"
                disabled={!changed || problem !== undefined || busy}
                title={!changed ? "Nothing changed" : (problem ?? "")}
              >
                {busy ? "Saving…" : "Save"}
              </button>
            </SectionHead>
            {error !== undefined ? (
              <p class="ws-bad" id="ws-set-error">
                {error}
              </p>
            ) : null}
            {section === "pipelines" ? (
              <section class="ws-set-sec" id="ws-set-pipelines">
                <Row
                  name="Where they are kept"
                  tip={PIPELINE_STORES.map((s) => `${s.title}: ${s.text}`).join("\n")}
                >
                  <fieldset class="ws-seg" aria-label="Where the pipelines are kept">
                    {PIPELINE_STORES.map((s) => (
                      <button
                        key={s.value}
                        type="button"
                        data-pipelines={s.value}
                        aria-pressed={draft.pipelines === s.value}
                        title={s.text}
                        onClick={() => change({ pipelines: s.value })}
                      >
                        {s.title}
                      </button>
                    ))}
                  </fieldset>
                  {view.pipelines ? (
                    <span class="ws-faint ws-set-note" id="ws-set-pipelines-folder">
                      Now in <code>{view.pipelines.folder}</code>
                      {view.settings.pipelines?.chosen === false
                        ? " · found there, not chosen yet"
                        : ""}
                    </span>
                  ) : null}
                  {left === undefined ? null : left.canBring ? (
                    <label class="ws-set-files" id="ws-set-pipelines-bring">
                      <input
                        type="checkbox"
                        checked={draft.bringPipelines}
                        onChange={(e) =>
                          change({ bringPipelines: (e.target as HTMLInputElement).checked })
                        }
                      />
                      <span>
                        Bring {left.names.join(", ")} over: the node copies{" "}
                        {left.names.length === 1 ? "it" : "them"} to the new place when you save
                        {draft.pipelines === "project"
                          ? ", in the working copy, left for you to commit"
                          : ""}
                        . The files where they are now stay.
                      </span>
                    </label>
                  ) : (
                    <span class="ws-faint ws-set-note" id="ws-set-pipelines-moved">
                      {left.names.join(", ")} stay where they are and are not used from there: the
                      new place has pipelines of its own.
                    </span>
                  )}
                </Row>
              </section>
            ) : null}
            {section === "tasks" ? (
              <section class="ws-set-sec">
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
                  name="Prefix of the keys"
                  tip={`New local tasks get keys like ${draft.prefix || "TASK"}-7KQ2: 2 to 10 capital letters.`}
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
                  {problem !== undefined && problem !== agentsProblem(draft) ? (
                    <span class="ws-bad ws-set-note">{problem}</span>
                  ) : null}
                </Row>
                {view.settings.tasks.sources.length > 1 ? (
                  <Row
                    name="New tasks go to"
                    tip="The source a new task is created in when it names none: the agent's task_create and New task."
                  >
                    <Picker
                      id="ws-set-default-create"
                      label="New tasks go to"
                      value={draft.defaultCreate}
                      options={view.settings.tasks.sources
                        .filter((source) => source.create !== "off")
                        .map((source) => ({ value: source.name, label: source.name }))}
                      onChange={(defaultCreate) => change({ defaultCreate })}
                    />
                  </Row>
                ) : null}
              </section>
            ) : null}
            {section === "agents" ? (
              <section class="ws-set-sec" id="ws-set-agents">
                {LIMITS.map((limit) => (
                  <Row key={limit.field} name={limit.name} tip={limit.tip}>
                    <input
                      id={`ws-set-${limit.field}`}
                      class="ws-ap-input ws-set-short"
                      inputMode="numeric"
                      placeholder={limit.field === "max" ? "none" : ""}
                      aria-label={limit.name}
                      value={draft[limit.field]}
                      {...PLAIN_TEXT}
                      onInput={(e) =>
                        change({ [limit.field]: (e.target as HTMLInputElement).value.trim() })
                      }
                    />
                  </Row>
                ))}
                {agentsProblem(draft) !== undefined ? (
                  <p class="ws-bad ws-set-note" id="ws-set-agents-problem">
                    {agentsProblem(draft)}
                  </p>
                ) : null}
              </section>
            ) : null}
          </form>
        )}
        {section === "sources" ? <PluginsSection project={project} /> : null}
        {section === "secrets" ? <SecretsSection project={project} /> : null}
        {section === "repositories" ? <RepositoriesSection project={project} /> : null}
        {section === "workspaces" ? <WorkspacesSection project={project} /> : null}
        {section === "connectors" ? <ProjectConnectorsSection project={project} /> : null}
        {section === "remove" ? (
          <RemoveSection
            project={project}
            {...(view === undefined ? {} : { folder: view.folder })}
          />
        ) : null}
      </div>
    </SettingsFrame>
  );
}

/**
 * Takes the project off the node (`DELETE /v1/projects/{id}`, as `kodel project rm`): asked once more in place, since
 * the API asks nothing. The folder, its git and its history stay on the node's disk; agents at work go on. With the
 * box ticked (`?files=1`) the node also deletes the folder and the worktrees of its runs, and refuses, removing
 * nothing, when an agent is at work or the folder is not one it deletes; its reason is shown as it gives it.
 */
function RemoveSection(props: { project: string; folder?: string }) {
  const api = useClient();
  const [asking, setAsking] = useState(false);
  const [files, setFiles] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const remove = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await api.removeProject(props.project, files ? { files: true } : {});
      location.hash = "#/";
    } catch (e) {
      setError(messageOf(e));
      setBusy(false);
    }
  };
  return (
    <section class="ws-set-sec ws-set-remove" id="ws-set-remove">
      <h2 class="ws-set-h">Remove from the node</h2>
      {asking ? (
        <div class={files ? "ws-set-confirm files" : "ws-set-confirm"}>
          {files ? (
            <p id="ws-set-remove-text">
              Remove <b>{props.project}</b> from this node and delete its files?{" "}
              {props.folder === undefined ? (
                "Its folder"
              ) : (
                <>
                  The folder <code class="ws-set-path">{props.folder}</code>
                </>
              )}
              , its git and the worktrees of its runs are deleted from the node's disk and can't be
              restored. The node refuses while an agent of the project is at work.
            </p>
          ) : (
            <p id="ws-set-remove-text">
              Remove <b>{props.project}</b> from this node? The node stops working on it. Its
              folder, git and history stay on the node's disk, and agents at work go on; you can add
              the folder again later.
            </p>
          )}
          <label class="ws-set-files">
            <input
              type="checkbox"
              id="ws-set-remove-files"
              checked={files}
              disabled={busy}
              onChange={(e) => setFiles((e.target as HTMLInputElement).checked)}
            />
            <span>
              Also delete the folder from the node's disk
              {props.folder === undefined ? null : (
                <span class="ws-faint">
                  {" "}
                  <code class="ws-set-path">{props.folder}</code>
                </span>
              )}
            </span>
          </label>
          <div class="ws-set-acts">
            <button
              type="button"
              class="ws-btn"
              id="ws-set-remove-cancel"
              disabled={busy}
              onClick={() => {
                setAsking(false);
                setFiles(false);
                setError(undefined);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              class={files ? "ws-btn danger solid" : "ws-btn danger"}
              id="ws-set-remove-confirm"
              disabled={busy}
              onClick={() => void remove()}
            >
              {busy
                ? files
                  ? "Removing and deleting…"
                  : "Removing…"
                : files
                  ? "Remove and delete files"
                  : "Remove"}
            </button>
          </div>
        </div>
      ) : (
        <div class="ws-set-remove-row">
          <p class="ws-faint">
            The node stops serving the project. Nothing is deleted unless you ask.
          </p>
          <button
            type="button"
            class="ws-btn danger"
            id="ws-set-remove"
            onClick={() => setAsking(true)}
          >
            Remove…
          </button>
        </div>
      )}
      {error !== undefined ? (
        <p class="ws-bad" id="ws-set-remove-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** One setting: its name and a hint behind (i) on the left, its value on the right. */
function Row(props: { name: string; tip: string; children: ComponentChildren }) {
  return (
    <div class="ws-srow">
      <div class="ws-srow-name">
        <span>{props.name}</span>
        <InfoTip tip={props.tip} />
      </div>
      <div class="ws-srow-val">{props.children}</div>
    </div>
  );
}
