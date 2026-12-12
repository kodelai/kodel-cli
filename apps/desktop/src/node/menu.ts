/**
 * The nodes of the window as the switch at the top of the left column shows them (`NodeMenu` of `@kodel-ai/ui`): the
 * list Rust keeps (`nodes_list`), the state of the open node, and what waits on each node from the app's watch of its
 * nodes (`nodes_watch_listen`). Pure, so it is tested without a window.
 */
import type { NodeMenu, NodeRow, NodeRowState } from "@kodel-ai/ui";
import type { NodesAnswer } from "../bridge.ts";
import type { BuildHint } from "./build.ts";

/** What the app's watch says of each node: what waits on it, and whether its stream is up (`nodes_watch_listen`). */
export type NodeCounts = Record<string, { waiting: number; live: boolean }>;

/** The state of the open node, by what the shell found when it asked it (`View` of `shell.tsx`). */
export function openStateOf(kind: string | undefined): NodeRowState {
  switch (kind) {
    case undefined:
    case "ready":
      return "live";
    case "connecting":
    case "starting":
      return "starting";
    case "unreachable":
    case "start_failed":
      return "down";
    default:
      return "error";
  }
}

/** Where a node is, in a few words: this computer, or the host of a remote node's address. */
export function whereOf(kind: "local" | "remote" | "ssh", address: string): string {
  if (kind === "local") return "this computer";
  if (kind === "ssh") return address.replace(/^ssh:\/\//, "");
  try {
    return new URL(address).host || address;
  } catch {
    return address;
  }
}

export interface MenuInput {
  list: NodesAnswer;
  /** The state of the open node. */
  openState: NodeRowState;
  /** What the app's watch says of each node. */
  counts: NodeCounts;
  /** The open node's screens show it. */
  openReady: boolean;
  hint?: BuildHint | undefined;
  select(id: string): void;
  settings(id: string): void;
  add(): void;
  /** Sets up this machine's node, where the person had not. */
  setupLocal(): void;
  /** Opens a node in a window of its own. */
  openInNewWindow?(id: string): void;
}

export function nodeMenu(input: MenuInput): NodeMenu {
  const { list, counts } = input;
  const rows: NodeRow[] = list.nodes.map((node) => {
    const open = node.id === list.current;
    const watched = counts[node.id];
    return {
      id: node.id,
      name: node.name,
      kind: node.kind,
      where: whereOf(node.kind, node.address),
      // A node that is not open is not asked: what its stream in the app's watch says is all the window knows.
      state: open
        ? input.openState
        : watched === undefined
          ? "unknown"
          : watched.live
            ? "live"
            : "down",
      waiting: watched?.live ? watched.waiting : null,
      ...(node.openElsewhere ? { openElsewhere: true } : {}),
    };
  });
  return {
    rows,
    open: list.current,
    local: list.setup.local,
    ...(input.hint ? { hint: input.hint } : {}),
    select: input.select,
    settings: input.settings,
    add: input.add,
    setupLocal: input.setupLocal,
    ...(input.openInNewWindow ? { openInNewWindow: input.openInNewWindow } : {}),
  };
}
