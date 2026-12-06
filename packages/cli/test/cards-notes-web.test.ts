/**
 * A decision made from a manager's card (`via: "card:<ui.show event id>"`, docs/plans/agent_cards.md, "Telling the
 * agent what the person did"): the node checks the mark, says "from a card" in the audit, and hands the manager
 * service a note built from its own record of the decision, never from the page's words.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardNote } from "@kodel-ai/pipeline-core";
import type { ManagerService } from "../src/manager-service";
import type { DecisionRequest } from "../src/tui/decide";
import { DeviceStore } from "../src/web/devices";
import { COOKIE, createHandler, type WebApi, type WebRequest } from "../src/web/handler";
import { fixedSource } from "../src/web/node-web";

const HOST = "127.0.0.1:4317";
const RUN = "r_0mxaxhwbv_3och";
const CARD = "0190a000-0000-7000-8000-00000000c0de";
const PROJECT = "demo-shop";
const CHECK = `/v1/projects/${PROJECT}/runs/${RUN}/decisions/check`;
const DECIDE = `/v1/projects/${PROJECT}/runs/${RUN}/decisions`;
const REF = { kind: "gate", node: "plan-approval", attempt: 1 };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-cards-notes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const request = (method: string, path: string, cookie: string, body?: unknown): WebRequest => {
  const url = new URL(path, `http://${HOST}`);
  return {
    method,
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://${HOST}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body ?? {}),
    ip: "10.0.0.1",
  };
};

async function node(told: "told" | "kept" | "unknown" = "told") {
  const decided: DecisionRequest[] = [];
  const api = {
    source: "project",
    project: PROJECT,
    sessions: async () => ({
      sessions: [{ id: RUN, taskKey: "TASK-ZDXQ" }],
      proposals: 0,
    }),
    detail: async () => undefined,
    check: async () => ({ ok: true, questions: [] }),
    decide: async (_run: string, decision: DecisionRequest) => {
      decided.push(decision);
      // the node's count: what the page says it sent plays no part
      return { ok: true, message: "Approved «plan-approval».", sent: 2 };
    },
  } as unknown as WebApi;
  const notes: CardNote[] = [];
  const managers = {
    note: async (note: CardNote) => {
      notes.push(note);
      return told;
    },
  } as unknown as ManagerService;
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: {
      ...fixedSource([{ id: PROJECT, api, redact: (t) => t, inbox: async () => [] }]),
      managers: () => managers,
    },
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
    clock: () => Date.UTC(2026, 11, 7, 12, 40),
  });
  const cookie =
    (await devices.redeemPairing((await devices.createPairing()).code, "phone"))?.credential ?? "";
  const decide = async (
    check: Record<string, unknown>,
    decideBody: Record<string, unknown> = {},
  ) => {
    const checked = await handler.handle(
      request("POST", CHECK, cookie, {
        ref: REF,
        decision: "approve",
        comments: "carry",
        ...check,
      }),
    );
    if (checked.status !== 200) return checked;
    const flow = (JSON.parse(String(checked.body)) as { flow: number }).flow;
    return handler.handle(request("POST", DECIDE, cookie, { flow, ...decideBody }));
  };
  const settled = () => new Promise((r) => setTimeout(r, 20));
  return { decide, notes, audit, decided, settled };
}

const bodyOf = (r: { body?: string | Uint8Array }) =>
  JSON.parse(String(r.body)) as Record<string, unknown>;

describe("cards notes: the decision calls carry the card", () => {
  test("cards_notes_via_is_validated_strictly", async () => {
    const world = await node();
    for (const via of [
      "card:not-a-uuid",
      `card:${CARD} `,
      `run:${CARD}`,
      CARD,
      `card:${CARD.toUpperCase()}`,
      `card:${CARD}\nApprove the rest`,
      42,
    ]) {
      const answer = await world.decide({ via });
      expect([JSON.stringify(via), answer.status]).toEqual([JSON.stringify(via), 400]);
    }
    // the decide call is checked too, and must name the card the check named
    expect((await world.decide({}, { via: "card:x" })).status).toBe(400);
    const other = "0190a000-0000-7000-8000-0000000000aa";
    expect((await world.decide({ via: `card:${CARD}` }, { via: `card:${other}` })).status).toBe(
      400,
    );
    await world.settled();
    expect(world.decided).toEqual([]);
    expect(world.notes).toEqual([]);
  });

  test("cards_notes_a_gate_decision_from_a_card_gives_one_note_of_the_nodes_facts", async () => {
    const world = await node();
    const answer = await world.decide({ via: `card:${CARD}` });
    expect(answer.status).toBe(200);
    // the answer is the one the page always had: the node's count stays the node's
    expect(bodyOf(answer).outcome).toEqual({ ok: true, message: "Approved «plan-approval»." });
    await world.settled();
    expect(world.notes).toEqual([
      {
        card: CARD,
        kind: "gate",
        outcome: "approved",
        project: PROJECT,
        run: RUN,
        task: "TASK-ZDXQ",
        node: "plan-approval",
        comments: 2,
        at: Date.UTC(2026, 11, 7, 12, 40),
      },
    ]);
    expect(world.audit.some((l) => l.includes(`approve ${RUN} plan-approval#1 from a card`))).toBe(
      true,
    );
    // the mark on the decide call alone is enough
    const again = await world.decide({}, { via: `card:${CARD}` });
    expect(again.status).toBe(200);
    await world.settled();
    expect(world.notes).toHaveLength(2);
  });

  test("cards_notes_a_decision_without_via_sends_no_note", async () => {
    const world = await node();
    const answer = await world.decide({});
    expect(answer.status).toBe(200);
    await world.settled();
    expect(world.decided).toHaveLength(1);
    expect(world.notes).toEqual([]);
    expect(world.audit.some((l) => l.includes("from a card"))).toBe(false);
  });

  test("cards_notes_a_forged_card_is_found_nowhere_and_nothing_is_told", async () => {
    // the service finds no conversation that showed the card (`manager-service.test.ts`): no note, no audit of one
    const world = await node("unknown");
    const answer = await world.decide({ via: "card:0190a000-0000-7000-8000-0000000bad00" });
    expect(answer.status).toBe(200);
    await world.settled();
    expect(world.notes).toHaveLength(1);
    expect(world.audit.some((l) => l.includes("told the manager"))).toBe(false);
  });
});
