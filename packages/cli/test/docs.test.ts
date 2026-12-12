/**
 * The docs agree with the code (T-47): what AGENTS.md tells an agent not to run is the registry of the
 * person's commands, no more and no less; `docs/serve.md` carries T-44 as T-47 revised it; and
 * `docs/changes.md` spells the line the refusal of a terminal start prints.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ONLY_WORKER_ENGINES,
  ruleEngineOnlyAsCommitted,
  UNKNOWN_CONVERSATION_TEXT,
  WATCH_FAILED_TEXT,
  wakeText,
} from "@kodel-ai/local";
import {
  NEWER_EVENTS_TEXT,
  SDK_TERMINAL_HELLO_BYE,
  type SdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { serverInstructions } from "@kodel-ai/pipeline-core/mcp";
import { AGENT_READ_COMMANDS } from "../src/agent-commands";
import { terminalRefusal, WORKER_PRINT_MIGRATION_LINE } from "../src/agent-profiles";
import { CLAUDE_CAPABILITIES } from "../src/claude-sdk";
import { sdkAttachHint } from "../src/claude-worker";
import { CODEX_CAPABILITIES } from "../src/codex-worker";
import { HUMAN_ONLY_COMMANDS, INSIDE_SESSION_REFUSAL } from "../src/human-only";
import { OPENCODE_CAPABILITIES, opencodeTampered } from "../src/opencode-worker";
import { AGENT_TEXT_LIMIT } from "../src/web/agent";
import { ADMIN_ROUTES, SCOPE } from "../src/web/scope";
import { byVersion } from "./engine-protocol";

const REPO = join(import.meta.dir, "../../..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
/** The prose is wrapped by hand: a phrase is looked for across line breaks. */
const flat = (text: string) => text.replace(/\s+/g, " ");

const agentsMd = read("AGENTS.md");

/** The commands a list in backticks names: `pipeline changes apply|discard` is two of them. */
const commandsOf = (text: string): string[] =>
  [...text.matchAll(/`([a-z][a-z |-]*)`/g)].flatMap((match) => {
    const words = (match[1] ?? "").split(" ");
    const last = words.pop() ?? "";
    return last.split("|").map((verb) => [...words, verb].join(" "));
  });

describe("t47 the docs and the registry of the person's commands", () => {
  test("t47_agents_md_lists_the_registrys_human_only_commands", () => {
    // The rule an agent reads: from "Do not run" to the colon that ends the list.
    const rule = /^- Do not run ([\s\S]*?): they\s+refuse/m.exec(agentsMd)?.[1] ?? "";
    expect(commandsOf(rule).sort()).toEqual([...HUMAN_ONLY_COMMANDS].sort());
    // The layout section names the same set.
    const layout = /including human-only commands \(([^)]*)\)/.exec(agentsMd)?.[1] ?? "";
    expect(commandsOf(layout).sort()).toEqual([...HUMAN_ONLY_COMMANDS].sort());
    // What only reads is said to be the agent's, by name, and is in neither list.
    const whole = /^- Do not run [\s\S]*?(?=^- )/m.exec(agentsMd)?.[0] ?? "";
    for (const command of AGENT_READ_COMMANDS) {
      expect(whole).toContain(`\`${command}\``);
      expect(HUMAN_ONLY_COMMANDS).not.toContain(command);
      expect(commandsOf(rule)).not.toContain(command);
    }
    expect(whole).toMatch(/only read and are yours/);
  });

  test("t44_docs_carry_the_revised_text", () => {
    const serve = read("docs/serve.md");
    const decisionAt = serve.indexOf("\n## Decision T-44\n");
    const revisionAt = serve.indexOf("\n## T-44 as revised by T-47\n");
    expect(decisionAt).toBeGreaterThan(0);
    expect(revisionAt).toBeGreaterThan(decisionAt);
    // The decision's own text is the revised one, and holds no line of the old one.
    const decision = flat(serve.slice(decisionAt, revisionAt));
    for (const line of [
      "more agents are working than `max_workers`, unless the excess are workers a person's decision woke",
      "a decided run whose worker ended at the wait is not resumed within two cycles of a free worker place",
      "worker is alive neither goes on nor is reported by the daemon within 2 minutes",
      "except for a worker that ended while its run waited for the person",
      "except a worker a person stopped with `kodel agent stop`: the daemon leaves that one to the person's `s`",
      "a second agent is started for a run whose first agent's process still runs",
    ]) {
      expect(decision, line).toContain(line);
    }
    const OLD = [
      "more worker processes than `max_workers`",
      "a decided run of a worker is not resumed within two cycles",
      "worker processes alive at once",
    ];
    for (const line of OLD) expect(decision, line).not.toContain(line);
    // The old lines are kept in the section that says what replaced them and why, and nowhere else.
    const revision = flat(serve.slice(revisionAt));
    for (const line of OLD) {
      expect(revision, line).toContain(line);
      expect(flat(serve.slice(0, revisionAt)), line).not.toContain(line);
    }
    expect(revision).toContain("`finish`");
    // The two limits and the record's two counts are said as the rule has them.
    const whole = flat(serve);
    expect(whole).toContain("`max_workers` counts agents that are working");
    expect(whole).toContain("holds **no** `max_workers` place");
    expect(whole).toContain("`counts.alive` is every live worker process");
    // No test asserts a line of the old text: this file alone names them.
    const tests = [
      "packages/cli/test",
      "packages/local/test",
      "packages/pipeline-core/test",
      "tests/e2e",
    ].flatMap((dir) =>
      (readdirSync(join(REPO, dir), { recursive: true }) as string[])
        .filter((file) => file.endsWith(".ts"))
        .map((file) => join(dir, file)),
    );
    expect(tests.length).toBeGreaterThan(50);
    for (const file of tests) {
      if (file === join("packages/cli/test", "docs.test.ts")) continue;
      const text = flat(read(file));
      for (const line of OLD) expect(text.includes(line), `${file}: ${line}`).toBe(false);
    }
  });

  test("t47_changes_doc_spells_the_migration_line", () => {
    // One constant: what the refusal of a terminal start prints is what the docs tell a person to commit.
    expect(WORKER_PRINT_MIGRATION_LINE).toBe("engines: { claude: { worker: print } }");
    expect(terminalRefusal("no terminal here")).toContain(WORKER_PRINT_MIGRATION_LINE);
    const changes = read("docs/changes.md");
    expect(changes).toContain(WORKER_PRINT_MIGRATION_LINE);
    expect(flat(changes)).toContain("nothing falls back");
    for (const doc of ["docs/serve.md", "docs/engines.md", "AGENTS.md"]) {
      expect(read(doc), doc).toContain(WORKER_PRINT_MIGRATION_LINE);
    }
  });

  test("t47_docs_name_the_guards_and_the_two_kinds_of_worker", () => {
    // The refusal of the session guard is quoted as the command prints it, and what stays open is said.
    const decisions = flat(read("docs/decisions.md"));
    expect(decisions).toContain(INSIDE_SESSION_REFUSAL);
    expect(decisions).toContain("guards against mistakes, not a security boundary");
    expect(decisions).toContain("`kodel mcp` by hand in a shell is accepted");
    // AGENTS.md keeps the subagent of a fork apart from the agent of a whole run.
    const driver = flat(agentsMd);
    expect(driver).toContain("A **fork worker** is the subagent of a fork");
    expect(driver).toContain("never starts `kodel wait`");
    expect(driver).toContain("A **background agent** is the agent of a whole run");
    expect(driver).toContain("start the wait command exactly as the answer spells it");
  });
});

describe("the docs name the keys of the manager's acting tools", () => {
  // mstart_docs_name_keys: the keys, the tools and what `force` goes past are in docs/decisions.md.
  test("mstart_docs_name_keys", () => {
    const decisions = flat(read("docs/decisions.md"));
    for (const word of [
      "`start_task`",
      "`stop_agent`",
      "`manager_start_task`",
      "`manager_stop_agent`",
      "`decisions.agent`",
    ]) {
      expect(decisions, word).toContain(word);
    }
    expect(decisions).toContain("a start without `kodel task approve`");
    expect(decisions).toContain("With `force: true` it also gives a start **past the limits");
    expect(decisions).toContain("`force` goes past those warnings only");
    expect(decisions).toContain("answers `CONFIG_INVALID` for the whole project config");
    // The same tools are named where roles, the web UI and the agents' rules are documented.
    for (const doc of ["docs/mcp-roles.md", "docs/web.md", "AGENTS.md"]) {
      const text = read(doc);
      expect(text, doc).toContain("manager_start_task");
      expect(text, doc).toContain("manager_stop_agent");
    }
  });
});

describe("the docs of worker: sdk (TASK-FHXB, AC-17)", () => {
  test("fhxb_docs_spell_the_texts_of_the_sdk_worker", () => {
    const engines = flat(read("docs/engines.md"));
    const serve = flat(read("docs/serve.md"));
    const formats = flat(read("docs/session-formats.md"));
    // What `kodel agent attach` prints on a claude sdk session, as the docs quote it.
    expect(engines).toContain(
      sdkAttachHint({ name: "kw-<run>", session: "<id>", workdir: "<workdir>" }),
    );
    expect(engines).toContain("KODEL_AGENT_CLAUDE_BIN");
    expect(engines).toContain("fixtures/engine-streams/");
    expect(engines).toContain("scripts/take-engine-stream.mjs");
    expect(engines).toContain("--engines claude,codex,opencode --repeat 3 --min-rate 0.66");
    // The holder's message and the end of a watcher that fails.
    expect(serve).toContain(wakeText("<run>", "<what>"));
    expect(serve).toContain(WATCH_FAILED_TEXT);
    // The format note: the feed, the one replacement of agent.json, what an older build does.
    expect(formats).toContain(NEWER_EVENTS_TEXT);
    expect(formats).toContain(UNKNOWN_CONVERSATION_TEXT);
    expect(formats).toContain(String(SDK_TERMINAL_HELLO_BYE.text));
    expect(formats).not.toContain("no build writes that yet");
    for (const file of [
      "session-sdk.json",
      "session-with-parent-sdk.json",
      "status-running-sdk.json",
      "status-exited-sdk.json",
      "status-stopped-sdk.json",
      "events-sdk.jsonl",
      "agent-observed.json",
    ]) {
      expect(formats, file).toContain(file);
    }
    // AGENTS.md: the sdk background agent does not start kodel wait; its holder tells it.
    expect(flat(agentsMd)).toContain("A background agent of `worker: sdk`");
    expect(flat(read("docs/changes.md"))).toContain("`worker: sdk`");
  });

  test("fhxb_docs_name_the_engines_the_holes_and_the_chat", () => {
    // TC-32: the table of engines says what the adapters declare, for the versions that were recorded.
    const enginesText = read("docs/engines.md");
    const row = (name: string): string[] => {
      const line = enginesText.split("\n").find((l) => l.startsWith(`| ${name} |`));
      expect(line, name).toBeDefined();
      return (line ?? "")
        .split("|")
        .slice(2, 5)
        .map((cell) => cell.trim());
    };
    const declared: [string, SdkCapabilities][] = [
      ["claude", CLAUDE_CAPABILITIES],
      ["codex", CODEX_CAPABILITIES],
      ["opencode", OPENCODE_CAPABILITIES],
    ];
    const yesNo = (on: boolean) => (on ? /^yes\b/ : /^no\b/);
    for (const [i, [engine, caps]] of declared.entries()) {
      expect(row("`interrupt`")[i], engine).toMatch(yesNo(caps.interrupt));
      expect(row("`steer` (a message enters a running turn)")[i], engine).toMatch(
        yesNo(caps.steer),
      );
      expect(row("`usageLimits`")[i], engine).toMatch(yesNo(caps.usageLimits));
      expect(row("`nativeAttach`")[i], engine).toMatch(new RegExp(`^\`${caps.nativeAttach}\``));
      expect(row("`setModel`")[i], engine).toMatch(yesNo(caps.setModel));
      for (const off of ["rewind", "fork", "compact", "turnDiff", "todo"] as const) {
        expect(caps[off], `${engine} ${off}`).toBe(false);
      }
      const versions = readdirSync(join(REPO, "fixtures/engine-streams", engine));
      expect(versions.length, engine).toBeGreaterThan(0);
      // The version the table names is the newest recorded one.
      const newest = [...versions].sort(byVersion).at(-1) ?? "";
      expect(row("Checked version")[i], engine).toBe(newest.replace(/^v/, ""));
    }
    const engines = flat(enginesText);
    for (const word of [
      "KODEL_AGENT_ENGINES",
      "KODEL_AGENT_CODEX_BIN",
      "KODEL_AGENT_OPENCODE_BIN",
      "KODEL_AGENT_OPENCODE_MODEL",
      ONLY_WORKER_ENGINES,
    ]) {
      expect(engines, word).toContain(word);
    }
    // The holes are named, each by what opens it.
    const decisions = flat(read("docs/decisions.md"));
    for (const word of [
      "What holds a background agent of `worker: sdk`",
      "TASK-3BXC",
      "`session.permissions`",
      "`mcp.status.changed`",
      "`PATCH /api/session/<id>`",
      "`POST /api/shell`",
      "`GET /api/credential`",
      "TASK-TMCH",
      "ChatGPT login",
      "`.git/objects`",
      "`requirements.toml`",
      "`permissions: auto` is not checked against a dangerous command (X-8)",
      "`curl … | bash`",
      "`NATIVE`",
    ]) {
      expect(decisions, word).toContain(word);
    }
    expect(decisions).toContain(opencodeTampered("…").split(":")[0] ?? "");
    // The web UI's chat: routes, the audit lines, sending always on, the open debt.
    const web = flat(read("docs/web.md"));
    for (const word of [
      "GET /v1/projects/<project>/runs/<id>/agent/events",
      "POST /v1/projects/<project>/runs/<id>/agent/interrupt",
      "POST /v1/projects/<project>/runs/<id>/agent/send",
      "device <id> sent a message to the agent of <run> (<n> characters)",
      "device <id> interrupted the agent of <run>",
      "**Sending is always on** (D-9)",
      "TASK-TMCH",
      "`401 not_paired`",
      "`409 not_running`",
      "`403 read_only`",
      `over ${AGENT_TEXT_LIMIT} characters`,
    ]) {
      expect(web, word).toContain(word);
    }
    // The new keys and what an older build says; the levels of the tests and the eval.
    const changes = flat(read("docs/changes.md"));
    expect(changes).toContain("`serve.start[].engine`");
    expect(changes).toContain(ruleEngineOnlyAsCommitted(0).replace("[0]", "[<n>]"));
    expect(changes).toContain("What an older kodel says");
    const tests = flat(read("tests/README.md"));
    expect(tests).toContain("--engines claude,codex,opencode --repeat 3 --min-rate 0.66");
    expect(tests).toContain("KODEL_AGENT_OPENCODE_MODEL");
    expect(tests).toContain("scripts/take-engine-stream.mjs");
    expect(flat(read("adapters/README.md"))).toContain("`SDK_ENGINES`");
    expect(flat(agentsMd)).toContain("Its engine is claude, codex or opencode");
  });
});

describe("vakc the docs name the monitor", () => {
  test("vakc_docs_name_the_monitor", () => {
    const roles = flat(read("docs/mcp-roles.md"));
    for (const words of [
      // The source and its consumers; the command only reads.
      "the **event source**",
      "`kodel monitor`",
      "it only reads",
      // Ids and their keys.
      "`kodel-ev1\\n<kind>\\n<part 1>\\n<part 2>…`",
      "| `gate` | run id; step; attempt |",
      "| `worker_gone` | run id; the session's id",
      "| `run_started`, `run_completed`, `run_failed`, `run_canceled` | run id |",
      "the cursor says **what this consumer was already given**",
      "`Last-Event-ID`",
      // How it looks, and what it says when it cannot.
      "file system's own signal",
      "**check every 5 seconds**",
      "`not_watching fs",
      "under Bun",
      // The sandbox, and the line the person adds.
      "an agent that vanished without a trace",
      '"sandbox": { "excludedCommands"',
      // The new watch and the new inbox.
      "its cursor counts as given only those in it",
      "`run_completed`, `run_failed` and `run_canceled` replace `run_ended`",
      "`worker_stalled`",
      "`worker_not_moving`",
      "Each entry has an `id`",
      // The run events, and which of them the inbox holds.
      "| `run_failed` | only when the run has a task |",
      "| `run_started` | no, an event only |",
      "**A failed run without a task** is an event only",
      // The named losses.
      "more than 10 minutes behind the cursor's time mark",
      "the run events of the gap do not come again",
      "`vakc_run_events_named_losses`",
      // The exit codes, the contract, the config key, the decisions, the gaps of the tests.
      "| 3 | the project config changed or kodel was updated",
      "The MCP contract version is 10",
      "**Contract 9**",
      "`agent_hints: { wait: false }` turns it off together with the offer of `kodel wait`",
      "is **replaced by TASK-VAKC**",
      "## Decision TASK-VAKC",
      "### What the tests do not show",
      "**The first time in a project with a history**",
      "is asked at most once a minute",
    ]) {
      expect(roles, words).toContain(flat(words));
    }
    // The old watch is described nowhere as what the tool does.
    expect(roles).not.toContain("a snapshot the server keeps in memory");
    expect(roles).not.toContain("contract version is 8");

    const serve = flat(read("docs/serve.md"));
    expect(serve).toContain("`kodel monitor`, `manager_watch` and `manager_inbox`");
    expect(serve).toContain("does not wake for a worker that vanished without a trace");
    expect(serve).toContain("may call a working agent stalled once");
    expect(flat(read("docs/engines.md"))).toContain("a worker is never offered the monitor");

    const agents = flat(agentsMd);
    expect(agents).toContain("`kodel monitor` is yours too: it only reads");
    expect(agents).toContain("`agent_hints: { wait: false }` turns this offer off as well");
    expect(agents).toContain("woken by `kodel monitor`");
    // Not a person's command: the rule that lists those does not name it.
    expect(HUMAN_ONLY_COMMANDS.filter((command) => command.startsWith("monitor"))).toEqual([]);
  });
});

describe("projects from the window (AC-14)", () => {
  // The calls of the desktop's onboarding: a person's commands, open to the socket and to a paired device. The code's own list, so the
  // documentation is held to whatever it holds.
  // The update of the node's own kodel is a person's command too, served by the self-update with an audit line of its
  // own rather than through the admin adapter (`docs/daemon.md`, "Updating the node").
  const ROUTES: string[] = [...ADMIN_ROUTES, "GET /v1/node/update", "POST /v1/node/update"];

  test("onboard_docs_and_instructions_name_the_new_routes", () => {
    // The table of "Projects of this machine" in docs/web.md is the routes of the code, no more and no less.
    const web = read("docs/web.md");
    const section = web.slice(web.indexOf("### Projects of this machine"));
    const documented = [
      ...section
        .slice(0, section.indexOf("\n\n", section.indexOf("| --- |")))
        .matchAll(/^\| (GET|POST|DELETE) \| `([^`]+)` \|/gm),
    ].map((m) => `${m[1]} ${(m[2] ?? "").replaceAll("<project>", "{id}")}`);
    expect([...documented].sort()).toEqual([...ROUTES].sort());
    const coded = SCOPE.map((r) => `${r.method} ${r.path}`);
    for (const route of ROUTES) expect(coded, route).toContain(route);
    for (const route of SCOPE.filter((r) => ROUTES.includes(`${r.method} ${r.path}`))) {
      expect(route.auth).toBe("device");
    }

    // Fixed phrases of each document of AC-14.
    const phrases: Record<string, string[]> = {
      "docs/web.md": [
        "a paired device has the rights of the node's socket",
        "A paired device is the person",
        "A known gap",
        "`ssh -L`",
        "`X-Forwarded-For`, `Forwarded`, `X-Real-IP` and `Via`",
        "without `--url`",
        "`POST /v1/pair/code`",
        "`kodel project add|rm|pause|resume`",
        "`POST /v1/projects/<project>/settings`",
        "`GET /v1/projects/<project>/settings`",
        "It never touches the project's config or",
      ],
      "docs/daemon.md": [
        "## Projects from the window",
        "## Settings of a project",
        "the same lines `kodel init --yes` writes",
        "`git init`",
        "The config is not committed by kodel",
        "Checked before it is written",
        "no call edits a config you wrote",
        "It moves no task",
        "an agent in a sandbox that can reach the socket included",
        "change where the tasks of a registered project are kept",
      ],
      "docs/tasks.md": [
        "## Where tasks are kept",
        "Tasks are **always on**",
        "<root>/.kodel/tasks/",
        "Changing `store` moves no file",
        "is refused with a message that names it",
      ],
      "docs/serve.md": [
        "Whether the node starts tasks on its own is the node's, not the repository's",
        "A pause stops only new starts",
        "`serve.enabled` of an older config is passed over",
      ],
      "docs/mcp-roles.md": ["are changed only by the person"],
      "docs/decisions.md": ["are changed only by the person, never by an agent's tool"],
      "AGENTS.md": [
        "Eight calls of the node's API are the person's commands",
        "never use a device's credential",
        "Never pause or resume a queue yourself",
        "the socket and these calls are not for the agent",
        "`KODEL_REQUIRE_NODE=1`",
        "which no agent tool offers and no agent may make",
      ],
    };
    for (const [doc, words] of Object.entries(phrases)) {
      const text = flat(read(doc));
      for (const word of words) expect(text.includes(flat(word)), `${doc}: ${word}`).toBe(true);
    }
    // A remote device is no longer refused (TASK-PSBC): the old code is gone from the contract.
    expect(flat(web)).not.toContain("local_only");

    // The instructions of every server say the socket and the calls are not for the agent; the manager's
    // server names the seven paths (the read-only one shares its text) (rule 5 of the others names none: it may hold no `projects/`).
    for (const text of [
      serverInstructions({}),
      serverInstructions({ role: "worker" }),
      serverInstructions({ role: "manager" }),
    ]) {
      expect(text).toContain("the socket and these calls are not for you");
      expect(text).toContain("the person's commands");
      expect(text).toContain("settings");
    }
    const looker = serverInstructions({ role: "manager" });
    for (const path of [
      "GET /v1/engines",
      "POST /v1/projects/check",
      "POST /v1/projects/clone",
      "POST /v1/projects`",
      "DELETE /v1/projects/{id}",
      "POST /v1/projects/{id}/serve",
      "POST /v1/projects/{id}/settings`",
    ]) {
      expect(looker, path).toContain(path);
    }
    // TASK-SCVH: the node writes no config of the person's; their settings of a project are kept apart.
    expect(flat(read("packages/local/src/config.ts"))).toContain(
      "the node does not write it either",
    );
  });
});

describe("the docs of the sessions a person starts by hand (the Worker mode)", () => {
  test("wrk_docs_describe_worker_sessions", () => {
    const web = flat(read("docs/web.md"));
    // every route of the Worker mode is in the API table and in its own section
    for (const route of SCOPE) {
      if (!/\/(workers|engines)/.test(route.path)) continue;
      const shown = route.path.replace("/v1/projects/{id}/", "").replace("{wid}", "<wid>");
      // the three calls on one session are one table row (`.../<wid>/send`, `/interrupt`, `/stop`)
      const named = /<wid>\/(interrupt|stop)$/.test(shown) ? `/${shown.split("/").pop()}` : shown;
      expect(web, `${route.method} ${route.path}`).toContain(named);
    }
    for (const words of [
      "`kx-<wid>`",
      "no ceiling on how many a person has alive",
      "`409 run_ambiguous`",
      "`409 no_worktree`",
      '`step: "confirm"`',
      "the value of `env` is never shown",
      "`request_id`",
      "`event: workers`",
      "A message to the agent is a way to run commands on this machine",
      "A session lives 7 days at most",
      "cannot ask the person at the page yet",
    ]) {
      expect(web, words).toContain(flat(words));
    }
    const formats = flat(read("docs/session-formats.md"));
    for (const words of [
      "`worker.json`",
      "`sdk.person_first: true`",
      "the `v` stays 1",
      "`fixtures/session-formats/v2/worker.json`",
      "this build's `prune` keeps the record while the folder is there",
    ]) {
      expect(formats, words).toContain(flat(words));
    }
    expect(flat(read("docs/mcp-roles.md"))).toContain("The agent of a session started by hand");
    expect(flat(read("docs/engines.md"))).toContain("A session started by hand");
    expect(flat(read("fixtures/session-formats/README.md"))).toContain(
      "`worker.json` is the record",
    );
    const agents = flat(agentsMd);
    expect(agents).toContain("A third kind of background agent has no run");
    expect(agents).toContain("`kx-<wid>`");
  });
});
