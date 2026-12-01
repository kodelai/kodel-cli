// Stands in for the shared UI (packages/ui) until it exists: shows that the window, the bridge and kodel work.
import {
  type CliCommandStatus,
  type CommandError,
  cliCommandStatus,
  installCliCommand,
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

async function settle<T>(p: Promise<T>): Promise<T | CommandError> {
  try {
    return await p;
  } catch (e) {
    return e as CommandError;
  }
}

function mountCli(box: HTMLElement): void {
  const line = document.createElement("p");
  line.id = "cli-status";
  const button = document.createElement("button");
  button.id = "cli-install";
  button.type = "button";
  button.hidden = true;
  box.append(line, button);
  let action: CliView["action"] = null;
  const show = (view: CliView) => {
    action = view.action;
    line.textContent = view.text;
    button.hidden = action === null;
    button.textContent = action === "replace" ? "Replace it" : "Install the kodel command";
  };
  button.addEventListener("click", async () => {
    button.disabled = true;
    show(cliView(await settle(installCliCommand(action === "replace"))));
    button.disabled = false;
  });
  void settle(cliCommandStatus()).then((status) => show(cliView(status)));
}

export async function mount(root: HTMLElement): Promise<void> {
  root.innerHTML = "";
  const box = document.createElement("section");
  box.className = "placeholder";
  const title = document.createElement("h1");
  title.textContent = "Kodel";
  const status = document.createElement("p");
  status.id = "kodel-status";
  status.dataset.state = "loading";
  status.textContent = statusText({ kind: "loading" });
  box.append(title, status);
  mountCli(box);
  root.append(box);
  const loaded = await loadStatus();
  status.dataset.state = loaded.kind;
  status.textContent = statusText(loaded);
}
