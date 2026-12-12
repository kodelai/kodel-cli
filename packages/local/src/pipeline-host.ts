/**
 * The local `PipelineHost`: pipelines are the YAML files of the project's pipeline folder (under the state base, or
 * `.kodel/pipelines`: `pipeline-store.ts`), runs are kept in `.kodel/runs` (or under `~/.kodel/projects/<project_id>`
 * with `storage: home`). A run keeps a copy of the pipeline it started with, so editing a file never changes a run in
 * flight.
 */

import { mkdir, readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  type Caller,
  ChoiceNeeded,
  canonicalPipeline,
  commandsOf,
  connectorPlan,
  connectorsOfPipeline,
  connectorsUnavailableError,
  diffNodes,
  evaluateConnectorAccess,
  type HistoryAgentLogData,
  type HistoryConfig,
  type HistoryRunData,
  type HistoryRunRow,
  hiddenCharacterProblem,
  isRunId,
  KodelError,
  MAX_PIPELINE_PROPOSAL_BYTES,
  MAX_PIPELINE_PROPOSALS,
  measurePatch,
  type NodeDiff,
  type PipelineChoice,
  type PipelineHost,
  type PipelineInfo,
  type PipelineProblem,
  type PipelineProposalOutcome,
  type PipelineSpec,
  type PluginProposalAsk,
  type PreparedTask,
  parsePipeline,
  placeCall,
  placementFromJournal,
  proposalNameProblem,
  type Registry,
  type ResultReport,
  type RunOrigin,
  type RunReport,
  type RunState,
  type RunTaskLink,
  redactText,
  runSlug,
  type ServedSurface,
  type StartOutcome,
  type StartWorkspace,
  sessionConnectors,
  summarizeRun,
} from "@kodel-ai/pipeline-core";
import { AgentLogWriter, logVisitOf, readStoredAgentLog } from "./agent-log";
import { AgentLogTickers, type Timers } from "./agent-log-ticker";
import { codeHostRunner } from "./code-runner";
import { loadConfig, type ProjectConfig, type WorktreeConfig } from "./config";
import { connectorPlace } from "./connectors/admin";
import { GitSnapshotter, git } from "./git";
import {
  engineStepsRefusal,
  extraChecksOf,
  type HostOptions,
  hashSource,
  hashSpec,
  LocalHost,
  type LocalRun,
  localRegistry,
  normalizeTask,
  type RunCodeTools,
  type RunHostOp,
} from "./host";
import { defaultIntegrityDir, FileIntegrity, type IntegrityStore } from "./integrity";
import {
  type PipelinePlace,
  pipelinePlace,
  pipelineVersions,
  recordPipelineVersion,
  type VersionAuthor,
  withPipelineLock,
} from "./pipeline-store";
import { resolveBase, type StoragePlace, samePlace } from "./storage-paths";
import {
  FileStore,
  META_VERSION,
  type PipelineProposalRecord,
  placeProblem,
  type RunMeta,
  type StoreOptions,
} from "./store";
import { openTaskService } from "./tasks";
import { projectTaskMoves } from "./tasks/move-store";
import { outsideSpans } from "./usage";
import { readWorkspaceRecord } from "./workspace-records";

export interface LocalPipelineHostOptions extends HostOptions {
  /** Keeps an agent's proposal of a plugin on the node (`pipeline_propose_plugin`); without it the tool refuses. */
  proposePlugin?: (input: PluginProposalAsk) => Promise<{ id: string }>;
  /** Where the pipeline files are; found from the project's settings when absent (`pipeline-store.ts`). */
  pipelinesDir?: string;
  /** Instead of the `worktree` section of the project config; mostly for tests. */
  worktree?: WorktreeConfig;
  /** Instead of the `history` section of the project config; mostly for tests. */
  history?: HistoryConfig;
  /**
   * The server asks the config for the place again at each call that opens or starts a run, and
   * refuses when it is no longer the place the server started with (the keys are committed, so a
   * checkout of another branch can change them): nothing is then written to the old place by a
   * server that was told another.
   */
  watchStorage?: () => Promise<StoragePlace>;
  /**
   * Why the history cannot be used (the config names a place that cannot be placed). The server
   * still starts and serves what does not need the history (the pipelines, their documentation);
   * every call that opens, starts or lists runs, or keeps a proposal, answers with this.
   */
  storageError?: KodelError;
  /**
   * Copy the agent's log of the runs on a timer (the interval each run started with), in this process. Only the
   * process that serves the MCP tools asks for it. Timers can be given, for tests; the system's by default.
   */
  agentLogTimer?: boolean | Timers;
  /** How `worker-start.lock` tells its holder and how long it waits; for tests. */
  workerStartLock?: Pick<StoreOptions, "isSame" | "identity" | "workerStartWaitMs" | "sleep">;
}

/**
 * The code host runner of the project (`code-runner.ts`) where the caller gave neither its own work of the code-host
 * nodes nor its own CI tools; none when the state base cannot be found.
 */
function defaultCodeRunner(
  options: LocalPipelineHostOptions,
): { op: RunHostOp; tools: RunCodeTools | undefined } | undefined {
  if (options.runHostOp !== undefined && options.codeTools !== undefined) return undefined;
  const env = options.environment ?? process.env;
  let base: string;
  try {
    base = resolveBase(env);
  } catch {
    return undefined;
  }
  const runner = codeHostRunner({ base, projectRoot: options.root, env });
  return { op: runner.op, tools: runner };
}

/** The methods of the host that read or write the history; see `guardEntryPoints`. */
const ENTRY_POINTS = [
  "open",
  "runSummaries",
  "historyRuns",
  "historyRun",
  "historyAttemptReport",
  "historyAgentLog",
  "proposePipeline",
  "pipelineProposals",
  "pipelineProposal",
  "hasPipelineProposal",
  "discardPipelineProposal",
  "acceptPipelineProposal",
  "seal",
] as const;

export interface StartInput {
  pipeline: string;
  task: string;
  restart: boolean;
  cwd?: string;
  pipeline_version?: "working" | "committed";
  title?: string;
  task_key?: string;
  restart_task?: boolean;
  /** The task's own workspace or a new one (TASK-WS). */
  workspace?: StartWorkspace;
  caller?: Caller;
  surface?: ServedSurface;
  /**
   * How the run is started, set by the path of the call (a TUI key, a web route, a manager's server) and
   * never from a tool's argument: the service's `pipeline_start` does not pass it, and nor does the daemon.
   * `forced` is what the start went ahead of, as the admission found it.
   */
  origin?: RunOrigin;
  /**
   * The run's pipeline must be the one in the last commit: a start nobody watches (the manager, the web UI)
   * never runs a version the person has not committed. Refused with `PipelineNotCommitted` before anything is made.
   */
  committed_only?: boolean;
  /**
   * The coding agent that will drive the run, when the one who starts it also starts that agent (the daemon, a
   * person's start from the TUI or the web): the engine of a check of kind agent that names none (TASK-F8Y4).
   */
  driver_engine?: string;
}

/** `committed_only` found a pipeline file that is not what the last commit has. */
export class PipelineNotCommitted extends Error {
  constructor(
    readonly file: string,
    /** `not_in_head`: the last commit has no such file; `working`: the config would run the working version. */
    readonly why: "not_in_head" | "working",
  ) {
    super(
      why === "not_in_head"
        ? `the pipeline file ${file} is not in the last commit`
        : `the pipeline file ${file} has changes that are not committed and pipeline.uncommitted is working`,
    );
    this.name = "PipelineNotCommitted";
  }
}

interface Loaded {
  file: string;
  spec: PipelineSpec;
  source: string;
  /** The folder it was read from. */
  dir: string;
}

const isPipelineFile = (name: string) => name.endsWith(".yaml") || name.endsWith(".yml");
const stemOf = (file: string) => file.replace(/\.ya?ml$/, "");
/** Pipeline names are lowercase, but a file system may not tell `Foo.yaml` from `foo.yaml`. */
const sameStem = (file: string, name: string) => stemOf(file).toLowerCase() === name;

/** What the agent is given when the person has to say which version of the pipeline the run uses. */
function askWhich(
  found: Loaded,
  file: string,
  committedText: string,
  registry: Registry,
): PipelineChoice {
  const changes = diffNodes(parsePipeline(committedText, { registry }), found.spec);
  const steps = changes.map((c) => `"${c.slug}" (${c.changes.join(", ")})`).join(", ");
  return {
    reason: "pipeline_uncommitted",
    pipeline: found.spec.name,
    file,
    options: ["working", "committed"],
    changes,
    tell_the_person:
      `Nothing was started. Ask the person, in the language they use: the pipeline file ${file} has ` +
      `changes that are not committed${steps ? ` (${steps})` : ""}, and the run works in its own copy of ` +
      "the repository made from the last commit, which does not have them. Should the run use the working " +
      "version (the file as it is now; it is also put into the run's copy, so it goes with the run's changes) " +
      "or the committed version? Do not choose yourself. Then call pipeline_start again with the same " +
      "arguments and pipeline_version set to what they say.",
  };
}

/** A join was entered after branches of a fork had failed: the run's end stands on failed branches. */
function failedBranches(state: RunState): boolean {
  return Object.values(state.forks ?? {}).some(
    (fork) => fork.joined > 0 && Object.values(fork.arrived).some((a) => a.failure !== undefined),
  );
}

/** A run on disk, with its state, or with why it could not be read (`format`: its run-state format, when that is why). */
export interface RunSummary {
  meta: RunMeta;
  state: RunState | undefined;
  unreadable?: { code: string; message: string; format?: number };
  /** The caller asked not to read this run's state (`runSummaries({ skip })`); `state` is absent. */
  skipped?: true;
}

/** A proposed pipeline as the person who accepts it needs to see it. */
export interface PipelineProposalView {
  record: PipelineProposalRecord;
  /** Absent when the stored text is not a pipeline this kodel reads; `refused` says so. */
  spec?: PipelineSpec;
  /** For a change: the pipeline as it is now. */
  current?: PipelineSpec;
  changes?: NodeDiff[];
  /** Every shell command the pipeline would run; `isNew` marks the ones the current pipeline does not have. */
  commands: { where: string; command: string; isNew: boolean }[];
  /** Why it cannot be accepted now, when it cannot. */
  refused?: string;
  /** The hash of the proposed text: passed back when accepting, so what is accepted is what was shown. */
  hash: string;
  /** Where accepting would write, as an absolute path. */
  path: string;
}

export class LocalPipelineHost implements PipelineHost {
  /** Runs keep attachments in their own folder (T-45). */
  readonly attachments = true;
  /** Runs reach the code host of their repository: the agent's CI tools are offered. */
  readonly code: boolean;
  /** The work of the code-host nodes and the agent's CI tools, unless the caller gave its own. */
  private readonly codeRunner: { op: RunHostOp; tools: RunCodeTools | undefined } | undefined;
  /** The kinds of this host: the built-in ones and the `attachment` check, unless the caller gave its own. */
  readonly registry: Registry;
  private readonly store: FileStore;
  private readonly storeRoot: string;
  private readonly hosts = new Map<string, LocalHost>();
  /** What copies the agent's log into the runs: one for the process, since a run can live in more than one host. */
  private readonly agentLog: AgentLogWriter;
  /** The timers that copy it while runs go; none unless this process serves the tools. */
  private readonly agentLogTickers: AgentLogTickers | undefined;
  /** One handle per run, so that work running in this process is shared by every call. */
  private readonly runs = new Map<string, LocalRun>();

  /** Present only where the node keeps proposals of plugins: the service refuses the tool otherwise. */
  readonly proposePlugin?: (input: PluginProposalAsk) => Promise<{ id: string }>;

  constructor(private readonly options: LocalPipelineHostOptions) {
    if (options.proposePlugin !== undefined) this.proposePlugin = options.proposePlugin;
    this.storeRoot = options.storeRoot ?? `${options.root}/.kodel`;
    this.registry = options.engine?.registry ?? localRegistry();
    this.store = new FileStore({
      root: this.storeRoot,
      extraChecks: extraChecksOf(this.registry),
      ...(options.storage ? { place: options.storage } : {}),
      ...(options.rules ? { rules: options.rules } : {}),
      ...options.workerStartLock,
      taskMoves: projectTaskMoves(options.root, options.environment ?? process.env),
    });
    this.guardEntryPoints();
    this.codeRunner = defaultCodeRunner(options);
    this.code = (options.codeTools ?? this.codeRunner?.tools) !== undefined;
    this.agentLog =
      options.agentLog ??
      new AgentLogWriter({
        store: this.store,
        root: options.root,
        rules: options.rules ?? [],
        env: () => options.environment ?? process.env,
        now: options.clock ?? Date.now,
      });
    this.agentLogTickers = options.agentLogTimer
      ? new AgentLogTickers(
          this.agentLog,
          typeof options.agentLogTimer === "object" ? options.agentLogTimer : undefined,
        )
      : undefined;
  }

  /**
   * The calls that read or write the history are the ones a tool of the server ends in, and what
   * they throw goes to an agent as text. With the history under `~/.kodel`, a system error whose path
   * is in that tree (a folder that lost its permissions, a full disk, a tree removed under a running
   * server) leaves as a `CONFIG_INVALID` error without the folder; anything else is left as it is
   * (`placeProblem`). `start` and the runs this host hands out are guarded where they are made.
   */
  private guardEntryPoints(): void {
    const place = this.options.storage;
    if (place?.mode !== "home") return;
    const self = this as unknown as Record<string, unknown>;
    for (const name of ENTRY_POINTS) {
      const original = self[name];
      if (typeof original !== "function") continue;
      self[name] = (...args: unknown[]): unknown => {
        try {
          const result: unknown = original.apply(this, args);
          return result instanceof Promise
            ? result.catch((error: unknown) => {
                throw placeProblem(error, place);
              })
            : result;
        } catch (error) {
          throw placeProblem(error, place);
        }
      };
    }
  }

  /**
   * The place the config names now must be the one this server started with. A config that cannot be
   * read is the business of the call that loads it (`start` refuses it); the others go on.
   */
  private async assertPlace(strict: boolean): Promise<void> {
    if (this.options.storageError !== undefined) throw this.options.storageError;
    const { watchStorage, storage } = this.options;
    if (watchStorage === undefined || storage === undefined) return;
    let now: StoragePlace;
    try {
      now = await watchStorage();
    } catch (error) {
      if (strict) throw error;
      return;
    }
    if (!samePlace(now, storage)) {
      throw new KodelError(
        "CONFIG_INVALID",
        "storage or project_id in the config changed since the server started (a checkout of another branch does this too); restart the server, then run the command again",
      );
    }
  }

  private linkPromise: Promise<RunTaskLink | undefined> | undefined;

  /**
   * The tie between runs and tasks: the one the host was given, else the one the project config
   * asks for. Asked once, and only when a run meets a task; a config that cannot be used for tasks
   * means no tie (the MCP server says why on stderr when it starts).
   */
  taskLink(): Promise<RunTaskLink | undefined> {
    const given = this.options.runTaskLink;
    if (given !== undefined && typeof given !== "function") return Promise.resolve(given);
    this.linkPromise ??= (given ?? (() => this.linkFromConfig()))();
    return this.linkPromise;
  }

  private async linkFromConfig(): Promise<RunTaskLink | undefined> {
    try {
      return (await openTaskService({ storeRoot: this.storeRoot })).runLink;
    } catch {
      return undefined;
    }
  }

  /**
   * Where the pipelines are kept now: the folder given, else the place the project's settings name, read at each call so
   * that a change of the settings applies to the next one. Settings that cannot be read leave the project's folder.
   */
  async pipelinePlace(): Promise<PipelinePlace> {
    const given = this.options.pipelinesDir;
    if (given !== undefined) {
      return {
        dir: given,
        store: "project",
        chosen: true,
        homeDir: given,
        projectDir: given,
        folder: this.storeRoot,
      };
    }
    try {
      return await pipelinePlace(this.options.root, {
        env: this.options.environment ?? process.env,
        dataDir: this.storeRoot,
      });
    } catch {
      const projectDir = join(this.storeRoot, "pipelines");
      return {
        dir: projectDir,
        store: "project",
        chosen: false,
        homeDir: projectDir,
        projectDir,
        folder: this.storeRoot,
      };
    }
  }

  private async dir(): Promise<string> {
    return (await this.pipelinePlace()).dir;
  }

  private async load(): Promise<{ loaded: Loaded[]; problems: PipelineProblem[] }> {
    const dir = await this.dir();
    let files: string[];
    try {
      files = (await readdir(dir)).filter(isPipelineFile).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { loaded: [], problems: [] };
      throw error;
    }
    const loaded: Loaded[] = [];
    const problems: PipelineProblem[] = [];
    for (const file of files) {
      try {
        const source = await readFile(join(dir, file), "utf8");
        const spec = parsePipeline(source, { registry: this.registry });
        const clash = loaded.find((l) => l.spec.name === spec.name);
        if (clash) {
          problems.push({
            file,
            message: `the name "${spec.name}" is already used by ${clash.file}`,
          });
        } else {
          loaded.push({ file, spec, source, dir });
        }
      } catch (error) {
        if (!(error instanceof KodelError)) throw error;
        problems.push({ file, message: error.message });
      }
    }
    return { loaded, problems };
  }

  async list(): Promise<{ pipelines: PipelineInfo[]; problems: PipelineProblem[] }> {
    const { loaded, problems } = await this.load();
    return {
      pipelines: loaded.map(({ spec }) => ({
        name: spec.name,
        version: spec.version,
        ...(spec.description === undefined ? {} : { description: spec.description }),
      })),
      problems,
    };
  }

  /** By the name in the file, or by the file's name without its extension. */
  private async find(name: string): Promise<Loaded | undefined> {
    const { loaded } = await this.load();
    return loaded.find((l) => l.spec.name === name) ?? loaded.find((l) => stemOf(l.file) === name);
  }

  async resolve(name: string): Promise<PipelineSpec | undefined> {
    return (await this.find(name))?.spec;
  }

  async resolveSource(name: string) {
    const found = await this.find(name);
    return found
      ? { spec: found.spec, yaml: found.source, hash: hashSource(found.source) }
      : undefined;
  }

  async proposePipeline(input: {
    yaml: string;
    summary: string;
    name?: string;
  }): Promise<PipelineProposalOutcome> {
    await this.assertPlace(false);
    const refuse = (code: "INVALID_ARGUMENTS" | "PIPELINE_CHANGE_REFUSED", message: string) =>
      ({ ok: false, code, message }) as const;
    if (input.yaml.trim() === "") {
      if (input.name === undefined) {
        return refuse("INVALID_ARGUMENTS", "give the name of the proposal to take back");
      }
      const problem = proposalNameProblem(input.name);
      if (problem !== undefined) return refuse("INVALID_ARGUMENTS", problem);
      const had = await this.store.removePipelineProposal(input.name);
      return { ok: true, status: had ? "withdrawn" : "none", name: input.name };
    }
    if (Buffer.byteLength(input.yaml) > MAX_PIPELINE_PROPOSAL_BYTES) {
      return refuse("INVALID_ARGUMENTS", "the pipeline is too large");
    }
    const hidden = hiddenCharacterProblem(input.yaml);
    if (hidden !== undefined) return refuse("INVALID_ARGUMENTS", hidden);
    // A proposal is the agent's text and is kept as it is, so it may not hold what redaction would take out.
    if (redactText(input.yaml, this.options.rules ?? []) !== input.yaml) {
      return refuse(
        "INVALID_ARGUMENTS",
        "the pipeline contains something that looks like a secret (a key, a token, a password); leave it out",
      );
    }
    let spec: PipelineSpec;
    try {
      spec = parsePipeline(input.yaml, { registry: this.registry });
    } catch (error) {
      if (error instanceof KodelError) {
        return { ok: false, code: error.code, message: error.message };
      }
      throw error;
    }
    const engineRefusal = this.engineRefusal(spec);
    if (engineRefusal)
      return { ok: false, code: engineRefusal.code, message: engineRefusal.message };
    const problem = proposalNameProblem(spec.name);
    if (problem !== undefined) return refuse("INVALID_ARGUMENTS", problem);
    if (input.name !== undefined && input.name !== spec.name) {
      return refuse(
        "INVALID_ARGUMENTS",
        `name is "${input.name}" but the pipeline is named "${spec.name}"`,
      );
    }
    const { loaded, problems } = await this.load();
    const existing = loaded.find((l) => l.spec.name === spec.name);
    const taken =
      loaded.find((l) => sameStem(l.file, spec.name)) ??
      problems.find((p) => sameStem(p.file, spec.name));
    if (!existing && taken) {
      return refuse(
        "PIPELINE_CHANGE_REFUSED",
        `the file ${taken.file} is already there and is not a pipeline named "${spec.name}"; fix or remove it by hand, or name this pipeline differently`,
      );
    }
    if (existing && canonicalPipeline(spec) === canonicalPipeline(existing.spec)) {
      return refuse(
        "PIPELINE_CHANGE_REFUSED",
        `nothing differs from the pipeline "${spec.name}" as it is`,
      );
    }
    const waiting = await this.store.listPipelineProposals();
    if (waiting.length >= MAX_PIPELINE_PROPOSALS && !waiting.some((r) => r.name === spec.name)) {
      return refuse(
        "PIPELINE_CHANGE_REFUSED",
        `${waiting.length} proposals already wait for a person; they have to accept or drop some first`,
      );
    }
    await this.store.writePipelineProposal({
      v: 1,
      name: spec.name,
      kind: existing ? "change" : "new",
      yaml: input.yaml,
      summary: input.summary,
      ...(existing ? { base_hash: hashSource(existing.source) } : {}),
      proposed_at: (this.options.clock ?? Date.now)(),
    });
    return {
      ok: true,
      status: "proposed",
      proposal: {
        name: spec.name,
        kind: existing ? "change" : "new",
        ...(existing ? { changes: diffNodes(existing.spec, spec) } : {}),
        apply: `kodel pipeline proposals apply ${spec.name}`,
      },
    };
  }

  /** The proposals that wait, by name. */
  /**
   * The folders of the repositories a workspace of the node holds now (TASK-WS), for the inbox's requests of a
   * repository; undefined for a workspace the node has no record of.
   */
  workspaceRepos(id: string): string[] | undefined {
    const stateDir = this.options.environment?.KODEL_STATE_DIR;
    const base = resolveBase({
      ...process.env,
      ...(stateDir === undefined ? {} : { KODEL_STATE_DIR: stateDir }),
    });
    try {
      return readWorkspaceRecord(base, id)?.repos.map((r) => r.clone_path);
    } catch {
      // Not known to hold any: the request stays listed.
      return undefined;
    }
  }

  async pipelineProposals(): Promise<PipelineProposalRecord[]> {
    await this.assertPlace(false);
    return this.store.listPipelineProposals();
  }

  /** One proposal as a person sees it before accepting; none if there is no such proposal. */
  async pipelineProposal(name: string): Promise<PipelineProposalView | undefined> {
    const record = await this.store.readPipelineProposal(name);
    if (!record) return undefined;
    const { loaded, problems } = await this.load();
    let path = join(await this.dir(), `${record.name}.yaml`);
    // The record is a file that anything could have put there: it is looked at again, not trusted.
    let spec: PipelineSpec | undefined;
    let unusable: string | undefined = hiddenCharacterProblem(record.yaml);
    if (unusable === undefined) {
      try {
        spec = parsePipeline(record.yaml, { registry: this.registry });
      } catch (error) {
        if (!(error instanceof KodelError)) throw error;
        unusable = `the stored text is not a pipeline this kodel reads (${error.message}); drop it`;
      }
    }
    if (spec === undefined || spec.name !== record.name) {
      return {
        record,
        commands: [],
        refused:
          unusable ?? `the stored text is named "${spec?.name}", not "${record.name}"; drop it`,
        hash: hashSource(record.yaml),
        path,
      };
    }
    const existing = loaded.find((l) => l.spec.name === spec.name);
    let refused: string | undefined;
    if (record.kind === "change") {
      if (!existing) {
        refused = `the pipeline "${record.name}" is no longer there; this was a change of it`;
      } else if (hashSource(existing.source) !== record.base_hash) {
        refused = `the pipeline file ${existing.file} changed after this was proposed; ask the agent to propose again`;
      } else {
        path = join(existing.dir, existing.file);
      }
    } else {
      const taken =
        existing ??
        loaded.find((l) => sameStem(l.file, record.name)) ??
        problems.find((p) => sameStem(p.file, record.name));
      if (taken) {
        refused = `a pipeline or a file named "${record.name}" appeared after this was proposed; ask the agent to propose again`;
      }
    }
    const before = record.kind === "change" ? existing?.spec : undefined;
    const known = new Set(before ? commandsOf(before).map((c) => c.command) : []);
    return {
      record,
      spec,
      ...(before ? { current: before, changes: diffNodes(before, spec) } : {}),
      commands: commandsOf(spec).map((c) => ({ ...c, isNew: !known.has(c.command) })),
      ...(refused === undefined ? {} : { refused }),
      hash: hashSource(record.yaml),
      path,
    };
  }

  /**
   * A person accepts a proposal: the pipeline file is written, all or nothing, and the proposal is
   * dropped. What is written is what `expectedHash` says was shown. Called only by a command that
   * is for a person; the agent has no tool that reaches it.
   */
  async acceptPipelineProposal(
    name: string,
    expectedHash: string,
  ): Promise<{ ok: true; path: string; kind: "new" | "change" } | { ok: false; message: string }> {
    const named = proposalNameProblem(name);
    if (named !== undefined) return { ok: false, message: named };
    // A save of the same pipeline in another window or process must not slip between the check and the write.
    return withPipelineLock((await this.pipelinePlace()).folder, name, () =>
      this.acceptPipelineProposalLocked(name, expectedHash),
    );
  }

  private async acceptPipelineProposalLocked(
    name: string,
    expectedHash: string,
  ): Promise<{ ok: true; path: string; kind: "new" | "change" } | { ok: false; message: string }> {
    const view = await this.pipelineProposal(name);
    if (!view) return { ok: false, message: `no proposal of a pipeline named "${name}" waits` };
    if (view.hash !== expectedHash) {
      return {
        ok: false,
        message:
          "the proposal was modified while you were looking at it; nothing was accepted. Look at it again",
      };
    }
    if (view.refused !== undefined) return { ok: false, message: view.refused };
    // Before anything is written: a pipeline with an engine step this kodel cannot run is not put in place.
    const engineRefusal = view.spec === undefined ? undefined : this.engineRefusal(view.spec);
    if (engineRefusal) return { ok: false, message: engineRefusal.message };
    await mkdir(dirname(view.path), { recursive: true });
    const before =
      view.record.kind === "change"
        ? await readFile(view.path, "utf8").catch(() => undefined)
        : undefined;
    if (view.record.kind === "new") {
      // Linked into place, so a file that appeared since the check is never replaced.
      if (!(await this.store.createFile(view.path, view.record.yaml))) {
        return {
          ok: false,
          message: `a file named ${name}.yaml appeared just now; nothing was written`,
        };
      }
    } else {
      // The file is read once more right before it is replaced: it must still be what was proposed against.
      const now = await readFile(view.path, "utf8").catch(() => undefined);
      if (now === undefined || hashSource(now) !== view.record.base_hash) {
        return { ok: false, message: "the pipeline file changed just now; nothing was written" };
      }
      await this.store.replaceFile(view.path, view.record.yaml);
    }
    await this.store.removePipelineProposal(name);
    await this.keepVersion(name, {
      text: view.record.yaml,
      by: "agent",
      summary: view.record.summary,
      ...(before === undefined ? {} : { before }),
    });
    return { ok: true, path: view.path, kind: view.record.kind };
  }

  /** Whether a proposal is there, readable or not. */
  hasPipelineProposal(name: string): Promise<boolean> {
    return this.store.hasPipelineProposal(name);
  }

  /** A person drops a proposal. */
  discardPipelineProposal(name: string): Promise<boolean> {
    return this.store.removePipelineProposal(name);
  }

  /** Keep a version of a pipeline just written; a failure to keep it does not undo the write. */
  private async keepVersion(
    name: string,
    input: { text: string; by: VersionAuthor; summary?: string; before?: string },
  ): Promise<void> {
    const place = await this.pipelinePlace();
    await recordPipelineVersion(place.folder, name, {
      ...input,
      at: (this.options.clock ?? Date.now)(),
    }).catch(() => undefined);
  }

  /** The versions kept of a pipeline, oldest first. */
  async pipelineVersions(name: string) {
    return pipelineVersions((await this.pipelinePlace()).folder, name).catch(() => []);
  }

  /** One pipeline as it is now: its file, its text and what the engine reads of it. */
  async pipelineFile(
    name: string,
  ): Promise<{ file: string; dir: string; source: string; spec: PipelineSpec } | undefined> {
    return this.find(name);
  }

  /**
   * A person saves a pipeline: the text is read by the engine's own parser first (a pipeline that does not parse, that
   * hides characters, or that has a step this kodel cannot run is not written), it must still be what the person
   * started from (`baseHash`; none for a new pipeline), and a version is kept. Called only by a person's door (the
   * node's API); no agent tool reaches it.
   */
  async savePipeline(input: {
    yaml: string;
    /** The hash of the text the person edited (`hashSource`); absent for a new pipeline. */
    baseHash?: string;
    /** For a new pipeline: its name, which is also its file's. */
    summary?: string;
  }): Promise<
    | { ok: true; name: string; file: string; kind: "new" | "change"; hash: string }
    | { ok: false; code: "invalid" | "conflict" | "exists" | "refused"; message: string }
  > {
    const hidden = hiddenCharacterProblem(input.yaml);
    if (hidden !== undefined) return { ok: false, code: "invalid", message: hidden };
    let spec: PipelineSpec;
    try {
      spec = parsePipeline(input.yaml, { registry: this.registry });
    } catch (error) {
      if (!(error instanceof KodelError)) throw error;
      return { ok: false, code: "invalid", message: error.message };
    }
    const named = proposalNameProblem(spec.name);
    if (named !== undefined) return { ok: false, code: "invalid", message: named };
    const engineRefusal = this.engineRefusal(spec);
    if (engineRefusal) return { ok: false, code: "refused", message: engineRefusal.message };
    // Two saves of one pipeline (two windows, or a save and an accept) must not both pass the check of `baseHash`.
    return withPipelineLock((await this.pipelinePlace()).folder, spec.name, () =>
      this.saveParsedPipeline(spec, input),
    );
  }

  private async saveParsedPipeline(
    spec: PipelineSpec,
    input: { yaml: string; baseHash?: string; summary?: string },
  ): Promise<
    | { ok: true; name: string; file: string; kind: "new" | "change"; hash: string }
    | { ok: false; code: "invalid" | "conflict" | "exists" | "refused"; message: string }
  > {
    const { loaded, problems } = await this.load();
    const existing = loaded.find((l) => l.spec.name === spec.name);
    const dir = await this.dir();
    if (input.baseHash === undefined) {
      const taken =
        existing ??
        loaded.find((l) => sameStem(l.file, spec.name)) ??
        problems.find((p) => sameStem(p.file, spec.name));
      if (taken) {
        return {
          ok: false,
          code: "exists",
          message: `a pipeline or a file named "${spec.name}" is already there; open it and change it instead`,
        };
      }
      const file = `${spec.name}.yaml`;
      await mkdir(dir, { recursive: true });
      if (!(await this.store.createFile(join(dir, file), input.yaml))) {
        return {
          ok: false,
          code: "exists",
          message: `a file named ${file} appeared just now; nothing was written`,
        };
      }
      await this.keepVersion(spec.name, {
        text: input.yaml,
        by: "person",
        ...(input.summary === undefined ? {} : { summary: input.summary }),
      });
      return { ok: true, name: spec.name, file, kind: "new", hash: hashSource(input.yaml) };
    }
    if (!existing || hashSource(existing.source) !== input.baseHash) {
      return {
        ok: false,
        code: "conflict",
        message: existing
          ? "the pipeline changed after you opened it (an agent's proposal accepted, or another window); nothing was written. Open it again"
          : `there is no pipeline named "${spec.name}" here any more (a pipeline's name is kept: change it in a new one)`,
      };
    }
    const path = join(existing.dir, existing.file);
    const now = await readFile(path, "utf8").catch(() => undefined);
    if (now === undefined || hashSource(now) !== input.baseHash) {
      return {
        ok: false,
        code: "conflict",
        message: "the pipeline file changed just now; nothing was written",
      };
    }
    await this.store.replaceFile(path, input.yaml);
    await this.keepVersion(spec.name, {
      text: input.yaml,
      by: "person",
      before: now,
      ...(input.summary === undefined ? {} : { summary: input.summary }),
    });
    return {
      ok: true,
      name: spec.name,
      file: existing.file,
      kind: "change",
      hash: hashSource(input.yaml),
    };
  }

  /** The path of a pipeline file relative to the repository root, `/`-separated; none outside it. */
  private pipelineFileOf(found: Pick<Loaded, "dir" | "file">): string | undefined {
    const path = relative(this.options.root, join(found.dir, found.file));
    if (path === "" || path.startsWith("..") || isAbsolute(path)) return undefined;
    return path.split(sep).join("/");
  }

  /** Why a pipeline with an engine step cannot be proposed or put in place by this kodel. */
  private engineRefusal(spec: PipelineSpec): KodelError | undefined {
    return engineStepsRefusal(spec, {
      engine: { ...this.options.engine, registry: this.registry },
      rules: this.options.rules ?? [],
      platform: this.options.platform ?? process.platform,
      offReason: this.options.engineStepsOffReason,
    });
  }

  private hostFor(
    spec: PipelineSpec,
    source: string | undefined,
    found?: Pick<Loaded, "dir" | "file">,
  ): LocalHost {
    const pipelineFile = found === undefined ? undefined : this.pipelineFileOf(found);
    const key = `${hashSpec(spec)}:${pipelineFile ?? ""}`;
    let host = this.hosts.get(key);
    if (!host) {
      host = new LocalHost(spec, {
        ...this.options,
        engine: { ...this.options.engine, registry: this.registry },
        agentLog: this.agentLog,
        ...(this.agentLogTickers === undefined ? {} : { agentLogTickers: this.agentLogTickers }),
        runTaskLink: () => this.taskLink(),
        ...(this.codeRunner === undefined
          ? {}
          : {
              runHostOp: this.options.runHostOp ?? this.codeRunner.op,
              ...(this.options.codeTools === undefined && this.codeRunner.tools !== undefined
                ? { codeTools: this.codeRunner.tools }
                : {}),
            }),
        ...(source === undefined ? {} : { source }),
        ...(pipelineFile === undefined ? {} : { pipelineFile }),
      });
      this.hosts.set(key, host);
    }
    return host;
  }

  /**
   * Whether the pipeline file differs from the last commit in what it means. The run's worktree is
   * made from that commit, so it does not have the difference. `committed` is undefined when the
   * commit has no such file (a new pipeline) or it is not a pipeline; the worktree has none then.
   */
  private async uncommitted(
    found: Loaded,
    file: string,
  ): Promise<{ committed: string | undefined } | undefined> {
    try {
      if (!(await new GitSnapshotter(this.options.root).isRepo())) return undefined;
      let committed: string | undefined;
      try {
        committed = (await git(["show", `HEAD:./${file}`], this.options.root)).stdout;
      } catch {
        return { committed: undefined };
      }
      if (committed === found.source) return undefined;
      try {
        if (
          canonicalPipeline(parsePipeline(committed, { registry: this.registry })) ===
          canonicalPipeline(found.spec)
        ) {
          return undefined;
        }
      } catch (error) {
        if (!(error instanceof KodelError)) throw error;
        return { committed: undefined };
      }
      return { committed };
    } catch {
      return undefined;
    }
  }

  start(input: StartInput): Promise<StartOutcome> {
    return this.startRun(input).catch((error: unknown) => {
      throw placeProblem(error, this.options.storage);
    });
  }

  private async startRun(input: StartInput): Promise<StartOutcome> {
    await this.assertPlace(true);
    let found = await this.find(input.pipeline);
    if (!found)
      throw new KodelError("UNKNOWN_PIPELINE", `there is no pipeline "${input.pipeline}"`);
    // Looked at before anything is made: a task that cannot be started leaves no worktree behind.
    let prepared: PreparedTask | undefined;
    if (input.restart_task === true && input.task_key === undefined) {
      throw new KodelError("INVALID_ARGUMENTS", "restart_task needs task_key", [
        { path: ["restart_task"], message: "needs task_key" },
      ]);
    }
    if (input.task_key !== undefined) {
      const link = await this.taskLink();
      if (!link) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          "task_key is not available here: tasks are off, tasks.on_run.mode is disabled, or the tracker cannot attach runs",
        );
      }
      prepared = await link.prepare(input.task_key, input.restart_task === true);
    }
    // Starting a task again means a new run, not the finished one coming back.
    const restart = input.restart || input.restart_task === true;
    // Read at each start, so an edit of the config applies to the next run without a restart.
    let loaded: ProjectConfig | undefined;
    const projectConfig = async () => {
      loaded ??= await loadConfig(this.storeRoot);
      return loaded;
    };
    const worktree = this.options.worktree ?? (await projectConfig()).worktree;
    // Fixed here for the run: the host journals it, and a later edit of the config does not reach it.
    const history = this.options.history ?? (await projectConfig()).history;
    let pipelineCopy: { path: string; text: string } | undefined;
    let tellCopy = false;
    const file = this.pipelineFileOf(found);
    // Without a worktree the run works in the working copy, so a start nobody watches cannot get the
    // committed version either: a pipeline that differs from the last commit is refused in any mode.
    if (file !== undefined && input.committed_only === true && worktree.mode !== "auto") {
      const dirt = await this.uncommitted(found, file);
      if (dirt && !(await this.runExists(found.spec.name, { task: input.task, restart }))) {
        throw new PipelineNotCommitted(
          file,
          dirt.committed === undefined ? "not_in_head" : "working",
        );
      }
    }
    if (file !== undefined && worktree.mode === "auto" && this.options.workdirs === undefined) {
      const dirt = await this.uncommitted(found, file);
      if (dirt && !(await this.runExists(found.spec.name, { task: input.task, restart }))) {
        if (dirt.committed === undefined) {
          if (input.committed_only === true) throw new PipelineNotCommitted(file, "not_in_head");
          // Only the working version exists: the worktree has none, so it gets this one.
          pipelineCopy = { path: file, text: found.source };
        } else {
          const choice = input.pipeline_version ?? (await projectConfig()).pipeline.uncommitted;
          if (choice === "ask") {
            throw new ChoiceNeeded(askWhich(found, file, dirt.committed, this.registry));
          }
          if (choice === "working") {
            if (input.committed_only === true) throw new PipelineNotCommitted(file, "working");
            pipelineCopy = { path: file, text: found.source };
            // The run's branch will differ from the last commit in this file: the person is told.
            tellCopy = true;
          } else {
            found = {
              file: found.file,
              dir: found.dir,
              spec: parsePipeline(dirt.committed, { registry: this.registry }),
              source: dirt.committed,
            };
          }
        }
      }
    }
    await this.assertConnectors(found.spec, { task: input.task, restart });
    const { run, reused, terminal, workdir } = await this.hostFor(
      found.spec,
      found.source,
      found,
    ).start(input.task, {
      restart,
      ...(prepared?.key === undefined ? {} : { taskKey: prepared.key }),
      ...(prepared === undefined
        ? {}
        : {
            taskFacts: {
              ...(prepared.labels === undefined ? {} : { labels: prepared.labels }),
              ...(prepared.type === undefined ? {} : { type: prepared.type }),
            },
          }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
      worktree,
      history,
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(pipelineCopy === undefined ? {} : { pipelineCopy }),
      ...(input.caller === undefined ? {} : { caller: input.caller }),
      ...(input.driver_engine === undefined ? {} : { driverEngine: input.driver_engine }),
      ...(input.surface === undefined ? {} : { surface: input.surface }),
      ...(input.origin === undefined ? {} : { origin: input.origin }),
    });
    // An existing run goes on with the pipeline it started with, which may no longer be the file's.
    const known = reused || terminal ? await this.open(run.runId) : this.guard(run);
    if (!known) throw this.unknownRun(run.runId);
    this.runs.set(run.runId, known);
    known.watchAgentLog();
    // Where the run works is what its record says, also for a run picked up again.
    const located = await known.location();
    const where = located && { ...located, path: await known.inProject(located.path) };
    const copied =
      pipelineCopy && workdir && tellCopy
        ? `The pipeline file ${pipelineCopy.path} was put into the run's directory as it is now, so it goes into the run's branch with its other changes.`
        : undefined;
    const note = [workdir?.note, copied].filter((part) => part !== undefined).join(" ");
    const task = await this.tieStart(input.task_key, prepared, known, !reused && !terminal);
    return {
      status: reused ? "reused" : terminal ? "terminal" : "started",
      run: known,
      ...(where ? { workdir: { ...where, ...(note === "" ? {} : { note }) } } : {}),
      ...(task ? { task } : {}),
    };
  }

  /**
   * The run exists: tie it to its task. A tracker that fails is a warning in the answer and a line in
   * the journal; the run goes on. A run that was only picked up again is not tied a second time.
   */
  private async tieStart(
    typed: string | undefined,
    prepared: PreparedTask | undefined,
    run: LocalRun,
    fresh: boolean,
  ): Promise<StartOutcome["task"]> {
    if (typed === undefined || !prepared) return undefined;
    const link = await this.taskLink();
    if (!link) return undefined;
    const key = prepared.key ?? typed;
    if (prepared.key === undefined) {
      return { key, ...(prepared.warning === undefined ? {} : { warning: prepared.warning }) };
    }
    if (!fresh) {
      // The run was there before: it belongs to whatever it was started for.
      return {
        key,
        warning: `this run already existed and was not tied to task ${prepared.key}`,
      };
    }
    const began = await link.begin(prepared.key, run.runId, prepared.restarting);
    await run.apply({
      type: "task_note",
      what: began.failed ? "failed" : prepared.restarting ? "restarted" : "linked",
      task: key,
      ...(began.note === undefined ? {} : { note: began.note }),
      ...(prepared.restarting ? { restarting: true as const } : {}),
    });
    return {
      key,
      ...(prepared.restarting ? { restarted: true as const } : {}),
      ...(began.note === undefined ? {} : { warning: began.note }),
    };
  }

  /** The engine sessions the runs of this process waited for, to name when the server leaves. */
  sessionsNote(): string | undefined {
    const notes = [...this.runs.values()]
      .map((run) => run.sessionsNote())
      .filter((note): note is string => note !== undefined);
    return notes.length === 0 ? undefined : notes.join("; ");
  }

  /**
   * Stop all work this process is running (commands and checks), without reporting anything: the
   * state on disk says the work was interrupted, and a later session starts it again. Called when
   * the server goes away, so no command is left running with nobody to report to.
   */
  stop(): number {
    let stopped = 0;
    for (const run of this.runs.values()) stopped += run.stop();
    this.agentLogTickers?.stopAll();
    this.agentLog.stop();
    return stopped;
  }

  /**
   * Wait for what this process still writes about its runs (the patch of a run that has just ended),
   * but no longer than `ms`. Called when the server goes away, so the record is not cut off by the exit.
   */
  async settle(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    await Promise.all([...this.runs.values()].map((run) => run.settleEndJobs(deadline)));
  }

  /**
   * Run `fn` holding `worker-start.lock` in the lock root (TASK-G8KM, T-44): what a starter of
   * background workers holds from its check that a task is not started to the end of the launch.
   * Taken before `start.lock`, which `start` takes inside. `STATE_LOCKED` after 15 s of waiting.
   */
  withWorkerStartLock<T>(fn: () => Promise<T>): Promise<T> {
    return this.assertPlace(false)
      .then(() => this.store.withWorkerStartLock(fn))
      .catch((error: unknown) => {
        throw placeProblem(error, this.options.storage);
      });
  }

  /** Whether a start for this task would pick up a run that exists, instead of making one. */
  /**
   * A new run whose pipeline asks for a connector it cannot have is refused before anything is made
   * (`CONNECTOR_UNAVAILABLE`, naming each and what the person does), TASK-YX58. A run that goes on is not.
   */
  private async assertConnectors(spec: PipelineSpec, input: { task: string; restart: boolean }) {
    const asked = connectorsOfPipeline(spec, this.registry);
    if (asked.length === 0) return;
    const required = sessionConnectors(asked).filter((ref) => ref.optional !== true);
    if (required.length === 0) return;
    if (await this.runExists(spec.name, input)) return;
    const place = await connectorPlace(this.options.root, this.options.environment ?? process.env);
    const facts = await place.source.facts(
      required.map((r) => r.name),
      place.scope,
      { signal: AbortSignal.timeout(30_000) },
    );
    const { blocking } = connectorPlan(evaluateConnectorAccess(required, facts));
    if (blocking.length > 0) throw connectorsUnavailableError(blocking);
  }

  private async runExists(name: string, input: { task: string; restart: boolean }) {
    const task = normalizeTask(input.task, this.options.rules ?? []);
    if (await this.store.findActive(name, task)) return true;
    return !input.restart && (await this.store.findLatest(name, task)) !== undefined;
  }

  /** The root of another checkout that made the run with this record, when it is not this one. */
  foreignRootOf(meta: RunMeta): string | undefined {
    return this.store.isForeign(meta) ? meta.root : undefined;
  }

  /**
   * Every run on disk, oldest first, with its state when it can be read, and otherwise why not: a
   * run of another run-state format says which format, so a list can show it as that and not as
   * something broken. A run that `skip` names is listed with `skipped` and its state is not read: a
   * caller that polls (`kodel serve`) keeps what it knows of an ended run and does not decode it again.
   */
  async runSummaries(options: { skip?: (runId: string) => boolean } = {}): Promise<RunSummary[]> {
    await this.assertPlace(false);
    const metas = await this.store.listRuns();
    return Promise.all(
      metas.map(async (meta): Promise<RunSummary> => {
        if (options.skip?.(meta.runId) === true) return { meta, state: undefined, skipped: true };
        try {
          return { meta, state: await this.store.readState(meta.runId) };
        } catch (error) {
          const code = error instanceof KodelError ? error.code : "ERROR";
          const message = error instanceof Error ? error.message : String(error);
          const format =
            code === "UNSUPPORTED_FORMAT" ? (await this.store.peekState(meta.runId))?.v : undefined;
          return {
            meta,
            state: undefined,
            unreadable: { code, message, ...(format === undefined ? {} : { format }) },
          };
        }
      }),
    );
  }

  /**
   * The state file of a run as it lies (the hash of its bytes, when it was written), for a reader that
   * names a state it cannot read or waits for the journal to catch up with it.
   */
  stateFile(runId: string): Promise<{ hash: string; mtimeMs: number } | undefined> {
    return this.store.stateFileInfo(runId);
  }

  /** The redaction of this host, project rules included, for what the history tools send to an agent. */
  historyRedact(text: string): string {
    return redactText(text, this.options.rules ?? []);
  }

  private integrityStore: IntegrityStore | undefined;
  private integrity(): IntegrityStore {
    this.integrityStore ??=
      this.options.integrity ??
      new FileIntegrity(
        this.options.integrityDir ?? defaultIntegrityDir(),
        this.storeRoot,
        this.options.storage?.hashKey,
      );
    return this.integrityStore;
  }

  /** The runs of this checkout for the history tools; a run that cannot be read is a row with `unreadable`. */
  async historyRuns(): Promise<HistoryRunRow[]> {
    const rows: HistoryRunRow[] = [];
    for (const { meta, state, unreadable } of await this.runSummaries()) {
      if (this.foreignRootOf(meta) !== undefined) continue;
      const workdir = state?.workdir ?? meta.workdir;
      rows.push({
        run_id: meta.runId,
        pipeline: meta.pipeline,
        slug: meta.slug ?? state?.slug ?? runSlug(undefined, meta.task),
        ...(state?.taskKey === undefined ? {} : { task_key: state.taskKey }),
        status: state
          ? String(state.status)
          : unreadable?.format === undefined
            ? "unreadable"
            : `format ${unreadable.format}`,
        started_at: meta.createdAt,
        ...(workdir === undefined ? {} : { workdir }),
        active: (state?.active ?? []).map((v) => ({
          node: v.node,
          attempt: v.attempt,
          phase: v.phase,
          ...(v.fork === undefined ? {} : { branch: v.fork.branch }),
        })),
        pauses: (state?.pauses ?? []).map((p) => ({
          reason: p.reason,
          node: p.node,
          ...(p.fork === undefined ? {} : { branch: p.fork.branch }),
        })),
        ...(state !== undefined && failedBranches(state) ? { failed_branches: true as const } : {}),
        ...(unreadable === undefined
          ? {}
          : {
              unreadable: {
                code: unreadable.code,
                ...(unreadable.format === undefined ? {} : { format: unreadable.format }),
              },
            }),
      });
    }
    return rows;
  }

  /**
   * One run for the history tools, read from its state and journal only: not through `open`, which needs the kept
   * pipeline copy (a run from before pipelines were kept, or one whose copy was edited, would be refused there),
   * keeps the run in the host's cache and can start work. Nothing is written and no lock is taken.
   */
  async historyRun(
    runId: string,
    options: { patch?: boolean } = {},
  ): Promise<HistoryRunData | undefined> {
    await this.assertPlace(false);
    if (!isRunId(runId)) return undefined;
    const meta = await this.store.readMeta(runId);
    if (!meta || this.store.isForeign(meta)) return undefined;
    // An unreadable state throws with its own code: "unsupported format", "cannot read" and "modified" stay apart.
    const raw = await this.store.readStateRaw(runId);
    if (!raw) return undefined;
    const { state } = raw;
    const journal = await this.store.readJournal(runId);
    const summary = await this.withFindings(runId, summarizeRun(state, journal));
    // The size of the task is measured on the run's patch, as `kodel report` does; a count over many runs asks
    // for none (`patch: false`). A run that did not record changes has no patch to measure, whatever file is there.
    const started = journal.find((r) => r.event === "run_started");
    const changesOff =
      (started?.history as { changes?: { enabled?: boolean } } | undefined)?.changes?.enabled ===
      false;
    const patch =
      options.patch === false || changesOff ? undefined : await this.store.readRunPatch(runId);
    const report =
      options.patch === false
        ? summary
        : {
            ...summary,
            task_size: patch === undefined ? { not_collected: true as const } : measurePatch(patch),
          };
    const workdir = state.workdir ?? meta.workdir;
    const trusted = await this.integrity().trusts(runId, raw.hash);
    const seal =
      state.status === "running" || state.status === "paused"
        ? ("open" as const)
        : await this.store.checkSeal(runId, await this.integrity().get(`${runId}.seal`));
    // The copy of the pipeline kept with the run is held against the hash the state pins it by, as `specFor` does.
    const kept = await this.store.readSpec(runId, state.specHash).catch(() => undefined);
    const pipelineCopy =
      kept === undefined ? "missing" : hashSource(kept) === state.specHash ? "ok" : "modified";
    return {
      pipeline: meta.pipeline,
      report: workdir === undefined ? report : { ...report, workdir },
      format: state.v,
      integrity: trusted === undefined ? "unknown" : trusted ? "ok" : "modified",
      seal,
      pipeline_copy: pipelineCopy,
    };
  }

  /** What an attempt stored as its report: the findings of a step, the comments a person made at a gate. */
  async historyAttemptReport(
    runId: string,
    node: string,
    attempt: number,
  ): Promise<ResultReport | undefined> {
    await this.assertPlace(false);
    if (!isRunId(runId)) return undefined;
    const meta = await this.store.readMeta(runId);
    if (!meta || this.store.isForeign(meta)) return undefined;
    return this.store.readReport(runId, node, attempt).catch(() => undefined);
  }

  /** The findings of each attempt's reports counted by severity; the journal only knows how many rows. */
  private async withFindings(runId: string, report: RunReport): Promise<RunReport> {
    const nodes = await Promise.all(
      report.nodes.map(async (node) => ({
        ...node,
        attempts: await Promise.all(
          node.attempts.map(async (attempt) => {
            if (!attempt.reports?.length) return attempt;
            const stored = await this.store
              .readReport(runId, node.node, attempt.attempt)
              .catch(() => undefined);
            if (!stored) return attempt;
            const findings: Record<string, number> = {};
            for (const row of stored.rows) {
              const severity = typeof row.severity === "string" ? row.severity : "other";
              findings[severity] = (findings[severity] ?? 0) + 1;
            }
            return { ...attempt, findings };
          }),
        ),
      })),
    );
    return { ...report, nodes };
  }

  /**
   * The events of the agent's log that belong to one attempt. The sessions and how far each stored stream may be
   * read come from the journal (`agent_log_saved`), and nothing past that length is shown. A copy pass is booked to
   * the first open step, so which attempt an event belongs to is told by its time against the attempts of the
   * journal, as the tool calls are.
   */
  async historyAgentLog(
    runId: string,
    node: string,
    attempt: number,
  ): Promise<HistoryAgentLogData | undefined> {
    await this.assertPlace(false);
    if (!isRunId(runId)) return undefined;
    const meta = await this.store.readMeta(runId);
    if (!meta || this.store.isForeign(meta)) return undefined;
    const state = await this.store.readState(runId);
    if (!state) return undefined;
    const known = state.nodes[node];
    if (known === undefined) {
      throw new KodelError("UNKNOWN_NODE", `the run has no node "${node}"`, undefined, {
        nodes: Object.keys(state.nodes),
      });
    }
    if (attempt < 1 || attempt > known.attempt) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `node "${node}" has no attempt ${attempt}`,
        undefined,
        { attempts: known.attempt },
      );
    }
    if (state.agentLog === undefined) {
      return {
        not_collected: true,
        reason: state.history?.agent_log?.enabled === false ? "disabled" : "not_captured",
      };
    }
    const journal = await this.store.readJournal(runId);
    const streams = new Map<string, { parent?: string; length: number }>();
    for (const record of journal) {
      if (record.event !== "agent_log_saved" || typeof record.session !== "string") continue;
      const length = typeof record.stream_to === "number" ? record.stream_to : 0;
      const found = streams.get(record.session);
      const parent = typeof record.parent === "string" ? record.parent : found?.parent;
      streams.set(record.session, {
        ...(parent === undefined ? {} : { parent }),
        length: Math.max(found?.length ?? 0, length),
      });
    }
    const now = (this.options.clock ?? Date.now)();
    const agentSteps = state.active.filter((v) => v.phase === "agent");
    const handedIn = [...journal].reverse().find((r) => r.event === "agent_completed");
    const current =
      handedIn !== undefined &&
      typeof handedIn.node === "string" &&
      typeof handedIn.attempt === "number"
        ? { node: handedIn.node, attempt: handedIn.attempt }
        : logVisitOf(state);
    const waits = outsideSpans(journal, now, agentSteps, state.pauses).map((span) => ({
      from: Date.parse(span.from),
      to: Date.parse(span.to),
    }));
    const placement = placementFromJournal(journal, current, now, waits, undefined, agentSteps);
    const sessions: Extract<HistoryAgentLogData, { sessions: unknown }>["sessions"] = [];
    // In a fork the log cannot tell the branches apart: an event placed while more than one agent step was open may
    // belong to a sibling, so the answer then says it is approximate.
    let approximate = false;
    for (const [session, { parent, length }] of streams) {
      // A session name comes from the journal, which can be edited: one that is not a file name is a problem of that
      // stream, as a damaged file is, and not a refusal of the whole call.
      const read = await readStoredAgentLog(this.store, runId, session, length).catch(
        (error: unknown) => {
          if (!(error instanceof KodelError) || error.code !== "INVALID_ARGUMENTS") throw error;
          return {
            ok: false as const,
            problem: "damaged" as const,
            detail: "the journal names a session that is not a file name",
            events: [],
          };
        },
      );
      const events = read.events.filter((event) => {
        const placed = placeCall(Date.parse(event.ts), placement);
        if (placed.kind === "step" && placed.shared) approximate = true;
        return placed.kind === "step" && placed.node === node && placed.attempt === attempt;
      });
      sessions.push({
        session,
        ...(parent === undefined ? {} : { parent }),
        events,
        ...(read.ok ? {} : { problem: { kind: read.problem, detail: read.detail } }),
      });
    }
    return { format: state.v, sessions, attribution: approximate ? "approximate" : "time" };
  }

  /**
   * The pipeline a run is on: the kept version named by the hash in the run's state (which is itself
   * protected), read again and held against that hash. A kept version that was edited or is missing
   * is refused rather than obeyed. A run from before versions were kept is refused by its format.
   */
  private async specFor(
    runId: string,
  ): Promise<{ spec: PipelineSpec; source: string | undefined } | undefined> {
    if (!isRunId(runId)) return undefined;
    const meta = await this.store.readMeta(runId);
    if (!meta) return undefined;
    const state = await this.store.readState(runId);
    if (!state) return undefined;
    if ((meta.v as number) !== META_VERSION) {
      throw new KodelError(
        "UNSUPPORTED_FORMAT",
        `run ${runId} was written ${(meta.v as number) > META_VERSION ? "by a newer kodel" : "before pipelines were kept in versions"} (meta format ${meta.v}, this kodel reads meta format ${META_VERSION}); ${(meta.v as number) > META_VERSION ? "upgrade kodel" : "finish it with the kodel that started it"}`,
      );
    }
    const kept = await this.store.readSpec(runId, state.specHash);
    if (kept === undefined || hashSource(kept) !== state.specHash) {
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the pipeline of run ${runId} is not the one it is pinned to (its kept copy was changed or is missing); restore it before going on`,
      );
    }
    try {
      return { spec: await this.store.parseKept(runId, state.specHash, kept), source: kept };
    } catch (error) {
      if (!(error instanceof KodelError)) throw error;
      // A version that cannot be read is not a version that was modified; say which.
      if (error.code === "UNSUPPORTED_FORMAT") throw error;
      throw new KodelError(
        "STATE_MODIFIED_EXTERNALLY",
        `the pipeline of run ${runId} is not the one it is pinned to (its kept copy is not a pipeline: ${error.message}); restore it before going on`,
      );
    }
  }

  async open(runId: string): Promise<LocalRun | undefined> {
    await this.assertPlace(false);
    // Checked on every call, not only the first: the copy can be edited while the server runs.
    const found = await this.specFor(runId);
    if (!found) return undefined;
    const cached = this.runs.get(runId);
    if (cached) return cached;
    const run = this.guard(this.hostFor(found.spec, found.source).open(runId));
    this.runs.set(runId, run);
    return run;
  }

  /**
   * A run as the callers of this host get it. With the history under `~/.kodel`, a file-system
   * error in any of its operations (the disk is full, the folder lost its permissions, the tree was
   * removed under a running server) leaves as a `CONFIG_INVALID` error without the folder: the
   * answer to a tool goes to an agent, and the folder has the user's name in it. Inside, the run
   * is the same object, so nothing else changes.
   */
  private guard(run: LocalRun): LocalRun {
    const place = this.options.storage;
    if (place?.mode !== "home") return run;
    return new Proxy(run, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          try {
            const result: unknown = value.apply(target, args);
            return result instanceof Promise
              ? result.catch((error: unknown) => {
                  throw placeProblem(error, place);
                })
              : result;
          } catch (error) {
            throw placeProblem(error, place);
          }
        };
      },
    });
  }

  /** Accept the files of a finished run after a deliberate change (`kodel seal`). */
  async seal(runId: string): Promise<void> {
    const run = await this.open(runId);
    if (!run) throw this.unknownRun(runId);
    await run.seal();
  }

  /**
   * A run that is not found. With the history under `~/.kodel` it may be in the other place (the
   * setting was changed, or `KODEL_STATE_DIR` differs between the shell and the server), and the
   * message says so; the default project keeps its plain text.
   */
  private unknownRun(runId: string): KodelError {
    const elsewhere =
      this.options.storage?.mode === "home"
        ? "; with storage: home it may be kept in the other place (storage was changed, or KODEL_STATE_DIR is not the same here and in the server)"
        : "";
    return new KodelError("UNKNOWN_RUN", `there is no run "${runId}"${elsewhere}`);
  }
}
