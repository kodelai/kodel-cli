/**
 * A click on a notification that named a run (`notifyListen`): the window, which Rust already brought back, shows
 * that run, on its node. The address is set before the node is switched, so the screens of the other node open on
 * the run when they mount.
 */
import type { NoteTarget } from "../bridge.ts";

/** The address of a run, as the screens read it (`targetOf` of `@kodel-ai/ui`). */
export const runHash = (run: string): string => `#/run/${encodeURIComponent(run)}`;

export interface Opening {
  /** The open node. */
  current: string | undefined;
  /** Opens another node. */
  select(node: string): void;
  /** Sets the window's address. */
  go(hash: string): void;
}

export function openTarget(target: NoteTarget, window: Opening): void {
  window.go(runHash(target.run));
  if (target.node !== window.current) window.select(target.node);
}
