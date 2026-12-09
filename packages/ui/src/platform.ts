/**
 * What a screen may ask of the place it runs in, beyond the node it talks to. The web UI has none of it; the
 * desktop app fills it in (system notifications, a terminal of its own). Every member is optional: a screen
 * shows a control only where the platform has it.
 */
import type { ComponentChildren } from "preact";

export interface Platform {
  /** Tells the person something waits, outside the page (a system notification). */
  notify?(note: { title: string; body: string; runId?: string }): void;
  /** The system's folder chooser: the folder's absolute path, or `undefined` when the person cancelled. */
  pickFolder?(title: string): Promise<string | undefined>;
  /**
   * The open node is on another machine, at this address (the desktop app on a remote node): a project is added
   * from a folder or a clone on that machine, so the screens offer no chooser of this computer's folders.
   */
  remoteNode?: string;
  /** Opens a person's terminal on the run's agent, as `kodel agent attach` does. */
  openInTerminal?(target: { runId: string; agent: string }): void;
  /**
   * The window's own buttons lie over the top of the page (the title bar of the desktop app on macOS): this many
   * pixels stay free at the top of the workspace's left column, and the strips at the top move the window.
   */
  titleBarInset?: number;
  /** What the app puts at the foot of the workspace's left column (the desktop: its kodel and the kodel command). */
  sideFooter?: ComponentChildren;
  /**
   * The nodes of the left column, in place of "This node": the desktop lists the nodes it can open (this machine's
   * and the remote ones it paired) and switches between them. `live` says whether the open node's stream is up.
   */
  nodes?(state: { live: boolean }): ComponentChildren;
  /** The name of the node the window shows, where the app opens more than one. */
  nodeName?: string;
  /** More sections of the node's settings, under its readiness (the desktop: forgetting a remote node). */
  nodeSettings?: ComponentChildren;
  /** The form that pairs a node on another machine, shown in the middle of the workspace (`#/node-add`). */
  pairNode?: ComponentChildren;
  /** Starts pairing a node on another machine (the desktop): the screen that adds a project offers it beside its own. */
  addRemoteNode?(): void;
  /**
   * Opens a forwarded port of a workspace with its one-time link (the desktop: in the person's browser, through a
   * tunnel of its own when the node is on another machine). Without it the page opens the link in a new tab.
   */
  openForward?(forward: {
    project: string;
    id: string;
    url: string;
    local: boolean;
  }): Promise<void>;
}

/** The web UI's platform: the browser itself, nothing more. */
export const WEB_PLATFORM: Platform = {};
