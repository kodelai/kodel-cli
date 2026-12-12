/**
 * The debug record of a voice session (`docs/voice.md`, "Recording for debug"), on only with `KODEL_VOICE_RECORD=1`:
 * a folder per session with `events.jsonl` (every event of the relay and of the provider, by milliseconds from the
 * start, the text redacted and the audio as its size) and two WAV files, what the person said as it went to the
 * provider and what the voice said as it came back. Audio cannot be redacted: it is kept as given.
 */
import { type FileHandle, mkdir, open } from "node:fs/promises";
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

/**
 * The writes of one file, one after another. A write that fails (a full disk) stops the file's record: the ones after
 * it are dropped and nothing rejects, so a debug record never takes the node down with it.
 */
function writer() {
  let chain: Promise<void> = Promise.resolve();
  let failed = false;
  return {
    add(write: () => Promise<unknown>) {
      chain = chain.then(async () => {
        if (failed) return;
        try {
          await write();
        } catch {
          failed = true;
        }
      });
    },
    done: () => chain,
  };
}

/** How the recorder opens its files: `fs.open` (a test gives one whose writes fail). */
export type OpenFile = (path: string, flags: string, mode: number) => Promise<FileHandle>;

/** A WAV whose header is written again with the real length when it is closed. */
async function wavTrack(path: string, openFile: OpenFile) {
  const file = await openFile(path, "wx", 0o600);
  try {
    await file.write(wavHeader(0), 0, 44, 0);
  } catch (error) {
    await file.close().catch(() => undefined);
    throw error;
  }
  let bytes = 0;
  const writes = writer();
  return {
    add(pcm: Uint8Array) {
      if (bytes + pcm.length > RECORD_MAX_AUDIO_BYTES) return;
      const at = 44 + bytes;
      bytes += pcm.length;
      const copy = Buffer.from(pcm);
      writes.add(() => file.write(copy, 0, copy.length, at));
    },
    async close() {
      writes.add(() => file.write(wavHeader(bytes), 0, 44, 0));
      await writes.done();
      await file.close().catch(() => undefined);
    },
  };
}

/** A folder of its own for a session: two opened in the same millisecond for one conversation get two. */
async function folderOf(root: string, name: string): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (let n = 1; ; n++) {
    const dir = join(root, n === 1 ? name : `${name}-${n}`);
    try {
      await mkdir(dir, { mode: 0o700 });
      return dir;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n >= 100) throw error;
    }
  }
}

export async function openVoiceRecorder(input: {
  /** The folder the sessions' folders go in: `<state base>/voice`. */
  root: string;
  manager: string;
  now?: () => number;
  redact(text: string): string;
  openFile?: OpenFile;
}): Promise<VoiceRecorder> {
  const now = input.now ?? Date.now;
  const openFile = input.openFile ?? open;
  const started = now();
  const stamp = new Date(started).toISOString().replace(/[:.]/g, "-");
  const dir = await folderOf(
    input.root,
    `${stamp}-${input.manager.replace(/[^A-Za-z0-9_-]/g, "_")}`,
  );
  const events = await openFile(join(dir, "events.jsonl"), "wx", 0o600);
  // A record that cannot be opened whole (a full disk) leaves no file open behind it: the talk goes on without one.
  let person: Awaited<ReturnType<typeof wavTrack>> | undefined;
  let voice: Awaited<ReturnType<typeof wavTrack>>;
  try {
    person = await wavTrack(join(dir, "person.wav"), openFile);
    voice = await wavTrack(join(dir, "voice.wav"), openFile);
  } catch (error) {
    await Promise.all([events.close().catch(() => undefined), person?.close()]);
    throw error;
  }
  const tracks = { person, voice };
  const writes = writer();
  let closed = false;
  let closing: Promise<void> | undefined;
  return {
    dir,
    event(kind, data) {
      if (closed) return;
      const line = `${input.redact(JSON.stringify({ t: now() - started, kind, ...data }))}\n`;
      writes.add(() => events.write(line));
    },
    personAudio(pcm) {
      if (!closed) tracks.person.add(pcm);
    },
    voiceAudio(pcm) {
      if (!closed) tracks.voice.add(pcm);
    },
    close() {
      // Each caller waits for the files to be whole: the relay closes on the socket's end, a test or a stop again.
      if (closing === undefined) {
        closed = true;
        closing = (async () => {
          await writes.done();
          await events.close().catch(() => undefined);
          await Promise.all([tracks.person.close(), tracks.voice.close()]);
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
