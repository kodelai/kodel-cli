/** @jsxImportSource preact */
/**
 * The tool workshop (TASK-YX58, phase 8c): write your own tools in the window, as a plugin of tools on the node
 * (`<base>/plugins/local/<id>`): its manifest (each tool and its input) and its code. Try a tool as the files are,
 * untrusted, with test values of its variables; then add it to the connectors, where it is approved and granted like
 * any. Nothing written here runs for an agent before that approval, and a change after it waits for a new one.
 */
import type { OwnToolTryView, OwnToolView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { CONNECTOR_ID, envOfLines, sampleArgs } from "./connectors-model";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ToolWorkshop(props: { id?: string; onClose(): void; onConnected(): void }) {
  const api = useClient();
  const [id, setId] = useState(props.id ?? "");
  const [view, setView] = useState<OwnToolView | undefined>(undefined);
  const [manifest, setManifest] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saved, setSaved] = useState(false);

  const open = async (name: string) => {
    setBusy(true);
    setError(undefined);
    try {
      const v = await api.ownTool(name);
      setView(v);
      setManifest(v.manifest);
      setCode(v.code);
      setSaved(v.exists);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (props.id !== undefined) void open(props.id);
  }, [props.id]);

  const dirty =
    view !== undefined && (manifest !== view.manifest || code !== view.code || !view.exists);
  const save = async (): Promise<OwnToolView | undefined> => {
    if (view === undefined) return undefined;
    setBusy(true);
    setError(undefined);
    try {
      const v = await api.saveOwnTool(view.id, { manifest, code });
      setView(v);
      setManifest(v.manifest);
      setCode(v.code);
      setSaved(true);
      return v;
    } catch (e) {
      setError(messageOf(e));
      return undefined;
    } finally {
      setBusy(false);
    }
  };
  const connect = async () => {
    const v = dirty ? await save() : view;
    if (v === undefined) return;
    setBusy(true);
    try {
      await api.connectOwnTool(v.id);
      setView({ ...v, connector: true });
      props.onConnected();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };

  if (view === undefined) {
    const ok = CONNECTOR_ID.test(id) && id !== "kodel";
    return (
      <form
        class="ws-cn-card ws-cn-form"
        id="ws-tool-new"
        onSubmit={(e) => {
          e.preventDefault();
          if (ok && !busy) void open(id);
        }}
      >
        <div class="ws-cn-row">
          <b>Write a tool</b>
          <span class="ws-cn-note">
            A plugin of tools on the node, served as a connector once you approve it.
          </span>
        </div>
        <div class="ws-cn-masks">
          <input
            class="ws-ap-input ws-mono"
            id="ws-tool-id"
            placeholder="mytools"
            aria-label="Id"
            value={id}
            {...PLAIN_TEXT}
            onInput={(e) => setId((e.target as HTMLInputElement).value.trim())}
          />
          <button type="submit" class="ws-btn primary" disabled={!ok || busy}>
            Start
          </button>
        </div>
        {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
        <div class="ws-cn-acts ws-cn-end">
          <button type="button" class="ws-btn" onClick={props.onClose}>
            Cancel
          </button>
        </div>
      </form>
    );
  }

  return (
    <article class="ws-cn-card ws-tw" id="ws-tool-workshop" data-tool={view.id}>
      <div class="ws-cn-row">
        <div class="ws-cn-name">
          <b>{view.id}</b>
          <span class="ws-cn-kind">Own tools</span>
          <span class="ws-cn-id">{view.folder}</span>
        </div>
        <div class="ws-cn-acts">
          <span class="ws-cn-note">{dirty ? "Not saved" : saved ? "Saved" : ""}</span>
          <button
            type="button"
            class="ws-btn"
            disabled={busy || !dirty}
            onClick={() => void save()}
          >
            Save
          </button>
          {view.connector ? (
            <span class="ws-cn-badge t-done">
              <span class="ws-dot d-done" />
              In the connectors
            </span>
          ) : (
            <button
              type="button"
              class="ws-btn primary"
              id="ws-tool-connect"
              disabled={busy || view.problem !== undefined}
              onClick={() => void connect()}
            >
              Add to connectors
            </button>
          )}
          <button type="button" class="ws-btn" onClick={props.onClose}>
            Close
          </button>
        </div>
      </div>
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      {view.connector ? (
        <p class="ws-cn-note">
          It is a connector: approve it above (a change of a file needs a new approval) and grant it
          to a project.
        </p>
      ) : null}
      <div class="ws-tw-grid">
        <div class="ws-tw-files">
          <label class="ws-tw-label" for="ws-tool-manifest">
            kodel-plugin.json{" "}
            <span class="ws-cn-note">each tool, its input, the variables it reads</span>
          </label>
          <textarea
            class="ws-ap-input ws-mono ws-tw-text"
            id="ws-tool-manifest"
            rows={14}
            value={manifest}
            {...PLAIN_TEXT}
            onInput={(e) => setManifest((e.target as HTMLTextAreaElement).value)}
          />
          {view.problem !== undefined && !dirty ? (
            <p class="ws-bad ws-cn-error">{view.problem}</p>
          ) : null}
          <label class="ws-tw-label" for="ws-tool-code">
            plugin.mjs{" "}
            <span class="ws-cn-note">one handler a tool: host.tools.handle(name, handler)</span>
          </label>
          <textarea
            class="ws-ap-input ws-mono ws-tw-text"
            id="ws-tool-code"
            rows={16}
            value={code}
            {...PLAIN_TEXT}
            onInput={(e) => setCode((e.target as HTMLTextAreaElement).value)}
          />
        </div>
        <TryPanel
          id={view.id}
          manifest={manifest}
          tools={view.tools}
          busy={busy}
          beforeTry={async () => (dirty ? (await save()) !== undefined : true)}
        />
      </div>
    </article>
  );
}

function TryPanel(props: {
  id: string;
  manifest: string;
  tools: string[];
  busy: boolean;
  beforeTry(): Promise<boolean>;
}) {
  const api = useClient();
  const [tool, setTool] = useState(props.tools[0] ?? "");
  const [args, setArgs] = useState(() => sampleArgs(props.manifest, props.tools[0] ?? ""));
  const [env, setEnv] = useState("");
  const [running, setRunning] = useState(false);
  const [tried, setTried] = useState<OwnToolTryView | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (!props.tools.includes(tool)) {
      const first = props.tools[0] ?? "";
      setTool(first);
      setArgs(sampleArgs(props.manifest, first));
    }
  }, [props.tools.join(",")]);
  const run = async () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(args);
    } catch {
      setProblem("the arguments are not JSON");
      return;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      setProblem("the arguments are a JSON object");
      return;
    }
    setProblem(undefined);
    setRunning(true);
    try {
      if (!(await props.beforeTry())) return;
      setTried(
        await api.tryOwnTool(props.id, {
          tool,
          args: parsed as Record<string, unknown>,
          env: envOfLines(env),
        }),
      );
    } catch (e) {
      setProblem(messageOf(e));
    } finally {
      setRunning(false);
    }
  };
  const output = (tried?.result?.content ?? []) as { type?: string; text?: string }[];
  return (
    <div class="ws-tw-try" id="ws-tool-try">
      <div class="ws-cn-row">
        <b>Try</b>
        <span class="ws-cn-note">as the files are, untrusted; nothing is recorded</span>
      </div>
      {props.tools.length === 0 ? (
        <p class="ws-cn-note">Declare a tool in the manifest and save it to try it.</p>
      ) : (
        <>
          <fieldset class="ws-seg" aria-label="The tool to try">
            {props.tools.map((t) => (
              <button
                key={t}
                type="button"
                aria-pressed={t === tool}
                onClick={() => {
                  setTool(t);
                  setArgs(sampleArgs(props.manifest, t));
                }}
              >
                {t}
              </button>
            ))}
          </fieldset>
          <label class="ws-tw-label" for="ws-tool-args">
            Arguments
          </label>
          <textarea
            class="ws-ap-input ws-mono"
            id="ws-tool-args"
            rows={5}
            value={args}
            {...PLAIN_TEXT}
            onInput={(e) => setArgs((e.target as HTMLTextAreaElement).value)}
          />
          <label class="ws-tw-label" for="ws-tool-env">
            Variables <span class="ws-cn-note">test values, NAME=value; never your secrets</span>
          </label>
          <textarea
            class="ws-ap-input ws-mono"
            id="ws-tool-env"
            rows={2}
            value={env}
            {...PLAIN_TEXT}
            onInput={(e) => setEnv((e.target as HTMLTextAreaElement).value)}
          />
          <div class="ws-cn-acts">
            <button
              type="button"
              class="ws-btn primary"
              id="ws-tool-run"
              disabled={running || props.busy}
              onClick={() => void run()}
            >
              {running ? "Running…" : `Run ${tool}`}
            </button>
          </div>
        </>
      )}
      {problem !== undefined ? <p class="ws-bad ws-cn-error">{problem}</p> : null}
      {tried !== undefined ? (
        <div class="ws-tw-result" data-ok={tried.ok && tried.result?.isError !== true}>
          <div class="ws-cn-row">
            {tried.ok && tried.result?.isError !== true ? (
              <span class="ws-cn-badge t-done">
                <span class="ws-dot d-done" />
                Answered
              </span>
            ) : (
              <span class="ws-cn-badge t-wait">
                <span class="ws-dot d-wait" />
                {tried.ok ? "Answered with an error" : "Did not answer"}
              </span>
            )}
            <span class="ws-cn-note">{tried.ms} ms</span>
          </div>
          <pre class="ws-tw-out">
            {tried.ok
              ? output.map((p) => (p.type === "text" ? p.text : JSON.stringify(p))).join("\n")
              : tried.problem}
          </pre>
          {tried.log.length > 0 ? <pre class="ws-tw-log">{tried.log.join("\n")}</pre> : null}
        </div>
      ) : null}
    </div>
  );
}
