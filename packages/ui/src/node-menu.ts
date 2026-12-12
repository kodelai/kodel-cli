/**
 * The nodes of the switch at the top of the left column (`node-switch-top.tsx`), as a platform gives them
 * (`Platform.nodes`). Plain data and callbacks, with no dependency, so the words of the switch are tested without a page.
 */

/** How a node of the switch is reached. */
export type NodeKind = "local" | "remote" | "ssh";

/**
 * What the window knows of a node: `live` (it answers), `down` (it does not), `error` (it answers, but not so that the
 * window can show it: another API, an error), `starting` (it is being asked or started), `unknown` (it is not asked:
 * a node that is not open is only watched for what waits).
 */
export type NodeRowState = "live" | "down" | "error" | "starting" | "unknown";

/** A node of the switch. */
export interface NodeRow {
  id: string;
  name: string;
  kind: NodeKind;
  /** Where it is, in a few words: "this computer", or the host of a remote node. */
  where: string;
  state: NodeRowState;
  /** What waits for the person on it, or `null` where that is not known. */
  waiting: number | null;
  /** It is open in another window of the app (the window shows that one when it is chosen). */
  openElsewhere?: boolean;
}

/** The nodes of the switch, the open one and what the person can do there. */
export interface NodeMenu {
  rows: NodeRow[];
  /** The id of the node this window shows. */
  open: string;
  /** Whether this machine's node is set up in the app: `off` and `unknown` offer to set it up. */
  local?: "on" | "off" | "unknown";
  /** A word on the open node, under it in the menu (the desktop: it runs another release of kodel than the app). */
  hint?: { text: string; update: string };
  /** Opens a node in this window. Without it the switch has nothing to switch to. */
  select?(id: string): void;
  /** Opens the settings of a node (its readiness, forgetting it). */
  settings(id: string): void;
  /** Adds a node: pairs a running one, or installs one. */
  add?(): void;
  /** Sets up this machine's node, where `local` says it is not. */
  setupLocal?(): void;
  /** Opens a node in a window of its own (⇧-click). */
  openInNewWindow?(id: string): void;
}
