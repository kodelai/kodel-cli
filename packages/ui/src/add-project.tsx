/** @jsxImportSource preact */
/**
 * Adding a project to the node: open a folder of the node's machine, or clone a repository into one. The node checks
 * the folder (`POST /v1/projects/check`), clones it (`POST /v1/projects/clone`, with a token for a private
 * repository, or with the node's own GitHub sign-in) and adds it (`POST /v1/projects`); a paired device may do so on
 * a node on another machine too (TASK-PSBC, `docs/web.md`).
 */
import {
  folderFor,
  type GitHubRepo,
  type GitHubView,
  type NodeSettingsView,
  type ProjectCheck,
  type ProjectView,
  repositoryName,
  splitFolder,
  sshAsHttps,
  tokenSecretName,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { filterRepos, preparationOf } from "./add-project-model";
import { useClient, usePlatform } from "./context";
import { GitHubSignIn, useGitHubSignIn } from "./github-sign-in";
import { Icon } from "./icons";
import { PLAIN_TEXT } from "./prompt";

type Mode = "choose" | "folder" | "clone";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A path field with the platform's folder chooser beside it, where the platform has one. */
function FolderField(props: {
  id: string;
  label: string;
  value: string;
  onInput: (path: string) => void;
  /** Called with the folder the chooser gave. */
  onPicked?: (path: string) => void;
  title: string;
  disabled?: boolean;
  /** What the empty field shows. */
  placeholder?: string;
}) {
  const platform = usePlatform();
  // The chooser shows this computer's folders: of no use for a node on another machine.
  const pick = platform.remoteNode === undefined ? platform.pickFolder : undefined;
  return (
    <label class="ws-ap-field">
      <span class="ws-ap-lbl">{props.label}</span>
      <span class="ws-ap-row">
        <input
          {...PLAIN_TEXT}
          id={props.id}
          class="ws-ap-input ws-mono"
          type="text"
          spellcheck={false}
          autocomplete="off"
          placeholder={props.placeholder ?? "/Users/me/code/my-app"}
          value={props.value}
          disabled={props.disabled}
          onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
        />
        {pick ? (
          <button
            type="button"
            class="ws-btn"
            disabled={props.disabled}
            onClick={() => {
              void pick(props.title).then((path) => {
                if (path === undefined) return;
                props.onInput(path);
                props.onPicked?.(path);
              });
            }}
          >
            Choose…
          </button>
        ) : null}
      </span>
    </label>
  );
}

/** What the check of a folder said, and what adding it will do. */
function CheckView(props: { check: ProjectCheck }) {
  const { check } = props;
  if (check.problem !== undefined) return <p class="ws-bad">{check.problem}</p>;
  const steps = preparationOf(check);
  return (
    <div class="ws-ap-check" id="ws-ap-check">
      {check.registered !== undefined ? (
        <p>
          Already on the node as <b>{check.registered}</b>.
        </p>
      ) : (
        <p>
          {check.kodel ? "A Kodel project" : check.git ? "A git repository" : "A folder"} at{" "}
          <code>{check.root ?? check.path}</code>.
        </p>
      )}
      {check.kodel ? (
        <p class="ws-faint">
          {check.pipelines.length === 0
            ? "No pipeline yet."
            : `Pipelines: ${check.pipelines.join(", ")}.`}
        </p>
      ) : null}
      {steps.length > 0 && check.registered === undefined ? (
        <p class="ws-faint">Adding it will {steps.join(" and ")}.</p>
      ) : null}
    </div>
  );
}

/**
 * The screen of adding a project. `onAdded` gets the id the node registered it under; the node answers the add once
 * it has opened the project (or could not, or after about 15 seconds while it still opens it).
 */
type AddProjectProps = { onAdded?: (id: string) => void };

/** What the project keeps of the token a clone used: its value, or a link to the node's GitHub sign-in. */
type CloneSecret = { name: string; value: string } | { name: string; from: "github" };

/** A project added whose clone token could not be kept as its secret: why, and what the person does instead. */
type Unkept = { id: string; secret: string; why: string };

export function AddProject(props: AddProjectProps) {
  const api = useClient();
  const platform = usePlatform();
  const addRemoteNode = platform.addRemoteNode;
  const remote = platform.remoteNode;
  const [mode, setMode] = useState<Mode>("choose");
  const [path, setPath] = useState("");
  const [check, setCheck] = useState<ProjectCheck | undefined>(undefined);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [unkept, setUnkept] = useState<Unkept | undefined>(undefined);

  const opened = (id: string) => {
    if (props.onAdded) props.onAdded(id);
    else location.hash = "#/";
  };

  const reset = (to: Mode) => {
    setMode(to);
    setError(undefined);
    setCheck(undefined);
  };

  const runCheck = async (folder: string) => {
    if (folder.trim() === "") return;
    setBusy("Checking the folder…");
    setError(undefined);
    try {
      setCheck(await api.checkProject(folder.trim()));
    } catch (e) {
      setCheck(undefined);
      setError(messageOf(e));
    } finally {
      setBusy(undefined);
    }
  };

  const add = async (folder: string, secret?: CloneSecret) => {
    setBusy("Adding the project… the node opens it");
    setError(undefined);
    setUnkept(undefined);
    let added: Awaited<ReturnType<typeof api.addProject>>;
    try {
      added = await api.addProject(folder);
    } catch (e) {
      setError(messageOf(e));
      setBusy(undefined);
      return;
    }
    const { project, status } = added;
    // The token of the clone is the project's secret from here, given to its agents (TASK-PSBC). The node answered
    // the add once the project was open, so the secret follows at once; a project not open keeps no secret yet.
    if (secret !== undefined) {
      if (status !== "served") {
        setBusy(undefined);
        setUnkept({
          id: project.id,
          secret: secret.name,
          why:
            status === "error"
              ? `the node cannot open the project: ${project.reason ?? "it is in error"}`
              : "the node is still opening the project",
        });
        return;
      }
      setBusy(`Keeping ${secret.name} as a secret of ${project.id}…`);
      try {
        await api.setSecret(project.id, { ...secret, agents: true });
      } catch (e) {
        setBusy(undefined);
        setUnkept({ id: project.id, secret: secret.name, why: messageOf(e) });
        return;
      }
    }
    setBusy(`Opening ${project.id}…`);
    opened(project.id);
  };

  const cloneAndAdd = async (input: {
    url: string;
    folder: string;
    token?: string;
    github?: boolean;
  }) => {
    setBusy("Cloning the repository… (up to two minutes)");
    setError(undefined);
    const { parent, name } = splitFolder(input.folder);
    let cloned: { path: string; secret?: string };
    try {
      cloned = await api.cloneProject({
        url: input.url,
        path: parent,
        ...(name === "" ? {} : { name }),
        ...(input.token === undefined ? {} : { token: input.token }),
        ...(input.github === true ? { github: true } : {}),
      });
    } catch (e) {
      setError(messageOf(e));
      setBusy(undefined);
      return;
    }
    setPath(cloned.path);
    const secret: CloneSecret | undefined =
      cloned.secret === undefined
        ? undefined
        : input.github === true
          ? { name: cloned.secret, from: "github" }
          : input.token === undefined
            ? undefined
            : { name: cloned.secret, value: input.token };
    await add(cloned.path, secret);
  };

  return (
    <div
      class="ws-ap"
      id="ws-add-project"
      data-mode={mode}
      data-choices={mode === "choose" && addRemoteNode ? 3 : 2}
      {...(remote === undefined ? {} : { "data-remote": "true" })}
    >
      <div class="ws-ap-top">
        <h1>
          {mode === "clone"
            ? "Clone a repository"
            : mode === "folder"
              ? "Open a folder"
              : "Add a project"}
        </h1>
        <p class="ws-faint">
          {mode === "clone"
            ? `The node clones it with git on ${remote === undefined ? "this machine" : remote}, then adds the folder.`
            : mode === "folder"
              ? "Choose the folder of the project: the node checks it before it adds it."
              : "Kodel works in a git repository on the node's machine."}
        </p>
      </div>
      {mode === "choose" ? (
        <div class="ws-ap-choices">
          <button
            type="button"
            class="ws-ap-choice"
            id="ws-ap-open"
            onClick={() => reset("folder")}
          >
            <span class="ws-ap-icon">
              <Icon name="folder" />
            </span>
            <b>Open a folder</b>
            <span class="ws-faint">
              {remote === undefined
                ? "A project on this computer. An empty folder is set up as a new one."
                : "A folder on the node's machine. An empty folder is set up as a new one."}
            </span>
          </button>
          <button
            type="button"
            class="ws-ap-choice"
            id="ws-ap-clone"
            onClick={() => reset("clone")}
          >
            <span class="ws-ap-icon">
              <Icon name="branch" />
            </span>
            <b>Clone a repository</b>
            <span class="ws-faint">
              From GitHub, GitLab or any git host, into a folder on the node's machine.
            </span>
          </button>
          {addRemoteNode ? (
            <button
              type="button"
              class="ws-ap-choice"
              id="ws-ap-remote"
              onClick={() => addRemoteNode()}
            >
              <span class="ws-ap-icon">
                <Icon name="server" />
              </span>
              <b>Connect a remote node</b>
              <span class="ws-faint">
                Projects on a server or another computer, with a pairing code from it.
              </span>
            </button>
          ) : null}
        </div>
      ) : mode === "folder" ? (
        <form
          class="ws-ap-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              check !== undefined &&
              check.problem === undefined &&
              check.registered === undefined
            )
              void add(check.root ?? check.path);
            else void runCheck(path);
          }}
        >
          <FolderField
            id="ws-ap-path"
            label="Folder"
            value={path}
            title="Choose the project folder"
            disabled={busy !== undefined}
            onInput={(p) => {
              setPath(p);
              setCheck(undefined);
            }}
            onPicked={(p) => void runCheck(p)}
          />
          {check !== undefined ? <CheckView check={check} /> : null}
          <div class="ws-ap-acts">
            <button type="button" class="ws-btn" onClick={() => reset("choose")}>
              Back
            </button>
            {check === undefined ? (
              <button
                type="submit"
                class="ws-btn primary"
                disabled={busy !== undefined || path.trim() === ""}
              >
                Check
              </button>
            ) : (
              <button
                type="submit"
                class="ws-btn primary"
                id="ws-ap-add"
                disabled={
                  busy !== undefined ||
                  check.problem !== undefined ||
                  check.registered !== undefined
                }
              >
                Add project
              </button>
            )}
          </div>
        </form>
      ) : (
        <CloneForm
          busy={busy !== undefined}
          onBack={() => reset("choose")}
          onClone={(input) => void cloneAndAdd(input)}
        />
      )}
      {busy !== undefined ? <p class="ws-faint ws-ap-status">{busy}</p> : null}
      {unkept !== undefined ? (
        <div class="ws-ap-status" id="ws-ap-unkept" data-project={unkept.id}>
          <p class="ws-bad">
            {unkept.id} is added, but {unkept.secret} was not kept as its secret: {unkept.why}.
          </p>
          <p class="ws-faint">
            Once the project is open, add {unkept.secret} in Project → Secrets so its agents can
            reach the repository.
          </p>
          <div class="ws-ap-acts">
            <button
              type="button"
              class="ws-btn primary"
              id="ws-ap-unkept-go"
              onClick={() => opened(unkept.id)}
            >
              Go to {unkept.id}
            </button>
          </div>
        </div>
      ) : null}
      {error !== undefined ? (
        <p class="ws-bad ws-ap-status" id="ws-ap-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

type Source = "github" | "address";

/**
 * The form of a clone: a repository of the node's GitHub account, or any address with a token. The GitHub tab is the
 * first where the node can sign in to GitHub; until it has, the tab signs it in in place, and the repositories come
 * when it is done. The folder is the node's projects folder and the repository's name, until the person changes it.
 */
function CloneForm(props: {
  busy: boolean;
  onBack: () => void;
  onClone: (input: { url: string; folder: string; token?: string; github?: boolean }) => void;
}) {
  const api = useClient();
  const [settings, setSettings] = useState<NodeSettingsView | undefined>(undefined);
  const [source, setSource] = useState<Source>("address");
  const [url, setUrl] = useState("");
  const [folder, setFolder] = useState("");
  const [folderTouched, setFolderTouched] = useState(false);
  const [token, setToken] = useState("");
  const [repos, setRepos] = useState<GitHubRepo[] | undefined>(undefined);
  const [reposError, setReposError] = useState<string | undefined>(undefined);
  const [query, setQuery] = useState("");
  // Which tab comes first is the node's to say: until it has, no tab is drawn, so the address form never shows for a
  // moment before the GitHub one.
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let live = true;
    api.nodeSettings().then(
      (s) => {
        if (!live) return;
        setSettings(s);
        if (s.github.available) setSource("github");
        setLoaded(true);
      },
      // An older node has no settings: the folder is typed in full.
      () => live && setLoaded(true),
    );
    return () => {
      live = false;
    };
  }, []);

  const connected = settings?.github.connected === true;
  // An older node has no settings, and so no GitHub: only the address is asked for.
  const offerGitHub = settings !== undefined;
  const github: GitHubView = settings?.github ?? { available: false, connected: false };
  const signIn = useGitHubSignIn(github, (g) => setSettings((s) => (s ? { ...s, github: g } : s)));
  useEffect(() => {
    if (!connected || source !== "github" || repos !== undefined) return;
    let live = true;
    api.githubRepos().then(
      (r) => live && setRepos(r),
      (e) => live && setReposError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, [connected, source]);

  // The folder follows the repository until the person types one of their own.
  useEffect(() => {
    if (folderTouched) return;
    const name = repositoryName(url);
    setFolder(
      name === "" || settings === undefined ? "" : folderFor(settings.projects_folder, name),
    );
  }, [url, settings, folderTouched]);

  const switchTo = (to: Source) => {
    setSource(to);
    setUrl("");
    setToken("");
    setFolderTouched(false);
  };

  const fromGitHub = source === "github" && offerGitHub;
  const pickRepo = fromGitHub && connected;
  const typedToken = fromGitHub ? "" : token.trim();
  const overHttps = typedToken === "" ? undefined : sshAsHttps(url);
  const ready = url.trim() !== "" && folder.trim() !== "" && !props.busy;
  const shown = repos === undefined ? [] : filterRepos(repos, query);

  if (!loaded)
    return <div class="ws-ap-form ws-ap-loading" id="ws-ap-clone-form" aria-busy="true" />;

  return (
    <form
      class="ws-ap-form"
      id="ws-ap-clone-form"
      data-source={fromGitHub ? "github" : "address"}
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready) return;
        props.onClone({
          url: url.trim(),
          folder: folder.trim(),
          ...(fromGitHub ? { github: true } : typedToken === "" ? {} : { token: typedToken }),
        });
        setToken("");
      }}
    >
      {offerGitHub ? (
        <fieldset class="ws-seg ws-ap-seg" aria-label="Where the repository comes from">
          <button
            type="button"
            id="ws-ap-src-github"
            aria-pressed={source === "github"}
            disabled={props.busy}
            onClick={() => switchTo("github")}
          >
            From GitHub
          </button>
          <button
            type="button"
            id="ws-ap-src-address"
            aria-pressed={source === "address"}
            disabled={props.busy}
            onClick={() => switchTo("address")}
          >
            By address
          </button>
        </fieldset>
      ) : null}
      {fromGitHub && !connected ? (
        <div class="ws-ap-field" id="ws-ap-github-sign">
          <GitHubSignIn
            github={github}
            signIn={signIn}
            intro="Connect the node to GitHub to pick one of your repositories."
          />
        </div>
      ) : pickRepo ? (
        <div class="ws-ap-field">
          <span class="ws-ap-lbl">
            Repository of <b>{settings?.github.login}</b>
          </span>
          <input
            {...PLAIN_TEXT}
            id="ws-ap-repo-search"
            class="ws-ap-input"
            type="search"
            spellcheck={false}
            autocomplete="off"
            placeholder="Search your repositories"
            value={query}
            disabled={props.busy}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
          <div class="ws-ap-repos" id="ws-ap-repos" role="listbox" aria-label="Repositories">
            {reposError !== undefined ? (
              <p class="ws-bad">{reposError}</p>
            ) : repos === undefined ? (
              <p class="ws-faint">Asking GitHub for your repositories…</p>
            ) : shown.length === 0 ? (
              <p class="ws-faint">{repos.length === 0 ? "No repositories." : "Nothing matches."}</p>
            ) : (
              shown.map((r) => (
                <button
                  key={r.full_name}
                  type="button"
                  role="option"
                  class="ws-ap-repo"
                  aria-selected={url === r.clone_url}
                  data-repo={r.full_name}
                  disabled={props.busy}
                  onClick={() => {
                    setUrl(r.clone_url);
                    setFolderTouched(false);
                  }}
                >
                  <span class="ws-ap-repo-name">
                    {r.full_name}
                    {r.private ? <span class="ws-ap-repo-tag">private</span> : null}
                  </span>
                  {r.description ? <span class="ws-faint">{r.description}</span> : null}
                </button>
              ))
            )}
          </div>
        </div>
      ) : (
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">Repository</span>
          <input
            {...PLAIN_TEXT}
            id="ws-ap-url"
            class="ws-ap-input ws-mono"
            type="text"
            spellcheck={false}
            autocomplete="off"
            placeholder="https://github.com/owner/repo or git@github.com:owner/repo.git"
            value={url}
            disabled={props.busy}
            onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
          />
        </label>
      )}
      {fromGitHub && url === "" ? null : (
        <FolderField
          id="ws-ap-folder"
          label="Folder"
          value={folder}
          {...(settings === undefined
            ? {}
            : {
                placeholder: folderFor(
                  settings.projects_folder,
                  repositoryName(url) === "" ? "…" : repositoryName(url),
                ),
              })}
          title="Choose the folder to clone into"
          disabled={props.busy}
          onInput={(p) => {
            setFolderTouched(true);
            setFolder(p);
          }}
        />
      )}
      {fromGitHub ? null : (
        <label class="ws-ap-field">
          <span class="ws-ap-lbl">Token (for a private repository)</span>
          <input
            {...PLAIN_TEXT}
            id="ws-ap-token"
            class="ws-ap-input ws-mono"
            type="password"
            spellcheck={false}
            autocomplete="off"
            placeholder="github_pat_… — leave empty if the node's git has access"
            value={token}
            disabled={props.busy}
            onInput={(e) => setToken((e.target as HTMLInputElement).value)}
          />
        </label>
      )}
      {fromGitHub && !connected ? null : (
        <p class="ws-faint" id="ws-ap-hint">
          {fromGitHub ? (
            url === "" ? (
              "Pick a repository."
            ) : (
              <>
                Cloned with the node's GitHub sign-in. The project keeps that token as{" "}
                <code>GITHUB_TOKEN</code> for its agents; change it in Project → Secrets.
              </>
            )
          ) : typedToken === "" ? (
            "Without a token the node's own git needs access to the repository."
          ) : (
            <>
              The token is kept with the project as <code>{tokenSecretName(url)}</code> for its
              agents; change it in Project → Secrets.
            </>
          )}
        </p>
      )}
      {overHttps !== undefined ? (
        <p class="ws-faint" id="ws-ap-https">
          A token works over https only: the node clones <code>{overHttps}</code>.
        </p>
      ) : null}
      <div class="ws-ap-acts">
        <button type="button" class="ws-btn" disabled={props.busy} onClick={props.onBack}>
          Back
        </button>
        <button type="submit" class="ws-btn primary" id="ws-ap-clone-go" disabled={!ready}>
          Clone and add
        </button>
      </div>
    </form>
  );
}

/**
 * The place of a project the node lists but cannot open, opened from the left column: the node's reason, and a
 * way to take it off the node (its folder and history stay on the node's disk). Never shown over adding a project.
 */
export function BrokenProject(props: { project: ProjectView; onRemoved: () => void }) {
  const api = useClient();
  const { project } = props;
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const remove = async () => {
    if (
      !confirm(
        `Take ${project.id} off this node? Its folder and its history stay on the node's disk; you can add the folder again later.`,
      )
    )
      return;
    setRemoving(true);
    setError(undefined);
    try {
      await api.removeProject(project.id);
      props.onRemoved();
    } catch (e) {
      setError(messageOf(e));
      setRemoving(false);
    }
  };
  return (
    <div class="ws-broken" id="broken-project" data-broken={project.id}>
      <h1>{project.id}</h1>
      <p class="ws-broken-why">
        {project.state === "missing"
          ? "The node cannot open this project: its folder is gone."
          : `The node cannot open this project: ${project.reason ?? "it is in error"}.`}
      </p>
      {error ? <p class="ws-broken-error">{error}</p> : null}
      <div class="ws-broken-actions">
        <button
          type="button"
          class="ws-broken-rm"
          id="broken-project-remove"
          disabled={removing}
          onClick={() => void remove()}
        >
          {removing ? "Removing…" : "Remove from this node"}
        </button>
      </div>
    </div>
  );
}
