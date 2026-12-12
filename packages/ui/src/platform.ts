/**
 * What a screen may ask of the place it runs in, beyond the node it talks to. The web UI has none of it; the
 * desktop app fills it in (system notifications, a terminal of its own). Every member is optional: a screen
 * shows a control only where the platform has it.
 */
import type { ComponentChildren } from "preact";
import type { NodeMenu } from "./node-menu";
import type { MicHelp } from "./voice-model";

export type { NodeKind, NodeMenu, NodeRow, NodeRowState } from "./node-menu";

/**
 * The socket of a talk, as the screens use it: the part of a browser's `WebSocket` they need, so the desktop can carry
 * it through its own channel. `readyState` takes the values of `WebSocket` (`OPEN` is 1).
 */
export interface VoiceSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: string | ArrayBuffer): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
}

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
   * The nodes the window can open, for the switch at the top of the left column (`node-switch-top.tsx`): the desktop
   * lists this machine's node and the remote ones it paired, and switches between them. Without it the switch shows
   * the page's own node alone.
   */
  nodes?(): NodeMenu;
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
  /**
   * Opens a WebSocket to a path of the node: the voice of a manager conversation (`docs/voice.md`). The web page opens
   * it at its own address; the desktop has Rust open it and carry it through a channel (`voice_open`).
   */
  voiceSocket?(path: string): VoiceSocket;
  /** What the voice says when the microphone does not start, where the browser's words would mislead (the desktop). */
  micHelp?: MicHelp;
}

/** The web UI's platform: the browser itself, and a WebSocket to the page's own node. */
export const WEB_PLATFORM: Platform = {
  // A browser's WebSocket is a `VoiceSocket`; its handlers take the wider events (a `MessageEvent` has `data`, a
  // `CloseEvent` has `code`), which strict function types cannot see.
  voiceSocket: (path) =>
    new WebSocket(`${location.origin.replace(/^http/, "ws")}${path}`) as unknown as VoiceSocket,
};
