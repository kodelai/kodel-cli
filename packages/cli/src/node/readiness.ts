/**
 * Whether a node can work on its own, with nobody at its terminal (`GET /v1/node/readiness`, `kodel daemon check`,
 * `docs/daemon.md`, "On a server"): the machine (its platform, git), each engine (installed, signed in), and each
 * registered project (git reaches its repository, the folder its agents work in is trusted, the node can start an
 * agent there). It is `kodel agent doctor` for the whole node and for a person who is not at the machine: the same
 * probes, every line with what to do about it on that machine.
 *
 * It only reads. The programs it runs are the engines' own (never a program a project's config names) and git; what
 * they print is never passed on, only kodel's words about it (a sign-in probe names an account, git's errors may
 * hold an address with a credential in it).
 */
import { readFile } from "node:fs/promises";
import { pluginPlace, type SecretView } from "@kodel-ai/local";
import type {
  EngineView,
  NodeReadiness,
  ReadinessGroup,
  ReadinessItem,
} from "@kodel-ai/node-client";
import { redactText } from "@kodel-ai/pipeline-core";
import { agentProfile, versionOlder } from "../agent-profiles";
import type { Exec } from "../claude-worker";
import { type ProbeOptions, probeEngines } from "../engine-probe";
import type { PreflightResult } from "../worker-launcher";
import { execChild } from "../worker-launcher-session";
import { cloneFailure, type GitRun, gitRunner } from "./project-admin";

/** What the checks of one project need; `open` throws, with the reason, when the project cannot be read. */
export interface ReadinessProjectFacts {
  root: string;
  /** The folder the worktrees of its runs are made in. */
  worktreesDir: string;
  /** The launcher's preflight for a start nobody watches (`unattended`), as `kodel daemon` asks it. */
  preflight(): Promise<PreflightResult>;
}

export interface ReadinessProject {
  id: string;
  open(): Promise<ReadinessProjectFacts>;
}

export interface ReadinessOptions {
  platform: NodeJS.Platform;
  environment: Record<string, string | undefined>;
  /** The registered projects, read afresh at every check. */
  projects(): Promise<ReadinessProject[]>;
  probe?: (options: ProbeOptions) => Promise<EngineView[]>;
  /** Runs an engine's sign-in probe; the real child process by default. */
  exec?: Exec;
  git?: GitRun;
  readText?: (path: string) => Promise<string | undefined>;
  now?: () => number;
  /** How long git may take to reach a repository; 15 s by default. */
  gitTimeoutMs?: number;
  /** Where the voice of manager conversations stands (`docs/voice.md`); absent, no line for it. */
  voice?: () => Promise<ReadinessItem>;
}

const GIT_TIMEOUT_MS = 15_000;
/** An answer is kept this long: a screen opened twice, or by two devices, runs the probes once. */
const KEEP_MS = 10_000;

/** The environment git reaches a remote in: the node has no terminal, so nothing may wait for a password. */
export function noPromptGit(
  environment: Record<string, string | undefined>,
): Record<string, string> {
  return {
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
    ...(environment.GIT_SSH_COMMAND === undefined && environment.GIT_SSH === undefined
      ? { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" }
      : {}),
  };
}

/** An address as it may be shown: no user or password of an `https://` one (an SSH login is a name, and stays). */
export function shownAddress(url: string): string {
  return redactText(url.trim().replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, "$1"));
}

const reasonOf = (error: unknown): string =>
  redactText(error instanceof Error ? error.message : String(error));

const item = (fields: ReadinessItem): ReadinessItem => fields;

/** The machine and its engines: the two groups that do not depend on a project. */
async function machineGroups(options: ReadinessOptions, git: GitRun): Promise<ReadinessGroup[]> {
  const { platform, environment } = options;
  const exec = options.exec ?? execChild;
  const now = options.now ?? Date.now;
  const machine: ReadinessItem[] = [
    item({
      id: "platform",
      label: "Platform",
      state: platform === "win32" ? "problem" : "ok",
      value: platform,
      fix: "agents run on Linux and macOS: run the node there (WSL on Windows)",
    }),
  ];
  const version = await git(["--version"], process.cwd(), GIT_TIMEOUT_MS);
  const gitVersion =
    version.kind === "exit" && version.code === 0
      ? /\d+\.\d+(\.\d+)?/.exec(version.stdout)?.[0]
      : undefined;
  machine.push(
    version.kind === "exit" && version.code === 0
      ? item({ id: "git", label: "git", state: "ok", ...(gitVersion ? { value: gitVersion } : {}) })
      : item({
          id: "git",
          label: "git",
          state: "problem",
          value: "git is not on the PATH of the node",
          fix: "install git and put it on the PATH the node starts with (the unit's Environment=PATH)",
        }),
  );

  const engines: ReadinessItem[] = [];
  if (platform !== "win32") {
    const found = await (options.probe ?? probeEngines)({ environment, platform });
    let usable = 0;
    for (const engine of found) {
      const profile = agentProfile(engine.name);
      const program = profile?.program ?? engine.name;
      if (!engine.found) {
        engines.push(
          item({
            id: `engine:${engine.name}`,
            label: engine.name,
            state: "off",
            value: "not installed",
            fix: `install ${program} on the node's PATH if a project is to use it`,
          }),
        );
        continue;
      }
      const min = profile?.sdkMinVersion;
      const old =
        min !== undefined &&
        engine.version !== undefined &&
        versionOlder(engine.version, min.version) === true;
      engines.push(
        item({
          id: `engine:${engine.name}`,
          label: engine.name,
          state: old ? "problem" : engine.problem === undefined ? "ok" : "unknown",
          value: old
            ? `${engine.version}: older than ${min.version}, which a background agent needs`
            : (engine.version ?? engine.problem ?? "installed"),
          fix: old
            ? `on the node: \`${min.update}\``
            : `run \`${program} --version\` on the node and see what it says`,
        }),
      );
      if (profile === undefined) continue;
      if (profile.signIn !== undefined) {
        // An engine that cannot say whether it is signed in is asked nothing.
        engines.push(
          item({
            id: `signed_in:${engine.name}`,
            label: `${engine.name} signed in`,
            state: "unknown",
            value: profile.signIn.value,
            fix: profile.signIn.fix,
          }),
        );
        usable++;
        continue;
      }
      const auth = await profile.authProbe(exec, now).catch(() => ({ known: false }) as const);
      const signedIn = auth.known && auth.loggedIn;
      if (!auth.known || signedIn) usable++;
      engines.push(
        item({
          id: `signed_in:${engine.name}`,
          label: `${engine.name} signed in`,
          state: !auth.known ? "unknown" : signedIn ? "ok" : "problem",
          ...(auth.known ? {} : { value: `${program} did not say` }),
          fix: auth.known
            ? `on the node, as the user it runs as: \`${profile.auth.login}\``
            : `on the node: \`${profile.auth.status}\`; if it says signed out, \`${profile.auth.login}\``,
        }),
      );
    }
    if (usable === 0) {
      engines.push(
        item({
          id: "engine:any",
          label: "An engine to start agents with",
          state: "problem",
          value: "none is installed and signed in",
          fix: "install claude, codex or opencode on the node and sign it in as the user the node runs as",
        }),
      );
    }
  }
  return [
    { title: "This machine", items: machine },
    ...(engines.length === 0 ? [] : [{ title: "Engines", items: engines }]),
  ];
}

/** Whether git reaches the project's `origin`, as a run's push and a clone on another host would need. */
async function repositoryItem(
  id: string,
  root: string,
  git: GitRun,
  options: ReadinessOptions,
): Promise<ReadinessItem> {
  const timeoutMs = options.gitTimeoutMs ?? GIT_TIMEOUT_MS;
  const base = { id: `repo:${id}`, label: "Git reaches origin" };
  const remote = await git(["remote", "get-url", "origin"], root, timeoutMs);
  if (remote.kind === "missing") {
    return item({
      ...base,
      state: "problem",
      value: "git is not on the PATH of the node",
      fix: "install git on the node",
    });
  }
  if (remote.kind !== "exit" || remote.code !== 0) {
    return item({
      ...base,
      state: "unknown",
      value: "the project has no remote named origin",
      fix: `agents can work, but nothing is pushed: \`git -C ${root} remote add origin <address>\``,
    });
  }
  const address = shownAddress(remote.stdout);
  const reached = await git(
    ["ls-remote", "--exit-code", "origin", "HEAD"],
    root,
    timeoutMs,
    noPromptGit(options.environment),
  );
  if (reached.kind === "exit" && (reached.code === 0 || reached.code === 2)) {
    // 2: the repository answered and has no HEAD yet (an empty one).
    return item({ ...base, state: "ok", value: address });
  }
  if (reached.kind === "timeout") {
    return item({
      ...base,
      state: "problem",
      value: `${address}: git did not answer in ${Math.round(timeoutMs / 1000)} s`,
      fix: `on the node: \`git -C ${root} ls-remote origin\`, and see where it waits (a host key to accept, a password)`,
    });
  }
  const why = cloneFailure(reached.kind === "exit" ? reached.stderr : "");
  const fixes: Record<string, string> = {
    clone_auth:
      "the node asks for no password: set up access for git as the user the node runs as (a deploy key or an SSH key with its host in known_hosts, or a credential helper)",
    clone_unreachable: "check the node's network and DNS, and that the address is right",
    clone_not_found:
      "check the address (`git remote -v`) and that the node's key or token may read the repository",
  };
  const said: Record<string, string> = {
    clone_auth: "git could not sign in",
    clone_unreachable: "git could not reach the host",
    clone_not_found: "no repository there, or this machine may not read it",
  };
  return item({
    ...base,
    state: "problem",
    value: `${address}: ${said[why.code] ?? "git ls-remote did not succeed"}`,
    fix: fixes[why.code] ?? `on the node: \`git -C ${root} ls-remote origin\` and see what it says`,
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A secret that runs out within this many days is said to (the window's Secrets screen warns from the same day). */
const SECRET_WARN_DAYS = 7;

/** The secrets of a project whose end is known and near or past (TASK-PSBC): one row each, none for the rest. */
async function secretItems(
  id: string,
  root: string,
  options: ReadinessOptions,
): Promise<ReadinessItem[]> {
  const now = (options.now ?? Date.now)();
  let list: SecretView[];
  try {
    list = await (await pluginPlace(root, options.environment)).secrets.list();
  } catch {
    return [];
  }
  return list.flatMap((s): ReadinessItem[] => {
    if (s.expires_at === undefined || s.expires_at - now > SECRET_WARN_DAYS * DAY_MS) return [];
    const day = new Date(s.expires_at).toISOString().slice(0, 10);
    const expired = s.expires_at <= now;
    return [
      item({
        id: `secret:${id}:${s.name}`,
        label: `Secret ${s.name}`,
        state: expired ? "problem" : "unknown",
        value: expired ? `expired on ${day}` : `runs out on ${day}`,
        fix: "in the window: the project's settings, Secrets, give it a new value",
      }),
    ];
  });
}

async function projectGroup(
  project: ReadinessProject,
  git: GitRun,
  engines: readonly string[],
  options: ReadinessOptions,
): Promise<ReadinessGroup> {
  const group = (items: ReadinessItem[]): ReadinessGroup => ({
    title: project.id,
    project: project.id,
    items,
  });
  let facts: ReadinessProjectFacts;
  try {
    facts = await project.open();
  } catch (error) {
    return group([
      item({
        id: `open:${project.id}`,
        label: "The project opens",
        state: "problem",
        value: reasonOf(error),
        fix: "on the node: `kodel daemon status` says what is wrong with it",
      }),
    ]);
  }
  const items: ReadinessItem[] = [await repositoryItem(project.id, facts.root, git, options)];
  const readText =
    options.readText ?? ((path: string) => readFile(path, "utf8").catch(() => undefined));
  for (const name of engines) {
    const profile = agentProfile(name);
    if (profile === undefined) continue;
    const trust = await profile
      .trustProbe(facts.worktreesDir, options.environment, readText)
      .catch(() => "unknown" as const);
    items.push(
      item({
        id: `trust:${project.id}:${name}`,
        label: `Folder trusted by ${name}`,
        // Only an agent in a terminal of its own asks (`worker: terminal`); the node's starts of one are refused then.
        state: trust === "trusted" ? "ok" : "unknown",
        value:
          trust === "will_ask"
            ? `${facts.worktreesDir}: ${name} in a terminal would ask first`
            : facts.worktreesDir,
        fix: `only for agents in a terminal (worker: terminal): on the node, start \`${profile.program}\` in ${facts.root} once and accept; kodel never accepts it for you`,
      }),
    );
  }
  items.push(...(await secretItems(project.id, facts.root, options)));
  if (options.platform !== "win32") {
    const verdict = await facts
      .preflight()
      .catch((error: unknown): PreflightResult => ({ ok: false, reason: reasonOf(error) }));
    items.push(
      item({
        id: `start:${project.id}`,
        label: "The node can start an agent",
        state: verdict.ok ? "ok" : "problem",
        ...(verdict.ok
          ? verdict.note === undefined
            ? {}
            : { value: redactText(verdict.note) }
          : { value: redactText(verdict.reason) }),
        fix: `on the node: \`kodel --root ${facts.root} agent doctor\` says each thing that stops it`,
      }),
    );
  }
  return group(items);
}

/** The machine's part of a check: its groups, the engines found there, and the projects to check after it. */
export interface MachineReadiness {
  checked_at: number;
  groups: ReadinessGroup[];
  engines: string[];
  projects: ReadinessProject[];
}

/** The machine and the engines: what every project's group reads too (which engines are there). */
export async function checkMachine(options: ReadinessOptions): Promise<MachineReadiness> {
  const git = options.git ?? gitRunner(options.environment);
  const [machine, projects, voice] = await Promise.all([
    machineGroups(options, git),
    options.projects().catch(() => [] as ReadinessProject[]),
    options.voice?.().catch(
      (): ReadinessItem => ({
        id: "voice",
        label: "Voice",
        state: "unknown",
        value: "its settings could not be read",
        fix: "open Settings → Voice",
      }),
    ),
  ]);
  const groups = voice === undefined ? machine : [...machine, { title: "Voice", items: [voice] }];
  const engines =
    groups
      .find((g) => g.title === "Engines")
      ?.items.filter(
        (i) => i.id.startsWith("engine:") && i.id !== "engine:any" && i.state !== "off",
      )
      .map((i) => i.id.slice("engine:".length)) ?? [];
  return { checked_at: (options.now ?? Date.now)(), groups, engines, projects };
}

/** One project's group, with the engines the machine's part found. */
export function checkProject(
  project: ReadinessProject,
  engines: readonly string[],
  options: ReadinessOptions,
): Promise<ReadinessGroup> {
  return projectGroup(project, options.git ?? gitRunner(options.environment), engines, options);
}

/** One check of the whole node. */
export async function checkReadiness(options: ReadinessOptions): Promise<NodeReadiness> {
  const machine = await checkMachine(options);
  const groups = [
    ...machine.groups,
    ...(await Promise.all(machine.projects.map((p) => checkProject(p, machine.engines, options)))),
  ];
  return {
    ready: groups.every((g) => g.items.every((i) => i.state !== "problem")),
    checked_at: (options.now ?? Date.now)(),
    groups,
  };
}

/** The node's readiness as it serves it, whole or a group at a time (`GET /v1/node/readiness?part=machine|project`). */
export interface Readiness {
  check(): Promise<NodeReadiness>;
  /** The machine's groups and the ids of the projects to ask for next. */
  machine(): Promise<{ checked_at: number; groups: ReadinessGroup[]; projects: string[] }>;
  /** One registered project's group; `undefined` for a project the node does not serve. */
  project(id: string): Promise<ReadinessGroup | undefined>;
}

/**
 * The check as the node serves it: each part one at a time, and an answer kept a few seconds for the next asker. The
 * window asks for the machine, then for every project side by side, and shows each group as it comes in.
 */
export function createReadiness(options: ReadinessOptions): Readiness {
  const now = options.now ?? Date.now;
  const kept = <T>(run: () => Promise<T>, at: (value: T) => number) => {
    let running: Promise<T> | undefined;
    let last: T | undefined;
    return (): Promise<T> => {
      if (last !== undefined && now() - at(last) < KEEP_MS) return Promise.resolve(last);
      running ??= run()
        .then((answer) => {
          last = answer;
          return answer;
        })
        .finally(() => {
          running = undefined;
        });
      return running;
    };
  };
  const whole = kept(
    () => checkReadiness(options),
    (r) => r.checked_at,
  );
  const machine = kept(
    () => checkMachine(options),
    (r) => r.checked_at,
  );
  const projects = new Map<string, () => Promise<{ at: number; group: ReadinessGroup }>>();
  return {
    check: whole,
    async machine() {
      const m = await machine();
      return { checked_at: m.checked_at, groups: m.groups, projects: m.projects.map((p) => p.id) };
    },
    async project(id) {
      const m = await machine();
      const found = m.projects.find((p) => p.id === id);
      if (found === undefined) return undefined;
      let one = projects.get(id);
      if (one === undefined) {
        one = kept(
          async () => ({ at: now(), group: await checkProject(found, m.engines, options) }),
          (r) => r.at,
        );
        projects.set(id, one);
      }
      return (await one()).group;
    },
  };
}
