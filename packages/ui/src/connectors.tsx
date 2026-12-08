/** @jsxImportSource preact */
/**
 * MCP connectors in the window (TASK-YX58, `docs/connectors.md`).
 *
 * - The node's settings: its catalog. Add an HTTP or a local (stdio) server, set the node's secrets it reads by name,
 *   look at its tools as they are now and approve them; nothing is served before that, and a change of how it is
 *   reached or of a tool's definition waits for a new approval. Listing a local server's tools starts its program.
 * - A project's settings: which connectors of the catalog its agents may call, and which of their tools.
 *
 * A list a person scans: one card a connector, its state as a dot and a few words, how it is reached on one line,
 * the one thing to do now as the button that stands out; the rest behind Details.
 */
import type {
  ConnectorProbeView,
  NodeConnectorView,
  NodeSecretView,
  ProjectConnectorView,
} from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import {
  type ConnectorForm,
  catalogBadge,
  emptyConnectorForm,
  entryOfForm,
  missingSecrets,
  projectBadge,
  reachLine,
  type Tone,
  toolMark,
  transportLines,
} from "./connectors-model";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";
import { ToolWorkshop } from "./tool-workshop";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function useBusy(load: () => Promise<unknown>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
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
  return { busy, error, setError, act };
}

function Badge(props: { tone: Tone; text: string }) {
  return (
    <span class={`ws-cn-badge t-${props.tone}`}>
      <span class={`ws-dot d-${props.tone}`} />
      {props.text}
    </span>
  );
}

// ── the node's catalog ──────────────────────────────────────────────────────

export function NodeConnectorsSection() {
  const api = useClient();
  const [list, setList] = useState<NodeConnectorView[] | undefined>(undefined);
  const [secrets, setSecrets] = useState<NodeSecretView[]>([]);
  const [missing, setMissing] = useState(false);
  const [adding, setAdding] = useState(false);
  /** The tool workshop: a new tool (no id) or one to edit. */
  const [workshop, setWorkshop] = useState<{ id?: string } | undefined>(undefined);
  const [ownTools, setOwnTools] = useState<string[]>([]);
  const load = async () => {
    const [connectors, nodeSecrets] = await Promise.all([api.connectors(), api.nodeSecrets()]);
    setList(connectors);
    setSecrets(nodeSecrets);
    // An older node has no workshop: its tools are simply not listed.
    setOwnTools(
      await api
        .ownTools()
        .then((tools) => tools.map((t) => t.id))
        .catch(() => []),
    );
  };
  const { busy, error, setError, act } = useBusy(load);
  useEffect(() => {
    load().catch((e) => {
      // A node without connectors (an older kodel) shows nothing of them.
      if (/not_found|404/.test(messageOf(e))) setMissing(true);
      else setError(messageOf(e));
    });
  }, []);
  if (missing) return null;
  return (
    <section class="ws-set-sec ws-cn" id="ws-node-connectors">
      <div class="ws-cn-head">
        <div>
          <h2 class="ws-set-h">Connectors</h2>
          <p class="ws-cn-lead">
            MCP servers your agents may call. Each serves nothing until you approve its tools, and
            only to projects you grant it to.
          </p>
        </div>
        {adding || workshop !== undefined ? null : (
          <div class="ws-cn-acts">
            <button type="button" class="ws-btn" id="ws-tool-open" onClick={() => setWorkshop({})}>
              Write a tool
            </button>
            <button
              type="button"
              class="ws-btn"
              id="ws-connector-add-open"
              onClick={() => setAdding(true)}
            >
              Add connector
            </button>
          </div>
        )}
      </div>
      {workshop !== undefined ? (
        <ToolWorkshop
          {...(workshop.id === undefined ? {} : { id: workshop.id })}
          onClose={() => {
            setWorkshop(undefined);
            void load();
          }}
          onConnected={() => void load()}
        />
      ) : null}
      {ownTools.length > 0 && workshop === undefined ? (
        <div class="ws-cn-own" id="ws-own-tools">
          <span class="ws-cn-quiet-line">Your tools</span>
          {ownTools.map((id) => (
            <button key={id} type="button" class="ws-btn" onClick={() => setWorkshop({ id })}>
              Edit {id}
            </button>
          ))}
        </div>
      ) : null}
      {error !== undefined ? (
        <p class="ws-bad ws-cn-error" id="ws-connectors-error">
          {error}
        </p>
      ) : null}
      {adding ? (
        <AddConnector
          busy={busy}
          onCancel={() => setAdding(false)}
          onAdd={(id, entry) => {
            setAdding(false);
            void act(() => api.putConnector(id, entry));
          }}
        />
      ) : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the connectors…</p>
      ) : list.length === 0 ? (
        adding ? null : (
          <p class="ws-cn-empty" id="ws-connectors-none">
            No connector yet.
          </p>
        )
      ) : (
        <div class="ws-cn-list" id="ws-connectors">
          {list.map((c) => (
            <ConnectorCard key={c.id} connector={c} busy={busy} act={act} onError={setError} />
          ))}
        </div>
      )}
      {list !== undefined ? <NodeSecrets secrets={secrets} busy={busy} act={act} /> : null}
    </section>
  );
}

function ConnectorCard(props: {
  connector: NodeConnectorView;
  busy: boolean;
  act(work: () => Promise<unknown>): Promise<void>;
  onError(message: string | undefined): void;
}) {
  const api = useClient();
  const c = props.connector;
  const [probe, setProbe] = useState<ConnectorProbeView | undefined>(undefined);
  const [probing, setProbing] = useState(false);
  const [open, setOpen] = useState(false);
  const stdio = c.entry.transport.kind === "stdio";
  const badge = catalogBadge(c);
  const needsApproval = c.approval?.fits !== true;
  const missing = c.secrets.filter((s) => !s.node).map((s) => s.name);
  const review = async () => {
    if (
      stdio &&
      !(globalThis.confirm?.(`Start "${reachLine(c)}" on the node to list its tools?`) ?? true)
    ) {
      return;
    }
    setProbing(true);
    props.onError(undefined);
    try {
      setProbe(await api.probeConnector(c.id));
    } catch (e) {
      props.onError(messageOf(e));
    } finally {
      setProbing(false);
    }
  };
  return (
    <article class="ws-cn-card" data-connector={c.id} data-approved={!needsApproval}>
      <div class="ws-cn-row">
        <div class="ws-cn-name">
          <b>{c.entry.title ?? c.id}</b>
          {c.entry.title ? <span class="ws-cn-id">{c.id}</span> : null}
          <span class="ws-cn-kind">
            {c.entry.transport.kind === "plugin" ? "Own tools" : stdio ? "Local" : "HTTP"}
          </span>
        </div>
        <Badge {...badge} />
        <div class="ws-cn-acts">
          {probe === undefined ? (
            <button
              type="button"
              class={needsApproval ? "ws-btn primary" : "ws-btn"}
              disabled={props.busy || probing}
              onClick={() => void review()}
            >
              {probing ? "Reaching it…" : needsApproval ? "Review & approve" : "Review tools"}
            </button>
          ) : null}
          <button
            type="button"
            class="ws-btn ws-cn-more"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? "Less" : "Details"}
          </button>
        </div>
      </div>
      {open ? null : (
        <div class="ws-cn-reach" title={reachLine(c)}>
          {reachLine(c)}
        </div>
      )}
      {missing.length > 0 ? (
        <div class="ws-cn-warn">
          <span class="ws-dot d-wait" /> Needs <code>{missing.join(", ")}</code>: set it below for
          every project, or in a project's Secrets for that one.
        </div>
      ) : null}
      <div class="ws-cn-manager">
        <span class="ws-cn-quiet-line">The node's manager</span>
        <fieldset class="ws-seg" aria-label={`Whether the node's manager may call ${c.id}`}>
          <button
            type="button"
            aria-pressed={c.manager === undefined}
            disabled={props.busy}
            onClick={() => {
              if (c.manager !== undefined) void props.act(() => api.revokeManagerConnector(c.id));
            }}
          >
            Off
          </button>
          <button
            type="button"
            aria-pressed={c.manager !== undefined}
            disabled={props.busy}
            onClick={() => {
              if (c.manager === undefined) void props.act(() => api.grantManagerConnector(c.id));
            }}
          >
            {Array.isArray(c.manager) ? c.manager.join(", ") : "All tools"}
          </button>
        </fieldset>
      </div>
      {open ? (
        <div class="ws-cn-details">
          <dl class="ws-cn-dl">
            {transportLines(c.entry).map(([k, v], i) => (
              <div key={`${k}${i}`}>
                <dt>{k}</dt>
                <dd>
                  <code>{v}</code>
                </dd>
              </div>
            ))}
            {c.entry.tools ? (
              <div>
                <dt>Serves at most</dt>
                <dd>
                  <code>{c.entry.tools.allow.join(", ")}</code>
                </dd>
              </div>
            ) : null}
            {c.approval !== undefined ? (
              <div>
                <dt>Approved</dt>
                <dd>
                  {c.approval.at.slice(0, 10)} by {c.approval.by}
                  {c.approval.served.length > 0 ? (
                    <>
                      {" · "}
                      <code>{c.approval.served.join(", ")}</code>
                    </>
                  ) : null}
                </dd>
              </div>
            ) : null}
          </dl>
          <div class="ws-cn-quiet">
            {c.approval !== undefined ? (
              <button
                type="button"
                class="ws-btn"
                disabled={props.busy}
                onClick={() => {
                  if (globalThis.confirm?.(`Stop serving ${c.id} to every project?`) ?? true)
                    void props.act(() => api.unapproveConnector(c.id));
                }}
              >
                Withdraw approval
              </button>
            ) : null}
            <button
              type="button"
              class="ws-btn ws-cn-danger"
              disabled={props.busy}
              onClick={() => {
                if (
                  globalThis.confirm?.(`Remove ${c.id} from the node, for every project?`) ??
                  true
                )
                  void props.act(() => api.removeConnector(c.id));
              }}
            >
              Remove
            </button>
          </div>
        </div>
      ) : null}
      {probe !== undefined ? (
        <ToolReview
          id={c.id}
          probe={probe}
          kind={c.entry.transport.kind}
          busy={props.busy}
          onCancel={() => setProbe(undefined)}
          onApprove={() => {
            const shown = { config: probe.config, tools_hash: probe.tools_hash };
            setProbe(undefined);
            void props.act(() => api.approveConnector(c.id, shown));
          }}
        />
      ) : null}
    </article>
  );
}

function ToolReview(props: {
  id: string;
  probe: ConnectorProbeView;
  kind: "http" | "stdio" | "plugin";
  busy: boolean;
  onCancel(): void;
  onApprove(): void;
}) {
  const { probe } = props;
  const served = probe.tools.filter((t) => t.problem === undefined).length;
  return (
    <div class="ws-cn-review" id={`ws-connector-tools-${props.id}`}>
      <div class="ws-cn-review-head">
        <b>
          {probe.tools.length} tool{probe.tools.length === 1 ? "" : "s"}
        </b>
        <span class="ws-faint">as the server lists them now</span>
      </div>
      <table class="ws-cn-tools">
        <tbody>
          {probe.tools.map((t) => {
            const mark = toolMark(probe, t.name);
            return (
              <tr key={t.name} data-tool={t.name} data-mark={mark ?? ""}>
                <td class="ws-cn-tool">
                  <code title={t.name}>{t.name}</code>
                </td>
                <td class="ws-cn-tags">
                  {mark !== undefined ? <span class={`ws-cn-tag g-${mark}`}>{mark}</span> : null}
                  {t.read_only === true ? <span class="ws-cn-tag">read-only</span> : null}
                  {t.problem !== undefined ? (
                    <span class="ws-cn-tag g-bad" title={t.problem}>
                      not served
                    </span>
                  ) : null}
                </td>
                <td class="ws-cn-desc" title={t.description}>
                  {t.description?.split("\n")[0] ?? ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {probe.diff?.removed.length ? (
        <p class="ws-cn-note">
          Gone since the last approval: <code>{probe.diff.removed.join(", ")}</code>
        </p>
      ) : null}
      <div class="ws-cn-review-foot">
        <span class="ws-cn-note">
          {props.kind === "plugin"
            ? "Its code runs on the node in a process of its own, with the variables its manifest names; a changed file needs a new approval."
            : props.kind === "stdio"
              ? "Its program runs on the node, in the node's sandbox."
              : "The node sends it the headers in Details."}{" "}
          Agents of granted projects call these tools with what they choose.
        </span>
        <div class="ws-cn-acts">
          <button type="button" class="ws-btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button
            type="button"
            class="ws-btn primary"
            id={`ws-connector-approve-${props.id}`}
            disabled={props.busy}
            onClick={props.onApprove}
          >
            Approve {served} tool{served === 1 ? "" : "s"}
          </button>
        </div>
      </div>
    </div>
  );
}

function AddConnector(props: {
  busy: boolean;
  onCancel(): void;
  onAdd(id: string, entry: Parameters<ReturnType<typeof useClient>["putConnector"]>[1]): void;
}) {
  const [form, setForm] = useState<ConnectorForm>(emptyConnectorForm());
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const field =
    (key: keyof ConnectorForm) =>
    (e: Event): void =>
      setForm({ ...form, [key]: (e.target as HTMLInputElement | HTMLTextAreaElement).value });
  const http = form.kind === "http";
  return (
    <form
      class="ws-cn-card ws-cn-form"
      id="ws-connector-add"
      onSubmit={(e) => {
        e.preventDefault();
        if (props.busy) return;
        const made = entryOfForm(form);
        if (typeof made === "string") {
          setProblem(made);
          return;
        }
        setProblem(undefined);
        props.onAdd(made.id, made.entry);
      }}
    >
      <div class="ws-cn-row">
        <b>New connector</b>
        <fieldset class="ws-seg" aria-label="How it is reached">
          <button
            type="button"
            aria-pressed={http}
            onClick={() => setForm({ ...form, kind: "http" })}
          >
            HTTP server
          </button>
          <button
            type="button"
            aria-pressed={!http}
            onClick={() => setForm({ ...form, kind: "stdio" })}
          >
            Local program
          </button>
        </fieldset>
      </div>
      <div class="ws-cn-grid">
        <label>
          <span>Id</span>
          <input
            class="ws-ap-input ws-mono"
            id="ws-connector-id"
            placeholder="github"
            value={form.id}
            {...PLAIN_TEXT}
            onInput={field("id")}
          />
        </label>
        <label>
          <span>Title</span>
          <input
            class="ws-ap-input"
            placeholder="GitHub (optional)"
            value={form.title}
            onInput={field("title")}
          />
        </label>
        {http ? (
          <>
            <label class="ws-cn-wide">
              <span>URL</span>
              <input
                class="ws-ap-input ws-mono"
                id="ws-connector-url"
                placeholder="https://api.example.com/mcp"
                value={form.url}
                {...PLAIN_TEXT}
                onInput={field("url")}
              />
            </label>
            <label class="ws-cn-wide">
              <span>Headers</span>
              <textarea
                class="ws-ap-input ws-mono"
                id="ws-connector-headers"
                rows={2}
                placeholder={"Authorization: Bearer ${secret:GITHUB_TOKEN}"}
                value={form.headers}
                {...PLAIN_TEXT}
                onInput={field("headers")}
              />
            </label>
          </>
        ) : (
          <>
            <label class="ws-cn-wide">
              <span>Command, one word a line</span>
              <textarea
                class="ws-ap-input ws-mono"
                id="ws-connector-command"
                rows={3}
                placeholder={"npx\n-y\n@playwright/mcp@0.0.41"}
                value={form.command}
                {...PLAIN_TEXT}
                onInput={field("command")}
              />
            </label>
            <label class="ws-cn-wide">
              <span>Variables</span>
              <textarea
                class="ws-ap-input ws-mono"
                id="ws-connector-env"
                rows={2}
                placeholder={"API_KEY=${secret:API_KEY}"}
                value={form.env}
                {...PLAIN_TEXT}
                onInput={field("env")}
              />
            </label>
          </>
        )}
        <label class="ws-cn-wide">
          <span>Serve at most</span>
          <input
            class="ws-ap-input ws-mono"
            placeholder="get_* list_* (optional)"
            value={form.allow}
            {...PLAIN_TEXT}
            onInput={field("allow")}
          />
        </label>
      </div>
      <p class="ws-cn-note">
        Write a secret as <code>{"${secret:NAME}"}</code>. Adding runs nothing.
      </p>
      {problem !== undefined ? <p class="ws-bad ws-cn-error">{problem}</p> : null}
      <div class="ws-cn-acts ws-cn-end">
        <button type="button" class="ws-btn" onClick={props.onCancel}>
          Cancel
        </button>
        <button
          type="submit"
          class="ws-btn primary"
          id="ws-connector-add-submit"
          disabled={props.busy}
        >
          Add
        </button>
      </div>
    </form>
  );
}

function NodeSecrets(props: {
  secrets: NodeSecretView[];
  busy: boolean;
  act(work: () => Promise<unknown>): Promise<void>;
}) {
  const api = useClient();
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const ready = /^[A-Z_][A-Z0-9_]{0,127}$/.test(name) && value !== "";
  return (
    <div class="ws-cn-secrets" id="ws-node-secrets">
      <h3 class="ws-cn-sub">Secrets of the node</h3>
      <p class="ws-cn-note">
        For every project's connectors. Never shown again, never given to an agent.
      </p>
      {props.secrets.length > 0 ? (
        <div class="ws-cn-secret-list">
          {props.secrets.map((s) => (
            <div class="ws-cn-secret" key={s.name} data-node-secret={s.name}>
              <code>{s.name}</code>
              <span class="ws-faint">
                {s.set_by} · {new Date(s.set_at).toISOString().slice(0, 10)}
              </span>
              <button
                type="button"
                class="ws-btn ws-cn-danger"
                disabled={props.busy}
                onClick={() => {
                  if (globalThis.confirm?.(`Remove the node's secret ${s.name}?`) ?? true)
                    void props.act(() => api.removeNodeSecret(s.name));
                }}
              >
                Remove
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <form
        class="ws-cn-secret-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || props.busy) return;
          const input = { name, value };
          setValue("");
          setName("");
          void props.act(() => api.setNodeSecret(input));
        }}
      >
        <input
          class="ws-ap-input ws-mono"
          id="ws-node-secret-name"
          placeholder="NAME"
          aria-label="Name"
          value={name}
          {...PLAIN_TEXT}
          onInput={(e) => setName((e.target as HTMLInputElement).value.trim().toUpperCase())}
        />
        <input
          class="ws-ap-input"
          id="ws-node-secret-value"
          type="password"
          placeholder="Value"
          aria-label="Value"
          autocomplete="off"
          value={value}
          onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <button type="submit" class="ws-btn" disabled={props.busy || !ready}>
          Set
        </button>
      </form>
    </div>
  );
}

// ── a project's grants ──────────────────────────────────────────────────────

export function ProjectConnectorsSection(props: { project: string }) {
  const api = useClient();
  const { project } = props;
  const [list, setList] = useState<ProjectConnectorView[] | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const load = async () => setList(await api.projectConnectors(project));
  const { busy, error, setError, act } = useBusy(load);
  useEffect(() => {
    setList(undefined);
    load().catch((e) => {
      if (/not_found|404/.test(messageOf(e))) setMissing(true);
      else setError(messageOf(e));
    });
  }, [project]);
  if (missing) return null;
  return (
    <section class="ws-set-sec ws-cn" id="ws-set-connectors">
      <div class="ws-cn-head">
        <div>
          <h2 class="ws-set-h">Connectors</h2>
          <p class="ws-cn-lead">
            Which of the node's MCP servers this project's agents may call. A step never gets more.
          </p>
        </div>
      </div>
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the connectors…</p>
      ) : list.length === 0 ? (
        <p class="ws-cn-empty" id="ws-set-connectors-none">
          The node has no connector yet. Add one in the node's settings.
        </p>
      ) : (
        <div class="ws-cn-list" id="ws-set-connectors-list">
          {list.map((c) => (
            <GrantCard
              key={c.id}
              connector={c}
              busy={busy}
              onGrant={(tools) => act(() => api.grantConnector(project, c.id, tools))}
              onRevoke={() => act(() => api.revokeConnector(project, c.id))}
            />
          ))}
        </div>
      )}
    </section>
  );
}

type GrantMode = "off" | "all" | "some";

function GrantCard(props: {
  connector: ProjectConnectorView;
  busy: boolean;
  onGrant(tools: string[] | undefined): void;
  onRevoke(): void;
}) {
  const c = props.connector;
  const grant = c.facts.grant;
  const mode: GrantMode = grant === undefined ? "off" : grant === "all" ? "all" : "some";
  const [masks, setMasks] = useState(Array.isArray(grant) ? grant.join(" ") : "");
  const [editing, setEditing] = useState(false);
  const list = masks.split(/[\s,]+/).filter((m) => m !== "");
  const badge = projectBadge(c);
  const secrets = missingSecrets(c);
  const shown: GrantMode = editing ? "some" : mode;
  const choose = (next: GrantMode) => {
    if (next === "off") {
      setEditing(false);
      if (mode !== "off") props.onRevoke();
    } else if (next === "all") {
      setEditing(false);
      if (mode !== "all") props.onGrant(undefined);
    } else {
      setEditing(!editing || mode !== "some");
    }
  };
  return (
    <article class="ws-cn-card" data-project-connector={c.id} data-granted={grant !== undefined}>
      <div class="ws-cn-row">
        <div class="ws-cn-name">
          <b>{c.title ?? c.id}</b>
          {c.title ? <span class="ws-cn-id">{c.id}</span> : null}
          <span class="ws-cn-kind">
            {c.transport === "plugin" ? "Own tools" : c.transport === "stdio" ? "Local" : "HTTP"}
          </span>
        </div>
        <Badge {...badge} />
        <fieldset class="ws-seg ws-cn-acts" aria-label={`Tools of ${c.id} this project may call`}>
          {(["off", "all", "some"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={shown === m}
              disabled={props.busy}
              onClick={() => choose(m)}
            >
              {m === "off" ? "Off" : m === "all" ? "All tools" : "Some"}
            </button>
          ))}
        </fieldset>
      </div>
      {c.facts.state === "untrusted" ? (
        <div class="ws-cn-quiet-line">Approve it in the node's settings to use it here.</div>
      ) : null}
      {secrets.length > 0 ? (
        <div class="ws-cn-warn">
          <span class="ws-dot d-wait" /> Needs <code>{secrets.join(", ")}</code>: set it in Secrets
          above, or on the node.
        </div>
      ) : null}
      {editing ? (
        <form
          class="ws-cn-masks"
          onSubmit={(e) => {
            e.preventDefault();
            if (props.busy || list.length === 0) return;
            setEditing(false);
            props.onGrant(list);
          }}
        >
          <input
            class="ws-ap-input ws-mono"
            placeholder="get_* list_*"
            aria-label={`Tool names or masks of ${c.id}`}
            value={masks}
            {...PLAIN_TEXT}
            onInput={(e) => setMasks((e.target as HTMLInputElement).value)}
          />
          <button type="submit" class="ws-btn primary" disabled={props.busy || list.length === 0}>
            Save
          </button>
        </form>
      ) : null}
      {c.facts.tools.length > 0 ? (
        <div class="ws-cn-reach" title={c.facts.tools.join(", ")}>
          {c.facts.tools.length} approved: {c.facts.tools.join(", ")}
        </div>
      ) : null}
    </article>
  );
}
