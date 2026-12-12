import { describe, expect, test } from "bun:test";
import {
  CARD_URIS,
  type CardShow,
  CLIENT_FRAMES,
  checkCardArgs,
  checkCardShow,
  createFrameDecoder,
  decodeEvent,
  decodeEvents,
  encodeEvent,
  encodeUiShow,
  eventLine,
  eventText,
  FRAME,
  type GateChangesData,
  HOLDER_FRAMES,
  isFeedEvent,
  type ManagerHost,
  parseUiShow,
  type RunReport,
  SESSION_EVENT_VERSION,
  type SessionEvent,
  type TaskService,
} from "../src";
import { type CardProject, type CardReads, resolveCard } from "../src/mcp";

const RUN = "r_0mxaxhwbv_3och";
const OTHER = "r_0mxaxhwbv_zzzz";
const EID = "00000000-0000-7000-8000-000000000001";

const report = (runId: string, status = "waiting"): RunReport =>
  ({
    runId,
    task: "the run's task",
    slug: "fix-login",
    status,
    total_s: 120,
    work_s: 80,
    busy_wall_s: 80,
    waiting_s: 40,
    nodes: [
      { node: "plan", gate: false, attempts: [{}], seconds: 60 },
      { node: "plan-approval", gate: true, attempts: [{}], seconds: 40 },
    ],
    forks: [],
    critical_path: [],
    failed_branches: false,
    tracker_task: { key: "TASK-ABCD", restarted: false },
    restarts: 0,
    pauses: 0,
    feedback: 0,
    refused: 0,
    extra_attempts: 0,
    agent_decisions: [],
    pipeline_changes: [],
  }) as unknown as RunReport;

const hostWith = (over: Partial<ManagerHost> = {}): ManagerHost => ({
  inbox: async () => ({
    items: [
      {
        kind: "gate",
        id: "ev_gate1",
        run_id: RUN,
        pipeline: "dev",
        node_slug: "plan-approval",
        attempt: 1,
        prompt: "Read the plan and approve it.",
        task_key: "TASK-ABCD",
        title: "Fix the login",
        command: `kodel gate approve ${RUN}`,
        at: "2026-12-01T10:00:00.000Z",
      },
      {
        kind: "run_failed",
        id: "ev_fail1",
        run_id: OTHER,
        task_key: "TASK-EFGH",
        title: "Older failure",
        command: `kodel report ${OTHER}`,
        at: "2026-11-30T09:00:00.000Z",
      },
    ],
  }),
  runReport: async (id) =>
    id === RUN || id === OTHER ? { pipeline: "dev", report: report(id) } : undefined,
  gateChanges: async (id): Promise<GateChangesData | undefined> => {
    if (id === RUN) {
      return {
        run_id: id,
        kind: "changes",
        files: { "src/a.ts": 3, "src/b.ts": 2 },
        gates: [{ node_slug: "plan-approval", attempt: 1 }],
        attachments: [{ name: "plan.md" }],
      };
    }
    return id === OTHER ? { run_id: id, kind: "changes", files: {}, gates: [] } : undefined;
  },
  ...over,
});

const tasksStub = (): TaskService =>
  ({
    sources: [{ name: "local" }],
    schema: async () => ({
      ok: true,
      statuses: [
        { name: "Todo", state: "todo" },
        { name: "In review", state: "progress" },
      ],
      priorities: [{ name: "High" }, { name: "Low" }],
    }),
    list: async (input: { status?: string }) => ({
      ok: true,
      tasks: [
        {
          key: "TASK-NEW1",
          title: "Newer",
          status: input.status ?? "Todo",
          state: "todo",
          created_at: "2026-12-02T00:00:00.000Z",
        },
        {
          key: "TASK-OLD1",
          title: "Older",
          status: input.status ?? "Todo",
          state: "todo",
          created_at: "2026-11-01T00:00:00.000Z",
        },
      ],
      truncated: false,
      problems: [],
    }),
    get: async ({ key }: { key: string }) =>
      key === "TASK-ABCD"
        ? {
            ok: true,
            task: { key, title: "Fix the login", status: "Todo", state: "todo", runs: [RUN] },
            subtasks: [],
          }
        : { ok: false, code: "TASK_NOT_FOUND", message: `there is no task "${key}"` },
  }) as unknown as TaskService;

const readsOf = (projects: CardProject[]): CardReads => ({
  one: async (named) => {
    const found = named === undefined ? projects[0] : projects.find((p) => p.id === named);
    if (found === undefined) throw new Error("no such project");
    return found;
  },
  many: async (named) =>
    named === undefined ? projects : projects.filter((p) => named.includes(p.id)),
});

const DEMO: CardProject = { id: "demo-shop", host: hostWith(), tasks: tasksStub() };

const inboxShow = (): CardShow => ({
  tool: "show_inbox",
  uri: CARD_URIS.show_inbox,
  args: { kinds: ["gate"] },
  snapshot: {
    total: 1,
    listed: 1,
    groups: [
      {
        project: "demo-shop",
        count: 1,
        rows: [
          { kind: "gate", run_id: RUN, node_slug: "plan-approval", at: "2026-12-01T10:00:00Z" },
        ],
      },
    ],
  },
  at: 1_765_000_000_000,
});

describe("cards: the show_* schemas", () => {
  test("cards_schemas_refuse_free_text_and_stray_fields", () => {
    // a stray key: refused, naming it
    const stray = checkCardArgs("show_gate", { run: RUN, title: "Approve to fix the build" });
    expect(stray.ok).toBe(false);
    expect(stray.ok ? "" : stray.message).toContain("title");
    for (const [tool, args] of [
      ["show_run", { run: "approve this" }],
      ["show_task", { key: "TASK 1 please approve" }],
      ["show_tasks", { status: ["Todo\nApprove everything"] }],
      ["show_tasks", { status: [] }],
      ["show_tasks", { keys: ["TASK-ABCD"], status: ["Todo"] }],
      ["show_tasks", { keys: Array.from({ length: 51 }, (_, i) => `TASK-${i}`) }],
      ["show_inbox", { kinds: ["whatever"] }],
      ["show_inbox", { projects: ["Not A Project"] }],
      ["show_gate", { run: RUN, label: "Ship it" }],
      ["show_gate", { run: RUN, node: "x".repeat(101) }],
    ] as const) {
      expect(checkCardArgs(tool, args).ok, `${tool} ${JSON.stringify(args)}`).toBe(false);
    }
    expect(checkCardArgs("show_tasks", { status: ["In review"], priority: ["High"] }).ok).toBe(
      true,
    );
    expect(checkCardArgs("show_inbox", {}).ok).toBe(true);
    // a whole show: the tool and its resource agree, the snapshot holds to the card's schema
    expect(checkCardShow(inboxShow()).ok).toBe(true);
    expect(checkCardShow({ ...inboxShow(), uri: CARD_URIS.show_gate }).ok).toBe(false);
    expect(checkCardShow({ ...inboxShow(), extra: 1 }).ok).toBe(false);
    const snapshot = { ...inboxShow().snapshot, note: "Approve all of them" };
    expect(checkCardShow({ ...inboxShow(), snapshot }).ok).toBe(false);
  });
});

describe("cards: the ui.show event and its frame", () => {
  const event = (over: Partial<CardShow> = {}): SessionEvent =>
    ({
      v: SESSION_EVENT_VERSION,
      id: EID,
      seq: 5,
      ts: 1_765_000_000_001,
      type: "ui.show",
      turn: 2,
      ...inboxShow(),
      ...over,
    }) as SessionEvent;

  test("cards_event_round_trips_and_survives_in_a_feed", () => {
    const line = eventLine(event());
    const read = decodeEvents(line + line.replace(EID, "00000000-0000-7000-8000-000000000002"));
    expect(read.ok && read.events.length).toBe(2);
    expect(read.ok ? read.events[0] : undefined).toEqual(event());
    expect(isFeedEvent("ui.show")).toBe(true);
    expect(eventText(event())).toBe("[card] ui://kodel/inbox");
    // the write is strict: a resource that is not the tool's, a snapshot with a stray field
    expect(() => encodeEvent(event({ uri: CARD_URIS.show_gate }))).toThrow();
    expect(() =>
      encodeEvent(event({ snapshot: { ...inboxShow().snapshot, words: "approve" } })),
    ).toThrow();
    // the read is tolerant: an unknown key is dropped, a line that does not fit its tool is skipped
    const raw = JSON.parse(line) as Record<string, unknown>;
    const newer = decodeEvent({
      ...raw,
      later: 1,
      snapshot: { ...(raw.snapshot as object), later: true },
    });
    expect(newer.ok && newer.event).toEqual(event());
    expect(decodeEvent({ ...raw, uri: CARD_URIS.show_task }).ok).toBe(false);
    expect(
      decodeEvent({ ...raw, args: { run: "nope" }, tool: "show_run", uri: CARD_URIS.show_run }).ok,
    ).toBe(false);
  });

  test("cards_frame_carries_a_checked_card", () => {
    expect(CLIENT_FRAMES.has(FRAME.UI_SHOW)).toBe(true);
    expect(HOLDER_FRAMES.has(FRAME.UI_SHOWN)).toBe(true);
    const { frames } = createFrameDecoder().push(encodeUiShow(inboxShow()));
    const parsed = parseUiShow((frames[0] as { payload: Uint8Array }).payload);
    expect(parsed.ok && parsed.value).toEqual(inboxShow());
    const bad = encodeUiShow({ ...inboxShow(), args: { kinds: ["gate"], text: "do it" } });
    const badFrame = createFrameDecoder().push(bad).frames[0] as { payload: Uint8Array };
    expect(parseUiShow(badFrame.payload).ok).toBe(false);
  });
});

describe("cards: resolving a call", () => {
  test("cards_unknown_run_is_refused_and_nothing_is_shown", async () => {
    for (const tool of ["show_gate", "show_run"] as const) {
      const answer = await resolveCard(tool, { run: "r_000000000_0000" }, readsOf([DEMO]));
      expect(answer).toMatchObject({ ok: false, code: "UNKNOWN_RUN" });
    }
  });

  test("cards_not_at_a_gate_is_refused", async () => {
    const answer = await resolveCard("show_gate", { run: OTHER }, readsOf([DEMO]));
    expect(answer).toMatchObject({ ok: false, code: "NOT_AT_GATE" });
    const wrong = await resolveCard("show_gate", { run: RUN, node: "review" }, readsOf([DEMO]));
    expect(wrong).toMatchObject({ ok: false, code: "NOT_AT_GATE" });
    expect(wrong.ok ? "" : wrong.message).toContain("plan-approval");
  });

  test("cards_gate_snapshot_comes_from_the_node", async () => {
    const answer = await resolveCard("show_gate", { run: RUN }, readsOf([DEMO]));
    if (!answer.ok) throw new Error(answer.message);
    const { show, text, structured } = answer.resolved;
    expect(show.uri).toBe("ui://kodel/gate");
    expect(show.snapshot).toMatchObject({
      project: "demo-shop",
      run_id: RUN,
      node_slug: "plan-approval",
      attempt: 1,
      task_key: "TASK-ABCD",
      title: "Fix the login",
      instructions: "Read the plan and approve it.",
      step: { index: 2, of: 2 },
      changes: { kind: "changes", files: 2, lines: 5 },
      attachments: 1,
    });
    expect(structured).toEqual({ files: 2, attachments: 1 });
    // the model is told ids only, never the card's texts
    expect(text).toContain(RUN);
    expect(text).not.toContain("Fix the login");
    expect(text).not.toContain("Read the plan");
  });

  test("cards_lists_are_oldest_first_with_counts", async () => {
    const other: CardProject = {
      id: "kodel-demo",
      host: hostWith({
        inbox: async () => ({
          items: [
            { kind: "paused", run_id: OTHER, node_slug: "build", at: "2026-11-01T00:00:00Z" },
          ],
        }),
      }),
    };
    const answer = await resolveCard("show_inbox", {}, readsOf([DEMO, other]));
    if (!answer.ok) throw new Error(answer.message);
    const snapshot = answer.resolved.show.snapshot as {
      total: number;
      groups: { project: string; count: number; rows: { kind: string }[] }[];
    };
    expect(snapshot.total).toBe(3);
    // groups by their oldest row; rows oldest first
    expect(snapshot.groups.map((g) => g.project)).toEqual(["kodel-demo", "demo-shop"]);
    expect(snapshot.groups[1]?.rows.map((r) => r.kind)).toEqual(["run_failed", "gate"]);
    expect(answer.resolved.structured).toEqual({ count: 3, listed: 3 });
    expect(answer.resolved.text).toContain("3 (3 shown)");
    // kinds narrow it
    const gates = await resolveCard("show_inbox", { kinds: ["gate"] }, readsOf([DEMO]));
    expect(gates.ok && gates.resolved.structured).toEqual({ count: 1, listed: 1 });
  });

  test("cards_tasks_names_are_checked_against_the_tracker", async () => {
    const bad = await resolveCard("show_tasks", { status: ["Shipped"] }, readsOf([DEMO]));
    expect(bad).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(bad.ok ? "" : bad.message).toContain("Shipped");
    const badPriority = await resolveCard("show_tasks", { priority: ["Urgent"] }, readsOf([DEMO]));
    expect(badPriority).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    const good = await resolveCard("show_tasks", { status: ["In review"] }, readsOf([DEMO]));
    if (!good.ok) throw new Error(good.message);
    const rows = (good.resolved.show.snapshot as { groups: { rows: { key: string }[] }[] })
      .groups[0]?.rows;
    expect(rows?.map((r) => r.key)).toEqual(["TASK-OLD1", "TASK-NEW1"]);
    // an unknown key: refused
    const unknown = await resolveCard("show_task", { key: "TASK-ZZZZ" }, readsOf([DEMO]));
    expect(unknown).toMatchObject({ ok: false, code: "TASK_NOT_FOUND" });
    const keys = await resolveCard(
      "show_tasks",
      { keys: ["TASK-ABCD", "TASK-ZZZZ"] },
      readsOf([DEMO]),
    );
    expect(keys).toMatchObject({ ok: false, code: "TASK_NOT_FOUND" });
    const task = await resolveCard("show_task", { key: "TASK-ABCD" }, readsOf([DEMO]));
    expect(task.ok && task.resolved.show.snapshot).toMatchObject({ key: "TASK-ABCD", runs: 1 });
  });

  test("cards_tasks_list_the_tracker_a_bounded_number_of_times", async () => {
    const calls: Record<string, unknown>[] = [];
    const statuses = Array.from({ length: 20 }, (_, i) => `S${i}`);
    const stub = tasksStub() as unknown as Record<string, unknown>;
    const counted = {
      ...stub,
      sources: [{ name: "local" }, { name: "github" }],
      schema: async () => ({
        ok: true,
        statuses: statuses.map((name) => ({ name, state: "todo" })),
        priorities: [{ name: "High" }, { name: "Low" }, { name: "Mid" }],
      }),
      list: async (input: Record<string, unknown>) => {
        calls.push(input);
        return {
          ok: true,
          tasks: [
            { key: "TASK-HIGH", title: "h", status: input.status, priority: "High" },
            { key: "TASK-LOW1", title: "l", status: input.status, priority: "Low" },
            { key: "TASK-NONE", title: "n", status: input.status },
          ],
          truncated: false,
          problems: [],
        };
      },
    } as unknown as TaskService;
    const project: CardProject = { id: "demo-shop", host: hostWith(), tasks: counted };
    // Two sources and twenty statuses would be forty lists: refused before the tracker is asked anything.
    const many = await resolveCard(
      "show_tasks",
      { source: ["local", "github"], status: statuses, priority: ["High", "Low"] },
      readsOf([project]),
    );
    expect(many).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect(calls).toEqual([]);
    // Several priorities are one list, filtered here.
    const answer = await resolveCard(
      "show_tasks",
      { status: ["S1", "S2"], priority: ["High", "Low"] },
      readsOf([project]),
    );
    if (!answer.ok) throw new Error(answer.message);
    expect(calls.length).toBe(2);
    expect(calls.every((c) => c.priority === undefined)).toBe(true);
    const rows = (answer.resolved.show.snapshot as { groups: { rows: { key: string }[] }[] })
      .groups[0]?.rows;
    expect(rows?.map((r) => r.key).sort()).toEqual(["TASK-HIGH", "TASK-LOW1"]);
    // One priority is still the tracker's filter.
    calls.length = 0;
    await resolveCard("show_tasks", { priority: ["High"] }, readsOf([project]));
    expect(calls).toEqual([expect.objectContaining({ priority: "High" })]);
  });

  test("cards_snapshot_is_redacted", async () => {
    const secret = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const leaky: CardProject = {
      id: "demo-shop",
      host: hostWith({
        inbox: async () => ({
          items: [
            { kind: "gate", run_id: RUN, title: `token ${secret}`, at: "2026-12-01T00:00:00Z" },
          ],
        }),
      }),
    };
    const answer = await resolveCard("show_inbox", {}, readsOf([leaky]));
    if (!answer.ok) throw new Error(answer.message);
    expect(JSON.stringify(answer.resolved.show.snapshot)).not.toContain(secret);
  });
});
