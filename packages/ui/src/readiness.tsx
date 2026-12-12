/** @jsxImportSource preact */
/**
 * Whether the node can work on its own, with the laptop closed (`GET /v1/node/readiness`, `docs/daemon.md`, "On a
 * server"): its engines installed and signed in, git's access to the repositories of its projects, the folders the
 * agents work in trusted, and whether it can start an agent in each project. One compact row a thing, with what to
 * do about it on the node's machine. It only reads, so a remote node answers it too.
 */
import type { ReadinessGroup, ReadinessItem, ReadinessState } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient, usePlatform } from "./context";
import { ManagerSettingsSection } from "./manager-settings";
import { McpAccessSection } from "./mcp-access";
import { NodeSettingsSection } from "./node-settings";
import { NodeUpdateSection } from "./node-update";
import {
  checkingText,
  GaveUp,
  type GroupSlot,
  gaveUpText,
  groupCheckingText,
  groupGaveUpText,
  READINESS_GIVE_UP_MS,
  slotsOf,
  slotsSummary,
} from "./readiness-model";
import { SectionHead, SettingsFrame } from "./settings-frame";
import { type NodeSection, nodeSection } from "./settings-menu";
import { VoiceSettingsSection } from "./voice-settings";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

const DOT: Record<ReadinessState, string> = {
  ok: "d-done",
  problem: "d-fail",
  unknown: "d-wait",
  off: "d-none",
};

const SAID: Record<ReadinessState, string> = {
  ok: "holds",
  problem: "a problem",
  unknown: "not known",
  off: "not set up",
};

/** The node's settings: one section of them in the frame of the settings. */
export function ReadinessScreen(props: { section?: string; project?: string; projects: string[] }) {
  const platform = usePlatform();
  const section: NodeSection = nodeSection(props.section, platform.nodeSettings !== undefined);
  return (
    <SettingsFrame
      scope="node"
      section={section}
      projects={props.projects}
      {...(props.project === undefined ? {} : { project: props.project })}
    >
      <div id="ws-readiness" data-section={section}>
        {section === "readiness" ? <ReadinessSection /> : null}
        {section === "github" ? <NodeSettingsSection part="github" /> : null}
        {section === "folder" ? <NodeSettingsSection part="folder" /> : null}
        {section === "devices" ? <PairDevice /> : null}
        {section === "mcp" ? <McpAccessSection /> : null}
        {section === "connectors" ? <NodeSettingsSection part="connectors" /> : null}
        {section === "manager" ? <ManagerSettingsSection /> : null}
        {section === "voice" ? <VoiceSettingsSection /> : null}
        {section === "kodel" ? <NodeUpdateSection /> : null}
        {section === "app" ? platform.nodeSettings : null}
      </div>
    </SettingsFrame>
  );
}

function ReadinessSection() {
  const api = useClient();
  const platform = usePlatform();
  // The machine's groups once in; then each project's group as it comes in, side by side.
  const [machine, setMachine] = useState<ReadinessGroup[] | undefined>(undefined);
  const [projects, setProjects] = useState<GroupSlot[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(true);
  const [round, setRound] = useState(0);

  const [started, setStarted] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError(undefined);
    setMachine(undefined);
    setProjects([]);
    const from = Date.now();
    setStarted(from);
    setNow(from);
    // The time each group has waited is shown, and each wait has an end: a fetch in a browser has none of its own.
    const tick = setInterval(() => live && setNow(Date.now()), 1000);
    const timers: ReturnType<typeof setTimeout>[] = [];
    const limited = <T,>(asked: Promise<T>): Promise<T> =>
      Promise.race([
        asked,
        new Promise<T>((_, reject) => {
          timers.push(setTimeout(() => reject(new GaveUp()), READINESS_GIVE_UP_MS));
        }),
      ]);
    const end = () => {
      clearInterval(tick);
      for (const t of timers) clearTimeout(t);
      if (live) setBusy(false);
    };
    const put = (slot: GroupSlot) =>
      live && setProjects((old) => old.map((s) => (s.key === slot.key ? slot : s)));
    limited(api.readinessMachine())
      .then(async (m) => {
        if (!live) return;
        setMachine(m.groups);
        const at = Date.now();
        setProjects(
          m.projects.map((id): GroupSlot => ({ key: id, title: id, state: "checking", from: at })),
        );
        await Promise.allSettled(
          m.projects.map((id) =>
            limited(api.readinessProject(id)).then(
              (group) => put({ key: id, title: id, state: "done", group }),
              (e: unknown) =>
                put({
                  key: id,
                  title: id,
                  state: "failed",
                  message:
                    e instanceof GaveUp
                      ? groupGaveUpText(`Project ${id}`)
                      : `Project ${id}: ${messageOf(e)}`,
                }),
            ),
          ),
        );
      })
      .catch((e: unknown) => {
        if (!live) return;
        const code = (e as { code?: string }).code;
        setError(
          e instanceof GaveUp
            ? gaveUpText()
            : code === "not_found"
              ? "This node does not check its readiness: update kodel on its machine."
              : messageOf(e),
        );
      })
      .finally(end);
    return () => {
      live = false;
      end();
    };
  }, [round]);

  const slots = machine === undefined ? [] : slotsOf(machine, projects);
  const summary = slotsSummary(slots);
  const name = platform.nodeName ?? "This node";
  const where = platform.remoteNode === undefined ? "this computer" : platform.remoteNode;
  return (
    <>
      <SectionHead
        title="Readiness"
        lead={`Can ${name === "This node" ? "the node" : name} on ${where} run tasks on its own, with nobody at its machine? What to do is done there.`}
      >
        {summary !== undefined ? (
          <span
            class={summary.ready ? "ws-rd-ok" : busy ? "ws-faint" : "ws-bad"}
            id="ws-rd-verdict"
            data-ready={summary.ready}
          >
            {summary.text}
          </span>
        ) : null}
        <button
          type="button"
          class="ws-btn"
          id="ws-rd-again"
          disabled={busy}
          onClick={() => setRound((n) => n + 1)}
        >
          {busy ? "Checking…" : "Check again"}
        </button>
      </SectionHead>
      {error !== undefined ? (
        <p class="ws-bad" id="ws-rd-error">
          {error}
        </p>
      ) : machine === undefined ? (
        <p class="ws-faint" id="ws-rd-checking">
          {checkingText(now - started)}
        </p>
      ) : (
        slots.map((slot) => (
          <section
            key={slot.key}
            class="ws-set-sec ws-rd-group"
            data-group={slot.state === "done" ? (slot.group.project ?? slot.group.title) : slot.key}
            data-state={slot.state}
          >
            <h3 class="ws-rd-gh">
              {slot.state === "done" && slot.group.project === undefined
                ? slot.title
                : `Project ${slot.title}`}
            </h3>
            {slot.state === "done" ? (
              slot.group.items.map((it) => <Item key={it.id} item={it} />)
            ) : slot.state === "checking" ? (
              <p class="ws-faint">{groupCheckingText(now - slot.from)}</p>
            ) : (
              <p class="ws-bad">{slot.message}</p>
            )}
          </section>
        ))
      )}
    </>
  );
}

/** A one-time code for another device (TASK-PSBC): any paired device may bring in another one, for five minutes. */
function PairDevice() {
  const api = useClient();
  const [code, setCode] = useState<{ code: string; expiresAt: number } | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const issue = async () => {
    setBusy(true);
    setError(undefined);
    try {
      setCode(await api.pairingCode());
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section id="ws-pair-device">
      <SectionHead
        title="Devices"
        lead="A code pairs one more device with this node: the desktop app (Connect a remote node) or a browser at the node's address. It works once, for five minutes."
      />
      {code !== undefined ? (
        <p>
          <code id="ws-pair-code" class="ws-mono">
            {code.code}
          </code>{" "}
          <span class="ws-faint">
            until {new Date(code.expiresAt).toLocaleTimeString([], { timeStyle: "short" })}
          </span>
        </p>
      ) : null}
      {error !== undefined ? <p class="ws-bad">{error}</p> : null}
      <button type="button" class="ws-btn" id="ws-pair-issue" disabled={busy} onClick={issue}>
        {code === undefined ? "Make a pairing code" : "Make another"}
      </button>
    </section>
  );
}

function Item(props: { item: ReadinessItem }) {
  const { item } = props;
  const showFix = item.fix !== undefined && (item.state === "problem" || item.state === "unknown");
  return (
    <div class="ws-srow ws-rd-row" data-item={item.id} data-state={item.state}>
      <div class="ws-srow-name">
        <span class={`ws-dot ${DOT[item.state]}`} title={SAID[item.state]} />
        <span>{item.label}</span>
      </div>
      <div class="ws-rd-val">
        {item.value !== undefined ? <span class="ws-rd-found">{withCode(item.value)}</span> : null}
        {showFix ? <span class="ws-faint ws-rd-fix">{withCode(item.fix ?? "")}</span> : null}
      </div>
    </div>
  );
}

/** The node writes a command between backticks: shown as code, the rest as text. */
function withCode(text: string) {
  return text.split("`").map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}
