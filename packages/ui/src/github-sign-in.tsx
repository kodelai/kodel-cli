/** @jsxImportSource preact */
/**
 * The node's sign-in to GitHub by the device flow (`docs/daemon.md`): the node asks GitHub for a code, the person
 * types it at GitHub, and the node waits for it and keeps the token (the window never sees it). Shown in the node's
 * settings and in the GitHub tab of a clone.
 */
import type { GitHubView } from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** How often the window asks how a GitHub sign-in stands while it waits. */
const GITHUB_POLL_MS = 2_000;

/** How long a Copy button says "Copied". */
const COPIED_MS = 2_000;

/**
 * Puts `text` on the clipboard: the Clipboard API, or where it is missing or refused (an older webview, a page that
 * is not a secure context) a selected hidden field and `execCommand("copy")`. Whether it worked.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Refused: try the old way below.
  }
  if (typeof document === "undefined") return false;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
  }
}

/** A Copy button for `text`; it says "Copied" for two seconds after a copy that worked. */
export function CopyButton(props: { text: string; id?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      class="ws-btn"
      id={props.id}
      data-copied={copied ? "true" : undefined}
      onClick={() => {
        void copyText(props.text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopied(false), COPIED_MS);
        });
      }}
    >
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

/**
 * The state of a sign-in and what can be done with it: start it, cancel it (or disconnect), and, while GitHub waits
 * for the code, the node asked every two seconds how it stands. `onChange` gets each new view.
 */
export interface GitHubSignInState {
  busy: boolean;
  error: string | undefined;
  /** GitHub waits for the code. */
  waiting: boolean;
  connect: () => Promise<void>;
  /** Cancels a sign-in that waits, or forgets the token of one that is done. */
  disconnect: () => Promise<void>;
}

export function useGitHubSignIn(
  github: GitHubView,
  onChange: (g: GitHubView) => void,
): GitHubSignInState {
  const api = useClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const waiting = github.flow?.state === "waiting";

  useEffect(() => {
    if (!waiting) return;
    let live = true;
    const timer = setInterval(() => {
      api.github().then(
        (g) => live && onChange(g),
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
      onChange(await work());
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return {
    busy,
    error,
    waiting,
    connect: () =>
      act(async () => {
        await api.connectGitHub();
        return api.github();
      }),
    disconnect: () => act(() => api.disconnectGitHub()),
  };
}

/**
 * Everything before the node is signed in: why it cannot sign in, or a Connect button, or, while GitHub waits, the
 * code with Copy and a button that copies it and opens GitHub's page. `intro` says what signing in is for.
 */
export function GitHubSignIn(props: {
  github: GitHubView;
  /** From `useGitHubSignIn`, called by the screen that shows this (it also disconnects, once signed in). */
  signIn: GitHubSignInState;
  intro: string;
}) {
  const { github, signIn } = props;
  const flow = github.flow;
  return (
    <div class="ws-gh-sign" id="ws-gh-sign" data-state={stateOf(github)}>
      {!github.available ? (
        <p class="ws-faint" id="ws-gh-unavailable">
          The node cannot sign in to GitHub: <code>KODEL_GITHUB_CLIENT_ID</code> on it is not a
          GitHub client id.
        </p>
      ) : signIn.waiting && flow ? (
        <div class="ws-gh-flow" id="ws-gh-flow">
          <p>
            Open{" "}
            <a href={flow.verification_uri} target="_blank" rel="noopener noreferrer">
              {flow.verification_uri.replace(/^https:\/\//, "")}
            </a>{" "}
            and enter this code:
          </p>
          <div class="ws-gh-coderow">
            <code class="ws-gh-code ws-mono" id="ws-gh-code">
              {flow.user_code}
            </code>
            <CopyButton text={flow.user_code} id="ws-gh-copy" />
          </div>
          <p class="ws-faint" id="ws-gh-waiting">
            Waiting for GitHub… The code works until{" "}
            {new Date(flow.expires_at).toLocaleTimeString([], { timeStyle: "short" })}.
          </p>
          <div class="ws-gh-acts">
            {/* A link, so the web UI opens it as a browser does and the desktop hands it to the browser; the
                click also copies the code, to be pasted there. */}
            <a
              class="ws-btn primary"
              id="ws-gh-open"
              href={flow.verification_uri}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => void copyText(flow.user_code)}
            >
              Open GitHub
            </a>
            <button
              type="button"
              class="ws-btn"
              disabled={signIn.busy}
              onClick={() => void signIn.disconnect()}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <>
          <p class="ws-faint">
            {flow?.message !== undefined ? `${capital(flow.message)}.` : props.intro}
          </p>
          <div>
            <button
              type="button"
              class="ws-btn primary"
              id="ws-gh-connect"
              disabled={signIn.busy}
              onClick={() => void signIn.connect()}
            >
              Connect GitHub
            </button>
          </div>
        </>
      )}
      {signIn.error !== undefined ? <p class="ws-bad">{signIn.error}</p> : null}
    </div>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function stateOf(github: GitHubView): string {
  if (!github.available) return "unavailable";
  if (github.connected) return "connected";
  return github.flow?.state ?? "none";
}
