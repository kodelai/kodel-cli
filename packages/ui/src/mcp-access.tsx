/** @jsxImportSource preact */
/**
 * The node's MCP access (`docs/web.md`, "MCP access"): whether the node serves its manager at `/v1/node/mcp`, how an
 * engine connects, and the tokens, one card each, with what each may do. A token's secret is shown once, when it is
 * made, with the lines that connect each engine; the window writes nothing into an engine's settings.
 */
import type { McpAccessView, McpRightView, McpTokenView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { copyText } from "./github-sign-in";
import {
  bodyOf,
  connectText,
  defaultName,
  ENGINES,
  type Engine,
  formOf,
  formProblem,
  projectsLine,
  rightsLabels,
  sameForm,
  TOKEN_PLACEHOLDER,
  type TokenForm,
} from "./mcp-access-model";
import { SectionHead } from "./settings-frame";
import { Modal, Switch } from "./ui";

/** Groups a row shows before `+N`: the rest is in its tooltip and in Edit. */
const CHIPS_SHOWN = 3;
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const day = (ms: number) =>
  new Date(ms).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });

function CopyButton(props: { text: string; label: string; id?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      class="ws-mcp-copy"
      id={props.id}
      title={done ? "Copied" : props.label}
      aria-label={props.label}
      onClick={() =>
        void copyText(props.text).then((ok) => {
          setDone(ok);
          if (ok) setTimeout(() => setDone(false), 2_000);
        })
      }
    >
      {done ? (
        "✓"
      ) : (
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
          <path d="M10.5 3.5v-.5A1.5 1.5 0 0 0 9 1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" />
        </svg>
      )}
    </button>
  );
}

/** The lines that connect each engine, with the token when it is known, `<token>` when it is not. */
function ConnectLines(props: { url: string; token?: string }) {
  const [engine, setEngine] = useState<Engine>("claude");
  const text = connectText(engine, props.url, props.token ?? TOKEN_PLACEHOLDER);
  return (
    <div class="ws-mcp-connect">
      <div class="ws-mcp-tabs" role="tablist">
        {ENGINES.map((e) => (
          <button
            key={e.id}
            type="button"
            role="tab"
            aria-selected={engine === e.id}
            data-engine={e.id}
            onClick={() => setEngine(e.id)}
          >
            {e.label}
          </button>
        ))}
      </div>
      <div class="ws-mcp-code">
        <pre>{text}</pre>
        <CopyButton text={text} label="Copy" />
      </div>
    </div>
  );
}

export function McpAccessSection() {
  const api = useClient();
  const [view, setView] = useState<McpAccessView | undefined>(undefined);
  const [projects, setProjects] = useState<string[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<McpTokenView | "new" | undefined>(undefined);
  const [made, setMade] = useState<{ token: string; name: string } | undefined>(undefined);
  const [revoking, setRevoking] = useState<McpTokenView | undefined>(undefined);
  const load = async () => setView(await api.mcpAccess());
  useEffect(() => {
    load().catch((e) => {
      // A node without MCP access (an older kodel, the demo) shows nothing of it.
      if (/not_found|404/.test(messageOf(e))) setMissing(true);
      else setError(messageOf(e));
    });
    api.projects().then(
      (list) => setProjects(list.map((p) => p.id)),
      () => undefined,
    );
  }, []);
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await load();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  if (missing) {
    return (
      <section id="ws-mcp-access">
        <SectionHead title="MCP access" lead="This node does not serve MCP access." />
      </section>
    );
  }
  const url = view?.url;
  return (
    <section class="ws-set-sec ws-cn ws-mcp" id="ws-mcp-access">
      <SectionHead
        title="MCP access"
        lead="Connect any MCP client to look after this node's projects with you: what waits for you, runs, tasks, sessions."
      />
      {error !== undefined ? (
        <p class="ws-bad ws-cn-error" id="ws-mcp-error">
          {error}
        </p>
      ) : null}
      {view === undefined ? (
        <p class="ws-faint">Reading MCP access…</p>
      ) : (
        <>
          <article class="ws-cn-card" id="ws-mcp-endpoint" data-enabled={view.enabled}>
            <div class="ws-cn-row">
              <div class="ws-cn-name">
                <b>Endpoint</b>
              </div>
              <span class={`ws-cn-badge ${view.enabled ? "t-done" : ""}`}>
                <span class={`ws-dot ${view.enabled ? "d-done" : "d-off"}`} />
                {view.enabled ? "On" : "Off"}
              </span>
              <span class="ws-cn-end ws-cn-acts">
                <span class="ws-cn-quiet-line">Serve MCP on this node</span>
                <Switch
                  id="ws-mcp-switch"
                  label="Serve MCP on this node"
                  checked={view.enabled}
                  disabled={busy}
                  onChange={(on) => void act(() => api.setMcpAccess(on))}
                />
              </span>
            </div>
            {!view.enabled ? (
              <p class="ws-cn-lead">
                Turn it on to let MCP clients with a token reach this node. Your tokens stay and
                work again when it is on.
              </p>
            ) : url === undefined ? null : (
              <>
                <div class="ws-mcp-addr">
                  <code id="ws-mcp-url">{url}</code>
                  <CopyButton text={url} label="Copy the address" id="ws-mcp-url-copy" />
                </div>
                <details class="ws-mcp-fold" id="ws-mcp-howto">
                  <summary>Connect a client</summary>
                  <ConnectLines url={url} />
                </details>
              </>
            )}
          </article>

          <div class="ws-cn-head ws-mcp-tokens-head">
            <h3 class="ws-mcp-h">
              Tokens <span class="ws-faint">· {view.tokens.length}</span>
            </h3>
            <button
              type="button"
              class="ws-btn primary"
              id="ws-mcp-new"
              disabled={busy}
              onClick={() => setEditing("new")}
            >
              New token
            </button>
          </div>
          {view.tokens.length === 0 ? (
            <p class="ws-cn-empty" id="ws-mcp-none">
              No tokens yet. A token lets one MCP client connect; you choose what it may do.
            </p>
          ) : (
            <table class="ws-mcp-table" id="ws-mcp-list">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Projects</th>
                  <th>May do</th>
                  <th>Made</th>
                  <th aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {view.tokens.map((t) => {
                  const labels = rightsLabels(t, view.rights);
                  const shown = labels.slice(0, CHIPS_SHOWN);
                  const more = labels.length - shown.length;
                  const where = projectsLine(t);
                  return (
                    <tr key={t.id} data-token={t.id}>
                      <td class="ws-mcp-tname">
                        <b>{t.name}</b>
                      </td>
                      <td class="ws-mcp-tprojects" title={where}>
                        {where}
                      </td>
                      <td>
                        <span class="ws-mcp-chips" title={labels.join(", ")}>
                          {shown.map((label) => (
                            <span
                              key={label}
                              class={`ws-mcp-chip ${label === "Everything" ? "strong" : ""}`}
                            >
                              {label}
                            </span>
                          ))}
                          {more > 0 ? <span class="ws-mcp-chip">+{more}</span> : null}
                        </span>
                      </td>
                      <td class="ws-faint ws-mcp-tmade">{day(t.createdAt)}</td>
                      <td class="ws-mcp-tacts">
                        <button
                          type="button"
                          class="ws-mcp-link"
                          disabled={busy}
                          onClick={() => setEditing(t)}
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          class="ws-mcp-link danger"
                          disabled={busy}
                          onClick={() => setRevoking(t)}
                        >
                          Revoke
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </>
      )}

      {editing !== undefined && view !== undefined ? (
        <TokenDialog
          token={editing === "new" ? undefined : editing}
          rights={view.rights}
          projects={projects}
          busy={busy}
          onClose={() => setEditing(undefined)}
          onSave={(form) => {
            const body = bodyOf(form);
            if (editing === "new") {
              void act(async () => {
                const answer = await api.addMcpToken(body);
                setEditing(undefined);
                setMade({ token: answer.token, name: answer.info.name });
              });
            } else {
              void act(async () => {
                await api.updateMcpToken(editing.id, body);
                setEditing(undefined);
              });
            }
          }}
        />
      ) : null}

      {made !== undefined ? (
        <Modal
          title={`“${made.name}” is ready`}
          onClose={() => setMade(undefined)}
          actions={
            <button type="button" class="ws-btn primary" onClick={() => setMade(undefined)}>
              Done
            </button>
          }
        >
          <div class="ws-mcp-addr">
            <code id="ws-mcp-secret">{made.token}</code>
            <CopyButton text={made.token} label="Copy the token" />
          </div>
          <p class="ws-mcp-notice">
            Shown only now. Keep it like a password; if it leaks, revoke it.
          </p>
          {url === undefined ? null : <ConnectLines url={url} token={made.token} />}
        </Modal>
      ) : null}

      {revoking !== undefined ? (
        <Modal
          title={`Revoke “${revoking.name}”?`}
          onClose={() => setRevoking(undefined)}
          actions={
            <>
              <button type="button" class="ws-btn" onClick={() => setRevoking(undefined)}>
                Cancel
              </button>
              <button
                type="button"
                class="ws-btn ws-mcp-revoke"
                id="ws-mcp-revoke"
                disabled={busy}
                onClick={() => {
                  const id = revoking.id;
                  setRevoking(undefined);
                  void act(() => api.revokeMcpToken(id));
                }}
              >
                Revoke
              </button>
            </>
          }
        >
          <p class="ws-cn-lead">
            A client that uses it is refused at its next call, and its open connections close within
            a minute. It cannot be undone.
          </p>
        </Modal>
      ) : null}
    </section>
  );
}

function TokenDialog(props: {
  token: McpTokenView | undefined;
  rights: McpRightView[];
  projects: string[];
  busy: boolean;
  onClose(): void;
  onSave(form: TokenForm): void;
}) {
  const start = formOf(props.token, defaultName(undefined));
  const [form, setForm] = useState<TokenForm>(start);
  const problem = formProblem(form);
  const unchanged = props.token !== undefined && sameForm(form, start);
  // Each change from the form as it is then, not as this render saw it: two quick changes both land.
  const set = (change: (now: TokenForm) => Partial<TokenForm>) =>
    setForm((now) => ({ ...now, ...change(now) }));
  const toggle = (list: string[], id: string, on: boolean) =>
    on ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id);
  const row = (r: McpRightView) => (
    <div class="ws-mcp-right" key={r.id} data-right={r.id}>
      <div class="ws-mcp-what">
        <b>{r.label}</b>
        <span class="ws-cn-quiet-line">{r.description}</span>
        {r.warning !== undefined ? <span class="ws-mcp-warn">{r.warning}</span> : null}
      </div>
      <Switch
        label={r.label}
        checked={r.always === true || form.rights.includes(r.id)}
        disabled={r.always === true}
        {...(r.always === true ? { title: "Every token sees this" } : {})}
        onChange={(on) => set((now) => ({ rights: toggle(now.rights, r.id, on) }))}
      />
    </div>
  );
  return (
    <Modal
      title={props.token === undefined ? "New token" : `Edit “${props.token.name}”`}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" class="ws-btn" onClick={props.onClose}>
            Cancel
          </button>
          <button
            type="button"
            class="ws-btn primary"
            id="ws-mcp-save"
            disabled={props.busy || problem !== undefined || unchanged}
            title={problem ?? (unchanged ? "Nothing changed" : undefined)}
            onClick={() => props.onSave(form)}
          >
            {props.token === undefined ? "Create" : "Save"}
          </button>
        </>
      }
    >
      <div class="ws-mcp-form">
        <label class="ws-mcp-label" for="ws-mcp-name">
          Name
        </label>
        <input
          id="ws-mcp-name"
          class="ws-ap-input"
          value={form.name}
          maxLength={80}
          onInput={(e) => {
            const name = (e.target as HTMLInputElement).value;
            set(() => ({ name }));
          }}
        />
        <span class="ws-mcp-label">Projects</span>
        <label class={`ws-mcp-choice ${form.allProjects ? "on" : ""}`}>
          <input
            type="radio"
            name="ws-mcp-projects"
            checked={form.allProjects}
            onChange={() => set(() => ({ allProjects: true }))}
          />
          <span>
            <b>All projects</b>
            <span class="ws-cn-quiet-line">Also the ones you add later.</span>
          </span>
        </label>
        <label class={`ws-mcp-choice ${form.allProjects ? "" : "on"}`}>
          <input
            type="radio"
            name="ws-mcp-projects"
            checked={!form.allProjects}
            onChange={() => set(() => ({ allProjects: false }))}
          />
          <span>
            <b>Only these</b>
          </span>
        </label>
        {form.allProjects ? null : (
          <div class="ws-mcp-projects">
            {props.projects.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={form.projects.includes(id)}
                  onChange={(e) => {
                    const on = (e.target as HTMLInputElement).checked;
                    set((now) => ({ projects: toggle(now.projects, id, on) }));
                  }}
                />{" "}
                {id}
              </label>
            ))}
          </div>
        )}
        <span class="ws-mcp-label">What it may do</span>
        <label class={`ws-mcp-choice ${form.everything ? "on" : ""}`}>
          <input
            type="radio"
            name="ws-mcp-rights"
            checked={form.everything}
            onChange={() => set(() => ({ everything: true }))}
          />
          <span>
            <b>Everything</b>
            <span class="ws-cn-quiet-line">Also the tools a new kodel adds.</span>
            {form.everything ? (
              <span class="ws-mcp-warn">That includes running any command on this node.</span>
            ) : null}
          </span>
        </label>
        <label class={`ws-mcp-choice ${form.everything ? "" : "on"}`}>
          <input
            type="radio"
            name="ws-mcp-rights"
            checked={!form.everything}
            onChange={() => set(() => ({ everything: false }))}
          />
          <span>
            <b>Only what I choose</b>
          </span>
        </label>
        {form.everything ? null : (
          <div class="ws-mcp-rights" id="ws-mcp-rights">
            {props.rights.filter((r) => r.more !== true).map(row)}
            <details class="ws-mcp-fold">
              <summary>More</summary>
              {props.rights.filter((r) => r.more === true).map(row)}
            </details>
          </div>
        )}
        {problem !== undefined && form.name !== "" ? <p class="ws-bad">{problem}</p> : null}
      </div>
    </Modal>
  );
}
