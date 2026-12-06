/**
 * A draft that is cleared by a send stays cleared when its screen leaves at once (`useDraft`, packages/ui/src/draft.ts):
 * the composer of the workspace's home clears its text and the session it opened takes the middle before an effect
 * after the render would run, so the text must leave the store with the value, not in that effect.
 */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { expect, test } from "bun:test";
import { h, render } from "preact";
import { useDraft } from "../../../packages/ui/src/draft.ts";
import { readDraft } from "../../../packages/ui/src/draft-store.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
};

test("a draft cleared just before its screen leaves is not there when the screen comes back", async () => {
  let setText: (value: string) => void = () => undefined;
  function Composer() {
    const [text, set] = useDraft("test-composer", "", (t) => t.trim() === "");
    setText = set;
    return h("textarea", { id: "text", value: text });
  }
  const root = body as unknown as Element;

  render(h(Composer, null), root);
  setText("Why are the tests slow?");
  await settle();
  expect(readDraft<string>("test-composer")).toBe("Why are the tests slow?");

  // Sent: the text is cleared and the screen goes in the same turn, before any effect of its last render.
  setText("");
  render(null, root);
  await settle();
  expect(readDraft<string>("test-composer")).toBeUndefined();

  render(h(Composer, null), root);
  await settle();
  expect(body.find("#text")?.getAttribute("value") ?? "").toBe("");
  render(null, root);
});
