/** @jsxImportSource preact */
/**
 * The node's own settings, under its readiness (`GET` and `POST /v1/node/settings`, `docs/daemon.md`): the folder a
 * clone goes into by default, and the node's sign-in to GitHub (the device flow: the person types a code at GitHub,
 * the node waits for it and keeps the token; the window never sees it).
 */
import type { GitHubView, NodeSettingsView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { NodeConnectorsSection } from "./connectors";
import { useClient } from "./context";
import { GitHubSignIn, stateOf, useGitHubSignIn } from "./github-sign-in";
import { PLAIN_TEXT } from "./prompt";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One section of the node's own settings: the folder clones go into, the GitHub sign-in, or its connectors. */
export function NodeSettingsSection(props: { part: "folder" | "github" | "connectors" }) {
  const api = useClient();
  const [settings, setSettings] = useState<NodeSettingsView | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    if (props.part === "connectors") return;
    let live = true;
    api.nodeSettings().then(
      (s) => live && setSettings(s),
      () => live && setMissing(true),
    );
    return () => {
      live = false;
    };
  }, [props.part]);
  if (props.part === "connectors") return <NodeConnectorsSection />;
  if (missing)
    return (
      <p class="ws-faint">This node does not have these settings: update kodel on its machine.</p>
    );
  if (settings === undefined) return <p class="ws-faint">Reading the node's settings…</p>;
  return props.part === "folder" ? (
    <ProjectsFolder settings={settings} onChange={setSettings} />
  ) : (
    <GitHubSection
      github={settings.github}
      onChange={(github) => setSettings({ ...settings, github })}
    />
  );
}

function ProjectsFolder(props: {
  settings: NodeSettingsView;
  onChange: (s: NodeSettingsView) => void;
}) {
  const api = useClient();
  const [value, setValue] = useState(props.settings.projects_folder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const save = async (folder: string | null) => {
    setBusy(true);
    setError(undefined);
    try {
      const next = await api.setNodeSettings({ projects_folder: folder });
      props.onChange(next);
      setValue(next.projects_folder);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const changed = value.trim() !== props.settings.projects_folder;
  return (
    <section class="ws-set-sec" id="ws-node-folder">
      <h2 class="ws-set-h">Projects folder</h2>
      <p class="ws-faint">
        Where a clone goes by default, on the node's machine. <code>~</code> is the home folder
        there.
      </p>
      <form
        class="ws-ap-row ws-ns-row"
        onSubmit={(e) => {
          e.preventDefault();
          void save(value.trim());
        }}
      >
        <input
          {...PLAIN_TEXT}
          id="ws-node-folder-input"
          class="ws-ap-input ws-mono"
          type="text"
          spellcheck={false}
          autocomplete="off"
          value={value}
          disabled={busy}
          onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <button
          type="submit"
          class="ws-btn"
          id="ws-node-folder-save"
          disabled={busy || !changed || value.trim() === ""}
        >
          Save
        </button>
        {props.settings.projects_folder_default ? null : (
          <button type="button" class="ws-btn" disabled={busy} onClick={() => void save(null)}>
            Reset
          </button>
        )}
      </form>
      {props.settings.projects_folder_path !== props.settings.projects_folder ? (
        <p class="ws-faint ws-set-note">
          That is <code>{props.settings.projects_folder_path}</code>.
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </section>
  );
}

function GitHubSection(props: { github: GitHubView; onChange: (g: GitHubView) => void }) {
  const { github } = props;
  const signIn = useGitHubSignIn(github, props.onChange);
  const disconnect = () => {
    if (
      !confirm(
        "Disconnect GitHub? The node forgets its token. Projects that got it as GITHUB_TOKEN keep their copy.",
      )
    )
      return;
    void signIn.disconnect();
  };

  return (
    <section class="ws-set-sec" id="ws-node-github" data-state={stateOf(github)}>
      <h2 class="ws-set-h">GitHub</h2>
      {github.connected ? (
        <>
          <p>
            Connected as <b id="ws-gh-login">{github.login}</b>. Clones from GitHub use this
            account.
          </p>
          <div>
            <button
              type="button"
              class="ws-btn"
              id="ws-gh-disconnect"
              disabled={signIn.busy}
              onClick={disconnect}
            >
              Disconnect GitHub
            </button>
          </div>
          {signIn.error !== undefined ? <p class="ws-bad">{signIn.error}</p> : null}
        </>
      ) : (
        <GitHubSignIn
          github={github}
          signIn={signIn}
          intro="Sign in once, then pick a repository when you clone."
        />
      )}
    </section>
  );
}
