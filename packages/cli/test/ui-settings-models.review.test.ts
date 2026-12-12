/**
 * Review 2026-12-11, component ui-workspace-settings: the gaps the review found in the pure models of the settings and
 * the voice (`packages/ui/src`): the check of a project's settings draft and where its pipelines go, the PCM16 audio
 * of a talk and its lines, the voice provider form and what this device keeps, the readiness verdict, the ports, the
 * repositories and the node's update.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type {
  ForwardItemView,
  NodeSelfUpdateView,
  ProjectSettings,
  VoiceProviderView,
  VoiceTalkLine,
  WorkspacePlace,
} from "@kodel-ai/node-client";
import { slotsSummary } from "@kodel-ai/ui/readiness-model";
import { mainRepo, placementWords } from "@kodel-ai/ui/where-model";
import { nodeUpdateText } from "../../ui/src/node-update-model";
import { forwardBy, forwardsOf } from "../../ui/src/ports-model";
import { arrivalText, branchProblem, repositoryNameOf } from "../../ui/src/repositories-model";
import {
  draftOf,
  draftProblem,
  patchOf,
  pipelinesLeft,
  sameDraft,
} from "../../ui/src/settings-model";
import {
  addLine,
  askedQuestions,
  clockText,
  costText,
  costTitle,
  cutLast,
  fromPcm16,
  fromVoice,
  pastLines,
  toolDoing,
  toPcm16,
  type VoiceLine,
} from "../../ui/src/voice-model";
import {
  changed,
  newDraft,
  PANEL_DEFAULT,
  PANEL_MIN,
  PREFS_EVENT,
  readPrefs,
  stateBadge,
  draftOf as voiceDraftOf,
  patchOf as voicePatchOf,
  writePrefs,
} from "../../ui/src/voice-settings-model";

const saved: ProjectSettings = {
  tasks: {
    store: "home",
    sources: [{ kind: "local", name: "local", options: {}, create: "agent", transition: "agent" }],
    default_create: "local",
  },
  agents: { max_runs: 1, max_parallel: 8 },
  pipelines: { store: "project", chosen: true },
};

describe("review_settings the draft of a project's settings", () => {
  test("review_settings_draft_problem_refuses_a_bad_prefix_before_the_limits", () => {
    const draft = draftOf(saved);
    expect(draftProblem(draft)).toBeUndefined();
    // Empty is the adapter's default.
    expect(draftProblem({ ...draft, prefix: "" })).toBeUndefined();
    for (const ok of ["TASK", "AB", "A1", "ABCDEFGHIJ"]) {
      expect(draftProblem({ ...draft, prefix: ok })).toBeUndefined();
    }
    for (const bad of ["A", "task", "1AB", "AB-C", "ABCDEFGHIJK", " TASK", "TA SK"]) {
      expect(draftProblem({ ...draft, prefix: bad })).toContain("2 to 10 capital letters");
    }
    // A bad prefix is said first; with a good one, the limits are checked.
    expect(draftProblem({ ...draft, prefix: "x", maxRuns: "0" })).toContain("prefix");
    expect(draftProblem({ ...draft, maxRuns: "0" })).toContain("1 to 64");
  });

  test("review_settings_a_node_of_an_older_build_gets_the_defaults", () => {
    const old = { tasks: saved.tasks } as ProjectSettings;
    expect(draftOf(old)).toMatchObject({
      max: "",
      maxRuns: "1",
      maxParallel: "8",
      pipelines: "project",
      prefix: "",
    });
    expect(patchOf(old, draftOf(old))).toEqual({});
  });

  test("review_settings_a_new_place_of_the_pipelines_is_sent_with_bring_only_when_asked", () => {
    const draft = draftOf(saved);
    expect(patchOf(saved, { ...draft, pipelines: "home" })).toEqual({
      pipelines: { store: "home", bring: true },
    });
    expect(patchOf(saved, { ...draft, pipelines: "home", bringPipelines: false })).toEqual({
      pipelines: { store: "home" },
    });
    // The box alone is no change of the place.
    expect(patchOf(saved, { ...draft, bringPipelines: false })).toEqual({});
    expect(sameDraft(draft, { ...draft, bringPipelines: false })).toBe(true);
  });

  test("review_settings_an_emptied_prefix_drops_it_from_the_local_source_only", () => {
    const who = { create: "person", transition: "person" } as const;
    const prefixed: ProjectSettings = {
      ...saved,
      tasks: {
        ...saved.tasks,
        sources: [
          { kind: "local", name: "local", prefix: "TASK", options: {}, ...who },
          { kind: "plugin:tracker", name: "t", prefix: "MDA", options: {}, ...who },
        ],
      },
    };
    expect(patchOf(prefixed, { ...draftOf(prefixed), prefix: "" })).toEqual({
      tasks: {
        sources: [
          { kind: "local", name: "local", options: {}, ...who },
          { kind: "plugin:tracker", name: "t", prefix: "MDA", options: {}, ...who },
        ],
      },
    });
  });

  test("review_settings_pipelines_left_behind_and_whether_they_can_be_brought", () => {
    const view = { pipelines: { in_project: ["dev", "fix"], on_machine: [] } };
    expect(pipelinesLeft(view, "project", "home")).toEqual({
      names: ["dev", "fix"],
      canBring: true,
    });
    expect(
      pipelinesLeft({ pipelines: { in_project: ["dev"], on_machine: ["x"] } }, "project", "home"),
    ).toEqual({ names: ["dev"], canBring: false });
    expect(pipelinesLeft(view, "home", "project")).toBeUndefined();
    expect(pipelinesLeft(view, "project", "project")).toBeUndefined();
    expect(pipelinesLeft(view, undefined, "home")).toBeUndefined();
    expect(pipelinesLeft({}, "project", "home")).toBeUndefined();
  });
});

describe("review_voice the audio and the lines of a talk", () => {
  test("review_voice_pcm16_is_little_endian_clamped_and_reads_back", () => {
    const buf = toPcm16(new Float32Array([0, 1, -1, 0.5, 2, -2, Number.NaN]));
    expect(buf.byteLength).toBe(14);
    const view = new DataView(buf);
    const samples = Array.from({ length: 7 }, (_, i) => view.getInt16(i * 2, true));
    expect(samples).toEqual([0, 32767, -32768, 16383, 32767, -32768, 0]);
    // Little-endian: the low byte first.
    expect(Array.from(new Uint8Array(buf, 2, 2))).toEqual([0xff, 0x7f]);
    const back = fromPcm16(buf);
    expect(back).toHaveLength(7);
    expect(back[0]).toBe(0);
    expect(back[2]).toBe(-1);
    expect(back[1]).toBeCloseTo(1, 4);
    expect(back[3]).toBeCloseTo(0.5, 4);
    // A trailing odd byte is no sample.
    expect(fromPcm16(new ArrayBuffer(5))).toHaveLength(2);
    expect(toPcm16(new Float32Array(0)).byteLength).toBe(0);
  });

  test("review_voice_cost_reads_in_cents_or_tenths_and_marks_what_had_no_price", () => {
    expect(costText({ dollars: 0.004, unpriced: [] })).toBe("≈ $0.004");
    expect(costText({ dollars: 0.12, unpriced: [] })).toBe("≈ $0.12");
    expect(costText({ dollars: 0.01, unpriced: [] })).toBe("≈ $0.01");
    expect(costText({ dollars: 0, unpriced: ["gpt-x"] })).toBe("≈ $0.000+");
    expect(costTitle({ dollars: 0, unpriced: ["a", "b"] })).toContain("No price known for a, b.");
    expect(costTitle({ dollars: 0, unpriced: [] })).not.toContain("No price");
  });

  test("review_voice_only_the_answer_being_said_is_cut", () => {
    const voice: VoiceLine = { who: "voice", text: "b", final: false };
    const person: VoiceLine = { who: "person", text: "a", final: true };
    const tool: VoiceLine = { who: "tool", id: "c1", name: "inbox", args: "{}", state: "running" };
    const none: VoiceLine[] = [person];
    expect(cutLast(none)).toBe(none);
    const after = [voice, person];
    expect(cutLast(after)).toBe(after);
    const cut = cutLast([person, voice, tool]);
    expect(cut[1]).toEqual({ ...voice, cut: true });
    expect(cutLast(cut)).toBe(cut);
  });

  test("review_voice_the_talk_keeps_its_last_300_lines", () => {
    let lines: VoiceLine[] = [];
    for (let i = 0; i < 305; i++)
      lines = addLine(lines, { who: "person", text: `${i}`, final: true });
    expect(lines).toHaveLength(300);
    expect(lines[0]).toMatchObject({ text: "5" });
    expect(lines.at(-1)).toMatchObject({ text: "304" });
  });

  test("review_voice_earlier_talks_show_their_length_and_skip_empty_lines", () => {
    const l = (over: Partial<VoiceTalkLine>): VoiceTalkLine => ({
      talk: "t1",
      at: 0,
      kind: "person",
      ...over,
    });
    const out = pastLines([
      l({ kind: "start", at: 1_000 }),
      l({ kind: "person", text: "" }),
      l({ kind: "voice", text: "hi" }),
      l({ kind: "tool" }),
      l({ kind: "tool", name: "inbox", ok: false, ms: 12 }),
      l({ kind: "end", at: 43_600, dollars: 0.02 }),
      l({ talk: "t2", kind: "end", at: 5 }),
    ]);
    expect(out).toEqual([
      { kind: "start", talk: "t1", at: 1_000 },
      { kind: "voice", talk: "t1", text: "hi" },
      { kind: "tool", talk: "t1", name: "inbox", text: "", ok: false, ms: 12 },
      { kind: "end", talk: "t1", at: 43_600, seconds: 43, dollars: 0.02 },
      // An end whose start is not listed says no length.
      { kind: "end", talk: "t2", at: 5 },
    ]);
  });

  test("review_voice_the_questions_it_passed_are_found_in_the_feed_and_nothing_else", () => {
    const past: VoiceTalkLine[] = [
      { talk: "t", at: 0, kind: "tool", name: "ask_manager", text: '{"question":" Q1 "} → yes' },
      { talk: "t", at: 0, kind: "tool", name: "inbox", text: '{"question":"no"}' },
      { talk: "t", at: 0, kind: "tool", name: "ask_manager", text: '{"question":' },
    ];
    const lines: VoiceLine[] = [
      { who: "tool", id: "1", name: "ask_manager", args: '{"question":"Q2"}', state: "done" },
      { who: "tool", id: "2", name: "ask_manager", args: '{"question":"  "}', state: "done" },
      { who: "tool", id: "3", name: "ask_manager", args: '{"question":3}', state: "done" },
    ];
    const asked = askedQuestions(past, lines);
    expect([...asked].sort()).toEqual(["Q1", "Q2"]);
    expect(fromVoice(asked, "  Q1  ")).toBe(true);
    expect(fromVoice(asked, "Q2\n(slow answer test)")).toBe(true);
    expect(fromVoice(asked, "Q2 and more")).toBe(false);
    expect(fromVoice(asked, "Q3")).toBe(false);
  });

  test("review_voice_clock_and_tool_words", () => {
    expect(clockText(42)).toBe("0:42");
    expect(clockText(725)).toBe("12:05");
    expect(clockText(3_729)).toBe("1:02:09");
    expect(clockText(-5)).toBe("0:00");
    expect(clockText(59.9)).toBe("0:59");
    expect(toolDoing("ask_manager")).toBe("Asking the manager…");
    expect(toolDoing("custom")).toBe("Calling custom…");
  });
});

const kept: VoiceProviderView = {
  id: "openai",
  title: "OpenAI",
  enabled: true,
  model: "gpt-realtime",
  voice: "marin",
  limit: 2,
  mic: "far",
  patience: "patient",
  record: false,
  key: { set: true, hint: "abcd" },
  state: "working",
};

describe("review_voice_settings the provider form and what this device keeps", () => {
  test("review_voice_settings_a_new_provider_sends_every_field_and_a_blank_key_never", () => {
    const draft = newDraft("gpt-realtime", "marin");
    expect(voicePatchOf(draft, undefined)).toEqual({
      model: "gpt-realtime",
      voice: "marin",
      language: null,
      limit: 2,
      mic: "far",
      patience: "patient",
      record: false,
    });
    expect(voicePatchOf({ ...draft, key: "   " }, undefined)).not.toHaveProperty("key");
    // The same limit typed another way is no change.
    expect(changed({ ...voiceDraftOf(kept), limit: " 2.0 " }, kept)).toBe(false);
    expect(voicePatchOf({ ...voiceDraftOf(kept), record: true, mic: "near" }, kept)).toEqual({
      record: true,
      mic: "near",
    });
  });

  test("review_voice_settings_every_state_has_a_badge", () => {
    expect(stateBadge("working")).toEqual({ text: "Working", tone: "done" });
    expect(stateBadge("key_refused")).toEqual({ text: "Key refused", tone: "fail" });
    expect(stateBadge("needs_key").tone).toBe("wait");
    expect(stateBadge("unreachable").tone).toBe("wait");
    expect(stateBadge("off").tone).toBe("off");
  });

  describe("review_voice_prefs", () => {
    const g = globalThis as {
      localStorage?: unknown;
      dispatchEvent?: unknown;
    };
    const saved = { localStorage: g.localStorage, dispatchEvent: g.dispatchEvent };
    let store: Map<string, string>;
    let events: string[];
    let broken: boolean;

    beforeEach(() => {
      store = new Map();
      events = [];
      broken = false;
      g.localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          if (broken) throw new Error("quota");
          store.set(k, v);
        },
      };
      g.dispatchEvent = (e: Event) => {
        events.push(e.type);
        return true;
      };
    });
    afterEach(() => {
      g.localStorage = saved.localStorage;
      g.dispatchEvent = saved.dispatchEvent;
    });

    test("review_voice_prefs_read_defaults_from_nothing_or_garbage", () => {
      const defaults = { hidden: false, height: PANEL_DEFAULT, collapsed: false };
      expect(readPrefs()).toEqual(defaults);
      store.set("kodel.voice", "{not json");
      expect(readPrefs()).toEqual(defaults);
      store.set("kodel.voice", JSON.stringify({ hidden: "yes", height: PANEL_MIN - 1 }));
      expect(readPrefs()).toEqual(defaults);
      store.set("kodel.voice", JSON.stringify({ hidden: true, height: 300, collapsed: true }));
      expect(readPrefs()).toEqual({ hidden: true, height: 300, collapsed: true });
    });

    test("review_voice_prefs_write_merges_tells_the_page_and_survives_a_full_store", () => {
      expect(writePrefs({ hidden: true })).toEqual({
        hidden: true,
        height: PANEL_DEFAULT,
        collapsed: false,
      });
      expect(writePrefs({ height: 400 })).toMatchObject({ hidden: true, height: 400 });
      expect(readPrefs()).toMatchObject({ hidden: true, height: 400 });
      expect(events).toEqual([PREFS_EVENT, PREFS_EVENT]);
      broken = true;
      expect(writePrefs({ collapsed: true })).toMatchObject({ collapsed: true });
      expect(events).toHaveLength(3);
      expect(readPrefs().collapsed).toBe(false);
    });
  });
});

describe("review_misc the readiness, ports, repositories, update and where", () => {
  test("review_readiness_a_group_not_answered_is_never_ready", () => {
    const bad = {
      title: "app",
      items: [{ id: "repo:app", label: "git", state: "problem" as const }],
    };
    const ok = { title: "eng", items: [{ id: "git", label: "git", state: "ok" as const }] };
    expect(slotsSummary([])).toBeUndefined();
    expect(
      slotsSummary([
        { key: "app", title: "app", state: "done", group: bad },
        { key: "b", title: "b", state: "failed", message: "x" },
      ]),
    ).toEqual({ ready: false, text: "1 problem to fix · 1 not answered" });
    expect(
      slotsSummary([
        { key: "eng", title: "eng", state: "done", group: ok },
        { key: "b", title: "b", state: "failed", message: "x" },
      ])?.ready,
    ).toBe(false);
    // Still checking wins over a failure.
    expect(
      slotsSummary([
        { key: "a", title: "a", state: "checking", from: 0 },
        { key: "b", title: "b", state: "failed", message: "x" },
      ]),
    ).toEqual({ ready: false, text: "Checking · 1 of 2 in" });
  });

  test("review_ports_no_workspace_shows_no_port_and_who_opened_it", () => {
    const f: ForwardItemView = {
      id: "a".repeat(32),
      workspace: "w1",
      port: 5173,
      visibility: "owner",
      status: "open",
      created_via: "agent",
      created_at: 1,
    };
    expect(forwardsOf([f], undefined)).toEqual([]);
    expect(forwardsOf([f], "w2")).toEqual([]);
    // Its own workspace lists it, open ones first, a closed one never.
    const dead: ForwardItemView = { ...f, id: "b".repeat(32), status: "dead" };
    const closed: ForwardItemView = { ...f, id: "c".repeat(32), status: "closed" };
    expect(forwardsOf([dead, closed, f], "w1").map((x) => x.id)).toEqual([f.id, dead.id]);
    expect(forwardBy(f)).toBe("opened by the agent");
    expect(forwardBy({ ...f, created_via: "person" } as ForwardItemView)).toBe("opened by you");
  });

  test("review_repositories_names_and_branches_from_odd_input", () => {
    expect(repositoryNameOf("git@github.com:org/My.Repo.git")).toBe("my-repo");
    expect(repositoryNameOf("https://x.org/a/b.git/?ref=1#top")).toBe("b");
    expect(repositoryNameOf("  https://x.org/a/__web__//  ")).toBe("web__");
    expect(repositoryNameOf("")).toBe("");
    expect(repositoryNameOf(`https://x.org/${"a".repeat(80)}`)).toHaveLength(63);
    expect(branchProblem("  ")).toContain("Name the branch");
    expect(branchProblem("-main")).toBeDefined();
    expect(branchProblem("a..b")).toBeDefined();
    expect(branchProblem("feature/x-1.2")).toBeUndefined();
    expect(branchProblem("a".repeat(201))).toBeDefined();
    expect(arrivalText({ name: "api", lazy: true, add: "agent" })).toBe(
      "A new workspace has no api/ at first. When one lacks it, the run's agent adds it on its own.",
    );
    expect(arrivalText({ name: "api" })).toContain("Every new workspace gets api/.");
    expect(arrivalText({ name: "api" })).toContain("asks you");
  });

  test("review_node_update_without_a_release_or_when_unable_offers_no_action", () => {
    const base: NodeSelfUpdateView = {
      channel: "beta",
      current: "0.1.0",
      available: false,
      checked_at: 1,
    };
    expect(nodeUpdateText(base)).toEqual({
      line: "This node runs kodel 0.1.0 and follows the beta channel. npm names no version there.",
    });
    const unable = nodeUpdateText({
      ...base,
      latest: "0.2.0",
      available: true,
      unavailable: "no write access",
    });
    expect(unable.action).toBeUndefined();
    expect(unable.line).toContain("0.2.0 is out.");
    // A release in place wins over everything else the node says.
    expect(
      nodeUpdateText({ ...base, latest: "0.2.0", available: true, installed: "0.2.0" }).action,
    ).toBeUndefined();
  });

  test("review_where_the_kind_of_a_working_copy_and_its_main_repository", () => {
    const place = (over: Partial<WorkspacePlace>): WorkspacePlace => ({
      id: "run:r1",
      kind: "run",
      machine: { kind: "worktree", host: "h" },
      root: "/w",
      repos: [],
      capabilities: { files: false, git: false, terminal: false },
      ...over,
    });
    expect(placementWords(place({}))).toBe("git worktree");
    expect(placementWords(place({ kind: "main", machine: { kind: "checkout", host: "h" } }))).toBe(
      "the project's checkout",
    );
    expect(placementWords(place({ machine: { kind: "checkout", host: "h" } }))).toBe(
      "the project's checkout itself",
    );
    expect(placementWords(place({ machine: { kind: "folder", host: "h" } }))).toBe(
      "a folder outside git",
    );
    expect(mainRepo(place({}))).toBeUndefined();
    const repos = [{ path: "api" }, { path: "" }] as WorkspacePlace["repos"];
    expect(mainRepo(place({ repos }))?.path).toBe("");
    expect(mainRepo(place({ repos: [{ path: "api" }] as WorkspacePlace["repos"] }))?.path).toBe(
      "api",
    );
  });
});
