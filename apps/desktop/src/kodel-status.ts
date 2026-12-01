// The line at the foot of the node screens: which `kodel` the app runs, through the Rust command.
import { type CommandError, type KodelVersion, kodelVersion } from "./bridge.ts";

export type Status =
  | { kind: "loading" }
  | { kind: "ok"; version: string }
  | { kind: "error"; error: CommandError };

export function statusText(status: Status): string {
  switch (status.kind) {
    case "loading":
      return "Looking for kodel…";
    case "ok":
      return `kodel ${status.version}`;
    case "error":
      return `${status.error.code}: ${status.error.message}`;
  }
}

export async function loadStatus(
  load: () => Promise<KodelVersion> = kodelVersion,
): Promise<Status> {
  try {
    const { version } = await load();
    return { kind: "ok", version };
  } catch (e) {
    return { kind: "error", error: e as CommandError };
  }
}
