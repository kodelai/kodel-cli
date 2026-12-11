/**
 * Review 2026-12-11: the session of one pipeline the page has open (`packages/ui/src/pipeline-session.ts`): the draft,
 * the engine's reading of it, a slower answer to an older text, a node that drops, and the page's storage.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type {
  NodeClient,
  PipelineCheckView,
  PipelineEdit,
  PipelineSpecView,
  PipelineView,
} from "@kodel-ai/node-client";
import {
  changeDraft,
  draftChanged,
  draftOf,
  dropDraft,
  loadPipeline,
  REDACTED_EDIT,
  sessionOf,
  startDraft,
  updateSession,
} from "../../ui/src/pipeline-session";

class MemoryStorage {
  readonly items = new Map<string, string>();
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
}

const storage = new MemoryStorage();
const holder = globalThis as { localStorage?: unknown };
const before = holder.localStorage;
beforeAll(() => {
  holder.localStorage = storage;
});
afterAll(() => {
  if (before === undefined) delete holder.localStorage;
  else holder.localStorage = before;
});

let counter = 0;
/** Sessions live in a module map for the page's life: each test takes a project of its own. */
const freshProject = () => `review-proj-${++counter}`;

const spec = (name: string, slugs: string[]): PipelineSpecView => ({
  name,
  version: "1",
  entry: slugs[0] ?? "a",
  nodes: slugs.map((slug) => ({
    slug,
    kind: "agent",
    params: {},
    checks: [],
    max_attempts: 3,
    max_consecutive_failures: 3,
    on_fail: "failed",
    emits: { success: [], failure: [] },
  })),
  edges: [],
});

const view = (name: string, yaml: string, slugs = ["a"]): PipelineView => ({
  name,
  file: `.kodel/pipelines/${name}.yaml`,
  hash: `hash-of-${yaml.length}`,
  yaml,
  spec: spec(name, slugs),
  place: { store: "project", chosen: true, folder: ".kodel/pipelines" },
  versions: [],
  going: 0,
  stats: { runs: 0, completed: 0, median_s: 0, nodes: [] },
  proposal: false,
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface CheckCall {
  yaml: string;
  base: string | undefined;
  edits: PipelineEdit[] | undefined;
  project: string | undefined;
  answer: Deferred<PipelineCheckView>;
}

/** The node's transport: every check waits until the test answers it, in the order the test chooses. */
function fakeApi(pipelines: Record<string, PipelineView | Error> = {}) {
  const checks: CheckCall[] = [];
  const api = {
    pipeline: async (name: string, _project?: string) => {
      const found = pipelines[name];
      if (found === undefined) throw new Error(`no pipeline ${name}`);
      if (found instanceof Error) throw found;
      return found;
    },
    checkPipeline: (yaml: string, base?: string, edits?: PipelineEdit[], project?: string) => {
      const answer = deferred<PipelineCheckView>();
      checks.push({ yaml, base, edits, project, answer });
      return answer.promise;
    },
  } as unknown as NodeClient;
  return { api, checks, pipelines };
}

const okCheck = (over: Partial<PipelineCheckView> = {}): PipelineCheckView => ({
  ok: true,
  issues: [],
  ...over,
});

describe("review pipeline session", () => {
  test("review_a_change_starts_the_draft_from_what_the_node_read_and_is_checking_until_the_answer", async () => {
    const project = freshProject();
    const v = view("dev", "name: dev\n");
    const { api, checks } = fakeApi({ dev: v });
    await loadPipeline(api, project, "dev");
    expect(sessionOf(project, "dev").spec).toEqual(v.spec);

    const pending = changeDraft(api, project, "dev", "name: dev\n# more\n");
    const during = sessionOf(project, "dev");
    expect(during.checking).toBe(true);
    expect(during.draft).toEqual({ text: "name: dev\n# more\n", base: v.hash, baseText: v.yaml });
    // A draft of a pipeline the node has is checked against it by name.
    expect(checks[0]?.base).toBe("dev");
    expect(checks[0]?.project).toBe(project);

    const newSpec = spec("dev", ["a", "b"]);
    checks[0]?.answer.resolve(okCheck({ spec: newSpec }));
    expect(await pending).toEqual(okCheck({ spec: newSpec }));
    const after = sessionOf(project, "dev");
    expect(after.checking).toBe(false);
    expect(after.check?.ok).toBe(true);
    expect(after.spec).toEqual(newSpec);
    expect(draftChanged(after)).toBe(true);
  });

  test("review_a_new_pipeline_is_checked_with_no_base", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    const pending = changeDraft(api, project, "fresh", "name: fresh\n");
    expect(checks).toHaveLength(1);
    expect(checks[0]?.yaml).toBe("name: fresh\n");
    expect(checks[0]?.base).toBeUndefined();
    expect(sessionOf(project, "fresh").draft).toEqual({ text: "name: fresh\n" });
    checks[0]?.answer.resolve(okCheck());
    await pending;
    expect(sessionOf(project, "fresh").checking).toBe(false);
  });

  test("review_the_text_after_the_nodes_edits_becomes_the_draft", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "p", { text: "old\n", base: "h", baseText: "old\n" });
    const edits: PipelineEdit[] = [{ op: "set", path: ["nodes", 0, "prompt"], value: "x" }];
    const pending = changeDraft(api, project, "p", "old\n", edits);
    expect(checks[0]?.edits).toEqual(edits);
    checks[0]?.answer.resolve(okCheck({ yaml: "edited\n" }));
    await pending;
    expect(sessionOf(project, "p").draft).toEqual({
      text: "edited\n",
      base: "h",
      baseText: "old\n",
    });
  });

  test("review_a_slower_answer_to_an_older_text_is_dropped", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "p", { text: "v0\n", base: "h", baseText: "v0\n" });
    const first = changeDraft(api, project, "p", "v1\n");
    const second = changeDraft(api, project, "p", "v2\n");
    checks[1]?.answer.resolve(okCheck({ yaml: "v2-norm\n", spec: spec("p", ["two"]) }));
    await second;
    checks[0]?.answer.resolve(
      okCheck({
        ok: false,
        yaml: "v1-norm\n",
        spec: spec("p", ["one"]),
        issues: [{ message: "old", path: [] }],
      }),
    );
    await first;
    const s = sessionOf(project, "p");
    expect(s.draft?.text).toBe("v2-norm\n");
    expect(s.check?.ok).toBe(true);
    expect(s.spec?.nodes.map((n) => n.slug)).toEqual(["two"]);
    expect(s.checking).toBe(false);
  });

  test("review_a_redacted_check_answer_does_not_become_the_draft", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "p", { text: "x\n" });
    const pending = changeDraft(api, project, "p", "token: abc\n");
    checks[0]?.answer.resolve(
      okCheck({ yaml: "token: [REDACTED:secret]\n", spec: spec("p", ["edited"]) }),
    );
    await pending;
    const s = sessionOf(project, "p");
    expect(s.draft?.text).toBe("token: abc\n");
    // The form's edit is refused in words, not lost while the page shows its spec as done.
    expect(s.check?.ok).toBe(false);
    expect(s.check?.issues[0]?.message).toBe(REDACTED_EDIT);
    expect(s.spec?.nodes.map((n) => n.slug)).not.toEqual(["edited"]);
    expect(s.checking).toBe(false);
  });

  test("review_a_check_that_fails_on_the_way_is_said_as_an_issue_and_ends_checking", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "p", { text: "x\n" });
    const pending = changeDraft(api, project, "p", "y\n");
    checks[0]?.answer.reject(new Error("node is away"));
    expect(await pending).toBeUndefined();
    const s = sessionOf(project, "p");
    expect(s.checking).toBe(false);
    expect(s.check).toEqual({ ok: false, issues: [{ message: "node is away", path: [] }] });
    // The person's text is kept: only the reading failed.
    expect(s.draft?.text).toBe("y\n");
  });

  test("review_an_older_check_that_fails_late_does_not_overwrite_a_newer_answer", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "p", { text: "x\n" });
    const first = changeDraft(api, project, "p", "a\n");
    const second = changeDraft(api, project, "p", "b\n");
    checks[1]?.answer.resolve(okCheck());
    await second;
    checks[0]?.answer.reject(new Error("late"));
    await first;
    expect(sessionOf(project, "p").check).toEqual(okCheck());
  });

  test("review_a_check_of_another_pipeline_does_not_leave_this_one_checking", async () => {
    const project = freshProject();
    const { api, checks } = fakeApi();
    startDraft(project, "one", { text: "1\n" });
    startDraft(project, "two", { text: "2\n" });
    const a = changeDraft(api, project, "one", "1b\n");
    const b = changeDraft(api, project, "two", "2b\n");
    checks[0]?.answer.resolve(okCheck());
    checks[1]?.answer.resolve(okCheck());
    await Promise.all([a, b]);
    expect(sessionOf(project, "one").checking).toBe(false);
    expect(sessionOf(project, "one").check).toEqual(okCheck());
    expect(sessionOf(project, "two").checking).toBe(false);
  });

  test("review_reading_the_pipeline_again_keeps_the_drafts_diagram", async () => {
    const project = freshProject();
    const { api, checks, pipelines } = fakeApi({ dev: view("dev", "a\n", ["a"]) });
    await loadPipeline(api, project, "dev");
    const pending = changeDraft(api, project, "dev", "b\n");
    checks[0]?.answer.resolve(okCheck({ spec: spec("dev", ["draft-step"]) }));
    await pending;
    pipelines.dev = view("dev", "c\n", ["node-step"]);
    await loadPipeline(api, project, "dev");
    const s = sessionOf(project, "dev");
    expect(s.view?.yaml).toBe("c\n");
    expect(s.spec?.nodes.map((n) => n.slug)).toEqual(["draft-step"]);
    // Dropping the draft brings back the node's diagram and clears the reading.
    dropDraft(project, "dev");
    const dropped = sessionOf(project, "dev");
    expect(dropped.draft).toBeUndefined();
    expect(dropped.check).toBeUndefined();
    expect(dropped.spec?.nodes.map((n) => n.slug)).toEqual(["node-step"]);
  });

  test("review_a_node_that_cannot_be_read_says_so_and_a_later_read_clears_it", async () => {
    const project = freshProject();
    const { api, pipelines } = fakeApi({ dev: new Error("connection refused") });
    await loadPipeline(api, project, "dev");
    expect(sessionOf(project, "dev").error).toBe("connection refused");
    expect(sessionOf(project, "dev").view).toBeUndefined();
    pipelines.dev = view("dev", "a\n");
    await loadPipeline(api, project, "dev");
    expect(sessionOf(project, "dev").error).toBeUndefined();
    expect(sessionOf(project, "dev").view?.yaml).toBe("a\n");
  });

  test("review_a_draft_is_kept_in_the_pages_storage_and_removed_with_the_draft", () => {
    const project = freshProject();
    const key = `kodel.draft.pipeline.${project}.dev`;
    startDraft(project, "dev", { text: "kept\n", base: "h", baseText: "orig\n" });
    expect(JSON.parse(storage.getItem(key) ?? "null")).toEqual({
      text: "kept\n",
      base: "h",
      baseText: "orig\n",
    });
    // A change that leaves the draft as it is does not write it again.
    storage.setItem(key, "sentinel");
    updateSession(project, "dev", () => ({ selected: "a" }));
    expect(storage.getItem(key)).toBe("sentinel");
    dropDraft(project, "dev");
    expect(storage.getItem(key)).toBeNull();
  });

  test("review_a_draft_in_storage_comes_back_when_the_session_opens", () => {
    const project = freshProject();
    storage.setItem(
      `kodel.draft.pipeline.${project}.dev`,
      JSON.stringify({ text: "after reload\n", base: "h", baseText: "orig\n" }),
    );
    const s = sessionOf(project, "dev");
    expect(s.draft?.text).toBe("after reload\n");
    expect(s.checking).toBe(false);
    expect(draftChanged(s)).toBe(true);
  });

  test("review_broken_storage_leaves_the_session_without_a_draft", () => {
    const project = freshProject();
    storage.setItem(`kodel.draft.pipeline.${project}.dev`, "{not json");
    expect(sessionOf(project, "dev").draft).toBeUndefined();
  });

  test("review_a_draft_changed_only_when_its_text_differs_from_the_nodes", () => {
    const v = view("dev", "same\n");
    const s = { project: "p", name: "dev", checking: false };
    expect(draftChanged(s)).toBe(false);
    expect(draftChanged({ ...s, draft: draftOf(v) })).toBe(false);
    expect(draftChanged({ ...s, draft: { ...draftOf(v), text: "other\n" } })).toBe(true);
    expect(draftChanged({ ...s, draft: draftOf(undefined) })).toBe(false);
    expect(draftChanged({ ...s, draft: { text: "new\n" } })).toBe(true);
  });
});
