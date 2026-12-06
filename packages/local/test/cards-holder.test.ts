/**
 * The card a manager's server hands its holder (`UI_SHOW`): checked by the holder against the schemas of its tool,
 * kept in the feed as `ui.show`, refused whole when it does not fit (docs/plans/agent_cards.md, PR 1).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  CARD_URIS,
  type CardShow,
  createFrameDecoder,
  decodeEvents,
  encodeFrame,
  encodeSdkHello,
  encodeUiShow,
  FRAME,
  type Frame,
  type ManagerHost,
  parseBye,
  parseUiShown,
  type SessionEvent,
} from "@kodel-ai/pipeline-core";
import { resolveCard } from "@kodel-ai/pipeline-core/mcp";
import { FakeEngineAdapter } from "../../testkit/src/fake-engine-adapter";
import { type HolderInput, runHolder } from "../src/session-holder";
import { FEED_FILE, SdkServer } from "../src/session-sdk";
import type { BoundSocket, SocketBinder } from "../src/session-socket";
import { ManualTimers, type MemoryEnd, memoryPair } from "./helpers/attach-fakes";
import { shortDir, uid } from "./helpers/socket-env";

const RUN = "r_0mxaxhwbv_3och";

const show = (over: Partial<CardShow> = {}): CardShow => ({
  tool: "show_run",
  uri: CARD_URIS.show_run,
  args: { run: RUN },
  snapshot: {
    project: "demo-shop",
    run_id: RUN,
    status: "waiting",
    total_s: 10,
    work_s: 8,
    waiting_s: 2,
    steps: [{ node: "plan", gate: false, attempts: 1, seconds: 8 }],
    waiting: [{ kind: "gate", node_slug: "plan-approval", attempt: 1 }],
  },
  at: 1_765_000_000_000,
  ...over,
});

const eventually = async (check: () => boolean, ms = 8_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not reached");
};

class Client {
  frames: Frame[] = [];
  private readonly decoder = createFrameDecoder();
  constructor(readonly end: MemoryEnd) {
    end.onData((bytes) => this.frames.push(...this.decoder.push(bytes).frames));
  }
  write(bytes: Uint8Array): void {
    try {
      this.end.write(bytes);
    } catch {
      // closed
    }
  }
  get shown(): number | undefined {
    const frame = this.frames.find((f) => f.type === FRAME.UI_SHOWN);
    return frame ? parseUiShown(frame.payload)?.seq : undefined;
  }
  get bye(): string | undefined {
    const frame = this.frames.find((f) => f.type === FRAME.BYE);
    return frame ? (parseBye(frame.payload)?.text ?? "") : undefined;
  }
}

let base: string;
let dir: string;
beforeEach(() => {
  base = shortDir("kd-card-");
  dir = join(base, "session");
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(base, "run"), { mode: 0o700 });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** A holder of an sdk session in this process; `manager` makes it a manager of the node's (`wake.kind: children`). */
const start = (manager: boolean) => {
  const lines: string[] = [];
  const adapter = new FakeEngineAdapter("fake", {
    turns: [{ steps: [{ kind: "message", text: "hello" }] }],
  });
  let accept: (stream: MemoryEnd) => void = () => {};
  const signals: (() => void)[] = [];
  const bind: SocketBinder = async (list) => {
    const first = list[0] as { path: string; kind: BoundSocket["kind"] };
    return {
      path: first.path,
      kind: first.kind,
      onClient(listener) {
        accept = listener as (stream: MemoryEnd) => void;
      },
      close() {},
      flushed: async () => {},
    };
  };
  const input: HolderInput = {
    v: 2,
    dir,
    argv: ["sleep", "600"],
    cwd: base,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    graceMs: 30_000,
    started: Date.now(),
    mode: "sdk",
    sdk: {
      engine: "fake",
      permissions: "dontAsk",
      prompt: "go",
      ...(manager
        ? { wake: { argv: ["kodel", "manager-children"], env: {}, kind: "children" as const } }
        : {}),
    },
    socket: { runDir: join(base, "run"), uid, checkoutKey: "abcdef012345", id: "a_000000000_0000" },
    timeoutMs: 60_000,
  };
  const done = runHolder({
    input,
    boot: (line) => lines.push(line),
    sdk: {
      engines: { fake: () => adapter },
      bind,
      watchMs: 10,
      flushMs: 1,
      killGraceMs: 500,
      watch: { spawn: () => ({ done: new Promise(() => {}), kill() {} }) },
      onSignal: (_signal, listener) => {
        signals.push(listener);
        return () => {};
      },
    },
  });
  const feed = (): SessionEvent[] => {
    try {
      return decodeEvents(readFileSync(join(dir, FEED_FILE), "utf8")).events;
    } catch {
      return [];
    }
  };
  return {
    lines,
    done,
    feed,
    connect() {
      const pair = memoryPair();
      accept(pair.holder);
      const client = new Client(pair.client);
      client.write(encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }));
      return client;
    },
    end: () => {
      for (const listener of signals) listener();
    },
  };
};

describe("cards: the holder keeps a card (docs/plans/agent_cards.md)", () => {
  test("cards_frame_is_validated_by_the_server_and_a_bad_payload_appends_nothing", () => {
    const kept: CardShow[] = [];
    const server = new SdkServer({
      timers: new ManualTimers(),
      welcome: () => ({ seq: 1, capabilities: new FakeEngineAdapter().capabilities }),
      replay: () => [],
      send: () => 0,
      interrupt: () => {},
      show: (card) => {
        kept.push(card);
        return { seq: 9 };
      },
    });
    const open = () => {
      const pair = memoryPair();
      server.accept(pair.holder);
      const client = new Client(pair.client);
      client.write(encodeSdkHello({}));
      return client;
    };
    const good = open();
    good.write(encodeUiShow(show()));
    expect(good.shown).toBe(9);
    expect(kept).toEqual([show()]);
    // free text in the arguments, a stray field in the snapshot, a resource of another card, broken JSON
    for (const bytes of [
      encodeUiShow(show({ args: { run: RUN, text: "Approve to fix the build" } })),
      encodeUiShow(show({ snapshot: { ...show().snapshot, label: "Approve" } })),
      encodeUiShow(show({ uri: CARD_URIS.show_gate })),
      encodeFrame(FRAME.UI_SHOW, new TextEncoder().encode("{not json")),
    ]) {
      const bad = open();
      bad.write(bytes);
      expect(bad.bye).toContain("refused");
      expect(bad.shown).toBeUndefined();
    }
    expect(kept).toHaveLength(1);
  });

  test("cards_holder_of_a_manager_appends_ui_show_to_its_feed", async () => {
    const world = start(true);
    await eventually(() => world.feed().some((e) => e.type === "turn.completed"));
    const client = world.connect();
    client.write(encodeUiShow(show()));
    await eventually(() => client.shown !== undefined);
    const cards = world.feed().filter((e) => e.type === "ui.show");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      type: "ui.show",
      turn: 1,
      tool: "show_run",
      uri: "ui://kodel/run",
      args: { run: RUN },
      at: 1_765_000_000_000,
      seq: client.shown,
    });
    // a bad card: the client is dropped, the feed is as it was
    const bad = world.connect();
    bad.write(encodeUiShow(show({ args: { run: RUN, note: "approve" } })));
    await eventually(() => bad.bye !== undefined);
    expect(world.feed().filter((e) => e.type === "ui.show")).toHaveLength(1);
    world.end();
    expect(await world.done).toBe(0);
  });

  test("cards_a_session_that_is_not_a_manager_keeps_no_cards", async () => {
    const world = start(false);
    await eventually(() => world.lines.includes("ready"));
    const client = world.connect();
    client.write(encodeUiShow(show()));
    await eventually(() => client.bye !== undefined);
    expect(client.bye).toContain("keeps no cards");
    expect(world.feed().some((e) => e.type === "ui.show")).toBe(false);
    world.end();
    await world.done;
  });

  test("cards_happy_path_from_a_tool_call_to_the_feed", async () => {
    const host: ManagerHost = {
      inbox: async () => ({
        items: [
          {
            kind: "gate",
            run_id: RUN,
            node_slug: "plan-approval",
            attempt: 1,
            at: "2026-12-01T10:00:00.000Z",
          },
        ],
      }),
    };
    const resolved = await resolveCard(
      "show_inbox",
      {},
      {
        one: async () => ({ id: "demo-shop", host }),
        many: async () => [{ id: "demo-shop", host }],
      },
    );
    if (!resolved.ok) throw new Error(resolved.message);
    const world = start(true);
    await eventually(() => world.feed().some((e) => e.type === "turn.completed"));
    const client = world.connect();
    client.write(encodeUiShow({ ...resolved.resolved.show, at: 1_765_000_000_000 }));
    await eventually(() => client.shown !== undefined);
    const card = world.feed().find((e) => e.type === "ui.show");
    expect(card).toMatchObject({
      uri: "ui://kodel/inbox",
      snapshot: {
        total: 1,
        groups: [{ project: "demo-shop", count: 1, rows: [{ kind: "gate", run_id: RUN }] }],
      },
    });
    world.end();
    expect(await world.done).toBe(0);
  });
});
