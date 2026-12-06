/** @jsxImportSource preact */
/**
 * The node's own settings, under its readiness (`GET` and `POST /v1/node/settings`, `docs/daemon.md`): the folder a
 * clone goes into by default, and the node's sign-in to GitHub (the device flow: the person types a code at GitHub,
 * the node waits for it and keeps the token; the window never sees it).
 */
import type { GitHubView, NodeSettingsView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How often the window asks how a GitHub sign-in stands while it waits. */
const GITHUB_POLL_MS = 2_000;

export function NodeSettingsSections() {
  const api = useClient();
  const [settings, setSettings] = useState<NodeSettingsView | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  useEffect(() => {
    let live = true;
    api.nodeSettings().then(
      (s) => live && setSettings(s),
      () => live && setMissing(true),
    );
    return () => {
      live = false;
    };
  }, []);
  // A node that does not have these settings (an older kodel) shows nothing of them.
  if (missing || settings === undefined) return null;
  return (
    <>
      <ProjectsFolder settings={settings} onChange={setSettings} />
      <GitHubSection
        github={settings.github}
        onChange={(github) => setSettings({ ...settings, github })}
      />
    </>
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
  const api = useClient();
  const { github } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const waiting = github.flow?.state === "waiting";

  // While GitHub waits for the code, the window asks the node how it stands.
  useEffect(() => {
    if (!waiting) return;
    let live = true;
    const timer = setInterval(() => {
      api.github().then(
        (g) => live && props.onChange(g),
        () => undefined,
      );
    }, GITHUB_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [waiting]);

  const act = async (work: () => Promise<GitHubView>) => {
    setBusy(true);
    setError(undefined);
    try {
      props.onChange(await work());
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const connect = () =>
    act(async () => {
      await api.connectGitHub();
      return api.github();
    });
  const disconnect = () => {
    if (
      !confirm(
        "Disconnect GitHub? The node forgets its token. Projects that got it as GITHUB_TOKEN keep their copy.",
      )
    )
      return;
    void act(() => api.disconnectGitHub());
  };

  return (
    <section class="ws-set-sec" id="ws-node-github" data-state={stateOf(github)}>
      <h2 class="ws-set-h">GitHub</h2>
      {!github.available ? (
        <>
          <p class="ws-faint" id="ws-gh-unavailable">
            <code>KODEL_GITHUB_CLIENT_ID</code> on the node is not a GitHub client id.
          </p>
          <div>
            <button type="button" class="ws-btn" disabled>
              Connect GitHub
            </button>
          </div>
        </>
      ) : github.connected ? (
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
              disabled={busy}
              onClick={disconnect}
            >
              Disconnect GitHub
            </button>
          </div>
        </>
      ) : waiting && github.flow ? (
        <div class="ws-gh-flow" id="ws-gh-flow">
          <p>
            Open{" "}
            <a href={github.flow.verification_uri} target="_blank" rel="noopener noreferrer">
              {github.flow.verification_uri.replace(/^https:\/\//, "")}
            </a>{" "}
            and enter this code:
          </p>
          <code class="ws-gh-code ws-mono" id="ws-gh-code">
            {github.flow.user_code}
          </code>
          <p class="ws-faint">
            Waiting for GitHub… The code works until{" "}
            {new Date(github.flow.expires_at).toLocaleTimeString([], { timeStyle: "short" })}.
          </p>
          <div class="ws-gh-acts">
            <a
              class="ws-btn primary"
              href={github.flow.verification_uri}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open GitHub
            </a>
            <button
              type="button"
              class="ws-btn"
              disabled={busy}
              onClick={() => void act(() => api.disconnectGitHub())}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <p class="ws-faint">
            {github.flow?.message !== undefined
              ? `${capital(github.flow.message)}.`
              : "Sign in once, then pick a repository when you clone."}
          </p>
          <div>
            <button
              type="button"
              class="ws-btn"
              id="ws-gh-connect"
              disabled={busy}
              onClick={() => void connect()}
            >
              Connect GitHub
            </button>
          </div>
        </>
      )}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
    </section>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function stateOf(github: GitHubView): string {
  if (!github.available) return "unavailable";
  if (github.connected) return "connected";
  return github.flow?.state ?? "none";
}
