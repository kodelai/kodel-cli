/** @jsxImportSource preact */
/**
 * Adding a project to the node: open a folder of this machine, or clone a repository into one. The node checks the
 * folder (`POST /v1/projects/check`), clones it (`POST /v1/projects/clone`) and adds it (`POST /v1/projects`);
 * those are a person's commands and answer only a call from the node's own machine (`docs/web.md`).
 */
import type { ProjectCheck, ProjectView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { cloneName, preparationOf } from "./add-project-model";
import { useClient, usePlatform } from "./context";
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
}) {
  const platform = usePlatform();
  const pick = platform.pickFolder;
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
          placeholder="/Users/me/code/my-app"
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
 * The screen of adding a project. `onAdded` gets the id the node registered it under; the node opens it within a
 * few seconds, and its pages answer from then on.
 */
type AddProjectProps = { onAdded?: (id: string) => void };

/**
 * A node on another machine adds no project from here (the person's commands are its own machine's: `local_only`):
 * the screen says where to add one instead.
 */
export function AddProject(props: AddProjectProps) {
  const remote = usePlatform().remoteNode;
  if (remote === undefined) return <AddProjectHere {...props} />;
  return (
    <div class="ws-ap" id="ws-add-project" data-remote="true">
      <p>
        This node is on another machine (<code>{remote}</code>). Its projects are added there: with{" "}
        <code>kodel project add &lt;folder&gt;</code>, or from the app or the page on that machine.
      </p>
    </div>
  );
}

function AddProjectHere(props: AddProjectProps) {
  const api = useClient();
  const addRemoteNode = usePlatform().addRemoteNode;
  const [mode, setMode] = useState<Mode>("choose");
  const [path, setPath] = useState("");
  const [check, setCheck] = useState<ProjectCheck | undefined>(undefined);
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!nameTouched) setName(cloneName(url));
  }, [url, nameTouched]);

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

  const add = async (folder: string) => {
    setBusy("Adding the project…");
    setError(undefined);
    try {
      const { project } = await api.addProject(folder);
      // The board shows it once the node has opened it, within a few seconds.
      setBusy(`Opening ${project.id}…`);
      if (props.onAdded) props.onAdded(project.id);
      else location.hash = "#/";
    } catch (e) {
      setError(messageOf(e));
      setBusy(undefined);
    }
  };

  const cloneAndAdd = async () => {
    setBusy("Cloning the repository… (up to two minutes)");
    setError(undefined);
    let folder: string;
    try {
      folder = await api.cloneProject(
        url.trim(),
        parent.trim(),
        name.trim() === "" ? undefined : name.trim(),
      );
    } catch (e) {
      setError(messageOf(e));
      setBusy(undefined);
      return;
    }
    setPath(folder);
    await add(folder);
  };

  return (
    <div
      class="ws-ap"
      id="ws-add-project"
      data-mode={mode}
      data-choices={mode === "choose" && addRemoteNode ? 3 : 2}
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
            ? "The node clones it with git on this machine, then adds the folder."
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
              A project on this computer. An empty folder is set up as a new one.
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
            <span class="ws-faint">From GitHub, GitLab or any git host, into a folder here.</span>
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
        <form
          class="ws-ap-form"
          onSubmit={(e) => {
            e.preventDefault();
            void cloneAndAdd();
          }}
        >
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
              disabled={busy !== undefined}
              onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
            />
          </label>
          <FolderField
            id="ws-ap-parent"
            label="Clone into"
            value={parent}
            title="Choose where to clone the repository"
            disabled={busy !== undefined}
            onInput={setParent}
          />
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">Folder name</span>
            <input
              {...PLAIN_TEXT}
              id="ws-ap-name"
              class="ws-ap-input ws-mono"
              type="text"
              spellcheck={false}
              autocomplete="off"
              value={name}
              disabled={busy !== undefined}
              onInput={(e) => {
                setNameTouched(true);
                setName((e.target as HTMLInputElement).value);
              }}
            />
          </label>
          {parent.trim() !== "" && name.trim() !== "" ? (
            <p class="ws-faint">
              Into <code>{`${parent.trim().replace(/[/\\]+$/, "")}/${name.trim()}`}</code>. The
              node's git needs access to the repository: it asks for no password.
            </p>
          ) : null}
          <div class="ws-ap-acts">
            <button
              type="button"
              class="ws-btn"
              disabled={busy !== undefined}
              onClick={() => reset("choose")}
            >
              Back
            </button>
            <button
              type="submit"
              class="ws-btn primary"
              id="ws-ap-clone-go"
              disabled={busy !== undefined || url.trim() === "" || parent.trim() === ""}
            >
              Clone and add
            </button>
          </div>
        </form>
      )}
      {busy !== undefined ? <p class="ws-faint ws-ap-status">{busy}</p> : null}
      {error !== undefined ? (
        <p class="ws-bad ws-ap-status" id="ws-ap-error">
          {error}
        </p>
      ) : null}
    </div>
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
