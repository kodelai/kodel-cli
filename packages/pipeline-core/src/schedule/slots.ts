/**
 * The queue at the host (phase 1 of the split of the node into a host and executors): the executor says how many
 * agents it runs at work at once (`max_agents`), a project may have a cap of its own, and the free places are handed
 * out to the projects that want them one at a time, by turns, so a project with a long backlog cannot take every
 * place. Pure: the host reports what each project has at work and wants, and is told how many more it may start.
 */

/** What one project wants of the executor in one of its cycles. */
export interface SlotDemand {
  project: string;
  /** More agents it would start or resume now. */
  wanted: number;
}

/**
 * The free places, handed out by turns: one to each project that still wants one, starting after `after` (the project
 * served last), until the places or the wants run out. The order of `demands` is the order of the turns.
 */
export function allotSlots(input: {
  free: number;
  demands: readonly SlotDemand[];
  after?: string;
}): Map<string, number> {
  const out = new Map<string, number>(input.demands.map((d) => [d.project, 0]));
  const start = input.demands.findIndex((d) => d.project === input.after) + 1;
  const turns = [...input.demands.slice(start), ...input.demands.slice(0, start)];
  let free = Math.max(0, input.free);
  let gave = true;
  while (free > 0 && gave) {
    gave = false;
    for (const demand of turns) {
      if (free === 0) break;
      const had = out.get(demand.project) ?? 0;
      if (had >= demand.wanted) continue;
      out.set(demand.project, had + 1);
      free -= 1;
      gave = true;
    }
  }
  return out;
}

/** One project's report to the host in a cycle of its own. */
export interface SlotReport {
  /** Its agents at work now: runs' agents that work and sessions started by hand that live. */
  working: number;
  /** More agents it would start or resume now, in its own order. */
  wanted: number;
  /** The project's cap (its `agents.max`); absent: only the executor's limit holds. */
  cap?: number;
}

export interface SlotGrant {
  /** How many more agents the project may start or resume now. */
  granted: number;
  /** The most agents of the project at work after them: `working + granted`. */
  max: number;
  /** Why it got fewer than it wanted, when it did: the executor is full, the project's cap, or other projects' turn. */
  short?: "max_agents" | "cap" | "turn";
  /** The executor's limit the answer was made under. */
  max_agents?: number;
}

/** How many looks of the host a report is believed: a project whose cycle stopped reporting stops holding places. */
export const SLOT_REPORT_LOOKS = 3;

interface Held {
  working: number;
  wanted: number;
  cap?: number;
  /** Places handed out at its last report. */
  granted: number;
  /**
   * Places handed out (at a report or by `claim`) and not yet in its `working`. A report keeps them until its
   * `working` grows by as many, so a report made while those agents still start gives them out no second time.
   */
  pending: number;
  /** Looks of the host since a place was last handed out: past `SLOT_REPORT_LOOKS`, one never started is free. */
  pendingAge: number;
  /** Looks of the host since the report. */
  age: number;
}

/**
 * The host's queue of one executor. Each project reports at its cycle and is told how many it may start; between
 * reports the places it was given count as taken. A start made outside the cycles (a person's, a manager's) takes a
 * place at once (`claim`), never waits and may go over the limit (`force`): it is the person's.
 */
export class HostQueue {
  private readonly held = new Map<string, Held>();
  private last: string | undefined;
  /** Projects the host expects a report from, and the looks since the queue began. */
  private expected = new Set<string>();
  private readonly reported = new Set<string>();
  private looks = 0;

  constructor(private readonly capacity: () => number) {}

  /**
   * The projects whose cycles report (the ones the host serves). Until each has reported once, the first to report
   * would take every place before the others' wants are known: places are given only when every one of them has
   * reported, or after `SLOT_REPORT_LOOKS` looks, so one that never reports holds nobody back for long.
   */
  expect(projects: readonly string[]): void {
    this.expected = new Set(projects);
  }

  /** The project's report; the answer is what it may start now. */
  report(project: string, report: SlotReport): SlotGrant {
    const max = this.capacity();
    this.reported.add(project);
    const warming =
      this.looks <= SLOT_REPORT_LOOKS && [...this.expected].some((id) => !this.reported.has(id));
    const others = this.othersWorking(project);
    const before = this.held.get(project);
    const started = before === undefined ? 0 : Math.max(0, report.working - before.working);
    const own: Held = {
      working: report.working,
      wanted: Math.max(0, report.wanted),
      ...(report.cap === undefined ? {} : { cap: report.cap }),
      granted: 0,
      pending: before === undefined ? 0 : Math.max(0, before.pending - started),
      pendingAge: before?.pendingAge ?? 0,
      age: 0,
    };
    this.held.set(project, own);
    const free = Math.max(0, max - others - own.working - own.pending);
    const room =
      own.cap === undefined ? own.wanted : Math.max(0, own.cap - own.working - own.pending);
    const wants = (held: Held): number => {
      const capRoom =
        held.cap === undefined ? Number.POSITIVE_INFINITY : held.cap - held.working - held.pending;
      return Math.max(0, Math.min(held.wanted - held.granted, capRoom));
    };
    const demands = [...this.held.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, held]) => ({ project: id, wanted: id === project ? room : wants(held) }));
    const turn = allotSlots({
      free,
      demands,
      ...(this.last === undefined ? {} : { after: this.last }),
    }).get(project);
    const granted = warming ? 0 : Math.min(own.wanted, room, turn ?? 0);
    own.granted = granted;
    own.pending += granted;
    if (granted > 0) {
      own.pendingAge = 0;
      this.last = project;
    }
    const short =
      granted >= own.wanted
        ? undefined
        : warming
          ? "turn"
          : granted >= room
            ? "cap"
            : free <= granted
              ? "max_agents"
              : "turn";
    return {
      granted,
      max: own.working + granted,
      ...(short === undefined ? {} : { short }),
      max_agents: max,
    };
  }

  /** A start outside the cycles (by a person, a manager or a session started by hand): it takes a place now. */
  claim(project: string, count = 1): void {
    const held = this.held.get(project);
    if (held === undefined) {
      this.held.set(project, {
        working: 0,
        wanted: 0,
        granted: 0,
        pending: count,
        pendingAge: 0,
        age: 0,
      });
      return;
    }
    held.pending += count;
    held.pendingAge = 0;
  }

  /** The project no longer reports (it was turned off or taken away): its places are free. */
  forget(project: string): void {
    this.held.delete(project);
    if (this.last === project) this.last = undefined;
  }

  /** One look of the host: a report older than `SLOT_REPORT_LOOKS` looks no longer holds places. */
  look(): void {
    this.looks += 1;
    for (const [id, held] of this.held) {
      held.age += 1;
      held.pendingAge += 1;
      if (held.pendingAge > SLOT_REPORT_LOOKS) held.pending = 0;
      if (held.age > SLOT_REPORT_LOOKS) this.held.delete(id);
    }
  }

  /** The agents at work (with the places handed out and not yet reported) of every project but `project`. */
  othersWorking(project: string): number {
    let sum = 0;
    for (const [id, held] of this.held) if (id !== project) sum += held.working + held.pending;
    return sum;
  }

  /** The executor's load: its limit, the agents at work over every project, and each project's. */
  load(): { max_agents: number; working: number; projects: Record<string, number> } {
    const projects: Record<string, number> = {};
    let working = 0;
    for (const [id, held] of this.held) {
      projects[id] = held.working + held.pending;
      working += held.working + held.pending;
    }
    return { max_agents: this.capacity(), working, projects };
  }
}
