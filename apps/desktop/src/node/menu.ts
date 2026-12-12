/**
 * The nodes of the window as the switch at the top of the left column shows them (`NodeMenu` of `@kodel-ai/ui`): the
 * list Rust keeps (`nodes_list`), the state of the open node, and what waits on each node from the counts the shell
 * keeps for the tray. Pure, so it is tested without a window.
 */
import type { NodeMenu, NodeRow, NodeRowState } from "@kodel-ai/ui";
import type { NodesAnswer } from "../bridge.ts";
import type { BuildHint } from "./build.ts";

/** The key of a project of a node in the tray's count: two nodes may each have a project of the same id. */
export const countKey = (node: string, project: string): string => `${node}\u0000${project}`;
export const ofNode = (key: string, node: string): boolean => key.startsWith(`${node}\u0000`);

/** The counts without those of `node`. */
export const withoutNode = (counts: Record<string, number>, node: string): Record<string, number> =>
  Object.fromEntries(Object.entries(counts).filter(([key]) => !ofNode(key, node)));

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
export function whereOf(kind: "local" | "remote", address: string): string {
  if (kind === "local") return "this computer";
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
  /** What waits, by `countKey`: the open node's counts and the others' from their streams in the background. */
  waiting: Record<string, number>;
  /** The open node's counts are known only while its screens show it. */
  openReady: boolean;
  hint?: BuildHint | undefined;
  select(id: string): void;
  settings(id: string): void;
  add(): void;
  /** Sets up this machine's node, where the person had not. */
  setupLocal(): void;
}

export function nodeMenu(input: MenuInput): NodeMenu {
  const { list, waiting } = input;
  const rows: NodeRow[] = list.nodes.map((node) => {
    const open = node.id === list.current;
    const counts = Object.entries(waiting).filter(([key]) => ofNode(key, node.id));
    // A node that is not open is not asked: its stream in the background answering is all the window knows.
    const known = open ? input.openReady : counts.length > 0;
    return {
      id: node.id,
      name: node.name,
      kind: node.kind,
      where: whereOf(node.kind, node.address),
      state: open ? input.openState : counts.length > 0 ? "live" : "unknown",
      waiting: known ? counts.reduce((sum, [, count]) => sum + count, 0) : null,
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
  };
}
