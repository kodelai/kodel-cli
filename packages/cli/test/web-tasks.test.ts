/**
 * Tasks in the web UI (T-44): read as the terminal reads them; what a task says is redacted before it
 * leaves the machine; a comment and a new task are cleaned the way the terminal's form cleans them.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CardSlot, NewTaskInput } from "../src/tui/tasks-load";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebResponse } from "../src/web/handler";
import { at, sourceOf } from "./web-source";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-tasks-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

async function paired(api: WebApi, audit: (line: string) => void = () => undefined) {
  const devices = new DeviceStore(join(dir, "web"));
  const web = createHandler({
    source: sourceOf([{ api }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit,
  });
  const { code } = await devices.createPairing();
  const answer = await web.handle({
    method: "POST",
    path: "/v1/pair",
    query: new URLSearchParams(),
    headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
    body: JSON.stringify({ code, name: "phone" }),
    ip: "127.0.0.1",
  });
  const cookie = (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
  const call = (method: string, path: string, body?: unknown): Promise<WebResponse> =>
    web.handle({
      method,
      path: at(api.project, path),
      query: new URLSearchParams(),
      headers: {
        host: HOST,
        origin: `http://${HOST}`,
        cookie,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? "" : JSON.stringify(body),
      ip: "127.0.0.1",
    });
  return call;
}

const json = (r: WebResponse) => JSON.parse(String(r.body));

describe("tasks", () => {
  test("t44_tasks_read_as_the_terminal_reads_them", async () => {
    const call = await paired(await demoApi(Date.now()));
    const list = json(await call("GET", "/tasks"));
    expect(list.tasks.status).toBe("ready");
    const key = list.tasks.rows[0].key as string;
    const card = json(await call("GET", `/tasks/${key}`));
    expect(card.task).toMatchObject({ status: "ready", card: { key } });
    expect((await call("GET", "/tasks/..%2Fetc")).status).toBe(400);
  });

  test("t44_what_a_task_says_is_redacted", async () => {
    const secret = `AKIA${"C".repeat(16)}`;
    const card: CardSlot = {
      status: "ready",
      card: {
        key: "T-1",
        title: `title ${secret}`,
        state: "todo",
        status: "todo",
        runs: [],
        body: `body ${secret}`,
        comments: [{ text: `note ${secret}`, at: "2026-11-22T10:00:00Z" }],
        subtasks: [{ key: "T-2", title: `kid ${secret}` }],
      },
    };
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      task: async () => card,
    };
    const call = await paired(api);
    const answer = await call("GET", "/tasks/T-1");
    expect(String(answer.body)).not.toContain(secret);
  });

  test("t44_task_comment_and_new_task_are_cleaned", async () => {
    const comments: string[] = [];
    const made: NewTaskInput[] = [];
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      addTaskComment: async (_key, text) => {
        comments.push(text);
      },
      createTask: async (input) => {
        made.push(input);
        return { key: "T-9" };
      },
    };
    const call = await paired(api);
    expect((await call("POST", "/tasks/T-1/comments", { text: "a\u0007b\nc" })).status).toBe(200);
    expect(comments).toEqual(["ab\nc"]);
    expect((await call("POST", "/tasks/T-1/comments", { text: "  \u0001 " })).status).toBe(400);
    const created = json(
      await call("POST", "/tasks", { title: "Fix\nit", body: "  ", priority: "high" }),
    );
    expect(created.key).toBe("T-9");
    expect(made).toEqual([{ title: "Fix it", priority: "high" }]);
    expect((await call("POST", "/tasks", { title: "x", priority: "urgent" })).status).toBe(400);
  });

  test("t44_a_server_without_a_task_reader_says_so", async () => {
    const api: WebApi = { ...(await demoApi(Date.now())) };
    delete api.tasks;
    delete api.task;
    const call = await paired(api);
    // TASK-SCVH: tasks are always on, so `/me` has no switch for them; only a partial API has no reader.
    expect(json(await call("GET", "/me")).canTasks).toBeUndefined();
    expect((await call("GET", "/tasks")).status).toBe(404);
  });
});

describe("task_h9st publishing a task from the page", () => {
  test("task_h9st_the_page_publishes_through_the_node_and_the_answer_is_redacted", async () => {
    const secret = `AKIA${"D".repeat(16)}`;
    const asked: [string, string][] = [];
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      publishTask: async (key, to) => {
        asked.push([key, to]);
        if (to === "off") throw new Error("nobody through kodel may create tasks there");
        return {
          key: "MEM-1",
          runs: ["r_000000000_abcd"],
          left: [`parent ${secret}`],
          problems: [],
        };
      },
    };
    const call = await paired(api);
    expect(json(await call("GET", "/me")).canPublishTask).toBe(true);
    const answer = await call("POST", "/tasks/KDL-AB2C/publish", { to: "tracker" });
    expect(answer.status).toBe(200);
    expect(json(answer).published).toMatchObject({ key: "MEM-1", runs: ["r_000000000_abcd"] });
    expect(String(answer.body)).not.toContain(secret);
    expect(asked).toEqual([["KDL-AB2C", "tracker"]]);
    // A refusal of the service is the page's message, not a crash.
    const refused = await call("POST", "/tasks/KDL-AB2C/publish", { to: "off" });
    expect(refused.status).toBe(409);
    expect(json(refused).message).toContain("nobody through kodel");
    // A source name is a name.
    expect((await call("POST", "/tasks/KDL-AB2C/publish", { to: "../x" })).status).toBe(400);
    expect((await call("POST", "/tasks/KDL-AB2C/publish", {})).status).toBe(400);
  });

  test("task_h9st_a_server_that_writes_nothing_has_no_publish", async () => {
    const api: WebApi = { ...(await demoApi(Date.now())) };
    delete api.publishTask;
    const call = await paired(api);
    expect(json(await call("GET", "/me")).canPublishTask).toBe(false);
    expect((await call("POST", "/tasks/KDL-AB2C/publish", { to: "tracker" })).status).toBe(403);
  });
});

describe("approving a task from the window", () => {
  test("e2e_left_8_the_person_approves_the_version_shown_and_it_is_audited", async () => {
    const asked: [string, string][] = [];
    const lines: string[] = [];
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      approveTask: async (key, seen) => {
        asked.push([key, seen]);
        if (seen !== "2026-12-07T10:00:00.000Z")
          throw new Error(`${key} changed while you were reading; look again`);
      },
    };
    const call = await paired(api, (line) => lines.push(line));
    expect(json(await call("GET", "/me")).canApproveTask).toBe(true);
    const answer = await call("POST", "/tasks/KDL-AB2C/approve", {
      seen: "2026-12-07T10:00:00.000Z",
    });
    expect(answer.status).toBe(200);
    expect(asked).toEqual([["KDL-AB2C", "2026-12-07T10:00:00.000Z"]]);
    expect(lines.some((l) => /approved task KDL-AB2C$/.test(l))).toBe(true);
    // A task changed since it was shown is refused, and that is audited too.
    const stale = await call("POST", "/tasks/KDL-AB2C/approve", {
      seen: "2026-12-07T09:00:00.000Z",
    });
    expect(stale.status).toBe(409);
    expect(json(stale).message).toContain("changed while you were reading");
    expect(lines.some((l) => /tried to approve task KDL-AB2C: refused$/.test(l))).toBe(true);
    // No version, no approval.
    expect((await call("POST", "/tasks/KDL-AB2C/approve", {})).status).toBe(400);
  });

  test("e2e_left_8_a_server_that_writes_nothing_approves_nothing_and_no_agent_tool_does", async () => {
    const api: WebApi = { ...(await demoApi(Date.now())) };
    delete api.approveTask;
    const call = await paired(api);
    expect(json(await call("GET", "/me")).canApproveTask).toBe(false);
    expect((await call("POST", "/tasks/KDL-AB2C/approve", { seen: "x" })).status).toBe(403);
    // The approval is the person's: no tool of the agents' MCP servers is one.
    const tools = await Bun.file(
      new URL("../../pipeline-core/src/mcp/task-tools.ts", import.meta.url),
    ).text();
    expect([...tools.matchAll(/name: "(task_[a-z_]+)"/g)].map((m) => m[1])).not.toContain(
      "task_approve",
    );
    expect(tools).not.toMatch(/\.approve\(/);
  });
});

describe("the node's approval reaches the task service", () => {
  test("e2e_left_8_the_approver_calls_approve_with_the_version_shown", async () => {
    const { openTasksForTui, tuiTaskOptions } = await import("../src/tui/tasks-open");
    const calls: { key: string; seen: string }[] = [];
    const handle = await openTasksForTui("/nowhere", async () => ({
      service: {
        list: async () => ({ ok: true }),
        get: async () => ({ ok: true }),
        update: async () => ({ ok: true }),
        create: async () => ({ ok: true }),
        approve: async (input: { key: string; seen: string }) => {
          calls.push(input);
          return input.seen === "v1"
            ? { ok: true }
            : {
                ok: false,
                code: "TASK_TRANSITION_REFUSED",
                message: "changed while you were reading",
              };
        },
      },
    }));
    const options = tuiTaskOptions(handle);
    await options.approveTask?.("T-3", "v1");
    await expect(options.approveTask?.("T-3", "v0") ?? Promise.resolve()).rejects.toThrow();
    expect(calls).toEqual([
      { key: "T-3", seen: "v1" },
      { key: "T-3", seen: "v0" },
    ]);
    // The demo approves nothing.
    expect(tuiTaskOptions("demo").approveTask).toBeUndefined();
  });
});
