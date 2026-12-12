/**
 * The pipelines of a project as the window reads and changes them (`docs/pipelines.md`, "The window"): the list, one
 * pipeline with its steps, its versions and how its steps fared, the engine's own reading of a text being edited, a
 * person's save, and the agent's proposals that wait. A save and an accept are the person's: only the node's API
 * reaches them, never an agent's tool. Pure of HTTP: the handler serves it.
 */
import { homedir } from "node:os";
import { sep } from "node:path";
import {
  hashSource,
  type LocalPipelineHost,
  type PipelinePlace,
  pipelineVersionText,
} from "@kodel-ai/local";
import type {
  PipelineCheckView,
  PipelineEdit,
  PipelineListView,
  PipelineNodeSpec,
  PipelinePlaceView,
  PipelineProposalView,
  PipelineSaveAnswer,
  PipelineSpecView,
  PipelineStatsView,
  PipelineSummaryView,
  PipelineView,
} from "@kodel-ai/node-client";
import {
  diffNodes,
  editPipelineText,
  KodelError,
  labelsOf,
  type PipelineSpec,
  parsePipeline,
  validatePipeline,
} from "@kodel-ai/pipeline-core";
import { createStatsLoader } from "../tui/stats-load";
import { pathLikeParam } from "./scope";

/** What a project's pipelines answer; every text in it is the project's own, redacted by the handler. */
export interface WebPipelines {
  list(): Promise<PipelineListView>;
  get(name: string): Promise<PipelineView | undefined>;
  /** The engine's reading of a text: `base` the pipeline it changes, for what differs per step. */
  check(yaml: string, base?: string, edits?: PipelineEdit[]): Promise<PipelineCheckView>;
  save(input: { yaml: string; base_hash?: string; summary?: string }): Promise<PipelineSaveAnswer>;
  version(name: string, n: number): Promise<string | undefined>;
  proposal(name: string): Promise<PipelineProposalView | undefined>;
  accept(name: string, hash: string): Promise<{ ok: true } | { ok: false; message: string }>;
  discard(name: string): Promise<boolean>;
  /** The proposals that wait, with the hash an accept sends back: what the node's stream compares. */
  proposals(): Promise<{ name: string; kind: "new" | "change"; hash: string; at: number }[]>;
}

const OVER = new Set(["completed", "failed", "canceled"]);

/** Every string of a value through the project's redaction. */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)]),
    ) as T;
  }
  return value;
}

const tilde = (path: string, home: string = homedir()): string =>
  home !== "" && path.startsWith(`${home}${sep}`) ? `~${path.slice(home.length)}` : path;

const placeView = (place: PipelinePlace): PipelinePlaceView => ({
  store: place.store,
  chosen: place.chosen,
  folder: tilde(place.dir),
});

/** The steps and ways of a pipeline, with the labels each step can end with. */
export function specView(
  spec: PipelineSpec,
  host: Pick<LocalPipelineHost, "registry">,
): PipelineSpecView {
  return {
    name: spec.name,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    version: spec.version,
    entry: spec.entry,
    nodes: spec.nodes.map((node): PipelineNodeSpec => {
      const labels = labelsOf(host.registry, node) ?? { success: ["passed"], failure: [] };
      return {
        slug: node.slug,
        ...(node.name === undefined ? {} : { name: node.name }),
        kind: node.kind,
        params: node.params,
        checks: node.checks.map((c) => ({ kind: c.kind, on_fail: c.on_fail, params: c.params })),
        ...(node.timeout === undefined ? {} : { timeout: node.timeout }),
        ...(node.expected_duration === undefined
          ? {}
          : { expected_duration: node.expected_duration }),
        max_attempts: node.max_attempts,
        max_consecutive_failures: node.max_consecutive_failures,
        on_fail: node.on_fail,
        ...(node.join === undefined ? {} : { join: node.join }),
        emits: { success: [...new Set(labels.success)], failure: [...new Set(labels.failure)] },
      };
    }),
    edges: spec.edges.map((e) => ({ from: e.from, to: e.to, when: e.when })),
  };
}

/** The steps of the card's strip in the order of the file; the heads of a fork side by side. */
export function stripOf(spec: PipelineSpec): PipelineSummaryView["strip"] {
  const forkHeads = new Set<string>();
  const pairs = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const e of spec.edges) {
    const key = `${e.from}\u0000${e.when}`;
    groups.set(key, [...(groups.get(key) ?? []), e.to]);
  }
  for (const heads of groups.values()) {
    if (heads.length < 2) continue;
    const [a, b] = heads as [string, string];
    forkHeads.add(a);
    forkHeads.add(b);
    pairs.set(a, b);
  }
  const kind = new Map(spec.nodes.map((n) => [n.slug, n.kind]));
  const out: PipelineSummaryView["strip"] = [];
  for (const node of spec.nodes) {
    if (pairs.has(node.slug)) {
      out.push([node.kind, kind.get(pairs.get(node.slug) ?? "") ?? "agent"]);
    } else if (!forkHeads.has(node.slug)) {
      out.push(node.kind);
    }
  }
  return out;
}

const forksOf = (spec: PipelineSpec): number => {
  const seen = new Map<string, number>();
  for (const e of spec.edges) {
    const key = `${e.from}\u0000${e.when}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen.values()].filter((n) => n > 1).length;
};

/**
 * The pipelines of a host as the window reads and changes them. A name comes from the address and goes into a path:
 * one that reads as a path (`pathLikeParam`) is no pipeline's, and nothing outside the pipelines' folders is touched.
 */
export function webPipelines(host: LocalPipelineHost): WebPipelines {
  const loadStats = createStatsLoader(host, hashSource);

  const runsOf = async () => {
    const summaries = await host.runSummaries().catch(() => []);
    const going = new Map<string, number>();
    const all = new Map<string, number>();
    for (const s of summaries) {
      all.set(s.meta.pipeline, (all.get(s.meta.pipeline) ?? 0) + 1);
      if (s.state !== undefined && !OVER.has(s.state.status)) {
        going.set(s.meta.pipeline, (going.get(s.meta.pipeline) ?? 0) + 1);
      }
    }
    return { going, all };
  };

  const proposalsOf = async () => (await host.pipelineProposals().catch(() => [])) ?? [];

  const statsOf = async (name: string): Promise<PipelineStatsView> => {
    try {
      const data = await loadStats(name);
      const current = data.current;
      return {
        runs: current.runs.total,
        completed: current.runs.byStatus.completed ?? 0,
        median_s: Math.round(current.seconds.total.median),
        nodes: current.nodes.map((n) => ({
          node: n.node,
          runs: n.runs,
          attempts: n.attempts,
          failed: n.failed,
          median_s: Math.round(n.seconds.median),
          ...(n.failures[0] === undefined ? {} : { top_failure: n.failures[0].reason }),
        })),
      };
    } catch {
      return { runs: 0, completed: 0, median_s: 0, nodes: [] };
    }
  };

  return {
    async proposals() {
      return (await proposalsOf()).map((p) => ({
        name: p.name,
        kind: p.kind,
        hash: hashSource(p.yaml),
        at: p.proposed_at,
      }));
    },

    async list() {
      const [{ pipelines, problems }, place, runs, proposals] = await Promise.all([
        host.list(),
        host.pipelinePlace(),
        runsOf(),
        proposalsOf(),
      ]);
      const waiting = new Set(proposals.map((p) => p.name));
      const views: PipelineSummaryView[] = [];
      for (const info of pipelines) {
        const found = await host.pipelineFile(info.name);
        if (!found) continue;
        const { spec } = found;
        views.push({
          name: spec.name,
          ...(spec.description === undefined ? {} : { description: spec.description }),
          file: found.file,
          steps: spec.nodes.length,
          gates: spec.nodes.filter((n) => n.kind === "human").length,
          forks: forksOf(spec),
          strip: stripOf(spec),
          going: runs.going.get(spec.name) ?? 0,
          runs: runs.all.get(spec.name) ?? 0,
          proposal: waiting.has(spec.name),
        });
      }
      return {
        place: placeView(place),
        pipelines: views,
        problems: problems.map((p) => ({ file: p.file, message: p.message })),
        proposals: proposals.map((p) => ({
          name: p.name,
          kind: p.kind,
          summary: p.summary,
          at: p.proposed_at,
          hash: hashSource(p.yaml),
        })),
      };
    },

    async get(name) {
      if (pathLikeParam(name)) return undefined;
      const found = await host.pipelineFile(name);
      if (!found) return undefined;
      const [place, versions, runs, proposals, stats] = await Promise.all([
        host.pipelinePlace(),
        host.pipelineVersions(found.spec.name),
        runsOf(),
        proposalsOf(),
        statsOf(found.spec.name),
      ]);
      return {
        name: found.spec.name,
        file: found.file,
        hash: hashSource(found.source),
        yaml: found.source,
        spec: specView(found.spec, host),
        place: placeView(place),
        versions: versions.map((v) => ({
          n: v.n,
          at: v.at,
          by: v.by,
          ...(v.summary === undefined ? {} : { summary: v.summary }),
        })),
        going: runs.going.get(found.spec.name) ?? 0,
        stats,
        proposal: proposals.some((p) => p.name === found.spec.name),
      };
    },

    async check(given, base, edits) {
      let yaml = given;
      if (edits !== undefined && edits.length > 0) {
        try {
          yaml = editPipelineText(given, edits);
        } catch (error) {
          if (!(error instanceof KodelError)) throw error;
          return { yaml: given, ok: false, issues: [{ message: error.message, path: [] }] };
        }
      }
      const edited = edits !== undefined && edits.length > 0 ? { yaml } : {};
      const result = validatePipeline(yaml, { registry: host.registry });
      if (!result.ok) {
        return {
          ...edited,
          ok: false,
          issues: result.issues.length
            ? result.issues.map((i) => ({
                message: i.message,
                path: i.path,
                ...(i.line === undefined ? {} : { line: i.line }),
                ...(i.col === undefined ? {} : { col: i.col }),
              }))
            : [{ message: result.message, path: [] }],
        };
      }
      const before = base === undefined ? undefined : await host.pipelineFile(base);
      return {
        ...edited,
        ok: true,
        issues: [],
        spec: specView(result.spec, host),
        ...(before === undefined ? {} : { changes: diffNodes(before.spec, result.spec) }),
      };
    },

    save: (input) =>
      host.savePipeline({
        yaml: input.yaml,
        ...(input.base_hash === undefined ? {} : { baseHash: input.base_hash }),
        ...(input.summary === undefined ? {} : { summary: input.summary }),
      }),

    async version(name, n) {
      if (pathLikeParam(name)) return undefined;
      return pipelineVersionText((await host.pipelinePlace()).folder, name, n);
    },

    async proposal(name) {
      if (pathLikeParam(name)) return undefined;
      const view = await host.pipelineProposal(name);
      if (!view) return undefined;
      const base =
        view.record.kind === "change"
          ? await host.pipelineFile(name).then((f) => f?.source)
          : undefined;
      let spec: PipelineSpec | undefined = view.spec;
      if (spec === undefined) {
        try {
          spec = parsePipeline(view.record.yaml, { registry: host.registry });
        } catch {
          spec = undefined;
        }
      }
      return {
        name: view.record.name,
        kind: view.record.kind,
        summary: view.record.summary,
        at: view.record.proposed_at,
        yaml: view.record.yaml,
        ...(base === undefined ? {} : { base_yaml: base }),
        hash: view.hash,
        ...(spec === undefined ? {} : { spec: specView(spec, host) }),
        ...(view.changes === undefined ? {} : { changes: view.changes }),
        commands: view.commands.map((c) => ({
          where: c.where,
          command: c.command,
          is_new: c.isNew,
        })),
        ...(view.refused === undefined ? {} : { refused: view.refused }),
      };
    },

    async accept(name, hash) {
      if (pathLikeParam(name))
        return { ok: false, message: "No pipeline is proposed under that name." };
      const done = await host.acceptPipelineProposal(name, hash);
      return done.ok ? { ok: true } : { ok: false, message: done.message };
    },

    discard: async (name) => !pathLikeParam(name) && (await host.discardPipelineProposal(name)),
  };
}
