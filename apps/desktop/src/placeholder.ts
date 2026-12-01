// Stands in for the shared UI (packages/ui) until it exists: shows that the window, the bridge and kodel work.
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
  root.append(box);
  const loaded = await loadStatus();
  status.dataset.state = loaded.kind;
  status.textContent = statusText(loaded);
}
