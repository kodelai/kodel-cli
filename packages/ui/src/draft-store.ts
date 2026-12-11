/**
 * Text a person is typing, kept in the page's storage: a node that drops, or a reload, unmounts the screen, and the
 * text comes back when it opens again (`draft.ts` holds it as state).
 */
const PREFIX = "kodel.draft.";

export function readDraft<T>(key: string): T | undefined {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? undefined : (JSON.parse(raw) as T);
  } catch {
    return undefined;
  }
}

/** Whether the storage took it; a refusal leaves it on screen only. */
export function writeDraft(key: string, value: unknown): boolean {
  try {
    if (value === undefined) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
