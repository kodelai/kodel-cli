/**
 * The read-only report of one project's serve work (TASK-G8KM, T-44), printed by `kodel daemon status
 * --project <id>` (TASK-JEGN; `kodel serve --status` printed it before). The loop itself is
 * `createServeDaemon` in `@kodel-ai/local`, run by the node (`node/daemon.ts`).
 */
import {
  createServeDaemon,
  movedWords,
  openTaskService,
  readRegistry,
  readServeStatus,
  type ServeHostPort,
  type ServePlace,
  type ServeTasksPort,
  serveTasksOf,
  soloSlots,
} from "@kodel-ai/local";
import { emptyRegistry, maxAgentsOf } from "@kodel-ai/pipeline-core/node";
import type { ServeStartRule } from "@kodel-ai/pipeline-core/serve";
import { plain } from "./plain";
import { serveLauncherOf } from "./worker-factory";
import type { WorkerLauncher } from "./worker-launcher";

const iso = (ms: number) => new Date(ms).toISOString();

async function openTasks(dataDir: string): Promise<{ tasks?: ServeTasksPort; problem?: string }> {
  try {
    const opened = await openTaskService({ storeRoot: dataDir });
    return { tasks: serveTasksOf(opened.service) };
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

export interface ServeStatusInput {
  root: string;
  dataDir: string;
  host: ServeHostPort;
  launcher: WorkerLauncher;
  /** The project's sessions started by hand that live: they hold places. */
  sessions?: () => Promise<number>;
  place: ServePlace;
  version: string;
  out: (text: string) => void;
  platform?: string;
  now?: number;
}

function ruleLine(rule: ServeStartRule): string {
  const { status, priority, parent, approval } = rule.match;
  return [
    `pipeline ${plain(rule.pipeline)}`,
    ...(status === undefined ? [] : [`status ${status.map(plain).join(",")}`]),
    ...(priority === undefined ? [] : [`priority ${priority.map(plain).join(",")}`]),
    ...(parent === undefined ? [] : [`parent ${plain(parent)}`]),
    `approval ${approval}`,
  ].join(", ");
}

/** What `kodel serve --status` prints. It reads the record, the runs, the worker records and the tasks; it writes nothing. */
export async function printServeStatus(input: ServeStatusInput): Promise<void> {
  const { out } = input;
  const now = input.now ?? Date.now();
  const status = await readServeStatus(input.place, now, {
    ...(input.platform === undefined ? {} : { platform: input.platform as NodeJS.Platform }),
  });
  // A worker is stalled by the quiet time a daemon has watched; with no daemon, by its own.
  const watchedFrom = "record" in status ? status.record.started : 0;
  switch (status.kind) {
    case "off":
    case "unknown":
      out(`serve: ${status.kind} (${plain(status.why)})\n`);
      break;
    default: {
      const r = status.record;
      const why =
        status.kind === "silent"
          ? `; no cycle finished since ${iso(r.cycle_at ?? r.started)}`
          : status.kind === "idle" && r.reason !== undefined
            ? `: ${plain(r.reason)}`
            : "";
      out(`serve: ${status.kind} (pid ${r.pid}, since ${iso(r.started)})${why}\n`);
    }
  }
  out(`state base:  ${plain(input.place.base)}\n`);
  if (
    input.platform === "win32" ||
    (input.platform === undefined && process.platform === "win32")
  ) {
    out("the node starts no agents on Windows: it starts no workers\n");
    return;
  }
  const opened = await openTasks(input.dataDir);
  if (opened.problem !== undefined) {
    out(`tracker:     cannot be opened (${plain(opened.problem)}); no task would start\n`);
  }
  const daemon = createServeDaemon({
    root: input.root,
    storeRoot: input.dataDir,
    host: input.host,
    launcher: serveLauncherOf(input.launcher),
    ...(opened.tasks === undefined ? {} : { tasks: opened.tasks }),
    // Alone: the project's cap and the executor's max_agents, as the registry of this state base says it.
    slots: soloSlots({
      root: input.root,
      env: { ...process.env, KODEL_STATE_DIR: input.place.base },
      maxAgents: async () =>
        maxAgentsOf(await readRegistry(input.place.base).catch(() => emptyRegistry())),
      ...(input.sessions === undefined ? {} : { sessions: input.sessions }),
    }),
    log: () => undefined,
    version: input.version,
    now: () => now,
    quietFrom: watchedFrom,
  });
  let answer: Awaited<ReturnType<typeof daemon.plan>>;
  try {
    answer = await daemon.plan();
  } catch (error) {
    out(
      `plan:        cannot be worked out (${plain(error instanceof Error ? error.message : String(error))})\n`,
    );
    return;
  }
  if (answer.config === "error") {
    out(`config:      ${plain(answer.reason)}; a daemon would be idle\n`);
    return;
  }
  const { rules, plan, limits, grant, sessions } = answer;
  for (const key of answer.moved ?? []) {
    out(`config:      ${plain(movedWords([key]))}; remove it\n`);
  }
  if (!rules.enabled) out("config:      serve.enabled is not true; a daemon would be idle\n");
  // Disabled, a daemon acts on nothing: what waits is what it would take up once enabled.
  const waitLabel = rules.enabled ? "waits:      " : "if enabled: ";
  // The limits at the host: the agents at work (a worker whose run only waits for you holds no place; a
  // session started by hand that lives holds one) against the places this project may use now, and the
  // runs that have a worker against the project's cap of open runs; `alive` is every live agent process.
  const cap = limits.max === undefined ? "none" : String(limits.max);
  const executor =
    grant.max_agents === undefined ? "" : `, the executor's max_agents ${grant.max_agents}`;
  const short =
    grant.short === undefined
      ? ""
      : grant.short === "cap"
        ? "; the project's cap is reached"
        : grant.short === "max_agents"
          ? "; the executor is full"
          : "; another project's turn";
  out(
    `limits:      working ${plan.counts.workers + sessions} (agents.max ${cap}${executor}${short}), sessions started by hand ${sessions}, alive ${plan.counts.alive}, runs with a worker ${plan.counts.runs.length} of ${plan.counts.max_runs}\n`,
  );

  for (const quiet of plan.stalled) {
    const places = [
      ...(quiet.holdsWorker ? ["a worker place"] : []),
      ...(quiet.holdsRun ? ["a run place"] : []),
    ];
    // Only a worker in a terminal of its own can be attached to; a print or sdk worker is read in its logs.
    const look = quiet.look;
    out(
      `stalled:     ${plain(quiet.worker)} (run ${plain(quiet.runId)}): quiet for ${quiet.quietS} s; it holds ${places.length === 0 ? "no place" : places.join(" and ")}; nothing stops it but you: kodel agent ${look} ${plain(quiet.worker)}, or kodel agent stop ${plain(quiet.worker)}\n`,
    );
  }
  if (rules.start.length === 0) out("start rules: none; a daemon only resumes and notes\n");
  rules.start.forEach((rule, i) => {
    out(`${`rule ${i + 1}:`.padEnd(13)}${ruleLine(rule)}\n`);
  });
  if (plan.blocked !== undefined) out(`starts:      blocked: ${plain(plan.blocked)}\n`);
  for (const runId of plan.waiting.resumes) out(`${waitLabel} resume of ${plain(runId)}\n`);
  for (const key of plan.waiting.starts) out(`${waitLabel} start of ${plain(key)}\n`);
  // Both queues in their order with the reason of each place, then what the links hold back (T-45, T-46).
  plan.queues.workers.forEach((entry, i) => {
    out(`worker queue: ${i + 1}. ${plain(entry.runId)}: ${plain(entry.reason)}\n`);
  });
  plan.queues.starts.forEach((entry, i) => {
    out(`start queue: ${i + 1}. ${plain(entry.key)}: ${plain(entry.reason)}\n`);
  });
  for (const held of plan.blocked_tasks) out(`blocked:     ${plain(held.reason)}\n`);
  for (const runId of plan.orphans) {
    out(
      `no agent:    ${plain(runId)}: open run with a task and no agent; any agent continues it with pipeline_next_step\n`,
    );
  }
}
