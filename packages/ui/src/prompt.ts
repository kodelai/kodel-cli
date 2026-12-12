/**
 * The input of a prompt (a new session, a message to a session): Enter sends and Shift+Enter starts a new line,
 * and the field grows with its text up to `PROMPT_MAX_LINES` lines, then scrolls.
 */
import type { RefObject } from "preact";
import { useLayoutEffect } from "preact/hooks";
import { sendsOn } from "./prompt-keys";

export { sendsOn };

export const PROMPT_MAX_LINES = 15;

/** The `onKeyDown` of a prompt: Enter calls `send`, Shift+Enter is left to the field (a new line). */
export const sendOnEnter = (send: () => void) => (e: KeyboardEvent) => {
  if (!sendsOn(e)) return;
  e.preventDefault();
  send();
};

/** Sets the field's height to its text, at most `maxLines` lines; past that it scrolls. */
export function growTextarea(el: HTMLTextAreaElement, maxLines = PROMPT_MAX_LINES): void {
  const style = getComputedStyle(el);
  const fontSize = Number.parseFloat(style.fontSize) || 14;
  const lineHeight = Number.parseFloat(style.lineHeight) || fontSize * 1.4;
  const padding =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
  const max = lineHeight * maxLines + padding;
  el.style.height = "auto";
  const wanted = el.scrollHeight;
  el.style.height = `${Math.min(wanted, max)}px`;
  el.style.overflowY = wanted > max ? "auto" : "hidden";
}

/** Grows the field each time its text changes. */
export function useAutoGrow(ref: RefObject<HTMLTextAreaElement>, text: string): void {
  useLayoutEffect(() => {
    if (ref.current) growTextarea(ref.current);
  }, [text]);
}

/**
 * The attributes of a field a person types a prompt or a path into: no autocorrection, no capital put in for them
 * (the system's text correction shows a bubble over the field in the desktop window). On macOS WebKit corrects
 * as part of spell checking, so that is off too: `autocorrect` alone is read only on iOS.
 */
export const PLAIN_TEXT = { autocorrect: "off", autocapitalize: "off", spellcheck: false } as const;

/** What the send button of a prompt says when the pointer rests on it. */
export const SEND_KEYS = "↩ sends · ⇧↩ new line";
