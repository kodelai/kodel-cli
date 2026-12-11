/** @jsxImportSource preact */
/**
 * Settings → Manager of the node: the engines a manager conversation can run on here (whether each is installed, its
 * version, its sign-in), the person's standing instructions to every conversation, how long an idle one keeps its
 * process and whether it is woken (`GET`/`POST /v1/node/manager`, `docs/daemon.md`). The engine, the model and the
 * effort are chosen under the message field of a conversation: nothing here picks them.
 */
import type { ManagerEngine, ManagerSettingsView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip, SectionHead } from "./settings-frame";
import { Switch } from "./ui";
import { resetsText, windowLabel } from "./usage-ring";

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The most the instructions hold, in bytes (`MANAGER_INSTRUCTIONS_BYTES` of the registry). */
const INSTRUCTIONS_BYTES = 8 * 1024;

/** The choices of the sleep after idle, in seconds; a value saved by hand is shown beside them. */
const SLEEP_CHOICES: { value: number; label: string }[] = [
  { value: 5 * 60, label: "5 minutes" },
  { value: 15 * 60, label: "15 minutes" },
  { value: 60 * 60, label: "1 hour" },
  { value: 4 * 60 * 60, label: "4 hours" },
  { value: 24 * 60 * 60, label: "1 day" },
];

const ENGINE_TITLES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "opencode",
};

/** The state of an engine as one badge: a word and a color. */
export function engineBadge(engine: ManagerEngine): { text: string; tone: string } {
  if (!engine.installed) return { text: "Not installed", tone: "off" };
  if (engine.signed_in === "no") return { text: "Not signed in", tone: "fail" };
  if (!engine.ready) return { text: "Not available", tone: "off" };
  if (engine.signed_in === "unknown") return { text: "Sign-in not known", tone: "wait" };
  return { text: "Ready", tone: "done" };
}

const sleepLabel = (seconds: number): string =>
  SLEEP_CHOICES.find((c) => c.value === seconds)?.label ??
  (seconds % 3600 === 0
    ? `${seconds / 3600} hours`
    : seconds % 60 === 0
      ? `${seconds / 60} minutes`
      : `${seconds} seconds`);

export function ManagerSettingsSection() {
  const api = useClient();
  const [engines, setEngines] = useState<ManagerEngine[] | undefined>(undefined);
  const [saved, setSaved] = useState<ManagerSettingsView | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const [draft, setDraft] = useState<{ instructions: string; idle: number; wake: boolean }>({
    instructions: "",
    idle: 15 * 60,
    wake: true,
  });
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const take = (s: ManagerSettingsView) => {
    setSaved(s);
    setDraft({ instructions: s.instructions, idle: s.idle_stop_s, wake: s.wake });
  };
  useEffect(() => {
    let live = true;
    api.managerSettings().then(
      (s) => live && take(s),
      () => live && setMissing(true),
    );
    api.managerEngines().then(
      (list) => live && setEngines(list),
      () => live && setEngines([]),
    );
    return () => {
      live = false;
    };
  }, []);

  if (missing)
    return (
      <p class="ws-faint">This node does not have these settings: update kodel on its machine.</p>
    );
  if (saved === undefined) return <p class="ws-faint">Reading the manager's settings…</p>;

  const bytes = new TextEncoder().encode(draft.instructions).length;
  const tooLong = bytes > INSTRUCTIONS_BYTES;
  const dirty =
    draft.instructions !== saved.instructions ||
    draft.idle !== saved.idle_stop_s ||
    draft.wake !== saved.wake;
  const save = async () => {
    setBusy(true);
    setError(undefined);
    try {
      take(
        await api.setManagerSettings({
          ...(draft.instructions !== saved.instructions
            ? { instructions: draft.instructions }
            : {}),
          ...(draft.idle !== saved.idle_stop_s ? { idle_stop_s: draft.idle } : {}),
          ...(draft.wake !== saved.wake ? { wake: draft.wake } : {}),
        }),
      );
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  const sleepChoices = SLEEP_CHOICES.some((c) => c.value === draft.idle)
    ? SLEEP_CHOICES
    : [...SLEEP_CHOICES, { value: draft.idle, label: sleepLabel(draft.idle) }];

  return (
    <section class="ws-set-sec ws-vs ws-mgs" id="ws-node-manager">
      <SectionHead
        title="Manager"
        lead="The engines your manager conversations can run on, on this node. You pick one, its model and effort under the message field; the last choice is kept on this device."
      />
      {saved.problem !== undefined ? (
        <p class="ws-bad ws-vs-problem" id="ws-mgs-problem">
          The manager: block of projects.yaml on the node is not used: {saved.problem}. Fix it there
          to save these settings.
        </p>
      ) : null}

      <div class="ws-vs-cards">
        <article class="ws-vs-card" id="ws-mgs-engines">
          <div class="ws-vs-top">
            <b>Engines</b>
          </div>
          {engines === undefined ? (
            <p class="ws-faint">Asking the engines…</p>
          ) : engines.length === 0 ? (
            <p class="ws-faint">This node lists no engine.</p>
          ) : (
            <div class="ws-mgs-engines">
              {engines.map((e) => (
                <EngineRow key={e.name} engine={e} />
              ))}
            </div>
          )}
        </article>

        <article class="ws-vs-card" id="ws-mgs-instructions">
          <div class="ws-vs-top">
            <b>Instructions</b>
          </div>
          <p class="ws-vs-hint">
            What every manager conversation of this node is told. They apply from the next session
            of a conversation and give the manager no right a project did not.
          </p>
          <textarea
            {...PLAIN_TEXT}
            id="ws-mgs-text"
            aria-label="Instructions for every manager conversation"
            class="ws-ap-input ws-mgs-text"
            rows={4}
            value={draft.instructions}
            placeholder="Answer in Russian. Start with what waits for me in etude."
            disabled={busy}
            onInput={(e) =>
              setDraft({ ...draft, instructions: (e.target as HTMLTextAreaElement).value })
            }
          />
          {tooLong ? (
            <p class="ws-bad ws-vs-err">
              That is {bytes} bytes; the instructions hold at most {INSTRUCTIONS_BYTES}.
            </p>
          ) : null}

          <button
            type="button"
            class="ws-vs-more"
            id="ws-mgs-more"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            <span class={`fold ${more ? "open" : ""}`} aria-hidden="true" /> More settings
          </button>
          {more ? (
            <div class="ws-vs-grid">
              <div class="ws-vs-field">
                <span class="ws-vs-lab">
                  Sleep after idle
                  <InfoTip tip="A conversation with no turn for this long frees its process; your next message continues it where it was." />
                </span>
                <Picker
                  id="ws-mgs-idle"
                  label="Sleep after idle"
                  value={String(draft.idle)}
                  disabled={busy || saved.idle_stop_from_env === true}
                  options={sleepChoices.map((c) => ({ value: String(c.value), label: c.label }))}
                  onChange={(v) => setDraft({ ...draft, idle: Number(v) })}
                />
                {saved.idle_stop_from_env ? (
                  <span class="ws-vs-hint">
                    Set by KODEL_SESSION_IDLE_STOP_S in the node's environment.
                  </span>
                ) : null}
              </div>
              <div class="ws-vs-field">
                <span class="ws-vs-lab">
                  Wake the manager
                  <InfoTip tip="When an agent the conversation started stops at a gate, ends, or waits for a message, the manager is told and can tell you." />
                </span>
                <div class="ws-vs-switchrow">
                  <Switch
                    id="ws-mgs-wake"
                    label="Wake the manager"
                    checked={draft.wake}
                    disabled={busy}
                    onChange={(wake) => setDraft({ ...draft, wake })}
                  />
                  <span>When an agent it started needs you</span>
                </div>
              </div>
            </div>
          ) : null}
          {error ? <p class="ws-bad ws-vs-err">{error}</p> : null}
          <div class="ws-vs-foot">
            <span class="ws-sp" />
            <button
              type="button"
              class="ws-btn primary"
              id="ws-mgs-save"
              disabled={busy || !dirty || tooLong || saved.problem !== undefined}
              title={
                saved.problem !== undefined
                  ? "Fix the manager: block first"
                  : !dirty
                    ? "Nothing changed"
                    : tooLong
                      ? "The instructions are too long"
                      : undefined
              }
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
        </article>
      </div>
    </section>
  );
}

function EngineRow(props: { engine: ManagerEngine }) {
  const e = props.engine;
  const badge = engineBadge(e);
  const title = ENGINE_TITLES[e.name] ?? e.name;
  return (
    <div class="ws-mgs-engine" data-engine={e.name} data-ready={e.ready ? "yes" : "no"}>
      <div class="ws-mgs-name">
        <b>{title}</b>
        <small>{e.version !== undefined ? `${e.name} ${e.version}` : e.name}</small>
      </div>
      <div class="ws-mgs-facts">
        <span class={`ws-cn-badge t-${badge.tone}`}>
          <span class={`ws-dot d-${badge.tone}`} />
          {badge.text}
        </span>
        {e.why !== undefined ? <span class="ws-mgs-why">{e.why}</span> : null}
        {e.ready && e.models !== undefined ? (
          <span class="ws-mgs-why">{e.models.length} models</span>
        ) : null}
        {(e.limits ?? []).map((w) => (
          <span
            key={w.name}
            class="ws-mgs-limit"
            title={`${windowLabel(w.name)}: ${Math.round(w.used * 100)}% used${resetsText(w.resets_at)}`}
          >
            {windowLabel(w.name)}
            <span class="ws-ring-bar">
              <i
                class={`t-${w.used >= 0.95 ? "fail" : w.used >= 0.8 ? "wait" : "off"}`}
                style={{ width: `${Math.round(w.used * 100)}%` }}
              />
            </span>
            {Math.round(w.used * 100)}%
          </span>
        ))}
      </div>
    </div>
  );
}
