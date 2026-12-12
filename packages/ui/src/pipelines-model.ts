/**
 * What the pipeline screens work out without drawing (`docs/pipelines.md`, "The window"): where each step of a
 * pipeline stands in its diagram, which ways are drawn as lines and which are a step's way back, what a step says in a
 * few words, and the differences between two texts. Pure, so a test reads it without a browser.
 *
 * The diagram goes from the top down. The main path (the first step, then each step's way on its success) is the
 * first column; a fork puts its other branches beside it on the same rows; a step reached only on another outcome
 * (a way out on a failure, a step's own outcome) stands in a column to the right, below the step it comes from. A way
 * to a step above is a way back: not a line, a mark on the step (`↺ impl`), drawn as a line for the chosen step only.
 */
import type {
  PipelineEdgeSpec,
  PipelineNodeSpec,
  PipelineNodeStats,
  PipelineSpecView,
} from "@kodel-ai/node-client";

export interface PlacedNode {
  slug: string;
  kind: string;
  col: number;
  row: number;
}

export type WayKind = "down" | "side" | "back";

export interface PlacedEdge extends PipelineEdgeSpec {
  /** `down`: a line on to a step below; `side`: a line to a step on the same row; `back`: to a step above. */
  way: WayKind;
  /** Taken on the step's success. */
  main: boolean;
}

export interface Layout {
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  rows: number;
  cols: number;
  /** The heads of each fork, by the step that forks. */
  forks: Map<string, string[]>;
}

const successOf = (node: PipelineNodeSpec | undefined): string =>
  node?.emits.success[0] ?? "passed";

/**
 * Where each step stands: see the file's comment. A way back is one that closes a loop (found by a walk from the first
 * step that takes each step's ways on its success first); every other way goes down. A step's row is the longest
 * path of ways down to it, so a detour beside the main path rejoins it below. Steps no way reaches stand at the bottom.
 */
export function layoutPipeline(spec: PipelineSpecView): Layout {
  const byslug = new Map(spec.nodes.map((n) => [n.slug, n]));
  const outOf = (slug: string) => {
    const when = successOf(byslug.get(slug));
    const all = spec.edges.filter((e) => e.from === slug && byslug.has(e.to));
    return [...all.filter((e) => e.when === when), ...all.filter((e) => e.when !== when)];
  };
  // The ways that close a loop.
  const back = new Set<PipelineEdgeSpec>();
  const state = new Map<string, "open" | "done">();
  const walk = (slug: string) => {
    state.set(slug, "open");
    for (const edge of outOf(slug)) {
      const seen = state.get(edge.to);
      if (seen === "open") back.add(edge);
      else if (seen === undefined) walk(edge.to);
    }
    state.set(slug, "done");
  };
  if (byslug.has(spec.entry)) walk(spec.entry);
  // Rows: the longest path of ways down (the graph without its ways back has no loop).
  const rank = new Map<string, number>();
  const rankOf = (slug: string, guard = 0): number => {
    const known = rank.get(slug);
    if (known !== undefined) return known;
    if (guard > spec.nodes.length) return 0;
    const into = spec.edges.filter((e) => e.to === slug && !back.has(e) && state.has(e.from));
    const r =
      slug === spec.entry ? 0 : Math.max(0, ...into.map((e) => rankOf(e.from, guard + 1) + 1));
    rank.set(slug, r);
    return r;
  };
  for (const slug of state.keys()) rankOf(slug);

  const forks = new Map<string, string[]>();
  for (const node of spec.nodes) {
    const groups = new Map<string, string[]>();
    for (const e of spec.edges.filter((x) => x.from === node.slug)) {
      groups.set(e.when, [...(groups.get(e.when) ?? []), e.to]);
    }
    for (const heads of groups.values()) if (heads.length > 1) forks.set(node.slug, heads);
  }

  const out = new Map<string, PlacedNode>();
  const taken = new Set<string>();
  const cell = (col: number, row: number) => `${col}:${row}`;
  const place = (slug: string, col: number) => {
    const node = byslug.get(slug);
    const row = rank.get(slug);
    if (!node || row === undefined || out.has(slug)) return;
    out.set(slug, { slug, kind: node.kind, col, row });
    taken.add(cell(col, row));
  };
  const onward = (slug: string) => {
    const when = successOf(byslug.get(slug));
    return spec.edges.filter((e) => e.from === slug && e.when === when && !back.has(e));
  };
  // The main path in the first column, and the other branches of each fork beside it.
  let at: string | undefined = spec.entry;
  while (at !== undefined && !out.has(at) && rank.has(at)) {
    place(at, 0);
    const ways = onward(at);
    ways.slice(1).forEach((edge, k) => {
      let cur: string | undefined = edge.to;
      while (cur !== undefined && !out.has(cur) && byslug.get(cur)?.join === undefined) {
        let col = k + 1;
        while (taken.has(cell(col, rank.get(cur) ?? 0))) col += 1;
        place(cur, col);
        cur = onward(cur)[0]?.to;
      }
    });
    at = ways[0]?.to;
  }
  // The rest, by row: in the column of the step it comes from when that one is beside the main path, else the first
  // free column to the right.
  const rest = [...rank.keys()]
    .filter((slug) => !out.has(slug))
    .sort((a, b) => (rank.get(a) ?? 0) - (rank.get(b) ?? 0));
  for (const slug of rest) {
    const row = rank.get(slug) ?? 0;
    const from = spec.edges
      .filter((e) => e.to === slug && !back.has(e))
      .map((e) => out.get(e.from))
      .find((n) => n !== undefined);
    let col = from !== undefined && from.col > 0 ? from.col : 1;
    while (taken.has(cell(col, row))) col += 1;
    place(slug, col);
  }
  // Steps no way reaches.
  let bottom = Math.max(-1, ...[...out.values()].map((n) => n.row)) + 1;
  for (const node of spec.nodes) {
    if (out.has(node.slug)) continue;
    out.set(node.slug, { slug: node.slug, kind: node.kind, col: 0, row: bottom });
    bottom += 1;
  }

  const nodes = spec.nodes.map((n) => out.get(n.slug)).filter((n): n is PlacedNode => !!n);
  const edges: PlacedEdge[] = spec.edges.map((e) => {
    const a = out.get(e.from);
    const b = out.get(e.to);
    const main = e.when === successOf(byslug.get(e.from));
    if (!a || !b || back.has(e)) return { ...e, way: "back", main };
    const way: WayKind =
      b.row > a.row ? "down" : b.row === a.row && b.col !== a.col ? "side" : "back";
    return { ...e, way, main };
  });
  return {
    nodes,
    edges,
    rows: Math.max(0, ...nodes.map((n) => n.row)) + 1,
    cols: Math.max(0, ...nodes.map((n) => n.col)) + 1,
    forks,
  };
}

/** The ways back of a step, as its mark says them: `↺ impl`, `↺ impl +1`. */
export function backMark(slug: string, layout: Layout): string | undefined {
  const back = layout.edges.filter((e) => e.from === slug && e.way === "back");
  const first = back[0];
  if (first === undefined) return undefined;
  const others = new Set(back.map((e) => e.to)).size - 1;
  return `↺ ${first.to}${others > 0 ? ` +${others}` : ""}`;
}

/** Seconds as the screens say them: `20s`, `3m`, `1h 12m`. */
export function shortDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.round(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${h}h` : `${h}h ${m % 60}m`;
}

/** How often a step fails, as a whole percent of its attempts; none before it was tried. */
export function failRate(stats: PipelineNodeStats | undefined): number | undefined {
  if (stats === undefined || stats.attempts === 0) return undefined;
  return Math.round((stats.failed / stats.attempts) * 100);
}

/** What a step is, for its holder badge: `agent`, `command`, `you`. */
export function holderOf(kind: string): string {
  return kind === "human" ? "you" : kind;
}

/** The one line a step's block says under its title: the step's own description, if the pipeline gives one. */
export function stepLineOf(node: PipelineNodeSpec): string | undefined {
  return node.description;
}

/** The main text of a step: its prompt, its command, or what the person is asked. */
export function workOf(node: PipelineNodeSpec): { field: string; text: string } | undefined {
  for (const field of ["prompt", "command", "instructions"]) {
    const value = node.params[field];
    if (typeof value === "string") return { field, text: value };
  }
  return undefined;
}

/** A check in words: `result: findings table`, `diff: docs/**, changed_only`, `command: bun test`. */
export function checkWords(check: { kind: string; params: Record<string, unknown> }): string {
  const p = check.params;
  switch (check.kind) {
    case "command":
      return String(p.command ?? "");
    case "diff": {
      const paths = Array.isArray(p.paths) ? (p.paths as unknown[]).join(", ") : "";
      return [paths, typeof p.mode === "string" ? p.mode : undefined].filter(Boolean).join(" · ");
    }
    case "result": {
      const columns =
        p.columns !== null && typeof p.columns === "object" ? Object.keys(p.columns) : [];
      return columns.join(" · ");
    }
    case "attachment":
      return String(p.name ?? "");
    default:
      return Object.keys(p).join(", ");
  }
}

/** A column of a result check that fails the step: the values it may take (an enum) and which of them fail it. */
export interface FailWhen {
  column: string;
  values: string[];
  failing: string[];
}

/** Every column of a result check's `fail_when`, in the order of the file. */
export function failWhenAll(check: { kind: string; params: Record<string, unknown> }): FailWhen[] {
  if (check.kind !== "result") return [];
  const columns = check.params.columns as Record<string, unknown> | undefined;
  const when = check.params.fail_when as Record<string, unknown> | undefined;
  if (!columns || !when) return [];
  return Object.keys(when).map((column) => {
    const type = columns[column] as { enum?: unknown } | undefined;
    const values = Array.isArray(type?.enum) ? (type.enum as unknown[]).map(String) : [];
    const failing = Array.isArray(when[column]) ? (when[column] as unknown[]).map(String) : [];
    return { column, values, failing };
  });
}

/** The first column of `fail_when`, with the others (`more`) when it has several. */
export function failWhen(check: {
  kind: string;
  params: Record<string, unknown>;
}): (FailWhen & { more?: FailWhen[] }) | undefined {
  const [first, ...more] = failWhenAll(check);
  if (first === undefined) return undefined;
  return more.length === 0 ? first : { ...first, more };
}

// ── the differences of two texts ─────────────────────────────────────────────

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  /** The line's number in the new text (same, add) or the old one (del). */
  n: number;
}

/** A line diff of two texts (an LCS over lines; a pipeline is a few hundred lines at most). */
export function lineDiff(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  // Trim what is the same at both ends, so the table is small.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const mid = (() => {
    const x = a.slice(start, endA);
    const y = b.slice(start, endB);
    const t: number[][] = Array.from({ length: x.length + 1 }, () =>
      new Array(y.length + 1).fill(0),
    );
    for (let i = x.length - 1; i >= 0; i--) {
      for (let j = y.length - 1; j >= 0; j--) {
        const row = t[i] as number[];
        row[j] =
          x[i] === y[j]
            ? ((t[i + 1] as number[])[j + 1] ?? 0) + 1
            : Math.max((t[i + 1] as number[])[j] ?? 0, row[j + 1] ?? 0);
      }
    }
    const lines: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) {
        lines.push({ kind: "same", text: x[i] as string, n: start + j + 1 });
        i += 1;
        j += 1;
      } else if (
        j < y.length &&
        (i >= x.length || ((t[i] as number[])[j + 1] ?? 0) > ((t[i + 1] as number[])[j] ?? 0))
      ) {
        lines.push({ kind: "add", text: y[j] as string, n: start + j + 1 });
        j += 1;
      } else {
        lines.push({ kind: "del", text: x[i] as string, n: start + i + 1 });
        i += 1;
      }
    }
    return lines;
  })();
  return [
    ...a.slice(0, start).map((text, i) => ({ kind: "same" as const, text, n: i + 1 })),
    ...mid,
    ...a.slice(endA).map((text, i) => ({ kind: "same" as const, text, n: endB + i + 1 })),
  ];
}

/** The hunks of a diff: the changed lines with `context` lines around, the rest folded to a count. */
export function hunks(lines: DiffLine[], context = 3): ({ fold: number } | DiffLine)[] {
  const near = new Set<number>();
  lines.forEach((line, i) => {
    if (line.kind === "same") return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++)
      near.add(k);
  });
  const out: ({ fold: number } | DiffLine)[] = [];
  let folded = 0;
  lines.forEach((line, i) => {
    if (near.has(i)) {
      if (folded > 0) out.push({ fold: folded });
      folded = 0;
      out.push(line);
    } else folded += 1;
  });
  if (folded > 0) out.push({ fold: folded });
  return out;
}

/** Lines added and removed. */
export function diffCounts(lines: DiffLine[]): { add: number; del: number } {
  return {
    add: lines.filter((l) => l.kind === "add").length,
    del: lines.filter((l) => l.kind === "del").length,
  };
}

// ── templates ────────────────────────────────────────────────────────────────

/** The pipelines a new one may start from, as text the person changes before saving. */
export const TEMPLATES: { name: string; title: string; text: string; yaml: string }[] = [
  {
    name: "feature",
    title: "feature",
    text: "Plan, a gate on the plan, implement, test, review, and your final look.",
    yaml: `version: 1
name: feature
description: Plan, implement and verify a feature, with a gate on the plan and on the result.

nodes:
  - slug: plan
    kind: agent
    prompt: |
      Task: {{task}}
      Explore the repository and write an implementation plan: goal, affected files, steps, test
      strategy, risks. Keep it with the run as the attachment plan.md; change no file of the project.
    checks:
      - { kind: attachment, name: plan.md, min_lines: 10 }

  - slug: plan-approval
    kind: human
    prompt: Review the plan. Approve to start implementation, or reject with a reason.

  - slug: impl
    kind: agent
    prompt: |
      Implement the approved plan (the attachment plan.md). Add or update tests for the changed behavior.

  - slug: test
    kind: command
    command: "npm test"
    timeout: 900

  - slug: review
    kind: agent
    fresh_context: true
    prompt: Review the changes against the plan. Report every problem as a finding.
    checks:
      - kind: result
        columns:
          severity: { enum: [blocker, critical, major, minor, info] }
          location: location
          description: text
        fail_when: { severity: [blocker, critical, major] }
        on_fail: blocking_findings

  - slug: final-approval
    kind: human
    prompt: Try the change. Approve to finish, or reject with what is wrong.

edges:
  - { from: plan, to: plan-approval }
  - { from: plan-approval, to: impl, when: approved }
  - { from: plan-approval, to: plan, when: rejected }
  - { from: impl, to: test }
  - { from: test, to: review }
  - { from: test, to: impl, when: failed }
  - { from: review, to: final-approval }
  - { from: review, to: impl, when: blocking_findings }
  - { from: final-approval, to: impl, when: rejected }
`,
  },
  {
    name: "hotfix",
    title: "hotfix",
    text: "Implement, test, one look before it is done.",
    yaml: `version: 1
name: hotfix
description: A small fix without a plan, with one look before it is done.

nodes:
  - slug: impl
    kind: agent
    prompt: |
      Task: {{task}}
      Fix it with the smallest change that does it, and add a test that shows the fix.

  - slug: test
    kind: command
    command: "npm test"
    timeout: 900

  - slug: approval
    kind: human
    prompt: Look at the fix. Approve to finish, or reject with what is wrong.

edges:
  - { from: impl, to: test }
  - { from: test, to: approval }
  - { from: test, to: impl, when: failed }
  - { from: approval, to: impl, when: rejected }
`,
  },
  {
    name: "review-only",
    title: "review-only",
    text: "The agent reviews a change; you read the findings.",
    yaml: `version: 1
name: review-only
description: The agent reviews a change and reports its findings; the person reads them.

nodes:
  - slug: review
    kind: agent
    fresh_context: true
    prompt: |
      Task: {{task}}
      Review the change the task names. Report every problem as a finding; change no file.
    checks:
      - kind: result
        columns:
          severity: { enum: [blocker, critical, major, minor, info] }
          location: location
          description: text

  - slug: read
    kind: human
    prompt: Read the findings. Approve to close, or reject to have the review done again.

edges:
  - { from: review, to: read }
  - { from: read, to: review, when: rejected }
`,
  },
];

/** The text of an empty pipeline named `name`: one step, so that it reads as a pipeline at once. */
export function emptyPipeline(name: string): string {
  return `version: 1
name: ${name}
description: ""

nodes:
  - slug: work
    kind: agent
    prompt: |
      Task: {{task}}
`;
}

/** A template's text under another name. */
export function renamed(yaml: string, name: string): string {
  return yaml.replace(/^name: .*$/m, `name: ${name}`);
}

/** A pipeline's name is its file's: lowercase letters, digits and dashes. */
export const PIPELINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** What the agent is asked when the person asks it to change a pipeline in words. */
export function askToChange(name: string, words: string): string {
  return `Change the pipeline "${name}" of this project: ${words.trim()}

Read pipeline_docs first, start from the yaml of pipeline_resolve, and propose the whole new text with pipeline_propose_change (without run_id), with a summary of what changed and why. Do not write any pipeline file yourself: the person reviews the proposal in the window and accepts it there.`;
}

/** What the agent is asked when the person asks it to design a new pipeline. */
export function askToDesign(words: string): string {
  return `/kodel-design ${words.trim()}`.trim();
}

/**
 * Where the pipelines are kept and what a save does there, as the list says it (`docs/pipelines.md`). In the repository
 * the node writes the file in the working copy and commits nothing: the person commits it like any other change.
 */
export function placeText(store: "home" | "project"): string {
  return store === "home"
    ? "Kept on this machine, by the node: not in the repository, so a save needs no commit."
    : "Kept in the repository: a save or an accepted proposal writes the file in the working copy and commits nothing; commit it like any other change.";
}

/**
 * How many steps of the new pipeline (`total`) a change leaves as they are: every step but the ones it adds or changes.
 * A removed step is not among the new pipeline's steps, so it is not taken from them.
 */
export function unchangedSteps(
  changes: readonly { changes: readonly string[] }[],
  total: number,
): number {
  return Math.max(0, total - changes.filter((c) => !c.changes.includes("removed")).length);
}
