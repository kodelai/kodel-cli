/**
 * Run-state format 3, the one format this engine reads and writes. It is format 2 (forks: `pauses[]`, `forks`, a
 * fork attribution on visits) with what a project needs to move between hosts later: the state names its project
 * by uuid (`project`) and the epoch of the host that last wrote it (`epoch`); every journal record has a globally
 * unique `id` and the `epoch` of the host that wrote it, and `run_started` names the project. Nothing that holds a
 * credential is ever written (`secret-fields.ts`). Runs of formats 1 and 2 are not read.
 */
import { KodelError } from "../errors";
import { isUuid } from "../project";
import type { JournalRecord, RunState } from "../run";
import { assertNoSecrets } from "../secret-fields";
import type { FormatCapabilities, FormatCodec } from "./types";

export const V3_CAPABILITIES: FormatCapabilities = {
  version: 3,
  forks: true,
  claims: true,
  visitSpec: true,
  keepsDeclaredAfterFailedCheck: true,
  firstDuplicateEdgeWins: false,
  sessionNames: true,
  workerNotes: true,
  executorRole: true,
  decisionSource: true,
  origin: true,
  agentStops: true,
  stopAfterStep: true,
  managerCommands: true,
  attachments: true,
  pipelineFeatures: ["join", "engine", "model", "attachment", "code", "agent_check"],
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isEpoch = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1;

function cannotRead(why: string): KodelError {
  return new KodelError(
    "UNSUPPORTED_FORMAT",
    `a state of run-state format 3 cannot be read: ${why}`,
  );
}

function cannotWrite(why: string): KodelError {
  return new KodelError("UNSUPPORTED_FORMAT_FEATURE", `run-state format 3 cannot hold ${why}`);
}

/** Why a journal record does not fit the format, or `undefined`. */
function recordProblem(record: Record<string, unknown>): string | undefined {
  if (record.v !== 3) return `its format is ${String(record.v)}`;
  if (!isUuid(record.id)) return "it has no record id";
  if (!isEpoch(record.epoch)) return "it has no epoch";
  if (typeof record.seq !== "number" || typeof record.event !== "string") {
    return "it has no seq or event";
  }
  if (record.project !== undefined && !isUuid(record.project)) return "its project is not a uuid";
  return undefined;
}

export const v3Codec: FormatCodec = {
  version: 3,
  capabilities: V3_CAPABILITIES,
  decodeState(raw) {
    if (!isObject(raw)) throw cannotRead("it is not an object");
    if (raw.v !== 3) throw cannotRead(`its format is ${String(raw.v)}`);
    if (typeof raw.runId !== "string") throw cannotRead("it has no run id");
    if (!isEpoch(raw.epoch)) throw cannotRead("it has no epoch");
    if (raw.project !== undefined && !isUuid(raw.project)) {
      throw cannotRead("its project is not a uuid");
    }
    if (!isObject(raw.nodes)) throw cannotRead("it has no nodes");
    if (!Array.isArray(raw.active)) throw cannotRead("it has no list of active visits");
    if (!Array.isArray(raw.pauses)) throw cannotRead("it has no list of pauses");
    return raw as unknown as RunState;
  },
  encodeState(state) {
    if (state.v !== 3) throw cannotWrite(`a state of format ${state.v}`);
    if (!isEpoch(state.epoch)) throw cannotWrite("a state without an epoch");
    if (state.project !== undefined && !isUuid(state.project)) {
      throw cannotWrite("a project that is not a uuid");
    }
    assertNoSecrets(state, `the state of run ${state.runId || "<run>"}`);
    return state;
  },
  // The journal is history, and an agent can write it while the run is open: a line is read as it is, and the
  // seal says whether it was changed. What this engine writes is held to the format by `encodeRecord`.
  decodeRecord(raw) {
    if (!isObject(raw)) throw cannotRead("a journal record is not an object");
    return raw as JournalRecord;
  },
  encodeRecord(record) {
    const problem = recordProblem(record as unknown as Record<string, unknown>);
    if (problem !== undefined) throw cannotWrite(`a journal record where ${problem}`);
    assertNoSecrets(record, `the journal record ${record.event}`);
    return record;
  },
};
