// The lines at the foot of the node screens: which `kodel` the app runs, and the `kodel` command in the PATH.
import {
  type CliCommandStatus,
  type CommandError,
  type KodelVersion,
  kodelVersion,
} from "./bridge.ts";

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

/** What the "kodel command" line says, and which button it offers. */
export interface CliView {
  text: string;
  /** `install` installs; `replace` replaces another kodel, offered only after a conflict. */
  action: "install" | "replace" | null;
}

export function cliView(status: CliCommandStatus | CommandError): CliView {
  if ("code" in status) {
    if (status.code === "CLI_CONFLICT") {
      return { text: `${status.message}. Replace it with this app's?`, action: "replace" };
    }
    return { text: `${status.code}: ${status.message}`, action: null };
  }
  if (!status.available) {
    return { text: "This build carries no kodel to install.", action: null };
  }
  const where = status.in_path
    ? ""
    : ` (its folder is not in your PATH yet: add it, or open a new login session)`;
  if (status.state === "ours" && status.current) {
    return { text: `The kodel command is installed: ${status.path}${where}`, action: null };
  }
  if (status.state === "foreign") {
    return {
      text: `${status.path} is another kodel; this app's is not installed.`,
      action: "replace",
    };
  }
  return { text: `Install the kodel command in ${status.path}`, action: "install" };
}
