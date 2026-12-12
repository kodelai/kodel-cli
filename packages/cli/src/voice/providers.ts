/**
 * The voice providers kodel knows (`docs/voice.md`): what each offers (its models and voices), how a key is checked,
 * how a sample of a voice is made and how its engine is opened. A provider whose adapter is not written yet is listed
 * as not available, so the window can say it is coming. A new provider is one more entry here and one adapter.
 */
import type { VoiceEngine, VoiceProviderSettings } from "@kodel-ai/pipeline-core";
import {
  OPENAI_DEFAULT_MODEL,
  OPENAI_DEFAULT_VOICE,
  OPENAI_REALTIME_PRICES,
  openAiVoiceEngine,
} from "./openai";

export interface VoiceModelChoice {
  id: string;
  /** One line on what the model is good at, shown beside its name. */
  note?: string;
}

/** The answer of a check of a key: it works, or what the provider said, in words that say what to do. */
export type KeyCheck = { ok: true } | { ok: false; refused: boolean; message: string };
/** The models a key may talk with, or why they could not be listed. */
export type ModelList =
  | { ok: true; models: VoiceModelChoice[] }
  | { ok: false; refused: boolean; message: string };

export interface VoiceProviderDef {
  id: string;
  title: string;
  /** Whether kodel can talk through it; an unavailable one is shown as coming later. */
  available: boolean;
  models: VoiceModelChoice[];
  voices: string[];
  /** The languages the voice may be told to always speak (ISO 639-1); the provider has no API for them. */
  languages: string[];
  defaultModel: string;
  defaultVoice: string;
  /** Where the person gets a key. */
  keyUrl?: string;
  check(key: string, model: string, fetcher: typeof fetch): Promise<KeyCheck>;
  /** The speech models this key may use, as the provider lists them now. */
  listModels(key: string, fetcher: typeof fetch): Promise<ModelList>;
  /** A short sample of a voice, as MP3. */
  sample(key: string, voice: string, text: string, fetcher: typeof fetch): Promise<Uint8Array>;
  engine(key: string, settings: VoiceProviderSettings): VoiceEngine;
}

const OPENAI_API = "https://api.openai.com/v1";

/**
 * The languages OpenAI's speech guides list as supported (developers.openai.com, "Supported languages", read
 * 2026-12-10), as the ISO 639-1 codes the transcription takes: the provider has no API that lists them.
 */
export const OPENAI_LANGUAGES = [
  "af",
  "ar",
  "hy",
  "az",
  "be",
  "bs",
  "bg",
  "ca",
  "zh",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "et",
  "fi",
  "fr",
  "gl",
  "de",
  "el",
  "he",
  "hi",
  "hu",
  "is",
  "id",
  "it",
  "ja",
  "kn",
  "kk",
  "ko",
  "lv",
  "lt",
  "mk",
  "ms",
  "mr",
  "mi",
  "ne",
  "no",
  "fa",
  "pl",
  "pt",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sw",
  "sv",
  "tl",
  "ta",
  "th",
  "tr",
  "uk",
  "ur",
  "vi",
  "cy",
];
const CHECK_TIMEOUT_MS = 10_000;

/** The order kodel lists OpenAI's speech models in: the newest first; the others after them by name. */
const OPENAI_ORDER = [
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
  "gpt-realtime-2",
  "gpt-realtime-1.5",
  "gpt-realtime",
  "gpt-realtime-mini",
];

/** `$32`, `$0.40`: dollars as a price list says them. */
const dollars = (n: number) => `$${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * The line beside a model: only what can be checked, its audio price from kodel's table of OpenAI's prices (the same
 * the cost of a talk is counted by) and the shutdown date the provider gives. No judgment of its quality.
 */
export function modelNote(id: string, shutdown?: string): string | undefined {
  const price = OPENAI_REALTIME_PRICES[id];
  const parts = [
    ...(price === undefined
      ? []
      : [`audio ${dollars(price.audioIn)} in / ${dollars(price.audioOut)} out per 1M tokens`]),
    ...(shutdown === undefined ? [] : [`shuts down ${shutdown}`]),
  ];
  return parts.length === 0 ? undefined : parts.join("; ");
}

const choiceOf = (id: string, shutdown?: string): VoiceModelChoice => {
  const note = modelNote(id, shutdown);
  return { id, ...(note === undefined ? {} : { note }) };
};

/** A refusal of OpenAI's API in words that say what to do. */
function openAiRefusal(status: number, model?: string): { refused: boolean; message: string } {
  if (status === 401)
    return {
      refused: true,
      message: "OpenAI refused this key: check it at platform.openai.com/api-keys.",
    };
  if ((status === 404 || status === 403) && model !== undefined)
    return {
      refused: true,
      message: `This key has no access to ${model}: choose another model, or a key of a project that has it.`,
    };
  return { refused: false, message: `OpenAI answered ${status}: try again in a minute.` };
}

const UNREACHABLE = "The node could not reach OpenAI: check its connection to api.openai.com.";

/**
 * The Realtime models of a list of OpenAI's models: `gpt-realtime…`, without a dated snapshot (`-2025-08-28`) or a
 * preview; the known ones first, in kodel's order, then the others by name, each with `modelNote`.
 */
export function realtimeModelsOf(
  data: readonly { id?: unknown; shutdown_date?: unknown }[],
): VoiceModelChoice[] {
  const found = new Map<string, VoiceModelChoice>();
  for (const m of data) {
    const id = typeof m.id === "string" ? m.id : "";
    if (!id.startsWith("gpt-realtime") || /-\d{4}-\d{2}-\d{2}$/.test(id) || id.includes("preview"))
      continue;
    found.set(id, choiceOf(id, typeof m.shutdown_date === "string" ? m.shutdown_date : undefined));
  }
  const rank = (id: string) => {
    const i = OPENAI_ORDER.indexOf(id);
    return i < 0 ? OPENAI_ORDER.length : i;
  };
  return [...found.values()].sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id));
}

const openai: VoiceProviderDef = {
  id: "openai",
  title: "OpenAI",
  available: true,
  // Shown until a key lists the models it may use (`listModels`).
  models: OPENAI_ORDER.slice(0, 3).map((id) => choiceOf(id)),
  voices: ["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"],
  languages: OPENAI_LANGUAGES,
  defaultModel: OPENAI_DEFAULT_MODEL,
  defaultVoice: OPENAI_DEFAULT_VOICE,
  keyUrl: "https://platform.openai.com/api-keys",
  async check(key, model, fetcher) {
    let answer: Response;
    try {
      answer = await fetcher(`${OPENAI_API}/models/${encodeURIComponent(model)}`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, refused: false, message: UNREACHABLE };
    }
    if (answer.ok) return { ok: true };
    return { ok: false, ...openAiRefusal(answer.status, model) };
  },
  async listModels(key, fetcher) {
    let answer: Response;
    try {
      answer = await fetcher(`${OPENAI_API}/models`, {
        headers: { authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
    } catch {
      return { ok: false, refused: false, message: UNREACHABLE };
    }
    if (!answer.ok) return { ok: false, ...openAiRefusal(answer.status) };
    let body: { data?: unknown };
    try {
      body = (await answer.json()) as { data?: unknown };
    } catch {
      return { ok: false, refused: false, message: "OpenAI's list of models could not be read." };
    }
    const models = realtimeModelsOf(Array.isArray(body.data) ? body.data : []);
    if (models.length === 0) {
      return {
        ok: false,
        refused: true,
        message: "This key has no Realtime model: use a key of a project that has one.",
      };
    }
    return { ok: true, models };
  },
  async sample(key, voice, text, fetcher) {
    const answer = await fetcher(`${OPENAI_API}/audio/speech`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini-tts",
        voice,
        input: text,
        response_format: "mp3",
      }),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS * 2),
    });
    if (!answer.ok) throw new Error(`OpenAI answered ${answer.status} to the sample of ${voice}.`);
    return new Uint8Array(await answer.arrayBuffer());
  },
  engine(key, settings) {
    return openAiVoiceEngine({
      apiKey: key,
      model: settings.model,
      voice: settings.voice,
      mic: settings.mic,
      patience: settings.patience,
    });
  },
};

/** A provider whose adapter is still to come: listed, never used. */
const later = (id: string, title: string): VoiceProviderDef => ({
  id,
  title,
  available: false,
  models: [],
  voices: [],
  languages: [],
  defaultModel: "",
  defaultVoice: "",
  check: async () => ({ ok: false, refused: false, message: `${title} is not supported yet.` }),
  listModels: async () => ({
    ok: false,
    refused: false,
    message: `${title} is not supported yet.`,
  }),
  sample: async () => {
    throw new Error(`${title} is not supported yet.`);
  },
  engine: () => {
    throw new Error(`${title} is not supported yet.`);
  },
});

export const VOICE_PROVIDERS: readonly VoiceProviderDef[] = [
  openai,
  later("azure", "Azure OpenAI"),
  later("xai", "xAI Grok"),
  later("gemini", "Google Gemini"),
];

export const voiceProviderOf = (id: string): VoiceProviderDef | undefined =>
  VOICE_PROVIDERS.find((p) => p.id === id);

/** The name a provider's key is kept under among the voice secrets. */
export const voiceKeyName = (id: string): string =>
  `VOICE_${id.toUpperCase().replaceAll("-", "_")}_KEY`;
