/**
 * The voice engine of OpenAI's Realtime API over a WebSocket (`docs/voice.md`): the node holds the connection and the
 * key; the person's page never sees either. Audio is PCM16 at 24 kHz both ways, which is also what the API takes, so
 * nothing is resampled. A tool call is handed to the node and answered with `toolResult`; the model goes on once every
 * call of its answer has its output.
 */
import {
  VOICE_SAMPLE_RATE,
  type VoiceEngine,
  type VoiceEvent,
  type VoiceMic,
  type VoicePatience,
  type VoiceSession,
  type VoiceSessionSpec,
} from "@kodel-ai/pipeline-core";

export const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime";
export const OPENAI_DEFAULT_MODEL = "gpt-realtime-2.1";
export const OPENAI_DEFAULT_VOICE = "marin";
export const OPENAI_DEFAULT_TRANSCRIBE = "gpt-4o-mini-transcribe";
/** Audio held while the connection opens: about two seconds; older audio is dropped. */
const PENDING_LIMIT = 2 * VOICE_SAMPLE_RATE * 2;

/** The little of a WebSocket the adapter uses, so a test gives a fake one. */
export interface RealtimeSocket {
  send(text: string): void;
  close(): void;
  on(event: "open", listener: () => void): void;
  on(event: "message", listener: (text: string) => void): void;
  on(event: "close", listener: (reason: string) => void): void;
  on(event: "error", listener: (message: string) => void): void;
}

export type RealtimeSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => RealtimeSocket;

/** The WebSocket of the runtime (Node 22 and Bun have one), with the headers both take beside the standard. */
export const globalRealtimeSocket: RealtimeSocketFactory = (url, headers) => {
  const Ws = globalThis.WebSocket as unknown as new (
    url: string,
    init: { headers: Record<string, string> },
  ) => WebSocket;
  const ws = new Ws(url, { headers });
  return {
    send: (text) => ws.send(text),
    close: () => ws.close(),
    on(event: string, listener: (value: string) => void) {
      if (event === "open") ws.addEventListener("open", () => listener(""));
      else if (event === "message")
        ws.addEventListener("message", (e) => listener(typeof e.data === "string" ? e.data : ""));
      else if (event === "close")
        ws.addEventListener("close", (e) => listener(`${e.code}${e.reason ? ` ${e.reason}` : ""}`));
      else ws.addEventListener("error", () => listener("the connection to OpenAI failed"));
    },
  } as RealtimeSocket;
};

export interface OpenAiVoiceOptions {
  apiKey: string;
  model?: string;
  voice?: string;
  transcribe?: string;
  /** The noise reduction of the person's microphone; `far` (a laptop's) by default. */
  mic?: VoiceMic;
  /** How long the model waits before it answers; `patient` by default. */
  patience?: VoicePatience;
  socket?: RealtimeSocketFactory;
  url?: string;
}

/** The eagerness of the semantic turn detection for each patience. */
const EAGERNESS: Record<VoicePatience, string> = { eager: "high", normal: "auto", patient: "low" };

/** Dollars per million tokens of a Realtime model. */
export interface RealtimePrice {
  textIn: number;
  textCached: number;
  textOut: number;
  audioIn: number;
  audioCached: number;
  audioOut: number;
}

/**
 * The prices of OpenAI's model pages, read 2026-12-09. A snapshot (`gpt-realtime-2025-08-28`) takes the price of the
 * model it is a snapshot of. `gpt-realtime-mini` is left out: its page gives no audio prices.
 */
export const OPENAI_REALTIME_PRICES: Record<string, RealtimePrice> = {
  "gpt-realtime": {
    textIn: 4,
    textCached: 0.4,
    textOut: 16,
    audioIn: 32,
    audioCached: 0.4,
    audioOut: 64,
  },
  "gpt-realtime-1.5": {
    textIn: 4,
    textCached: 0.4,
    textOut: 16,
    audioIn: 32,
    audioCached: 0.4,
    audioOut: 64,
  },
  "gpt-realtime-2": {
    textIn: 4,
    textCached: 0.4,
    textOut: 24,
    audioIn: 32,
    audioCached: 0.4,
    audioOut: 64,
  },
  "gpt-realtime-2.1": {
    textIn: 4,
    textCached: 0.4,
    textOut: 24,
    audioIn: 32,
    audioCached: 0.4,
    audioOut: 64,
  },
  "gpt-realtime-2.1-mini": {
    textIn: 0.6,
    textCached: 0.06,
    textOut: 2.4,
    audioIn: 10,
    audioCached: 0.3,
    audioOut: 20,
  },
};

/** The transcription models, read 2026-12-09: by tokens (dollars per million) or by the minute. */
export const OPENAI_TRANSCRIBE_PRICES: Record<
  string,
  { audioIn: number; textOut: number } | { perMinute: number }
> = {
  "gpt-4o-mini-transcribe": { audioIn: 1.25, textOut: 5 },
  "gpt-4o-transcribe": { audioIn: 2.5, textOut: 10 },
  "gpt-transcribe": { perMinute: 0.0045 },
};

/** A model's price, or its snapshot's (`<name>-YYYY-MM-DD`): `gpt-realtime-mini` is not a snapshot of `gpt-realtime`. */
const priceOf = <T>(table: Record<string, T>, model: string): T | undefined => {
  const name = model.replace(/-\d{4}-\d{2}-\d{2}$/, "");
  return Object.hasOwn(table, name) ? table[name] : undefined;
};

/** `response.done` → `response.usage`. */
export interface RealtimeUsage {
  input_token_details?: {
    text_tokens?: number;
    audio_tokens?: number;
    cached_tokens_details?: { text_tokens?: number; audio_tokens?: number };
  };
  output_token_details?: { text_tokens?: number; audio_tokens?: number };
}

/** What one answer cost; cached input is billed at its own price and is part of the input counts. */
export function realtimeCost(model: string, usage: RealtimeUsage): number | undefined {
  const price = priceOf(OPENAI_REALTIME_PRICES, model);
  if (price === undefined) return undefined;
  const input = usage.input_token_details ?? {};
  const cached = input.cached_tokens_details ?? {};
  const output = usage.output_token_details ?? {};
  const textCached = cached.text_tokens ?? 0;
  const audioCached = cached.audio_tokens ?? 0;
  const text = Math.max(0, (input.text_tokens ?? 0) - textCached);
  const audio = Math.max(0, (input.audio_tokens ?? 0) - audioCached);
  return (
    (text * price.textIn +
      textCached * price.textCached +
      audio * price.audioIn +
      audioCached * price.audioCached +
      (output.text_tokens ?? 0) * price.textOut +
      (output.audio_tokens ?? 0) * price.audioOut) /
    1_000_000
  );
}

/** `conversation.item.input_audio_transcription.completed` → `usage`. */
export type TranscriptionUsage =
  | { type: "tokens"; input_tokens?: number; output_tokens?: number }
  | { type: "duration"; seconds?: number };

export function transcriptionCost(model: string, usage: TranscriptionUsage): number | undefined {
  const price = priceOf(OPENAI_TRANSCRIBE_PRICES, model);
  if (price === undefined) return undefined;
  if ("perMinute" in price) {
    return usage.type === "duration" ? ((usage.seconds ?? 0) / 60) * price.perMinute : undefined;
  }
  if (usage.type !== "tokens") return undefined;
  return (
    ((usage.input_tokens ?? 0) * price.audioIn + (usage.output_tokens ?? 0) * price.textOut) /
    1_000_000
  );
}

type ServerEvent = {
  type?: string;
  delta?: string;
  transcript?: string;
  item_id?: string;
  item?: { type?: string; call_id?: string; name?: string; arguments?: string };
  response?: { usage?: RealtimeUsage };
  usage?: TranscriptionUsage;
  error?: { message?: string };
};

/** How long after the person stops a late answer is told when nothing answered them. */
const QUIET_MS = 4_000;

export function openAiVoiceEngine(options: OpenAiVoiceOptions): VoiceEngine {
  const model = options.model ?? OPENAI_DEFAULT_MODEL;
  const transcribe = options.transcribe ?? OPENAI_DEFAULT_TRANSCRIBE;
  const connect = options.socket ?? globalRealtimeSocket;
  return {
    id: "openai",
    model,
    async open(spec: VoiceSessionSpec): Promise<VoiceSession> {
      const url = `${options.url ?? OPENAI_REALTIME_URL}?model=${encodeURIComponent(model)}`;
      const ws = connect(url, { authorization: `Bearer ${options.apiKey}` });
      const listeners: ((event: VoiceEvent) => void)[] = [];
      const emit = (event: VoiceEvent) => {
        for (const listener of listeners) listener(event);
      };
      let ready = false;
      let ended = false;
      let pending: Buffer[] = [];
      let pendingBytes = 0;
      // The calls of the model's current answer: it is asked to go on once all have an output and the answer is done.
      const calls = new Set<string>();
      let called = false;
      let answerDone = false;
      // Whether an answer is being given (`active`: a cancel with none is an error of the API), and whether one was
      // asked for and not yet confirmed (`asked`: an error clears it, so a refused request never blocks the talk).
      let active = false;
      let asked = false;
      // After a cancel (a talk paused at its limit) no answer is asked for, neither the one that follows the results of
      // the calls nor one for a late answer: each would be paid for. The relay passes nothing on while the talk is
      // paused, so the first thing it passes on again (audio, a result, a late answer) lifts the hold.
      let holding = false;
      // Whether the person is speaking, and what waits to be told at the next pause (`tell`).
      let speaking = false;
      const told: { tool: string; text: string }[] = [];
      let lateCalls = 0;
      let quiet: ReturnType<typeof setTimeout> | undefined;
      const voiceText = new Map<string, string>();

      const send = (event: Record<string, unknown>) => {
        if (ended) return;
        spec.trace?.("out", event);
        ws.send(JSON.stringify(event));
      };
      const append = (pcm: Uint8Array) =>
        send({ type: "input_audio_buffer.append", audio: Buffer.from(pcm).toString("base64") });
      const goOn = () => {
        if (holding || !called || !answerDone || calls.size > 0) return;
        called = false;
        asked = true;
        send({ type: "response.create" });
      };
      const flush = () => {
        if (!ready || ended || holding || active || asked || speaking || called || calls.size > 0)
          return;
        if (told.length === 0) return;
        // A late answer is the data of a call of its tool, as the first answer was: never an instruction of the session.
        for (const { tool, text } of told.splice(0)) {
          lateCalls += 1;
          const callId = `late_${lateCalls}`;
          send({
            type: "conversation.item.create",
            item: { type: "function_call", call_id: callId, name: tool, arguments: "{}" },
          });
          send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: callId, output: text },
          });
        }
        asked = true;
        send({ type: "response.create" });
      };
      const lift = () => {
        if (!holding) return;
        holding = false;
        goOn();
        flush();
      };
      const end = (reason: string) => {
        if (ended) return;
        ended = true;
        clearTimeout(quiet);
        emit({ type: "end", reason });
      };

      ws.on("open", () => {
        send({
          type: "session.update",
          session: {
            type: "realtime",
            model,
            instructions: spec.instructions,
            output_modalities: ["audio"],
            audio: {
              input: {
                format: { type: "audio/pcm", rate: VOICE_SAMPLE_RATE },
                transcription: {
                  model: transcribe,
                  ...(spec.language === undefined ? {} : { language: spec.language }),
                },
                // A plain level threshold took background noise for speech and answered it; the semantic detector
                // waits for words that end a turn, and the noise reduction of a laptop's microphone keeps hum out.
                noise_reduction: { type: options.mic === "near" ? "near_field" : "far_field" },
                turn_detection: {
                  type: "semantic_vad",
                  eagerness: EAGERNESS[options.patience ?? "patient"],
                },
              },
              output: {
                format: { type: "audio/pcm", rate: VOICE_SAMPLE_RATE },
                voice: options.voice ?? OPENAI_DEFAULT_VOICE,
              },
            },
            tools: spec.tools.map((tool) => ({
              type: "function",
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
            })),
            tool_choice: "auto",
          },
        });
        ready = true;
        for (const chunk of pending) append(chunk);
        pending = [];
        pendingBytes = 0;
        flush();
      });
      ws.on("message", (text) => {
        let event: ServerEvent;
        try {
          event = JSON.parse(text) as ServerEvent;
        } catch {
          return;
        }
        spec.trace?.("in", event as Record<string, unknown>);
        switch (event.type) {
          case "response.output_audio.delta":
            if (event.delta) emit({ type: "audio", pcm: Buffer.from(event.delta, "base64") });
            return;
          case "response.output_audio_transcript.delta": {
            const id = event.item_id ?? "";
            const so = (voiceText.get(id) ?? "") + (event.delta ?? "");
            voiceText.set(id, so);
            emit({ type: "transcript", who: "voice", text: so, final: false });
            return;
          }
          case "response.output_audio_transcript.done":
            voiceText.delete(event.item_id ?? "");
            emit({ type: "transcript", who: "voice", text: event.transcript ?? "", final: true });
            return;
          case "conversation.item.input_audio_transcription.completed":
            emit({ type: "transcript", who: "person", text: event.transcript ?? "", final: true });
            if (event.usage) {
              emit({
                type: "usage",
                part: "transcription",
                what: transcribe,
                dollars: transcriptionCost(transcribe, event.usage),
              });
            }
            return;
          case "input_audio_buffer.speech_started":
            speaking = true;
            emit({ type: "interrupted" });
            return;
          case "input_audio_buffer.speech_stopped":
            speaking = false;
            // The turn detection answers the person on its own and what waits is told after it; this is for a pause
            // that nothing answered (a cough), late enough not to race that answer.
            clearTimeout(quiet);
            quiet = setTimeout(flush, QUIET_MS);
            return;
          case "response.created":
            answerDone = false;
            active = true;
            asked = false;
            // An answer that begins while the talk is paused (asked for before the cancel, or begun by the turn
            // detection from audio it had) would be paid for: it is cut as it starts.
            if (holding) send({ type: "response.cancel" });
            return;
          case "response.output_item.done": {
            const item = event.item;
            if (item?.type !== "function_call" || !item.call_id || !item.name) return;
            calls.add(item.call_id);
            called = true;
            emit({
              type: "tool",
              callId: item.call_id,
              name: item.name,
              args: item.arguments ?? "{}",
            });
            return;
          }
          case "response.done":
            // The answer is over before its cost is told: a pause that cost brings has no answer left to cancel.
            answerDone = true;
            active = false;
            if (event.response?.usage) {
              emit({
                type: "usage",
                part: "model",
                what: model,
                dollars: realtimeCost(model, event.response.usage),
              });
            }
            goOn();
            flush();
            return;
          case "error":
            // A refused request for an answer leaves none to wait for.
            if (asked && !active) asked = false;
            emit({ type: "error", message: event.error?.message ?? "OpenAI reported an error" });
            return;
        }
      });
      ws.on("close", (reason) => end(`OpenAI closed the connection (${reason})`));
      ws.on("error", (message) => {
        emit({ type: "error", message });
        end(message);
      });

      return {
        sendAudio(pcm) {
          if (ended) return;
          lift();
          if (ready) {
            append(pcm);
            return;
          }
          pending.push(Buffer.from(pcm));
          pendingBytes += pcm.length;
          while (pendingBytes > PENDING_LIMIT && pending.length > 0) {
            pendingBytes -= pending.shift()?.length ?? 0;
          }
        },
        cancel() {
          if (ended) return;
          holding = true;
          if (!ready) return;
          if (active) send({ type: "response.cancel" });
          send({ type: "input_audio_buffer.clear" });
        },
        toolResult(callId, output) {
          lift();
          if (!calls.delete(callId)) return;
          send({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: callId, output },
          });
          goOn();
        },
        tell(tool, text) {
          if (ended) return;
          lift();
          told.push({ tool, text });
          flush();
        },
        onEvent(listener) {
          listeners.push(listener);
        },
        close() {
          if (ended) return;
          ended = true;
          clearTimeout(quiet);
          ws.close();
        },
      };
    },
  };
}
