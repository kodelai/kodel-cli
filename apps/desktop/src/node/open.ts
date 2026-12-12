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
  /**
   * The nodes the window knows, when it has their list: a click on a run of any other (a node forgotten since the
   * notification was shown) changes nothing.
   */
  known?: readonly string[];
  /** Opens another node. */
  select(node: string): void;
  /** Sets the window's address. */
  go(hash: string): void;
}

export function openTarget(target: NoteTarget, window: Opening): void {
  if (window.known !== undefined && !window.known.includes(target.node)) return;
  window.go(runHash(target.run));
  if (target.node !== window.current) window.select(target.node);
}
