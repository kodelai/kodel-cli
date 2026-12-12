/** Reads what the card of a run waiting at a human step shows, and writes the comments a person makes there. */
import type {
  AttachmentInfo,
  GateAttachments,
  JournalRecord,
  NextStep,
  PipelineSpec,
  ResultReport,
  RunState,
  UsageReport,
} from "@kodel-ai/pipeline-core";
import { ATTACHMENT_KEY, parseAttachmentKey } from "./attachments";
import { logLines } from "./load";
import type {
  AgentWords,
  AttachmentView,
  Attempt,
  ChangeSummary,
  CheckLine,
  CodeCheckView,
  Comment,
  DecisionRef,
  DiffOptions,
  DiffState,
  Finding,
  GateCode,
  GateDetail,
  LogEntry,
  Metrics,
  StepState,
  Visit,
} from "./session";

type Changes =
  | { kind: "changes"; files: Record<string, number> }
  | { kind: "unavailable"; reason: string }
  | { kind: "no_repo" };

type Written = { ok: true } | { ok: false; code: string; message: string };

/** The part of a run the card reads and writes; `LocalRun` fits it. */
export interface GateRun {
  state(): Promise<RunState>;
  currentSpec(state?: RunState): Promise<PipelineSpec>;
  inspect(): Promise<NextStep>;
  journal(): Promise<JournalRecord[]>;
  changesSinceStart(): Promise<Changes>;
  changesSinceGate(node: string): Promise<Changes>;
  resultsOf(node: string, attempt: number): Promise<ResultReport | undefined>;
  agentReport?(since: number): Promise<{ text: string; ts: number } | undefined>;
  /** The report of the run: what the engine measured of the agent's use is in it. */
  report?(): Promise<{ usage: UsageReport }>;
  agentLog?(): Promise<LogEntry[] | undefined>;
  diffOf?(
    path: string,
    options?: DiffOptions,
  ): Promise<{ text: string; truncated: boolean } | undefined>;
  /** The attachments of the run, on a host that keeps them (T-45). */
  gateAttachments?(node: string): Promise<GateAttachments>;
  /** The commit the run's worktree is at: what an approval of a gate names. */
  head?(): Promise<string | undefined>;
  listAttachments?(input?: { name?: string }): Promise<AttachmentInfo[]>;
  readAttachment?(input: {
    name: string;
    version?: number;
  }): Promise<{ attachment: AttachmentInfo; path?: string }>;
  attachmentDiff?(
    name: string,
    version?: number,
    options?: { full?: boolean; since?: { node: string; attempt: number } },
  ): Promise<{ text: string; truncated: boolean } | undefined>;
  reportResult?(
    node: string,
    attempt: number,
    raw: unknown,
    options?: { replace?: boolean },
  ): Promise<Written>;
}

export interface GateSource {
  open(runId: string): Promise<GateRun | undefined>;
}

/** How many steps after the current one are drawn; a pipeline with a loop must not draw forever. */
const LOOKAHEAD = 6;
const USUAL = ["passed", "approved"];

type Report = { completeness: string; findings: Finding[] };

/** The journal's account of one try, while it is being put together. */
interface Open extends Omit<Attempt, "log"> {
  enteredAt: number;
  records: JournalRecord[];
}

/**
 * What the card shows for a run: the one waiting at a human step, or the one that is going on. A run
 * that is paused, or waits for a change of its pipeline, has no card of this kind.
 */
export async function loadRunDetail(
  source: GateSource,
  runId: string,
  now: number = Date.now(),
  pick?: DecisionRef,
): Promise<GateDetail | undefined> {
  const run = await source.open(runId);
  if (!run) return undefined;
  // A paused step has no card of this kind.
  if (pick?.kind === "pause" || pick?.kind === "question") return undefined;
  const [state, journal, next] = await Promise.all([run.state(), run.journal(), run.inspect()]);
  if ("waiting" in next) {
    if (next.waiting.reason !== "gate") return undefined;
    // Another gate of the fork than the one the engine names first: its card carries the prompt the
    // engine gave for it and the engine's own facts, but not the instructions (the answer has none).
    if (pick && pick.node !== next.waiting.node_slug) {
      if (!state.active.some((v) => v.node === pick.node && v.phase === "human")) return undefined;
      return build(run, state, journal, now, { node_slug: pick.node, prompt: pick.prompt });
    }
    return build(run, state, journal, now, next.waiting);
  }
  return state.status === "running" ? build(run, state, journal, now, undefined) : undefined;
}

export const loadGateDetail = loadRunDetail;

/**
 * The card of any run that can be read: a gate or a run that is going on as `loadRunDetail` reads it,
 * and otherwise (a pause, a finished run) the same facts without a question: its steps, its changes,
 * its logs and the last words a step left.
 */
export async function loadRunCard(
  source: GateSource,
  runId: string,
  now: number = Date.now(),
  pick?: DecisionRef,
): Promise<GateDetail | undefined> {
  const card = await loadRunDetail(source, runId, now, pick);
  if (card) return card;
  const run = await source.open(runId);
  if (!run) return undefined;
  const [state, journal] = await Promise.all([run.state(), run.journal()]);
  return build(run, state, journal, now, undefined);
}

/** What a card needs of what the engine said the run waits for. */
type Waiting = { node_slug: string; prompt: string; instructions?: string };

async function build(
  run: GateRun,
  state: RunState,
  journal: JournalRecord[],
  now: number,
  waiting: Waiting | undefined,
): Promise<GateDetail> {
  const spec = await run.currentSpec(state);
  const active = state.active[0];
  const node =
    waiting?.node_slug ??
    active?.node ??
    String(journal.findLast((r) => r.event === "node_entered")?.node ?? "");
  const gate = waiting
    ? state.active.find((v) => v.node === node && v.phase === "human")
    : undefined;
  const attempt = gate?.attempt ?? active?.attempt ?? 1;
  const since = journal.findLast((r) => r.event === "gate_waiting" && r.node === node)?.ts;

  const [changed, afterGate, comments, reports, said, tokens, spoken, attachments, head] =
    await Promise.all([
      run.changesSinceStart().catch((e: unknown) => unavailable(e)),
      waiting
        ? run.changesSinceGate(node).catch((e: unknown) => unavailable(e))
        : { kind: "changes" as const, files: {} },
      gate ? run.resultsOf(node, attempt).catch(() => undefined) : undefined,
      readReports(run, journal),
      waiting ? run.agentReport?.(since ?? state.startedAt).catch(() => undefined) : undefined,
      run
        .report?.()
        .then((r) => tokensOf(r.usage))
        .catch(() => undefined),
      run.agentLog?.().catch(() => undefined),
      readAttachments(run, node).catch(() => undefined),
      waiting ? run.head?.().catch(() => undefined) : undefined,
    ]);
  const code = codeOf(spec, journal);
  const visits = visitsOf(spec, journal, reports, node, gate ? attempt : undefined, now);
  const metrics = metricsOf(visits, state, now, tokens);
  return {
    kind: waiting ? "gate" : "running",
    node,
    attempt,
    position: positionOf(visits, node, waiting !== undefined),
    prompt: waiting?.prompt ?? "",
    ...(waiting?.instructions ? { instructions: waiting.instructions } : {}),
    ...(waiting || state.status !== "running" ? wordsOf(said, visits) : {}),
    visits,
    checks: latestChecks(visits),
    changes: summarize(changed),
    changedAfterChecks: afterGate.kind === "changes" ? Object.keys(afterGate.files) : [],
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    comments: (comments?.rows ?? []).map(commentOf),
    metrics,
    ...(spoken && spoken.length > 0 ? { agentLog: spoken } : {}),
    journal: logLines(journal, now, journal.length),
    ...(head === undefined ? {} : { head }),
    ...(code === undefined ? {} : { code }),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const CHECK_STATUSES = new Set(["queued", "in_progress", "completed"]);

/**
 * The pull request and the checks of the run from its journal: what the latest attempt of a `pr` step and of a `ci`
 * step found (`command_finished`, its `result` and `outcome`). Read without asking the code host: the gate shows what
 * the engine judged. What a record holds is read field by field, so a record that is not as expected shows less.
 */
export function codeOf(spec: PipelineSpec, journal: JournalRecord[]): GateCode | undefined {
  const kinds = new Map(spec.nodes.map((n) => [n.slug, n.kind]));
  const latest = (kind: string) =>
    journal.findLast(
      (r) =>
        r.event === "command_finished" &&
        typeof r.node === "string" &&
        kinds.get(r.node) === kind &&
        isRecord(r.result),
    );
  const out: GateCode = {};
  const pr = latest("pr");
  const p = pr?.result as Record<string, unknown> | undefined;
  if (
    p &&
    typeof p.number === "number" &&
    typeof p.url === "string" &&
    typeof p.head_sha === "string"
  ) {
    out.pr = {
      number: p.number,
      url: p.url,
      head_sha: p.head_sha,
      ...(typeof p.draft === "boolean" ? { draft: p.draft } : {}),
      ...(typeof p.mergeable === "boolean" || p.mergeable === null
        ? { mergeable: p.mergeable as boolean | null }
        : {}),
    };
  }
  const ci = latest("ci");
  const c = ci?.result as Record<string, unknown> | undefined;
  if (c && typeof c.head_sha === "string" && Array.isArray(c.checks)) {
    const checks: CodeCheckView[] = [];
    for (const one of c.checks) {
      if (
        !isRecord(one) ||
        typeof one.name !== "string" ||
        !CHECK_STATUSES.has(String(one.status))
      ) {
        continue;
      }
      checks.push({
        name: one.name,
        status: one.status as CodeCheckView["status"],
        ...(typeof one.conclusion === "string" ? { conclusion: one.conclusion } : {}),
        required: one.required === true,
        ...(typeof one.url === "string" ? { url: one.url } : {}),
      });
    }
    out.ci = {
      head_sha: c.head_sha,
      outcome:
        typeof ci?.outcome === "string" ? ci.outcome : ci?.passed === true ? "passed" : "failed",
      checks,
      reruns: typeof c.reruns === "number" ? c.reruns : 0,
    };
  }
  if (out.pr === undefined && out.ci === undefined) return undefined;
  const at = (r: JournalRecord | undefined) => (r === undefined ? -1 : journal.lastIndexOf(r));
  const later = at(pr) > at(ci) ? out.pr?.head_sha : out.ci?.head_sha;
  const pushed = later ?? out.pr?.head_sha ?? out.ci?.head_sha;
  if (pushed !== undefined) out.pushed = pushed;
  return out;
}

/**
 * The attachments of the run, every version of each name. The path of a stored file is read only for
 * an image that verifies: that is what the person opens; a text is shown here as its diff.
 */
async function readAttachments(run: GateRun, node: string): Promise<AttachmentView[] | undefined> {
  if (!run.gateAttachments || !run.listAttachments) return undefined;
  const { list, newSince } = await run.gateAttachments(node);
  const fresh = new Set(newSince);
  const out: AttachmentView[] = [];
  for (const latest of list) {
    const history = await run.listAttachments({ name: latest.name });
    const versions = await Promise.all(
      history.map(async (info) => {
        const path =
          info.type !== "text" && info.state === "ok"
            ? await run
                .readAttachment?.({ name: info.name, version: info.version })
                .then((found) => (found.attachment.state === "ok" ? found.path : undefined))
                .catch(() => undefined)
            : undefined;
        return {
          version: info.version,
          type: info.type,
          bytes: info.bytes,
          ...(info.lines === undefined ? {} : { lines: info.lines }),
          node: info.node,
          attempt: info.attempt,
          at: info.at,
          scanned: info.scanned,
          state: info.state,
          ...(path === undefined ? {} : { path }),
        };
      }),
    );
    if (versions.length === 0) continue;
    out.push({ name: latest.name, versions, ...(fresh.has(latest.name) ? { fresh: true } : {}) });
  }
  return out;
}

function unavailable(error: unknown): Changes {
  return { kind: "unavailable", reason: error instanceof Error ? error.message : String(error) };
}

function summarize(found: Changes): ChangeSummary {
  if (found.kind === "no_repo") return found;
  if (found.kind === "unavailable") return found;
  const files = Object.entries(found.files).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (files.length === 0) return { kind: "none" };
  return {
    kind: "files",
    files,
    totalFiles: files.length,
    totalLines: files.reduce((sum, [, lines]) => sum + lines, 0),
  };
}

const commentOf = (row: Record<string, unknown>): Comment => ({
  location: String(row.location ?? ""),
  description: String(row.description ?? ""),
});

const findingOf = (row: Record<string, unknown>): Finding => ({
  severity: String(row.severity ?? ""),
  ...commentOf(row),
});

/** The agent's words at the gate: its log first; failing that, the last summary a step handed in. */
function wordsOf(
  said: { text: string; ts: number } | undefined,
  visits: Visit[],
): { report?: AgentWords } {
  if (said) return { report: { text: said.text, ts: said.ts, from: "log" } };
  const last = visits.findLast((v) => v.attempt.summary !== undefined);
  return last?.attempt.summary === undefined
    ? {}
    : { report: { text: last.attempt.summary, ts: 0, from: "journal", step: last.slug } };
}

/** Every result report a step handed in, by `node:attempt`. */
async function readReports(run: GateRun, journal: JournalRecord[]): Promise<Map<string, Report>> {
  const out = new Map<string, Report>();
  const accepted = journal.filter(
    (r) =>
      r.event === "report_accepted" && typeof r.node === "string" && typeof r.attempt === "number",
  );
  await Promise.all(
    accepted.map(async (r) => {
      const report = await run.resultsOf(String(r.node), Number(r.attempt)).catch(() => undefined);
      if (!report) return;
      out.set(`${r.node}:${r.attempt}`, {
        completeness: report.completeness,
        findings: report.rows.map(findingOf),
      });
    }),
  );
  return out;
}

/** What the journal says about each try at each step, in the order the steps were entered. */
function visitsOf(
  spec: PipelineSpec,
  journal: JournalRecord[],
  reports: Map<string, Report>,
  start: string,
  /** The try of a human step the run waits at; nothing for a run that is going on. */
  waitingAt: number | undefined,
  now: number,
): Visit[] {
  const tries = new Map<string, Open>();
  const order: { slug: string; n: number; rework: boolean }[] = [];
  const current = new Map<string, number>(); // the try a step is on now, for records without one
  const keyOf = (slug: string, n: number) => `${slug}:${n}`;
  for (const r of journal) {
    if (typeof r.node !== "string") continue;
    const n = typeof r.attempt === "number" ? r.attempt : current.get(r.node);
    if (n === undefined) continue;
    const key = keyOf(r.node, n);
    let a = tries.get(key);
    if (!a) {
      a = { n, checks: [], enteredAt: 0, records: [] };
      tries.set(key, a);
    }
    a.records.push(r);
    switch (r.event) {
      case "node_entered":
        current.set(r.node, n);
        a.enteredAt = r.ts;
        a.from = r.ts;
        // The engine marks a re-entry only inside a visit; a step entered again by an edge has a later try.
        order.push({ slug: r.node, n, rework: r.rework === true || n > 1 });
        break;
      case "agent_completed":
        if (typeof r.summary === "string" && r.summary !== "") a.summary = r.summary;
        break;
      case "check_finished":
        if (typeof r.passed === "boolean") {
          a.checks.push({
            node: r.node,
            label: `${r.node} ${String(r.kind ?? "check")}`,
            passed: r.passed,
            ...(typeof r.duration_ms === "number" ? { ms: r.duration_ms } : {}),
          });
          if (!r.passed && typeof r.reason === "string") a.reason = r.reason;
        }
        break;
      case "command_finished":
        if (typeof r.passed === "boolean") {
          a.checks.push({
            node: r.node,
            label: r.node,
            passed: r.passed,
            ...(typeof r.duration_ms === "number" ? { ms: r.duration_ms } : {}),
          });
          if (typeof r.exit === "number") a.exit = r.exit;
          if (!r.passed && typeof r.reason === "string") a.reason = r.reason;
        }
        break;
      case "gate_decided":
        a.decision = {
          decision: String(r.decision ?? ""),
          ...(typeof r.reason === "string" && r.reason !== "" ? { reason: r.reason } : {}),
        };
        break;
      case "node_finished":
        a.outcome = String(r.outcome ?? "");
        a.ok = r.status === "passed";
        a.to = r.ts;
        if (a.enteredAt > 0) a.ms = r.ts - a.enteredAt;
        // A try that failed with no check or command saying why (a timeout, the agent's own failure) is
        // told why by the record that closes it. A person's rejection has its words in the decision.
        if (
          !a.ok &&
          a.reason === undefined &&
          a.decision === undefined &&
          typeof r.reason === "string" &&
          r.reason !== ""
        ) {
          a.reason = r.reason;
        }
        break;
    }
  }
  const kindOf = (slug: string) => spec.nodes.find((n) => n.slug === slug)?.kind ?? "";
  const finish = ({ enteredAt, records, ...attempt }: Open): Attempt => {
    // A try still going has been going since it was entered.
    const ms = attempt.ms ?? (enteredAt > 0 ? Math.max(0, now - enteredAt) : undefined);
    return {
      ...attempt,
      ...(ms === undefined ? {} : { ms }),
      log: logLines(records, now, records.length),
    };
  };
  const visits: Visit[] = order.map(({ slug, n, rework }) => {
    const open = tries.get(keyOf(slug, n)) as Open;
    const report = reports.get(keyOf(slug, n));
    const attempt = finish(open);
    const withReport = report ? { ...attempt, review: report } : attempt;
    const waiting =
      waitingAt !== undefined && slug === start && n === waitingAt && attempt.ok === undefined;
    const st: StepState =
      attempt.ok === true
        ? "done"
        : attempt.ok === false
          ? "failed"
          : waiting
            ? "waiting"
            : "running";
    return {
      slug,
      kind: kindOf(slug),
      human: kindOf(slug) === "human",
      state: st,
      rework,
      attempt: withReport,
    };
  });
  // Then where the usual outcomes lead from the gate, not yet entered.
  const seen = new Set(order.map((o) => o.slug));
  let at = start;
  for (let i = 0; i < LOOKAHEAD; i++) {
    const edge = spec.edges.find((e) => e.from === at && USUAL.includes(e.when));
    if (!edge || seen.has(edge.to)) break;
    seen.add(edge.to);
    visits.push({
      slug: edge.to,
      kind: kindOf(edge.to),
      human: kindOf(edge.to) === "human",
      state: "pending",
      rework: false,
      attempt: { n: 0, checks: [], log: [] },
    });
    at = edge.to;
  }
  return visits;
}

function positionOf(visits: Visit[], node: string, atGate: boolean): string {
  if (!atGate) {
    const steps = [...new Set(visits.map((v) => v.slug))];
    return `step ${steps.indexOf(node) + 1} of ${steps.length}`;
  }
  const gates = [...new Set(visits.filter((v) => v.human).map((v) => v.slug))];
  return `gate ${gates.indexOf(node) + 1} of ${gates.length}`;
}

/** The latest try of each step is the one the verdict rests on. */
function latestOf(visits: Visit[]): Visit[] {
  const last = new Map<string, Visit>();
  for (const v of visits) if (v.attempt.n > 0) last.set(v.slug, v);
  return [...last.values()];
}

function latestChecks(visits: Visit[]): CheckLine[] {
  return latestOf(visits).flatMap((v) => v.attempt.checks);
}

function checkCounts(visits: Visit[]): Pick<Metrics, "checksPassed" | "checksTotal"> {
  const checks = latestChecks(visits);
  return { checksPassed: checks.filter((c) => c.passed).length, checksTotal: checks.length };
}

/**
 * The tokens of the run as the engine measured them, and the estimate of their cost when every
 * model had a price. The engine counts up to its last pass, so this is a lower bound; it is marked
 * as approximate when the log was not read to its end.
 */
export function tokensOf(
  usage: UsageReport,
): { tokens: number; cost?: number; approx: boolean } | undefined {
  if (!("estimate" in usage)) return undefined;
  const t = usage.total.tokens;
  const cost = usage.total.cost.usd;
  return {
    tokens: t.input + t.output + t.cache_read + t.cache_write,
    ...(cost === null || usage.total.cost.partial ? {} : { cost }),
    approx: !usage.complete,
  };
}

function metricsOf(
  visits: Visit[],
  state: RunState,
  now: number,
  tokens: { tokens: number; cost?: number; approx: boolean } | undefined,
): Metrics {
  const total = Math.max(0, (state.finishedAt ?? now) - state.startedAt);
  const entered = visits.filter((v) => v.attempt.n > 0);
  const waitMs = entered.filter((v) => v.human).reduce((sum, v) => sum + (v.attempt.ms ?? 0), 0);
  const slugs = [...new Set(visits.map((v) => v.slug))];
  const done = slugs.filter((slug) => visits.findLast((v) => v.slug === slug)?.state === "done");
  return {
    workMs: Math.max(0, total - waitMs),
    waitMs,
    stepsDone: done.length,
    stepsTotal: slugs.length,
    retries: entered.length - new Set(entered.map((v) => v.slug)).size,
    ...checkCounts(visits),
    ...(tokens === undefined
      ? {}
      : {
          tokens: {
            total: tokens.tokens,
            ...(tokens.cost === undefined ? {} : { cost: tokens.cost }),
            approx: tokens.approx,
          },
        }),
  };
}

/**
 * The diff of one file, or why there is none. A failing read is an answer, not a crash. From where the run began, or
 * from where it reached the gate `since` (what changed after the person last looked there); `full`: with the whole
 * file as context, so the new text can be read from it.
 */
export async function loadDiff(
  source: GateSource,
  runId: string,
  path: string,
  options: DiffOptions = {},
): Promise<DiffState> {
  try {
    const run = await source.open(runId);
    // A version of an attachment is asked for under a key no project path can be (`ATTACHMENT_KEY`).
    const version = path.startsWith(ATTACHMENT_KEY) ? parseAttachmentKey(path) : undefined;
    const found = path.startsWith(ATTACHMENT_KEY)
      ? version &&
        (await run?.attachmentDiff?.(version.name, version.version, {
          ...(options.full ? { full: true } : {}),
          ...(options.since ? { since: options.since } : {}),
        }))
      : await run?.diffOf?.(path, options);
    return found
      ? { kind: "text", text: found.text, truncated: found.truncated }
      : { kind: "missing" };
  } catch (error) {
    return { kind: "error", message: error instanceof Error ? error.message : String(error) };
  }
}

async function writer(
  source: GateSource,
  runId: string,
): Promise<GateRun & Required<Pick<GateRun, "reportResult">>> {
  const run = await source.open(runId);
  if (!run?.reportResult) throw new Error(`run ${runId} cannot take comments`);
  return run as GateRun & Required<Pick<GateRun, "reportResult">>;
}

function check(result: Written): void {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
}

/** Records a comment at the gate, the way the agent records the ones it is told: a row of the report. */
export async function addComment(
  source: GateSource,
  runId: string,
  node: string,
  attempt: number,
  comment: Comment,
): Promise<void> {
  const run = await writer(source, runId);
  check(await run.reportResult(node, attempt, { rows: [comment] }));
}

/** Takes one comment out, by its place in the list, by writing the list again without it. */
export async function removeComment(
  source: GateSource,
  runId: string,
  node: string,
  attempt: number,
  index: number,
): Promise<void> {
  const run = await writer(source, runId);
  const rows = (await run.resultsOf(node, attempt))?.rows ?? [];
  if (index < 0 || index >= rows.length) throw new Error("that comment is already gone");
  check(
    await run.reportResult(
      node,
      attempt,
      { rows: rows.filter((_, i) => i !== index) },
      { replace: true },
    ),
  );
}
