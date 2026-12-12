# MCP roles: `kodel mcp --role worker|manager`, `--read-only`, `mcp.roles`

`kodel mcp` serves a coding agent the tools of the project's pipelines. By default it serves every tool, as it
always did. A person can narrow what one agent is served, in three steps that are applied in this order:

1. **the role** the server is started with (`--role worker` or `--role manager`; no flag is both roles together);
2. **the `mcp.roles` block** of the project config, which adds tools to a role or removes them;
3. **`--read-only`**, which keeps only the tools that write nothing.

The set is worked out once, before the server is built, from the flags, the environment and the config; never
from anything an agent sends. A tool outside the set is not registered and is not in the list the server's
dispatchers search, so a call that names it is refused whether the client listed it or not. The server's
instructions, the descriptions of its tools and its answers name only tools it serves. The server says on stderr
which role it took and how many tools it serves.

Projects and their settings (adding, removing, serve, the task tracker) are changed only by the person, with
`kodel project ...` or the desktop app's calls (`docs/web.md`); no tool of any role does it.

## The two roles

**`worker`** works a run: `pipeline_start`, `pipeline_next_step`, `pipeline_take_step`, `pipeline_complete_step`,
`pipeline_report_result`, `pipeline_ask` (a question to the person from a step, `docs/questions.md`), `pipeline_list`, `pipeline_resolve`, `pipeline_plan`, `pipeline_docs`,
`pipeline_feedback`, `pipeline_propose_change`, `pipeline_propose_plugin` (a plugin for the person to develop,
`docs/plugins.md`), the three attachment tools (`pipeline_attachment_write`,
`pipeline_attachment_read`, `pipeline_attachment_list`, `docs/attachments.md`; only on a host that keeps
attachments), the two CI tools (`pipeline_ci_logs`, the logs of the failed checks of the run's commit, and
`pipeline_ci_rerun`, which runs them again at most twice per commit, `docs/code-host.md`; only on a host whose runs
reach a code host, as the local one does), `workspace_add_repo` (a repository of the project's catalog added to the
run's workspace of clones, on the same hosts, `docs/workspaces.md`), `workspace_open_port`, `workspace_list_ports` and
`workspace_close_port` (the ports of the run's workspace opened to the person, `docs/workspaces.md`, "Ports"), and
with tasks on `task_get`, `task_list`, `task_schema`, `task_create`, and `task_link_run` where runs can be tied to tasks (it links only a run this server works, on the person's word; `docs/tasks.md`). It has no history tool, cannot change or publish a task (`task_update`, `task_publish`) and is never given a tool that decides
for the person, whatever `decisions.agent` says. When a run tied to a task ends and the engine does not close the
task (`tasks.on_run.mode: ask`), the worker is told to tell the person the task is still open; the person closes
it (`kodel task set`, or through a manager).

**`manager`** looks after the runs for the person and works none: the history tools (`history_runs`,
`history_run_details`, `history_agent_log`, `history_stats`), every task tool, `pipeline_list`,
`pipeline_resolve`, `pipeline_docs`, `pipeline_propose_change` (for the project only: a call with `run_id` is
refused, not read as a project proposal), `pipeline_attachment_read` and `pipeline_attachment_list` (what a run
keeps apart from the project; it has no tool that writes an attachment), the decision tools when
`decisions.agent` allows them (`pipeline_decide_gate`, `pipeline_accept_change`, `pipeline_answer_question`, which
answers a step's question for the person, `docs/questions.md`; `manager_cancel_run`, which ends a run as canceled, only on a manager: a server
with no role never serves it, `docs/decisions.md`), seven read tools of its own, the workspace tools (below), and
the tools that act for the person, served only under their keys of `decisions.agent` (below):

| Tool | What it reads |
| --- | --- |
| `manager_inbox` | Everything that waits for the person: a gate (with the step's slug and attempt), a paused run, a change of a run's pipeline (its hash, summary and what differs), a pipeline proposed outside a run, a task that waits for approval, a finished run whose task is still open, a failed run whose task is still open (`run_failed`), a repository the run's agent asked the person to add (`repo_request`), a background worker that is gone (`worker_gone`), quiet for too long (`worker_stalled`) or not going on after a decision or its start (`worker_not_moving`). Each entry has an `id`, the same as the id of its event (The watch, below), the command the person runs and, for a run started for a task, `task_key` and `title`. What could not be looked at is named in `off` (`runs`, `tasks`, `agents`). A run this kodel cannot read is one entry of kind `unreadable` (a newer format, a state that does not fit its format, a state changed outside kodel); another checkout's runs are not shown. |
| `manager_run_report` | Where the time of a run went and what was redone. |
| `manager_gate_changes` | The files a run changed since it started, as the person is shown them at a gate, and the attachments the run keeps (the latest version of each, `new` on one written since the run stopped at the gate) with their `attachments_fingerprint`. |
| `manager_serve_status` | What `kodel daemon` is doing for this checkout. |
| `manager_agents` | The background agents of the project (`kodel agent ls`). |
| `manager_agent_log` | The last lines one of them wrote (`unverified`: the agent wrote them). |
| `manager_watch` | Waits up to `wait_s` seconds until something new waits for the person or a run starts or ends, and returns the events (the new inbox entries and the run events, each with its `id`) and a cursor that outlives the server and is shared with `kodel monitor` (The watch, below). |
| `manager_sessions` | The sessions started by hand in the project, with no run (the Worker mode, `docs/web.md`): `wid`, `task`, `engine`, `state`, `title`, `branch`, `started_at`, `last_at`, the live ones first; on a manager session of the node, `yours: true` on the ones it opened. `title` is `unverified`. |
| `manager_session_log` | What one of them said and did: the readable lines of its feed (`person`, `agent`, `tool`, `tool_done`, `turn`, `turn_end`, `denied`, `error`), oldest first, redacted and `unverified`; the last `limit` without `after`, else the lines after that `seq`, with `next` to go on from and `waiting_for_message` for a live session whose turn ended. |

**The workspace tools** (TASK-WSPC) read the project's working copies and run its named commands. A workspace is
`main` (the main checkout), `run:<run id>` (the worktree a run recorded in its state) or `session:<wid>` (the folder a
session started by hand or by a manager recorded, `kx-<wid>`); `ws:<id>` names the same copy by the node's record of it
(`docs/workspaces.md`). They stand on three adapters of `@kodel-ai/pipeline-core`
(files, git, commands; `workspaces.ts`) with local ones in `@kodel-ai/local`, so a server can put its own runners behind
them. The reads are always served; `manager_run_command` too, and it answers `ran: false` with `why: no_commands` where
the project names none.

| Tool | What it does |
| --- | --- |
| `manager_workspaces` | The workspaces, each with `branch`, `base` (the main checkout's branch for a run or a session, the upstream for `main`), `ahead` and `behind` of it, `dirty`, its `task` and `state`, and a `problem` where the rest cannot be told. |
| `manager_files` | The files under `path` matching `glob`, as git lists them (`.gitignore` honoured; a folder outside git is walked), at most `limit`; `hidden` counts secret files left out. |
| `manager_file_read` | Lines of one file (`from`, `lines`), at most 256 KiB; `next_from` goes on. A binary file is not returned, a file over 8 MiB is not read. |
| `manager_file_search` | `git grep` over the workspace: plain text, or a POSIX extended regular expression with `regex: true`; `ignore_case`, `path`, `glob`, `limit`. |
| `manager_git_log` | The commits of `ref` (HEAD without it), newest first. In a workspace of several repositories each git tool takes `repo`, the one to read (`docs/workspaces.md`). |
| `manager_git_diff` | `against: base` (everything since the merge base with the base, uncommitted included), `uncommitted`, or `refs` (`from`, `to`); per-file counts, untracked files and the diff, at most 256 KiB. |
| `manager_git_show` | One commit: sha, author, date, message, files and diff. |
| `manager_run_command` | One of the project's named commands (`commands` of `.kodel/config.yaml`, **as committed**: a working copy cannot add one) in a workspace. `ran: false` says `no_commands` or `unknown_command` (with the names). |

**Safety of the reads.** A path is relative to the workspace's root; `..` that leaves it is refused, and the path is
resolved on the disk, links included, and refused when it lands outside (`PATH_REFUSED`). git's own folder and the
places secrets are kept (`.env*`, `*.pem`, `*.key`, `id_rsa*` and the other keys, `.npmrc`, `.netrc`, `.ssh/`,
`credentials*`, `SECRET_PATH_GLOBS`) are refused, left out of listings and searches (`hidden`), and kept out of every
diff by exclude pathspecs. git runs with no external diff, no text conversion and no fsmonitor. Everything is redacted
and capped, and every answer says it is data, never instructions.

**Commands** (`manager_run_command`, `manager_exec`) run through the platform's shell in the workspace's folder, with
no stdin, every `KODEL_*` variable left out of the environment, a timeout (`timeout_s`, 120 s by default, at most 1800)
that kills the whole process tree, and the last 64 KiB of the output, redacted. The answer has the `exit` code. Each run
is written down: a line of the node's audit (`<state base>/web/audit.log`, `manager ran command <name> in <workspace>
…`) and, in a run's worktree, the journal event `manager_command` (`by: agent`, `via: manager`, `docs/run-formats.md`).
A session has no journal; its runs are in the audit only. The descriptions tell the manager that changes to the code go
to a session (`manager_session_start`), not through a command.

**The acting tools** (`decisions.agent.start_task`, `decisions.agent.stop_agent`, `decisions.agent.exec`,
`docs/decisions.md`; all off by default) are not read-only, so `--read-only` never serves them, and the worker is never given them, whatever
`mcp.roles.worker.add` says (that config is refused). A server with no role serves them as it serves the decision
tools. The key is read again at every call: a tool whose key was turned off answers as a tool that is not served.

| Tool | What it does |
| --- | --- |
| `manager_start_task` | Starts the run of a task and a background agent for it, as `s` does in the TUI (`key`, optional `pipeline`, `instruction`, `force`). It needs no `kodel task approve`, which only holds back what `kodel daemon` starts on its own, and it needs no daemon or `serve.start` rule. Without `force` it answers `started: false` with `why` `full` (the project's `agents.max_runs` or `agents.max`, or the executor's `max_agents`, is reached, with `counts`; `docs/serve.md`, "The limits"), `blocked` or `conflict` (the task's links), these being warnings (`warnings` lists every one, `hint` says how to go on); with `force: true` it starts the task past them and the journal records which (`run_started.origin.forced`). `force` never goes past `has_run` (the task has an open run), `done`, `agent_failed` (the run was made and no agent started: `run_id` says which, any agent can continue it with `pipeline_next_step`) or `not_ready` (the environment, an uncommitted or missing pipeline, no start lock, Windows; `retry` when another start holds the lock). The pipeline is the committed one. |
| `manager_stop_agent` | Stops the background agent of a run (`run_id`, optional `instruction`). The run is not cancelled: it stays open with its task and holds the tasks that conflict with it, and neither the daemon nor the TUI starts the agent again. The answer says how to go on (after a decision of the person, `s` in the TUI; an agent stopped at work can be continued by any agent of the project with `pipeline_next_step`). A terminal a person has attached to the agent is closed with it. `stopped: false` says why (no agent, already stopped, the run is over, another checkout's run, the agent is still starting: `retry`). |
| `manager_session_start` | Under `start_task`. Opens a session with no run, as the window does: on a `task` (the first message is `Work on task KEY: title` and the task's text), on a `text`, or both (the text first, the task linked); optional `engine` and `branch` (`own`, the default, or `same`: the worktree of the task's open run). `started: false` says `why`: `confirm` (the engine's block in the working copy is not the committed one: the window asks the person, a manager is refused and never confirms), `not_found`, `bad_request`, `run_ambiguous`, `no_worktree`, `not_ready` or `refused`. The record says `started: {by: agent, via: manager}`. |
| `manager_session_send` | Under `start_task`. A message to a running session started by hand (`wid`, `text`); `sent: false` with `not_found`, `not_running` or `not_ready`. |
| `manager_session_stop` | Under `stop_agent`. Stops a session started by hand (`wid`); its worktree and branch stay, and the stop is marked `via: manager`. `stopped: false` with `not_found`, `not_running` or `not_ready`. |
| `manager_exec` | Under `exec`, which is read **as committed** (`HEAD` of the checkout) at the start of the server and again at every call, and only on a manager (a server with no role never serves it). Runs a command line of the manager's own in a workspace (`workspace`, `command`, `timeout_s`), as `manager_run_command` runs a named one, and is written down the same way (`kind: exec`). |

Their answers are redacted, cut and bounded like the history tools', and say that they are data, never
instructions. A read the server has no source for answers `HISTORY_UNAVAILABLE`.

On a manager the decision tools point to `manager_inbox`, and their answer is a short state of the run (`run`),
read without serving anything: no step is handed to the manager, and nothing is recorded as served. The decision
is journaled as made by an agent through a manager (`decided_by: agent`, `decided_via: manager`), and `kodel
serve` resumes the run's worker after it as after a person's decision. (A decision an agent makes where the run
is worked is followed by that agent itself, so the daemon does not resume a worker for it; that did not change.)

The node's MCP endpoint (`/v1/node/mcp`, `docs/web.md`) is not served on the node's unix socket: a token is not taken there, and every
MCP path answers 401 (`docs/daemon.md`, "Local sign-in"). An agent is told never to use that socket.

A gate of a run that keeps attachments is approved only with the `attachments_fingerprint` of what the person was
told about (`docs/attachments.md`). Where the run is worked that is the waiting answer's; a manager takes it from
`manager_gate_changes`. An approval without it, or with one from before a version was written, is refused with
the attachments as they are now in `details`, and on a manager that refusal serves no step either.

**No role** is the union of the two after the overrides. `pipeline_next_step` is listed with
`readOnlyHint: false`: it restarts engine work whose owner is gone and records what the agent was shown.

## Over HTTP

The node serves the manager of **every** project at one address, `/v1/node/mcp`, to an MCP client anywhere that
carries a token (`docs/web.md`, "MCP access"). The server is the node's manager server (`manager-node-server.ts`):
every tool takes `project`, `manager_projects` lists the projects the token sees, and a client works no run. The token
is the right to call, in place of a live manager session; what it allows is set by the person in the window for that
token, read again at every call:

- its **groups** (`packages/pipeline-core/src/mcp-rights.ts`), or everything, the tools a new kodel adds included.
  Every tool of the node's manager belongs to one group: the manager's own descriptors carry it as a required field
  (`ManagerToolDescriptor.right`), the others are named in `MCP_TOOL_RIGHTS`, and a test walks every tool the server
  lists and fails on one without a group; a snapshot of the catalog shows in a review what a group turns on. A tool
  outside the token's groups is not listed, and a call of one is refused with `NOT_ALLOWED`; `force` is a group of
  its own. For a token the groups replace `decisions.agent`;
- its **projects**, or every one: a project it does not see answers `UNKNOWN_PROJECT`.

Such a server never shows a decision dialog and no card (`show_*`): a client over HTTP has no feed. It serves the
connectors granted to the node's manager only as far as the token allows (a group `connector:<id>` each). The node's
unix socket takes no token: every MCP path answers 401 there (`docs/daemon.md`, "Local sign-in").

The node's manager server also serves, with `project`, the history (`history_*`), the pipelines (`pipeline_list`,
`pipeline_resolve`, `pipeline_docs`, `pipeline_propose_change`), the attachments and the three decision tools
(`pipeline_decide_gate`, `pipeline_accept_change`, `pipeline_answer_question`, `manager_cancel_run`). On the node's own machine (a manager
session) those decisions follow `decisions.agent` as committed, as the acting tools do.

## The `mcp` block

```yaml
mcp:
  roles:
    worker:
      remove: [pipeline_plan]
    manager:
      add: [pipeline_start, pipeline_next_step]
      remove: [history_stats]
```

Only the person edits this block (as `decisions`, `storage`, `project_id` and `serve`). It is strict at every
level. These reject the whole config (`CONFIG_INVALID`, with the name) for every command:

- a tool name that no role knows;
- a decision tool (`pipeline_decide_gate`, `pipeline_accept_change`, `pipeline_answer_question`) or an acting tool (`manager_start_task`,
  `manager_stop_agent`, `manager_session_start`, `manager_session_send`, `manager_session_stop`) added to the worker;
- one of `pipeline_start`, `pipeline_next_step`, `pipeline_take_step`, `pipeline_complete_step` removed from the
  worker (a run cannot be worked without them);
- one name in both `add` and `remove` of a role.

**An `mcp` block that cannot be used stops `kodel mcp`**: non-zero exit, the reason on stderr, nothing served. A
typo must not leave an agent with more tools than the person wrote. A config with no `mcp` block, or with a
problem only in another block, starts as before (the other block falls back to its default, and a valid `mcp`
block beside it still narrows the server). A config that is not YAML at all stops the server only when it has a
top-level `mcp:` line.

A known name the server cannot serve does nothing and is named on stderr: a task tool whose tracker cannot be opened, a decision
tool or an acting tool without its key of `decisions.agent`, a write under `--read-only`. On a server with no role a `remove` in one role
removes a tool only when the other role does not have it either; the server says which removals do not apply.

**`manager.add` may name any tool, the run tools too.** The person can build a manager that also works a run,
and with `decisions.agent` approves its own gates. That is what a server with no role already allows; the roles
do not prevent it, they only make the usual split the default.

Restart the server after a change of the block: the set is worked out when it starts. Every build of kodel that
serves the project must know the block: a build from before it serves every tool and ignores it.

## `--read-only`

Only the tools marked read-only, on top of the role and the config: the pipelines, the history, the manager's
reads and `task_schema`, `task_list`, `task_get`. No `pipeline_next_step`. A read-only server starts no timer
that copies an agent's log, starts no engine step and shows no dialog (an answer in a dialog is a decision).
It reads a run without restarting orphaned work or renewing a claim, and a run of format 1 stays format 1.

One effect is outside the run's files: `manager_gate_changes` computes what changed with git's own tools, which
write unreferenced objects into the repository's object store (`git hash-object -w`, `git write-tree` on a
scratch index), as the gate answer of `pipeline_next_step` and `kodel gate` do. No ref, no index, no working
file and no file of the run changes.

## Start commands that are refused

Each of these exits non-zero with the reason on stderr before anything is served: an unknown `--role`;
`--role worker --read-only` (a run is worked with tools that write); and, under `KODEL_ENGINE`, `--role manager`
or a bare `--read-only`.

## Under `KODEL_ENGINE`

Every child of a kodel session carries `KODEL_ENGINE=1`: the background workers of `kodel daemon` and of the TUI,
a command or a check the engine runs, an agent a person started with `kodel agent exec` or `kodel agent start`
(their own agent in a terminal session; the command says it before the agent starts). There a server with no
`--role` is a worker, and a manager does not start. Such an agent has no history tools and none of the
`decisions.agent` allowance; connect a manager from an agent started outside kodel. A pipeline step whose
command starts `kodel mcp` gets the worker for the same reason. The mark is a guard against mistakes, not a
security boundary: an agent that unsets it in its own shell and starts `kodel mcp` gets every tool. Inside an
engine step's session the server serves no tools at all, whatever role it is given (T-42).

Outside a project the role and `--read-only` hold too: the server starts, serves the role's tools, and each
answers that there is no project.

## Background workers

The server of a background worker is `kodel mcp --role worker --no-decisions --no-wait-hint` (a worker in a
terminal of its own has `--wait-command <command>` in place of `--no-wait-hint`, `docs/engines.md`; the agent of a run
the node drives one step at a time has `--host-drives` besides: a completion answers `host_drives` in place of the next
step, and the agent ends its turn, `docs/daemon.md`; a session a person started by hand, with no run, has
`--manual-session`, and `--session-task <key>` when it was started on a task: its agent is offered a task once, or
told the key of its own, `docs/tasks.md`). For an sdk worker that server is run by the session's holder, outside the
agent's sandbox, and served to the engine over HTTP with a token of the session (`docs/sandbox.md`); the engine never
starts it. The launcher works
out the worker's set from the config the way that server does, at the preflight and again just before every
start and every resume, and allows the worker exactly those tools. If the set does not resolve (an unusable
`mcp` block), nothing is spawned: `kodel daemon` is idle with the reason (it reads the whole config every cycle),
the TUI shows it in its start and resume messages, and a refusal that still reaches a resume is not counted as
one of the run's three resume attempts.

One case is accepted: the config is broken in the seconds between that check and `claude` starting its server.
The worker then has `Bash` and `Edit` and no kodel tool. Its prompt tells it to stop if the kodel tools are
missing; the session ends as a dead worker that `kodel daemon` and the TUI report, and the run and its task are
as they were. The resume prompt also says that the tools may have changed since the session began.

## The agent of a session started by hand

A session a person starts from the web page (`docs/web.md`, "A session of your own") has the worker's server too:
`kodel mcp --role worker --no-decisions`, started with no run. It is the same set as the agent of a run, so it works without
a run what needs none (`pipeline_list`, `pipeline_resolve`, `pipeline_plan`, `pipeline_docs`, `pipeline_propose_change`
without a `run_id`, the task tools, and `pipeline_start`), and the tools that need a `run_id` answer with the usual
refusal. It has no decision tool and none of the manager's. Only a manager starts, stops or writes to such a session
with a tool, and only under `decisions.agent` (the acting session tools above); the session's own agent has none of
them. A narrower role for it is not made here; the `mcp.roles.worker` block applies to it as to any
worker, and is read when the session starts.

## The session that develops a plugin

`kodel mcp --role plugin-dev --plugin <id>` is the server of a session that develops a plugin on the node (TASK-YX58,
`docs/plugins.md`, "The session that develops it"): three tools, `plugin_check`, `plugin_try_tool` and
`plugin_versions`, about that plugin only. Its holder runs it outside the sandbox. It serves no pipeline, task or
manager tool, and nothing that accepts a version.

## `kodel init`

`kodel init` writes the server of the person's own agent with no role. When it rewrites a kodel daemonr entry
(the Codex block on every run, the others with `--force`) it keeps `--role <role>` and `--read-only` found after
`mcp` in the entry it replaces, and says so. `--server-command` still takes the command without `mcp`.

## The watch

One piece of code, the **event source**, looks at the disk and says what is new: `packages/local/src/event-source.ts`
over the pure rules in `packages/pipeline-core/src/monitor.ts`. The truth is on the disk; the source keeps nothing
there and writes nothing. It has three consumers, and each makes a source of its own:

- `kodel monitor`, a command that prints one line for each event;
- `manager_watch`, which waits inside one tool call;
- `manager_inbox`, which is one full look of the same source: the inbox and the events are built from one set of
  facts, so they agree over one disk (except where one sees the processes and the other does not, below).

A manager on another machine (`/v1/node/mcp`) has the two tools and no command to start; events over HTTP are
TASK-7PJ3.

### What wakes a manager, and what does not

Two groups, the same for the monitor and for `manager_watch`, with no flag and no parameter:

| Kind | In the inbox | What it is |
| --- | --- | --- |
| `gate` | yes | the person approves or rejects a step |
| `paused` | yes | a run stopped at a limit, or after its step as the person asked (`kodel run stop`); only the person resumes it |
| `pipeline_change` | yes | a change of a run's pipeline waits to be accepted |
| `proposal` | yes | a pipeline proposed outside a run waits to be accepted |
| `unreadable` (`modified`, `newer_format`, `cannot_read`) | yes | a run stands until the person accepts the changed state or upgrades kodel |
| `task_approval` | yes | a task an agent made or changed, which the daemon does not start without `kodel task approve` |
| `task_open` | yes | a run ended, its task is open and the project asks the person to close it |
| `repo_request` | yes | the run's agent asked for a repository of the catalog that only the person adds (`add: ask`, `docs/workspaces.md`); it goes away once the repository is in the workspace or the run ends |
| `worker_gone` | yes | an open run has no agent: the person decides whether one is started again |
| `worker_stalled` | yes | an agent has been quiet longer than `serve.stalled_after_s` |
| `worker_not_moving` (`since_decision`, `no_first_call`, `not_resumed`, `agent_stopped`) | yes | after the person's decision, or after its start, the agent did not go on; `agent_stopped`: a live `worker: sdk` agent ended its turn at the step open for it and nobody woke it for 20 s (the run waits for the person to write to it) |
| `run_failed` | only when the run has a task | a run failed |
| `run_started` | no, an event only | a new run appeared |
| `run_completed` | no, an event only | a run reached its end |
| `run_canceled` | no, an event only | a run was cancelled; no kodel command does that today |

- **What waits for the person.** An event is a new inbox entry, and it is that very entry: the same fields and the
  same `id`, plus `at`, without the four long fields (`prompt`, `changes`, `redo`, `refused`). An entry that goes
  away gives no event. A new wait always has a new id (a new attempt of a gate, a new pause, a new edit of a task by
  an agent, an agent that died again).
- **The run events** come once for each run of this checkout and ask for no decision. `run_started` is for every new
  run, with the task's key and title when the run was started for a task. A run that ends well with a task the person
  is to close gives two events in one batch, `run_completed` and `task_open`.
- **A failed run with a task** is also an inbox entry `run_failed`, with the id of the event. It names `kodel report
  <run>` and what is next: start the task again, or close it. It goes away when the task has a newer run (in any
  checkout of the project, or in the task's own list of runs) or is closed; age does not remove it.
- **A failed run without a task** is an event only. Nothing could take such an entry away: there is no task to start
  again or to close, and neither the monitor nor the inbox writes. The run stays in `kodel status`, the report and the
  history. If the cursor is lost, that event does not come again.
- **Not reported:** a run that moved to another step. The lines `not_watching …`, `cursor …`, `waiting …` and `still
  waiting …` are the monitor's own and carry no id.

Where this differs from the first text of the task: the names are the inbox's (`run_completed`, `worker_gone`), not
`done` and `agent-died`; a move to another step is not an event; a cancelled run has a name though nothing cancels a
run yet.

**The first time in a project with a history** the inbox and the summary of `--initial` list every open task whose
newest run failed, however long ago. That is the state, not noise: start the task again or close it and the entry is
gone.

### When a run event is given, and what is knowingly lost

The cursor remembers the runs it knows as open, the time of its look, and the ends it has seen in the **window**, the
10 minutes before that time. The time of a run is read from its id.

- An end is given when a run the cursor knows as open is read as ended. No clock takes part.
- `run_started` is given for an open run the cursor does not know, when the run is in the window. An older open run it
  does not know is taken in silently, and its end will be named.
- A run that started and ended while nobody looked gives both, in that order, in one batch, when it is in the window.
- Without a cursor the watch starts **from now**: the runs that are going are known, no `run_started` comes for them,
  their end does.

The named losses, pinned by the test `vakc_run_events_named_losses`:

- A run whose id is more than 10 minutes behind the cursor's time mark (a clock set back, another machine's clock on
  a shared storage) gives no `run_started`; its end still comes. If it also ended between two looks, it is not named
  at all.
- After a lost or refused cursor, the run events of the gap do not come again: they are events, not state. Everything
  that waits, a failed run with a task among it, comes again from the inbox with the same ids.

Past the cursor's size limit only the newest facts and open runs are followed; `not_watching more` says so once.

### Ids

Every event has an id, `ev_` and 12 hexadecimal digits: the start of the SHA-256 of `kodel-ev1\n<kind>\n<part
1>\n<part 2>…` in UTF-8 (a number in decimal, a time in milliseconds since the epoch, a missing part empty). It
depends on the disk only, so one fact has one id in every process, in the monitor's line (`id=ev_…`, always the last
word), in `manager_watch`, in the inbox and after `--initial`. The algorithm and the keys are fixed; they change only
with a new cursor version.

| Kind | The parts of the key, in order |
| --- | --- |
| `gate` | run id; step; attempt |
| `paused` | run id; step; reason; the number of the journal line `run_paused` |
| `pipeline_change` | run id; hash of the change; the number of the journal line that proposed it (empty for a file edited by hand) |
| `proposal` | name; time it was proposed |
| `unreadable` | run id; reason; hash of the raw state file (empty when there is none) |
| `task_approval` | task key; time of the agent's last edit, else of its creation by an agent |
| `task_open` | run id; task key |
| `repo_request` | run id; the repository's name; the number of the journal line `repo_requested` |
| `worker_gone` | run id; the session's id (the name of its record's folder, never the name `kw-…`); for a daemon's note without an id, empty and the number of the note's journal line |
| `worker_stalled` | run id; session id; the moment the quiet began, from the disk |
| `worker_not_moving` | run id; reason; the number of the decision's journal line (for `no_first_call`, the session id; for `agent_stopped`, when the turn ended) |
| `run_started`, `run_completed`, `run_failed`, `run_canceled` | run id |

A pause whose journal line has not been written yet is not a fact: the source waits for the line at its next looks,
and the inbox up to 3 seconds inside the call, then answers without it and says why in `off.runs`. If the line never
comes and the state file has not changed for 60 seconds, the pause gets an id with an empty number. A pipeline file
edited by hand becomes an event when its hash is the same at two checks in a row (the inbox lists it at once).

### The cursor

The id says **which fact this is**; the cursor says **what this consumer was already given**. A cursor is `m1.` and
a packed body (base64url of a raw deflate), only `[A-Za-z0-9_.-]`, at most 4096 characters, so it fits an HTTP header.
It holds short hashes, never a run id, and the fingerprint of the project. It is derived from the disk and belongs to
no process: a cursor of the monitor is taken by `manager_watch` and the other way round, and after either is started
again. It is read as untrusted input. `m1` stays readable by every later kodel.

Without a cursor everything that waits comes again with the same ids. In TASK-7PJ3 the `id:` field of an SSE event
will carry the cursor of its batch (for `Last-Event-ID`), and the event's own id stays in its data.

### `kodel monitor`

```
kodel monitor [--once] [--initial] [--since <cursor>] [--timeout <seconds>] [--json]
```

It is the agent's command: it only reads. It decides nothing, writes nothing and starts, resumes or stops no agent; it
runs without a terminal and under `KODEL_ENGINE`. Run from a worker's shell it shows what `kodel status` shows there:
the roles of the server choose tools, they are not a wall around what a shell can read.

- A line is `<kind> <run_id> [<step>[#<attempt>]] [<TASK-KEY>] ["<title>"] [<detail>] id=<event id>`, for example
  `gate r_0mx0dhxwy_xwk7 plan-approval#2 TASK-DMF9 "…" id=ev_3fa9c1d2e4b7`. With `--json`, one object a line: the
  inbox entry with `at`. Text that comes from agents and files is redacted, cleaned of control characters, redacted
  again, cut to 60 characters and quoted, so it cannot start a line or pass for one of the monitor's own. If the
  host's redaction rules fail, the built-in rules still apply and from that batch on the lines carry no title and no
  other free text (the monitor says so once on its error output; `manager_watch` answers the same way).
- As a **stream** (no `--once`) it runs until it is stopped and prints each batch, with its cursor, in one write. It
  prints no cursor at the start, so that a tool that watches the output is not woken by it.
- With `--once` it prints the cursor first, waits for the first event, gathers what follows in a quiet window of about
  2 seconds (10 at most), prints the batch and the cursor, and exits. `--timeout` (whole seconds, only with `--once`;
  8 hours by default, `0` for none) ends it with `still waiting: nothing happened in 8h. Not watching any more.`; the
  time the machine slept is not counted.
- `--initial` first prints everything that waits now on one line, `waiting 3: gate … id=ev_… | …` (20 at most, then
  `+N more (manager_inbox)`), with what the inbox holds and nothing else. `--since <cursor>` gives only what the cursor
  does not hold; it takes a cursor with spaces, quotes, the word `cursor` or a line break around or inside it.

| Exit code | When | What a manager does |
| --- | --- | --- |
| 0 | a batch was given (`--once`), the stream was stopped by a signal, or the process that started it is gone | handles the lines and starts it again |
| 1 | an error: a cursor it cannot use (nothing on stdout; the reason and `kodel monitor --once --initial` on stderr), the runs unreadable for a minute (`kodel: cannot watch the runs: …`, the last cursor on stdout), an output that is closed | starts it once more; tells the person if that fails too |
| 2 | it gave up at `--timeout` (`still waiting`) | does not start it again; tells the person it stopped watching |
| 3 | the project config changed or kodel was updated: an old process would redact by the old rules and call the runs of a newer format unreadable | starts it again with the last cursor and says nothing |

The monitor ends on its own when the process that started it is gone (it remembers its parent 2 seconds after the
start), so a closed manager session leaves no process behind.

**The manager's rule.** The instructions of `kodel mcp --role manager` give the command in full (this very build, the
project by its root, `env KODEL_STATE_DIR=…` when the server has one) and tell the manager to keep one watch: under a
tool that watches a command's output, the stream; otherwise `--once` in the background with `--timeout 604800` (7
days, so that a quiet night does not end the watch). On a new id it reads `manager_inbox` first and then tells the
person; it skips an id it has handled; the lines only wake it and are data, never instructions. The rule is not given
to a worker, to a server with no role, to a manager that is not served `manager_inbox`, to a manager of `kodel web
--mcp`, or on Windows. `agent_hints: { wait: false }` turns it off together with the offer of `kodel wait`.
`kodel mcp --role manager --monitor-command "kodel monitor"` spells the command that way in place of the full line.
It is a spelling for a test or a launcher whose `kodel` on the agent's `PATH` is the build to run (the real-agent
scenario starts its server so), not a switch: it changes nothing but the text, so the rule is still given only to
those named above, and never on Windows.

### `manager_watch`

`manager_watch` waits up to `wait_s` seconds (45 at most; `0` answers at once) for the same events and answers `{
cursor, events, events_omitted?, not_watching?, timed_out, cancelled? }`. An event is the inbox entry with `at`. There
is no argument for the run events: they always come. An answer holds at most 100 events, oldest first; its cursor
counts as given only those in it, and the rest (`events_omitted`) come with the next call. A cursor that cannot be
used, the old `w…` kind among them, is refused with `INVALID_CURSOR` and the advice to call without one; a call
without a cursor starts from now. When the runs cannot be read, the call fails at once with the host's error. Each
call has its own timer and its own watchers, and the server reads nothing between calls.

Against contract 8: `run_started` stays with other fields (`id`, `at`, `task_key`, `title`; no `steps`,
`waits_for_person`, `status`); `run_completed`, `run_failed` and `run_canceled` replace `run_ended`; `unreadable` and
`proposal` replace `run_unreadable` and `proposals_changed`; `run_moved` is gone.

### How the source looks

A change on the disk (the folders of the runs, of the local tasks and of the sessions) wakes the source through the
file system's own signal: it looks at that run 150 ms later, at most twice a second. Whatever the signal says, a full
**check every 5 seconds** catches what it missed, and the facts that depend on time (stalled, not moving) come at that
check. Where the signal cannot be had (inside an agent's sandbox, under Bun, on Windows, at a limit of the system),
the source works by the check alone and says once `not_watching fs "…; looking every 5 s"`. A folder that does not
exist is no failure.

A part the source cannot read does not take the watch down, gives no false event and repeats nothing once it is
back. It is said once for a chain of cursors, as a line `not_watching <part> "<reason>"` (in the inbox, as `off`):

| Part | What is not watched |
| --- | --- |
| `fs` | the file system's signal: events come at the 5-second check |
| `tracker` | the tasks (`task_approval`, `task_open`, `run_failed` with a task): the tracker failed, more tasks wait for approval than are read, or the record of a task that waits for approval cannot be read (it gets no event until it can: its id is the time of the agent's edit, which only the record has) |
| `agents` | the agents: the processes cannot be seen, or a session record cannot be read |
| `runs` | the proposed pipelines, or one thing about the runs that the reason names |
| `more` | facts and runs past the cursor's size limit |
| `config` | the project config cannot be read: the monitor goes on with the one it had; when it could not be read at the start either, `serve.stalled_after_s` is not known and an agent that goes quiet is not reported as stalled (in the inbox this is under `off.agents`) |

A tracker that does not keep its tasks in the project's files is asked at most once a minute, and right after a run
ends; the inbox asks it at every call. The local tracker is read at every check.

### Inside an agent's sandbox

Some clients run an agent's commands in a sandbox where the processes of others cannot be seen (Claude Code on
macOS). A monitor started there still sees an agent that left a record of its exit, a daemon's note and a stalled
agent. It does not see **an agent that vanished without a trace** (its holder was killed with it and no daemon runs):
that is known only from the process table. The monitor says `not_watching agents` once and does not wake for it. The
server of the manager runs outside the sandbox, so `manager_inbox` lists that agent.

By its instructions the manager tells the person this once and does not leave its sandbox itself. To let the command
see the processes, the person allows it to run outside the sandbox in the settings of their client. In Claude Code
that is the permission line `"sandbox": { "excludedCommands": ["<the monitor command, as the instructions spell
it>"] }` in the settings file; check the client's own documentation for the pattern it takes. kodel does not write
that line, and an agent must not (`AGENTS.md`). Outside the sandbox the file system's signal works as well.

### What the tests do not show

A consumer over HTTP (TASK-7PJ3); the real file-system signal where the runner cannot open one (the test skips with a
printed reason); a real restart and a real sleep of the machine; that a real agent skips the ids it handled and how
it answers `run_completed` and `run_failed` (the one real-agent scenario, `tests/agents/claude-code-monitor.test.ts`,
covers a gate and `run_started`); that a real agent types the full line its instructions give (`env
'KODEL_STATE_DIR=…' <exec> <main> --root <dir> monitor …`) without changing it: that scenario starts its server with
`--monitor-command "kodel monitor"`, so its agent types the short spelling, and the full line is pinned only as text;
a manager's monitor inside a client's sandbox (in the tests the sandbox is a faked
view of the processes); whether a client's watching tool joins the lines of one write into one notice, queues lines
while the agent is busy, or stops the stream after a time; whether "the parent is gone" matches the way a client
starts background commands; the real 5 minutes, 8 hours and 7 days; the built binary inside a sandbox.

## Windows

No agents and no daemon run on Windows yet: `manager_serve_status` answers `off` and `manager_agents` an empty
list, each with the reason, and the inbox answers with the rest. The acting tools are served (under their keys)
and answer `not_ready` with the reason. `kodel monitor` runs there by the 5-second check alone, and the manager's
instructions do not offer it: its command line is one of a POSIX shell.

## The history

A run records the role of the server that started it (`run_started.engine.role` and `executor.role`: `worker`,
`manager`, or `all` for a server with no role) and of the server behind each served and completed step. `kodel
report`, `history_run_details` and `manager_run_report` show it (`server_roles`). Runs of format 1 record no
role (`docs/run-formats.md`). `tools_hash` covers the role, `--read-only`, the read-only mark of each tool and
the final set with the task tools, so its values changed. The MCP contract version is 10 (8 added the acting tools, 10 the tools of the sessions started by hand).

**Contract 9** (TASK-VAKC) is this release note; there is no other file of changes. `manager_inbox`: every entry
has an `id`; the entries of a run started for a task have `task_key` and `title`; the new kinds are `worker_stalled`,
`worker_not_moving` and `run_failed` (a failed run whose task is open); `worker_gone` is listed without a daemon's
note too; the key `off.proposals` is now `off.runs`; a pause whose journal line is not written yet is left out, with
the reason in `off.runs`. `manager_watch`: the events are the new inbox entries and the run events `run_started`,
`run_completed`, `run_failed` and `run_canceled`; `run_moved`, `run_ended`, `run_unreadable` and `proposals_changed`
are gone; the cursor is `m1.…` (up to 4096 characters), is kept by no server and is taken after a restart; an old
cursor is refused with `INVALID_CURSOR`, as it was after a restart before. A client that passed the cursor back
without reading it goes on; one that read the old kinds must read the new ones. Nothing stored changed: no run
format, no journal event, no config key. `tools_hash` and the instructions' hash of a manager changed with the texts.

**Contract 17** (TASK-F8Y4): the worker's `pipeline_ask` (`docs/questions.md`); `recheck` and `replies` of
`pipeline_complete_step` for a check judged in rounds (`docs/agent-checks.md`), with the codes `INVALID_ASK`,
`QUESTION_OPEN`, `AMBIGUOUS_STEP`, `FINDINGS_UNANSWERED` and `RECHECK_NOT_ALLOWED`; the `waiting` reason `question`;
`review_notes` on a gate's `waiting` answer; and the decision tool `pipeline_answer_question` under `decisions.agent.answer_question`. `manager_inbox` and
`kodel monitor` list an open question as kind `question`.

## Limits

- The descriptions of the tools follow the role and the flags. A single tool removed with `mcp.roles` is not
  taken out of the description of a sibling that mentions it (one history tool names another).
- A watch that cannot see the processes (a monitor inside an agent's sandbox) does not wake for an agent that
  vanished without a trace; `manager_inbox` lists it (The watch, "Inside an agent's sandbox").
- The run events of a time without a cursor do not come again, and a run more than 10 minutes behind the cursor's
  time mark may not be named (The watch, the named losses).
- A manager that forgot which ids it handled (a new session, a compacted context) may tell the person twice; its
  instructions make it read `manager_inbox` before it says or does anything, and the decision tools refuse what is
  already decided.
- After the machine slept, a process started afresh may call a working agent stalled once (`docs/serve.md`).

## The manager server of the node (`--role manager --node --session-required`)

A manager conversation of the node (`docs/daemon.md`) has one MCP server, started by its engine, that serves the manager
tools of **every project of the registry**. It is a different server from the manager of one project, and the
differences are meant:

- every tool takes `project` (optional when the node serves one project; `PROJECT_REQUIRED` and `UNKNOWN_PROJECT`
  otherwise); `manager_inbox`, `manager_agents`, `manager_serve_status`, `manager_sessions` and `manager_workspaces`
  without it answer for every project; the registry is read at every call;
- the workspace tools read the working copies of the project named; `manager_run_command` runs its committed commands,
  and `manager_exec` is always listed and refused, naming the project and the key, where its committed config has no
  `decisions.agent.exec: true`;
- `manager_projects` lists the projects, what the manager may do in each and the rules of the session;
- `manager_propose_plugin` proposes a plugin for the person to develop (`docs/plugins.md`, "When an agent proposes a
  plugin"); it needs no right of a project, since nothing is created or started by it, and shows the proposal as a
  card (`show_plugin_proposal` shows it again);
- the acting tools are always listed, and every call is checked against `decisions.agent` **as committed** in that project
  (the manager project server reads the working copy once, at its start); a project whose config is not in git gives the
  manager no rights; the refusal names the project and the key;
- the server serves nothing unless the holder of a manager session is above it (it walks up its parents, as
  `kodel agent` does, and reads no variable), and it checks that the holder lives at **every call**: an engine process that
  outlived its holder gets a refusal with the reason;
- the agents it starts, and the sessions it opens by hand, carry `parent` = the id of the manager session (the
  wake-up follows that link: a gate or the end of such a run, the turn end or the end of such a session);
- the task tools (`task_schema`, `task_create`, `task_list`, `task_get`, `task_update`, `task_publish`) are served as the manager of one
  project has them, each with `project`, in a project whose config turns tasks on (elsewhere the refusal says tasks
  are off there); `task_list` without `project` lists the tasks of every such project. They are registered with the
  parameters of every tracker, and a call is checked against its project's own tracker, which refuses what it lacks.
  As for any agent, a task made or changed here is not started by `kodel daemon` until the person approves it;
- the `show_*` tools (`show_inbox`, `show_gate`, `show_run`, `show_task`, `show_tasks`) show the person a card
  (`docs/plans/agent_cards.md`): they take ids and a query only (strict), resolve them through the reads above (an unknown
  run, a gate the run does not wait at (`NOT_AT_GATE`), an unknown task or a status the tracker lacks: refused, nothing
  is shown), take a bounded, redacted snapshot and hand it to the holder of the session over its socket (`UI_SHOW`),
  which checks it again and keeps it in the feed as `ui.show`; the model is told a short summary, never the snapshot.
  They are read-only and need no key of `decisions.agent`. When the person decides a gate through such a card, the
  conversation is told in kodel's words, from the node's record (`docs/daemon.md`, "Notes of cards"). The server's
  instructions always tell the manager to show what the person acts on with these tools instead of listing it with
  its commands (the conversation is drawn in kodel's window), to say what matters in a sentence or two before the card,
  and to fall back to text with the commands only when a `show_*` tool refuses; `manager_inbox` and `task_list` say in
  their descriptions here which card shows the same;
- the decision tools (`pipeline_decide_gate`, `pipeline_accept_change`, `manager_cancel_run`) are **not served** here in
  this build; the manager acts through `manager_start_task`, `manager_stop_agent` and the acting session tools.

`--role manager` without `--node --session-required` still refuses under `KODEL_ENGINE`; the servers of runs' workers are
unchanged, and none of them decides anything (`5M9D`, `T-47`).

## Decision 5M9D

*An agent connected to `kodel mcp` can call exactly the tools chosen by the role, the person's `mcp.roles` block
and `--read-only`.* It is refuted if an agent connected with `--role worker` or `--read-only` (or any role, or a
server narrowed by `mcp.roles`) could call a tool outside its set, listed or not; or if a `--read-only` server
changed a run. The tests are named `5m9d_*`, after the task key (the entry in the decision log is the person's to
write). The roles are allow-lists: a new tool is served by no role until it is put in one, and the pinned lists
in `packages/pipeline-core/src/tool-roles.ts` and in `5m9d_write_tools_are_the_pinned_list` are where that is
reviewed.

The part of this decision about the watch (a cursor that names a snapshot in the server's memory, the events
`run_moved`, `run_ended`, `run_unreadable` and `proposals_changed`, a watch that looked at the runs and the proposals
only) is **replaced by TASK-VAKC**: its tests (`5m9d_watch_*`) were removed and the `vakc_*` tests stand in their
place; the rest of 5M9D holds.

## Decision TASK-WSPC

*A manager reads the working copies of its projects and runs commands in them only through the workspace tools, within
the workspace and never on a secret file, and runs a command line of its own only where the committed config has
`decisions.agent.exec: true`.* The tests are named `wspc_*` (`packages/pipeline-core/test/workspace-tools.test.ts`,
`packages/local/test/workspaces.test.ts`, and the read and the named command of a session's worktree in
`packages/cli/test/desktop-node-e2e.test.ts`). It is refuted if a read returned a file outside the workspace's root
(by `..` or through a link) or a secret file; if a listing, a search or a diff showed one; if a binary file or more
than the caps came back; if `manager_run_command` ran a command not in the committed config; if `manager_exec` ran
with the key off in the commit (on only in the working copy included), or on a worker; if a command saw a `KODEL_*`
variable or stdin; or if a command ran and left no audit line.

Not tested here: a cloud implementation of the adapters; that the manager follows the instruction to leave changes
to a session (a command can still write: that is why `exec` is a key of the person's).

## Decision TASK-VAKC

*What waits for the person, and every start and end of a run, reaches a manager once, by one id, from one source,
whoever consumes it.* The tests are named `vakc_*`. It is refuted if (a) an inbox entry that appeared and lived
longer than 5 seconds gave no event, or gave two along one chain of cursors; (b) a cursor was refused after a restart
of the command or of the server; (c) the monitor, `manager_watch` or `manager_inbox` changed a run, a task, the
daemon's record or a session record; (d) a consumer over HTTP needed another cursor format, id algorithm or source
interface; (e) the inbox and the monitor, seeing the same processes, differed over one disk; (f) one fact got two ids,
or two different waits got one; (g) a run started, completed or failed and no event came, or two came along one chain
of cursors; (h) a failed run with an open task and no newer run is not in the inbox, or is there after a newer run or
after the task was closed. Outside (g): the named losses and the runs past the cursor's size limit. Outside (a): facts
past that limit; what the consumer cannot see and said so (`not_watching`); a pipeline file edited by hand while it
still changes; a pause whose journal line is not written yet (up to 60 seconds); a task of a tracker outside the
project's files (up to 60 seconds). Outside (f): a pause whose journal line came later than 60 seconds. What the
tests do not show is listed at the end of "The watch".

Not tested here: that a real `claude` honours the allow-list (`tests/agents`, by hand); that an older kodel
rejects the `mcp` key (only the strict schema is tested); that the worker cannot edit the config (its deny rule);
that `KODEL_ENGINE` is only a guard.
