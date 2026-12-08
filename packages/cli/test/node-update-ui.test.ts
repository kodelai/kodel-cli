/** What the section of the node's own kodel says (`packages/ui/src/node-update-model.ts`). */
import { expect, test } from "bun:test";
import type { NodeSelfUpdateView } from "@kodel-ai/node-client";
import { nodeUpdateText } from "../../ui/src/node-update-model";

const base: NodeSelfUpdateView = {
  channel: "alpha",
  current: "0.2.0-alpha.4",
  latest: "0.2.0-alpha.5",
  available: true,
  checked_at: 1,
};

test("node_update_offers_the_channels_release_with_what_happens_after", () => {
  const text = nodeUpdateText(base);
  expect(text.line).toBe(
    "This node runs kodel 0.2.0-alpha.4 and follows the alpha channel. 0.2.0-alpha.5 is out.",
  );
  expect(text.action).toBe("Update to 0.2.0-alpha.5");
  expect(text.note).toMatch(/restarts .* calls in hand/);
});

test("node_update_offers_nothing_when_up_to_date_or_unable", () => {
  expect(nodeUpdateText({ ...base, latest: base.current, available: false })).toEqual({
    line: "This node runs kodel 0.2.0-alpha.4 and follows the alpha channel. It is up to date.",
  });
  const unable = nodeUpdateText({
    ...base,
    available: false,
    unavailable: "the node runs from source",
  });
  expect(unable.action).toBeUndefined();
  expect(unable.note).toBe("It cannot update itself here: the node runs from source.");
  expect(nodeUpdateText({ ...base, available: false, installed: "0.2.0-alpha.5" })).toMatchObject({
    line: "kodel 0.2.0-alpha.5 is in place.",
  });
  expect(nodeUpdateText({ ...base, older: true, latest: "0.1.0-beta.2" }).action).toBe(
    "Switch to 0.1.0-beta.2",
  );
});
