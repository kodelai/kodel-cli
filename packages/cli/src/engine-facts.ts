/**
 * What the node knows of each engine's program for the engines a project offers (`GET /v1/projects/{id}/engines`):
 * on its PATH and its version (`engine-probe.ts`), and signed in as `kodel agent doctor` checks it: for the sandbox of
 * the agents when there is one (`kodel agent login`), else by the engine's own sign-in probe. Only the profile's own
 * programs are run, never one a project's config names. Kept for a minute: the window asks each time it opens.
 */
import { engineSignedIn, sandboxSettingsOf } from "@kodel-ai/local";
import type { EngineFactsView } from "@kodel-ai/node-client";
import { agentProfile } from "./agent-profiles";
import type { Exec } from "./claude-worker";
import { type ProbeOptions, probeEngines } from "./engine-probe";
import { execChild } from "./worker-launcher-session";

const FACTS_TTL_MS = 60_000;

export interface EngineFactsOptions {
  /** The node's state base: its sandbox settings and the engines' sign-in folders. */
  base: string;
  environment: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** For tests: how programs are found and asked for `--version`, and how a sign-in probe runs. */
  probe?: Pick<ProbeOptions, "find" | "exec">;
  exec?: Exec;
  clock?: () => number;
}

const kept = new Map<string, { at: number; facts: Promise<Record<string, EngineFactsView>> }>();

/** The facts of every engine kodel knows, by name. */
export function engineFacts(options: EngineFactsOptions): Promise<Record<string, EngineFactsView>> {
  const now = (options.clock ?? Date.now)();
  const known = kept.get(options.base);
  if (known !== undefined && now - known.at < FACTS_TTL_MS) return known.facts;
  const facts = factsNow(options);
  kept.set(options.base, { at: now, facts });
  facts.catch(() => kept.delete(options.base));
  return facts;
}

async function factsNow(options: EngineFactsOptions): Promise<Record<string, EngineFactsView>> {
  const exec = options.exec ?? execChild;
  const found = await probeEngines({
    environment: options.environment,
    platform: options.platform,
    ...options.probe,
  });
  const sandbox = await sandboxSettingsOf(options.base, options.environment).catch(() => undefined);
  const boxed = sandbox !== undefined && sandbox.mode !== "none";
  const out: Record<string, EngineFactsView> = {};
  await Promise.all(
    found.map(async (engine) => {
      let signed: EngineFactsView["signed_in"] = "unknown";
      if (engine.found && boxed) {
        // opencode may sign in by a provider's key the person keeps elsewhere: kodel cannot tell.
        signed = engineSignedIn(options.base, engine.name, options.environment)
          ? "yes"
          : engine.name === "opencode"
            ? "unknown"
            : "no";
      } else if (engine.found) {
        const profile = agentProfile(engine.name);
        if (profile !== undefined && profile.signIn === undefined) {
          const probe = await profile
            .authProbe(exec, options.clock ?? Date.now)
            .catch(() => undefined);
          if (probe?.known === true) signed = probe.loggedIn ? "yes" : "no";
        }
      }
      out[engine.name] = {
        installed: engine.found,
        ...(engine.version === undefined ? {} : { version: engine.version }),
        signed_in: signed,
      };
    }),
  );
  return out;
}
