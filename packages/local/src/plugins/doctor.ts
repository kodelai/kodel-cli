/**
 * What is wrong with the plugin sources of a project (`kodel plugin doctor`, the node's
 * `GET /v1/projects/{id}/plugins/doctor`): the same checks for the terminal and the window, so the board's banner and
 * the command never disagree. Trust, options and secrets are read as data; a trusted source is started and its
 * tracker asked (`verify`), and a source that uses the node's GitHub sign-in is checked for one.
 */
import { readGitHubCredential } from "../github-credential";
import { readProjectSettings } from "../project-settings";
import { type PluginPlace, type PluginStatus, pluginStatuses } from "./admin";
import { defaultPluginHost } from "./host-script";
import { pluginTracker } from "./tracker";

export type PluginProblemKind =
  /** It cannot be read: no folder, a bad manifest, options that do not fit. */
  | "broken"
  /** Never trusted, or changed since. */
  | "untrusted"
  /** A variable its manifest reads is not set. */
  | "secrets"
  /** It uses the node's GitHub sign-in and the node is not signed in. */
  | "sign_in"
  /** Its tracker says what is wrong (`verify`), or could not be asked. */
  | "verify";

export interface PluginProblem {
  kind: PluginProblemKind;
  message: string;
  /** The person's command that fixes it, where there is one. */
  command?: string;
}

export interface PluginDoctorEntry {
  id: string;
  source: string;
  state: PluginStatus["state"];
  ok: boolean;
  /** The tracker answered `verify` with nothing wrong; absent when it was not asked. */
  verified?: boolean;
  problems: PluginProblem[];
}

export interface PluginDoctorReport {
  ok: boolean;
  plugins: PluginDoctorEntry[];
}

export interface PluginDoctorOptions {
  /** Only this plugin. */
  id?: string;
  env?: Record<string, string | undefined>;
  /** Replaces the start of the plugin and its `verify` (tests). */
  verify?: (status: PluginStatus) => Promise<{ message: string }[]>;
  timeoutMs?: number;
}

export async function pluginDoctor(
  place: PluginPlace,
  options: PluginDoctorOptions = {},
): Promise<PluginDoctorReport> {
  const env = options.env ?? process.env;
  const statuses = (await pluginStatuses(place)).filter(
    (s) => options.id === undefined || s.id === options.id,
  );
  const signedIn = (await readGitHubCredential(place.base).catch(() => undefined)) !== undefined;
  const plugins: PluginDoctorEntry[] = [];
  for (const s of statuses) {
    const problems: PluginProblem[] = [];
    if (s.state === "broken") {
      problems.push({ kind: "broken", message: s.problem?.message ?? "it cannot be read" });
    } else if (s.state !== "trusted") {
      problems.push({
        kind: "untrusted",
        message:
          s.state === "changed"
            ? `it changed since it was trusted (${(s.changed ?? []).join(", ")})`
            : "it is not trusted",
        command: `kodel plugin trust ${s.id}`,
      });
    }
    const missing = Object.entries(s.secrets ?? {})
      .filter(([, set]) => !set)
      .map(([name]) => name);
    if (missing.length > 0) {
      problems.push({
        kind: "secrets",
        message: `secrets not set: ${missing.join(", ")}`,
        command: `kodel secret set ${missing[0]}`,
      });
    }
    if ((s.summary?.credentials ?? []).includes("github") && !signedIn) {
      problems.push({
        kind: "sign_in",
        message: "it uses the node's GitHub sign-in, and the node is not signed in to GitHub",
      });
    }
    let verified: boolean | undefined;
    if (s.state === "trusted") {
      try {
        const found = options.verify
          ? await options.verify(s)
          : await verifyOf(place, s, env, options.timeoutMs ?? 30_000);
        verified = found.length === 0;
        for (const p of found) problems.push({ kind: "verify", message: p.message });
      } catch (e) {
        verified = false;
        problems.push({
          kind: "verify",
          message: `the tracker could not be asked: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    }
    plugins.push({
      id: s.id,
      source: s.source,
      state: s.state,
      ok: problems.length === 0,
      ...(verified === undefined ? {} : { verified }),
      problems,
    });
  }
  return { ok: plugins.every((p) => p.ok), plugins };
}

async function verifyOf(
  place: PluginPlace,
  s: PluginStatus,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<{ message: string }[]> {
  const settings = await readProjectSettings(place.home);
  const entry = settings.tasks.sources.find((x) => x.kind === `plugin:${s.id}`);
  const adapter = (await pluginTracker({
    id: s.id,
    project: place.project,
    entry: { ...(entry as object), from: s.from } as never,
    store: place.store,
    secrets: place.secrets,
    hostScript: defaultPluginHost(env),
    projectRoot: place.root,
    env: env as NodeJS.ProcessEnv,
  })) as {
    verify?: (o: { signal: AbortSignal }) => Promise<{ message: string }[]>;
    close?: () => Promise<void>;
  };
  try {
    return (await adapter.verify?.({ signal: AbortSignal.timeout(timeoutMs) })) ?? [];
  } finally {
    await adapter.close?.();
  }
}
