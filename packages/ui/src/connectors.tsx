/** @jsxImportSource preact */
/**
 * MCP connectors in the window (TASK-YX58, `docs/connectors.md`).
 *
 * - The node's settings: its catalog. Add an HTTP or a local (stdio) server, set the node's secrets it reads by name,
 *   look at its tools as they are now and approve them; nothing is served before that, and a change of how it is
 *   reached or of a tool's definition waits for a new approval. Listing a local server's tools starts its program.
 * - A project's settings: which connectors of the catalog its agents may call, and which of their tools.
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
  catalogState,
  emptyConnectorForm,
  entryOfForm,
  projectState,
  toolMark,
  transportLines,
} from "./connectors-model";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";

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

// ── the node's catalog ──────────────────────────────────────────────────────

export function NodeConnectorsSection() {
  const api = useClient();
  const [list, setList] = useState<NodeConnectorView[] | undefined>(undefined);
  const [secrets, setSecrets] = useState<NodeSecretView[]>([]);
  const [missing, setMissing] = useState(false);
  const load = async () => {
    const [connectors, nodeSecrets] = await Promise.all([api.connectors(), api.nodeSecrets()]);
    setList(connectors);
    setSecrets(nodeSecrets);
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
    <section class="ws-set-sec" id="ws-node-connectors">
      <h2 class="ws-set-h">Connectors</h2>
      <p class="ws-faint ws-set-note">
        Outside MCP servers the agents of this node's projects may call, once you approve each one
        and grant it to a project. A secret is named here, never written: the node puts it in when
        it reaches the server, and no agent sees it.
      </p>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-connectors-error">
          {error}
        </p>
      ) : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the connectors…</p>
      ) : (
        <>
          {list.length === 0 ? (
            <p class="ws-faint" id="ws-connectors-none">
              No connector yet.
            </p>
          ) : (
            <ul class="ws-plugins" id="ws-connectors">
              {list.map((c) => (
                <ConnectorItem key={c.id} connector={c} busy={busy} act={act} onError={setError} />
              ))}
            </ul>
          )}
          <AddConnector busy={busy} onAdd={(id, entry) => act(() => api.putConnector(id, entry))} />
          <NodeSecrets secrets={secrets} busy={busy} act={act} />
        </>
      )}
    </section>
  );
}

function ConnectorItem(props: {
  connector: NodeConnectorView;
  busy: boolean;
  act(work: () => Promise<unknown>): Promise<void>;
  onError(message: string | undefined): void;
}) {
  const api = useClient();
  const c = props.connector;
  const [probe, setProbe] = useState<ConnectorProbeView | undefined>(undefined);
  const [probing, setProbing] = useState(false);
  const stdio = c.entry.transport.kind === "stdio";
  const review = async () => {
    if (
      stdio &&
      !(
        globalThis.confirm?.(
          `Start "${(c.entry.transport as { command: string[] }).command.join(" ")}" on the node to list its tools?`,
        ) ?? true
      )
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
  const missing = c.secrets.filter((s) => !s.node);
  return (
    <li class="ws-plugin" data-connector={c.id} data-approved={c.approval?.fits === true}>
      <div class="ws-plugin-head">
        <b>{c.id}</b>
        <span class="ws-faint">
          {" "}
          {c.entry.title ? `${c.entry.title} · ` : ""}
          {c.entry.transport.kind === "http" ? "HTTP" : "local program"} · {catalogState(c)}
        </span>
      </div>
      <dl class="ws-conn-how">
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
      </dl>
      {c.secrets.length > 0 ? (
        <div class="ws-plugin-secrets" data-connector-secrets={c.id}>
          <span class="ws-faint">Reads the secrets </span>
          {c.secrets.map((s) => (
            <span key={s.name} data-secret={s.name} data-set={s.node}>
              <code>{s.name}</code>{" "}
              <span class={s.node ? "ws-faint" : "ws-bad"}>
                {s.node ? "set on the node" : "not set on the node"}
              </span>{" "}
            </span>
          ))}
          {missing.length > 0 ? (
            <span class="ws-faint">
              {" "}
              (set below, or in a project's Secrets for that project only)
            </span>
          ) : null}
        </div>
      ) : null}
      <div class="ws-plugin-acts">
        <button
          type="button"
          class={c.approval?.fits === true ? "ws-btn" : "ws-btn primary"}
          disabled={props.busy || probing}
          onClick={() => void (probe === undefined ? review() : setProbe(undefined))}
        >
          {probing ? "Reaching it…" : probe === undefined ? "Review the tools" : "Hide"}
        </button>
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
          class="ws-btn"
          disabled={props.busy}
          onClick={() => {
            if (globalThis.confirm?.(`Remove ${c.id} from the node, for every project?`) ?? true)
              void props.act(() => api.removeConnector(c.id));
          }}
        >
          Remove
        </button>
      </div>
      {probe !== undefined ? (
        <div class="ws-plugin-trust" id={`ws-connector-tools-${c.id}`}>
          <p class="ws-faint">
            {probe.tools.length} tool{probe.tools.length === 1 ? "" : "s"} as the server lists them
            now
            {probe.diff?.removed.length
              ? `; gone since the last approval: ${probe.diff.removed.join(", ")}`
              : ""}
            .
          </p>
          <ul class="ws-conn-tools">
            {probe.tools.map((t) => {
              const mark = toolMark(probe, t.name);
              return (
                <li key={t.name} data-tool={t.name} data-mark={mark ?? ""}>
                  <code>{t.name}</code>
                  {t.read_only === true ? <span class="ws-faint"> read-only</span> : null}
                  {mark !== undefined ? <span class="ws-bad"> {mark}</span> : null}
                  {t.description ? (
                    <span class="ws-faint"> — {t.description.split("\n")[0]}</span>
                  ) : null}
                  {t.problem ? <div class="ws-bad">{t.problem}</div> : null}
                </li>
              );
            })}
          </ul>
          <p class="ws-faint">
            {stdio
              ? "Its program runs on the node with the variables above, as the node's user."
              : "The node sends it the headers above."}{" "}
            An agent of a project you grant it to may call these tools with what it chooses.
          </p>
          <button
            type="button"
            class="ws-btn primary"
            id={`ws-connector-approve-${c.id}`}
            disabled={props.busy}
            onClick={() => {
              const shown = { config: probe.config, tools_hash: probe.tools_hash };
              setProbe(undefined);
              void props.act(() => api.approveConnector(c.id, shown));
            }}
          >
            Approve {c.id} with these {probe.tools.length} tools
          </button>
        </div>
      ) : null}
    </li>
  );
}

function AddConnector(props: {
  busy: boolean;
  onAdd(id: string, entry: Parameters<ReturnType<typeof useClient>["putConnector"]>[1]): void;
}) {
  const [form, setForm] = useState<ConnectorForm>(emptyConnectorForm());
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const field =
    (key: keyof ConnectorForm) =>
    (e: Event): void =>
      setForm({ ...form, [key]: (e.target as HTMLInputElement | HTMLTextAreaElement).value });
  return (
    <form
      class="ws-plugin-add"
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
        setForm(emptyConnectorForm());
      }}
    >
      <h3>Add a connector</h3>
      <fieldset class="ws-seg" aria-label="How it is reached">
        <button
          type="button"
          aria-pressed={form.kind === "http"}
          onClick={() => setForm({ ...form, kind: "http" })}
        >
          HTTP server
        </button>
        <button
          type="button"
          aria-pressed={form.kind === "stdio"}
          onClick={() => setForm({ ...form, kind: "stdio" })}
        >
          Local program
        </button>
      </fieldset>
      <input
        class="ws-ap-input ws-set-short"
        id="ws-connector-id"
        placeholder="github"
        aria-label="Id"
        value={form.id}
        {...PLAIN_TEXT}
        onInput={field("id")}
      />
      <input
        class="ws-ap-input"
        placeholder="Title (optional)"
        aria-label="Title"
        value={form.title}
        onInput={field("title")}
      />
      {form.kind === "http" ? (
        <>
          <input
            class="ws-ap-input"
            id="ws-connector-url"
            placeholder="https://api.example.com/mcp"
            aria-label="URL"
            value={form.url}
            {...PLAIN_TEXT}
            onInput={field("url")}
          />
          <textarea
            class="ws-ap-input ws-mono"
            id="ws-connector-headers"
            rows={2}
            placeholder={"Authorization: Bearer ${secret:GITHUB_TOKEN}"}
            aria-label="Headers, one a line"
            value={form.headers}
            {...PLAIN_TEXT}
            onInput={field("headers")}
          />
        </>
      ) : (
        <>
          <textarea
            class="ws-ap-input ws-mono"
            id="ws-connector-command"
            rows={3}
            placeholder={"npx\n-y\n@playwright/mcp@0.0.41"}
            aria-label="The program and its arguments, one a line"
            value={form.command}
            {...PLAIN_TEXT}
            onInput={field("command")}
          />
          <textarea
            class="ws-ap-input ws-mono"
            id="ws-connector-env"
            rows={2}
            placeholder={"API_KEY=${secret:API_KEY}"}
            aria-label="Variables, one a line"
            value={form.env}
            {...PLAIN_TEXT}
            onInput={field("env")}
          />
        </>
      )}
      <input
        class="ws-ap-input"
        placeholder="Serve at most these tools: get_* list_* (optional)"
        aria-label="Tools served at most"
        value={form.allow}
        {...PLAIN_TEXT}
        onInput={field("allow")}
      />
      <p class="ws-faint">
        Write a secret as <code>{"${secret:NAME}"}</code> in a header or a variable. Adding runs
        nothing: you review its tools and approve them next.
      </p>
      {problem !== undefined ? <p class="ws-bad">{problem}</p> : null}
      <button type="submit" class="ws-btn" id="ws-connector-add-submit" disabled={props.busy}>
        Add
      </button>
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
    <div class="ws-conn-secrets" id="ws-node-secrets">
      <h3>Secrets of the node</h3>
      <p class="ws-faint">
        For connectors of every project. Never shown again, never given to an agent; a project's own
        secret of the same name wins for that project.
      </p>
      {props.secrets.length > 0 ? (
        <ul class="ws-conn-secret-list">
          {props.secrets.map((s) => (
            <li key={s.name} data-node-secret={s.name}>
              <code>{s.name}</code>{" "}
              <span class="ws-faint">
                set by {s.set_by} on {new Date(s.set_at).toISOString().slice(0, 10)}
              </span>{" "}
              <button
                type="button"
                class="ws-btn"
                disabled={props.busy}
                onClick={() => {
                  if (globalThis.confirm?.(`Remove the node's secret ${s.name}?`) ?? true)
                    void props.act(() => api.removeNodeSecret(s.name));
                }}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        class="ws-ap-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!ready || props.busy) return;
          const input = { name, value };
          setValue("");
          void props.act(() => api.setNodeSecret(input));
        }}
      >
        <input
          class="ws-ap-input ws-set-short ws-mono"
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
          placeholder="value"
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
    <section class="ws-set-sec" id="ws-set-connectors">
      <h2 class="ws-set-h">Connectors</h2>
      <p class="ws-faint ws-set-note">
        The node's connectors this project's agents may call. A pipeline asks for them by name and a
        step gets no more than you grant here. The node's settings keep the catalog.
      </p>
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      {list === undefined ? (
        <p class="ws-faint">Reading the connectors…</p>
      ) : list.length === 0 ? (
        <p class="ws-faint" id="ws-set-connectors-none">
          The node has no connector yet: add one in the node's settings.
        </p>
      ) : (
        <ul class="ws-plugins" id="ws-set-connectors-list">
          {list.map((c) => (
            <GrantItem
              key={c.id}
              connector={c}
              busy={busy}
              onGrant={(tools) => act(() => api.grantConnector(project, c.id, tools))}
              onRevoke={() => act(() => api.revokeConnector(project, c.id))}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function GrantItem(props: {
  connector: ProjectConnectorView;
  busy: boolean;
  onGrant(tools: string[] | undefined): void;
  onRevoke(): void;
}) {
  const c = props.connector;
  const grant = c.facts.grant;
  const [masks, setMasks] = useState(grant === undefined || grant === "all" ? "" : grant.join(" "));
  const list = masks.split(/[\s,]+/).filter((m) => m !== "");
  return (
    <li class="ws-plugin" data-project-connector={c.id} data-granted={grant !== undefined}>
      <div class="ws-plugin-head">
        <b>{c.id}</b>
        <span class="ws-faint">
          {" "}
          {c.title ? `${c.title} · ` : ""}
          {projectState(c)}
          {grant === undefined
            ? ""
            : grant === "all"
              ? " · every approved tool"
              : ` · ${grant.join(", ")}`}
        </span>
      </div>
      {c.facts.state === "needs_secret" && c.facts.detail !== undefined ? (
        <p class="ws-faint">
          {c.facts.detail.replace(/^not set: /, "").replace(/ \(kodel [^)]*\)$/, "")} not set: set
          it in Secrets above, or on the node.
        </p>
      ) : null}
      {c.facts.state === "untrusted" ? (
        <p class="ws-faint">Approve it in the node's settings first.</p>
      ) : null}
      {c.facts.tools.length > 0 ? (
        <p class="ws-faint">
          Approved tools: <code>{c.facts.tools.join(", ")}</code>
        </p>
      ) : null}
      <form
        class="ws-ap-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!props.busy) props.onGrant(list.length === 0 ? undefined : list);
        }}
      >
        <input
          class="ws-ap-input ws-mono"
          placeholder="every approved tool, or masks: get_* list_*"
          aria-label={`Tools of ${c.id} this project may call`}
          value={masks}
          {...PLAIN_TEXT}
          onInput={(e) => setMasks((e.target as HTMLInputElement).value)}
        />
        <button
          type="submit"
          class={grant === undefined ? "ws-btn primary" : "ws-btn"}
          disabled={props.busy}
        >
          {grant === undefined ? "Grant" : "Change"}
        </button>
        {grant !== undefined ? (
          <button type="button" class="ws-btn" disabled={props.busy} onClick={props.onRevoke}>
            Revoke
          </button>
        ) : null}
      </form>
    </li>
  );
}
