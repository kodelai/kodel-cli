import { afterEach, beforeEach, expect, test } from "bun:test";
import { readDraft, writeDraft } from "@kodel-ai/ui/draft-store";

const store = new Map<string, string>();
const fake = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
let saved: unknown;
beforeEach(() => {
  saved = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: unknown }).localStorage = fake;
  store.clear();
});
afterEach(() => {
  (globalThis as { localStorage?: unknown }).localStorage = saved;
});

test("a draft is kept as typed and gone once cleared", () => {
  expect(readDraft("task-new")).toBeUndefined();
  writeDraft("task-new", { title: "Add a discount", body: "SAVE10" });
  expect(readDraft("task-new")).toEqual({ title: "Add a discount", body: "SAVE10" });
  writeDraft("task-new", undefined);
  expect(readDraft("task-new")).toBeUndefined();
});

test("a draft that does not parse reads as none", () => {
  store.set("kodel.draft.composer", "{not json");
  expect(readDraft("composer")).toBeUndefined();
});
