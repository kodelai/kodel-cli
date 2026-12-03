/** @jsxImportSource preact */
/**
 * Adding a project to the node: open a folder of this machine, or clone a repository into one. The node checks the
 * folder (`POST /v1/projects/check`), clones it (`POST /v1/projects/clone`) and adds it (`POST /v1/projects`);
 * those are a person's commands and answer only a call from the node's own machine (`docs/web.md`).
 */
import type { ProjectCheck } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";

type Mode = "choose" | "folder" | "clone";

/** What the node will do to the folder, in words; empty when it adds it as it is. */
export function preparationOf(check: ProjectCheck): string[] {
  const steps: string[] = [];
  if (check.init?.git) steps.push("make it a git repository (git init)");
  if (check.init?.kodel) steps.push("write a basic .kodel/config.yaml");
  return steps;
}

/** The folder name a clone takes when none is given: the last part of the address, without `.git`. */
export function cloneName(url: string): string {
  const tail = url
    .trim()
    .replace(/[/\\]+$/, "")
    .split(/[/:]/)
    .pop();
  return (tail ?? "").replace(/\.git$/i, "");
}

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
            : `Pipelines: ${check.pipelines.join(", ")}.`}{" "}
          Tasks {check.tasks === true ? "on" : "off"}.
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
export function AddProject(props: { onAdded?: (id: string) => void; onCancel?: () => void }) {
  const api = useClient();
  const [mode, setMode] = useState<Mode>("choose");
  const [path, setPath] = useState("");
  const [check, setCheck] = useState<ProjectCheck | undefined>(undefined);
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [added, setAdded] = useState<string | undefined>(undefined);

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
      setAdded(project.id);
      props.onAdded?.(project.id);
    } catch (e) {
      setError(messageOf(e));
    } finally {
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

  if (added !== undefined) {
    return (
      <div class="ws-ap" id="ws-add-project" data-added={added}>
        <h2>Project added</h2>
        <p>
          <b>{added}</b> is on the node. It appears on the board in a few seconds.
        </p>
        <div class="ws-ap-acts">
          <a class="ws-btn primary" href="#/">
            Go to the board
          </a>
          <button
            type="button"
            class="ws-btn"
            onClick={() => {
              setAdded(undefined);
              setPath("");
              setUrl("");
              setParent("");
              setNameTouched(false);
              reset("choose");
            }}
          >
            Add another
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="ws-ap" id="ws-add-project" data-mode={mode}>
      {mode === "choose" ? (
        <div class="ws-ap-choices">
          <button
            type="button"
            class="ws-ap-choice"
            id="ws-ap-open"
            onClick={() => reset("folder")}
          >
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
            <b>Clone a repository</b>
            <span class="ws-faint">From GitHub, GitLab or any git host, into a folder here.</span>
          </button>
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
          <h2>Open a folder</h2>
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
          <h2>Clone a repository</h2>
          <label class="ws-ap-field">
            <span class="ws-ap-lbl">Repository</span>
            <input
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
      {busy !== undefined ? <p class="ws-faint">{busy}</p> : null}
      {error !== undefined ? (
        <p class="ws-bad" id="ws-ap-error">
          {error}
        </p>
      ) : null}
      {props.onCancel !== undefined && mode === "choose" ? (
        <div class="ws-ap-acts">
          <button type="button" class="ws-btn" onClick={props.onCancel}>
            Cancel
          </button>
        </div>
      ) : null}
    </div>
  );
}
