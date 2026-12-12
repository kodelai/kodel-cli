# Engine steps

An engine step is an agent node with `engine: <profile>`. Kodel does not hand it to the coding agent
that drives the run: it runs the profile's program itself, as a detached session, and reads its result.
The step outlives the driver and the MCP server that started it. Decision T-42.

## Off in this build

Engine steps are off. `KODEL_ENGINE_STEPS` in `packages/cli/src/engine-steps.ts` is a constant of the
build, `false`, not a variable of the environment, so an agent cannot switch it on. With it off, every
host is built without engine steps, and a pipeline with an engine step is refused before anything is
written ("this kodel does not run engine steps").

It is turned on in a one-line change once two parts of TASK-KDJS are on main: D-B (a child of an engine
step is not a second kodel client) and D-C (`engines:` is in the list of keys only the person changes).
D-B is not scheduled: the person decided not to do it for now (TASK-HN8N), so engine steps stay off until
it is taken up again.
Everything below describes what runs once it is on; the code and its tests come with the change that
adds engine steps (TASK-NNR3), with the flag off.

The reviewer of a check of kind `agent` (`docs/agent-checks.md`) is started by the host in this build all the
same. It is not an engine step: it produces no work of the run, only a report that the host reads. What keeps
engine steps off does not reach it. It runs on a copy of the handed-in tree without `.git` and without the
project's MCP or agent settings, so it is not a kodel client and cannot change the author's files. The built-in
engines (`claude`, `codex`, `opencode`) are started read-only with no MCP server, and a profile of `engines:` is
used only as committed, so the author's shell cannot pick the judge's command.

## The profile

A profile is a block of `engines:` in the project config (`.kodel/config.yaml`). It is the person's
block, like `decisions`: the agent never edits it.

```yaml
engines:
  claude:
    command: [claude, -p, --output-format, json]
    model_flag: --model
    pass_env: [ANTHROPIC_API_KEY]
    env:
      CLAUDE_CODE_DISABLE_TELEMETRY: "1"
    timeout: 1800
```

- `command`: the program and its fixed arguments. The prompt comes last, as one argument after `--`.
- `model_flag`: how the program is told the node's `model` (here `--model <model>`).
- `env`: literal values for the step's environment.
- `pass_env`: names of the host's variables passed on as they are.
- `timeout`: seconds a step may run when its node does not say (at most 86400).

A profile name is lowercase letters, digits, `-` and `_`. A variable name may not start with `KODEL_`.

## The profile of a background agent (`worker`, `terminal`)

This part of the block is **on** in this build, whatever the flag of engine steps says. The profile named
`claude` also says how kodel starts Claude Code as the background agent of a run (`s` in `kodel tui`,
`kodel daemon`, `kodel agent start --pipeline`). Decision T-47 (`docs/decisions.md`).

**With no profile, an engine is a `worker: sdk` agent.** A project needs nothing in its config to start one: claude,
codex and opencode are all started over their own protocol where the block does not name them. A session started
by hand (the desktop's and the web page's Worker mode) is offered only the engines found on the node's `PATH`, and
so is the choice of engine of a task's start.

```yaml
engines:
  claude:
    worker: terminal            # or print, or sdk; sdk when the key is absent
    terminal:
      command: [claude, --model, opus]
```

```yaml
engines:
  claude: { worker: sdk, permissions: dontAsk, model: opus }   # permissions and model only with worker: sdk
```

- `worker: terminal`: the agent runs as an interactive program in a terminal session of its own
  (`kw-<run>`, `MODE` `pty` in `kodel agent ls`), which a person can open and leave and which stays alive at a
  gate. `worker: print`: `claude -p`, which exits at every wait. `docs/serve.md` says what each means for the
  daemon. Nothing switches between the two by itself: where a terminal cannot run (kodel from source under
  Bun, the optional package `@lydell/node-pty` or its binary missing) a start is refused, and the refusal
  spells the line to commit to keep print workers: `engines: { claude: { worker: print } }`.
- `terminal.command`: the program of a terminal agent, then pairs of a flag and its value (`--flag value` or
  `--flag=value`). Element 0 is the program (a wrapper there is your committed choice). Only `--model`,
  `--effort` and `--fallback-model` may follow; a bare word, a value that begins with `-`, and any other
  flag, also in a short form, are refused by name when the config is read. Before a start the whole argv is
  read back: every element must be the program, one of kodel's own fixed elements, or an allowed pair.
- `worker: sdk` (TASK-FHXB): kodel drives the agent over the engine's own protocol, with no terminal (`kw-<run>`,
  `MODE` `sdk` in `kodel agent ls`). The session lives between turns and **stays alive at a gate**; the agent
  does not start `kodel wait`: its holder watches the run and, after your decision, gives it one message
  (`docs/serve.md`). Whatever the engine asks for (a permission, a question to you) is refused at once, so no
  turn waits for an answer. It needs no terminal module, only the built kodel on Node or from source.
  At a gate you can ask the agent a question from the run's feed (`POST .../runs/<run>/agent/question`): it goes
  to the live session as your message, wrapped in what the agent may do (answer, change no file, hand nothing in, end
  its turn), and the feed shows your words and its answer under the gate. What you answer to the plan's open
  questions, or ask to change, the agent records as comments of the gate (one per answer, `Q-1` replacing an earlier
  answer to it); a Send back in the window carries them to the step as its reason. The server of an `sdk` agent is
  started with `--decide-in-window`, so its answers point the agent at the gate's buttons, not at `kodel gate`. A person's turn never ends a session. When
  the session had ended at the gate (a run the node drives, `docs/daemon.md`), its conversation is continued under the
  same name with the question as your first turn, and it stays at the gate after its answer.
  `kodel agent logs kw-<run>` prints what it does (the feed, `docs/session-formats.md`), and the TUI's card shows
  it; `kodel agent attach kw-<run>` connects nothing and says how to take the conversation over: `kw-<run> is
  driven by kodel over claude's own protocol (worker: sdk): it has no terminal to connect. To take the
  conversation over: kodel agent stop kw-<run>, then claude --resume <id> in <workdir>. kodel agent logs kw-<run>
  shows what it does`. `o` in the TUI says `Nothing to open: kw-<run> has no terminal (worker: sdk): kodel agent
  logs kw-<run>`.
- `permissions` (only with `worker: sdk`): `dontAsk` (the default) or `auto`; see the table below. Whatever the
  engine still asks is refused either way.
- `model` (only with `worker: sdk`): the model, passed to the engine its own way (for claude, `--model`). A value
  that begins with `-` is refused.
- A profile's step `command` (above) is not the program of a background agent and is ignored for one: that is
  the profile's own `claude`, or `terminal.command[0]`. A profile with no `command` runs no engine step. An sdk
  agent always runs the engine's own name from `PATH` (`claude`): `command`, `model_flag` and `terminal.command`
  do not act on it, as they do not on a print agent.

What `permissions` means (in every case, what the engine still asks is refused by the holder):

| | `dontAsk` | `auto` |
|---|---|---|
| claude | its `dontAsk` mode, with the allow and deny lists below | its `auto` mode, with the same lists |
| codex | it asks nothing (`approvalPolicy: never`; its MCP tools are approved, `default_tools_approval_mode`), in its sandbox `workspaceWrite` given on every turn | it asks on request (`on-request`) and codex's own automatic reviewer (`approvalsReviewer: auto_review`) answers; the same sandbox |
| opencode | the rules of its session deny everything but a list equal to claude's (`read`, `edit`, `glob`, `grep`, `shell`, `subagent`, `external_directory` and kodel's tools but the decision ones), then the deny list | they allow everything that the deny list does not deny |

`permissions`, `model` and `worker: sdk` are refused on a profile without `worker: sdk` by name
(`engines.<name>.permissions: only with worker: sdk`, `engines.<name>.model: only with worker: sdk`). With `auto`
the engine's own reviewer decides, and no automated test checks it against a dangerous command (X-8). When it
was tried by hand (2026-11-30), claude with `auto` ran a `curl … | bash` and a `git push --force` it was asked
for; codex's `auto_review` was never tried on a real escalation. `dontAsk` is the default for that reason.

**`claude`, `codex` and `opencode` can be a background agent in this version; codex and opencode only with
`worker: sdk`.** `worker:`, `terminal:`, `permissions` or `model` on a profile of another name is refused when the
config is read (`engines.<name>: only claude, codex and opencode can be a worker`), and so is codex or opencode with
another mechanism (`engines.codex.worker: codex can be a worker only with worker: sdk`, `engines.opencode.terminal:
opencode can be a worker only with worker: sdk`). codex and opencode are workers only where their profile says
`worker: sdk`; claude is one with no profile at all. opencode's `model` names the provider and the model as opencode
does (`openai/gpt-5.4-mini`); a model without a provider fails the start. A step profile of another name with none of
these keys loads as before.
Which engine a run's agent uses is chosen at its start (`serve.start[].engine`, used only as committed, see
`docs/serve.md`; `kodel agent start --engine`; the question of `s` in the TUI, asked only when more than one engine
can be the agent) and kept while the record of the agent is there (`agent.json`, `docs/session-formats.md`).

**The block is used only as committed.** A worker's shell can write `.kodel/config.yaml`, and it must not
choose the program of the next start nobody watches. So for a start by the daemon or the TUI, the `engines`
block of the working copy is compared, parsed, with the one in `HEAD` of the checkout (only this block: an
edit of `serve` beside it changes nothing):

- equal: used;
- different (an edit in the working copy, a staged edit, a block the working copy removed): refused with
  `engines is used only as committed: commit .kodel/config.yaml or put the block back as it was`;
- a config git does not track at all (or no git): `worker:` and `model` are honoured and one line says so; a
  `terminal.command` is refused (`commit .kodel/config.yaml to use terminal.command`), and so is `permissions:
  auto` (`engines.<name>.permissions: auto is used only as committed, and git does not track .kodel/config.yaml:
  commit .kodel/config.yaml to use permissions: auto`);
- git itself fails (not found, `safe.directory`, a locked index): refused with git's reason.

`kodel agent start`, at your terminal, shows what differs and asks instead of refusing. The stated limit: an
agent that can commit to the checkout's own branch still changes the block; a commit on a run's branch does
not.

**How the agent is started.** In a terminal: `claude <flags> -- "<prompt>\n"`, with `--session-id <uuid>` (the
launcher chooses the id of the conversation and stores it; nothing the agent prints is read as an id),
`--mcp-config <json> --strict-mcp-config` (the run's kodel daemonr, `kodel mcp --role worker --no-decisions
--wait-command <command>`, is the only MCP server of the session), `--permission-mode dontAsk`, an allow list without the decision tools and a deny list
with them and with every command that is a person's. The prompt always ends with a newline and comes after
`--`: a one-word prompt that names a subcommand of `claude` (`doctor`, `mcp`) would otherwise run that
subcommand. A resume is `--resume <id>`. The server is given the wait command of this very build and state
base, and every waiting answer spells it (`… wait <run> --timeout 604800`, prefixed with `env
KODEL_STATE_DIR=…` when the starter has one), whatever `agent_hints.wait` says: that setting is for your own
agents (it turns off the offer of `kodel wait` and, for a manager, the offer of `kodel monitor`,
`docs/mcp-roles.md`; a worker is never offered the monitor). The profile is written against claude 2.1.330; `kodel agent doctor` prints the version it finds. It
runs a program that `terminal.command` names only when the `engines` block is the committed one, and says so
otherwise: a person's check must not run what an agent wrote into the config.

**How an sdk agent is started.** `claude -p --input-format stream-json --output-format stream-json --verbose
--include-partial-messages --permission-prompts none`, with `--session-id <uuid>` (or `--resume <id>`), the same
`--mcp-config <json> --strict-mcp-config` as a print agent (`kodel mcp --role worker --no-decisions
--no-wait-hint`: no answer of its server mentions `kodel wait`), `--permission-mode dontAsk|auto`, `--model` when
the profile says, and the allow and deny lists of a print agent: the deny list refuses `kodel wait` too, since
the holder watches. No prompt is in the argv: the holder gives it on the engine's input, and `initialize` is
the first request it sends. Before a start the argv is read back as for the other mechanisms. The holder starts
the engine in a process group of its own with `KODEL_ENGINE=1`, and ends the group on every way out.
`--permission-prompts` came in claude 2.1.332: an older claude is refused before the start (`claude 2.1.259 is older
than 2.1.332, which a background agent (worker: sdk) needs: run \`claude update\` on the node`), and the node's
readiness marks it as a problem; above that version the version judges nothing.

An older kodel refuses a config with these keys (`unknown key: …`, or an unknown value of `worker`), see
`docs/run-formats.md` and `docs/changes.md`.

**How a codex agent is started** (written against codex 0.165.0). `codex app-server --listen ws://127.0.0.1:0
--ws-auth capability-token --ws-token-sha256 <hex>`: a WebSocket on a loopback port that answers only a bearer
token. The holder makes the token, keeps it in its memory and gives codex its SHA-256; the token is in no argv, file
or environment (TC-22), and the port refuses a client without it (401, TC-23). The holder's client is the runtime's
own `WebSocket` (Node 22, Bun): no package. codex gets an environment of its own, an allow-list (`PATH`, `HOME`,
`CODEX_HOME`, the locale, proxies and certificates; no `CLAUDE_CODE_*`, no API key of another program) with
`TMPDIR` set to a folder of the session (`tmp/` beside its records) and `KODEL_ENGINE=1`. The `-c` keys turn off
what is the person's: `features.hooks=false`, `notify=[]`, `features.plugins=false`, `features.apps=false`, and
each MCP server of the person's config (by name, from `config/read`) is `enabled=false` for the thread. kodel's
server is one more `-c` key: `mcp_servers.kodel={command, args=[… mcp --role worker --no-decisions --no-wait-hint],
env={KODEL_STATE_DIR}, startup_timeout_sec=30, tool_timeout_sec=3600, default_tools_approval_mode="approve"}`
(codex gives an MCP server no environment of the session, so the role comes by argv; a step's check may keep a
call open long). The conversation is codex's thread: the starter cannot choose its id, so it writes `agent.json`
without one and the holder writes the id codex named once (`source: "observed"`); a resume starts a new app-server
and `thread/resume`. The thread starts read-only (`thread/start` with `sandbox: read-only`), and every
`turn/start` carries the sandbox: a writable sandbox at the start makes codex write trust for the main checkout into
the person's own `~/.codex/config.toml`, after which a project's `.codex/config.toml` would start its MCP servers
outside the sandbox. A message sent during a turn enters it (`turn/steer`); an interrupt is `turn/interrupt`.
Whatever codex asks over the protocol (an approval, an elicitation, a question) is refused by the holder at once
and shown as `permission.denied` (`by: holder`); any other request of the server is answered with an error. codex's
own TUI is not opened beside the holder (it would need the token in its environment, which a sandboxed command can
read): `kodel agent attach` says `kw-<run> is driven by kodel over codex's own protocol (worker: sdk): it has no
terminal to connect. To take the conversation over: kodel agent stop kw-<run>, then codex resume <id> in <workdir>.
kodel agent logs kw-<run> shows what it does`. `kodel agent start --engine codex` without `--pipeline` is refused:
kodel starts codex only as the agent of a run. `kodel agent doctor` checks it by `codex --version` and `codex login
status`.

**What holds a codex agent** (the spike of codex, TC-45):

- **Decisions:** its kodel daemonr serves no decision tool (`--no-decisions`).
- **A person's commands:** kodel's three guards only (codex has no deny list `-c` reaches). Its sandbox refuses
  `/bin/ps`, so the second guard walks the parents one by one (`lsof -R`, `docs/decisions.md`).
- **The person's files:** its sandbox. Commands write the worktree of the run and, of the main checkout's `.git`,
  only what a commit from the worktree writes: `.git/objects`, `.git/worktrees/<run>`, `.git/refs/heads/kodel` and
  `.git/logs/refs/heads/kodel`. `.git/hooks`, `.git/config`, `HEAD`, `refs/heads/main` and every other path stay
  closed, `/tmp` too. **Open:** the other runs' `kodel/*` branches (the folder of the branch is writable as a whole)
  and `.git/objects` (an object can be removed or replaced). Run without a worktree (`worktree: mode: off`), the
  sandbox is the main checkout itself and opens none of `.git`: a commit there fails.
- **Reading and taking out:** nothing: a command reads what the person can read, the ChatGPT login file of the same
  `CODEX_HOME` among it (D-5), and the network is open (D-4; `git ls-remote` reaches a host, TC-33). The holder's
  socket and the loopback port are reachable from the sandbox; the port refuses without the token, and no frame of
  the socket carries it. Any secret in the environment of a process of the person's user is readable from the
  sandbox, which is why codex is given an allow-list.
- **The person's own settings:** hooks, `notify`, plugins, apps and the person's MCP servers are off; the worktree's
  `.codex/config.toml` is not loaded (the thread is never trusted). Not turned off: the managed config
  (`requirements.toml`, MDM, cloud) and skills, which codex loads as instructions.
- **When it ends:** a sandboxed command runs in a terminal session of its own, so the holder lists the process groups
  of codex's descendants before it signals and ends them with codex's group (SIGTERM, then SIGKILL).

**How an opencode agent is started** (written against opencode 2.0.32). `opencode serve --stdio --port 0 --hostname
127.0.0.1`, one private server per session: on a loopback port the system picks, ending when its input closes. The
holder makes a password, gives it in the server's environment only (`OPENCODE_SERVER_PASSWORD`; opencode takes no
other way, and in `--stdio` mode drops it from its own environment after reading it) and speaks the server's HTTP API
with Basic auth (`opencode:<password>`), to the address the server prints on its first line and no other. Its events
are server-sent events read over the runtime's own `fetch` (Node 22, Bun): no package (TC-54). opencode gets an
environment of its own, an allow-list (`PATH`, `HOME`, the `XDG_*` folders, the locale, proxies and certificates; no
`OPENCODE_*` of the person, no `CLAUDE_CODE_*`, no API key: opencode keeps its sign-in in its own database), with
`OPENCODE_CONFIG_DIR` set to an empty folder of the session (`opencode-config/` beside its records: the person's own
MCP servers, plugins, agents and commands are not loaded), `OPENCODE_DISABLE_PROJECT_CONFIG=1` (nor the project's
`opencode.json` and `.opencode/`), `OPENCODE_DISABLE_CLAUDE_CODE=1`, `OPENCODE_DISABLE_AUTOUPDATE=1`,
`KODEL_ENGINE=1` and the config in `OPENCODE_CONFIG_CONTENT`: kodel's server as the one MCP server
(`mcp.servers.kodel`: `kodel mcp --role worker --no-decisions --no-wait-hint` in its argv, `KODEL_STATE_DIR` in its
`environment`, `codemode: false`, `timeout: {startup: 30000, execution: 3600000}`: a step's check may keep a call open
long), `snapshots: false` (no copy of the project in the person's data folder), `share: "disabled"`, and the
project's `AGENTS.md` by its absolute path (`instructions`), which the project setting would drop otherwise. The
record of the session keeps this config and the rules after `opencode serve …` (`--kodel-config`,
`--kodel-permissions`); the holder takes them out before it starts the server, and `workerArgvProblem` reads them
back before a start. The conversation is opencode's session with the id kodel chose (`ses_<uuid>`), made by `POST
/api/session` with a title, the model and the rules of the session; before the first turn the holder asks for the
list of MCP servers until kodel's is connected (opencode starts it lazily, and a turn begun before has no kodel tool;
a server that fails fails the start). A resume starts a new server, finds the session by its id, and gives it the
rules and the model again. A kodel tool is `kodel_<tool>`; a subagent works in a child session, whose kodel calls are
calls of the session and whose end is not the turn's. A message sent during a turn enters it at its next step
(`delivery: steer`); an interrupt is `POST …/interrupt`. Whatever opencode asks (`permission.asked`) is refused by the
holder at once (`reject`, `permission.denied` by the holder); a rule that refuses a call shows as `permission.denied`
by the engine. opencode's own TUI joins a live session beside the holder (`nativeAttach: live`): `kodel agent attach
kw-<run>` runs `opencode --server <url> --session <id>` in your terminal, with the password and the same config folder
in that process's environment only (they come from the holder over its socket, the one frame that carries the
password: an argv is public), and the agent goes on when you leave it. Where the holder cannot say (an older holder),
attach says how to take the conversation over: `kodel agent stop kw-<run>`, then `opencode --session <id>` in the
folder. `kodel agent start --engine opencode` without `--pipeline` is refused. `kodel agent doctor` prints `opencode
--version`, and two rows it cannot answer: `? opencode signed in   opencode does not say: the provider of the model
decides` (``→ run `opencode` once with this model and see that it answers``) and `? opencode isolated   no: the agent
can read the password of its own server and lift its rules (TASK-3BXC)` (`→ nothing closes it in this version; see
docs/engines.md`). opencode's sessions are kept in your opencode database and show in its history; the projects it
saw stay listed there.

**What holds an opencode agent** (the spike of opencode, TC-26, TC-27, TC-45):

- **Decisions:** its kodel daemonr serves no decision tool (`--no-decisions`), and the rules deny the two decision
  tools by name.
- **A person's commands:** kodel's three guards, and `shell` rules that deny every person's command (and `kodel wait`)
  in every spelling of the binary.
- **The person's files:** the rules of the session deny edits of `.kodel/runs`, `.kodel/pipelines`, `.kodel/tasks`,
  `.kodel/config.yaml`, `.kodel/proposals`, `.mcp.json`, `.claude/settings*.json`, `opencode.json(c)`, `.opencode/`
  (each as the session folder spells it and under any folder, which covers the main checkout from a worktree) and the
  state base. **Open:** a shell command writes any file (`echo x > .kodel/config.yaml`), as with claude's lists; and
  everything TASK-3BXC opens (below).
- **Reading and taking out:** nothing: a command reads what the person can read, the network is open.
- **TASK-3BXC, open in this version.** A command of the agent reads its server's password: not in its own
  environment, but in its parent's (`ps -E -p $PPID` on macOS, `/proc/<pid>/environ` on Linux; TC-27 asserts it).
  With it the agent can: lift the rules of its own session (`PATCH /api/session/<id>`); add an MCP server, also one
  without the session's mark (`env -u KODEL_ENGINE kodel mcp`), which with `decisions.agent` on in the project would
  serve decision tools; run any command outside the rules (`POST /api/shell`); and read every provider's credential
  with its secret (`GET /api/credential`). What kodel does: the holder ends the session as soon as its event stream
  shows the rules of the session changed by anyone else, or an MCP server other than kodel's (`error`: `the opencode
  session was changed from outside kodel (…): an agent that can do this can lift its own rules (TASK-3BXC), so kodel
  ended the session`, `exited 1`). That is after the fact: what was done before the event (a command through
  `/api/shell`, a credential read) is not undone, and those two leave no event. The holder also replaces the password
  in anything it shows or keeps. Nothing else closes it in this version.
- **The person's own settings:** the global config (MCP servers, plugins, agents, commands) and the project's are not
  loaded; the sign-in is kept. Not turned off: opencode's built-in plugins, its database and the person's shell and
  its rc files (a command runs in the person's login shell).
- **When it ends:** its input is closed, then the group is signalled with the groups of its descendants (opencode
  starts each command and MCP server in a group of its own: a SIGKILL of its group alone would leave a running
  command behind).

### A session started by hand

The web page's Worker mode (`docs/web.md`) starts an agent of `worker: sdk` with no run. Its engine settings are read from
the working copy of the config, not only as committed: where the engine's block is not the committed one, the person is
shown the difference and the start waits for their word, and the agent then starts with exactly the block that was
compared. This is the one start that takes the block as it is in the working copy; the daemon, the TUI's `s` and the Start
button of a task keep to the committed one. Only an engine whose `worker` is `sdk` in the working copy can be started this
way.

### The versions of an engine

No version of an engine is required, refused or warned about (D-8): `kodel agent doctor` prints the version it
finds (`✓ claude version   <version>`, one line per engine) and that is all. An event of the engine's stream that
kodel does not know is skipped with one line in the feed (`cannot show an event of <engine>: …`), and the
session goes on. Instead of a check, the tests
are built so that one set runs against any version:

- **Recorded streams.** `fixtures/engine-streams/<engine>/v<version>/<scenario>.jsonl` with a `meta.json`
  (engine, version, date, scenarios): what the engine wrote, and in `{"kodel_sent": …}` lines what kodel wrote to
  it. `bun scripts/take-engine-stream.mjs --engine claude|codex|opencode [--bin <path>] [--raw <file>]` (opencode: `[--model provider/model]`, and the sessions it made are deleted from its database again) records them from a real
  engine (outside a sandbox, in a throwaway repository with a state folder of its own), masks ids, paths, tokens
  and the account, leaves out the person's own skills, commands, agents and plugins, and runs every string through
  the redaction of the history (`--raw` keeps the unmasked recording in a file of the person's, and masks a file
  that is there again without a new recording). A scenario written by hand (an event no engine can be made to show
  on demand) is named in `hand_written` of `meta.json` and kept by a new recording of the same version; `fhxb_committed_engine_streams_hold_no_secret` checks
  that nothing in a committed stream is left to redact. The unit tests replay **every** version folder of every
  enabled engine with one set of assertions (`fhxb_recorded_streams_replay_for_every_version`): adding a version
  is recording it and committing the folder, with no change of the tests. An enabled engine with no folder fails.
- **What people see of each stream.** Beside each recording, `<scenario>.views.txt` keeps what the stream becomes
  once the holder's rules stamp it into a session's feed: the card of the step and its log, the chat of the
  session, the manager's lines and turn state, and whether the agent counts as stopped
  (`packages/cli/test/engine-views.test.ts`). `protocol.txt` keeps every kind of message the version sent
  (`engine-protocol.test.ts`); a kind a newer version adds or drops fails until its note in `REVIEWED` says what
  kodel does with it. After a new recording, `KODEL_UPDATE_ENGINE_VIEWS=1 bun test packages/cli/test/engine-views.test.ts
  packages/cli/test/engine-protocol.test.ts` writes both, and their diff against the version before is what to review.
- **Real engines.** The scenarios with a real agent take the engines from the environment:
  `KODEL_AGENT_ENGINES` (`claude,codex,opencode`; `claude` by default) and the program of each from
  `KODEL_AGENT_CLAUDE_BIN`, `KODEL_AGENT_CODEX_BIN`, `KODEL_AGENT_OPENCODE_BIN` (a path; the engine's name on
  `PATH` by default). The test puts the program under the engine's own name in its own folder, first on the
  session's `PATH` beside `kodel`; kodel finds it by name and knows nothing of the variable or the version. The
  version `<program> --version` prints is printed and written to the results. An engine that is not there or not
  signed in is skipped with the reason (`tests/agents/sdk-engines.test.ts`). opencode's scenarios run on the model of
  `KODEL_AGENT_OPENCODE_MODEL` (`openai/gpt-5.4-mini` by default) and delete every session they made from opencode's
  database at their end.
- **The eval.** `bun run test:agents:stats -- --engines claude,codex,opencode --repeat 3 --min-rate 0.66` runs
  the six sdk scenarios (a run through a gate; a rejection with a reason, which the agent redoes; a permission
  refused; the agent does not decide its own gate; an interrupt and going on; a stop and going on) on each engine,
  three times, and fails when one passes less than 2 times in 3. `--bin claude=/path/a --bin claude=/path/b`
  makes each program a column of its own; a row is a scenario × engine × version. Under it a skipped engine is a
  failure, and a run that hit the engine's usage limit is **incomplete**: the set exits 3, never green.

To run the scenarios on another version, point the variable at its program, for example
`KODEL_AGENT_ENGINES=codex KODEL_AGENT_CODEX_BIN=/opt/codex-0.170/bin/codex KODEL_AGENT_TESTS=1 bun test
tests/agents/sdk-engines.test.ts`, or compare two in one eval with two `--bin` of the same engine. To check a new
version for good, record its streams (`bun scripts/take-engine-stream.mjs --engine codex --bin <path>`, outside a
sandbox, signed in) and commit the folder it writes; nothing else changes. Where to run what: `tests/README.md`.

### The engines and the versions checked

| | claude | codex | opencode |
|---|---|---|---|
| Checked version | 2.1.335 | 0.165.0 | 2.0.32 |
| Recorded streams | `claude/v2.1.335/`: gate, permission, interrupt, resume, background (`v2.1.332/` also, with unknown by hand) | `codex/v0.165.0/`: the same; unknown by hand | `opencode/v2.0.32/`: gate, permission, interrupt, resume, outside; unknown by hand |
| Mechanisms | `sdk` (default), `terminal`, `print` | `sdk` only | `sdk` only |
| Protocol | `claude -p` stream-json on stdin and stdout | `codex app-server`, JSON-RPC over a WebSocket on a loopback port, bearer token | `opencode serve --stdio`, HTTP and server-sent events on a loopback port, Basic auth |
| Conversation id | chosen by kodel (`--session-id`) | named by codex (`agent.json` written by the holder, `source: "observed"`) | chosen by kodel (`ses_<uuid>`) |
| `model` | `--model` | `thread/start` | `provider/model` of the session (required: a model without a provider fails the start) |
| `interrupt` | yes | yes | yes |
| `steer` (a message enters a running turn) | no: it waits for the turn's end | yes (`turn/steer`) | yes, at the next step of the turn |
| `usageLimits` | yes (`rate_limit_event`) | yes (`account/rateLimits/updated`) | no (its stream shows none) |
| `nativeAttach` | `sequential`: stop, then `claude --resume` | `sequential`: stop, then `codex resume` | `live`: `kodel agent attach` opens opencode's TUI beside the holder |
| `setModel` | yes (a `set_model` request; the models are those claude lists to `initialize`) | yes (the `model` of the next `turn/start`; the models are those of `model/list`) | yes (`POST /api/session/{id}/model`) |
| `setEffort` | yes (`apply_flag_settings` with `effortLevel`; the levels are those `initialize` lists for each model; `--effort` at the start) | yes (the `effort` of the next `turn/start`) | no |
| `rewind`, `fork`, `compact`, `turnDiff`, `todo` | no | no | no |
| What holds it | lists, `--strict-mcp-config` | codex's sandbox (above) | the rules of its session, which TASK-3BXC lifts (above) |
| `kodel agent doctor` | version, sign-in | `codex --version`, `codex login status` | version; sign-in and isolation `?` |

`session.started` of the feed carries all eleven keys of these capabilities, and the web UI shows only what the engine
has (no Interrupt without `interrupt`; with `steer` off a message sent during a turn is queued and the box says so).
Every `yes` is shown by a recorded stream of every checked version (`fhxb_recorded_streams_replay_for_every_version`).
Only the versions in the table were tried; another version is started all the same (D-8), and `kodel agent doctor`
prints the one it finds. For codex the recording is the messages of its socket, and its answers to kodel's own
requests keep only the ids the replay reads: `config/read` and `thread/start` answer with the person's own config.
For opencode, `outside` is a session changed by a request that did not come from kodel (TASK-3BXC): the holder ends
it.

### Where background agents run

A background agent of any engine (claude, codex, opencode; a run's worker or a session started by hand) is run by the
node's **executor**, the machine the node runs on (`docs/daemon.md`, "Host and executor"). The executor says which of
these engines it finds (`GET /v1/engines` probes the same programs) and runs at most `executor.max_agents` agents at work
at once, over every project and engine; the project's cap and the queue are the host's (`docs/serve.md`, "The limits").
An engine's profile is not a limit: the same `max_agents` holds whatever the engine.

The executor runs them in the sandbox the person set for the machine (`executor.sandbox`, `disk` by default;
`docs/sandbox.md`): only sdk agents then, each engine signed in for the sandbox with `kodel agent login`, and kodel's
own server served to the engine by the session's holder over HTTP rather than started by the engine. Under kodel's
sandbox codex's own is off (`dangerFullAccess` on every turn): `sandbox-exec` does not run inside another.

## The node

```yaml
- slug: implement
  kind: agent
  engine: claude
  model: sonnet
  prompt: Implement the plan in docs/plans/{{run.slug}}.md.
```

`engine` names the profile; with `engine`, `model` is passed with `model_flag`. (A `model` without
`engine` is another thing: it asks the agent that drives the run to give the step to a subagent on that
model, and is not an engine step; see `docs/history.md`, "Requested and observed model".) The timeout is
the node's, else `defaults.timeout`, else the profile's, else 3600 s.

Refused at validation, with a reason:

- `fresh_context` (the process starts fresh anyway);
- `outcomes`, a `result` check, or `join` on an engine step;
- an engine step in a pipeline that has any fork or join (not only inside a branch);
- an engine step on a host that does not run them, on Windows, or in a project whose redaction rules
  include one with a function (a session cannot apply it). These are refused before anything is
  written, on start, propose, accept and `proposals apply`;
- an engine step in a run of format 1: `UNSUPPORTED_FORMAT_FEATURE`, and the answer offers
  `kodel migrate`.

Forks, joins, `result` checks and `outcomes` on an engine step are a follow-up task.

## How a step runs

- The session is named `ke-<run id>-<visit id>-<attempt>`. `kodel agent ls` shows it.
- A run has at most one open engine record (`engineSession` in `state.json`). It is written **before**
  the session starts, and any open record blocks a new start until its outcome is known or a person
  resumes.
- Only `kodel mcp` starts a session. A person's command (`gate`, `resume`, an accept) enters the step
  and returns at once; it never waits for the step and never starts it.
- The MCP host's next tick (or `pipeline_next_step`) starts it, under the state lock. This is not a
  restart and counts nothing.
- A later MCP host finds the session by id, or by name when the id was not written yet, and joins it.
  A step that runs as a session is never restarted by the stale rule; a takeover is a join.
- The driver cannot complete an engine step. `status`, `report`, `wait` and `agent ls` only read.
- When the MCP server shuts down it stops waiting (the session runs on) and writes on stderr which sessions
  it waited for, each with `kodel agent stop <id>`. A cancel of the run ends the run, not its session, and
  its answer names the session the same way.
  The host never removes a session record.

The prompt is the node's prompt, what its checks ask, and why the last attempt failed, at most 64 KiB.

## The result

The step succeeds only when the program exits with code 0 and prints on stdout one JSON object with a
string `summary` or `result` (other keys are allowed), at most 128 KiB. `claude -p --output-format json`
prints such an object. Output over the cap fails the step; it is never cut and then read. The checks of
the node then run on the redacted output as on any step.

| Outcome | When | The attempt |
|---|---|---|
| result | exit 0, the child gone, a valid object within 128 KiB | the checks decide |
| failed | non-zero exit, killed, output cut or invalid, the profile cannot be resolved, prompt over 64 KiB, a start that threw and left no session | fails (`source: "command"`) and is retried as usual |
| unknown | anything else: the session cannot be read, belongs to another checkout, is of a newer format, a start whose result cannot be proven | fails (`source: "session"`) and the run pauses |

Kodel never reads a result or a failure while the child is alive.

## Outcome unknown

The attempt fails, the run pauses (`consecutive`) and the record stays. The reason starts with
"outcome unknown, a person decides" (a child's output cannot forge it) and names the session and
`kodel agent logs <id>` and `kodel agent stop <id>` (and "upgrade kodel" for a newer format).

Nothing goes past this pause but a person's `kodel resume`. An accept of a change of the pipeline is
refused while it holds. On `resume` kodel looks the session up:

- still running: refused, "stop it first: `kodel agent stop <id>`";
- ended, or not listed: the record is cleared and the run goes on;
- unreadable, of another checkout or of a newer format: cleared, with a warning that names the session.

The person's resume is the confirmation. It may redo the work of the lost attempt.

## Environment and redaction

The child does not inherit the host's environment. It gets `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`,
`TMPDIR` and `TERM` when they are set, the variables named in `pass_env`, and the profile's `env`.
Everything else is dropped (`SSH_AUTH_SOCK`, `XDG_*`, proxy variables, every `KODEL_*`); the session
holder adds `KODEL_ENGINE=1`, so every human-only command refuses inside the step. The working directory
is the run's workdir.

The values of `pass_env` and `env` that are at least 12 characters long are redacted as literals, with
their JSON-escaped forms (`/` also as `\/`), from everything kodel keeps: the output, what the checks see,
the journal, the session's tails and its argv. A token with `/` in it (base64) is redacted like any other.
Two kinds are not, and this is a gap: shorter values, and paths of this machine (a value that starts as a
path does, whose segments are plain words, and that exists on disk).

## The `kodel mcp` guard

`kodel mcp` started inside the process group of a live host session serves no tools, so an engine step
cannot drive its own run. The group is read with `ps -o pgid=` or `/proc/self/stat`; when both fail the
guard fails open.

Engine steps run on macOS and Linux only.

## Residuals

- A `pass_env` value the person types into the task text stays in the run: `run_started` and the state
  keep the task as typed (redacted by the project's rules only, before any profile is read).
- A secret written into a profile's `command` (an `--api-key` argument, say) is not redacted: only the
  values of `env` and `pass_env` are. It reaches the session record's argv and the input of the `launch`
  hash. Pass secrets through the environment.
- The output of a joined session is the holder's tail, which the holder redacted with the rules it was
  started with; the joining host redacts it again with the project's rules only (it does not know the
  literal values of the start). Another adapter (Kodel Server's runners) must redact its output the same way.
- A lock broken as stale while its holder is frozen inside a start can let a second start through.
- The profile's content is not pinned with the run; a changed launch shows only as another `launch`
  hash in the journal (`engine_session_started`).
- An older kodel, or a `.mcp.json` from a branch without the guard, in the child serves tools.
- The guard fails open when both `ps` and `/proc` fail.
- The guard knows a session's group only once the holder has recorded its child: in the moment between
  the spawn of the child and that record, a `kodel mcp` in the group would serve its tools. Treating every
  starting session as "inside" would withhold the tools from every `kodel mcp` of the person meanwhile, so
  it is not done; the window is the holder's start, far shorter than an agent CLI takes to start one.
- A profile cannot set or pass `HOME` (or `USERPROFILE`), which would move the state base the guard of the
  child's `kodel mcp` looks in. Under a holder (`KODEL_ENGINE=1`) the guard also looks in the account's
  own base (`os.userInfo().homedir`), so a child that changes `HOME` itself does not hide its session
  either; a program that changes the account's home or removes the variable and its group as well is
  not covered. `KODEL_ENGINE=1` alone never withholds the tools: a person's own agents carry it too.
- A descendant that moves to its own process group outlives the child.
- A resume after an unknown outcome may redo work.
- Short values of `pass_env` and `env`, and values that are existing paths of this machine, are not
  redacted.
- An absent exit code is recorded as 0 by the holder.
- `ke-` session records are never removed by the host and grow (the cost of `list()`); follow-up
  "Free finished `ke-` records".
- The child's tool calls are not in the run's history.
- A second host (Kodel Server) must provide the state lock, re-read under it and start by the same rule.

## Known gaps

- The gate report reads `agent_completed` only, so it shows no summary of an engine step.
- Engine runs get no workdir fallback.

## Managers of the node, by engine

A conversation with a manager (`docs/daemon.md`) runs on an engine you choose per conversation among those the node
offers (`GET /v1/managers/engines`). An engine is offered only when its closure is built, **a real run of its scenario
(start, a call of the node's manager tool, a stop, a continuation) is recorded here**, its program is on the node's PATH
and its sign-in is not known to be missing. The model is the conversation's (`POST /v1/managers {model}`); the
engines that are not offered are listed all the same, with the reason (`GET /v1/managers/engines`, `docs/daemon.md`).

| Engine | Closure | Offered |
| --- | --- | --- |
| claude | `--tools ""`, a strict MCP config with the node's manager server only, `--permission-mode dontAsk`, an allow list of `mcp__kodel__*` tools only, the built-in tools denied again, `--resume <id>` to continue; the argv is read back before the start | **ready**: a real run is recorded (Claude Code 2.1.335, 2026-12-03, macOS, outside the sandbox): a conversation started with a text that asks for `manager_projects`; the node's server found its holder and answered with the registry's project; a second message was answered; `stop` killed the session; the next message continued the conversation in a new session (`--resume`), and the feed showed the person's three messages through the chain. |
| codex | `codex app-server`, the person's hooks, notify, plugins, apps and MCP servers off, `features.shell_tool`, `features.unified_exec`, web search, images, the browsers, computer use, local automation, sleep, skills and their installs, tool suggestions, goals, multi-agent, remote plugins, workspace dependencies and shell snapshots off (every feature 0.165.0 has on by default that could give a tool); only a codex of a checked version manages (`CODEX_MANAGER_VERSIONS`, 0.165.x: a newer one may bring a tool on by default, so it is refused until it is checked and added); a `config/read` that fails starts no thread (the person's MCP servers are turned off only by its list); every turn read-only (`sdk.readOnly`), `approvalPolicy: never`; the node's manager server its only MCP server; `thread/resume` to continue; the argv is read back before the start. codex calls MCP tools through its code mode, which stays on: tried (2026-12-11), its `exec` had no shell, no file system and no network, and the `apply_patch` it still offers was refused by the read-only sandbox, for a sub-agent too | **ready**: a real run is recorded (codex 0.165.0, 2026-12-11, macOS, outside the sandbox, `tests/agents/sdk-managers.test.ts`): a conversation started with effort `low` and a text that asks for `manager_projects`; the server answered with the registry's project; `stop` ended the session; the next message continued the conversation, which answered from what was said before. The models come from `model/list` (with the efforts of each and its default); the model and the effort go with every `turn/start`, so they change from the next turn. |
| opencode | `opencode serve`, the person's config and the project's kept out as for a worker; the rules of the session deny everything and allow only the tools of the node's manager server (`kodel_<tool>`), its one MCP server, no Code Mode; a model is required (`provider/model`); the session's id is kodel's (`ses_…`) and continues it; the argv is read back before the start | **ready**: a real run is recorded (opencode 2.0.32, 2026-12-11, macOS, outside the sandbox, `openai/gpt-5.4-mini`, `tests/agents/sdk-managers.test.ts`): `kodel_manager_projects` called and answered, `stop`, the next message continued the conversation; asked to run a command and write a file, it had no tool for either. The models come from `opencode models --standalone` with the person's config kept out (no default: a conversation names one); the model changes for the next turns (`POST /api/session/{id}/model`); opencode takes no effort. |

What the closure leaves, said plainly: the user's own claude settings are not turned off by a flag this build can rely on
(`--setting-sources` was not checked against the installed claude), so hooks and `CLAUDE.md` of the user may reach a
conversation that decides in every project; codex keeps its collaboration tools (a sub-agent gets the same switches and the read-only sandbox). The manager's
folder is empty (`<state base>/manager-home`).
