/**
 * What the section of the node's own kodel says (`node-update.tsx`, `docs/daemon.md`, "Updating the node"). Pure, so
 * a test reads it without a browser.
 */
import type { NodeSelfUpdateView } from "@kodel-ai/node-client";

export interface NodeUpdateText {
  /** What runs and what the channel has. */
  line: string;
  /** The button's label, when there is something to put in place. */
  action?: string;
  /** What else the person should know: why the node cannot update itself, that it restarts. */
  note?: string;
}

export function nodeUpdateText(view: NodeSelfUpdateView): NodeUpdateText {
  const runs = `This node runs kodel ${view.current} and follows the ${view.channel} channel.`;
  if (view.installed !== undefined) {
    return {
      line: `kodel ${view.installed} is in place.`,
      note: "The node restarts once the calls in hand are done; its agents go on, and this window reconnects by itself.",
    };
  }
  if (view.latest === undefined) return { line: `${runs} npm names no version there.` };
  if (view.unavailable !== undefined) {
    return {
      line:
        view.latest === view.current
          ? `${runs} It is up to date.`
          : `${runs} ${view.latest} is out.`,
      note: `It cannot update itself here: ${view.unavailable}.`,
    };
  }
  if (!view.available) return { line: `${runs} It is up to date.` };
  if (view.older) {
    return {
      line: `${runs} The channel names ${view.latest}, older than what runs.`,
      action: `Switch to ${view.latest}`,
      note: "The node restarts with it once the calls in hand are done; its agents go on.",
    };
  }
  return {
    line: `${runs} ${view.latest} is out.`,
    action: `Update to ${view.latest}`,
    note: "The node restarts with it once the calls in hand are done; its agents go on.",
  };
}
