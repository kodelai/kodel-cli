/**
 * `kodel agent doctor` (T-47): whether a background agent can start here, and why not. Seven checks: the
 * platform; can a terminal run; the agent's program (found, its version, signed in; a program the
 * `engines` block names is run only when the block is the committed one); trust of the folder
 * the worktrees are made in; `decisions.dialog` and `decisions.agent`; the `engines` block against the
 * committed one; and the verdict, which is the launcher's own preflight.
 *
 * It only reads, so an agent may run it. It prints kodel's own words and never what a probe printed: the
 * sign-in probe names an account.
 *
 * One line a check: a mark (`✓` holds, `✗` does not, `?` cannot be told), the check, and what was found,
 * dimmed. Under every `✗` and `?` an indented line says what to do about it. The verdict stands apart at
 * the end. Colour only when the output is a terminal and `NO_COLOR` is not set; the marks say the same
 * without it.
 */
import { readFile } from "node:fs/promises";
import {
  type EnginesAgainstHead,
  engineSignedIn,
  enginesQuestion,
  resolveBase,
  sandboxReadiness,
  sandboxSettingsOf,
  type WorkerSettings,
} from "@kodel-ai/local";
import type { SandboxSettings } from "@kodel-ai/pipeline-core";
import type { AgentContext, AgentProject } from "./agent-commands";
import {
  type AgentProfile,
  agentProfile,
  workerMechanismOf,
  workerProgramOf,
} from "./agent-profiles";
import { probeProgram } from "./engine-probe";
import { firstProblem } from "./manual-start";
import { plain } from "./plain";
import { probePty } from "./pty-loader";
import type { PreflightResult } from "./worker-launcher";
import { execChild, findOnPath, WORKER_PROFILE } from "./worker-launcher-session";

export interface AgentDoctorInput {
  ctx: AgentContext;
  project: AgentProject;
}

type Answer = "yes" | "no" | "unknown";

/** One line of the report, with what to do about it when it does not hold. */
interface Check {
  check: string;
  answer: Answer;
  /** What was found: a path, a version, the reason. */
  value?: string;
  /** What to do; printed for `no` and `unknown` only. */
  fix?: string;
  /** Lines that belong under the check (what differs in the `engines` block). */
  more?: string[];
}

export const DOCTOR_MARKS: Record<Answer, string> = { yes: "✓", no: "✗", unknown: "?" };
const MARK_COLOUR: Record<Answer, string> = { yes: "32", no: "31", unknown: "33" };
const LABEL_WIDTH = 28;

const VERSION = /(?<![\d.])\d+\.\d+\.\d+(?![\d.])/;
const VERSION_TIMEOUT_MS = 10_000;
const CONFIG = ".kodel/config.yaml";

const reasonOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Whether the report is coloured: the output is a terminal and `NO_COLOR` is not set. */
export const doctorColour = (ctx: Pick<AgentContext, "outIsTerminal" | "environment">): boolean =>
  ctx.outIsTerminal === true && (ctx.environment.NO_COLOR ?? "") === "";

/** The lines of one check. */
export function doctorLines(row: Check, colour: boolean, indent = "  "): string[] {
  const paint = (code: string, text: string) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
  const mark = paint(MARK_COLOUR[row.answer], DOCTOR_MARKS[row.answer]);
  const value = row.value === undefined ? "" : plain(row.value);
  const head =
    value === ""
      ? `${indent}${mark} ${row.check}`
      : `${indent}${mark} ${row.check.padEnd(LABEL_WIDTH)}  ${paint("2", value)}`;
  const lines = [head];
  for (const line of row.more ?? []) {
    lines.push(`${indent}    ${paint("2", plain(line.trimStart()))}`);
  }
  if (row.answer !== "yes" && row.fix !== undefined) {
    lines.push(`${indent}    → ${plain(row.fix)}`);
  }
  return lines;
}

/** Prints the checks; answers whether a worker can start (the command exits 1 only when it cannot). */
export async function runAgentDoctor(input: AgentDoctorInput): Promise<boolean> {
  const ctx: AgentContext = input.ctx;
  const { project } = input;
  const environment = ctx.environment;
  const colour = doctorColour(ctx);
  const say = (row: Check, indent?: string) => {
    for (const line of doctorLines(row, colour, indent)) ctx.out(`${line}\n`);
  };
  const profile = agentProfile(WORKER_PROFILE);
  if (profile === undefined) ctx.fail(`there is no agent profile ${WORKER_PROFILE}`);

  // 1. The platform.
  const platform = ctx.platform ?? process.platform;
  say({
    check: "platform supported",
    answer: platform === "win32" ? "no" : "yes",
    value: platform,
    fix: "agents run on macOS and Linux: use one of them (WSL on Windows)",
  });

  // The sandbox of the agents (TASK-M4CA): the person's mode, and whether its backend works here.
  const base = resolveBase(environment);
  let sandbox: SandboxSettings | undefined;
  try {
    sandbox = await sandboxSettingsOf(base, environment);
  } catch (error) {
    say({
      check: "sandbox of the agents",
      answer: "no",
      value: reasonOf(error),
      fix: `fix executor.sandbox in ${base}/projects.yaml`,
    });
  }
  if (sandbox !== undefined) {
    const ready = sandboxReadiness({ settings: sandbox, env: environment });
    const set = ready.overridden === true ? ", set by KODEL_SANDBOX" : "";
    say({
      check: "sandbox of the agents",
      answer: ready.ok ? "yes" : "no",
      value: ready.ok
        ? ready.mode === "none"
          ? `none: the agents run with your rights${set}`
          : `${ready.mode} (${ready.backend ?? "?"})${set}`
        : `${ready.mode}: ${ready.reason ?? "unavailable"}`,
      ...(ready.ok ? {} : { fix: ready.hint ?? "see docs/sandbox.md" }),
    });
  }

  // The block of check 6 is read first: the program of check 3 comes from it.
  const found: EnginesAgainstHead = await project
    .engines()
    .catch((error: unknown) => ({ state: "failed", engines: {}, reason: reasonOf(error) }));
  const settingsOf = (p: AgentProfile): WorkerSettings | undefined =>
    Object.hasOwn(found.engines, p.name) ? found.engines[p.name] : undefined;
  const settings = settingsOf(profile);
  const mechanism = workerMechanismOf(settings);
  // The engines this report is about: the one a worker starts from, and every other one the block makes a worker.
  const engines = [
    profile,
    ...Object.keys(found.engines)
      .filter((name) => name !== profile.name && found.engines[name]?.worker === "sdk")
      .map((name) => agentProfile(name))
      .filter((p): p is AgentProfile => p !== undefined),
  ];
  const sdkOnly = engines.every((p) => workerMechanismOf(settingsOf(p)) === "sdk");

  // 2. Can a terminal run. A worker of `worker: sdk` needs none: the line only informs then.
  const pty = (ctx.ptyProbe ?? probePty)();
  say({
    check: "a terminal session can run",
    answer: pty.ok ? "yes" : sdkOnly ? "unknown" : "no",
    ...(pty.ok
      ? {}
      : { value: sdkOnly ? `not needed by worker: sdk (${pty.reason})` : pty.reason }),
    fix: sdkOnly
      ? "nothing to do for worker: sdk; a worker in a terminal of its own would need it"
      : `run the installed kodel on Node (reinstall it if its terminal module is missing), or commit engines.${profile.name}.worker: print in ${CONFIG}`,
  });

  // 3. Each engine's program: found, its version (only printed: it never decides anything), signed in.
  const unsigned: string[] = [];
  const which = ctx.which ?? ((name: string) => findOnPath(name, environment));
  const exec = ctx.exec ?? execChild;
  for (const p of engines) {
    const own = workerProgramOf(p, settingsOf(p), workerMechanismOf(settingsOf(p)));
    await programRows(p, own);
  }

  async function programRows(p: AgentProfile, program: string): Promise<void> {
    if (sandbox !== undefined && sandbox.mode !== "none") {
      const signed = engineSignedIn(base, p.name, environment);
      // The start refuses an engine that is not signed in for the sandbox (opencode may sign in otherwise).
      if (!signed && p.name !== "opencode") unsigned.push(p.name);
      say({
        check: `${p.name} signed in for the sandbox`,
        // opencode may sign in by a provider's key the person keeps elsewhere: kodel cannot tell.
        answer: signed ? "yes" : p.name === "opencode" ? "unknown" : "no",
        ...(signed ? {} : { fix: `run \`kodel agent login ${p.name}\`` }),
      });
    }
    const probed = await probeProgram(program, {
      find: which,
      // Run only when the program is to be run (the block is the committed one, or the program is the profile's own).
      version: async (name) =>
        found.state !== "committed" && name !== p.program
          ? undefined
          : (await exec(name, ["--version"], { timeoutMs: VERSION_TIMEOUT_MS })).stdout,
    });
    const at = probed.path;
    const own = program === p.program;
    say({
      check: `${p.name} found`,
      answer: at === undefined ? "no" : "yes",
      value: at ?? `${program} is not on PATH`,
      fix: own
        ? `install ${p.program} and make sure it is on PATH`
        : `put ${program} on PATH, or change engines.${p.name}.terminal.command in ${CONFIG}`,
    });
    const signedIn = (auth: Awaited<ReturnType<typeof p.authProbe>> | undefined): Check =>
      p.signIn !== undefined
        ? {
            check: `${p.name} signed in`,
            answer: "unknown",
            value: p.signIn.value,
            fix: p.signIn.fix,
          }
        : {
            check: `${p.name} signed in`,
            answer: auth === undefined || !auth.known ? "unknown" : auth.loggedIn ? "yes" : "no",
            fix:
              auth?.known === true
                ? `run \`${p.auth.login}\``
                : `${p.program} did not answer: run \`${p.auth.status}\`; if it says signed out, run \`${p.auth.login}\``,
          };
    // An engine that cannot say it is asked nothing.
    const probe = async () =>
      p.signIn !== undefined ? undefined : await p.authProbe(exec, ctx.now ?? Date.now);
    // A worker's shell can write the config, and a person runs this command: a program the block names is
    // run only when the block is the committed one. The profile's own program is not the block's choice.
    if (at !== undefined && !own && found.state !== "committed") {
      say({
        check: `${p.name} version`,
        answer: "unknown",
        value: `${program} is not run: engines.${p.name}.terminal.command is not as committed`,
        fix: `commit ${CONFIG} or put its engines block back, then run \`kodel agent doctor\` again`,
      });
      // The sign-in probe is the profile's own program, never the block's.
      say(signedIn((await which(p.program)) === undefined ? undefined : await probe()));
    } else if (at !== undefined) {
      const printed = probed.stdout === undefined ? undefined : VERSION.exec(probed.stdout)?.[0];
      say({
        check: `${p.name} version`,
        answer: printed === undefined ? "unknown" : "yes",
        ...(printed === undefined ? {} : { value: printed }),
        fix: `\`${program} --version\` printed no version: run it yourself and see what it says`,
      });
      say(signedIn(await probe()));
    }
    // What the engine leaves open is said whatever else is found: it judges nothing.
    for (const gap of p.gaps ?? []) {
      say({ check: gap.check, answer: "unknown", value: gap.value, fix: gap.fix });
    }
  }

  // 4. Trust of the folder the worktrees are made in.
  const config = await project.config().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, reason: reasonOf(error) }),
  );
  const fixConfig = `make ${CONFIG} readable (the reason is above), then run \`kodel agent doctor\` again`;
  const readText =
    ctx.readText ?? ((path: string) => readFile(path, "utf8").catch(() => undefined));
  if (config.ok) {
    const dir = config.value.worktreesDir;
    const trust = await profile.trustProbe(dir, environment, readText);
    say({
      check: "worktrees folder trusted",
      answer: trust === "trusted" ? "yes" : trust === "will_ask" ? "no" : "unknown",
      value: dir,
      fix:
        trust === "will_ask"
          ? `start \`${profile.program}\` in the project root once and accept; kodel never accepts it for you`
          : `${profile.program}'s own file does not say: if ${profile.program} asks whether it trusts the folder, start \`${profile.program}\` in the project root once and accept`,
    });
  } else {
    say({
      check: "worktrees folder trusted",
      answer: "unknown",
      value: "the config cannot be read",
      fix: fixConfig,
    });
  }

  // 5. The decisions block.
  if (config.ok) {
    const decides = config.value.agentDecides;
    say({
      check: "decisions.dialog off",
      answer: config.value.dialog ? "no" : "yes",
      ...(config.value.dialog
        ? { value: "a background agent cannot answer a dialog: no worker starts" }
        : {}),
      fix: `set decisions.dialog: false in ${CONFIG} (that block is yours to change, not an agent's)`,
    });
    say({
      check: "decisions.agent off",
      answer: decides.length === 0 ? "yes" : "no",
      ...(decides.length === 0
        ? {}
        : {
            value: `${decides.join(", ")}: a worker's own server never decides, and inside a session of kodel agent start the project's server is a worker too${
              decides.some((key) => key === "start_task" || key === "stop_agent")
                ? "; start_task and stop_agent give a manager server tools that start a task without `kodel task approve` and stop a run's agent, and a worker never gets them"
                : ""
            }`,
          }),
      fix: `nothing stops a worker; the block lets an agent started outside kodel decide: to let no agent decide, take decisions.agent out of ${CONFIG}`,
    });
  } else {
    say({ check: "decisions.dialog off", answer: "unknown", value: config.reason, fix: fixConfig });
    say({ check: "decisions.agent off", answer: "unknown", fix: fixConfig });
  }

  // 6. The engines block against the committed one.
  say({
    check: "engines block as committed",
    answer: found.state === "committed" ? "yes" : found.state === "differs" ? "no" : "unknown",
    value:
      found.state === "committed"
        ? `worker: ${mechanism}`
        : found.state === "failed"
          ? found.reason
          : found.state === "untracked"
            ? `git does not track ${CONFIG}; worker: ${mechanism}`
            : "kodel daemon and the TUI start no agent until it is committed or put back",
    more: enginesQuestion(found).slice(1),
    fix:
      found.state === "differs"
        ? `commit ${CONFIG} if the change is yours, or put the engines block back (\`git diff ${CONFIG}\`)`
        : found.state === "untracked"
          ? `commit ${CONFIG}: a change of its engines block is then seen before an agent starts`
          : `let git read the committed ${CONFIG} here (the reason is above)`,
  });

  // 7. The verdict: the launcher's own preflight, for a start by a person and for one nobody watches.
  const verdict = async (unattended: boolean): Promise<PreflightResult> => {
    if (!config.ok) return { ok: false, reason: config.reason };
    try {
      const launcher = await project.launcher();
      const found = await (await project.host()).list();
      const problem = firstProblem(found.problems);
      return await launcher.preflight({
        dialog: config.value.dialog,
        taskLink: false,
        noTask: true,
        pipelines: found.pipelines.length,
        ...(problem === undefined ? {} : { pipelineProblem: problem }),
        worktreesDir: config.value.worktreesDir,
        ...(unattended ? { unattended: true } : {}),
      });
    } catch (error) {
      return { ok: false, reason: reasonOf(error) };
    }
  };
  // The launcher's preflight does not sign in; the start itself refuses an engine that is not signed in for
  // the sandbox, so the verdict says so rather than promise a start that fails.
  const signedVerdict = (found: PreflightResult): PreflightResult =>
    !found.ok || unsigned.length === 0
      ? found
      : {
          ok: false,
          reason: `${unsigned.join(", ")} not signed in for the sandbox: run \`kodel agent login ${unsigned[0]}\``,
        };
  const person = signedVerdict(await verdict(false));
  // Set apart from the checks: an empty line, and no indent.
  ctx.out("\n");
  say(
    {
      check: person.ok ? "a worker can start" : "a worker cannot start",
      answer: person.ok ? "yes" : "no",
      ...(person.ok ? {} : { value: person.reason }),
      fix: "see the lines marked ✗ and ? above, then run `kodel agent doctor` again",
    },
    "",
  );
  if (person.ok) {
    const daemon = await verdict(true);
    if (!daemon.ok) {
      say(
        {
          check: "kodel daemon cannot start one",
          answer: "no",
          value: daemon.reason,
          fix: "`kodel agent start` and `s` in the TUI still can; see the lines marked ✗ and ? above",
        },
        "",
      );
    }
  }
  return person.ok;
}
