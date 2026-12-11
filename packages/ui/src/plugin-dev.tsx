/** @jsxImportSource preact */
/**
 * The Plugins window (TASK-YX58, `docs/plugins.md`, "Developing a plugin on the node"): the plugins the person develops
 * on the node with an agent. A plugin's screen is the conversation with that agent in the centre and, beside it, the
 * version card: what accepting the folder now would make, and the versions accepted before. Only the person accepts a
 * version; nothing the agent writes runs anywhere until then, and a version runs only where the person uses it.
 */
import {
  ApiError,
  type DevPluginCheckView,
  type DevPluginVersionView,
  type DevPluginView,
  type NodeConnectorView,
  type PluginProposalView,
  type PluginSessionView,
} from "@kodel-ai/node-client";
import { useContext, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { ClientContext, useClient } from "./context";
import { Conversation, type ConversationOps } from "./conversation";
import { useDraft } from "./draft";
import type { NodeData } from "./node-data";
import {
  abilityLines,
  changeWord,
  checkHeadline,
  connectorOffer,
  connectorVersion,
  devPluginBadge,
  diffLabel,
  firstMessage,
  kindLabel,
  PLUGIN_KINDS,
  type PluginKind,
  type PluginTone,
  pluginIdOk,
  proposedBy,
  suggestPluginId,
} from "./plugin-dev-model";
import { PLAIN_TEXT, SEND_KEYS, sendOnEnter, useAutoGrow } from "./prompt";
import { hashOf, pluginHash, pluginsHash } from "./workspace-model";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const OLD_NODE = "This node does not develop plugins: it runs an older kodel.";
const problemOf = (e: unknown) =>
  e instanceof ApiError && e.status === 404 && e.code === "not_found" ? OLD_NODE : messageOf(e);
const MAX_TEXT = 16_000;

function Badge(props: { tone: PluginTone; text: string }) {
  return (
    <span class={`ws-cn-badge t-${props.tone}`}>
      <span class={`ws-dot d-${props.tone}`} />
      {props.text}
    </span>
  );
}

/**
 * How many plugins agents proposed and wait for the person, for the count beside Plugins in the left column; read
 * again when `key` changes (the place the person opens). A node without proposals counts none.
 */
export function usePluginProposalCount(key: string): number {
  // The left column is drawn while the window still asks for a node, before there is a client: it counts none then.
  const api = useContext(ClientContext);
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (api === undefined) {
      setCount(0);
      return;
    }
    let live = true;
    api.pluginProposals().then(
      (p) => live && setCount(p.length),
      () => live && setCount(0),
    );
    return () => {
      live = false;
    };
  }, [key, api]);
  return count;
}

// ── the list ────────────────────────────────────────────────────────────────

export function PluginsScreen(props: { proposal?: string } = {}) {
  const api = useClient();
  const [list, setList] = useState<DevPluginView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [making, setMaking] = useState(false);
  const [proposals, setProposals] = useState<PluginProposalView[]>([]);
  /** The proposal the new plugin form starts from. */
  const [from, setFrom] = useState<PluginProposalView | undefined>(undefined);
  const readProposals = () =>
    api.pluginProposals().then(
      (list) => {
        setProposals(list);
        // Opened from a card: New plugin starts from that proposal while it still waits.
        const named = list.find((p) => p.id === props.proposal);
        if (named !== undefined) {
          setFrom(named);
          setMaking(true);
        }
      },
      () => setProposals([]),
    );
  useEffect(() => {
    void readProposals();
    api.devPlugins().then(
      (plugins) => {
        setList(plugins);
        if (plugins.length === 0) setMaking(true);
      },
      (e) => setError(problemOf(e)),
    );
  }, []);
  return (
    <div class="ws-view pl-place" id="ws-plugins">
      <header class="ws-head" data-tauri-drag-region>
        <h1>Plugins</h1>
        <span class="ws-faint">on this node</span>
        <span class="ws-sp" />
        {making || list === undefined ? null : (
          <button
            type="button"
            class="ws-btn primary pl-hbtn"
            id="pd-new-open"
            onClick={() => setMaking(true)}
          >
            + New plugin
          </button>
        )}
      </header>
      <div class="pl-scroll">
        <div class="pl-col pd-col">
          <p class="ws-cn-lead">
            Tools for your agents, a task tracker, a code host: an agent writes the plugin with you
            in a folder of this node. A version runs only after you accept it, and only where you
            use it.
          </p>
          {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
          {proposals.length > 0 && !making ? (
            <Proposals
              proposals={proposals}
              onStart={(p) => {
                setFrom(p);
                setMaking(true);
              }}
              onDismissed={() => void readProposals()}
            />
          ) : null}
          {making && list !== undefined ? (
            <NewPlugin
              key={from?.id ?? "new"}
              taken={list.map((p) => p.id)}
              {...(from === undefined ? {} : { from })}
              {...(list.length > 0 || from !== undefined
                ? {
                    onCancel: () => {
                      setMaking(false);
                      setFrom(undefined);
                    },
                  }
                : {})}
            />
          ) : null}
          {list === undefined && error === undefined ? <p class="ws-faint">Reading…</p> : null}
          {list !== undefined && list.length > 0 ? (
            <div class="pd-list" id="pd-list">
              {list.map((p) => (
                <PluginRow key={p.id} plugin={p} />
              ))}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** What agents proposed to develop: each with its reason, to start developing or to dismiss. */
function Proposals(props: {
  proposals: PluginProposalView[];
  onStart(p: PluginProposalView): void;
  onDismissed(): void;
}) {
  const api = useClient();
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const dismiss = async (p: PluginProposalView) => {
    setBusy(p.id);
    setError(undefined);
    try {
      await api.dismissPluginProposal(p.id);
      props.onDismissed();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <section class="pd-proposals" id="pd-proposals">
      <h2 class="pd-h">Proposed by agents</h2>
      {props.proposals.map((p) => (
        <article key={p.id} class="ws-cn-card pd-proposal" data-proposal={p.id}>
          <div class="ws-cn-row">
            <div class="ws-cn-name">
              <b>{kindLabel(p.kind)}</b>
              <span class="ws-faint">{proposedBy(p)}</span>
            </div>
          </div>
          <p class="pd-idea-text">{p.idea}</p>
          <p class="pd-idea-text pd-why">
            <span class="pd-why-label">Why</span> {p.why}
          </p>
          <div class="ws-cn-acts ws-cn-end">
            <button
              type="button"
              class="ws-btn"
              disabled={busy !== undefined}
              onClick={() => void dismiss(p)}
            >
              Dismiss
            </button>
            <button
              type="button"
              class="ws-btn primary"
              disabled={busy !== undefined}
              onClick={() => props.onStart(p)}
            >
              Start developing
            </button>
          </div>
        </article>
      ))}
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
    </section>
  );
}

function PluginRow(props: { plugin: DevPluginView }) {
  const p = props.plugin;
  const badge = devPluginBadge(p);
  return (
    <a class="ws-cn-card pd-row" href={pluginHash(p.id)} data-plugin={p.id}>
      <div class="ws-cn-row">
        <div class="ws-cn-name">
          <b>{p.id}</b>
          {p.last === undefined ? null : (
            <span class="ws-cn-id">
              plugin:{p.id}@v{p.last}
            </span>
          )}
        </div>
        <Badge tone={badge.tone} text={badge.text} />
      </div>
      {p.problem !== undefined ? <p class="ws-bad ws-cn-error">{p.problem}</p> : null}
      {p.changed !== null && p.changed > 0 && p.last !== undefined ? (
        <p class="ws-cn-note">
          {p.changed} {p.changed === 1 ? "file" : "files"} changed, not accepted yet
        </p>
      ) : null}
    </a>
  );
}

/** A new plugin in two steps: what it is for (the known kinds first) and what it should do; its id is picked. */
function NewPlugin(props: {
  taken: string[];
  onCancel?: () => void;
  /** The agent's proposal it starts from: its kind and idea filled, its reason sent with the first message. */
  from?: PluginProposalView;
}) {
  const api = useClient();
  const [kind, setKind] = useState<PluginKind>(props.from?.kind ?? "tools");
  const [idea, setIdea] = useState(props.from?.idea ?? "");
  const [id, setId] = useState("");
  const [edited, setEdited] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  // The plugin this form made on the node: a start that failed after it is tried again without making it twice.
  const [made, setMade] = useState<string | undefined>(undefined);
  const shown = edited ? id : suggestPluginId(idea, props.taken);
  const idProblem = !pluginIdOk(shown)
    ? "Use 2 to 31 small latin letters, digits and -, starting with a letter."
    : props.taken.includes(shown)
      ? "The node has a plugin of this name."
      : undefined;
  const ready = idea.trim() !== "" && idProblem === undefined;
  const start = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (made !== shown) {
        await api.createDevPlugin({ id: shown });
        setMade(shown);
      }
      const session = await api.startPluginSession(
        shown,
        firstMessage(kind, idea, props.from?.why),
      );
      // The proposal is done with: developing it started.
      if (props.from !== undefined)
        await api.dismissPluginProposal(props.from.id).catch(() => undefined);
      location.hash = pluginHash(shown, session.id);
    } catch (e) {
      setError(problemOf(e));
      setBusy(false);
    }
  };
  return (
    <form
      class="ws-cn-card ws-cn-form pd-new"
      id="pd-new"
      onSubmit={(e) => {
        e.preventDefault();
        void start();
      }}
    >
      <div class="ws-cn-row">
        <b>New plugin</b>
      </div>
      <fieldset class="pd-kinds" id="pd-kinds">
        <legend class="pd-label">What is it?</legend>
        {PLUGIN_KINDS.map((k) => (
          <button
            key={k.id}
            type="button"
            class="pd-kind"
            aria-pressed={k.id === kind}
            data-kind={k.id}
            onClick={() => setKind(k.id)}
          >
            <b>{k.label}</b>
            <span>{k.note}</span>
          </button>
        ))}
      </fieldset>
      <label class="pd-label" for="pd-idea">
        What should it do?
      </label>
      <textarea
        class="ws-ap-input pd-idea"
        id="pd-idea"
        rows={4}
        maxLength={MAX_TEXT}
        placeholder="A tool that tells the weather of a city, from open-meteo.com"
        value={idea}
        onInput={(e) => setIdea((e.target as HTMLTextAreaElement).value)}
      />
      <span class="ws-cn-note">
        The agent reads this first, says what it will build and asks what is unclear.
      </span>
      {props.from !== undefined ? (
        <p class="pd-idea-text pd-why">
          <span class="pd-why-label">Sent with it</span> why an agent proposed it: {props.from.why}
        </p>
      ) : null}
      <label class="pd-label" for="pd-id">
        Name
      </label>
      <input
        class="ws-ap-input ws-mono"
        id="pd-id"
        value={shown}
        {...PLAIN_TEXT}
        onInput={(e) => {
          setEdited(true);
          setId((e.target as HTMLInputElement).value.trim());
        }}
      />
      {idea.trim() !== "" && idProblem !== undefined ? (
        <p class="ws-bad ws-cn-error">{idProblem}</p>
      ) : (
        <span class="ws-cn-note">Versions are named by it: plugin:{shown}@v1.</span>
      )}
      {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      <div class="ws-cn-acts ws-cn-end">
        {props.onCancel ? (
          <button type="button" class="ws-btn" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
        <button
          type="submit"
          class="ws-btn primary"
          id="pd-start"
          disabled={!ready || busy}
          title={ready ? "" : "Say what it should do first"}
        >
          {busy ? "Starting…" : "Start with an agent"}
        </button>
      </div>
    </form>
  );
}

// ── one plugin ──────────────────────────────────────────────────────────────

export function PluginScreen(props: { id: string; session?: string; data: NodeData }) {
  const api = useClient();
  const { id } = props;
  const [sessions, setSessions] = useState<PluginSessionView[] | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  /** Counts the ends of the agent's turns: the version card reads the folder again after each. */
  const [turns, setTurns] = useState(0);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    setComposing(false);
    api.pluginSessions(id).then(setSessions, (e) => setError(problemOf(e)));
  }, [id, props.session]);
  const current = props.session ?? sessions?.[0]?.id;
  return (
    <div class="ws-view pd-place" id="ws-plugin" data-plugin={id}>
      <div class="pd-main">
        {error !== undefined ? (
          <PluginMissing id={id} error={error} />
        ) : sessions === undefined ? (
          <p class="ws-faint ws-pad">Reading…</p>
        ) : current === undefined || composing ? (
          <StartConversation
            id={id}
            first={sessions.length === 0}
            {...(composing ? { onCancel: () => setComposing(false) } : {})}
          />
        ) : (
          <PluginConversation
            key={current}
            id={id}
            session={current}
            listed={sessions.find((s) => s.id === current)}
            data={props.data}
            onTurnEnd={() => setTurns((n) => n + 1)}
          />
        )}
      </div>
      <aside class="pd-side" id="pd-side">
        <div class="pd-side-head">
          <a class="ws-faint pd-back" href={pluginsHash()}>
            ← Plugins
          </a>
          <h2 class="pd-name">{id}</h2>
        </div>
        {error === undefined ? <VersionCard id={id} turns={turns} /> : null}
        {sessions !== undefined && sessions.length > 0 ? (
          <Conversations
            id={id}
            sessions={sessions}
            current={composing ? undefined : current}
            onNew={() => setComposing(true)}
          />
        ) : null}
      </aside>
    </div>
  );
}

function PluginMissing(props: { id: string; error: string }) {
  return (
    <div class="pl-col">
      <p class="ws-bad">{props.error}</p>
      <a class="ws-btn" href={pluginsHash()}>
        All plugins
      </a>
    </div>
  );
}

function PluginConversation(props: {
  id: string;
  session: string;
  listed: PluginSessionView | undefined;
  data: NodeData;
  onTurnEnd(): void;
}) {
  const api = useClient();
  const { id, session } = props;
  const ops = useMemo<ConversationOps<PluginSessionView>>(
    () => ({
      events: (handlers) => api.pluginSessionEvents(id, session, handlers),
      get: () => api.pluginSession(id, session),
      send: (text) => api.pluginSessionSend(id, session, text),
      setModel: () => Promise.reject(new Error("The model of this conversation is the node's.")),
      interrupt: () => api.pluginSessionInterrupt(id, session),
    }),
    [api, id, session],
  );
  return (
    <Conversation
      kind="plugin"
      id={session}
      listed={props.listed}
      ops={ops}
      data={props.data}
      fallback={`Developing ${id}`}
      whom="the agent"
      onTurnEnd={props.onTurnEnd}
    />
  );
}

/** The first message of a conversation about a plugin: to start one, or a new one beside the others. */
function StartConversation(props: { id: string; first: boolean; onCancel?: () => void }) {
  const api = useClient();
  const [text, setText] = useDraft(`plugin-dev.start.${props.id}`, "", (v) => v === "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const field = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(field, text);
  const send = async () => {
    if (text.trim() === "" || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const s = await api.startPluginSession(props.id, text.trim());
      setText("");
      location.hash = pluginHash(props.id, s.id);
    } catch (e) {
      setError(problemOf(e));
      setBusy(false);
    }
  };
  return (
    <div class="ws-view ws-home pd-start" id="pd-start-conv">
      <header class="ws-head" data-tauri-drag-region>
        <h1>{props.first ? `Develop ${props.id}` : "New conversation"}</h1>
        <span class="ws-sp" />
        {props.onCancel ? (
          <button type="button" class="ws-chip" onClick={props.onCancel}>
            Cancel
          </button>
        ) : null}
      </header>
      <div class="ws-homebody">
        <p class="ws-cn-lead">
          {props.first
            ? "Tell the agent what the plugin should do. It works in the plugin's folder only, tries what it writes, and tells you when a version is ready for you to accept."
            : "A new conversation starts from the folder as it is now; the agent reads it first."}
        </p>
        {error !== undefined ? <p class="ws-bad ws-cn-error">{error}</p> : null}
      </div>
      <div class="ws-composer">
        <div class="ws-comp">
          <div class="ws-cbox m-plugin">
            <textarea
              ref={field}
              id="pd-first-text"
              rows={2}
              maxLength={MAX_TEXT}
              value={text}
              placeholder="Write to the agent"
              aria-label="Message to the agent"
              {...PLAIN_TEXT}
              onInput={(e) => setText((e.target as HTMLTextAreaElement).value)}
              onKeyDown={sendOnEnter(() => void send())}
            />
            <div class="ws-cbar">
              <span class="ws-sp" />
              <button
                type="button"
                id="pd-first-send"
                class="ws-send"
                aria-label="Send"
                title={SEND_KEYS}
                disabled={busy || text.trim() === ""}
                onClick={() => void send()}
              >
                ↑
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Conversations(props: {
  id: string;
  sessions: PluginSessionView[];
  current: string | undefined;
  onNew(): void;
}) {
  return (
    <section class="ws-cn-card pd-convs" id="pd-convs">
      <div class="ws-cn-row">
        <b class="pd-h">Conversations</b>
        <span class="ws-sp" />
        <button type="button" class="ws-btn" id="pd-conv-new" onClick={props.onNew}>
          New
        </button>
      </div>
      {props.sessions.map((s) => (
        <a
          key={s.id}
          class="pd-conv"
          href={pluginHash(props.id, s.id)}
          aria-current={s.id === props.current ? "page" : undefined}
        >
          <span class={`ws-dot ${s.state === "running" ? "d-run" : "d-off"}`} />
          <span class="pd-conv-title">{s.title === "…" || s.title === "" ? s.id : s.title}</span>
        </a>
      ))}
    </section>
  );
}

// ── the version card ────────────────────────────────────────────────────────

function VersionCard(props: { id: string; turns: number }) {
  const api = useClient();
  const { id } = props;
  const [check, setCheck] = useState<DevPluginCheckView | undefined>(undefined);
  const [versions, setVersions] = useState<DevPluginVersionView[]>([]);
  const [connectors, setConnectors] = useState<NodeConnectorView[] | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [note, setNote] = useDraft(`plugin-dev.note.${id}`, "", (v) => v === "");
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState<DevPluginVersionView | undefined>(undefined);
  const load = async () => {
    const [c, v, cn] = await Promise.all([
      api.checkDevPlugin(id).then(
        (x) => {
          setProblem(undefined);
          return x;
        },
        (e) => {
          setProblem(problemOf(e));
          return undefined;
        },
      ),
      api.devPluginVersions(id).catch(() => [] as DevPluginVersionView[]),
      api.connectors().catch(() => undefined),
    ]);
    setCheck(c);
    setVersions(v);
    setConnectors(cn);
  };
  useEffect(() => {
    void load();
  }, [id, props.turns]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await load();
    } catch (e) {
      setError(
        e instanceof ApiError && e.code === "changed_since_shown"
          ? "The folder changed after you looked at it. Look at the changes again, then accept."
          : messageOf(e),
      );
      await load();
    } finally {
      setBusy(false);
    }
  };
  const accept = () =>
    act(async () => {
      if (check === undefined) return;
      const v = await api.acceptDevPlugin(id, {
        shown: check.tree,
        ...(note.trim() === "" ? {} : { note: note.trim() }),
      });
      setAccepted(v);
      setNote("");
    });

  const last = versions.at(-1);
  const tools = check?.tools ?? [];
  return (
    <>
      <section class="ws-cn-card pd-version" id="pd-version">
        <div class="ws-cn-row">
          <b class="pd-h">Version</b>
          <span class="ws-sp" />
          <button
            type="button"
            class="ws-chip"
            id="pd-check"
            disabled={busy}
            onClick={() => void act(async () => undefined)}
          >
            Look again
          </button>
        </div>
        {problem !== undefined ? (
          <>
            <Badge tone="wait" text="Cannot be accepted" />
            <p class="ws-bad ws-cn-error" id="pd-problem">
              {problem}
            </p>
            <p class="ws-cn-note">Ask the agent to fix it, then look again.</p>
          </>
        ) : check === undefined ? (
          <p class="ws-faint">Reading the folder…</p>
        ) : (
          <>
            <p class="pd-headline" id="pd-headline">
              {checkHeadline(check)}
            </p>
            {check.changes.length > 0 ? (
              <ul class="pd-changes" id="pd-changes">
                {check.changes.map((c) => (
                  <li key={c.path} data-status={c.status}>
                    <span class={`pd-st s-${c.status}`}>{changeWord(c.status)}</span>
                    <code>{c.path}</code>
                  </li>
                ))}
              </ul>
            ) : null}
            <dl class="pd-abilities" id="pd-abilities">
              {abilityLines(check).map((l) => (
                <div key={l.label}>
                  <dt>{l.label}</dt>
                  <dd>{l.value}</dd>
                </div>
              ))}
            </dl>
            {check.diff !== "" ? (
              <details class="pl-more pd-diff">
                <summary>{diffLabel(check.diff)}</summary>
                <pre class="pd-pre">{check.diff}</pre>
              </details>
            ) : null}
            {check.changes.length > 0 ? (
              <>
                <label class="pd-label" for="pd-note">
                  Note for v{check.next} <span class="ws-faint">(optional)</span>
                </label>
                <input
                  class="ws-ap-input"
                  id="pd-note"
                  maxLength={200}
                  placeholder="Adds the forecast tool"
                  value={note}
                  onInput={(e) => setNote((e.target as HTMLInputElement).value)}
                />
                <button
                  type="button"
                  class="ws-btn primary pd-accept"
                  id="pd-accept"
                  disabled={busy}
                  onClick={() => void accept()}
                >
                  Accept v{check.next}
                </button>
                <p class="ws-cn-note">
                  Its code is kept as plugin:{id}@v{check.next}, trusted on this node. Nothing runs
                  it until you use it in a connector or a task source.
                </p>
              </>
            ) : null}
          </>
        )}
        {error !== undefined ? (
          <p class="ws-bad ws-cn-error" id="pd-error">
            {error}
          </p>
        ) : null}
        {accepted !== undefined ? (
          <p class="pd-good" id="pd-accepted">
            Accepted v{accepted.version}: {accepted.ref}
          </p>
        ) : null}
        {last !== undefined ? (
          <UseAsConnector
            id={id}
            version={last}
            hasTools={tools.length > 0}
            connectors={connectors}
            busy={busy}
            act={act}
          />
        ) : null}
      </section>
      {versions.length > 0 ? (
        <Versions id={id} versions={versions} connectors={connectors} busy={busy} act={act} />
      ) : null}
    </>
  );
}

/** A plugin of tools serves agents as a connector of the catalog; the window offers it for the last version. */
function UseAsConnector(props: {
  id: string;
  version: DevPluginVersionView;
  hasTools: boolean;
  connectors: NodeConnectorView[] | undefined;
  busy: boolean;
  act(work: () => Promise<unknown>): Promise<void>;
}) {
  const api = useClient();
  const { id, version, connectors } = props;
  const offer = connectorOffer(connectors, id, version.version, props.hasTools);
  const toConnectors = hashOf({ kind: "readiness", section: "connectors" });
  if (offer.kind === "none") return null;
  if (offer.kind === "taken") {
    return (
      <p class="ws-cn-note pd-use">
        The catalog has another connector named {id}, so this plugin is not offered as one.
      </p>
    );
  }
  if (offer.kind === "current") {
    return (
      <p class="ws-cn-note pd-use" id="pd-use">
        The connector {id} runs v{version.version}. <a href={toConnectors}>Connectors</a>
      </p>
    );
  }
  const put = () =>
    props.act(async () => {
      const existing = connectors?.find((c) => c.id === id);
      await api.putConnector(
        id,
        existing === undefined
          ? { transport: { kind: "plugin", from: version.ref } }
          : {
              ...existing.entry,
              transport: { kind: "plugin", from: version.ref },
            },
      );
    });
  return (
    <div class="pd-use" id="pd-use">
      <p class="ws-cn-note">
        {offer.kind === "add"
          ? `Its tools reach agents as a connector. Add v${version.version} to the catalog, then approve its tools and grant it to a project in Connectors.`
          : `The connector ${id} runs v${offer.from}. Move it to v${version.version}; its tools wait for your approval again.`}
      </p>
      <div class="ws-cn-acts">
        <button
          type="button"
          class="ws-btn"
          id="pd-connector"
          disabled={props.busy}
          onClick={() => void put()}
        >
          {offer.kind === "add" ? "Add to connectors" : `Use v${version.version}`}
        </button>
        <a class="ws-btn" href={toConnectors}>
          Connectors
        </a>
      </div>
    </div>
  );
}

function Versions(props: {
  id: string;
  versions: DevPluginVersionView[];
  connectors: NodeConnectorView[] | undefined;
  busy: boolean;
  act(work: () => Promise<unknown>): Promise<void>;
}) {
  const api = useClient();
  const { id, connectors } = props;
  const connector = connectors?.find((c) => c.id === id);
  const runsVersion = connector === undefined ? undefined : connectorVersion(connector, id);
  return (
    <section class="ws-cn-card pd-versions" id="pd-versions">
      <div class="ws-cn-row">
        <b class="pd-h">Accepted versions</b>
      </div>
      {[...props.versions].reverse().map((v) => (
        <div key={v.version} class="pd-v" data-version={v.version}>
          <div class="ws-cn-row">
            <div class="ws-cn-name">
              <b>v{v.version}</b>
              <span class="ws-faint">
                {v.accepted_at.slice(0, 10)} · {v.by}
              </span>
            </div>
            {runsVersion === v.version ? <Badge tone="done" text="In the connector" /> : null}
          </div>
          {v.note !== undefined ? <p class="pd-v-note">{v.note}</p> : null}
          <div class="ws-cn-row">
            <code class="ws-cn-id">{v.ref}</code>
            <span class="ws-sp" />
            {runsVersion !== undefined && runsVersion !== v.version && connector !== undefined ? (
              <button
                type="button"
                class="ws-chip"
                disabled={props.busy}
                title={`Make the connector ${id} run this version; it runs v${runsVersion}`}
                onClick={() =>
                  void props.act(() =>
                    api.putConnector(id, {
                      ...connector.entry,
                      transport: { kind: "plugin", from: v.ref },
                    }),
                  )
                }
              >
                Use
              </button>
            ) : null}
            <button
              type="button"
              class="ws-chip"
              disabled={props.busy}
              title="Put this version's files back in the folder, to go on from it"
              onClick={() => {
                if (
                  !confirm(
                    `Put the files of v${v.version} back in the folder of ${id}? Changes in the folder that are in no version are lost.`,
                  )
                )
                  return;
                void props.act(() => api.restoreDevPlugin(id, v.version));
              }}
            >
              Restore files
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
