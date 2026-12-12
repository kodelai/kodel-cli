import { describe, expect, test } from "bun:test";
import {
  ApiError,
  createNodeClient,
  type EventSourceLike,
  type Fetch,
  MAX_REOPEN_MS,
} from "../src/index";

const answering =
  (answer: () => Response): Fetch =>
  async () =>
    answer();

const clientOf = (fetch: Fetch) =>
  createNodeClient({ baseUrl: "http://node", auth: { kind: "bearer", token: "t" }, fetch });

async function refusal(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("a call's refusals", () => {
  test("review_an_answer_that_is_not_json_is_a_bad_answer_with_its_status", async () => {
    const client = clientOf(answering(() => new Response("<html>502</html>", { status: 502 })));
    const e = await refusal(client.projects());
    expect([e.status, e.code, e.message]).toEqual([502, "bad_answer", "The server answered 502."]);
  });

  test("review_a_refusal_carries_the_node_code_and_message", async () => {
    const client = clientOf(
      answering(() =>
        Response.json({ ok: false, code: "forbidden", message: "Not yours." }, { status: 403 }),
      ),
    );
    const e = await refusal(client.projects());
    expect([e.status, e.code, e.message]).toEqual([403, "forbidden", "Not yours."]);
  });

  test("review_ok_false_on_a_200_is_a_refusal_and_an_error_status_without_a_code_is_failed", async () => {
    const okFalse = clientOf(answering(() => Response.json({ ok: false })));
    const a = await refusal(okFalse.projects());
    expect([a.status, a.code, a.message]).toEqual([200, "failed", "Error 200"]);
    const bare = clientOf(answering(() => Response.json({}, { status: 500 })));
    const b = await refusal(bare.projects());
    expect([b.status, b.code]).toEqual([500, "failed"]);
  });

  test("review_a_null_answer_is_a_bad_answer_not_a_type_error", async () => {
    const client = clientOf(answering(() => new Response("null", { status: 200 })));
    const e = await refusal(client.projects());
    expect(e.code).toBe("bad_answer");
  });
});

describe("a browser stream given up is opened again, slower each time", () => {
  test("review_the_wait_doubles_up_to_the_limit_and_an_open_stream_starts_it_over", () => {
    const opened: FakeSource[] = [];
    class FakeSource {
      readyState = 0;
      closed = false;
      readonly url: string;
      private readonly on = new Map<string, (e: Event) => void>();
      constructor(url: string) {
        this.url = url;
        opened.push(this);
      }
      addEventListener(type: string, listener: (e: Event) => void) {
        this.on.set(type, listener);
      }
      fire(type: string) {
        this.on.get(type)?.(new Event(type));
      }
      close() {
        this.closed = true;
      }
    }
    const client = createNodeClient({
      baseUrl: "http://node",
      auth: { kind: "cookie" },
      fetch: answering(() => Response.json({ ok: true })),
      EventSource: FakeSource satisfies EventSourceLike,
    });
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const pending: { fn: () => void; ms: number; id: number }[] = [];
    const cleared: number[] = [];
    let ids = 0;
    globalThis.setTimeout = ((fn: () => void, ms: number) => {
      ids++;
      pending.push({ fn, ms, id: ids });
      return ids;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => {
      cleared.push(id);
    }) as unknown as typeof clearTimeout;
    const giveUp = () => {
      const last = opened[opened.length - 1];
      if (!last) throw new Error("no stream");
      last.readyState = 2;
      last.fire("error");
    };
    const runTimer = () => {
      const next = pending.shift();
      if (!next) throw new Error("no timer");
      next.fn();
      return next.ms;
    };
    try {
      const s = client.nodeEvents({ events: {} });
      const waits: number[] = [];
      for (let i = 0; i < 6; i++) {
        giveUp();
        waits.push(runTimer());
      }
      expect(waits).toEqual([3_000, 6_000, 12_000, 24_000, MAX_REOPEN_MS, MAX_REOPEN_MS]);
      expect(opened).toHaveLength(7);
      expect(new Set(opened.map((o) => o.url))).toEqual(new Set(["http://node/v1/events"]));
      // A stream that opened starts the wait over.
      opened[opened.length - 1]?.fire("open");
      giveUp();
      expect(pending[0]?.ms).toBe(3_000);
      // Closing drops the timer that waits, and nothing is opened after it.
      const waiting = pending[0]?.id;
      s.close();
      expect(cleared).toContain(waiting ?? -1);
      runTimer();
      expect(opened).toHaveLength(7);
      expect(opened[6]?.closed).toBe(true);
    } finally {
      globalThis.setTimeout = realSet;
      globalThis.clearTimeout = realClear;
    }
  });
});

describe("a browser stream opened again goes on from the last event it read", () => {
  test("review_a_reopened_cookie_stream_asks_from_the_last_event_id", () => {
    const opened: ReopenSource[] = [];
    class ReopenSource {
      readyState = 0;
      readonly url: string;
      private readonly on = new Map<string, (e: Event) => void>();
      constructor(url: string) {
        this.url = url;
        opened.push(this);
      }
      addEventListener(type: string, listener: (e: Event) => void) {
        this.on.set(type, listener);
      }
      fire(type: string, e: Event = new Event(type)) {
        this.on.get(type)?.(e);
      }
      close() {}
    }
    const client = createNodeClient({
      baseUrl: "http://node",
      auth: { kind: "cookie" },
      fetch: answering(() => Response.json({ ok: true })),
      EventSource: ReopenSource satisfies EventSourceLike,
    });
    const realSet = globalThis.setTimeout;
    const pending: Array<() => void> = [];
    globalThis.setTimeout = ((fn: () => void) => {
      pending.push(fn);
      return 1;
    }) as unknown as typeof setTimeout;
    try {
      const got: string[] = [];
      const s = client.runFeedEvents("r1", "c0", { events: { frame: (d) => got.push(d) } }, "app");
      const first = opened[0];
      if (!first) throw new Error("no stream");
      first.fire("frame", new MessageEvent("frame", { data: "x", lastEventId: "c7" }));
      first.readyState = 2;
      first.fire("error");
      pending.shift()?.();
      expect(got).toEqual(["x"]);
      expect(opened.map((o) => o.url)).toEqual([
        "http://node/v1/projects/app/runs/r1/feed/events?from=c0",
        "http://node/v1/projects/app/runs/r1/feed/events?from=c7",
      ]);
      s.close();
    } finally {
      globalThis.setTimeout = realSet;
    }
  });
});

describe("a removal with the files", () => {
  test("review_a_node_that_does_not_say_what_it_deleted_is_a_refusal_not_a_removal_with_files", async () => {
    const old = clientOf(answering(() => Response.json({ ok: true, status: "gone" })));
    const e = await refusal(old.removeProject("app", { files: true }));
    expect(e.code).toBe("files_not_deleted");
    // Without the files, the same answer is a removal.
    expect(await old.removeProject("app")).toEqual({ status: "gone" });
  });
});

describe("a run's calls go to the run's project", () => {
  test("review_diff_and_task_link_calls_name_the_project_given", async () => {
    const paths: string[] = [];
    const client = clientOf(async (url) => {
      paths.push(new URL(String(url)).pathname);
      return Response.json({ ok: true, diff: { kind: "none" }, draft: {}, result: {} });
    });
    await client.diff("r1", "a.ts", { full: true, project: "other" });
    await client.runTaskDraft("r1", "other");
    await client.linkRunTask("r1", { key: "T-1" } as never, "other");
    await client.diff("r1", "a.ts");
    expect(paths.slice(0, 3)).toEqual([
      "/v1/projects/other/runs/r1/diff",
      "/v1/projects/other/runs/r1/task/draft",
      "/v1/projects/other/runs/r1/task",
    ]);
    // without one, the client's open project
    expect(paths[3]).not.toContain("/other/");
  });
});
