/** @jsxImportSource preact */
/**
 * Talking to a manager by voice (`docs/voice.md`). One talk at a time on a device, held above the screens
 * (`VoiceTalkProvider`), so it goes on when the person opens another screen. The page sends the microphone to the node
 * as PCM16 at 24 kHz over the conversation's WebSocket and plays what comes back; the node holds the provider and its
 * key. The voice is an agent of its own: what it says stays in its panel, apart from the manager's feed, and what it
 * asks the manager appears in the manager's feed as a message from the voice.
 */
import type { VoiceTalkLine } from "@kodel-ai/node-client";
import type { ComponentChildren } from "preact";
import { createContext } from "preact";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { ClientContext, useClient, usePlatform } from "./context";
import type { VoiceSocket } from "./platform";
import {
  addLine,
  askedQuestions,
  clockText,
  costText,
  costTitle,
  cutLast,
  fromPcm16,
  micError,
  type PastLine,
  pastLines,
  toolDoing,
  toPcm16,
  type VoiceCost,
  type VoiceLine,
} from "./voice-model";
import {
  PANEL_DEFAULT,
  PANEL_MIN,
  PREFS_EVENT,
  readPrefs,
  type VoicePrefs,
  writePrefs,
} from "./voice-settings-model";
import { hashOf } from "./workspace-model";

export type { VoiceCost, VoiceLine } from "./voice-model";

const RATE = 24_000;

/**
 * The conversation of a talk opened at the start of a session, before there is one: the voice's first question to the
 * manager starts it (or the person's first words, `bind`), and the talk goes on there.
 */
export const VOICE_NEW = "";

export type VoiceState =
  | "off"
  | "connecting"
  | "listening"
  | "speaking"
  | "checking"
  | "paused"
  | "ended"
  | "error";

/** What the person can do about a stop: open the voice settings, or try again. */
/** `none`: trying again cannot help, so the screen offers no Try again. */
type Fix = "settings" | "retry" | "none";

export interface VoiceTalk {
  /** The node has a voice set up and on (`GET /v1/node` says `voice`). */
  setUp: boolean;
  /** This place can open the voice's socket (a web page; the desktop app not yet). */
  canTalk: boolean;
  /** The provider and model of the node's voice, when set up. */
  provider: { name: string; model: string } | undefined;
  /** The conversation the talk, or the panel left open after one, belongs to. */
  manager: string | undefined;
  live: boolean;
  state: VoiceState;
  /** The tool being called, while `checking`. */
  tool: string | undefined;
  muted: boolean;
  lines: VoiceLine[];
  /** The earlier talks of the conversation, as the node keeps them. */
  past: VoiceTalkLine[];
  cost: VoiceCost | undefined;
  /** Dollars the talk may cost before it pauses, as the node says now. */
  limit: number | undefined;
  error: { message: string; fix?: Fix } | undefined;
  recording: boolean;
  startedAt: number | undefined;
  endedAt: number | undefined;
  /** The panel is shown for `manager`. */
  open: boolean;
  prefs: VoicePrefs;
  start(manager: string): void;
  /** Opens the panel on a conversation's earlier talks, without a talk. */
  show(manager: string): void;
  /** How loud the microphone is now, 0 to 1: read by the meters without a render of the screens. */
  level: { current: number };
  /** Ties a talk opened before its conversation to the conversation the person just started by writing. */
  bind(manager: string): void;
  stop(): void;
  toggleMute(): void;
  keepTalking(): void;
  close(): void;
  setPrefs(change: Partial<VoicePrefs>): void;
}

const VoiceContext = createContext<VoiceTalk | undefined>(undefined);

export function useVoiceTalk(): VoiceTalk | undefined {
  return useContext(VoiceContext);
}

const STATE_WORDS: Record<VoiceState, string> = {
  off: "Off",
  connecting: "Connecting…",
  listening: "Listening",
  speaking: "Speaking",
  checking: "Looking it up…",
  paused: "Paused",
  ended: "Ended",
  error: "Stopped",
};

type NodeEvent = {
  type?: string;
  who?: string;
  text?: string;
  final?: boolean;
  state?: string;
  late?: boolean;
  name?: string;
  message?: string;
  reason?: string;
  recording?: boolean;
  dollars?: number;
  unpriced?: string[];
  id?: string;
  args?: string;
  ok?: boolean;
  ms?: number;
  result?: string;
  chars?: number;
  limit?: number;
};

/** Holds the one talk of this device. */
export function VoiceTalkProvider(props: { children: ComponentChildren }) {
  // Above the screens, where a frame may show no node yet (it starts, it stopped answering): no client, no voice.
  const api = useContext(ClientContext);
  const platform = usePlatform();
  const [provider, setProvider] = useState<{ name: string; model: string } | undefined>();
  const [recordingSetting, setRecordingSetting] = useState(false);
  const [manager, setManager] = useState<string | undefined>();
  const [live, setLive] = useState(false);
  const [state, setState] = useState<VoiceState>("off");
  const [tool, setTool] = useState<string | undefined>();
  const [muted, setMuted] = useState(false);
  const [lines, setLines] = useState<VoiceLine[]>([]);
  const [past, setPast] = useState<VoiceTalkLine[]>([]);
  const [cost, setCost] = useState<VoiceCost | undefined>();
  const [limit, setLimit] = useState<number | undefined>();
  const [error, setError] = useState<{ message: string; fix?: Fix } | undefined>();
  const [recording, setRecording] = useState(false);
  const [startedAt, setStartedAt] = useState<number | undefined>();
  const [endedAt, setEndedAt] = useState<number | undefined>();
  const [open, setOpen] = useState(false);
  const [prefs, setPrefsState] = useState<VoicePrefs>(readPrefs);
  const talk = useRef<
    { stop(why?: { message: string; fix?: Fix }): void; send(text: string): void } | undefined
  >(undefined);
  const mutedRef = useRef(false);
  const level = useRef(0);

  // Whether the node has a voice: asked again when the page comes back, so a change in the settings shows.
  useEffect(() => {
    if (api === undefined) {
      setProvider(undefined);
      return;
    }
    let gone = false;
    const ask = () =>
      api.node().then(
        (node) => {
          if (gone) return;
          // A node that says nothing of a voice (an older one) has none.
          const voice = node?.voice;
          setProvider(voice ? { name: voice.provider, model: voice.model } : undefined);
          setRecordingSetting(voice?.recording === true);
        },
        () => undefined,
      );
    void ask();
    const again = () => {
      if (document.visibilityState === "visible") void ask();
    };
    document.addEventListener("visibilitychange", again);
    window.addEventListener("hashchange", again);
    return () => {
      gone = true;
      document.removeEventListener("visibilitychange", again);
      window.removeEventListener("hashchange", again);
    };
  }, [api]);

  useEffect(() => {
    const sync = () => setPrefsState(readPrefs());
    window.addEventListener(PREFS_EVENT, sync);
    return () => window.removeEventListener(PREFS_EVENT, sync);
  }, []);

  // Another node, or none: a talk of the one before ends, and nothing of it stays on the screen of this one.
  useEffect(
    () => () => {
      talk.current?.stop();
      setManager(undefined);
      setOpen(false);
      setLines([]);
      setPast([]);
      setError(undefined);
      setState("off");
    },
    [api],
  );

  const loadPast = (id: string) =>
    (api?.voiceTalks(id) ?? Promise.resolve([])).then(
      (got) => setPast(got),
      () => setPast([]),
    );

  const start = (id: string) => {
    if (talk.current || platform.voiceSocket === undefined) return;
    const openSocket = platform.voiceSocket;
    setManager(id);
    setOpen(true);
    setError(undefined);
    setLines([]);
    setCost(undefined);
    setLimit(undefined);
    setTool(undefined);
    setMuted(false);
    mutedRef.current = false;
    setLive(true);
    setStartedAt(Date.now());
    setEndedAt(undefined);
    setState("connecting");
    setRecording(recordingSetting);
    if (id === VOICE_NEW) setPast([]);
    else void loadPast(id);

    let stopped = false;
    let ws: VoiceSocket | undefined;
    let mic: MediaStream | undefined;
    const ctx = new AudioContext({ sampleRate: RATE });
    const playing = new Set<AudioBufferSourceNode>();
    let next = 0;
    const cut = () => {
      for (const source of playing) source.stop();
      playing.clear();
      next = 0;
    };
    const stop = (why?: { message: string; fix?: Fix }) => {
      if (stopped) return;
      stopped = true;
      talk.current = undefined;
      cut();
      for (const track of mic?.getTracks() ?? []) track.stop();
      if (ws && ws.readyState <= WebSocket.OPEN) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "stop" }));
        ws.close();
      }
      void ctx.close();
      level.current = 0;
      setLive(false);
      setTool(undefined);
      setEndedAt(Date.now());
      setError(why);
      setState(why ? "error" : "ended");
    };
    talk.current = {
      stop,
      send: (text) => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(text);
      },
    };

    const onEvent = (event: NodeEvent) => {
      switch (event.type) {
        case "ready":
          setState("listening");
          setRecording(event.recording === true);
          setLimit(event.limit);
          return;
        case "transcript":
          if (event.text)
            setLines((all) =>
              addLine(all, {
                who: event.who === "person" ? "person" : "voice",
                text: event.text ?? "",
                final: event.final === true,
              }),
            );
          return;
        case "interrupted":
          if (playing.size > 0) setLines((all) => cutLast(all));
          cut();
          setState((s) => (s === "speaking" ? "listening" : s));
          return;
        case "tool": {
          const done = event.state === "done";
          const waiting = event.state === "waiting";
          // A late answer changes its own line only: the voice may be doing something else by then.
          if (event.late !== true) {
            setTool(done || waiting ? undefined : event.name);
            setState((s) => (s === "paused" ? s : done || waiting ? "listening" : "checking"));
          }
          setLines((all) =>
            addLine(all, {
              who: "tool",
              id: event.id ?? "",
              name: event.name ?? "?",
              // The start said the arguments; the end keeps them.
              args:
                event.args ??
                (all.find((l) => l.who === "tool" && l.id === event.id) as { args?: string })
                  ?.args ??
                "",
              state: done
                ? event.ok === false
                  ? "failed"
                  : "done"
                : waiting
                  ? "waiting"
                  : "running",
              ...(event.late === true ? { late: true } : {}),
              ...(event.ms === undefined ? {} : { ms: event.ms }),
              ...(event.result === undefined ? {} : { result: event.result }),
              ...(event.chars === undefined ? {} : { chars: event.chars }),
            }),
          );
          return;
        }
        case "cost":
          setCost({ dollars: event.dollars ?? 0, unpriced: event.unpriced ?? [] });
          return;
        case "manager":
          // The talk's conversation exists now: the screen goes to it, as a session started by writing does.
          if (event.id) {
            const to = event.id;
            setManager(to);
            // A conversation the talk just started has no earlier talks; this one is already on the screen.
            setPast([]);
            if (location.hash === "" || location.hash === "#/" || location.hash === "#") {
              location.hash = `#/manager/${encodeURIComponent(to)}`;
            }
          }
          return;
        case "paused":
          cut();
          setState("paused");
          setLimit(event.limit);
          return;
        case "resumed":
          setState("listening");
          setLimit(event.limit);
          return;
        case "error":
          setError({ message: event.message ?? "The voice reported an error.", fix: "settings" });
          return;
        case "end":
          stop({ message: event.reason ?? "The voice ended the talk.", fix: "settings" });
          return;
      }
    };

    const micFailed = (e: unknown) => {
      const why = micError(e, platform.micHelp);
      stop({ message: why.message, fix: why.retry ? "retry" : "none" });
    };
    // A browser has no `mediaDevices` on a page over plain HTTP, and WebKitGTK (the desktop on Linux) none at all.
    if (typeof navigator.mediaDevices?.getUserMedia !== "function") {
      micFailed("unavailable");
      return;
    }
    navigator.mediaDevices
      .getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      })
      .then((stream) => {
        if (stopped) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        mic = stream;
        const socket = openSocket(
          id === VOICE_NEW ? "/v1/voice" : `/v1/managers/${encodeURIComponent(id)}/voice`,
        );
        ws = socket;
        socket.binaryType = "arraybuffer";
        socket.onmessage = (e) => {
          if (e.data instanceof ArrayBuffer) {
            const samples = fromPcm16(e.data);
            if (samples.length === 0) return;
            const buffer = ctx.createBuffer(1, samples.length, RATE);
            buffer.copyToChannel(samples, 0);
            const source = ctx.createBufferSource();
            source.buffer = buffer;
            source.connect(ctx.destination);
            const at = Math.max(ctx.currentTime, next);
            source.start(at);
            next = at + buffer.duration;
            playing.add(source);
            setState((s) => (s === "paused" ? s : "speaking"));
            source.onended = () => {
              playing.delete(source);
              if (playing.size === 0 && !stopped)
                setState((s) => (s === "speaking" ? "listening" : s));
            };
            return;
          }
          try {
            onEvent(JSON.parse(String(e.data)) as NodeEvent);
          } catch {
            // Not an event of the node.
          }
        };
        let opened = false;
        socket.onclose = (e) =>
          stop(
            e.code === 1000 || e.code === 1001
              ? undefined
              : opened
                ? { message: "The connection to the node was lost.", fix: "retry" }
                : {
                    message:
                      "The node did not open the voice: check that voice is set up in the node's settings.",
                    fix: "settings",
                  },
          );
        socket.onopen = () => {
          opened = true;
          const input = ctx.createMediaStreamSource(stream);
          // A ScriptProcessor needs no module file: the page's policy allows no worklet from a blob.
          const tap = ctx.createScriptProcessor(2048, 1, 1);
          const silent = ctx.createGain();
          silent.gain.value = 0;
          tap.onaudioprocess = (ev) => {
            const samples = ev.inputBuffer.getChannelData(0);
            // How loud the person is, for the meters: the square root of the mean square, scaled up, as speech is quiet.
            let sum = 0;
            for (let i = 0; i < samples.length; i++) sum += (samples[i] ?? 0) ** 2;
            level.current = mutedRef.current ? 0 : Math.min(1, Math.sqrt(sum / samples.length) * 6);
            if (socket.readyState === WebSocket.OPEN && !mutedRef.current)
              socket.send(toPcm16(samples));
          };
          input.connect(tap);
          tap.connect(silent);
          silent.connect(ctx.destination);
        };
      })
      .catch(micFailed);
  };

  const value: VoiceTalk = {
    setUp: provider !== undefined,
    canTalk: platform.voiceSocket !== undefined && api !== undefined,
    provider,
    manager,
    live,
    state,
    tool,
    muted,
    lines,
    past,
    cost,
    limit,
    error,
    recording,
    startedAt,
    endedAt,
    open,
    prefs,
    level,
    show: (id) => {
      if (talk.current) {
        setOpen(true);
        return;
      }
      setManager(id);
      setOpen(true);
      setState("off");
      setLines([]);
      setError(undefined);
      setCost(undefined);
      setStartedAt(undefined);
      setEndedAt(undefined);
      void loadPast(id);
    },
    start: (id) => {
      talk.current?.stop();
      start(id);
    },
    bind: (id) => {
      if (manager === VOICE_NEW && talk.current)
        talk.current.send(JSON.stringify({ type: "bind", id }));
    },
    stop: () => talk.current?.stop(),
    toggleMute: () => {
      if (!talk.current) return;
      mutedRef.current = !mutedRef.current;
      setMuted(mutedRef.current);
    },
    keepTalking: () => talk.current?.send(JSON.stringify({ type: "continue" })),
    close: () => {
      talk.current?.stop();
      setOpen(false);
      setState("off");
      setLines([]);
      setError(undefined);
    },
    setPrefs: (change) => setPrefsState(writePrefs(change)),
  };
  return <VoiceContext.Provider value={value}>{props.children}</VoiceContext.Provider>;
}

/** Whether the voice of this conversation is showing: a talk going, or the panel left open after one. */
const isHere = (voice: VoiceTalk, manager: string) => voice.manager === manager && voice.open;

function MicIcon(props: { off?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      aria-hidden="true"
    >
      <rect x="5.5" y="1.5" width="5" height="8.5" rx="2.5" />
      <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2" stroke-linecap="round" />
      {props.off ? <path d="M2 2l12 12" stroke-linecap="round" /> : null}
    </svg>
  );
}

/** The mark of talking by voice, as chat apps draw it: the bars of a voice. */
function VoiceIcon() {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <rect x="1.5" y="6" width="2" height="4" rx="1" />
      <rect x="5" y="3.5" width="2" height="9" rx="1" />
      <rect x="8.5" y="1.5" width="2" height="13" rx="1" />
      <rect x="12" y="5" width="2" height="6" rx="1" />
    </svg>
  );
}

function Chevron(props: { up?: boolean }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      aria-hidden="true"
    >
      <path
        d={props.up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"}
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  );
}

function Cross() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      aria-hidden="true"
    >
      <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round" />
    </svg>
  );
}

/** The state's dot; while the person speaks it swells with their voice. */
function Orb(props: { voice: VoiceTalk }) {
  const { voice } = props;
  const el = useRef<HTMLSpanElement>(null);
  useLevel(voice, (level) => {
    if (el.current) el.current.style.transform = `scale(${1 + level * 0.5})`;
  });
  return <span ref={el} class={`ws-vp-orb s-${voice.muted ? "muted" : voice.state}`} />;
}

/** Five bars that follow the microphone: the person sees that they are heard. */
function Meter(props: { voice: VoiceTalk }) {
  const { voice } = props;
  const box = useRef<HTMLSpanElement>(null);
  useLevel(voice, (level) => {
    const bars = box.current?.children;
    if (!bars) return;
    const shape = [0.5, 0.8, 1, 0.75, 0.45];
    for (let i = 0; i < bars.length; i++) {
      const bar = bars[i] as HTMLElement;
      bar.style.height = `${Math.max(3, Math.round(16 * level * (shape[i] ?? 1)))}px`;
    }
    box.current?.classList.toggle("on", level > 0.08);
  });
  return (
    <span class="ws-vp-meter" ref={box} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** Calls `draw` on every frame with the microphone's level, smoothed; nothing re-renders. */
function useLevel(voice: VoiceTalk, draw: (level: number) => void) {
  const drawRef = useRef(draw);
  drawRef.current = draw;
  const live = voice.live;
  const level = voice.level;
  useEffect(() => {
    if (!live) {
      drawRef.current(0);
      return;
    }
    let shown = 0;
    let frame = requestAnimationFrame(function step() {
      // Up at once, down slowly: a word shows whole.
      shown = Math.max(level.current, shown * 0.85);
      drawRef.current(shown);
      frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [live, level]);
}

/**
 * The first press in a conversation starts a talk. Once it has earlier talks the button carries a dot, and a press
 * opens them first without a talk; the next press, or Talk in the panel, starts one.
 */
export function MicButton(props: { manager: string; talks?: number }) {
  const voice = useVoiceTalk();
  const [pop, setPop] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!pop) return;
    const outside = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setPop(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [pop]);
  if (voice === undefined || voice.prefs.hidden) return null;
  const talking = voice.live && voice.manager === props.manager;
  const ready = voice.setUp && voice.canTalk;
  const earlier = ready && !talking && (props.talks ?? 0) > 0 && !isHere(voice, props.manager);
  const hide = () => {
    setPop(false);
    voice.setPrefs({ hidden: true });
  };
  return (
    <span class="ws-mic-box" ref={box}>
      <button
        type="button"
        class={`ws-mic${talking ? " on" : ready ? "" : " off"}${earlier ? " earlier" : ""}`}
        id="ws-manager-voice"
        aria-pressed={talking}
        aria-label={
          talking
            ? "End the voice talk"
            : earlier
              ? "Show the earlier voice talks"
              : "Talk by voice"
        }
        title={
          talking
            ? "End the voice talk (Esc)"
            : earlier
              ? "Show the earlier voice talks; press again to talk"
              : "Talk by voice"
        }
        onClick={() => {
          if (talking) voice.stop();
          else if (earlier) voice.show(props.manager);
          else if (ready) voice.start(props.manager);
          else setPop(!pop);
        }}
      >
        <VoiceIcon />
      </button>
      {pop ? (
        <div class="ws-mic-pop" role="dialog" aria-label="Voice">
          {!voice.setUp ? (
            <>
              <b>Voice isn't set up</b>
              <p>Add a voice provider in the node's settings to talk to the manager out loud.</p>
              <div class="ws-mic-pop-acts">
                <a
                  class="ws-btn primary"
                  href={hashOf({ kind: "readiness", section: "voice" })}
                  onClick={() => setPop(false)}
                >
                  Set up voice
                </a>
                <button type="button" class="ws-btn" onClick={hide}>
                  Hide button
                </button>
              </div>
            </>
          ) : (
            <>
              <b>Voice works in the web page for now</b>
              <p>
                Open this node's page in a browser to talk to the manager; the app gets it next.
              </p>
              <div class="ws-mic-pop-acts">
                <span />
                <button type="button" class="ws-btn" onClick={hide}>
                  Hide button
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}
    </span>
  );
}

/** Re-renders every second while `on`: the clock of a talk. */
function useTick(on: boolean) {
  const [, setNow] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
}

/** The clock and the cost of the talk: `2:14 · ≈ $0.31`. */
function metaOf(voice: VoiceTalk): string {
  const from = voice.startedAt;
  const to = voice.live ? Date.now() : (voice.endedAt ?? Date.now());
  const clock = from === undefined ? "" : clockText((to - from) / 1000);
  return [clock, voice.cost ? costText(voice.cost) : ""].filter((t) => t !== "").join(" · ");
}

function stateWord(voice: VoiceTalk): string {
  if (voice.muted && voice.live) return "Muted — press M";
  if (voice.state === "checking" && voice.tool) return toolDoing(voice.tool);
  if (voice.state === "paused" && voice.limit !== undefined)
    return `Paused at $${voice.limit.toFixed(2)}`;
  return STATE_WORDS[voice.state];
}

/**
 * The keys of an open panel: Esc folds then ends, M mutes. No key starts a talk: the usual ones are taken (⌘⇧V pastes
 * without formatting), so the button does.
 */
function useVoiceKeys(voice: VoiceTalk | undefined, manager: string) {
  const ref = useRef(voice);
  ref.current = voice;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const v = ref.current;
      if (v === undefined) return;
      const typing =
        e.target instanceof HTMLElement &&
        (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if (!isHere(v, manager)) return;
      if (e.key === "Escape" && !document.querySelector(".backdrop")) {
        if (!v.prefs.collapsed) v.setPrefs({ collapsed: true });
        else if (v.live) v.stop();
        else v.close();
        e.preventDefault();
        return;
      }
      if (
        !typing &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.toLowerCase() === "m" &&
        v.live
      ) {
        e.preventDefault();
        v.toggleMute();
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [manager]);
}

const settingsHash = () => hashOf({ kind: "readiness", section: "voice" });

/** The talk with the voice: a panel between the manager's feed and its message field, which moves the feed up. */
export function VoicePanel(props: { manager: string }) {
  const voice = useVoiceTalk();
  useVoiceKeys(voice, props.manager);
  useTick(voice?.live === true);
  const feed = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(voice?.prefs.height ?? PANEL_DEFAULT);
  const kept = voice?.prefs.height;
  useEffect(() => {
    if (kept !== undefined) setHeight(kept);
  }, [kept]);
  const last = voice?.lines.at(-1);
  const lineCount = (voice?.lines.length ?? 0) + (voice?.past.length ?? 0);
  // The latest line in sight, as a chat keeps it.
  useLayoutEffect(() => {
    const el = feed.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lineCount, last]);
  if (voice === undefined || !isHere(voice, props.manager)) return null;

  const maxHeight = () => Math.max(PANEL_MIN, Math.round(window.innerHeight / 2));
  const keep = (h: number) => voice.setPrefs({ height: h });
  const drag = (e: PointerEvent) => {
    e.preventDefault();
    const from = e.clientY;
    const start = height;
    const target = e.currentTarget as HTMLElement;
    target.setPointerCapture(e.pointerId);
    let to = start;
    const move = (ev: PointerEvent) => {
      to = Math.min(maxHeight(), Math.max(PANEL_MIN, start + (from - ev.clientY)));
      setHeight(to);
    };
    const up = () => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      keep(to);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  if (voice.prefs.collapsed) {
    return (
      <div class="ws-vp-wrap">
        <div
          class="ws-vp-strip"
          id="ws-manager-voicebar"
          data-state={voice.state}
          role="status"
          aria-live="polite"
        >
          {voice.state === "paused" ? (
            <>
              <span class="ws-cn-badge t-wait">
                <span class="ws-dot d-wait" />
                Paused
              </span>
              <span class="ws-vp-state">
                {voice.limit === undefined ? "" : `$${voice.limit.toFixed(2)} reached`}
              </span>
              <span class="ws-sp" />
              <button type="button" class="ws-btn primary" onClick={voice.keepTalking}>
                Keep talking
              </button>
            </>
          ) : (
            <>
              <Orb voice={voice} />
              <span class="ws-vp-state">{stateWord(voice)}</span>
              {voice.live ? <Meter voice={voice} /> : null}
              <span class="ws-vp-meta">{metaOf(voice)}</span>
              <span class="ws-sp" />
              <button
                type="button"
                class="ws-vp-icon"
                title="Open the talk"
                aria-label="Open the talk"
                onClick={() => voice.setPrefs({ collapsed: false })}
              >
                <Chevron up />
              </button>
            </>
          )}
          {voice.live ? (
            <Controls voice={voice} />
          ) : (
            <button
              type="button"
              class="ws-vp-icon"
              title="Close"
              aria-label="Close the voice panel"
              onClick={voice.close}
            >
              <Cross />
            </button>
          )}
        </div>
      </div>
    );
  }

  const past = pastLines(voice.past);
  return (
    <div class="ws-vp-wrap">
      <div
        class="ws-vp"
        id="ws-manager-voicebar"
        data-state={voice.state}
        style={{ height: `${height}px` }}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: a handle that resizes, focusable and moved by the arrows; an hr is neither */}
        <div
          class="ws-vp-grip"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Height of the voice panel"
          aria-valuemin={PANEL_MIN}
          aria-valuenow={height}
          tabIndex={0}
          title="Drag to change the height; double-click for the usual one"
          onPointerDown={drag}
          onDblClick={() => {
            setHeight(PANEL_DEFAULT);
            keep(PANEL_DEFAULT);
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
            e.preventDefault();
            const next = Math.min(
              maxHeight(),
              Math.max(PANEL_MIN, height + (e.key === "ArrowUp" ? 20 : -20)),
            );
            setHeight(next);
            keep(next);
          }}
        />
        <div class="ws-vp-head">
          <b>Voice</b>
          {voice.provider ? (
            <span class="ws-faint">
              {voice.provider.name === "openai" ? "OpenAI" : voice.provider.name} ·{" "}
              {voice.provider.model}
            </span>
          ) : null}
          <span class="ws-sp" />
          <button
            type="button"
            class="ws-vp-icon"
            title="Fold the talk (Esc)"
            aria-label="Fold the talk"
            onClick={() => voice.setPrefs({ collapsed: true })}
          >
            <Chevron />
          </button>
          {voice.live ? null : (
            <button
              type="button"
              class="ws-vp-icon"
              title="Close"
              aria-label="Close the voice panel"
              onClick={voice.close}
            >
              ✕
            </button>
          )}
        </div>
        <div class="ws-vp-feed" ref={feed} role="log" aria-live="polite">
          {past.map((l, i) => (
            <PastRow key={`p${i}`} line={l} />
          ))}
          {voice.live && past.length > 0 ? <div class="ws-vp-sep">This talk</div> : null}
          {voice.lines.map((line, i) =>
            line.who === "tool" ? (
              <ToolLine key={line.id || `t${i}`} line={line} />
            ) : (
              <div
                key={`l${i}`}
                class={`ws-vp-${line.who}${line.final ? "" : " ws-vp-live"}${line.cut ? " ws-vp-cut" : ""}`}
              >
                {line.text}
                {line.cut ? <em> — interrupted</em> : null}
              </div>
            ),
          )}
          {past.length === 0 && voice.lines.length === 0 && voice.live ? (
            <p class="ws-vp-empty">
              {voice.state === "connecting"
                ? "Connecting…"
                : voice.manager === VOICE_NEW
                  ? "Say what you need. The voice reads what waits; your first question to the manager starts a session."
                  : "Say something: the voice is listening."}
            </p>
          ) : null}
          {!voice.live && voice.state === "ended" && voice.lines.length > 0 ? (
            <div class="ws-vp-sep">Ended · {metaOf(voice)}</div>
          ) : null}
        </div>
        {voice.state === "paused" ? (
          <div class="ws-vp-ban">
            <span>
              <b>This talk reached ${voice.limit?.toFixed(2) ?? ""}.</b> The voice is paused.
            </span>
            <div class="ws-vp-ban-acts">
              <button type="button" class="ws-btn primary" onClick={voice.keepTalking}>
                Keep talking
              </button>
              <button type="button" class="ws-btn" onClick={voice.stop}>
                End
              </button>
              <span class="ws-sp" />
              <a class="ws-btn" href={settingsHash()}>
                Change limit
              </a>
            </div>
          </div>
        ) : null}
        {voice.error ? (
          <div class="ws-vp-ban bad" role="alert">
            <span>{voice.error.message}</span>
            <div class="ws-vp-ban-acts">
              {voice.error.fix === "settings" ? (
                <a class="ws-btn" href={settingsHash()}>
                  Open voice settings
                </a>
              ) : null}
              {voice.error.fix === "none" ? null : (
                <button type="button" class="ws-btn" onClick={() => voice.start(props.manager)}>
                  Try again
                </button>
              )}
            </div>
          </div>
        ) : null}
        {voice.live ? (
          <div class="ws-vp-ctl" role="status" aria-live="polite">
            <Orb voice={voice} />
            <span class="ws-vp-state">{stateWord(voice)}</span>
            <Meter voice={voice} />
            <span class="ws-vp-meta" title={voice.cost ? costTitle(voice.cost) : undefined}>
              {metaOf(voice)}
            </span>
            <span class="ws-sp" />
            {voice.recording ? (
              <span
                class="ws-vp-rec"
                title="The node records this talk for debugging, its audio included."
              >
                Rec
              </span>
            ) : null}
            <Controls voice={voice} />
          </div>
        ) : voice.error === undefined ? (
          <div class="ws-vp-ctl">
            <span class="ws-sp" />
            <button
              type="button"
              class="ws-btn primary"
              id="ws-voice-again"
              onClick={() => voice.start(props.manager)}
            >
              {voice.state === "ended" ? "Talk again" : "Talk"}
            </button>
            <button type="button" class="ws-btn" id="ws-voice-close" onClick={voice.close}>
              Close
            </button>
            <span class="ws-sp" />
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** Mute and end. */
function Controls(props: { voice: VoiceTalk }) {
  const { voice } = props;
  return (
    <>
      <button
        type="button"
        class="ws-vp-btn"
        aria-pressed={voice.muted}
        aria-label={voice.muted ? "Turn the microphone on" : "Mute the microphone"}
        title={voice.muted ? "Unmute (M)" : "Mute (M)"}
        onClick={voice.toggleMute}
      >
        <MicIcon off={voice.muted} />
      </button>
      <button
        type="button"
        class="ws-vp-btn end"
        id="ws-voice-end"
        aria-label="End the talk"
        title="End the talk (Esc)"
        onClick={voice.stop}
      >
        ✕
      </button>
    </>
  );
}

function PastRow(props: { line: PastLine }) {
  const { line } = props;
  switch (line.kind) {
    case "start":
      return (
        <div class="ws-vp-sep">
          {new Date(line.at).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "2-digit",
            minute: "2-digit",
          })}
        </div>
      );
    case "person":
    case "voice":
      return <div class={`ws-vp-${line.kind}`}>{line.text}</div>;
    case "tool":
      return (
        <details class={`ws-vp-tool t-${line.ok ? "done" : "failed"}`}>
          <summary>
            {line.name === "ask_manager" ? "↗" : "⌕"} <b>{line.name}</b>
            {line.ms === undefined ? null : <span>· {(line.ms / 1000).toFixed(1)} s</span>}
          </summary>
          {line.text ? <p>{line.text}</p> : null}
        </details>
      );
    case "end":
      return (
        <div class="ws-vp-sep">
          Ended{line.seconds === undefined ? "" : ` · ${clockText(line.seconds)}`}
          {line.dollars === undefined ? "" : ` · ≈ $${line.dollars.toFixed(2)}`}
        </div>
      );
  }
}

const TOOL_STATE_WORDS = {
  running: "…",
  waiting: "the manager is working, the answer comes later",
  done: "",
  failed: "failed",
} as const;

/** A call of a tool, folded: what was called; open, the start of what came back. */
function ToolLine(props: { line: Extract<VoiceLine, { who: "tool" }> }) {
  const { line } = props;
  const took = line.ms === undefined ? "" : `${(line.ms / 1000).toFixed(1)} s`;
  return (
    <details class={`ws-vp-tool t-${line.state}`}>
      <summary>
        {line.name === "ask_manager" ? "↗" : "⌕"} <b>{line.name}</b>
        {line.args ? <span>{line.args}</span> : null}
        <span>
          {[took, TOOL_STATE_WORDS[line.state], line.late === true ? "answered later" : ""]
            .filter((t) => t !== "")
            .join(" · ")}
        </span>
      </summary>
      {line.result ? <p>{line.result}</p> : null}
    </details>
  );
}

/** The mark of a talk on a conversation's row of the side list: a dot and its clock. */
export function VoiceMark(props: { manager: string }) {
  const voice = useVoiceTalk();
  useTick(voice?.live === true && voice.manager === props.manager);
  if (voice === undefined || !voice.live || voice.manager !== props.manager) return null;
  return (
    <span class="ws-voice-mark" title="A voice talk is going">
      ● {voice.startedAt === undefined ? "" : clockText((Date.now() - voice.startedAt) / 1000)}
    </span>
  );
}

/** The questions the voice passed to the manager of a conversation (its feed marks them), and how many talks it had. */
export function useVoicePast(manager: string | undefined): { asked: Set<string>; talks: number } {
  const voice = useVoiceTalk();
  const api = useClient();
  const [past, setPast] = useState<VoiceTalkLine[]>([]);
  // Read again when this conversation's talk ends: its questions are then in the node's log.
  const here = voice !== undefined && manager !== undefined && voice.manager === manager;
  const ended = here && !voice.live ? voice.endedAt : undefined;
  useEffect(() => {
    if (manager === undefined) return;
    let on = true;
    api.voiceTalks(manager).then(
      (got) => on && setPast(got),
      () => undefined,
    );
    return () => {
      on = false;
    };
  }, [api, manager, ended]);
  const live = here && voice.live ? 1 : 0;
  return {
    asked: askedQuestions(past, here ? voice.lines : []),
    talks: past.filter((l) => l.kind === "start").length + live,
  };
}
