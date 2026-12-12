/** @jsxImportSource preact */
/**
 * The voice of the node's managers in its settings (`docs/voice.md`): one card a provider, the default one the talks
 * go through, and whether this device shows the microphone. The keys stay on the node: the window sends a new one and
 * is told only its last four characters.
 */
import type {
  VoiceCatalogEntry,
  VoiceProviderView,
  VoiceSettingsView,
} from "@kodel-ai/node-client";
import { useEffect, useRef, useState } from "preact/hooks";
import { useClient } from "./context";
import { Picker } from "./picker";
import { PLAIN_TEXT } from "./prompt";
import { InfoTip, SectionHead } from "./settings-frame";
import { Modal, Switch } from "./ui";
import {
  changed,
  draftOf,
  languageChoices,
  limitProblem,
  MIC_CHOICES,
  newDraft,
  PATIENCE_CHOICES,
  PREFS_EVENT,
  patchOf,
  readPrefs,
  stateBadge,
  type VoiceDraft,
  voiceLabel,
  writePrefs,
} from "./voice-settings-model";

/** The width of the menu of providers, as `.ws-vs-menu` has it. */
const MENU_WIDTH = 240;

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const codeOf = (e: unknown) => (e as { code?: string }).code;

export function VoiceSettingsSection() {
  const api = useClient();
  const [view, setView] = useState<VoiceSettingsView | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [missing, setMissing] = useState(false);
  const [adding, setAdding] = useState<string | undefined>(undefined);
  const [menu, setMenu] = useState(false);
  // The side the menu opens to: towards the room the section has, so it never widens the page.
  const [menuSide, setMenuSide] = useState<"left" | "right">("right");
  const addBox = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<string | undefined>(undefined);

  // A click outside the menu, or Esc, closes it.
  useEffect(() => {
    if (!menu) return;
    const outside = (e: PointerEvent) => {
      if (addBox.current && !addBox.current.contains(e.target as Node)) setMenu(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", key);
    };
  }, [menu]);
  const toggleMenu = () => {
    // Towards the side the section has room on: over its own content, never past its edge.
    const box = addBox.current?.getBoundingClientRect();
    const section = addBox.current?.closest(".ws-set-sec")?.getBoundingClientRect();
    if (box) setMenuSide(box.right - MENU_WIDTH >= (section?.left ?? 0) ? "right" : "left");
    setMenu(!menu);
  };

  useEffect(() => {
    let live = true;
    api.voiceSettings().then(
      (v) => live && setView(v),
      (e: unknown) => {
        if (!live) return;
        if (codeOf(e) === "not_found") setMissing(true);
        else setError(messageOf(e));
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  if (missing)
    return <p class="ws-faint">This node has no voice settings: update kodel on its machine.</p>;
  if (view === undefined)
    return error ? (
      <p class="ws-bad">{error}</p>
    ) : (
      <p class="ws-faint">Reading the voice settings…</p>
    );

  const have = new Set(view.providers.map((p) => p.id));
  const usable = view.providers.filter((p) => p.enabled);
  const shownOpen = open ?? view.default ?? view.providers[0]?.id;
  const catalogOf = (id: string) => view.catalog.find((c) => c.id === id);
  const addingEntry = adding === undefined ? undefined : catalogOf(adding);

  return (
    <section class="ws-set-sec ws-vs" id="ws-node-voice">
      <SectionHead
        title="Voice"
        lead="Talk to the manager out loud. The node connects to a voice provider with your key; what you say goes to that provider."
      >
        <div class="ws-vs-add" ref={addBox}>
          <button
            type="button"
            class="ws-btn primary"
            id="ws-vs-add"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={toggleMenu}
          >
            + Add provider
          </button>
          {menu ? (
            <div class={`ws-vs-menu to-${menuSide}`} role="menu">
              {view.catalog.map((c) => {
                const there = have.has(c.id) || adding === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="menuitem"
                    disabled={!c.available || there}
                    onClick={() => {
                      setMenu(false);
                      setAdding(c.id);
                    }}
                  >
                    <span>{c.title}</span>
                    <small>{there ? "Added" : c.available ? "" : "Coming later"}</small>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </SectionHead>

      {view.providers.length > 1 ? (
        <div class="ws-srow ws-vs-default">
          <div class="ws-srow-name">
            <span>Default provider</span>
            <InfoTip tip="Talks go through this provider. The others keep their keys and settings, so you can switch back at any time." />
          </div>
          <div class="ws-srow-val">
            <Picker
              id="ws-vs-default"
              label="Default provider"
              value={view.default ?? ""}
              placeholder="None"
              options={usable.map((p) => ({ value: p.id, label: p.title }))}
              onChange={(id) =>
                void api.setVoiceDefault(id).then(setView, (e: unknown) => setError(messageOf(e)))
              }
            />
          </div>
        </div>
      ) : null}

      {view.providers.length === 0 && addingEntry === undefined ? (
        <p class="ws-vs-empty">
          No voice provider yet: add one with <b>+ Add provider</b> to talk to the manager by voice.
        </p>
      ) : null}

      <div class="ws-vs-cards">
        {view.providers.map((p) => {
          const entry = catalogOf(p.id);
          if (entry === undefined) return null;
          return (
            <ProviderCard
              key={p.id}
              provider={p}
              entry={entry}
              isDefault={view.default === p.id}
              many={view.providers.length > 1}
              open={shownOpen === p.id}
              recordings={view.recordings}
              onOpen={() => setOpen(p.id)}
              onView={setView}
            />
          );
        })}
        {addingEntry ? (
          <ProviderCard
            key={`new-${addingEntry.id}`}
            entry={addingEntry}
            isDefault={false}
            many={false}
            open
            recordings={view.recordings}
            onOpen={() => undefined}
            onView={(v) => {
              setView(v);
              setOpen(addingEntry.id);
              setAdding(undefined);
            }}
            onCancel={() => setAdding(undefined)}
          />
        ) : null}
      </div>
      {error ? <p class="ws-bad">{error}</p> : null}
      <DeviceButtonRow />
    </section>
  );
}

/** Whether this device shows the microphone of the conversations. */
function DeviceButtonRow() {
  const [hidden, setHidden] = useState(() => readPrefs().hidden);
  useEffect(() => {
    const sync = () => setHidden(readPrefs().hidden);
    window.addEventListener(PREFS_EVENT, sync);
    return () => window.removeEventListener(PREFS_EVENT, sync);
  }, []);
  return (
    <div class="ws-srow ws-vs-device">
      <div class="ws-srow-name">
        <span>Show the voice button</span>
        <InfoTip tip="The microphone in the manager's message field, on this device only." />
      </div>
      <div class="ws-srow-val">
        <Switch
          id="ws-vs-show"
          label="Show the voice button on this device"
          checked={!hidden}
          onChange={(on) => writePrefs({ hidden: !on })}
        />
        <span class="ws-faint">On this device</span>
      </div>
    </div>
  );
}

function ProviderCard(props: {
  provider?: VoiceProviderView;
  entry: VoiceCatalogEntry;
  isDefault: boolean;
  /** The node has more than one provider: the default one is marked. */
  many: boolean;
  open: boolean;
  recordings: string;
  onOpen(): void;
  onView(view: VoiceSettingsView): void;
  onCancel?(): void;
}) {
  const api = useClient();
  const { provider, entry } = props;
  const [draft, setDraft] = useState<VoiceDraft>(() =>
    provider ? draftOf(provider) : newDraft(entry.default_model, entry.default_voice),
  );
  const [busy, setBusy] = useState(false);
  const [keyError, setKeyError] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [replacing, setReplacing] = useState(provider === undefined);
  const [more, setMore] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [sampling, setSampling] = useState(false);
  // The sample is played through Web Audio: the page's policy (`media-src` under `default-src 'none'`) lets no
  // <audio> element play a `data:` address.
  const audio = useRef<{ ctx: AudioContext; source: AudioBufferSourceNode } | undefined>(undefined);
  // The models the provider lists for the key; until then, the ones kodel knows.
  const [models, setModels] = useState<{ id: string; note?: string }[] | undefined>(undefined);
  const [listing, setListing] = useState(false);
  // The typed key the provider accepted: the rest of a new card opens with it.
  const [checkedKey, setCheckedKey] = useState<string | undefined>(undefined);

  const listModels = async (key?: string) => {
    setListing(true);
    setKeyError(undefined);
    try {
      const listed = await api.voiceModels(entry.id, key);
      setModels(listed);
      if (key !== undefined) setCheckedKey(key);
      // A model the key may not use is replaced by the first it may.
      setDraft((d) =>
        listed.length === 0 || listed.some((m) => m.id === d.model)
          ? d
          : { ...d, model: listed[0]?.id ?? d.model },
      );
    } catch (e) {
      if (key !== undefined) setKeyError(messageOf(e));
    } finally {
      setListing(false);
    }
  };
  // A kept key lists its models when the card opens.
  const kept = provider?.key.set === true;
  useEffect(() => {
    if (props.open && kept && models === undefined) void listModels();
  }, [props.open, kept]);
  const modelChoices = [
    ...(models ?? entry.models),
    ...((models ?? entry.models).some((m) => m.id === draft.model) ? [] : [{ id: draft.model }]),
  ];
  const canHear = kept || (checkedKey !== undefined && checkedKey === draft.key.trim());

  // What the node says now is the new base of the form.
  useEffect(() => {
    if (provider) setDraft(draftOf(provider));
    setReplacing(provider === undefined);
  }, [provider]);

  const set = (change: Partial<VoiceDraft>) => setDraft((d) => ({ ...d, ...change }));
  const limitBad = limitProblem(draft.limit);
  const dirty = changed(draft, provider);
  const needsKey =
    (provider === undefined && checkedKey === undefined) ||
    (draft.key.trim() !== "" && checkedKey !== draft.key.trim());

  const run = async (work: () => Promise<VoiceSettingsView>) => {
    setBusy(true);
    setError(undefined);
    setKeyError(undefined);
    try {
      props.onView(await work());
      return true;
    } catch (e) {
      if (codeOf(e) === "voice_key_refused") setKeyError(messageOf(e));
      else setError(messageOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const save = () => void run(() => api.saveVoiceProvider(entry.id, patchOf(draft, provider)));
  const sample = async () => {
    setSampling(true);
    setError(undefined);
    try {
      const typed = draft.key.trim();
      const { audio: data } = await api.voiceSample(
        entry.id,
        draft.voice,
        typed === "" ? undefined : typed,
      );
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      if (audio.current) {
        audio.current.source.stop();
        void audio.current.ctx.close();
      }
      const ctx = new AudioContext();
      const buffer = await ctx.decodeAudioData(bytes.buffer);
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      source.onended = () => void ctx.close();
      audio.current = { ctx, source };
      source.start();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setSampling(false);
    }
  };

  const badge = provider
    ? stateBadge(provider.state)
    : checkedKey !== undefined
      ? { text: "Key works", tone: "done" }
      : { text: "Needs a key", tone: "wait" };
  if (!props.open && provider) {
    return (
      <button
        type="button"
        class="ws-vs-card ws-vs-folded"
        data-provider={entry.id}
        onClick={props.onOpen}
      >
        <b>{entry.title}</b>
        <span class={`ws-cn-badge t-${badge.tone}`}>
          <span class={`ws-dot d-${badge.tone}`} />
          {badge.text}
        </span>
        <span class="ws-faint">
          {provider.model} · {voiceLabel(provider.voice)}
        </span>
        <span class="ws-sp" />
        <span class="ws-vs-chev" aria-hidden="true">
          ›
        </span>
      </button>
    );
  }

  const modelNote = modelChoices.find((m) => m.id === draft.model)?.note;
  return (
    <article class="ws-vs-card" data-provider={entry.id} data-state={provider?.state ?? "new"}>
      <div class="ws-vs-top">
        <b>{entry.title}</b>
        <span class={`ws-cn-badge t-${badge.tone}`}>
          <span class={`ws-dot d-${badge.tone}`} />
          {badge.text}
        </span>
        {props.isDefault && props.many ? <span class="ws-vs-tag">Default</span> : null}
        <span class="ws-sp" />
        {provider ? (
          <Switch
            id={`ws-vs-on-${entry.id}`}
            label={`${entry.title} on`}
            title={provider.enabled ? "On: turn it off" : "Off: turn it on"}
            checked={provider.enabled}
            disabled={busy}
            onChange={(enabled) => void run(() => api.saveVoiceProvider(entry.id, { enabled }))}
          />
        ) : null}
      </div>
      {provider?.problem && provider.state !== "working" ? (
        <p class="ws-bad ws-vs-problem">{provider.problem}</p>
      ) : null}

      <div class="ws-vs-field ws-vs-key">
        <span class="ws-vs-lab">
          API key
          {entry.key_url ? (
            <a class="ws-vs-link" href={entry.key_url} target="_blank" rel="noreferrer">
              Get a key
            </a>
          ) : null}
        </span>
        {replacing ? (
          <span class="ws-vs-pair">
            <input
              id={`ws-vs-key-${entry.id}`}
              class="ws-ap-input"
              type="password"
              autoComplete="off"
              placeholder="Paste the key"
              aria-label={`${entry.title} API key`}
              value={draft.key}
              {...PLAIN_TEXT}
              onInput={(e) => set({ key: (e.target as HTMLInputElement).value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && draft.key.trim() !== "") void listModels(draft.key.trim());
              }}
            />
            <button
              type="button"
              class={`ws-btn${checkedKey === draft.key.trim() ? "" : " primary"}`}
              id={`ws-vs-check-${entry.id}`}
              disabled={listing || draft.key.trim() === "" || checkedKey === draft.key.trim()}
              title={
                draft.key.trim() === ""
                  ? "Paste the key first"
                  : checkedKey === draft.key.trim()
                    ? "This key was checked"
                    : "Check the key and list the models it may use"
              }
              onClick={() => void listModels(draft.key.trim())}
            >
              {listing ? "Checking…" : checkedKey === draft.key.trim() ? "Checked" : "Check key"}
            </button>
            {provider ? (
              <button
                type="button"
                class="ws-btn"
                onClick={() => {
                  set({ key: "" });
                  setReplacing(false);
                  setKeyError(undefined);
                  setCheckedKey(undefined);
                }}
              >
                Cancel
              </button>
            ) : null}
          </span>
        ) : (
          <span class="ws-vs-pair">
            <span class="ws-ap-input ws-vs-mask">
              {provider?.key.set ? `••••••••••••${provider.key.hint ?? ""}` : "No key"}
            </span>
            <button type="button" class="ws-btn" onClick={() => setReplacing(true)}>
              Replace
            </button>
          </span>
        )}
        {keyError ? <span class="ws-bad ws-vs-err">{keyError}</span> : null}
      </div>

      {provider === undefined && checkedKey === undefined ? (
        <p class="ws-vs-hint">
          Paste the key and check it: the node asks {entry.title} which models the key may use.
        </p>
      ) : (
        <>
          <div class="ws-vs-grid">
            <div class="ws-vs-field">
              <span class="ws-vs-lab">
                Model
                <InfoTip tip={modelNote ?? "The model the voice speaks with."} />
              </span>
              <Picker
                id={`ws-vs-model-${entry.id}`}
                label="Model"
                value={draft.model}
                options={modelChoices.map((m) => ({
                  value: m.id,
                  label: m.id,
                  ...(m.note ? { note: m.note } : {}),
                }))}
                onChange={(model) => set({ model })}
              />
            </div>
            <div class="ws-vs-field">
              <span class="ws-vs-lab">Voice</span>
              <span class="ws-vs-pair">
                <Picker
                  id={`ws-vs-voice-${entry.id}`}
                  label="Voice"
                  value={draft.voice}
                  options={entry.voices.map((v) => ({ value: v, label: voiceLabel(v) }))}
                  onChange={(voice) => set({ voice })}
                />
                <button
                  type="button"
                  class="ws-btn ws-vs-play"
                  id={`ws-vs-hear-${entry.id}`}
                  title={
                    canHear
                      ? `Hear ${voiceLabel(draft.voice)} (a short sample, about a cent)`
                      : "Check the key first to hear the voices"
                  }
                  aria-label={`Hear ${voiceLabel(draft.voice)}`}
                  disabled={sampling || !canHear}
                  onClick={() => void sample()}
                >
                  {sampling ? "…" : "▶"}
                </button>
              </span>
            </div>
            <div class="ws-vs-field">
              <span class="ws-vs-lab">
                Language
                <InfoTip tip="Auto: the voice answers in the language of your last sentence. A language: it always speaks that one." />
              </span>
              <Picker
                id={`ws-vs-lang-${entry.id}`}
                label="Language"
                value={draft.language}
                options={languageChoices(entry.languages, navigator.language || "en")}
                onChange={(language) => set({ language })}
              />
            </div>
            <div class="ws-vs-field">
              <span class="ws-vs-lab">
                Stop a talk at
                <InfoTip tip="A talk pauses when it has cost this much, and you choose to keep talking or end it. Empty: no limit." />
              </span>
              <span class="ws-vs-pair">
                <span class="ws-vs-unit">$</span>
                <input
                  id={`ws-vs-limit-${entry.id}`}
                  class="ws-ap-input"
                  inputMode="decimal"
                  placeholder="no limit"
                  aria-label="Stop a talk at, in dollars"
                  value={draft.limit}
                  {...PLAIN_TEXT}
                  onInput={(e) => set({ limit: (e.target as HTMLInputElement).value })}
                />
              </span>
              {limitBad ? <span class="ws-bad ws-vs-err">{limitBad}</span> : null}
            </div>
          </div>

          <button
            type="button"
            class="ws-vs-more"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            <span class={`fold ${more ? "open" : ""}`} aria-hidden="true" /> More settings
          </button>
          {more ? (
            <div class="ws-vs-groups">
              <div class="ws-vs-group">
                <div class="ws-vs-group-h">Quality</div>
                <div class="ws-vs-grid">
                  <div class="ws-vs-field">
                    <span class="ws-vs-lab">
                      Microphone
                      <InfoTip tip="How the provider cleans the sound before it listens: for a laptop's or a room's microphone, or for a headset." />
                    </span>
                    <Picker
                      id={`ws-vs-mic-${entry.id}`}
                      label="Microphone"
                      value={draft.mic}
                      options={MIC_CHOICES.map((c) => ({
                        value: c.value,
                        label: c.label,
                        note: c.note,
                      }))}
                      onChange={(mic) => set({ mic: mic === "near" ? "near" : "far" })}
                    />
                  </div>
                  <div class="ws-vs-field">
                    <span class="ws-vs-lab">
                      Wait before answering
                      <InfoTip tip="How long the voice waits after you stop before it answers: patient lets you pause mid-thought." />
                    </span>
                    <Picker
                      id={`ws-vs-patience-${entry.id}`}
                      label="Wait before answering"
                      value={draft.patience}
                      options={PATIENCE_CHOICES.map((c) => ({
                        value: c.value,
                        label: c.label,
                        ...(c.note ? { note: c.note } : {}),
                      }))}
                      onChange={(patience) =>
                        set({
                          patience:
                            patience === "eager"
                              ? "eager"
                              : patience === "normal"
                                ? "normal"
                                : "patient",
                        })
                      }
                    />
                  </div>
                </div>
              </div>
              <div class="ws-vs-group">
                <div class="ws-vs-group-h">Debug</div>
                <div class="ws-vs-switchrow">
                  <Switch
                    id={`ws-vs-record-${entry.id}`}
                    label="Record talks"
                    checked={draft.record}
                    onChange={(record) => set({ record })}
                  />
                  <b>Record talks</b>
                </div>
                <p class="ws-vs-hint">
                  Keeps the audio and every event of each talk on the node's machine, in{" "}
                  <code>{props.recordings}</code>. The audio is not scanned for secrets: turn it on
                  only to debug, and delete the files after.
                </p>
              </div>
            </div>
          ) : null}
        </>
      )}
      {error ? <p class="ws-bad ws-vs-err">{error}</p> : null}
      <div class="ws-vs-foot">
        <button
          type="button"
          class="ws-btn ws-vs-remove"
          disabled={busy}
          onClick={() => (provider ? setRemoving(true) : props.onCancel?.())}
        >
          {provider ? "Remove" : "Cancel"}
        </button>
        <span class="ws-sp" />
        <button
          type="button"
          class="ws-btn primary"
          id={`ws-vs-save-${entry.id}`}
          disabled={busy || !dirty || limitBad !== undefined || needsKey}
          title={
            needsKey
              ? "Check the key first"
              : !dirty
                ? "Nothing changed"
                : limitBad
                  ? "Fix the limit first"
                  : undefined
          }
          onClick={save}
        >
          {busy ? "Saving…" : "Save"}
        </button>
      </div>
      {removing && provider ? (
        <Modal
          title={`Remove ${entry.title}?`}
          onClose={() => setRemoving(false)}
          actions={
            <>
              <button type="button" class="ws-btn" onClick={() => setRemoving(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="ws-btn ws-vs-danger"
                onClick={() => {
                  setRemoving(false);
                  void run(() => api.removeVoiceProvider(entry.id));
                }}
              >
                Remove
              </button>
            </>
          }
        >
          <p>
            The node forgets the key and the settings of {entry.title}. A talk that is going goes on
            until it ends.
            {props.isDefault
              ? " It is your default, so voice stays off until you choose another default provider."
              : ""}
          </p>
        </Modal>
      ) : null}
    </article>
  );
}
