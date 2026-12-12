import { describe, expect, test } from "bun:test";
import {
  ApiError,
  createNodeClient,
  EventParser,
  type EventSourceLike,
  type Fetch,
  fetchEvents,
  MIN_RETRY_MS,
  NODE_API_HEADER,
  NODE_API_VERSION,
  WAIT_HEADER,
} from "../src/index";

interface Seen {
  url: string;
  init: RequestInit | undefined;
}

/** A fetch that records each call and answers JSON. */
function recorder(answer: (url: string) => Response = () => Response.json({ ok: true })) {
  const seen: Seen[] = [];
  const fetch: Fetch = async (url, init) => {
    seen.push({ url, init });
    return answer(url);
  };
  return { seen, fetch };
}

const headersOf = (s: Seen | undefined) => new Headers(s?.init?.headers);

describe("the address of the node", () => {
  test("jegn_manager_methods_go_to_the_node_level_paths_and_take_an_engine", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317/",
      auth: { kind: "cookie" },
      fetch,
    });
    client.setProject("my app");
    await client.managerEngines().catch(() => undefined);
    await client.managers().catch(() => undefined);
    await client
      .startManager("hi", [{ project: "p", task: "T-1" }], "codex")
      .catch(() => undefined);
    await client.startManager("hi").catch(() => undefined);
    await client.manager("a_1").catch(() => undefined);
    await client.managerSend("km/1", "more").catch(() => undefined);
    await client.managerInterrupt("km/1").catch(() => undefined);
    await client.managerStop("km/1").catch(() => undefined);
    expect(seen.map((s) => s.url)).toEqual([
      "http://127.0.0.1:4317/v1/managers/engines",
      "http://127.0.0.1:4317/v1/managers",
      "http://127.0.0.1:4317/v1/managers",
      "http://127.0.0.1:4317/v1/managers",
      "http://127.0.0.1:4317/v1/managers/a_1",
      "http://127.0.0.1:4317/v1/managers/km%2F1/send",
      "http://127.0.0.1:4317/v1/managers/km%2F1/interrupt",
      "http://127.0.0.1:4317/v1/managers/km%2F1/stop",
    ]);
    // `engine` is in the body only when given
    expect(JSON.parse(String(seen[2]?.init?.body))).toEqual({
      text: "hi",
      refs: [{ project: "p", task: "T-1" }],
      engine: "codex",
    });
    expect(JSON.parse(String(seen[3]?.init?.body))).toEqual({ text: "hi", refs: [] });
  });

  test("a call goes to the node's origin, with the path of the API", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317/",
      auth: { kind: "cookie" },
      fetch,
    });
    // The node's own calls, then the calls about the project the screen has open (TASK-JEGN).
    await client.projects().catch(() => undefined);
    await client.inbox().catch(() => undefined);
    client.setProject("my app");
    expect(client.project()).toBe("my app");
    await client.me();
    await client.detail("r_1/x", { kind: "gate", node: "review step", prompt: "", command: "" });
    await client.check("r_1", { kind: "gate", node: "n", prompt: "", command: "" }, "approve");
    await client.decide("r_1", 1).catch(() => undefined);
    await client.stopAgent("r_1");
    await client.tasks().catch(() => undefined);
    // A board of every project reads and creates tasks in another project without opening it.
    await client.tasks("other/one").catch(() => undefined);
    await client.createTask({ title: "x" }, "other/one").catch(() => undefined);
    await client.task("T-1", "other/one").catch(() => undefined);
    await client.startTask("T-1", {}, "other/one").catch(() => undefined);
    await client.commentTask("T-1", "x", "other/one").catch(() => undefined);
    // Manager sessions belong to the node, not to the open project (TASK-W6WY).
    await client.managers().catch(() => undefined);
    await client.managerEngines().catch(() => undefined);
    await client
      .startManager("hi", [{ project: "p", task: "T-1" }], "codex")
      .catch(() => undefined);
    await client.managerSend("km/1", "more").catch(() => undefined);
    await client.managerStop("km/1").catch(() => undefined);
    expect(client.project()).toBe("my app");
    expect(seen.map((s) => s.url)).toEqual([
      "http://127.0.0.1:4317/v1/projects",
      "http://127.0.0.1:4317/v1/inbox",
      "http://127.0.0.1:4317/v1/projects/my%20app/me",
      "http://127.0.0.1:4317/v1/projects/my%20app/runs/r_1%2Fx?kind=gate&node=review%20step",
      "http://127.0.0.1:4317/v1/projects/my%20app/runs/r_1/decisions/check",
      "http://127.0.0.1:4317/v1/projects/my%20app/runs/r_1/decisions",
      "http://127.0.0.1:4317/v1/projects/my%20app/runs/r_1/agent/stop",
      "http://127.0.0.1:4317/v1/projects/my%20app/tasks",
      "http://127.0.0.1:4317/v1/projects/other%2Fone/tasks",
      "http://127.0.0.1:4317/v1/projects/other%2Fone/tasks",
      "http://127.0.0.1:4317/v1/projects/other%2Fone/tasks/T-1",
      "http://127.0.0.1:4317/v1/projects/other%2Fone/tasks/T-1/start",
      "http://127.0.0.1:4317/v1/projects/other%2Fone/tasks/T-1/comments",
      "http://127.0.0.1:4317/v1/managers",
      "http://127.0.0.1:4317/v1/managers/engines",
      "http://127.0.0.1:4317/v1/managers",
      "http://127.0.0.1:4317/v1/managers/km%2F1/send",
      "http://127.0.0.1:4317/v1/managers/km%2F1/stop",
    ]);
    expect(client.baseUrl).toBe("http://127.0.0.1:4317");
  });

  test("the calls of the Worker mode go to the open project's /workers and /engines", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      fetch,
    });
    client.setProject("my app");
    await client.workers();
    await client.worker("w0abcdefg");
    await client.workerEngines();
    await client.startWorker({ text: "go", task: "T-1", branch: "same", request_id: "r1" });
    await client.workerSend("w0abcdefg", "hi");
    await client.workerInterrupt("w0abcdefg");
    await client.workerStop("w0abcdefg");
    const base = "http://127.0.0.1:4317/v1/projects/my%20app";
    expect(seen.map((s) => `${s.init?.method} ${s.url.slice(base.length)}`)).toEqual([
      "GET /workers",
      "GET /workers/w0abcdefg",
      "GET /engines",
      "POST /workers",
      "POST /workers/w0abcdefg/send",
      "POST /workers/w0abcdefg/interrupt",
      "POST /workers/w0abcdefg/stop",
    ]);
    expect(seen[3]?.init?.body).toBe(
      JSON.stringify({ text: "go", task: "T-1", branch: "same", request_id: "r1" }),
    );
    // the stream of one session, with the native channel only when asked
    const urls: string[] = [];
    const Source = class {
      constructor(url: string) {
        urls.push(url);
      }
      addEventListener() {}
      close() {}
    };
    const streaming = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      EventSource: Source as unknown as EventSourceLike,
    });
    streaming.setProject("my app");
    streaming.workerEvents("w0abcdefg", { events: {} });
    streaming.workerEvents("w0abcdefg", { events: {} }, true);
    expect(urls.map((u) => u.slice(base.length))).toEqual([
      "/workers/w0abcdefg/events",
      "/workers/w0abcdefg/events?native=1",
    ]);
  });

  test("run_feed_the_feed_of_a_run_and_its_stream_go_to_the_run_of_the_named_project", async () => {
    const { seen, fetch } = recorder();
    const urls: string[] = [];
    const Source = class {
      constructor(url: string) {
        urls.push(url);
      }
      addEventListener() {}
      close() {}
    };
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      fetch,
      EventSource: Source as unknown as EventSourceLike,
    });
    client.setProject("open one");
    await client.runFeed("r 1");
    await client.runFeed("r 1", "other/p");
    client.runFeedEvents("r 1", "", { events: {} }, "other/p");
    client.runFeedEvents("r 1", "kw-r1:12&x", { events: {} });
    expect(seen.map((s) => `${s.init?.method} ${s.url}`)).toEqual([
      "GET http://127.0.0.1:4317/v1/projects/open%20one/runs/r%201/feed",
      "GET http://127.0.0.1:4317/v1/projects/other%2Fp/runs/r%201/feed",
    ]);
    expect(urls).toEqual([
      "http://127.0.0.1:4317/v1/projects/other%2Fp/runs/r%201/feed/events",
      "http://127.0.0.1:4317/v1/projects/open%20one/runs/r%201/feed/events?from=kw-r1%3A12%26x",
    ]);
  });

  test("every trailing slash of the address is dropped, however many", () => {
    const many = `https://node.test${"/".repeat(100_000)}`;
    const client = createNodeClient({ baseUrl: many, auth: { kind: "cookie" } });
    expect(client.baseUrl).toBe("https://node.test");
  });

  test("a body is sent as JSON, a call without one sends no content type", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "cookie" },
      fetch,
    });
    await client.agentSend("r", "hello");
    await client.sessions();
    expect(seen[0]?.init?.method).toBe("POST");
    expect(seen[0]?.init?.body).toBe(JSON.stringify({ text: "hello" }));
    expect(headersOf(seen[0]).get("content-type")).toBe("application/json");
    expect(headersOf(seen[1]).has("content-type")).toBe(false);
  });
});

describe("the way in", () => {
  test("with the cookie, the browser sends it to its own origin and no header is added", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "cookie" },
      fetch,
    });
    await client.me();
    expect(seen[0]?.init?.credentials).toBe("same-origin");
    expect(headersOf(seen[0]).has("authorization")).toBe(false);
    expect(client.auth).toBe("cookie");
  });

  test("with a token, every call carries it and sends no cookie", async () => {
    const { seen, fetch } = recorder();
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "bearer", token: "kdt_secret" },
      fetch,
    });
    await client.me();
    await client.createTask({ title: "x" });
    for (const s of seen) {
      expect(s.init?.credentials).toBe("omit");
      expect(headersOf(s).get("authorization")).toBe("Bearer kdt_secret");
    }
    expect(headersOf(seen[1]).get("content-type")).toBe("application/json");
  });
});

describe("answers", () => {
  test("a refusal becomes an ApiError with the node's code and words", async () => {
    const { fetch } = recorder(() =>
      Response.json({ ok: false, code: "no_agent", message: "No agent." }, { status: 404 }),
    );
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "cookie" },
      fetch,
    });
    const error = await client.agentSession("r").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, code: "no_agent", message: "No agent." });
  });

  test("an answer that is not JSON is `bad_answer`", async () => {
    const { fetch } = recorder(() => new Response("<html>", { status: 502 }));
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "cookie" },
      fetch,
    });
    await expect(client.me()).rejects.toMatchObject({ status: 502, code: "bad_answer" });
  });

  test("a wrapped answer is unwrapped", async () => {
    const { fetch } = recorder(() => Response.json({ ok: true, task: { status: "loading" } }));
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "cookie" },
      fetch,
    });
    expect(await client.task("K-1")).toEqual({ status: "loading" });
  });
});

describe("event streams", () => {
  test("with the cookie, the browser's EventSource is opened on the node's address", () => {
    const opened: { url: string; types: string[]; closed: boolean }[] = [];
    const listeners = new Map<string, (e: Event) => void>();
    class FakeSource {
      readonly rec: { url: string; types: string[]; closed: boolean };
      constructor(url: string) {
        this.rec = { url, types: [], closed: false };
        opened.push(this.rec);
      }
      addEventListener(type: string, listener: (e: Event) => void) {
        this.rec.types.push(type);
        listeners.set(type, listener);
      }
      close() {
        this.rec.closed = true;
      }
    }
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      fetch: recorder().fetch,
      EventSource: FakeSource satisfies EventSourceLike,
    });
    const got: string[] = [];
    client.setProject("p");
    const stream = client.agentEvents("r 1", {
      open: () => got.push("open"),
      events: { agent: (d) => got.push(`agent ${d}`), message: (d) => got.push(`msg ${d}`) },
    });
    listeners.get("open")?.(new Event("open"));
    listeners.get("agent")?.(new MessageEvent("agent", { data: "{}" }));
    listeners.get("message")?.(new MessageEvent("message", { data: "[1]" }));
    stream.close();
    expect(opened).toEqual([
      {
        url: "http://127.0.0.1:4317/v1/projects/p/runs/r%201/agent/events",
        types: ["open", "error", "agent", "message"],
        closed: true,
      },
    ]);
    expect(got).toEqual(["open", "agent {}", "msg [1]"]);
  });

  test("with a token, the stream is read over fetch with the token, and events reach their listeners", async () => {
    const { seen, fetch } = recorder(
      () =>
        new Response('event: sessions\ndata: {"a":1}\n\ndata: plain\nid: 7\n\n', {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const client = createNodeClient({
      baseUrl: "https://node.test",
      auth: { kind: "bearer", token: "kdt_secret" },
      fetch,
    });
    const got: string[] = [];
    let stream: { close(): void } | undefined;
    await new Promise<void>((resolve) => {
      stream = client.nodeEvents({
        open: () => got.push("open"),
        error: () => {
          got.push("error");
          stream?.close();
          resolve();
        },
        events: { sessions: (d) => got.push(`sessions ${d}`), message: (d) => got.push(d) },
      });
    });
    expect(seen[0]?.url).toBe("https://node.test/v1/events");
    expect(headersOf(seen[0]).get("authorization")).toBe("Bearer kdt_secret");
    expect(headersOf(seen[0]).get("accept")).toBe("text/event-stream");
    expect(got).toEqual(["open", 'sessions {"a":1}', "plain", "error"]);
    expect(client.canStream).toBe(true);
  });
});

describe("a transport that is the way in", () => {
  test("sends no token and no cookie, and reads the streams over its fetch", async () => {
    const { seen, fetch } = recorder((url) =>
      url.endsWith("/v1/events")
        ? new Response("event: runs\ndata: {}\n\n", {
            headers: { "content-type": "text/event-stream" },
          })
        : Response.json({ ok: true, projects: [] }),
    );
    const client = createNodeClient({
      baseUrl: "http://kodel.node",
      auth: { kind: "transport" },
      fetch,
      EventSource: undefined,
    });
    expect(client.canStream).toBe(true);
    await client.projects();
    const got: string[] = [];
    let stream: { close(): void } | undefined;
    await new Promise<void>((resolve) => {
      stream = client.nodeEvents({
        error: () => {
          stream?.close();
          resolve();
        },
        events: { runs: (d) => got.push(d) },
      });
    });
    expect(got).toEqual(["{}"]);
    for (const s of seen) {
      expect(s.init?.credentials).toBe("omit");
      expect(headersOf(s).get("authorization")).toBeNull();
    }
    expect(seen.map((s) => s.url)).toEqual([
      "http://kodel.node/v1/projects",
      "http://kodel.node/v1/events",
    ]);
  });
});

test("e2e_reconnect_a_browser_stream_given_up_is_opened_again", async () => {
  const opened: { readyState: number; fire: (type: string) => void; closed: boolean }[] = [];
  class FakeSource {
    readyState = 0;
    closed = false;
    private readonly on = new Map<string, (e: Event) => void>();
    constructor(_url: string) {
      opened.push(this as unknown as (typeof opened)[number]);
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
    baseUrl: "http://127.0.0.1:4317",
    auth: { kind: "cookie" },
    fetch: recorder().fetch,
    EventSource: FakeSource satisfies EventSourceLike,
  });
  let errors = 0;
  const real = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    delays.push(ms);
    fn();
    return 0;
  }) as unknown as typeof setTimeout;
  try {
    const s = client.nodeEvents({ error: () => errors++, events: {} });
    // A dropped stream the browser retries itself is left to it.
    const first = opened[0];
    first?.fire("error");
    expect(opened).toHaveLength(1);
    // One it gave up (a proxy's 502) is opened again.
    if (first) first.readyState = 2;
    first?.fire("error");
    expect(opened).toHaveLength(2);
    s.close();
    expect(opened[1]?.closed).toBe(true);
  } finally {
    globalThis.setTimeout = real;
  }
  expect(errors).toBe(2);
  expect(delays).toEqual([3_000]);
});

describe("fetchEvents", () => {
  const stream = (text: string) =>
    new Response(text, { headers: { "content-type": "text/event-stream" } });

  test("a stream that ends is opened again, with the last event id", async () => {
    const seen: Headers[] = [];
    const answers = [stream("id: 4\ndata: one\n\n"), stream("data: two\n\n")];
    const got: string[] = [];
    await new Promise<void>((resolve) => {
      const s = fetchEvents(
        async (_url, init) => {
          seen.push(new Headers(init?.headers));
          const next = answers.shift();
          if (next === undefined) {
            s.close();
            resolve();
            return new Response("", { status: 204 });
          }
          return next;
        },
        "https://node.test/v1/events",
        {},
        { events: { message: (d) => got.push(d) } },
        async () => undefined,
      );
    });
    expect(got).toEqual(["one", "two"]);
    expect(seen[0]?.has("last-event-id")).toBe(false);
    expect(seen[1]?.get("last-event-id")).toBe("4");
  });

  test("an answer that is not a stream (a revoked token) is not asked again", async () => {
    let calls = 0;
    await new Promise<void>((resolve) => {
      fetchEvents(
        async () => {
          calls++;
          return Response.json({ ok: false }, { status: 401 });
        },
        "https://node.test/v1/events",
        {},
        { error: () => resolve(), events: {} },
        async () => undefined,
      );
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(1);
  });

  test("e2e_reconnect_a_proxy_502_while_the_node_restarts_is_asked_again", async () => {
    const waits: number[] = [];
    const answers = [
      () => Response.json({}, { status: 502 }),
      () => Response.json({}, { status: 503 }),
      () => stream("data: back\n\n"),
    ];
    const got: string[] = [];
    await new Promise<void>((resolve) => {
      const s = fetchEvents(
        async () => (answers.shift() ?? (() => Response.json({}, { status: 401 })))(),
        "https://node.test/v1/events",
        {},
        {
          open: () => got.push("open"),
          events: {
            message: (d) => {
              got.push(d);
              s.close();
              resolve();
            },
          },
        },
        async (ms) => {
          waits.push(ms);
        },
      );
    });
    expect(got).toEqual(["open", "back"]);
    // Slower each time, from the default wait.
    expect(waits).toEqual([6_000, 12_000]);
  });

  test("a listener that throws ends neither the stream nor the events after it", async () => {
    const got: string[] = [];
    let errors = 0;
    const logged = console.error;
    console.error = () => undefined;
    try {
      await new Promise<void>((resolve) => {
        const s = fetchEvents(
          async () => stream("event: bad\ndata: 1\n\nevent: __proto__\ndata: 2\n\ndata: after\n\n"),
          "https://node.test/v1/events",
          {},
          {
            error: () => {
              errors++;
              s.close();
              resolve();
            },
            events: {
              bad: () => {
                throw new Error("listener fault");
              },
              message: (d) => got.push(d),
            },
          },
          async () => undefined,
        );
      });
    } finally {
      console.error = logged;
    }
    // The one `error` is the end of the stream, not the listener's fault.
    expect(got).toEqual(["after"]);
    expect(errors).toBe(1);
  });

  test("a `retry:` shorter than the floor waits the floor", async () => {
    const waits: number[] = [];
    let calls = 0;
    await new Promise<void>((resolve) => {
      const s = fetchEvents(
        async () => {
          calls++;
          if (calls > 1) {
            s.close();
            resolve();
          }
          return stream("retry: 0\n\n");
        },
        "https://node.test/v1/events",
        {},
        { events: {} },
        async (ms) => {
          waits.push(ms);
        },
      );
    });
    expect(waits).toEqual([MIN_RETRY_MS]);
  });

  test("a stream's last bytes are decoded when it ends, and a leading BOM is dropped", async () => {
    const bytes = new TextEncoder().encode("\uFEFFevent: sessions\ndata: é\n\n");
    // The split falls inside the two bytes of `é`.
    const cut = bytes.length - 3;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes.slice(0, cut));
        c.enqueue(bytes.slice(cut));
        c.close();
      },
    });
    const got: string[] = [];
    await new Promise<void>((resolve) => {
      const s = fetchEvents(
        async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
        "https://node.test/v1/events",
        {},
        {
          error: () => {
            s.close();
            resolve();
          },
          events: { sessions: (d) => got.push(d) },
        },
        async () => undefined,
      );
    });
    expect(got).toEqual(["é"]);
  });

  test("the parser takes events split anywhere, CRLF, comments and multi-line data", () => {
    const p = new EventParser();
    const text = ": hello\r\nevent: agent\r\ndata: a\r\ndata: b\r\n\r\nretry: 500\n\ndata:x\n\n";
    const out = [];
    for (const ch of text) out.push(...p.push(ch));
    expect(out).toEqual([
      { event: "agent", data: "a\nb" },
      { event: "message", data: "x" },
    ]);
    expect(p.retry).toBe(500);
  });
});

describe("onboard the projects of the node's machine", () => {
  test("onboard_node_client_calls_the_six_routes", async () => {
    const answers: unknown[] = [
      { ok: true, engines: [{ name: "claude", found: true, version: "2.1.4", path: "/b/claude" }] },
      { ok: true, check: { path: "/p", git: false, kodel: false, pipelines: [] } },
      {
        ok: true,
        project: { id: "app", state: "active" },
        init: { git: true, kodel: true },
        status: "served",
      },
      { ok: true, status: "gone" },
      { ok: true, paused: { by: "laptop", at: 5 } },
      { ok: true },
      {
        ok: true,
        settings: {
          tasks: {
            store: "home",
            sources: [
              { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
            ],
            default_create: "local",
          },
        },
        folder: "~/k",
        tasks_folder: "~/.kodel/checkouts/k/tasks",
        pipelines: { folder: "~/.kodel/checkouts/k/pipelines", in_project: [], on_machine: [] },
        adapters: ["local"],
      },
      {
        ok: true,
        settings: {
          tasks: {
            store: "project",
            sources: [
              { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
            ],
            default_create: "local",
          },
          agents: { max_runs: 1, max_parallel: 8 },
          pipelines: { store: "home" as const, chosen: false },
        },
        folder: "/p",
        tasks_folder: "/p/.kodel/tasks",
        pipelines: { folder: "~/.kodel/checkouts/k/pipelines", in_project: [], on_machine: [] },
        adapters: ["local"],
      },
    ];
    let next = 0;
    const { seen, fetch } = recorder(() => Response.json(answers[next++]));
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "cookie" },
      fetch,
    });
    expect(await client.engines()).toEqual([
      { name: "claude", found: true, version: "2.1.4", path: "/b/claude" },
    ]);
    expect((await client.checkProject("/p")).path).toBe("/p");
    // The add and the remove answer once the node has opened the project, or let it go.
    expect(await client.addProject("/p", "app")).toEqual({
      project: { id: "app", state: "active" },
      init: { git: true, kodel: true },
      status: "served",
    });
    expect(await client.removeProject("my app")).toEqual({ status: "gone" });
    // TASK-ZDXQ: the queue of a project, then the node's; any paired device, a remote one's too.
    expect(await client.pauseQueue(true, "my app")).toEqual({ by: "laptop", at: 5 });
    expect(await client.pauseQueue(false)).toBeUndefined();
    // TASK-SCVH: the settings are read and changed; the answer is the view without `ok`.
    expect((await client.projectSettings("my app")).settings.tasks.store).toBe("home");
    expect(await client.setProjectSettings("my app", { tasks: { store: "project" } })).toEqual({
      settings: {
        tasks: {
          store: "project",
          sources: [
            { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
          ],
          default_create: "local",
        },
        agents: { max_runs: 1, max_parallel: 8 },
        pipelines: { store: "home" as const, chosen: false },
      },
      folder: "/p",
      tasks_folder: "/p/.kodel/tasks",
      pipelines: { folder: "~/.kodel/checkouts/k/pipelines", in_project: [], on_machine: [] },
      adapters: ["local"],
    });
    expect(
      seen.map((s) => [s.init?.method, s.url.replace("http://127.0.0.1:4317", ""), s.init?.body]),
    ).toEqual([
      ["GET", "/v1/engines", undefined],
      ["POST", "/v1/projects/check", JSON.stringify({ path: "/p" })],
      ["POST", "/v1/projects", JSON.stringify({ path: "/p", id: "app" })],
      ["DELETE", "/v1/projects/my%20app", undefined],
      ["POST", "/v1/projects/my%20app/autostart", JSON.stringify({ paused: true })],
      ["POST", "/v1/node/autostart", JSON.stringify({ paused: false })],
      ["GET", "/v1/projects/my%20app/settings", undefined],
      ["POST", "/v1/projects/my%20app/settings", JSON.stringify({ tasks: { store: "project" } })],
    ]);
    // A call with no body says no type: the removal is its address alone.
    expect(headersOf(seen[3]).get("content-type")).toBeNull();
    expect(headersOf(seen[1]).get("content-type")).toBe("application/json");
    // Without `id`, the body has none.
    const bare = recorder(() =>
      Response.json({
        ok: true,
        project: { id: "x", state: "off" },
        init: { git: false, kodel: false },
      }),
    );
    await createNodeClient({
      baseUrl: "http://n",
      auth: { kind: "cookie" },
      fetch: bare.fetch,
    }).addProject("/q");
    expect(bare.seen[0]?.init?.body).toBe(JSON.stringify({ path: "/q" }));
    // A remove with the files: the flag in the query, no body, a longer wait; the answer says what was deleted.
    const files = recorder(() =>
      Response.json({ ok: true, status: "gone", deleted: ["/wt/r_1", "/p"] }),
    );
    expect(
      await createNodeClient({
        baseUrl: "http://n",
        auth: { kind: "cookie" },
        fetch: files.fetch,
      }).removeProject("my app", { files: true }),
    ).toEqual({ status: "gone", deleted: ["/wt/r_1", "/p"] });
    expect([files.seen[0]?.init?.method, files.seen[0]?.url, files.seen[0]?.init?.body]).toEqual([
      "DELETE",
      "http://n/v1/projects/my%20app?files=1",
      undefined,
    ]);
    expect(headersOf(files.seen[0]).get(WAIT_HEADER)).toBe("120000");
    // A refusal is an ApiError with its code, as for every other call.
    const refusing = recorder(
      () =>
        new Response(JSON.stringify({ ok: false, code: "local_only", message: "Only here." }), {
          status: 403,
        }),
    );
    const remote = createNodeClient({
      baseUrl: "http://n",
      auth: { kind: "bearer", token: "kodel_x" },
      fetch: refusing.fetch,
    });
    for (const call of [
      () => remote.engines(),
      () => remote.checkProject("/p"),
      () => remote.addProject("/p"),
      () => remote.removeProject("a"),
      () => remote.projectSettings("a"),
      () => remote.setProjectSettings("a", { tasks: { store: "home" } }),
    ]) {
      const error = await call().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ApiError);
      expect([(error as ApiError).status, (error as ApiError).code]).toEqual([403, "local_only"]);
    }
  });
});

describe("the node itself", () => {
  test("node() reads /v1/node and returns what it says", async () => {
    const node = {
      pid: 7,
      started: 1,
      build: "0.1.0-beta.2+abc",
      url: "http://127.0.0.1:4317",
      mcp: false,
      ask: false,
    };
    const { seen, fetch } = recorder(() => Response.json({ ok: true, node }));
    const client = createNodeClient({
      baseUrl: "http://127.0.0.1:4317",
      auth: { kind: "bearer", token: "t" },
      fetch,
    });
    expect(await client.node()).toEqual(node);
    expect(seen[0]?.url).toBe("http://127.0.0.1:4317/v1/node");
    expect(seen[0]?.init?.method).toBe("GET");
  });

  test("the API version is one constant, and its header is lower case", () => {
    expect(NODE_API_VERSION).toBe("1");
    expect(NODE_API_HEADER).toBe(NODE_API_HEADER.toLowerCase());
  });
});
