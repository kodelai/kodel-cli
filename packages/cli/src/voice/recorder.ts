/**
 * The debug record of a voice session (`docs/voice.md`, "Recording for debug"), on only with `KODEL_VOICE_RECORD=1`:
 * a folder per session with `events.jsonl` (every event of the relay and of the provider, by milliseconds from the
 * start, the text redacted and the audio as its size) and two WAV files, what the person said as it went to the
 * provider and what the voice said as it came back. Audio cannot be redacted: it is kept as given.
 */
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { VOICE_SAMPLE_RATE } from "@kodel-ai/pipeline-core";

/** A session's recording stops growing past this much audio per track (30 minutes). */
export const RECORD_MAX_AUDIO_BYTES = 30 * 60 * VOICE_SAMPLE_RATE * 2;

export interface VoiceRecorder {
  readonly dir: string;
  event(kind: string, data: Record<string, unknown>): void;
  personAudio(pcm: Uint8Array): void;
  voiceAudio(pcm: Uint8Array): void;
  close(): Promise<void>;
}

/** The 44-byte header of a WAV of PCM16 mono at the voice's rate, for `bytes` of samples. */
export function wavHeader(bytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + bytes, 4);
  h.write("WAVE", 8);
  h.write("fmt ", 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(VOICE_SAMPLE_RATE, 24);
  h.writeUInt32LE(VOICE_SAMPLE_RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(bytes, 40);
  return h;
}

/** A WAV whose header is written again with the real length when it is closed. */
async function wavTrack(path: string) {
  const file = await open(path, "w", 0o600);
  await file.write(wavHeader(0), 0, 44, 0);
  let bytes = 0;
  let chain: Promise<unknown> = Promise.resolve();
  return {
    add(pcm: Uint8Array) {
      if (bytes + pcm.length > RECORD_MAX_AUDIO_BYTES) return;
      const at = 44 + bytes;
      bytes += pcm.length;
      const copy = Buffer.from(pcm);
      chain = chain.then(() => file.write(copy, 0, copy.length, at));
    },
    async close() {
      await chain;
      await file.write(wavHeader(bytes), 0, 44, 0);
      await file.close();
    },
  };
}

export async function openVoiceRecorder(input: {
  /** The folder the sessions' folders go in: `<state base>/voice`. */
  root: string;
  manager: string;
  now?: () => number;
  redact(text: string): string;
}): Promise<VoiceRecorder> {
  const now = input.now ?? Date.now;
  const started = now();
  const stamp = new Date(started).toISOString().replace(/[:.]/g, "-");
  const dir = join(input.root, `${stamp}-${input.manager.replace(/[^A-Za-z0-9_-]/g, "_")}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const events = await open(join(dir, "events.jsonl"), "w", 0o600);
  const person = await wavTrack(join(dir, "person.wav"));
  const voice = await wavTrack(join(dir, "voice.wav"));
  let chain: Promise<unknown> = Promise.resolve();
  let closed = false;
  let closing: Promise<void> | undefined;
  return {
    dir,
    event(kind, data) {
      if (closed) return;
      const line = `${input.redact(JSON.stringify({ t: now() - started, kind, ...data }))}\n`;
      chain = chain.then(() => events.write(line));
    },
    personAudio(pcm) {
      if (!closed) person.add(pcm);
    },
    voiceAudio(pcm) {
      if (!closed) voice.add(pcm);
    },
    close() {
      // Each caller waits for the files to be whole: the relay closes on the socket's end, a test or a stop again.
      if (closing === undefined) {
        closed = true;
        closing = (async () => {
          await chain;
          await events.close();
          await Promise.all([person.close(), voice.close()]);
        })();
      }
      return closing;
    },
  };
}

/**
 * A provider's event as the log keeps it: the base64 audio of an append (`audio`) or of a piece of speech (`delta` of
 * an `…audio.delta`) is replaced by its size in bytes, so the log stays text; the audio is in the WAV files.
 */
export function withoutAudio(event: Record<string, unknown>): Record<string, unknown> {
  const type = typeof event.type === "string" ? event.type : "";
  const key =
    type === "input_audio_buffer.append"
      ? "audio"
      : type.endsWith("audio.delta")
        ? "delta"
        : undefined;
  const value = key === undefined ? undefined : event[key];
  if (key === undefined || typeof value !== "string") return event;
  const { [key]: _audio, ...rest } = event;
  return { ...rest, [`${key}_bytes`]: Buffer.from(value, "base64").length };
}
