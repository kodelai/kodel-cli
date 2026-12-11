import { z } from "zod";
import { KodelError } from "./errors";

/**
 * A voice engine: a speech-to-speech model the node talks to on the person's behalf (`docs/voice.md`). The node
 * relays the person's audio to it and its audio back, and runs the tools it calls; an engine runs no tool itself and
 * knows nothing of kodel. One adapter per provider (OpenAI Realtime first), registered by id, so a provider is added
 * without touching the relay.
 *
 * Audio crosses this interface in one format whatever the provider takes: PCM, 16-bit signed little-endian, mono,
 * at `VOICE_SAMPLE_RATE`. An adapter whose provider wants another rate converts.
 */

export const VOICE_SAMPLE_RATE = 24_000;

/** A tool the engine may call, described as its provider is told; the node runs it (`VoiceSession.toolResult`). */
export interface VoiceToolSpec {
  name: string;
  description: string;
  /** A JSON Schema of an object: the arguments. */
  parameters: Record<string, unknown>;
}

export interface VoiceSessionSpec {
  /** What the engine is told it is and how to behave. */
  instructions: string;
  tools: VoiceToolSpec[];
  /** The language the person speaks, as ISO-639-1 (`ru`), when known: it helps the transcription. */
  language?: string;
  /** Every message the adapter sends to its provider (`out`) and gets from it (`in`), for a debug record. */
  trace?(direction: "in" | "out", event: Record<string, unknown>): void;
}

export type VoiceEvent =
  /** A piece of the engine's speech, to be played after what came before. */
  | { type: "audio"; pcm: Uint8Array }
  /** What the person said (`person`) or what the engine says (`voice`), as text; `final` once the line is whole. */
  | { type: "transcript"; who: "person" | "voice"; text: string; final: boolean }
  /** The person started speaking: what is being played is cut (the engine stops its answer on its own). */
  | { type: "interrupted" }
  /** The engine asks for a tool; it waits for `toolResult` with the same `callId`. */
  | { type: "tool"; callId: string; name: string; args: string }
  /**
   * What one answer of the model, or one transcription of the person, cost the provider's account, in dollars from the
   * adapter's own price table; `undefined` when the adapter has no price for the model. `what` names the model priced.
   */
  | { type: "usage"; part: "model" | "transcription"; what: string; dollars: number | undefined }
  | { type: "error"; message: string }
  /** The session is over: the provider closed it or it failed for good. */
  | { type: "end"; reason: string };

export interface VoiceSession {
  /** Audio of the person, in the format of this interface. */
  sendAudio(pcm: Uint8Array): void;
  /** Stops the answer the engine is giving, if any (a talk paused at its limit). */
  cancel?(): void;
  /** The answer of a tool the engine asked for; the engine goes on speaking with it. */
  toolResult(callId: string, output: string): void;
  /**
   * The late answer of a call of `tool` that already had its first answer (the manager's, after the voice went on): it
   * reaches the engine as that tool's data, never as instructions, and is said at the next pause, never over the person
   * or over an answer being given.
   */
  tell?(tool: string, text: string): void;
  onEvent(listener: (event: VoiceEvent) => void): void;
  close(): void;
}

export interface VoiceEngine {
  /** The adapter's id (`openai`). */
  readonly id: string;
  /** The model it speaks with, as shown to the person. */
  readonly model: string;
  open(spec: VoiceSessionSpec): Promise<VoiceSession>;
}

/** How close the person is to the microphone: a headset (`near`) or a laptop's or a room's (`far`). */
export const VOICE_MICS = ["near", "far"] as const;
export type VoiceMic = (typeof VOICE_MICS)[number];
/** How long the voice waits after the person stops before it answers. */
export const VOICE_PATIENCE = ["eager", "normal", "patient"] as const;
export type VoicePatience = (typeof VOICE_PATIENCE)[number];

/** The settings of one voice provider on a node; its key is kept apart, with the node's secrets. */
export interface VoiceProviderSettings {
  enabled: boolean;
  model: string;
  voice: string;
  /** The language the voice always speaks (ISO-639-1); absent, it follows the person's last sentence. */
  language?: string;
  /** A talk pauses when it has cost this many dollars; absent, no limit. */
  limit?: number;
  mic: VoiceMic;
  patience: VoicePatience;
  /** Keep the audio and the events of every talk on the node's machine, for debugging. */
  record: boolean;
}

/** The voice of a node (`docs/voice.md`): its providers, by id, and the one talks go through. */
export interface VoiceSettings {
  default?: string;
  providers: Record<string, VoiceProviderSettings>;
}

export const VOICE_SETTINGS_VERSION = 1;
export const VOICE_PROVIDER_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const VOICE_LANGUAGE = /^[a-z]{2,3}$/;

export const voiceProviderSettingsSchema = z
  .object({
    enabled: z.boolean(),
    model: z.string().min(1).max(100),
    voice: z.string().min(1).max(100),
    language: z.string().regex(VOICE_LANGUAGE).optional(),
    limit: z.number().positive().max(1000).optional(),
    mic: z.enum(VOICE_MICS),
    patience: z.enum(VOICE_PATIENCE),
    record: z.boolean(),
  })
  .strict();

const voiceSettingsSchema = z
  .object({
    v: z.literal(VOICE_SETTINGS_VERSION),
    default: z.string().regex(VOICE_PROVIDER_ID).optional(),
    providers: z.record(z.string().regex(VOICE_PROVIDER_ID), voiceProviderSettingsSchema),
  })
  .strict();

/** Reads the stored voice settings; nothing stored is none. */
export function decodeVoiceSettings(raw: unknown): VoiceSettings {
  if (raw === undefined || raw === null) return { providers: {} };
  const v = (raw as { v?: unknown }).v;
  if (typeof v === "number" && v > VOICE_SETTINGS_VERSION) {
    throw new KodelError(
      "UNSUPPORTED_FORMAT",
      `the voice settings are of version ${v}, written by a newer kodel: upgrade kodel`,
    );
  }
  const parsed = voiceSettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new KodelError(
      "CONFIG_INVALID",
      `the voice settings cannot be read${issue ? ` (${issue.path.join(".") || "file"}: ${issue.message})` : ""}`,
    );
  }
  const { v: _v, ...settings } = parsed.data;
  return settings;
}

/** The stored form of the voice settings: every field, under the current version. */
export function encodeVoiceSettings(settings: VoiceSettings): Record<string, unknown> {
  const encoded = { v: VOICE_SETTINGS_VERSION, ...settings };
  decodeVoiceSettings(encoded);
  return encoded;
}
