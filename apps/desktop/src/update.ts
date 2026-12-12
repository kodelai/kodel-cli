// The app's updates as the foot of the window shows them (`docs/desktop.md`, "Releases and updates"): a check soon
// after the window opens and then every few hours, the new version, and its install on the person's click.
import type { CommandError, UpdateCheck, UpdateProgress } from "./bridge.ts";

/** The first check, a little after the window opens: the node comes first. */
export const FIRST_CHECK_MS = 10_000;
/** Then every six hours. */
export const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

export type UpdateState =
  | { kind: "none" }
  | { kind: "available"; check: UpdateCheck }
  | { kind: "installing"; check: UpdateCheck; progress: UpdateProgress | null }
  | { kind: "failed"; check: UpdateCheck; error: CommandError };

/** The state after a check: only a newer release shows anything. A failed check is quiet: the next one tries again. */
export function afterCheck(check: UpdateCheck | CommandError): UpdateState {
  if ("code" in check) return { kind: "none" };
  if (check.install === "none" || check.available === null) return { kind: "none" };
  return { kind: "available", check };
}

export interface UpdateView {
  text: string;
  /** What the person can do: install and restart, download the package, try again. */
  action: "install" | "download" | "retry" | null;
  /** The page to download from, for `download`. */
  page: string | null;
  /** A line under it: what happens to the node. */
  note: string | null;
}

function progressText(progress: UpdateProgress | null): string {
  if (progress === null) return "Starting the update…";
  switch (progress.step) {
    case "downloading":
      return progress.total
        ? `Downloading… ${Math.min(100, Math.floor((progress.done / progress.total) * 100))}%`
        : "Downloading…";
    case "installing":
      return "Installing…";
    case "stopping_node":
      return "Waiting for the node to finish what it is doing…";
    case "node_left":
      return "The node did not stop in time; it keeps the old kodel until it restarts.";
    case "restarting":
      return "Restarting…";
  }
}

function nodeNote(check: UpdateCheck, version: string): string | null {
  switch (check.node) {
    case "app":
      return "The node restarts with it; runs and agents keep going.";
    case "theirs":
      return `Your node keeps the old kodel: restart it to run ${version}.`;
    case "none":
      return null;
  }
}

export function updateView(state: UpdateState): UpdateView | null {
  if (state.kind === "none") return null;
  const version = state.check.available?.version ?? "";
  switch (state.kind) {
    case "available":
      return state.check.install === "download"
        ? {
            text: `Kodel ${version} is out.`,
            action: "download",
            page: state.check.available?.page ?? null,
            note: "Install the new package to update.",
          }
        : {
            text: `Kodel ${version} is out.`,
            action: "install",
            page: null,
            note: nodeNote(state.check, version),
          };
    case "installing":
      return { text: progressText(state.progress), action: null, page: null, note: null };
    case "failed":
      return {
        text: `The update to ${version} failed: ${state.error.message}`,
        action: "retry",
        page: null,
        note: null,
      };
  }
}

/** Checks now (after `first`) and then every `every`; returns the stop. */
export function scheduleChecks(
  check: () => void,
  opts: {
    first?: number;
    every?: number;
    setTimer?: (fn: () => void, ms: number) => unknown;
    clearTimer?: (id: unknown) => void;
  } = {},
): () => void {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((id) => clearTimeout(id as ReturnType<typeof setTimeout>));
  let timer: unknown;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    check();
    timer = setTimer(tick, opts.every ?? CHECK_EVERY_MS);
  };
  timer = setTimer(tick, opts.first ?? FIRST_CHECK_MS);
  return () => {
    stopped = true;
    clearTimer(timer);
  };
}
