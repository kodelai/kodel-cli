/**
 * The sandbox of what a node starts (TASK-M4CA, `docs/sandbox.md`): the mode the person set in the registry
 * (`executor.sandbox`), made into the `ProcessSandbox` every start goes through.
 *
 * A mode that does not work on this machine is an error, never a quiet `none`: a person who asked for isolation must
 * not be left without it unseen. The node starts no agent then, and its readiness says why.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  narrowSandbox,
  type ProcessSandbox,
  SANDBOX_CAPABILITIES,
  SANDBOX_ENV,
  type SandboxedSpawn,
  type SandboxMode,
  type SandboxSettings,
  type SandboxSpawn,
  sandboxModeFromEnv,
} from "@kodel-ai/pipeline-core";
import { sandboxOf } from "@kodel-ai/pipeline-core/node";
import { readRegistry, readRegistrySync } from "../node/registry-file";
import { type BackendMissing, type DetectDeps, detectDiskBackend } from "./detect";
import { DiskSandbox } from "./disk";
import { createDockerSandbox, type DockerDeps, detectDockerBackend } from "./docker";
import { workspaceSandboxSettings } from "./workspace-settings";

export * from "./bwrap";
export * from "./detect";
export * from "./disk";
export * from "./docker";
export * from "./engines";
export * from "./git-paths";
export * from "./leases";
export * from "./policy";
export * from "./programs";
export * from "./seatbelt";
export * from "./sweep";
export * from "./workspace-settings";

/** `none`: the spec as it is. */
export class NoneSandbox implements ProcessSandbox {
  readonly mode = "none" as const;
  readonly capabilities = SANDBOX_CAPABILITIES.none;
  wrap(spec: SandboxSpawn): SandboxedSpawn {
    return { argv: spec.argv, cwd: spec.cwd, env: spec.env };
  }
  endpoint(): { listen: string; connect: string } {
    return { listen: "127.0.0.1", connect: "127.0.0.1" };
  }
  async release(): Promise<void> {}
}

export const noneSandbox: ProcessSandbox = new NoneSandbox();

/** A mode was asked for and its backend does not work here. */
export class SandboxUnavailableError extends Error {
  constructor(
    readonly mode: SandboxMode,
    readonly reason: string,
    readonly hint: string,
  ) {
    super(`the sandbox mode "${mode}" is unavailable: ${reason}; ${hint}`);
    this.name = "SandboxUnavailableError";
  }
}

export interface CreateSandboxInput {
  settings: SandboxSettings;
  stateBase: string;
  /** The node's environment: `KODEL_SANDBOX` there overrides the mode (tests, a person trying a mode once). */
  env?: Record<string, string | undefined>;
}

export interface CreateSandboxDeps {
  detect?: DetectDeps;
  docker?: DockerDeps;
  homeDir?: string;
}

/** A folder of the registry: `~/…` is under the node's home folder. */
export const expandHome = (path: string, home: string): string =>
  path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;

/** The mode in force: the environment's override, else the registry's. */
export function effectiveMode(input: Pick<CreateSandboxInput, "settings" | "env">): SandboxMode {
  return sandboxModeFromEnv((input.env ?? process.env)[SANDBOX_ENV]) ?? input.settings.mode;
}

export function createSandbox(
  input: CreateSandboxInput,
  deps: CreateSandboxDeps = {},
): ProcessSandbox {
  const mode = effectiveMode(input);
  if (mode === "none") return noneSandbox;
  if (mode === "disk") {
    const state = detectDiskBackend(deps.detect);
    if (!state.ok) throw new SandboxUnavailableError("disk", state.reason, state.hint);
    const home = deps.homeDir ?? homedir();
    return new DiskSandbox({
      stateBase: input.stateBase,
      backend: state,
      readPaths: input.settings.read_paths.map((p) => expandHome(p, home)),
      writePaths: input.settings.write_paths.map((p) => expandHome(p, home)),
      homeDir: home,
      ...(input.env?.PATH === undefined ? {} : { pathEnv: input.env.PATH }),
    });
  }
  const docker = input.settings.docker;
  if (docker === undefined) {
    throw new SandboxUnavailableError(
      "docker",
      "executor.sandbox.docker is not set",
      "name the image in executor.sandbox.docker.image",
    );
  }
  const state = detectDockerBackend(docker, deps.docker);
  if (!state.ok) throw new SandboxUnavailableError("docker", state.reason, state.hint);
  return createDockerSandbox({ stateBase: input.stateBase, settings: docker }, deps.docker);
}

/** What the readiness of a node says of its sandbox. */
export interface SandboxReadiness {
  mode: SandboxMode;
  ok: boolean;
  /** The backend that runs it (`seatbelt`, `bwrap`, `docker`); absent for `none` and when it does not work. */
  backend?: string;
  reason?: string;
  hint?: string;
  /** Set by `KODEL_SANDBOX` rather than by the registry. */
  overridden?: boolean;
}

export function sandboxReadiness(
  input: Pick<CreateSandboxInput, "settings" | "env">,
  deps: Pick<CreateSandboxDeps, "detect" | "docker"> = {},
): SandboxReadiness {
  let mode: SandboxMode;
  try {
    mode = effectiveMode(input);
  } catch (error) {
    return {
      mode: input.settings.mode,
      ok: false,
      reason: (error as Error).message,
      hint: `unset ${SANDBOX_ENV}`,
    };
  }
  const overridden = mode !== input.settings.mode ? { overridden: true } : {};
  if (mode === "none") return { mode, ok: true, ...overridden };
  const state: { ok: true; kind: string } | BackendMissing =
    mode === "disk"
      ? detectDiskBackend(deps.detect)
      : input.settings.docker === undefined
        ? {
            ok: false,
            reason: "executor.sandbox.docker is not set",
            hint: "name the image in executor.sandbox.docker.image",
          }
        : detectDockerBackend(input.settings.docker, deps.docker);
  return state.ok
    ? { mode, ok: true, backend: state.kind, ...overridden }
    : { mode, ok: false, reason: state.reason, hint: state.hint, ...overridden };
}

/**
 * The sandbox settings of this node with the mode in force (TASK-M4CA): the registry's `executor.sandbox` (its
 * default `disk` when the block or the file is absent), the mode overridden by `KODEL_SANDBOX` of the environment.
 * A registry that cannot be read is an error: the start is refused rather than left unsandboxed.
 */
export async function sandboxSettingsOf(
  stateBase: string,
  env: Record<string, string | undefined>,
): Promise<SandboxSettings> {
  const settings = sandboxOf(await readRegistry(stateBase));
  return { ...settings, mode: effectiveMode({ settings, env }) };
}

/** How long the settings read from the registry are used before they are read again. */
const SETTINGS_TTL_MS = 5_000;

/**
 * The sandbox of the commands a process runs for agents (TASK-M4CA): the run's commands and checks served to a
 * background agent, the commands a manager runs in a working copy. The registry is read again every few seconds (a
 * person's change applies to the next command), and a sandbox is made once for each set of settings.
 * Throws when the mode's backend does not work here: the command is then refused, never run without it.
 */
export function commandSandbox(input: {
  stateBase: string;
  env: Record<string, string | undefined>;
  homeDir?: string;
}): (area?: string) => ProcessSandbox {
  let read: { at: number; settings: SandboxSettings } | undefined;
  const made = new Map<string, ProcessSandbox>();
  return (area?: string) => {
    const now = Date.now();
    if (read === undefined || now - read.at > SETTINGS_TTL_MS) {
      const raw = sandboxOf(readRegistrySync(input.stateBase));
      read = {
        at: now,
        settings: { ...raw, mode: effectiveMode({ settings: raw, env: input.env }) },
      };
    }
    // A workspace the node made keeps the sandbox of its template (TASK-WS).
    const settings =
      area === undefined
        ? narrowSandbox(read.settings, undefined)
        : workspaceSandboxSettings(input.stateBase, area, read.settings);
    const key = JSON.stringify(settings);
    let sandbox = made.get(key);
    if (sandbox === undefined) {
      sandbox = createSandbox(
        { settings, stateBase: input.stateBase, env: {} },
        input.homeDir === undefined ? {} : { homeDir: input.homeDir },
      );
      made.set(key, sandbox);
    }
    return sandbox;
  };
}
