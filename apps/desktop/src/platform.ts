// The desktop's `Platform` for the shared screens (`@kodel-ai/ui`): what they may ask of the app beyond the node.
import type { Platform } from "@kodel-ai/ui";
import { NOTIFY_BODY_MAX, NOTIFY_TITLE_MAX, notify, pickFolder } from "./bridge.ts";

/** At most `max` characters (code points, as the Rust side counts them), ending in "…" when cut. */
export function clip(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * Line breaks and tabs become spaces in a title, line breaks stay in a body; every other control character is
 * dropped, so text from a node (a run's name, a step's title) never makes `notify` refuse it.
 */
export function clean(text: string, keepLineBreaks: boolean): string {
  let out = "";
  for (const ch of text) {
    if (ch === "\n" && keepLineBreaks) out += ch;
    else if (ch === "\n" || ch === "\r" || ch === "\t") out += " ";
    else if (!/\p{Cc}/u.test(ch)) out += ch;
  }
  return out;
}

/** Writes what could not be done; a notification is a hint, so a failure never reaches the screen. */
type Warn = (message: string) => void;

export function desktopPlatform(warn: Warn = (m) => console.warn(m)): Platform {
  return {
    notify(note) {
      const title = clip(clean(note.title, false).trim(), NOTIFY_TITLE_MAX);
      const body = clip(clean(note.body, true), NOTIFY_BODY_MAX);
      if (title === "") {
        warn("notify: a notification without a title was not sent");
        return;
      }
      // `runId` is not used yet: opening the run from a click on the notification comes with the node layer.
      notify(title, body).catch((e: { code: string; message: string }) =>
        warn(`notify: ${e.code}: ${e.message}`),
      );
    },
    async pickFolder(title) {
      try {
        return (await pickFolder(clip(clean(title, false), NOTIFY_TITLE_MAX))).path ?? undefined;
      } catch (e) {
        const error = e as { code: string; message: string };
        warn(`pickFolder: ${error.code}: ${error.message}`);
        return undefined;
      }
    },
    // `openInTerminal` is not offered yet, so the screens show no control for it.
  };
}

export const DESKTOP_PLATFORM: Platform = desktopPlatform();
