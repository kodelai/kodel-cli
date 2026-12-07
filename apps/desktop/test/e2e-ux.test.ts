/**
 * What the person decided after the manual end-to-end test of the web UI on a remote node (2026-12-07): the screens
 * render under Bun on the least of a document, and a test looks at what they drew.
 */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, describe, expect, test } from "bun:test";
import type { NodeClient } from "@kodel-ai/node-client";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import { type StartAsk, StartSheet } from "../../../packages/ui/src/tasks.tsx";

const root = body as unknown as Element;
afterEach(() => render(null, root));

const api = {} as unknown as NodeClient;
const sheet = (ask: StartAsk) =>
  render(
    h(
      ClientContext.Provider,
      { value: api },
      h(StartSheet, {
        taskKey: "GH-3",
        ask,
        onClose: () => undefined,
        onAnswer: () => undefined,
        notify: () => undefined,
      }),
    ),
    root,
  );

describe("e2e_ux_10 the Start dialog", () => {
  test("e2e_ux_10_one_pipeline_offers_no_choice_several_do", () => {
    sheet({ ok: true, step: "confirm", flow: 1, pipelines: ["github"], warnings: [] } as StartAsk);
    expect(body.textContent).toContain("Start GH-3?");
    expect(body.textContent).not.toContain("github");
    sheet({
      ok: true,
      step: "confirm",
      flow: 2,
      pipelines: ["github", "dev"],
      warnings: [],
    } as StartAsk);
    expect(body.textContent).toContain("github");
  });
});
