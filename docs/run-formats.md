# Run formats: what happens to a run when kodel is updated

A run keeps the format of its stored data (the `v` of `state.json` and of the journal records). There is no
backward compatibility before the first release (AGENTS.md, "Direction and compatibility"): this kodel reads and
writes **format 3** only. A run of format 1 or 2 is not read: `kodel status` lists it as a run in a format this kodel
does not read (`UNSUPPORTED_FORMAT`), never as a changed one. Remove such runs (`.kodel/runs/<id>`, or the runs folder
of the project under `~/.kodel` with `storage: home`).

## Format 3: record ids, the host's epoch and the project

Format 3 is format 2 (forks, claims, every event below) with what a project needs to move between hosts later
(an archive of the project, a new host, the cloud) without a migration of its data:

- **Every journal record has a globally unique `id`**, a uuid (version 7, time first, made by the host). An
  archive of a project can then be added to by the ids of its records. A host that has no project of its own
  (a test, the engine in memory) gives each record an id derived from the run and its `seq`. The archive of a project
  is `docs/archive.md`.
- **Every journal record has the `epoch` of the host that wrote it**, and `state.json` has the epoch of the host
  that last wrote the run (`epoch`). The node keeps the epoch per project (`project.epoch` in the project's
  settings, `docs/tasks.md`; 1 until a project moves). A host whose epoch is older than the run's is refused
  (`STALE_EPOCH`) before anything is written: once a project has moved, the old host only reads it.
- **The run names its project by uuid**: `state.project` and `run_started.project` (`docs/daemon.md`, "The
  registry"), never by a path or a folder name.
- The event data never names a key of the envelope (`v`, `id`, `epoch`, `seq`, `ts`, `event`). The id of an engine
  step's session is `session_id` on `engine_session_started`, and the id of a gone worker's session is `session_id` on
  `worker_note`.
- The state keeps the hash of a worker's claim token as `tokenHash` (it was `token`).

### No record carries a credential

Redaction cleans the text that goes into a run. Behind it the format has a rule of its own: a record of the journal,
the state of a run, a record or an event of a session, and the settings of a project may not hold a credential.
The codec refuses to write (`SECRET_IN_RECORD`, naming the field and never the value):

- a field whose name says it holds a credential, whatever its value: the last word of the name is `password`,
  `passwd`, `passphrase`, `secret`, `token`, `credential(s)`, `authorization`, `cookie`, `bearer`, or the last two are
  `api key`, `access key`, `private key`, `secret key`, `signing key`, `encryption key`, `auth key` (`claim_token`,
  `apiKey`, `client_secret`). A name that holds a hash, a count or a reference (`tokenHash`, `max_tokens`,
  `secret_ref`) is not one;
- a text that still has the shape of a credential after redaction (a key or a token of a known kind, a private key,
  a JWT, a URL with a password, a bearer token, an assignment to a secret name);
- a repository's `clone_url` with a user, a password or a token in it (an SSH address names a login and is kept).

A decision that would store such a record is refused whole: nothing of it is written (fail closed). The rule is in
`@kodel-ai/pipeline-core` (`secret-fields.ts`) and every codec calls it.

The sections below tell how the events and fields of format 3 came in. Where they speak of format 1, an older
build or `kodel migrate`, that is history: a run of an older format is not read any more.

## The name of a session

Kodel journals the name of the agent's session next to its id: the field `session_name` in the `executor` of
`run_started`, `step_served` and `agent_completed`, and the event `agent_session_named` (see
`docs/history.md`). Neither decides a step, and nothing is rewritten:

- A run of format 1 is unchanged. Format 1 has no place for the event (`sessionNames` is false for it, and the
  copy of the agent's log does not offer it); the field in `executor` is written to its records as to any other.
- A run of format 2 that was going when kodel was updated gets names from then on, one event per named session on
  the first pass of the copy of the agent's log. Records already written are not rewritten.
- An older kodel that works on the same run ignores the event and the field. It counts the event as a sign of
  life, so a run whose agent is stuck, in a session that is renamed, looks alive to it. If it rewrites the
  `agentLog` of the state it drops the hashes of the names, and the newer kodel journals a name again.

## Limits that a newer kodel cannot lift in an older one

If an older kodel (a session you have not restarted, a `kodel` older on your `PATH`) works on the same
run:

- It refuses a project config with a key it does not know. `main` before forks refuses `agents:`; the
  published beta also refuses `decisions`, `history`, `prompts`, `executor`, `tool_log`, `storage` and
  `project_id`. In a project that uses one of them the older kodel cannot start at all.
- The beta does not see runs kept with `storage: home` and keeps its trusted hashes by path, not by
  project id.
- Neither older kodel retries a lock another process holds: on Windows a call can fail once with
  `EPERM` while the newer one holds it (the state is untouched; try again), and the rename of
  `state.json` can fail while the older process has it open.
- After the newer kodel starts a run of the newest format for a pipeline and task, the older
  `pipeline_start` for that same pair throws instead of starting a run.
- An older `kodel wait` that watches a run that was upgraded is not told what happened.
- An older process that writes back a state it kept in memory after the run was upgraded leaves a run
  the new kodel refuses to read (it says the state is written in an older format than its journal records); finish such a run with the
  kodel that has it open, or upgrade first and close the older session.
- The beta may not read a run after a newer kodel has written it: its shape has grown since.

These are known and are not tested in CI. A run from before pipelines were kept in versions
(`meta.json` format 1) is read and listed, but no kodel except the one that started it can continue it;
it still blocks `pipeline_start` for its task until it is finished.

## The way up

`kodel migrate <run>` has nothing to do for a run of format 3, the only format this kodel reads.

## Pipelines written with `format:`

The key was renamed to `version` before the first runs this repository keeps (`format: 1` is now a
generic unknown-key error). Accepting both keys in pipeline files, with an error when they differ, is
proposed in a follow-up task. No kept pipeline of a supported run uses `format:`, so the reader of kept
pipelines does not accept it.

## Tool calls (TASK-ZKRH)

The record of the agent's tool calls adds an optional `toolCalls` key to `state.json`, two journal events
(`tool_calls_recorded`, `tool_calls_failed`) and `tool_calls` to `run_started.history`, in format 1 and in
format 2 alike (the codec of format 1 keeps them as it keeps `usage`). A run that was going when kodel was
updated has no `tool_calls` in its frozen history, so it reads `not_captured` and goes on as before; a run
started after the update records tool calls. A kodel from before the update refuses a project config that has
`history.tool_calls` (the `history` section is strict). It reads and goes on with a run of format 2 that holds `toolCalls`
and its events (the codec of format 2 keeps what it does not know): it ignores them and leaves the state key as it was, so
the cursor lags and a newer kodel catches up later. A run of format 1 never holds them in practice, since new runs start in
format 2 and a run that was going has no `history.tool_calls`; an older codec of format 1 would refuse them as "cannot
read". Nothing here needs `kodel migrate`.

## Engine steps (TASK-NNR3, T-42)

Format 2 is amended in place, with no new version (rule 5): the state gains an optional `engineSession`
key, the open record of a step that runs as a session (`docs/engines.md`). It is absent for every run
without engine steps, so such a run writes the same bytes as before. No published build wrote format 2.

- A new journal event, `engine_session_started` (`node`, `attempt`, `name`, `id`, `launch`), in format 2
  only. Format 1 has no place for it or for the key: an engine step in such a run is refused with
  `UNSUPPORTED_FORMAT_FEATURE`, and the answer offers `kodel migrate`.
  A host that joins a session whose id was never written (it found it by name) writes the event with
  `launch: "unknown"`: it did not build the launch, so it has no hash of it.
- `run_resumed` may carry `session` (the session a resume cleared), and `node_finished.source` may be
  `session` (an attempt whose outcome is unknown).
- A run in flight is unaffected: it has no engine step, and none can be added while engine steps are off.
- A dev build from before this change says "was modified" for a run whose pipeline has an engine step. A
  build with this change says "upgrade kodel" for a kept copy whose hash matches but which has a field it
  does not know.
- The refusal of an engine step no longer guards a run whose engine node was removed by an accepted change
  after a resume.

Golden fixture: `fixtures/formats/v3-engine/`, a real run with an engine step.

## Worker notes (TASK-G8KM, T-44)

`kodel serve` (`docs/serve.md`) journals the event `worker_note` when a background worker of a run is gone
(`what: gone`, `worker`, `id?`, `reason`: `lost`, `killed`, `exited` or `not_started`, `exit_code?`, `at?`; see
`docs/history.md`). It decides no step, the state has no new field, and nothing is rewritten:

- A run of format 2 gets the event from now on, a run that was going when kodel was updated too. Records
  already written are not rewritten. Format 2 is amended in place, with no new version (rule 5): an engine of
  format 2 that does not know the event reads it, writes it back and decides as if it were absent, and an
  older engine that writes the run back drops nothing, since the journal is only appended to.
- A run of format 1 is unchanged. Format 1 has no place for the event (`workerNotes` is false for it): the note
  is a quiet no-op, not a refusal, so nothing offers `kodel migrate` for it, and the daemon logs the death
  instead.
- An older kodel that works on the same run ignores the event. It counts it as a sign of life, so its TUI may
  date the wait of a run by it.

Golden fixture: `fixtures/formats/v3-worker/`, two runs with a note. The engine, the host
(`LocalPipelineHost`) and the daemon (`createServeDaemon`) that wrote them were real; the launcher was the
`ScriptedLauncher` of `@kodel-ai/testkit`, so no agent process ran (`fixtures/formats/README.md`).

## The `serve` block

The project config gains a `serve` block (`docs/serve.md`); the config `version` is not bumped. A kodel from
before this change refuses the whole config while the block is there (`unknown key: serve`, "upgrade kodel or
remove the key"), so in a project that uses it an older kodel cannot start at all. An MCP server that was
already running when kodel was updated does not read the config again and does not mark the tasks its agent
makes (`docs/tasks.md`): restart the agents' sessions after the update. The four task keys the mark adds are
optional and kept by an older kodel as they are.

## Terminal workers (TASK-EKAV, T-47)

No run format changes: the state, the journal and the kept pipelines are as before.

- **The project config** gains `engines.<name>.worker` and `engines.<name>.terminal` (`docs/engines.md`), and a
  profile's step `command` becomes optional; the config `version` is not bumped. Present configs load
  unchanged. A kodel from before this change refuses a config that has the new keys (`unknown key: …`), as it
  does for `serve`. With the key absent a worker is now a terminal session; `docs/changes.md` has the one line
  that keeps print workers.
- **The session records** (format 1, not frozen) gain a record file, `agent.json`, and the name marker of a
  resumed session moves to the new record (`docs/session-formats.md`). No change of `v`: a build that does
  not know the file derives the same status, lists and removes the session.
- **The record of `kodel serve`** (format 1) gains the optional `counts.alive`; `counts.workers` keeps its
  meaning, so an older TUI or `--status` reads it right. No change of `v`.
- **A run in flight at the update.** A `claude -p` worker that is alive is listed and resumed by the old
  rule. One that already exited at its gate has no `agent.json`: the id of its conversation is read from the
  argv its record keeps (which the launcher wrote), so it is resumed after your decision and keeps its
  `max_runs` place until then. The resumed session runs as the setting says now (`terminal` when the key is
  absent; Claude Code continues a conversation across the two); where that cannot run the resume is refused
  with the reason, makes no record and counts as a failed attempt.
- **An older kodel beside a newer one.** An older daemon or TUI sees a terminal worker at a gate as a running
  worker (it holds a `max_workers` place for it and may call it stalled) and a `lost` one as dead. Use one
  build for the daemon, the TUI and the workers of a checkout.

Fixtures: `fixtures/session-formats/v2/` (`agent-chosen.json`, `agent-resumed.json`, and
`worker-print-before-t47/`, the record of a print worker taken from the launcher and the holder of the build
before this change), `fixtures/serve-formats/v1/serve-alive.json`.

## Task links (TASK-9RZD, T-45, T-46)

No run format, journal, session record or serve record changes. The task files of the `local` adapter gain
two optional keys of format 1, `depends_on` and `conflicts_with` (`docs/tasks.md`); `v` stays 1 and a file
without them reads as before. After the update:

- a run in flight goes on as it was; a task without links is started and ordered as before (with the `local`
  adapter the order is the same: priority, then `created_at`, then the key);
- the task tools gain parameters (`TASK_TOOLS_VERSION` 2): an MCP server that was already running does not
  offer them until the agent's session is restarted;
- **a kodel from before this change ignores the links.** It keeps both keys when it rewrites a task file (at
  the end of the file) and its `kodel serve` starts a task that a newer one would hold back. Update every
  kodel that runs `kodel serve` on the repository before you rely on the links.

## A step that asks for a model (T-43)

A node `model:` without `engine` asks the agent that drives the run to give the step to a subagent on that
model (a worker, in a fork worked in parallel). It is a field of the pipeline file and stores nothing by
itself: the model asked for is read from the pipeline kept with the run (`specs/<hash>.yaml`) when the
report is built.

- A run of format 1 refuses a pipeline that has such a step, in a proposal, an accepted change and a run's
  own change (`UNSUPPORTED_FORMAT_FEATURE`, and the answer offers `kodel migrate`), the way it refuses an
  engine step: the kept copy would be a pipeline the engine that wrote the run cannot read. It is the
  pipeline feature `model` of format 2.
- A run in flight is unaffected: no pipeline written before can hold the field without `engine`.
- An older kodel, including the published beta, refuses such a pipeline as one it cannot parse; a dev build
  from before this change says "was modified" for a run whose kept pipeline has the field.
- For a step that a fork's worker did, a later change adds one optional field to the journal event
  `agent_completed` (`worker_models`, see `docs/history.md`, "Requested and observed model"); that change
  is made in place in format 2 too.

## The role of the server (TASK-5M9D)

`kodel mcp` can be started with a role (`docs/mcp-roles.md`), and a run records which server was behind it:
`run_started.engine.role`, and `executor.role` on `run_started`, `step_served` and `agent_completed`, are
`worker`, `manager`, or `all` for a server started with no role. A gate or a pipeline change an agent decided
through a manager's server carries `decided_via: manager` beside `decided_by: agent`. All of it is in journal
records only: `state.json` has no new key.

- Format 2 is amended in place, with no new version (rule 5). No decision of the run reads these keys: `decide()`
  works from the state, and the journal is only appended to. An engine of format 2 that ignores them decides
  every step the same way, and an older engine that goes on with the run never rewrites a journal line, so it
  cannot drop a key and the newer engine decides the same after it. The capability is `executorRole`.
- A run in flight is unaffected: its records already written are not rewritten, and the ones written from now
  on carry the role. A run started before the update reports the roles of its later steps only.
- A run of format 1 records no role (`executorRole` is false for it): the host leaves the key out, the run
  goes on as before, and `status` and `report` show no role for it. The encoder of format 1 refuses the key,
  so it cannot be written there by mistake. Nothing offers `kodel migrate` for it.
- `decided_via` is read by `kodel serve` and the TUI, not by the run: after a decision made through a manager
  the run's worker is resumed, as after a person's decision. An older kodel that does not know the key reads
  the decision as an agent's own and does not resume the worker; continue such a run with any agent.
- A run worked by servers of two roles may journal one more `step_served` for a step: the record is deduped by
  what the agent was shown, and a text that differs by role is another record. That is bookkeeping of the
  history; it counts toward the cap on served records, and when the cap is reached records stop, steps do not.
- `engine.tools_hash` has new values: it now covers the role, `--read-only`, the read-only mark of each tool
  and the final set with the task tools. `engine.contract_version` is 7 (6 is the attachment tools, T-45).
- Was format 2 published? The registry lists `@kodel-ai/kodel` `0.1.0-beta.0` (2026-10-25, `latest`) and
  `0.1.0-beta.1` (2026-10-28, `beta`), asked on 2026-11-22. Which of them wrote format 2 was not established
  from the registry, and the amendment does not depend on it: the argument above holds for a published format
  too.

Golden fixture: `fixtures/formats/v3-roles/`, two runs made by real `kodel mcp` servers (one with no role, one
with `--role worker`), one finished and one open.
`fixtures/formats/v3-manager/` holds `decided_via`: three open runs made by real servers with `decisions.agent`
on, a gate and a pipeline change decided through a `--role manager` server and a gate decided by an agent
where the run is worked.

Release note, on its own line because it was found while planning and not asked for: `pipeline_next_step` is
now listed with `readOnlyHint: false`. It restarts engine work whose owner is gone and records what the agent
was shown, so it is not served by a `--read-only` server; a client that approves read-only tools by itself
will ask for it.

## The local socket (`local`)

The node's unix socket (`<state base>/run/node.sock`, `docs/daemon.md`, "Local sign-in") signs in its clients as the
person, with no device. What a person does over it is marked, so that it can be told from a paired device's action
and from a terminal's. The word is `local`, in three places, all in format 2 and all added in place (rule 5 below):

- `decided_via: "local"` on the journal record of a person's decision made over the socket: `gate_decided`,
  `run_finished` of a cancel, `run_resumed`. It carries no `decided_by`: that key is the agent's mark, and these
  decisions are a person's. `decided_via` now says where a decision came from when it was not the person's own
  terminal: `manager` (with `decided_by: agent`) or `local`.
- `run_started.origin.via: "local"` (and `started.via` of the session record) for a task started over the socket.
- `stop.json`'s `via: "local"` for an agent stopped over it (`kodel agent ls` says "over the local socket").

Why no new version (rule 5): an engine of this version that ignores the word decides every step the same way (a
`decided_via` is read only beside `decided_by: agent`, the origin is read as a kind and kept as a string, and an
unknown `via` of a stop is dropped as an optional note), and an older engine that writes the run back and drops it
leaves the newer one deciding the same way. Capability: `decisionSource` (true for format 2, false for format 1,
whose encoder is unchanged). A run of format 1 gets no mark in its journal; the audit of the node has the line.
A run in flight is not rewritten: its records already written stay as they are, and the ones written from now on
over the socket carry the word. Golden fixture: `fixtures/formats/v3-local/`.

## Attachments (T-45)

A step can keep files with the run (`docs/attachments.md`). Each stored version is one journal event,
`attachment_written` (`node`, `attempt`, `name`, `version`, `ref`, `type`, `bytes`, `lines?`, `sha256`,
`scanned`, `redacted?`, `claim?`, and the fork fields of the visit when the step is in a fork); the files are in the run's `attachments/` folder. The state has no new field: like
every event, a write advances `state.seq` and nothing else, and the bounds and the history of a name are
read from the journal.

- A run of format 2 takes the event from now on, a run that was going when kodel was updated too. Format 2
  is amended in place, with no new version (rule 5): an engine of format 2 that does not know the event
  decides every step the same way, and has nothing to drop when it writes the run back.
- A run of format 1 refuses the write before a file or a record is made (`UNSUPPORTED_FORMAT_FEATURE`, and
  the answer offers `kodel migrate`), and refuses a pipeline with an `attachment` check in a proposal, an
  accepted change and an edit of the file: it is the pipeline feature `attachment` of format 2.
  `kodel migrate` leaves the `attachments/` folder alone.
- **An older build of format 2 lacks the protection, not the run.** A kodel from before this change lists
  no attachments and approves a gate without comparing them with what the person saw. It decides every
  step as before; what it lacks is a check that did not exist when it was built. No published build writes
  format 2, so this is a dev session that was not restarted after the update: restart it.
- An older kodel that reads a run whose kept pipeline has the `attachment` check says the pipeline was
  written by a newer kodel ("upgrade kodel"), never that it was modified.

Golden fixture: `fixtures/formats/v3-attachment/`, one run with two versions of a text, a PNG and the check
(`fixtures/formats/README.md`).

## Who canceled a run, and why (NE3N)

A cancel ends a run with the `run_finished` record it always had, `status: canceled`. The record now
also keeps who canceled it and why: `reason` (it existed already, and is now filled), and for a cancel an
agent made on the person's instruction `decided_by: agent` and `instruction`, plus `decided_via: manager`
in format 2. Nothing is new in the state, and no event is new.

- A run of format 2 keeps the fields from now on, a run that was going when kodel was updated too. Format 2
  is amended in place, with no new version (rule 5): the fields decide nothing, so an engine that does not
  know them decides every step the same way, and one that drops them leaves the run `canceled`.
- A run of format 1 keeps `reason`, `decided_by` and `instruction` as well (its journal holds the fields
  of a record as given, as it already did for an agent's gate decision); `decided_via` has no place there.
- A cancel of a run that has completed or failed now answers `RUN_FINISHED` instead of a quiet success; it
  still writes nothing, for a run of either format.

Tested on the golden runs `fixtures/formats/v3-cancel/` (a run canceled through a manager's server, and one
canceled by the person): each opens, is written back as it was read, reports the agent's cancel in
`agent_decisions`, and reads as `canceled` with the new fields taken out of its `run_finished`.

## Stop after the step

A run of format 2 can be marked to stop after its current step (`kodel run stop`, `docs/decisions.md`). Format 2 is
amended in place:

- the state may carry `stopAfterStep: {at, reason?}`; a visit may carry `stopped: true` (an open agent step set aside
  at the mark); a pause may have the reason `stop`, with the held route in `blocked`, or none for a step set aside;
- the journal has `stop_marked` (`reason?`, `set_aside`: the steps set aside, `decided_via?`), `stop_cleared` (the
  mark taken off before any step stood) and `run_paused` / `run_resumed` lines with `reason: "stop"`.

A run of format 1 has no place for any of it: marking one is refused with `UNSUPPORTED_FORMAT_FEATURE`, and
`kodel migrate` takes it to format 2 first. An engine from before this change reads a marked run of format 2 but does
not know the reason `stop`: as nothing is released yet, such a run is cleared rather than read by an older engine.

## How a run was started, and who stopped its agent (manager_start_task, manager_stop_agent)

`run_started` may carry `origin: {by, via, agent_instruction?, forced?}`: `by` is `person` or `agent`, `via` is `tui`,
`web`, `cli`, `manager` or `local` (the node's unix socket; a closed list: a new path, such as Kodel Server, adds a value in its own change), `forced`
lists the warnings the start went ahead of (`full`, `blocked`, `conflict`) as the engine found them, and
`agent_instruction` is what the agent says the person told it (at most 2000 characters, redacted like any text). The
path that made the call sets `by` and `via`, never a tool's argument: `pipeline_start` takes no such field, and a run
started by `kodel serve` or by `pipeline_start` has none ("not one of these paths"). `origin` names a kind and never a
person or a device, so `history.executor: false` does not turn it off (`docs/history.md`). A second journal event,
`agent_stopped` (`by: agent`, `via: manager`, `agent_instruction?` at most 500 characters, redacted), says that an agent
stopped the run's agent through a manager's server; it is not written for a run that has ended. A third,
`manager_command` (TASK-WSPC: `by: agent`, `via: manager`, `kind` `named` or `exec`, `name?`, `command` at most 2000
characters, redacted, `exit`, `timed_out?`, `duration_ms`), says that a manager ran a command in the run's worktree; it is
not written for a run that has ended, is not a sign of life, and its capability is `managerCommands` (false for format 1).
A run written by a build from before it is still read, and an older build ignores the event.

- Format 2 is amended in place, with no new version (rule 5). The state has no new key. Neither the field nor the event
  is read by any decision of the run: an engine of format 2 that ignores them decides every step the same way, and an
  older engine that goes on with the run only appends to the journal, so it cannot drop either. The capabilities are
  `origin` and `agentStops`.
- A run in flight is unaffected: its records already written are not rewritten, and a run that was going when kodel was
  updated has no `origin` (it was started before there was one). It takes `agent_stopped` from then on.
- A run of format 1 holds neither (`origin` and `agentStops` are false for it). The encoder of format 1 refuses a
  `run_started` with `origin` and the event, with `UNSUPPORTED_FORMAT_FEATURE`; in practice a new run is always format 2,
  so the host never writes one there, and the event is a quiet no-op, not a refusal: nothing offers `kodel migrate`.
- A build from before this change reads such a run: the codec of format 2 keeps what it does not know, so it ignores the
  field and the event and writes the journal back as it was. It does not know `agent_stopped` is not a sign of life
  (it is left out for `worker_note`), so its TUI may date a wait by it.

Golden fixture: `fixtures/formats/v3-origin/`, two runs made by a real `LocalPipelineHost`:
one started as an agent through a manager (with `forced` and the agent's words, and an `agent_stopped`), left open, and one
started by a person at the TUI and finished. The session record has its own note: `startedBy` and the `via` of a stop
(`docs/session-formats.md`).

## Steps on the code host

The node kinds `pr`, `ci` and `merge` work on the pull request of the run's branch through the code host of the
project (`run_host`, done by the host's `runHostOp`). Three things are stored:

- `command_finished` of such a step has `outcome` (the label the host answered: `passed`, `conflicts`,
  `all_passed`, `required_passed`, `no_ci`, `required_failed`, `changed_after_approval`, `failed`) and `result` (what
  the host found, redacted). A command step writes neither.
- `gate_decided` has `head`, the commit the person was shown (40 hex digits), when the screen sent one.
- The state of a gate has `approvedHead`, the head of its latest approval (an approval without a head removes it);
  a `merge` merges only that commit.

Format 3 is amended in place (rule 5): a run without these kinds never writes the fields, and the codec keeps what
it does not know. The pipeline feature `code` says a format can hold a pipeline with these kinds; a format without it
refuses such a pipeline before anything is written. A host with no code host fails such a step with a reason that
says so; the run stays readable. A golden fixture follows with the first runs on a real code host.

## When the formats change again

Until the first release a format may change in place or get a new `v`; a reader of an older format is not kept, and
the change says in its pull request that old runs become unreadable (AGENTS.md, "Direction and compatibility"). At
the first release the formats are frozen.
