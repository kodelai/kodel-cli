import type { PipelineProposalView } from "@kodel-ai/local";
import type {
  NodeDiff,
  PipelineSpec,
  RunReport,
  TokenSummary,
  ToolCallsAttempt,
  UsageLine,
} from "@kodel-ai/pipeline-core";

const SHOWN_CHARS = 600;

/**
 * A change of a run's pipeline as text for the person who accepts it: what differs in each step, with
 * the changes to checks first, because a looser check is what the person most needs to see before
 * saying yes. Everything here may have been written by the agent, so it goes through `plain` and is cut.
 */
export function formatChange(
  before: PipelineSpec,
  after: PipelineSpec,
  nodes: NodeDiff[],
  redo: string[] | undefined,
  plain: (text: string) => string,
): string {
  const show = (value: unknown) => {
    const text = plain(JSON.stringify(value) ?? "none");
    return text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}...` : text;
  };
  const oldNode = (slug: string) => before.nodes.find((n) => n.slug === slug);
  const newNode = (slug: string) => after.nodes.find((n) => n.slug === slug);
  const edges = (spec: PipelineSpec, slug: string) =>
    spec.edges.filter((e) => e.from === slug).map((e) => `${e.when} -> ${e.to}`);

  const checks: string[] = [];
  const other: string[] = [];
  for (const { slug, changes } of nodes) {
    const name = plain(slug);
    const was = oldNode(slug);
    const now = newNode(slug);
    if (changes.includes("added") && now) {
      other.push(`+ step "${name}" is added (${plain(now.kind)})`);
      continue;
    }
    if (changes.includes("removed")) {
      other.push(`- step "${name}" is removed; its attempts stay in the history`);
      continue;
    }
    if (!was || !now) continue;
    if (changes.includes("checks")) {
      checks.push(`step "${name}": checks`);
      const length = Math.max(was.checks.length, now.checks.length);
      for (let i = 0; i < length; i++) {
        const a = was.checks[i];
        const b = now.checks[i];
        if (JSON.stringify(a) === JSON.stringify(b)) continue;
        if (a) checks.push(`  - ${show(a)}`);
        if (b) checks.push(`  + ${show(b)}`);
      }
    }
    if (changes.includes("work")) {
      other.push(`step "${name}": work`);
      other.push(`  - ${show({ kind: was.kind, params: was.params, timeout: was.timeout })}`);
      other.push(`  + ${show({ kind: now.kind, params: now.params, timeout: now.timeout })}`);
    }
    if (changes.includes("routing")) {
      other.push(`step "${name}": what happens next and how many attempts it gets`);
      other.push(
        `  - ${show({ edges: edges(before, slug), max_attempts: was.max_attempts, max_consecutive_failures: was.max_consecutive_failures })}`,
      );
      other.push(
        `  + ${show({ edges: edges(after, slug), max_attempts: now.max_attempts, max_consecutive_failures: now.max_consecutive_failures })}`,
      );
    }
  }
  const lines: string[] = [];
  if (checks.length > 0) lines.push("Checks changed:", ...checks.map((l) => `  ${l}`), "");
  if (other.length > 0) lines.push("Other changes:", ...other.map((l) => `  ${l}`), "");
  // A change of a pipeline outside a run has no run to redo anything in.
  if (redo !== undefined) {
    lines.push(
      redo.length > 0
        ? `What happens when you accept:\n${redo.map((l) => `  ${plain(l)}`).join("\n")}`
        : "What happens when you accept: nothing is redone; the new definition is used from now on.",
    );
  }
  return lines.join("\n").trimEnd();
}

/**
 * A pipeline the agent proposed outside a run, as text for the person who accepts it: why, what differs
 * from the file (for a change), every shell command it would run on this machine, and the whole text.
 * The commands are the part that can do harm, so they are listed apart from the text they are in.
 */
export function formatProposal(
  view: PipelineProposalView,
  plain: (text: string) => string,
): string {
  const name = plain(view.record.name);
  const lines = [
    view.record.kind === "new"
      ? `The agent proposed a new pipeline, "${name}".`
      : `The agent proposed another version of the pipeline "${name}".`,
    `Why: ${plain(view.record.summary)}`,
    "",
  ];
  if (view.spec && view.current && view.changes) {
    const diff = formatChange(view.current, view.spec, view.changes, undefined, plain);
    lines.push("What differs, per step:", ...diff.split("\n").map((l) => `  ${l}`), "");
  }
  lines.push(
    view.current
      ? "Commands this pipeline runs on your machine ([new]: not in the pipeline as it is now):"
      : "Commands this pipeline runs on your machine:",
  );
  if (view.commands.length === 0) lines.push("  (none)");
  for (const { where, command, isNew } of view.commands) {
    lines.push(`  ${view.current && isNew ? "[new] " : ""}${plain(where)}: ${plain(command)}`);
  }
  lines.push(
    "",
    "The whole pipeline:",
    ...view.record.yaml.split("\n").map((l) => `  | ${plain(l)}`),
  );
  return lines.join("\n");
}

/** `45 s`, `2m 05s`, `1h 03m`: short enough for a table. */
/**
 * One line about the agent's log. The files are display data outside the seal: the line says `unverified`, and
 * a failure is named by its reason, never as a file that was changed.
 */
export function agentLogLine(report: RunReport["agent_log"]): string {
  if ("not_collected" in report) return `agent log: not_collected (${report.reason})`;
  if (report.sessions === 0) {
    return report.failed.length > 0
      ? `agent log: not_collected (${report.failed.join(", ")})`
      : "agent log: nothing copied yet";
  }
  const parts = [
    `${report.sessions} session(s)`,
    `${report.entries} entries`,
    `${Math.ceil(report.bytes / 1024)} KB`,
    `mode ${report.mode}`,
    `copied ${report.passes.step} time(s) at the end of a step and ${report.passes.tick} on the timer`,
  ];
  if (report.cut > 0) parts.push(`${report.cut} event(s) left out for want of room`);
  if (report.final_pass === false) parts.push("ended in the middle of a step");
  if (report.failed.length > 0) parts.push(`not copied: ${report.failed.join(", ")}`);
  return `agent log: ${parts.join(", ")} (unverified)`;
}

/** What a change of the pipeline did to the run, one entry per step it stood at: `restart impl, recheck b`. */
export function formatEffects(
  effects: { kind: string; node: string }[],
  plain: (text: string) => string,
): string {
  if (effects.length === 0) return "nothing";
  return effects.map((e) => `${plain(e.kind)} ${plain(e.node)}`).join(", ");
}

/** A known cost that is not zero never reads as `$0.0000`: below a hundredth of a cent it says so. */
const dollars = (usd: number): string =>
  usd > 0 && usd < 0.0001 ? "< $0.0001" : `$${usd.toFixed(usd < 1 ? 4 : 2)}`;

const money = (usd: number | null, partial: boolean): string =>
  usd === null ? "cost unknown" : `${partial ? "at least " : ""}${dollars(usd)}`;

const tokenText = (t: TokenSummary): string =>
  `${t.input} in, ${t.output} out, cache ${t.cache_read} read / ${t.cache_write} written (${t.cache_write_1h} for 1 h), ${t.api_calls} call(s)`;

function usageFlags(line: UsageLine): string[] {
  const flags: string[] = [];
  if (line.cost.partial) flags.push("partial (a model without a price)");
  if (line.cost.config) flags.push("priced from the config");
  if (line.cost.long_context) flags.push("long context, cost may be low");
  if (line.last_open) flags.push("last response counted as it stood");
  if (line.incomplete) flags.push("incomplete");
  if (line.subagent) flags.push("includes subagents");
  if (line.dedupe_overflow) flags.push("repeats may be counted twice");
  return flags;
}

/**
 * The usage of the run as lines of text. Every cost is an estimate, said so, with the price table revisions; the
 * total is a lower bound (use after the last pass is not recorded).
 */
export function usageLines(report: RunReport["usage"], plain: (text: string) => string): string[] {
  if ("not_collected" in report) return [`usage: not_collected (${report.reason})`];
  if ("cannot_read" in report) {
    return [`usage: cannot read (written in format ${plain(report.format)}, upgrade kodel)`];
  }
  const total = report.total;
  const flags = usageFlags(total);
  const lines = [
    `usage (estimate, price table ${report.revisions.map(plain).join(", ") || "none"}): ${money(total.cost.usd, total.cost.partial)}, ${tokenText(total.tokens)}`,
    `  at least this much: use after the last step end is not recorded${report.complete ? "" : "; the log was not read to its end yet"}`,
  ];
  if (flags.length > 0) lines.push(`  ${flags.join("; ")}`);
  for (const [model, usage] of Object.entries(total.models)) {
    lines.push(
      `  ${plain(model)}: ${money(usage.usd, usage.partial)}, ${usage.input} in, ${usage.output} out, ${usage.api_calls} call(s)`,
    );
  }
  for (const attempt of report.attempts) {
    const extra = usageFlags(attempt);
    lines.push(
      `  ${plain(attempt.node)} #${attempt.attempt}: ${money(attempt.cost.usd, attempt.cost.partial)}, ${tokenText(attempt.tokens)}${extra.length > 0 ? ` (${extra.join("; ")})` : ""}`,
    );
  }
  if (report.unattributed !== undefined) {
    lines.push(
      `  outside every step (waiting for a person): ${money(report.unattributed.cost.usd, report.unattributed.cost.partial)}, ${tokenText(report.unattributed.tokens)}`,
    );
  }
  if (report.failed.length > 0) lines.push(`  not recorded: ${report.failed.join(", ")}`);
  return lines;
}

const NOT_OBSERVED_TEXT: Record<string, string> = {
  usage_missing: "no clean record of use for this attempt",
  unknown_id: "a model id the report cannot read was among those seen",
  unsupported: "this run or this client keeps no log that is read",
  workers_in_run: "the run had workers; use cannot be told apart by step",
  worker_not_found: "the worker's log was not found or could not be read",
};

/**
 * The steps that asked for a model: what was asked for (`declared`, from the pipeline) against the models the logs
 * show (`derived`). Information only; it changes no route, check or gate.
 */
export function modelLines(report: RunReport["models"], plain: (text: string) => string): string[] {
  if (report === undefined) return [];
  const lines = ["models asked for (information only):"];
  for (const mark of report.marks) {
    const seen = mark.seen.length > 0 ? mark.seen.map(plain).join(", ") : "none";
    const verdict =
      mark.result === "not_observed"
        ? `not observed (${NOT_OBSERVED_TEXT[mark.reason ?? ""] ?? plain(mark.reason ?? "")})`
        : `${mark.result}${mark.by === undefined ? "" : `, by ${mark.by}`}`;
    lines.push(
      `  ${plain(mark.node)} #${mark.attempt}: model ${plain(mark.requested)} requested, seen ${seen} (${verdict})`,
    );
  }
  if (report.no_snapshot) {
    lines.push("  a kept copy of the pipeline could not be read: some steps are not listed");
  }
  return lines;
}

/** The tools of an attempt as `Bash 6, Edit 4`, the most called first; the rest is counted together. */
function toolList(byTool: Record<string, number>, plain: (text: string) => string): string {
  const sorted = Object.entries(byTool).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const shown = sorted.slice(0, 6).map(([tool, n]) => `${plain(tool)} ${n}`);
  const rest = sorted.slice(6).reduce((sum, [, n]) => sum + n, 0);
  return rest > 0 ? [...shown, `${rest} more`].join(", ") : shown.join(", ");
}

function toolCallsAttemptLine(
  label: string,
  attempt: ToolCallsAttempt,
  plain: (text: string) => string,
  /** Rows were cut: a call with no result may have finished, and what is counted from the rows kept is a part. */
  cut: boolean,
): string {
  // Rows are kept up to 200 per attempt and none past the budget: what is counted from them is a part when either held.
  const partial = cut || attempt.omitted > 0;
  const parts = [`${attempt.calls} call(s) (${toolList(attempt.by_tool, plain)})`];
  if (attempt.failed > 0) parts.push(`${attempt.failed} failed`);
  if (attempt.open > 0) {
    parts.push(`${attempt.open} open${cut ? " (or finished after the rows were cut)" : ""}`);
  }
  if (attempt.shared > 0) parts.push(`${attempt.shared} shared with another open step`);
  const own = attempt.lines.filter((l) => l.own === true).length;
  if (own > 0) parts.push(`${own} of the engine's own${partial ? " (of the rows kept)" : ""}`);
  const servers = [
    ...new Set(attempt.lines.flatMap((l) => (l.server === undefined ? [] : [l.server]))),
  ];
  if (servers.length > 0) parts.push(`MCP: ${servers.map(plain).join(", ")}`);
  const longest = attempt.longest.map((l) => `${plain(l.tool)} ${formatDuration(l.ms / 1000)}`);
  return `  ${label}: ${parts.join(", ")}${longest.length > 0 ? `; longest: ${longest.join(", ")}` : ""}`;
}

/**
 * What the agent called, as lines of text: counts per attempt, failures, open calls and the longest ones; every row is in
 * `report --json`. It is what the agent's own log said (it can be edited), so it is said `unverified`, and what no pass
 * ever reads is said too.
 */
export function toolCallsLines(
  report: RunReport["tool_calls"],
  plain: (text: string) => string,
): string[] {
  if (report === undefined) return [];
  if ("not_collected" in report) return [`tool calls: not_collected (${report.reason})`];
  if ("cannot_read" in report) {
    // `format` is a format number, or `reason X` for a reason of a failure that this kodel does not know
    const what = report.format.startsWith("reason ")
      ? `a reason of a newer kodel (${plain(report.format.slice(7))})`
      : `written in format ${plain(report.format)}`;
    return [`tool calls: cannot read (${what}, upgrade kodel)`];
  }
  const lines = ["tool calls (what the agent's own log says; not verified):"];
  for (const attempt of report.attempts) {
    lines.push(
      toolCallsAttemptLine(
        `${plain(attempt.node ?? "?")} #${attempt.attempt ?? "?"}`,
        attempt,
        plain,
        report.rows_cut,
      ),
    );
  }
  if (report.unattributed !== undefined) {
    lines.push(
      toolCallsAttemptLine("outside every step", report.unattributed, plain, report.rows_cut),
    );
  }
  if (report.rows_cut) {
    lines.push(
      "  rows were left out for want of room: durations and failures are unknown for the rest",
    );
  }
  if (report.skipped > 0)
    lines.push(
      `  ${report.skipped} line(s) of the log could not be read (over the limit, or not JSON)`,
    );
  if (report.unjoined > 0) lines.push(`  ${report.unjoined} result(s) have no call in the record`);
  if (!report.complete) lines.push("  the log was not read to its end yet");
  if (report.failed.length > 0) {
    lines.push(`  not recorded: ${report.failed.map(plain).join(", ")}`);
  }
  lines.push(
    "  the final response of the last step, and of a session that ended between steps, is never recorded; the result of an own call says nothing of whether its step passed",
  );
  return lines;
}

export function formatDuration(seconds: number): string {
  const whole = Math.round(seconds);
  if (whole < 60) return `${whole} s`;
  const minutes = Math.floor(whole / 60);
  if (minutes < 60) return `${minutes}m ${String(whole % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/**
 * The report as text for a person. `plain` strips control characters from what came from the agent
 * (a task, a failure reason) so it cannot move the cursor or pass as a line of its own.
 */
export function formatReport(
  report: RunReport,
  plain: (text: string) => string,
  trust?: { integrity: string; seal: string },
): string {
  const lines: string[] = [];
  lines.push(
    `run ${plain(report.runId)}  ${plain(report.status)}  ${plain(report.slug)}  ${plain(report.task)}`,
  );
  if (trust) {
    const fine = trust.integrity !== "modified" && trust.seal !== "modified";
    lines.push(
      fine
        ? `files: integrity ${trust.integrity}, seal ${trust.seal}`
        : `WARNING: the files of this run were changed outside kodel (integrity ${trust.integrity}, seal ${trust.seal}); what follows may not be true`,
    );
  }
  if (report.workdir !== undefined) lines.push(`workdir: ${plain(report.workdir)}`);
  if (report.tracker_task !== undefined) {
    const again = report.tracker_task.restarted ? " (restarted: the task had been done)" : "";
    lines.push(`tracker task: ${plain(report.tracker_task.key)}${again}`);
  }
  if (report.server_roles !== undefined) {
    const { started_by, steps } = report.server_roles;
    const parts = [
      ...(started_by === undefined ? [] : [`started by ${started_by}`]),
      ...(steps.length === 0 ? [] : [`steps served by ${steps.join(", ")}`]),
    ];
    lines.push(`server role: ${parts.join("; ")}`);
  }
  lines.push(
    `total ${formatDuration(report.total_s)}: work ${formatDuration(report.work_s)}, ` +
      `waiting for a person ${formatDuration(report.waiting_s)}` +
      (report.questions === undefined
        ? ""
        : ` (${report.questions.asked} question(s): ${formatDuration(report.questions.waiting_s)})`) +
      (report.forks.length > 0 ? `, busy wall clock ${formatDuration(report.busy_wall_s)}` : ""),
  );
  if (report.failed_branches) {
    lines.push(
      report.status === "completed"
        ? "completed with failed branches: a join was entered after branches of a fork had failed"
        : "branches of a fork failed before their join was entered",
    );
  }
  for (const fork of report.forks) {
    const path = report.critical_path.find((p) => p.fork === fork.fork);
    const chain = path?.attempts.map((a) => `${plain(a.node)}#${a.attempt}`).join(" > ") ?? "";
    lines.push(
      `fork ${plain(fork.fork)} at ${plain(fork.from)} (${fork.branches.map(plain).join(", ")}) -> ${plain(fork.join)}` +
        (fork.failed.length > 0 ? `; failed: ${fork.failed.map(plain).join(", ")}` : "") +
        (fork.unfinished.length > 0
          ? `; still going: ${fork.unfinished.map(plain).join(", ")}`
          : ""),
    );
    if (path) {
      lines.push(
        `  critical path: branch ${plain(path.branch)} ${formatDuration(path.seconds)}${chain ? ` (${chain})` : ""}`,
      );
    }
    for (const overlap of fork.overlaps) {
      lines.push(
        `  ${plain(overlap.branches[0])} and ${plain(overlap.branches[1])} ran together for ${formatDuration(overlap.seconds)}`,
      );
    }
  }
  lines.push(
    `redone: ${report.extra_attempts} extra attempt(s); ${report.restarts} restart(s), ` +
      `${report.pauses} pause(s), ${report.feedback} note(s) from the agent, ` +
      `${report.refused} call(s) refused`,
  );
  lines.push("");
  const width = Math.max(4, ...report.nodes.map((n) => plain(n.node).length));
  lines.push(`${"node".padEnd(width)}  attempts  time`);
  for (const node of report.nodes) {
    const name = plain(node.node).padEnd(width);
    const gate = node.gate ? "  (a person decides)" : "";
    lines.push(
      `${name}  ${String(node.attempts.length).padEnd(8)}  ${formatDuration(node.seconds)}${gate}`,
    );
  }
  const changed = report.nodes.flatMap((node) =>
    node.attempts
      .filter((a) => a.definition_changed)
      .map((a) => `  ${plain(node.node)} #${a.attempt}: ${a.definition_changed?.join(", ")}`),
  );
  if (report.pipeline_changes.length > 0) {
    const checked = new Set(
      report.pipeline_changes.flatMap((c) =>
        c.nodes.filter((n) => n.changes.includes("checks")).map((n) => plain(n.slug)),
      ),
    );
    lines.push("", "the pipeline was changed while the run went:");
    for (const change of report.pipeline_changes) {
      const when = new Date(change.at).toISOString().replace("T", " ").slice(0, 19);
      const steps = change.nodes.map(
        (n) => `${plain(n.slug)} (${n.changes.map(plain).join(", ")})`,
      );
      const how = change.source === "proposal" ? "the agent's proposal" : "a change in the file";
      lines.push(
        `  ${when}  ${how}  ${steps.join(", ") || "no step differs"}  then: ${formatEffects(change.effects, plain)}` +
          (change.by === "agent" ? "  (accepted by the agent on the person's instruction)" : "") +
          (change.reason ? `  (${plain(change.reason)})` : ""),
      );
    }
    if (checked.size > 0) {
      lines.push(
        `  NOTE: the checks of ${[...checked].join(", ")} were changed during this run; what passed may have passed a different check than the pipeline file has now`,
      );
    }
  }
  if (report.agent_decisions.length > 0) {
    lines.push(
      "",
      "decided by the agent, on what it says the person told it (the engine cannot check that):",
    );
    for (const decision of report.agent_decisions) {
      const when = new Date(decision.at).toISOString().replace("T", " ").slice(0, 19);
      const what =
        decision.what === "gate"
          ? `gate ${plain(decision.node ?? "?")}: ${plain(decision.decision ?? "?")}`
          : decision.what === "cancel"
            ? "canceled the run"
            : "accepted a change of the pipeline";
      lines.push(`  ${when}  ${what}  "${plain(decision.instruction).slice(0, 200)}"`);
    }
  }
  if ((report.workers_gone ?? []).length > 0) {
    lines.push("", "background agents that the daemon saw gone:");
    for (const gone of report.workers_gone ?? []) {
      // Local time, as `kodel agent ls`, status and the TUI give the same note.
      const at = new Date(gone.at);
      const when = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")} ${at.toTimeString().slice(0, 5)}`;
      const code = gone.exit_code === undefined ? "" : ` (exit ${gone.exit_code})`;
      lines.push(`  ${when}  ${plain(gone.worker)}  ${plain(gone.reason)}${code}`);
    }
  }
  if (changed.length > 0) {
    lines.push("", "attempts that ran on another definition than the one before:", ...changed);
  }
  if (report.checks.length > 0) {
    lines.push("", "checks:");
    const idWidth = Math.max(5, ...report.checks.map((c) => plain(c.check_id).length));
    lines.push(
      `  ${"check".padEnd(idWidth)}  runs  fails  wrong  changed  after a change`,
      ...report.checks.map((c) => {
        const after =
          c.params_changes === 0
            ? "-"
            : `${c.after_change.passed} passed, ${c.after_change.failed} failed`;
        return `  ${plain(c.check_id).padEnd(idWidth)}  ${String(c.runs).padStart(4)}  ${String(c.fails).padStart(5)}  ${String(c.wrong_check).padStart(5)}  ${String(c.params_changes).padStart(7)}  ${after}`;
      }),
    );
  }
  const reviewed = report.checks.filter((c) => c.rounds !== undefined);
  if (reviewed.length > 0) {
    lines.push("", "review rounds:");
    for (const c of reviewed) {
      const r = c.rounds;
      if (r === undefined) continue;
      const used = r.usage;
      const cost = [
        ...(used?.usd === undefined ? [] : [`$${used.usd.toFixed(4)}`]),
        ...(used?.input === undefined ? [] : [`${used.input} in`]),
        ...(used?.output === undefined ? [] : [`${used.output} out`]),
        ...(used?.total === undefined ? [] : [`${used.total} tokens`]),
      ];
      const person = (["accept", "round", "back"] as const)
        .filter((k) => r.person[k] > 0)
        .map((k) => `${k} ${r.person[k]}`);
      lines.push(
        `  ${plain(c.check_id)}: ${r.run} round(s), ${r.failed} failed, ${r.findings} finding(s); ` +
          `reviewer ${formatDuration(r.seconds)}` +
          (cost.length === 0 ? ", usage not reported" : `, ${cost.join(", ")}`) +
          (r.stopped_by_author > 0 ? `; stopped by the author ${r.stopped_by_author}` : "") +
          (person.length > 0 ? `; the person: ${person.join(", ")}` : ""),
        ...r.rejected.map(
          (x) => `    rejected ${plain(x.finding)}: ${plain(x.reason).slice(0, 200)}`,
        ),
      );
    }
  }
  if (report.task_size !== undefined) {
    const size = report.task_size;
    if ("not_collected" in size) {
      lines.push("", "task size: not_collected");
    } else {
      const top = (items: { files: number }[], name: (i: never) => string) =>
        items
          .slice(0, 5)
          .map((i) => `${plain(name(i as never))} ${i.files}`)
          .join(", ");
      lines.push(
        "",
        `task size: ${size.files} file(s), +${size.added} -${size.removed} lines` +
          (size.binary_files > 0 ? `, ${size.binary_files} binary` : ""),
      );
      if (size.files > 0) {
        lines.push(
          `  directories: ${top(size.top_dirs, (i: { dir: string }) => i.dir)}`,
          `  languages: ${top(size.languages, (i: { ext: string }) => i.ext)}`,
        );
      }
    }
  }
  lines.push(
    "",
    "served" in report.prompts
      ? `prompts: ${report.prompts.served} served`
      : "prompts: not_collected",
    agentLogLine(report.agent_log),
    ...usageLines(report.usage, plain),
    ...modelLines(report.models, plain),
    ...toolCallsLines(report.tool_calls, plain),
  );
  const failures = report.nodes.flatMap((node) =>
    node.attempts
      .filter((a) => a.failure)
      .map(
        (a) =>
          `  ${plain(node.node)} #${a.attempt} ${plain(a.outcome ?? "")}: ${plain(a.failure?.reason ?? "")}`,
      ),
  );
  if (failures.length > 0) {
    lines.push("", "what did not pass:", ...failures.map((f) => f.slice(0, 300)));
  }
  const said = report.nodes.flatMap((node) =>
    node.attempts
      .filter((a) => a.summary)
      .map((a) => `  ${plain(node.node)} #${a.attempt}: ${plain(a.summary ?? "")}`),
  );
  if (said.length > 0) {
    lines.push("", "what the agent said it did:", ...said.map((s) => s.slice(0, 300)));
  }
  if (report.refusals.length > 0) {
    const shown = report.refusals.slice(0, 10).map((r) => {
      const where = r.node ? ` ${plain(r.node)}` : "";
      return `  ${plain(r.about)}${where}: ${plain(r.code)}: ${plain(r.message)}`.slice(0, 300);
    });
    const more = report.refused - shown.length;
    lines.push(
      "",
      "calls the engine refused:",
      ...shown,
      ...(more > 0 ? [`  and ${more} more`] : []),
    );
  }
  return `${lines.join("\n")}\n`;
}
