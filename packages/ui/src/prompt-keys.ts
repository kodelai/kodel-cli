/** Which key press sends a prompt; apart from `prompt.ts`, which needs a DOM. */

/** Whether a key press sends: Enter alone, not while an input method is composing a character. */
export function sendsOn(e: { key: string; shiftKey: boolean; isComposing: boolean }): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.isComposing;
}
