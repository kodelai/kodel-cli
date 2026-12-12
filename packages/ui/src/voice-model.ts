/**
 * What the voice of a manager shows and plays, apart from the screen (`voice.tsx`): the lines of the talk, its cost
 * and the audio format the node speaks (`docs/voice.md`).
 */

import type { VoiceTalkLine } from "@kodel-ai/node-client";

/** The lines of the talk kept on the screen: speech and calls. */
const KEEP = 300;

export type VoiceLine =
  /** `cut`: the person spoke over the voice, and the rest of this answer was not said. */
  | { who: "person" | "voice"; text: string; final: boolean; cut?: boolean }
  /** A call of a tool: what the voice looked up, with what, and the start of what came back. */
  | {
      who: "tool";
      id: string;
      name: string;
      args: string;
      /** `waiting`: the voice went on while the manager works; its answer comes late, and `late` marks it. */
      state: "running" | "waiting" | "done" | "failed";
      late?: boolean;
      ms?: number;
      result?: string;
      chars?: number;
    };

export interface VoiceCost {
  dollars: number;
  unpriced: string[];
}

/** `≈ $0.004`, `≈ $0.12`, with a `+` when a part had no price. */
export function costText(cost: VoiceCost): string {
  const d = cost.dollars;
  const amount = d < 0.01 ? d.toFixed(3) : d.toFixed(2);
  return `≈ $${amount}${cost.unpriced.length > 0 ? "+" : ""}`;
}

export function costTitle(cost: VoiceCost): string {
  const base =
    "What this talk cost at the voice provider, by kodel's table of its prices: the voice model and the transcription. The manager's turns are not counted.";
  return cost.unpriced.length > 0
    ? `${base} No price known for ${cost.unpriced.join(", ")}.`
    : base;
}

/** Float samples of the microphone as PCM16 little-endian. */
export function toPcm16(input: Float32Array): ArrayBuffer {
  const out = new DataView(new ArrayBuffer(input.length * 2));
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    out.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out.buffer;
}

/** PCM16 little-endian as float samples to play. */
export function fromPcm16(data: ArrayBuffer): Float32Array<ArrayBuffer> {
  const view = new DataView(data);
  const out = new Float32Array(Math.floor(data.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

/**
 * Keeps the talk's lines: a partial line of the same speaker is replaced, a final one closes it; the end of a call
 * replaces its start, wherever it is.
 */
export function addLine(lines: VoiceLine[], line: VoiceLine): VoiceLine[] {
  if (line.who === "tool") {
    const at = lines.findIndex((l) => l.who === "tool" && l.id === line.id);
    if (at >= 0) return lines.map((l, i) => (i === at ? line : l));
    return [...lines, line].slice(-KEEP);
  }
  const last = lines.at(-1);
  const next =
    last && last.who === line.who && !last.final ? [...lines.slice(0, -1), line] : [...lines, line];
  return next.slice(-KEEP);
}

/** Marks the voice's last answer as cut, when the person spoke over it. */
export function cutLast(lines: VoiceLine[]): VoiceLine[] {
  const at = lines.findLastIndex((l) => l.who === "voice");
  if (at < 0) return lines;
  const last = lines[at];
  if (last === undefined || last.who !== "voice" || last.cut) return lines;
  // Only the answer that was being said: one followed by the person's words was already over.
  if (lines.slice(at + 1).some((l) => l.who === "person")) return lines;
  return lines.map((l, i) => (i === at ? { ...last, cut: true } : l));
}

/** One thing shown of an earlier talk. */
export type PastLine =
  | { kind: "start"; talk: string; at: number }
  | { kind: "person" | "voice"; talk: string; text: string }
  | { kind: "tool"; talk: string; name: string; text: string; ok: boolean; ms?: number }
  | { kind: "end"; talk: string; at: number; seconds?: number; dollars?: number };

/** The earlier talks as the panel shows them: a divider at each start and end, the words and the calls between. */
export function pastLines(lines: readonly VoiceTalkLine[]): PastLine[] {
  const out: PastLine[] = [];
  const starts = new Map<string, number>();
  for (const l of lines) {
    if (l.kind === "start") {
      starts.set(l.talk, l.at);
      out.push({ kind: "start", talk: l.talk, at: l.at });
    } else if ((l.kind === "person" || l.kind === "voice") && l.text) {
      out.push({ kind: l.kind, talk: l.talk, text: l.text });
    } else if (l.kind === "tool" && l.name) {
      out.push({
        kind: "tool",
        talk: l.talk,
        name: l.name,
        text: l.text ?? "",
        ok: l.ok !== false,
        ...(l.ms === undefined ? {} : { ms: l.ms }),
      });
    } else if (l.kind === "end") {
      const from = starts.get(l.talk);
      out.push({
        kind: "end",
        talk: l.talk,
        at: l.at,
        ...(from === undefined ? {} : { seconds: Math.round((l.at - from) / 1000) }),
        ...(l.dollars === undefined ? {} : { dollars: l.dollars }),
      });
    }
  }
  return out;
}

/**
 * Whether a person's message of the feed is a question the voice passed: the same text, or that text with what the node
 * added after it (a note of a test of slow answers).
 */
export function fromVoice(asked: ReadonlySet<string>, text: string): boolean {
  const said = text.trim();
  if (asked.has(said)) return true;
  for (const question of asked) if (said.startsWith(`${question}\n`)) return true;
  return false;
}

/** The questions the voice passed to the manager, as their messages read: from the calls of `ask_manager`. */
export function askedQuestions(
  past: readonly VoiceTalkLine[],
  lines: readonly VoiceLine[],
): Set<string> {
  const asked = new Set<string>();
  const add = (args: string) => {
    try {
      const parsed = JSON.parse(args) as { question?: unknown };
      if (typeof parsed.question === "string" && parsed.question.trim() !== "")
        asked.add(parsed.question.trim());
    } catch {
      // Arguments cut short cannot be read.
    }
  };
  for (const l of past) {
    if (l.kind === "tool" && l.name === "ask_manager" && l.text) add(l.text.split(" → ")[0] ?? "");
  }
  for (const l of lines) if (l.who === "tool" && l.name === "ask_manager") add(l.args);
  return asked;
}

/** `0:42`, `12:05`, `1:02:09`. */
export function clockText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** A tool's name as the panel says it while it runs: `Checking the inbox…`. */
export function toolDoing(name: string): string {
  switch (name) {
    case "inbox":
      return "Checking the inbox…";
    case "tasks":
      return "Reading the tasks…";
    case "projects":
      return "Reading the projects…";
    case "ask_manager":
      return "Asking the manager…";
    default:
      return `Calling ${name}…`;
  }
}

/** What the window says when the microphone does not start: the platform may word the two cases it knows better. */
export interface MicHelp {
  /** The person or the system refused the microphone. */
  blocked: string;
  /** This window has no microphone to ask for at all. */
  unavailable: string;
}

/** The browser's words: a page gets a microphone only over HTTPS or from localhost, and is allowed it by the person. */
export const BROWSER_MIC_HELP: MicHelp = {
  blocked:
    "The microphone is blocked for this page: allow it in the browser's address bar, then try again.",
  unavailable:
    "This page cannot use a microphone: a browser gives one only to a page served over HTTPS or from localhost.",
};

/**
 * Why the microphone did not start, in the person's words: `error` is what `getUserMedia` rejected with, or
 * `"unavailable"` when the window has no `getUserMedia`. `retry` is false when trying again cannot help.
 */
export function micError(
  error: unknown,
  help: MicHelp = BROWSER_MIC_HELP,
): { message: string; retry: boolean } {
  if (error === "unavailable") return { message: help.unavailable, retry: false };
  const name = error instanceof Error || error instanceof DOMException ? error.name : "";
  switch (name) {
    case "NotAllowedError":
    case "SecurityError":
      return { message: help.blocked, retry: true };
    case "NotFoundError":
    case "OverconstrainedError":
      return { message: "No microphone was found: connect one, then try again.", retry: true };
    case "NotReadableError":
    case "AbortError":
      return {
        message: "The microphone did not start: another app may hold it. Close it, then try again.",
        retry: true,
      };
    default: {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : ".";
      return { message: `The microphone did not start${detail}`, retry: true };
    }
  }
}
