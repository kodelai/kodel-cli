/** @jsxImportSource preact */
/**
 * The repositories of a project in its settings (TASK-WS, `docs/workspaces.md`, `docs/ui.md`): one card per repository,
 * the checkout the project was added from first, and a form to add one. A project of several repositories gives each
 * run and session a workspace of clones of all of them; adding and taking one out is the person's.
 */
import type { RepositoryView } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import {
  arrivalText,
  branchProblem,
  repositoriesLead,
  repositoryNameOf,
  syncIntervalProblem,
} from "./repositories-model";
import { InfoTip } from "./settings-frame";
import { Switch } from "./ui";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RepositoriesSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [list, setList] = useState<RepositoryView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // The project shown now: an answer about the one shown before (a late read, a change) is not drawn under this one.
  const shown = useRef(project);
  shown.current = project;
  const listOf = (asked: string) => (v: RepositoryView[]) => {
    if (shown.current === asked) setList(v);
  };

  useEffect(() => {
    setList(undefined);
    setError(undefined);
    api.repositories(project).then(listOf(project), (e) => {
      if (shown.current === project) setError(messageOf(e));
    });
  }, [project]);

  const change = async (work: () => Promise<RepositoryView[]>): Promise<string | undefined> => {
    const asked = project;
    setBusy(true);
    try {
      listOf(asked)(await work());
      return undefined;
    } catch (e) {
      return messageOf(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section class="ws-set-sec" id="ws-set-repositories">
      <div class="ws-src-head">
        <p class="ws-src-lead">{repositoriesLead(list ?? [])}</p>
      </div>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-repositories-error">
          {error}
        </p>
      ) : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the repositories…</p>
      ) : (
        <div class="ws-src-list">
          {list.map((repo) => (
            <RepositoryCard
              key={repo.name}
              repo={repo}
              busy={busy}
              onChange={(c) => change(() => api.updateRepository(repo.name, c, project))}
              onRemove={() => change(() => api.removeRepository(repo.name, project))}
            >
              <RepositorySettings
                project={project}
                repo={repo}
                // Only a project of one repository keeps its checkout: several work in clones the node makes fresh.
                withSync={repo.primary && list.length === 1}
                onSaved={() => api.repositories(project).then(listOf(project), () => undefined)}
              />
            </RepositoryCard>
          ))}
          <AddRepository
            busy={busy}
            taken={list.map((r) => r.name)}
            onAdd={(repo) => change(() => api.addRepository(repo, project))}
          />
        </div>
      )}
    </section>
  );
}

type Arrival = { lazy?: boolean; add?: "ask" | "agent" };

/** Two choices side by side, the one in force pressed; picking the other one calls `pick`. */
function Choice<T extends string | boolean>(props: {
  label: string;
  value: T;
  options: readonly (readonly [T, string])[];
  busy: boolean;
  pick(value: T): void;
}) {
  return (
    <fieldset class="ws-seg" aria-label={props.label}>
      {props.options.map(([value, text]) => (
        <button
          key={String(value)}
          type="button"
          aria-pressed={props.value === value}
          disabled={props.busy}
          onClick={() => {
            if (props.value !== value) props.pick(value);
          }}
        >
          {text}
        </button>
      ))}
    </fieldset>
  );
}

const WHEN: readonly (readonly [boolean, string])[] = [
  [false, "When a workspace is made"],
  [true, "Only when it is needed"],
];
const WHO: readonly (readonly ["ask" | "agent", string])[] = [
  ["ask", "You"],
  ["agent", "The run's agent"],
];

function RepositoryCard(props: {
  repo: RepositoryView;
  busy: boolean;
  onChange(change: Arrival): Promise<string | undefined>;
  onRemove(): Promise<string | undefined>;
  children?: ComponentChildren;
}) {
  const r = props.repo;
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  return (
    <article class="ws-src-card" data-repository={r.name}>
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>{r.name}</b>
          <span class="ws-src-origin ws-mono">
            {r.clone_url ?? "no clone URL: the checkout's own folder"}
          </span>
        </div>
        <span class={`ws-src-badge t-ok`} data-badge={r.primary ? "checkout" : "clone"}>
          <span class="ws-src-dot" />
          {r.primary ? "Checkout" : "Added"}
        </span>
      </div>
      <dl class="ws-src-dl">
        <div>
          <dt>In a run</dt>
          <dd>{`its folder ${r.name}/ of the workspace`}</dd>
        </div>
        {r.primary ? null : (
          <>
            <div>
              <dt>Cloned</dt>
              <dd>
                <Choice
                  label={`When ${r.name} is cloned into a workspace`}
                  value={r.lazy === true}
                  options={WHEN}
                  busy={props.busy}
                  pick={async (lazy) => setProblem(await props.onChange({ lazy }))}
                />
              </dd>
            </div>
            <div>
              <dt>Added later by</dt>
              <dd>
                <Choice
                  label={`Who adds ${r.name} to a workspace that lacks it`}
                  value={r.add ?? "ask"}
                  options={WHO}
                  busy={props.busy}
                  pick={async (add) => setProblem(await props.onChange({ add }))}
                />
              </dd>
            </div>
          </>
        )}
      </dl>
      {r.primary ? null : <p class="ws-src-why">{arrivalText(r)}</p>}
      {props.children}
      {problem !== undefined ? (
        <div class="ws-src-notice t-bad">
          <span>{problem}</span>
        </div>
      ) : null}
      {r.primary ? (
        <p class="ws-src-why">The checkout the project was added from stays.</p>
      ) : asking ? (
        <div class="ws-src-review" data-confirm="remove">
          <p class="ws-wsp-say">
            New runs and sessions will not have {r.name}. Its clones in the workspaces that exist
            stay until those are removed.
          </p>
          <div class="ws-src-acts">
            <button
              type="button"
              class="ws-btn danger"
              disabled={props.busy}
              onClick={async () => {
                setProblem(await props.onRemove());
                setAsking(false);
              }}
            >
              Take it out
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
          <button
            type="button"
            class="ws-btn quiet"
            disabled={props.busy}
            onClick={() => setAsking(true)}
          >
            Take out…
          </button>
        </div>
      )}
    </article>
  );
}

function AddRepository(props: {
  busy: boolean;
  taken: string[];
  onAdd(
    repo: {
      name: string;
      clone_url: string;
      default_branch: string;
    } & Arrival,
  ): Promise<string | undefined>;
}) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [named, setNamed] = useState(false);
  const [branch, setBranch] = useState("main");
  const [lazy, setLazy] = useState(false);
  const [add, setAdd] = useState<"ask" | "agent">("ask");
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const shownName = named ? name : repositoryNameOf(url);
  const why =
    url.trim() === ""
      ? "Paste the address of the repository first."
      : shownName === ""
        ? "Give it a name."
        : props.taken.includes(shownName)
          ? `The project has a repository ${shownName} already: give this one another name.`
          : undefined;
  return (
    <article class="ws-src-card ws-src-add" id="ws-repository-add">
      <div class="ws-src-top">
        <div class="ws-src-name">
          <b>Add a repository</b>
          <span class="ws-src-origin">
            Its runs then work in clones of every repository of the project.
          </span>
        </div>
      </div>
      <form
        class="ws-src-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (why !== undefined) return;
          const failed = await props.onAdd({
            name: shownName,
            clone_url: url.trim(),
            default_branch: branch.trim() || "main",
            ...(lazy ? { lazy } : {}),
            ...(add === "agent" ? { add } : {}),
          });
          setProblem(failed);
          if (failed === undefined) {
            setUrl("");
            setName("");
            setNamed(false);
            setBranch("main");
            setLazy(false);
            setAdd("ask");
          }
        }}
      >
        <div class="ws-src-field">
          <div class="ws-src-label">
            <span>Address</span>
          </div>
          <div class="ws-src-ctl">
            <input
              {...PLAIN_TEXT}
              class="ws-ap-input ws-src-input ws-mono"
              aria-label="Address of the repository"
              placeholder="git@github.com:acme/api.git"
              value={url}
              disabled={props.busy}
              onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>
        <div class="ws-src-field">
          <div class="ws-src-label">
            <span>Name</span>
          </div>
          <div class="ws-src-ctl">
            <input
              {...PLAIN_TEXT}
              class="ws-ap-input ws-src-input ws-mono"
              aria-label="Name of the repository in the project"
              value={shownName}
              disabled={props.busy}
              onInput={(e) => {
                setNamed(true);
                setName((e.target as HTMLInputElement).value);
              }}
            />
          </div>
        </div>
        <div class="ws-src-field">
          <div class="ws-src-label">
            <span>Work starts from</span>
          </div>
          <div class="ws-src-ctl">
            <input
              {...PLAIN_TEXT}
              class="ws-ap-input ws-src-input ws-mono"
              aria-label="The branch the work starts from"
              value={branch}
              disabled={props.busy}
              onInput={(e) => setBranch((e.target as HTMLInputElement).value)}
            />
          </div>
        </div>
        <div class="ws-src-field">
          <div class="ws-src-label">
            <span>Cloned</span>
          </div>
          <div class="ws-src-ctl">
            <Choice
              label="When the repository is cloned into a workspace"
              value={lazy}
              options={WHEN}
              busy={props.busy}
              pick={(v) => setLazy(v)}
            />
          </div>
        </div>
        <div class="ws-src-field">
          <div class="ws-src-label">
            <span>Added later by</span>
          </div>
          <div class="ws-src-ctl">
            <Choice
              label="Who adds the repository to a workspace that lacks it"
              value={add}
              options={WHO}
              busy={props.busy}
              pick={(v) => setAdd(v)}
            />
          </div>
        </div>
        {problem !== undefined ? (
          <div class="ws-src-notice t-bad">
            <span>{problem}</span>
          </div>
        ) : null}
        <div class="ws-src-acts">
          <button
            type="submit"
            class="ws-btn primary"
            disabled={props.busy || why !== undefined}
            title={why}
          >
            Add the repository
          </button>
          {why !== undefined ? <span class="ws-src-why">{why}</span> : null}
        </div>
      </form>
    </article>
  );
}

/**
 * What the person sets of one repository, with one Save: the branch work starts from (the catalog's `default_branch`),
 * and for the checkout of a project of one repository whether the node keeps it up to date with origin, and how often
 * (`sync`, `docs/workspaces.md`). An older node that has no `sync` in its answer shows the branch alone.
 */
function RepositorySettings(props: {
  project: string;
  repo: RepositoryView;
  withSync: boolean;
  onSaved(): void;
}) {
  const api = useClient();
  const { repo } = props;
  const [savedSync, setSavedSync] = useState<{ enabled: boolean; interval_s: number }>();
  const [branch, setBranch] = useState(repo.default_branch);
  const [enabled, setEnabled] = useState(false);
  const [interval, setInterval] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [done, setDone] = useState(false);

  const takeSync = (sync: { enabled: boolean; interval_s: number } | undefined) => {
    setSavedSync(sync);
    if (sync === undefined) return;
    setEnabled(sync.enabled);
    setInterval(String(sync.interval_s));
  };
  useEffect(() => setBranch(repo.default_branch), [repo.default_branch]);
  useEffect(() => {
    if (!props.withSync) return;
    api.projectSettings(props.project).then(
      (view) => takeSync(view.settings.sync),
      (e) => setError(messageOf(e)),
    );
  }, [props.project, props.withSync]);

  const sync = props.withSync ? savedSync : undefined;
  const branchChanged = branch.trim() !== repo.default_branch;
  const syncChanged =
    sync !== undefined &&
    (enabled !== sync.enabled || (enabled && interval.trim() !== String(sync.interval_s)));
  const changed = branchChanged || syncChanged;
  const problem =
    branchProblem(branch) ??
    (sync !== undefined && enabled ? syncIntervalProblem(interval) : undefined);
  const touched = () => setDone(false);
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const view = await api.setProjectSettings(props.project, {
        ...(branchChanged
          ? { repositories: [{ name: repo.name, default_branch: branch.trim() }] }
          : {}),
        ...(syncChanged
          ? { sync: enabled ? { enabled, interval_s: Number(interval.trim()) } : { enabled } }
          : {}),
      });
      if (props.withSync) takeSync(view.settings.sync);
      setDone(true);
      if (branchChanged) props.onSaved();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="ws-sync" id={`ws-repo-settings-${repo.name}`}>
      <div class="ws-srow">
        <div class="ws-srow-name">
          <span>Work starts from</span>
          <InfoTip tip="The branch new runs and sessions start from, as origin has it, and that their pull requests go back into." />
        </div>
        <div class="ws-srow-val">
          <input
            id={`ws-repo-branch-${repo.name}`}
            class="ws-ap-input ws-mono"
            aria-label="Work starts from"
            value={branch}
            {...PLAIN_TEXT}
            onInput={(e) => {
              setBranch((e.target as HTMLInputElement).value);
              touched();
            }}
          />
        </div>
      </div>
      {sync !== undefined ? (
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Keep up to date with origin</span>
            <InfoTip
              tip={`The node fetches ${repo.default_branch} and moves the checkout forward to it, when the checkout is on ${repo.default_branch} and has no changes of its own. It never switches a branch or overwrites a change. Runs start from origin/${repo.default_branch} either way.`}
            />
          </div>
          <div class="ws-srow-val">
            <Switch
              id="ws-sync-enabled"
              label="Keep up to date with origin"
              checked={enabled}
              onChange={(v) => {
                setEnabled(v);
                touched();
              }}
            />
          </div>
        </div>
      ) : null}
      {sync !== undefined && enabled ? (
        <div class="ws-srow">
          <div class="ws-srow-name">
            <span>Check every (seconds)</span>
            <InfoTip tip="How often the node looks at origin: from 10 seconds to a day." />
          </div>
          <div class="ws-srow-val">
            <input
              id="ws-sync-interval"
              class="ws-ap-input ws-set-short"
              inputMode="numeric"
              aria-label="Check every (seconds)"
              value={interval}
              {...PLAIN_TEXT}
              onInput={(e) => {
                setInterval((e.target as HTMLInputElement).value);
                touched();
              }}
            />
          </div>
        </div>
      ) : null}
      {problem !== undefined ? (
        <p class="ws-bad ws-set-note" id={`ws-repo-problem-${repo.name}`}>
          {problem}
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad ws-set-note">{error}</p> : null}
      <div class="ws-src-acts">
        <span class="ws-faint">{done ? "Saved." : changed ? "Not saved yet" : ""}</span>
        <button
          type="button"
          class="ws-btn primary"
          id={`ws-repo-save-${repo.name}`}
          disabled={!changed || problem !== undefined || busy}
          title={!changed ? "Nothing changed" : (problem ?? "")}
          onClick={() => void save()}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
