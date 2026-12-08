/**
 * The sandbox of what a node starts (TASK-M4CA): the agents' engines, the commands and the checks of a run, the
 * commands a manager runs in a working copy. Ported from the runner of Kodel Server (its `sandbox/` module).
 *
 * The engine only knows the vocabulary: the modes, what each mode isolates and what one start asks for. Wrapping a
 * start (a Seatbelt profile, a bubblewrap argv, a container) is an effect and lives in `@kodel-ai/local`, behind
 * `ProcessSandbox`, so a server can bring its own.
 *
 * - `none`: no isolation, the process runs with the node's rights, as before.
 * - `disk`: the file system only (macOS Seatbelt, Linux bubblewrap): the process writes its working copy and a
 *   private home, and reads neither the person's home nor the node's state base. Network and processes are not
 *   isolated.
 * - `docker`: one container per working copy, with limits on memory, processes and CPU.
 */

import type { TemplateSandboxLayer } from "./workspace-template";

export const SANDBOX_MODES = ["none", "disk", "docker"] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

/** The mode a node uses when the person set none (`executor.sandbox` of the registry absent). */
export const DEFAULT_SANDBOX_MODE: SandboxMode = "disk";

/** What a mode isolates: said honestly, so a reader of the readiness or a test does not assume more. */
export interface SandboxCapabilities {
  isolatesFs: boolean;
  isolatesNet: boolean;
  limitsResources: boolean;
}

export const SANDBOX_CAPABILITIES: Readonly<Record<SandboxMode, SandboxCapabilities>> = {
  none: { isolatesFs: false, isolatesNet: false, limitsResources: false },
  disk: { isolatesFs: true, isolatesNet: false, limitsResources: false },
  docker: { isolatesFs: true, isolatesNet: false, limitsResources: true },
};

/** One start, before the sandbox. */
export interface SandboxSpawn {
  /** The program and its arguments; a shell line is `["/bin/sh", "-c", line]`. */
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /**
   * The working copy the process works in and may write: a run's worktree, a session's, the main checkout of a run
   * that has none. `cwd` must be inside it.
   */
  area: string;
  /** The engine this process is (its own sign-in folder is opened); absent for a command or a check. */
  engine?: string;
}

/** What to start in place of the spec. */
export interface SandboxedSpawn {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
}

/**
 * The one seam of every start: the places that start a process know no mode, they ask `wrap` for what to start.
 * `none` returns the spec as it is.
 */
export interface ProcessSandbox {
  readonly mode: SandboxMode;
  readonly capabilities: SandboxCapabilities;
  wrap(spec: SandboxSpawn): SandboxedSpawn;
  /**
   * Where the worker's MCP endpoint (served by the session's holder, outside the sandbox) listens on the host, and the
   * host name the sandboxed engine reaches it by: the loopback for `none` and `disk`; for `docker` the address of the
   * host on the containers' network and `host.docker.internal`.
   */
  endpoint(area: string): { listen: string; connect: string };
  /** Releases what the sandbox keeps for an area (a container, a private home), whoever still uses it. */
  release(area: string): Promise<void>;
  /**
   * Holds what the sandbox keeps for an area while a session works there: released with the last holder, so a session
   * that ends never pulls the container from under another one in the same area. Absent: nothing is kept per area
   * that a session would release.
   */
  hold?(area: string): Promise<{ release(): Promise<void> }>;
  /**
   * A port of the loopback INSIDE the sandbox, reached from the host (an engine that serves its protocol there:
   * codex's app-server, opencode's server): the port on the host's loopback that leads to it. Absent: the sandbox
   * shares the host's loopback (`none`, `disk`) and the port is the same.
   */
  reach?(area: string, port: number): Promise<{ port: number; close(): void }>;
}

/** The person's settings of the sandbox, as the registry keeps them (`executor.sandbox`). */
export interface SandboxSettings {
  mode: SandboxMode;
  /** Folders opened read-only to every sandboxed process (a toolchain outside the system folders). */
  read_paths: string[];
  /** Folders opened read-write (a shared cache); never the home folder or the state base. */
  write_paths: string[];
  docker?: DockerSandboxSettings;
  /**
   * Folders inside which a workspace template's sandbox may open folders of its own (TASK-WS,
   * `executor.sandbox.workspace_paths`): the person's caches, never the home folder or the state base.
   */
  workspace_paths?: string[];
  /** The node's part of each workspace template, by slug (`executor.sandbox.templates`): it only narrows this one. */
  templates?: Record<string, TemplateSandboxLayer>;
}

export interface DockerSandboxSettings {
  /** The image every area runs in: the person's, never an agent's choice. */
  image: string;
  /** `--memory` of a container, as docker spells it (`4g`). */
  memory: string;
  /** `--pids-limit`. */
  pids: number;
  /** `--cpus`. */
  cpus: number;
}

export const DOCKER_SANDBOX_DEFAULTS: Omit<DockerSandboxSettings, "image"> = {
  memory: "4g",
  pids: 1024,
  cpus: 2,
};

export const defaultSandboxSettings = (): SandboxSettings => ({
  mode: DEFAULT_SANDBOX_MODE,
  read_paths: [],
  write_paths: [],
});

/** The environment variable that overrides the mode for one process (tests, a person trying `none` once). */
export const SANDBOX_ENV = "KODEL_SANDBOX";

/** The mode a variable names, or `undefined` for an unset or empty one; throws on a word that is no mode. */
export function sandboxModeFromEnv(value: string | undefined): SandboxMode | undefined {
  if (value === undefined || value === "") return undefined;
  if ((SANDBOX_MODES as readonly string[]).includes(value)) return value as SandboxMode;
  throw new Error(
    `${SANDBOX_ENV}=${JSON.stringify(value)} is not a sandbox mode (one of: ${SANDBOX_MODES.join(", ")})`,
  );
}
