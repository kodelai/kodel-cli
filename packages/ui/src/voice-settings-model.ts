/**
 * The form of a voice provider in the node's settings (`voice-settings.tsx`, `docs/voice.md`), apart from the screen:
 * the draft from what the node says, whether it changed, and the change to send. Pure, so a test reads it.
 */
import type {
  VoiceProviderPatch,
  VoiceProviderState,
  VoiceProviderView,
} from "@kodel-ai/node-client";

export interface VoiceDraft {
  model: string;
  voice: string;
  /** Empty: the voice follows the person's language. */
  language: string;
  /** As typed: empty is no limit. */
  limit: string;
  mic: "near" | "far";
  patience: "eager" | "normal" | "patient";
  record: boolean;
  /** A new key as typed; empty keeps the one kept. */
  key: string;
}

export const draftOf = (p: VoiceProviderView): VoiceDraft => ({
  model: p.model,
  voice: p.voice,
  language: p.language ?? "",
  limit: p.limit === undefined ? "" : String(p.limit),
  mic: p.mic,
  patience: p.patience,
  record: p.record,
  key: "",
});

/** The draft of a provider being added: its defaults, and a key to paste. */
export const newDraft = (model: string, voice: string): VoiceDraft => ({
  model,
  voice,
  language: "",
  limit: "2",
  mic: "far",
  patience: "patient",
  record: false,
  key: "",
});

/** What is wrong with the limit as typed, or nothing. */
export function limitProblem(limit: string): string | undefined {
  const text = limit.trim();
  if (text === "") return undefined;
  const n = Number(text);
  if (!Number.isFinite(n) || n <= 0 || n > 1000) {
    return "Give the limit in dollars, more than 0 and at most 1000, or leave it empty for none.";
  }
  return undefined;
}

/** The fields that differ from what the node keeps; a typed key always counts. */
export function patchOf(
  draft: VoiceDraft,
  kept: VoiceProviderView | undefined,
): VoiceProviderPatch {
  const patch: VoiceProviderPatch = {};
  const limit = draft.limit.trim() === "" ? null : Number(draft.limit.trim());
  if (kept === undefined || draft.model !== kept.model) patch.model = draft.model;
  if (kept === undefined || draft.voice !== kept.voice) patch.voice = draft.voice;
  if (kept === undefined || draft.language !== (kept.language ?? ""))
    patch.language = draft.language === "" ? null : draft.language;
  if (kept === undefined || limit !== (kept.limit ?? null)) patch.limit = limit;
  if (kept === undefined || draft.mic !== kept.mic) patch.mic = draft.mic;
  if (kept === undefined || draft.patience !== kept.patience) patch.patience = draft.patience;
  if (kept === undefined || draft.record !== kept.record) patch.record = draft.record;
  if (draft.key.trim() !== "") patch.key = draft.key.trim();
  return patch;
}

export const changed = (draft: VoiceDraft, kept: VoiceProviderView | undefined): boolean =>
  Object.keys(patchOf(draft, kept)).length > 0;

/** A provider's state as a badge: a word and a tone. */
export function stateBadge(state: VoiceProviderState): { text: string; tone: string } {
  switch (state) {
    case "working":
      return { text: "Working", tone: "done" };
    case "off":
      return { text: "Off", tone: "off" };
    case "needs_key":
      return { text: "Needs a key", tone: "wait" };
    case "key_refused":
      return { text: "Key refused", tone: "fail" };
    case "unreachable":
      return { text: "Can't reach it", tone: "wait" };
  }
}

/**
 * The languages of a provider as the picker offers them: Auto first, then the language of this device when the provider
 * has it, then the others by their names. The names are the browser's own, in the person's language
 * (`Intl.DisplayNames`), so nothing here is a list of names to keep up to date.
 */
export function languageChoices(
  codes: readonly string[],
  locale: string,
): { value: string; label: string }[] {
  let names: Intl.DisplayNames | undefined;
  try {
    names = new Intl.DisplayNames([locale, "en"], { type: "language" });
  } catch {
    names = undefined;
  }
  const nameOf = (code: string) => {
    const name = names?.of(code) ?? code;
    return name.length === 0 ? code : `${name[0]?.toLocaleUpperCase(locale) ?? ""}${name.slice(1)}`;
  };
  const own = locale.toLowerCase().split("-")[0] ?? "";
  const rest = codes
    .filter((c) => c !== own)
    .map((c) => ({ value: c, label: nameOf(c) }))
    .sort((x, y) => x.label.localeCompare(y.label, locale));
  return [
    { value: "", label: "Auto" },
    ...(codes.includes(own) ? [{ value: own, label: nameOf(own) }] : []),
    ...rest,
  ];
}

export const MIC_CHOICES = [
  { value: "far", label: "Laptop or room mic", note: "Reduces the noise of a room" },
  { value: "near", label: "Headset", note: "For a microphone close to the mouth" },
] as const;

export const PATIENCE_CHOICES = [
  { value: "patient", label: "Patient", note: "Waits for you to finish a thought" },
  { value: "normal", label: "Normal", note: "" },
  { value: "eager", label: "Quick", note: "Answers at the first pause" },
] as const;

/** A voice's name as shown: `marin` → `Marin`. */
export const voiceLabel = (voice: string): string =>
  voice.length === 0 ? voice : `${voice[0]?.toUpperCase() ?? ""}${voice.slice(1)}`;

// ── what this device keeps ──────────────────────────────────────────────────

const PREFS_KEY = "kodel.voice";
export const PREFS_EVENT = "kodel-voice-prefs";

export interface VoicePrefs {
  /** The person hid the microphone of the conversations on this device. */
  hidden: boolean;
  /** The height of the panel of a talk, in pixels. */
  height: number;
  collapsed: boolean;
}

export const PANEL_MIN = 120;
export const PANEL_DEFAULT = 260;

const DEFAULT_PREFS: VoicePrefs = { hidden: false, height: PANEL_DEFAULT, collapsed: false };

export function readPrefs(): VoicePrefs {
  try {
    const raw = JSON.parse(
      globalThis.localStorage?.getItem(PREFS_KEY) ?? "{}",
    ) as Partial<VoicePrefs>;
    return {
      hidden: raw.hidden === true,
      height:
        typeof raw.height === "number" && raw.height >= PANEL_MIN ? raw.height : PANEL_DEFAULT,
      collapsed: raw.collapsed === true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writePrefs(change: Partial<VoicePrefs>): VoicePrefs {
  const next = { ...readPrefs(), ...change };
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // Kept for this page only.
  }
  // The other screens of this page that show the microphone hear the change at once.
  (globalThis as { dispatchEvent?: (event: Event) => boolean }).dispatchEvent?.(
    new Event(PREFS_EVENT),
  );
  return next;
}
