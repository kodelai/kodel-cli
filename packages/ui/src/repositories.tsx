/** @jsxImportSource preact */
/**
 * The repositories of a project in its settings (TASK-WS, `docs/workspaces.md`, `docs/ui.md`): one card per repository,
 * the checkout the project was added from first, and a form to add one. A project of several repositories gives each
 * run and session a workspace of clones of all of them; adding and taking one out is the person's.
 */
import type { RepositoryView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import { repositoriesLead, repositoryNameOf } from "./repositories-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function RepositoriesSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [list, setList] = useState<RepositoryView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setList(undefined);
    api.repositories(project).then(setList, (e) => setError(messageOf(e)));
  }, [project]);

  const change = async (work: () => Promise<RepositoryView[]>): Promise<string | undefined> => {
    setBusy(true);
    try {
      setList(await work());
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
              onRemove={() => change(() => api.removeRepository(repo.name, project))}
            />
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

function RepositoryCard(props: {
  repo: RepositoryView;
  busy: boolean;
  onRemove(): Promise<string | undefined>;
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
          <dt>Work starts from</dt>
          <dd class="ws-mono">{r.default_branch}</dd>
        </div>
        <div>
          <dt>In a run</dt>
          <dd>{`its folder ${r.name}/ of the workspace`}</dd>
        </div>
      </dl>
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
  onAdd(repo: {
    name: string;
    clone_url: string;
    default_branch: string;
  }): Promise<string | undefined>;
}) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [named, setNamed] = useState(false);
  const [branch, setBranch] = useState("main");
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
          });
          setProblem(failed);
          if (failed === undefined) {
            setUrl("");
            setName("");
            setNamed(false);
            setBranch("main");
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
