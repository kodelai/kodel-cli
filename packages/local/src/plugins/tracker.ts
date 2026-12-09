/**
 * A tracker plugin as a task source (TASK-PC62, docs/plans/plugin_design.md, "1. A task tracker"): a
 * `TaskAdapter` of kind `plugin:<id>` whose every method is one call to the plugin's process. The
 * capabilities come from the manifest, so the service knows them without starting anything.
 *
 * A source that is not trusted, missing or broken is still an adapter: a stand-in that answers every
 * call with the reason (`PLUGIN_UNTRUSTED`, `PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`). So the local
 * tracker and the other sources keep working beside it.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type CallOptions,
  KodelError,
  type NewTask,
  type RedactRule,
  redactText,
  type SubtaskRef,
  TASK_CONTRACT,
  type Task,
  type TaskAdapter,
  type TaskAdapterCapabilities,
  type TaskFilter,
  type TaskPatch,
  type TaskProblem,
  type TaskSchema,
  type TaskSummary,
} from "@kodel-ai/pipeline-core";
import { manifestSurfaces, pluginKind } from "@kodel-ai/pipeline-core/plugins";
import { readGitHubCredential } from "../github-credential";
import type { ProjectSecrets } from "../project-secrets";
import { GITHUB_API_ENV, projectRepos } from "./bundled";
import { PluginProcess } from "./process";
import type { PluginEntry, PluginStore } from "./store";

/** What a source allows of creating tasks and moving their status (`off` refuses before any call). */
export type SourcePolicy = "off" | "person" | "agent";

export interface PluginTrackerOptions {
  id: string;
  /** The project's folder relative to the state base (`projects/<id>`, `checkouts/<key>`). */
  project: string;
  entry: PluginEntry;
  store: PluginStore;
  /** The project's secrets: the plugin reads the names of its manifest's `env` from there (TASK-PSBC). */
  secrets: ProjectSecrets;
  hostScript: string;
  /** The project's checkout: its git remotes are the plugin's `host.project.repos`. */
  projectRoot?: string;
  /** The hard deadline of one call: past it the process is killed. */
  timeoutMs?: number;
  /** The project's redaction rules, besides the built-in ones. */
  rules?: RedactRule[];
  /** The node's environment, for the declared variables the secret store does not hold. */
  env?: NodeJS.ProcessEnv;
  /**
   * The node's sign-in of a name the manifest declares in `credentials`, read at each call. By default the node's own
   * GitHub sign-in in the state base (`github-credential.ts`).
   */
  credential?: (name: string) => Promise<string | undefined>;
  /** For tests: run without `--permission`. */
  noPermission?: boolean;
  /**
   * Who may create and move tasks here, as the node keeps it (`policies.ts`); the entry's own values without it.
   * Given apart from the entry: the entry is what the trust pins.
   */
  policies?: { create: SourcePolicy; transition: SourcePolicy };
}

/** After this many crashes in a row the plugin is not started again in this process. */
export const MAX_CRASHES = 3;

const NO_CAPABILITIES: TaskAdapterCapabilities = {
  subtasks: false,
  runs: "none",
  comment: "none",
  fields: false,
  priority: false,
  types: false,
};

const policyOf = (v: unknown): SourcePolicy => (v === "person" || v === "agent" ? v : "off");

/** Build the adapter of a plugin source. Reads data only; the process starts on the first call. */
export async function pluginTracker(o: PluginTrackerOptions): Promise<TaskAdapter> {
  try {
    const prepared = await o.store.prepare(o.project, o.id, o.entry);
    if (!prepared.manifest.tasks) {
      return standIn(
        o.id,
        new KodelError("PLUGIN_INVALID", `plugin "${o.id}" provides no tracker`, undefined, {
          plugin: o.id,
        }),
        NO_CAPABILITIES,
        prefixOf(o.entry),
      );
    }
    return new PluginTrackerAdapter(o, prepared);
  } catch (e) {
    if (e instanceof KodelError)
      return standIn(o.id, e, await capabilitiesIfReadable(o), prefixOf(o.entry));
    throw e;
  }
}

async function capabilitiesIfReadable(o: PluginTrackerOptions): Promise<TaskAdapterCapabilities> {
  try {
    const c = await o.store.inspect(o.project, o.id, o.entry);
    return c.manifest.tasks?.capabilities ?? NO_CAPABILITIES;
  } catch {
    return NO_CAPABILITIES;
  }
}

const prefixOf = (entry: PluginEntry): string | undefined =>
  typeof entry.prefix === "string" ? entry.prefix : undefined;

/** An adapter that only says why the source cannot be used. */
export function standIn(
  id: string,
  reason: KodelError,
  capabilities: TaskAdapterCapabilities = NO_CAPABILITIES,
  prefix?: string,
): TaskAdapter & { reason: KodelError } {
  const fail = async (): Promise<never> => {
    throw reason;
  };
  return {
    contract: TASK_CONTRACT,
    kind: pluginKind(id),
    capabilities,
    reason,
    // A key with this source's prefix gets the reason; any other key is not this source's, so the other
    // sources still resolve theirs.
    resolveKey: async (input: string) => {
      if (prefix !== undefined && input.trim().toUpperCase().startsWith(`${prefix.toUpperCase()}-`))
        throw reason;
      return undefined;
    },
    schema: fail,
    create: fail,
    get: fail,
    list: fail,
    update: fail,
    verify: async () => [{ message: reason.message }],
  };
}

type Prepared = Awaited<ReturnType<PluginStore["prepare"]>>;

class PluginTrackerAdapter implements TaskAdapter {
  readonly contract = TASK_CONTRACT;
  readonly kind: string;
  readonly capabilities: TaskAdapterCapabilities;
  readonly approve?: TaskAdapter["approve"];
  private proc: PluginProcess | undefined;
  private starting: Promise<PluginProcess> | undefined;
  private crashes = 0;
  private disabled: KodelError | undefined;
  private secretValues: string[] = [];
  private readonly create_: SourcePolicy;
  private readonly transition: SourcePolicy;

  constructor(
    private readonly o: PluginTrackerOptions,
    private readonly p: Prepared,
  ) {
    this.kind = pluginKind(o.id);
    this.capabilities = (
      p.manifest.tasks as { capabilities: TaskAdapterCapabilities }
    ).capabilities;
    this.create_ = policyOf(o.policies?.create ?? o.entry.create);
    this.transition = policyOf(o.policies?.transition ?? o.entry.transition);
    if (this.capabilities.provenance) {
      this.approve = (key, seen, opts) =>
        this.call("approve", [key, seen], opts) as Promise<Task | undefined>;
    }
  }

  private rules(): RedactRule[] {
    const literal: RedactRule[] = this.secretValues
      .filter((v) => v.length >= 4)
      .map((v, i) => ({
        name: `plugin_secret_${i}`,
        pattern: new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
      }));
    return [...(this.o.rules ?? []), ...literal];
  }

  private log(line: string): void {
    const dir = join(this.o.store.base, "plugins", "logs");
    const text = `${new Date().toISOString()} ${redactText(line, this.rules())}\n`;
    void mkdir(dir, { recursive: true, mode: 0o700 })
      .then(() => appendFile(join(dir, `${this.o.id}.log`), text, { mode: 0o600 }))
      .catch(() => {});
  }

  private async process(): Promise<PluginProcess> {
    if (this.disabled) throw this.disabled;
    if (this.proc?.alive) return this.proc;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const env = await this.o.secrets.valuesFor(this.p.manifest.env, this.o.env);
      this.secretValues = Object.values(env);
      // The bundled GitHub plugin may be pointed at another API (a fake one in tests); a url, never a secret.
      const api = (this.o.env ?? process.env)[GITHUB_API_ENV];
      if (this.p.bundled && api) env[GITHUB_API_ENV] = api;
      const proc = new PluginProcess({
        plugin: this.o.id,
        hostScript: this.o.hostScript,
        root: this.p.root,
        entry: this.p.entry,
        storageDir: this.p.storageDir,
        env,
        options: this.p.options,
        surfaces: manifestSurfaces(this.p.manifest),
        serve: ["tasks"],
        repos: this.o.projectRoot ? await projectRepos(this.o.projectRoot) : [],
        credentials: this.p.manifest.credentials,
        credential: async (name) => {
          const token = await (this.o.credential
            ? this.o.credential(name)
            : name === "github"
              ? readGitHubCredential(this.o.store.base).then((c) => c?.token)
              : Promise.resolve(undefined));
          // What the plugin is given is redacted from what it logs, like its variables.
          if (token !== undefined && !this.secretValues.includes(token)) {
            this.secretValues = [...this.secretValues, token];
          }
          return token;
        },
        ...(() => {
          const prefix = prefixOf(this.o.entry);
          return prefix === undefined ? {} : { prefix };
        })(),
        onLog: (line) => this.log(line),
        onExit: (reason) => {
          if (reason === "test over" || reason === "closed") return;
          this.log(`kodel: the plugin process ended: ${reason}`);
        },
        ...(this.o.noPermission ? { noPermission: true } : {}),
      });
      await proc.start();
      this.proc = proc;
      return proc;
    })();
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async call(method: string, args: unknown[], opts: CallOptions): Promise<unknown> {
    let proc: PluginProcess;
    try {
      proc = await this.process();
    } catch (e) {
      // A plugin that does not start counts as one that crashed: it is not started again at every call for ever.
      this.crash();
      throw e;
    }
    try {
      const result = await proc.request(
        `tasks.${method}`,
        { args },
        this.o.timeoutMs ?? 30_000,
        opts.signal,
      );
      this.crashes = 0;
      return result;
    } catch (e) {
      if (!proc.alive) this.crash();
      throw e;
    }
  }

  private crash(): void {
    if (this.disabled) return;
    this.crashes += 1;
    if (this.crashes >= MAX_CRASHES) {
      this.disabled = new KodelError(
        "PLUGIN_FAILED",
        `plugin "${this.o.id}" failed ${MAX_CRASHES} times in a row and is off until kodel starts again; kodel plugin doctor ${this.o.id} shows why`,
        undefined,
        { plugin: this.o.id },
      );
    }
  }

  /** Close the process (the node lets the project go, a one-shot command ends). */
  async close(): Promise<void> {
    await this.proc?.stop();
  }

  async resolveKey(input: string, o: CallOptions): Promise<string | undefined> {
    const r = await this.call("resolveKey", [input], o);
    return typeof r === "string" ? r : undefined;
  }

  async schema(query: { key?: string; type?: string }, o: CallOptions): Promise<TaskSchema> {
    return (await this.call("schema", [query], o)) as TaskSchema;
  }

  async create(input: NewTask, o: CallOptions): Promise<Task> {
    if (this.create_ === "off") {
      throw new KodelError(
        "INVALID_TASK",
        `tasks are not created in the source plugin:${this.o.id} (create: off, a policy of the source the node keeps; the person changes it with kodel plugin policy)`,
        undefined,
        { plugin: this.o.id, setting: "create" },
      );
    }
    return (await this.call("create", [input], o)) as Task;
  }

  async get(
    key: string,
    o: CallOptions,
  ): Promise<{ task: Task; subtasks: SubtaskRef[]; subtasks_truncated?: boolean } | undefined> {
    return ((await this.call("get", [key], o)) ?? undefined) as Awaited<
      ReturnType<TaskAdapter["get"]>
    >;
  }

  async list(
    filter: TaskFilter,
    o: CallOptions,
  ): Promise<{ tasks: TaskSummary[]; next?: string; truncated: boolean; problems: TaskProblem[] }> {
    return (await this.call("list", [filter], o)) as Awaited<ReturnType<TaskAdapter["list"]>>;
  }

  async update(
    key: string,
    patch: TaskPatch,
    o: CallOptions,
  ): Promise<{ task: Task; open_subtasks?: number } | undefined> {
    if (patch.status !== undefined && this.transition === "off") {
      throw new KodelError(
        "TASK_TRANSITION_REFUSED",
        `the status of ${key} is not moved from kodel (transition: off for the source plugin:${this.o.id}, a policy the node keeps; the person changes it with kodel plugin policy)`,
        undefined,
        { plugin: this.o.id, setting: "transition" },
      );
    }
    return ((await this.call("update", [key, patch], o)) ?? undefined) as Awaited<
      ReturnType<TaskAdapter["update"]>
    >;
  }

  async verify(o: CallOptions): Promise<TaskProblem[]> {
    const r = await this.call("verify", [], o).catch((e: unknown) => {
      if (e instanceof KodelError && /verify is not provided/.test(e.message)) return [];
      throw e;
    });
    return Array.isArray(r) ? (r as TaskProblem[]) : [];
  }
}
