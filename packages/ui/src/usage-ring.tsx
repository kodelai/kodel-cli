/** @jsxImportSource preact */
/**
 * How full a conversation is, as one small ring beside its message field: the fullest of its context and of the
 * windows of the engine's subscription. Quiet below 80% (grey, no number); from 80% it says the number, at 95% it is
 * red. A click opens what each one is and when a window resets.
 */
import { useEffect, useRef, useState } from "preact/hooks";

export interface UsagePart {
  /** What it is, as the person reads it. */
  label: string;
  /** 0 to 1. */
  used: number;
  /** The words beside its bar: "42k of 258k", "82% · resets 18:40". */
  said: string;
}

export const WARN = 0.8;
export const FULL = 0.95;

const WINDOW_NAMES: Record<string, string> = {
  five_hour: "5 hours",
  seven_day: "Week",
  seven_day_opus: "Week, Opus",
  seven_day_sonnet: "Week, Sonnet",
};
/** A window's name as the person reads it ("5 hours", "Week"), else as the engine named it. */
export const windowLabel = (name: string): string =>
  WINDOW_NAMES[name] ?? name.replaceAll("_", " ");
const SHORT: Record<string, string> = { five_hour: "5 h", seven_day: "week" };

// 999,500 rounds to a thousand thousands: it is said in millions, as 1,000,000 is
export const tokens = (n: number): string =>
  n >= 999_500
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${Math.round(n / 1000)}k`
      : String(n);

/** When a window resets: a time today, else a day. */
export function resetsText(at: number | undefined, now = Date.now()): string {
  if (at === undefined) return "";
  const when = new Date(at);
  const sameDay = new Date(now).toDateString() === when.toDateString();
  return sameDay
    ? ` · resets ${when.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : ` · resets ${when.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })}`;
}

/** The parts of a conversation's use: its context (when the engine says the window) and its limits. */
export function usageParts(
  context: { used: number; window?: number } | undefined,
  limits: readonly { name: string; used: number; resets_at?: number }[] | undefined,
  now = Date.now(),
): { parts: UsagePart[]; top?: { part: UsagePart; short: string } } {
  const parts: UsagePart[] = [];
  let top: { part: UsagePart; short: string } | undefined;
  const take = (part: UsagePart, short: string) => {
    parts.push(part);
    if (top === undefined || part.used > top.part.used) top = { part, short };
  };
  if (context?.window !== undefined && context.window > 0) {
    const used = Math.min(1, context.used / context.window);
    take(
      { label: "Context", used, said: `${tokens(context.used)} of ${tokens(context.window)}` },
      "Context",
    );
  }
  for (const w of limits ?? []) {
    take(
      {
        label: windowLabel(w.name),
        used: w.used,
        said: `${Math.round(w.used * 100)}%${resetsText(w.resets_at, now)}`,
      },
      SHORT[w.name] ?? windowLabel(w.name),
    );
  }
  return { parts, ...(top === undefined ? {} : { top }) };
}

/** The whole percent the person reads: the tone follows it, so "80%" is never grey and "95%" never amber. */
const percent = (used: number): number => Math.round(used * 100);
export const tone = (used: number): string =>
  percent(used) >= FULL * 100 ? "fail" : percent(used) >= WARN * 100 ? "wait" : "off";

export function UsageRing(props: {
  id: string;
  context?: { used: number; window?: number };
  limits?: readonly { name: string; used: number; resets_at?: number }[];
  /** Whose subscription the limits are: "claude". */
  engine?: string;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      box.current?.querySelector<HTMLButtonElement>("button.ws-ring")?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const { parts, top } = usageParts(props.context, props.limits);
  if (top === undefined) return null;
  const used = top.part.used;
  const r = 7;
  const length = 2 * Math.PI * r;
  const loud = percent(used) >= WARN * 100;
  const limits = parts.filter((p) => p.label !== "Context");
  const context = parts.find((p) => p.label === "Context");
  return (
    <span class="ws-ring-box" ref={box}>
      <button
        type="button"
        class={`ws-ring t-${tone(used)}`}
        id={props.id}
        aria-expanded={open}
        aria-label={`${top.part.label} ${Math.round(used * 100)}% used`}
        title={parts.map((p) => `${p.label}: ${p.said}`).join("\n")}
        onClick={() => setOpen(!open)}
      >
        <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
          <circle class="ws-ring-bg" cx="9" cy="9" r={r} fill="none" stroke-width="2.5" />
          <circle
            class="ws-ring-fg"
            cx="9"
            cy="9"
            r={r}
            fill="none"
            stroke-width="2.5"
            stroke-dasharray={`${Math.max(1, used * length)} ${length}`}
            transform="rotate(-90 9 9)"
          />
        </svg>
        {loud ? (
          <b>
            {top.short} {Math.round(used * 100)}%
          </b>
        ) : null}
      </button>
      {open ? (
        <div class="ws-ring-pop" role="dialog" aria-label="Context and limits">
          {context !== undefined ? (
            <>
              <div class="ws-ring-h">This session</div>
              <Row part={context} />
            </>
          ) : null}
          {limits.length > 0 ? (
            <>
              <div class="ws-ring-h">
                {props.engine === undefined ? "Subscription" : `${props.engine} subscription`}
              </div>
              {limits.map((p) => (
                <Row key={p.label} part={p} />
              ))}
              <div class="ws-ring-foot">
                Shared by every session on this account, not only this one.
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </span>
  );
}

function Row(props: { part: UsagePart }) {
  const { part } = props;
  return (
    <div class="ws-ring-row">
      <span>{part.label}</span>
      <span class="ws-ring-bar">
        <i class={`t-${tone(part.used)}`} style={{ width: `${Math.round(part.used * 100)}%` }} />
      </span>
      <span class="ws-ring-said">{part.said}</span>
    </div>
  );
}
