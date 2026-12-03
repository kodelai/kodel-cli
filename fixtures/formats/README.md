# Golden runs of the stored formats

Run history is read by every later engine and is never rewritten (AGENTS.md, "Stored data and
compatibility"). Each directory here, `v<N>/`, holds finished runs written by the real engine of
run-state format N (the `v` of `state.json` and of the journal records); `v1-open/` holds open runs
of format 1 (see its section). In each, the host, the store, the
process executor and git did what they do in a run of `kodel mcp`; only the agent's part (the files
written, the steps completed) was played by a script, and the person's decisions were made through
the host methods the commands call (each section says how). The tests look at every run
in every directory here with the current engine (`packages/local/test/formats.test.ts`,
`packages/pipeline-core/test/format-codecs.test.ts`, `packages/local/test/v1-continue.test.ts` and the
`t41_` format tests in `packages/cli/test/cli.test.ts`): every run must open (`status` and `report`
work), every codec must write a run back as it read it, an open run must go on in its own format,
and reading must not change a byte. A directory is named `v<N>` or `v<N>-<tag>` (`<N>` is the
format its codec reads); every format has a codec and a directory.

## `v1/`

Two runs of the `dev` pipeline: `r_0mvimyn54_tc9o` (a change of the pipeline accepted by a person;
3 gate decisions) and `r_0mviewgvl_i1ig` (feedback from the agent; 3 gate decisions). Each
has `meta.json`, `state.json`, `journal.jsonl`, `snapshots.json`, `specs/` and `reports/`.

**Format 1 is read and written by its own codec** (AGENTS.md, "Stored data and compatibility", rule 5):
a run of format 1 goes on in format 1 to its end, and `status`, `report` and the history read it.
These two runs were written by an early build of the engine, before the published beta. Forks
replaced `pause` by `pauses[]` and added `forks` and a fork attribution to visits; format 1 cannot
hold them, so a run of that format that is asked for one is refused before anything is written
(`UNSUPPORTED_FORMAT_FEATURE`), and the person can upgrade it with `kodel migrate`.
`v1/history/` holds golden event streams of the agent's log, not runs.

They were taken with `node scripts/take-format-fixture.mjs v1 <run dir> ...`, from the run
directories under `.kodel/runs` (or `~/.kodel/projects/<project_id>/runs` with `storage: home`; the files are the same).
Two things differ from the originals:

- The absolute workdir of the run (`meta.json`, `state.json` and the journal) is the placeholder
  `/kodel-fixture/workdir/<run id>`. It does not exist, so a test that needs the workdir of a
  finished run fails. Only those files and `served/*.json` are rewritten; every other file
  (artifacts, patches, specs) is copied byte for byte, and the script refuses a run that holds a
  path of the machine there.
- `seal.json` is left out. It holds the hashes of `state.json` and `journal.jsonl`, which the
  placeholder changes, and a copied seal would read as "modified". A fixture reads as `unsealed`.

`hashes.json` lists the sha256 of every file in the directory. The test fails if a file is edited,
removed or added: do not fix such a failure by regenerating the list, add a new version instead.

## `v2/`

The current run-state format (forks; `pauses[]`, `forks`, `effects[]` on `pipeline_accepted`). Four
runs made by `bun scripts/take-v2-fixtures.mjs`, two of the `dev` pipeline and two of fork pipelines,
and taken with the script above; the tests open every one of them (`status`, `report`, the history
of the pipeline) and check that reading changes no byte. A reader was not shipped for the break from
1 to 2 (see above), so `v2/` is where the frozen history begins.

What is real: the runs went through `LocalPipelineHost` of `@kodel-ai/local`, the host `kodel mcp`
and the commands are built on, with nothing replaced. Every step was handed out by `nextStep` with
`serve` (as `pipeline_next_step` hands it out), so each has a `step_served` record, a `served/` file
and an entry in `state.served`; the host was given a build (`engine.version` `0.1.0`, the version of
`packages/cli/package.json`, `commit` `fixture`), so `engineVersion` is stamped and every hand-in
carries `engine_version` where it differs; the `executor` records name the client the host observed,
the script itself (`take-v2-fixtures`), and nothing else. The commands of the pipelines were run by
the real process executor in the run's worktree and their output is in `artifacts/`; the scratch
repository has a `package.json` whose `typecheck`, `lint`, `build` and `check:artifact` scripts are
`node -e 0`, one smoke test for `bun test`, and a bare `origin` for `sync` and `publish`. Every
agent step's files were committed in the worktree before the step was completed (author
`Kodel Fixture <fixture@example.com>`), so `head` and `tree` of the hand-ins move with the run and
`run_finished.commits` lists the commits since the base. The snapshots, patches (`changes/`) and
worktrees are git's.

What the script played: the agent (the files a step asks for, the result reports, `feedback`, the
proposal, `completeStep` with its outcome) and the person (`decideHuman` at the gates, `acceptChange`
for the proposal and for the file change, `resume` of the paused branch: the same host methods
`kodel gate`, `kodel pipeline changes apply` and `kodel resume` call). The `dev` pipeline of the
scratch repository is this repository's `.kodel/pipelines/dev.yaml` with the two `publish` checks
that ask GitHub (`gh pr view`) left out, and with them the `publish -> impl, when: conflicts` edge
only the second could take: the scratch repository has no pull request. Its other four `publish`
checks ran (not `main`, a clean tree, `Signed-off-by`, HEAD pushed to `origin`).

- `r_0mvu1vxry_4ggv` (`dev`): the agent's proposal to change the `plan-critique` prompt, accepted
  while that step was being worked (`effects: [{ kind: "restart", node: "plan-critique" }]`, a
  superseded attempt); a note from the agent (`feedback_reported`); three gate decisions (the plan
  rejected once, then approved; the result approved); the whole path to `publish`, with result
  reports (a minor and an info finding) and `verify`, `test`, `build`, `sync` really run. Five
  commits, ten served steps.
- `r_0mvu1w1ng_dk6c` (`dev`): a change made in the run's pipeline file (the `review` prompt, a step
  the run never reached: `effects: []`), accepted; a note from the agent; `plan` ending with
  `nothing_to_change` and its gate rejected once, then approved. Two commits, two served steps.
- `r_0mvu1w2tp_ssyf` (`fork`): `examples/pipelines/fork.yaml` with `verify` taking 1.5 s and the
  `test` command failing the first time it runs: `impl`, then `verify` and `test` at the same time
  (two overlapping command branches, `fork_started`, `branch_settled` with one failed), the join `fix`
  entered with the failed branch's feedback (`join_reached.failed`), `restart_failed` running `test`
  again, and the run completing on the join's second visit. Its `state.json` carries `forks`, its
  `active` visits carried the fork attribution while they went, and its journal has the overlap. No
  pause.
- `r_0mvu1w4w6_w0iy` (`fork-pause`, a pipeline written for this run, in the script): the same fork,
  with `test` given `max_attempts: 1, max_consecutive_failures: 1` and a failure route into a
  `fix-test` agent step of its branch. `test` failed once and its branch paused at that route
  (`run_paused` with `reason: consecutive`, `node: test`, `fork: f1`, `branch: test`) while `verify`
  went on and arrived at the join; then the run stood `paused`. The person resumed that node
  (`run_resumed` with the same node and attribution), `fix-test` ran, `test` passed on its extra
  attempt and the join was entered once. `end()` clears `pauses` on the final state, so the journal's
  two records, the report's count of pauses and the `forks` of the state are what the fixture pins.

**Do not open a fork run with the beta** (`@kodel-ai/kodel@0.1.0-beta.0` or earlier): it refuses
format 2 as written by a newer kodel, which is the right answer, and must not be made to read it.

Each run worked in a worktree of its own, so `meta.json` carries the placeholder workdir and the
branch `kodel/<run id>`. The placeholder is put wherever the worktree's path was: `meta.json`,
`state.json` and the journal (whose redacted `run_started.workdir` is handled by `placeholderInJournal`).
The `served/` files are not touched by it: the scratch directory's random name read as a secret when
the answer was stored, so their `answer.workdir` reads `[REDACTED:high-entropy].kodel/worktrees/<run
id>`, as it was written, and holds no path of the machine; a served file's `prompt_hash` is of that
stored answer and is not recomputed. A served file written since leaves `answer.workdir` out (the
run's directory is in `meta.json`); the fixtures keep it as they were written, and a reader takes a
served answer with or without it, so the fixtures were not taken again. `history.executor` is on in
the scratch project (it is what stamps the engine version and the client): the script ran with no
`CLAUDE*` variable in its environment and no agent hook index in the scratch repository, so no
`executor` record carries a session or a model, and `history.agent_log` is off (no agent ran, so
there was no conversation to copy). A fixture must hold no identifier of the person who took it:
the guard test (`formats_no_fixture_holds_a_path_of_a_person_or_a_seal`) refuses an observed session
as it refuses a path of a home directory, and the script scans the taken runs for a path of the
machine or of the scratch directory.

## `v1-open/`

Three runs of run-state format 1 left **open** (not finished), written by the real engine of commit
`12f85788cc300f83421e17472ef3d115a8f590a5` (format 1, before forks). They pin what a run that the
beta left going looks like on disk, which `v1/` (finished runs only) does not. The directory name is `v<N>-<tag>`: it maps to the codec of format `<N>`, and the tests that walk the
fixtures (`t41_registry_matches_fixture_directories`, the loop that opens every run) pick it up.

How they were made: a scratch script in a checkout of that commit (`bun scripts/make-v1-open.mjs
<out-dir>`, not part of this repository) drove `LocalPipelineHost` of that commit the way
`scripts/take-v2-fixtures.mjs` does for format 2: a scratch git repository (author `Kodel Fixture
<fixture@example.com>`, `worktree: { mode: auto }`, `history.agent_log` off, no `CLAUDE*` variable),
every step handed out by `nextStep` with `serve`, the agent's files committed before `completeStep`,
the commands (`node -e ...`) run by the real process executor in the run's worktree, and the person's
acceptance of a change made through `pendingChange`/`acceptChange` (what `kodel pipeline changes apply`
calls). The pipelines are tiny and written for these runs; each run's `specs/` holds them as they were.

- `r_0mvxulus6_0m28` (`gate`): `impl` (agent) completed, then the run waits at the human gate
  `approve`: `status: running`, one active visit `approve` #1 in phase `human`, the journal ends with
  `gate_waiting`.
- `r_0mvxulvel_5xgk` (`paused-change`): `impl`, then the command step `test` failed with
  `max_consecutive_failures: 1` and the run paused (`run_paused`, `reason: consecutive`, `pause.blocked`
  from `test` to `fix`). A person edited the run's pipeline file (a slower failing `test` command,
  `max_consecutive_failures: 2`) and accepted it while paused: `pipeline_accepted` with
  `source: file` and `effect: { kind: "reroute", node: "test" }` (the format-1 field; format 2 has
  `effects[]`), two specs. The run went on to `fix`, `test` #2 failed on the new version and the run
  paused again: `status: paused` with a `pause` object, nothing active. While `test` #2 was running,
  a `work_finished` event (`passed: true`) carrying the **old** spec hash was applied through
  `LocalRun.apply`, the path the engine's own command results take; `stale-result.json` records what
  that engine decided: `ok: true, noop: true`, no journal record, the visit still running, i.e. a
  result of another pipeline version is dropped as a repeat. (In format 1 only `work_finished` and
  `check_finished` carry a spec hash; an agent's hand-in carries none.)
- `r_0mvxulxyp_gmed` (`dup-edge`): the agent step `work` has `outcomes: [small]` and a command check
  that fails the first time. `work` #1 was completed with the outcome `small` (`agent_completed`
  `outcome: small`), the check failed (`check_finished` `passed: false`, `node_finished` `failed`,
  `source: check:command`), `work` #2 was entered with that feedback, completed with `small` again and
  passed. The pipeline has two edges `{ from: work, when: small }` (to `first`, then to `second`), no
  `join`; the engine entered `first` (`node_entered first` #1), so the first edge won.
  `routing-result.json` records the edges, the attempts and the target entered. The run is left open
  at `first` #1 (served, not completed).

`stale-result.json` and `routing-result.json` were written by the scratch script from the engine's
own answers and journal; they are not run files. The runs were taken with
`node scripts/take-format-fixture.mjs v1-open <run dir> <run dir> <run dir>` from the scratch
repository's `.kodel/runs`, with the two JSON files already in the directory so that `hashes.json`
covers them; as in `v1/`, the workdir is the placeholder `/kodel-fixture/workdir/<run id>`. An open run
has no `seal.json`. Taking them left `v1/hashes.json` and `v2/hashes.json` byte for byte as they were.

## Later formats

Add a directory when a change renames, removes or retypes a stored field (run state, journal
records, the pipeline snapshot kept with a run, reports). The same change ships:

1. a codec for the previous format: `decode` (the stored text into the engine's model), `encode` (back,
   an allow-list that refuses what the format cannot hold) and its `capabilities`;
2. a real run written by the engine *before* the change, taken with the script above into the new
   directory (`v<N>` or `v<N>-<tag>`), and the tests passing on it: it opens, it is written back as
   it was read, and an open one goes on in its own format.

Keep every `v<N>/` as it is: every one of them must keep opening and, where it is open, going on.
Adding an optional field, or one that only a newer run carries, needs no new directory; the test with
an unknown field already pins that it is kept.

Before the first release, formats may break freely and these fixtures may be replaced; the break
above is the one such break made so far. At the first release this directory is frozen and the rules
above apply to every change.

## `v2-engine/`

Three runs of run-state format 2 with an engine step (T-42, TASK-NNR3: an agent node with `engine:` that
kodel runs itself as a session). Format 2 was amended in place for them (`RunState.engineSession`, the
journal event `engine_session_started`, `source: session` on `node_finished`, `session` on `run_resumed`);
see `docs/run-formats.md`. They were made by `bun scripts/take-v2-engine-fixture.mjs`, which drives
`LocalPipelineHost` with engine steps turned on (`engineSteps: { start: true }` for the server,
`{ start: false }` for the person's host) and the real `PipesSessionAdapter` with its holder; the
engine's programs are Node scripts named by `engines:` profiles of the scratch project. The script
played the agent (`plan`) and the person (`decideHuman` at the gates, `resume`); the owners of the engine
visits are neutral names (`fixture-host:1`, `fixture-host:2`, `fixture-gone:1`). The runs were taken with
`node scripts/take-format-fixture.mjs v2-engine <run dir> <run dir> <run dir>`.

- `r_0mw18z041_oscj` (finished): `plan`, then `review` (the engine step) failed its first session (exit
  1, `command_finished` with `passed: false`), was entered again and passed on its second session
  (`engine_session_started` twice, the result kept in `artifacts/`), its command check ran, and the gate
  was approved. The final state holds no `engineSession`: the record goes when the outcome is proven.
- `r_0mw18z17b_0uiy` (open): `plan`, then `review` #1 running in its session when the run was taken:
  the state holds the open record (`engineSession` with the session's id) and the visit in phase
  `engine` with no heartbeat. The script tried to stop the session after the run was taken; where `ps`
  is not allowed it ends at its own timeout.
- `r_0mw18z1td_qe4s` (finished, `engine-unknown`): a person's host entered `review` (no record); a
  starting host wrote the record and stopped before `start()`; the next server took the waiting over,
  found no session of the name and the attempt failed as unknown (`node_finished` with
  `source: session`, `run_paused` with `reason: consecutive`); the person's `resume` looked the session
  up, found none and cleared the record (`run_resumed` with `session`); the server started attempt 2,
  which passed, and the gate was approved. The takeover's count (`Visit.takeovers`) lived on the visit,
  which the unknown outcome ended, so no stored file holds it; the input `engine_session_joined` is
  not journaled.

## `v2-worker/`

Two runs of run-state format 2 with a `worker_note` (T-44, TASK-G8KM: the journal-only event `kodel serve`
writes when a worker it watches is gone; see `docs/run-formats.md`). Format 2 is amended in place for it
(capability `workerNotes`); the state has no new field. A throwaway script (not part of this repository) drove
a real daemon (`createServeDaemon` of `@kodel-ai/local`, with `LocalPipelineHost` and the `local` task
adapter in a scratch git repository: `tasks.enabled`, a `serve` block that starts every `todo` task in the
pipeline `gated`, `worktree.mode` left at `auto`, `history.changes` off, no `CLAUDE*` variable). The launcher
was the `ScriptedLauncher` of `@kodel-ai/testkit`: it starts no process, so the record ids are its own
(`a_000000001_test`) and the run's worker never ran an agent. The pipeline is written for these runs (`write`,
the gate `review`, `ship`); each run's `specs/` holds it as it was.

- `r_0mwq65e84_mwmp` (finished): the daemon started it for a task (`run_started` with the client `kodel-serve`,
  `task_link` `linked`), its launch made a `running` record that printed nothing, the script marked the holder
  lost, and the next cycle wrote `worker_note` (`what: gone`, `worker: kw-<run id>`, the record's `id`,
  `reason: lost`, `at`). Then another agent (the script, as `fixture-agent`) went on with `nextStep` and
  `completeStep`, the person approved the gate (`decideHuman`), `ship` was completed and the task closed.
- `r_0mwq65epm_wgg7` (open): the daemon started it for a second task and the launch threw before it made a
  record, so the daemon wrote `worker_note` with `reason: not_started` and no `id`. The run is left `running`
  at `write` #1, never served: the run with a task and no agent that `kodel serve --status` lists.

They were taken with `node scripts/take-format-fixture.mjs v2-worker <run dir> <run dir>`; as in the other
directories, the workdir is the placeholder `/kodel-fixture/workdir/<run id>` and there is no `seal.json`.
The tests open both (`status`, `report`, whose `workers_gone` lists the note), write them back as they were
read, and continue the open one in format 2 (a step, the gate, a second note written once).

## `v2-model/`

One run of run-state format 2 with a fork whose two steps ask for a model (T-43: `model` without `engine`), worked by two
workers. Format 2 was amended in place for it: the journal event `agent_completed` carries an optional `worker_models` (the
models of the worker's own log for the step it handed in; its presence says the step was a worker's); see
`docs/run-formats.md` and `docs/history.md` ("Requested and observed model"). It was made by
`bun scripts/take-v2-model-fixture.mjs`, which drives `LocalPipelineHost` with the usage count on and writes the agent's session
log and two subagent logs (the workers) with the test kit's `ClaudeLogBuilder`; the script played the agent and the workers. The
run was taken with `node scripts/take-format-fixture.mjs v2-model <run dir>`.

- `r_0mwplbn3u_f9l6` (finished): `plan`, then `review` (asks for `sonnet`) and `build` (asks for `opus`) at once, each taken with a
  claim token and handed in by its worker (`worker_models` `claude-sonnet-5-5` and `claude-opus-4-8`), then the join `merge`.


## `v2-roles/`

Two runs of run-state format 2 whose records carry the role of the server (TASK-5M9D, `docs/mcp-roles.md`).
Format 2 is amended in place for it (capability `executorRole`; `role` on the `engine` and `executor` records of
the journal, nothing in the state; see `docs/run-formats.md`). They were made by `bun
scripts/take-v2-roles-fixture.mjs`, which starts two real `kodel mcp` servers from the sources over stdio in a
scratch git repository, one with no role and one with `--role worker`, and drives them with the MCP client; the
script played the agent (the two steps of the pipeline have no checks). No `CLAUDE*` variable and no
`KODEL_ENGINE` reached the servers, so no record names a session, and `history.agent_log`, `usage` and
`tool_calls` are off in the scratch project. The `engine` record is the source build's (`version` of
`packages/cli/package.json`, `commit` `dev`); the client the servers observed is the script
(`take-v2-roles-fixture`).

- `r_0mwsbvbls_qkaa` (finished): started through the server with no role (`run_started.engine.role` and
  `executor.role` are `all`, and so is the first `step_served`), then both steps handed in through the worker's
  server (`agent_completed.executor.role` is `worker`, and so is the `step_served` of `ship`).
- `r_0mwsbvf52_q1cs` (open): started through the worker's server and left `running` at `write` #1, served.

They were taken with `node scripts/take-format-fixture.mjs v2-roles <run dir> <run dir>`; the workdir is the
placeholder `/kodel-fixture/workdir/<run id>` and there is no `seal.json`. The tests open both (`status`,
`report`, whose `server_roles` lists the roles), write them back as they were read, continue the open one in
format 2, and check that the run decides and reports the same with the key stripped.

## `v2-manager/`

Three open runs of run-state format 2 whose journal holds a decision an agent made for the person (TASK-5M9D,
`docs/mcp-roles.md`, `docs/decisions.md`). A decision made through a manager's server carries `decided_via:
manager` beside `decided_by: agent` on its `gate_decided` or `pipeline_accepted` record; `kodel serve` reads
the key and resumes the run's worker after it, as after a person's decision. Format 2 is amended in place for it
(journal records only, nothing in the state; see `docs/run-formats.md`). They were made by `bun
scripts/take-v2-manager-fixture.mjs`, which starts real `kodel mcp` servers from the sources over stdio in a
scratch git repository whose config has `decisions: { agent: { gate: true, pipeline_change: true } }`: one with
`--role worker`, one with `--role manager` and one with no role, each driven by the MCP client; the script
played the agents (the agent steps have no checks). No `CLAUDE*` variable and no `KODEL_ENGINE` reached the
servers, so no record names a session, and `history.agent_log`, `usage` and `tool_calls` are off in the scratch
project. The `engine` record is the source build's; the client the servers observed is the script
(`take-v2-manager-fixture`).

- `r_0mwtbx5bv_kyns` (open): `write` handed in through the worker's server, then the gate `approve` approved
  through the manager's server (`gate_decided` with `decided_by: agent`, `decided_via: manager`). Nothing was
  served after the decision: the run is `running` at `ship` #1 with nobody on it.
- `r_0mwtbx7v2_cye8` (open): the worker's server took a proposed change of the run's pipeline
  (`pipeline_change_proposed`) and the worker called `pipeline_complete_step`; the journal holds no hand-in,
  the run waited for the change at `write`. The change was accepted through the manager's server
  (`pipeline_accepted` with `decided_by: agent`, `decided_via: manager`); the run is `running` at `write` #1 on
  the new version (two files in `specs/`).
- `r_0mwtbx9p5_lbl7` (open): the same gate approved by an agent through the server with no role, where the run
  is worked: `gate_decided` has `decided_by: agent` and no `decided_via`, and the answer served `ship` to that
  agent (`step_served` with `executor.role` `all`).

They were taken with `node scripts/take-format-fixture.mjs v2-manager <run dir> <run dir> <run dir>`; the
workdir is the placeholder `/kodel-fixture/workdir/<run id>` and there is no `seal.json`. The tests open them
(`status`, `report`, whose `agent_decisions` lists the decision), write them back as they were read, continue
the first one to its end in format 2, check that the run reports the same with the key stripped, and plan the
resume of each as `kodel serve` does: the first two are resumed, the third is not (`agent_decided`), and the
first with the key stripped (what an older kodel reads) is not either.

## `v2-attachment/`

One run of run-state format 2 that keeps attachments (T-45). Format 2 gained the journal event `attachment_written`
for it and no field of the state: an engine that skips the event decides every step the same, and the state has
nothing to drop when it is written back (see `docs/run-formats.md` and `docs/attachments.md`). The run was made by
`bun scripts/take-v2-attachment-fixture.mjs`, which drives `LocalPipelineHost` with nothing replaced and plays the
agent (`writeAttachment`, `completeStep`) and the person (`decideHuman` at the gate), and was taken with
`node scripts/take-format-fixture.mjs v2-attachment <run dir>`. As in the other directories, the workdir is the
placeholder and there is no `seal.json`. Like the other format-2 fixtures it was written by the sources under
Bun (`packages/local/src`, the code `kodel mcp` is built from), not by the built `dist/kodel.js`: the script
calls the host's own methods, which the single-file artifact does not export, and the build bundles these same
sources without changing what they write. `scripts/check-artifact.mjs` is what runs the built file.

- `r_0mwrset3s_actm` (finished): the step `plan` has the check `{ kind: attachment, name: plan.md, min_lines: 3 }`.
  It kept a plan of two lines (`plan.md` version 1) and handed in; the check failed (`check_finished` with
  `has 2 lines, at least 3 required`) and the step was tried again in the same visit. It then kept version 2 and a
  PNG given by its path in the working directory (`shot.png`, `scanned: false`), and the check passed. The gate
  `approval` listed both attachments and was approved; `impl` read the plan and finished the run. `attachments/`
  holds the three stored files, each named by the sha256 of its bytes, which is the `sha256` of its record.

The tests read every version back against its record, check that the codec writes the records as it read them
and that the report of the run is the same with the three records left out, and open the run with `status` and
`report` without changing a byte.

## `v1-cancel/` and `v2-cancel/`

Canceled runs whose `run_finished` keeps who canceled them and why (NE3N, `docs/run-formats.md`, "Who canceled a
run, and why"): `reason`, and for a cancel an agent made on the person's instruction `decided_by: agent` and
`instruction`, plus `decided_via: manager` in format 2. Format 2 is amended in place for it and format 1 keeps
the fields of the record as given (journal records only, nothing in the state). They were made by `bun scripts/take-cancel-fixtures.mjs`, which starts real
`kodel mcp` servers from the sources over stdio in a scratch git repository whose config has
`decisions: { agent: { cancel_run: true } }` (one with `--role worker`, one with `--role manager`) and drives them
with the MCP client; the person's cancel goes through `cancelRun` of `packages/cli/src/cancel-run.ts` (what
`kodel run cancel` calls; the command itself asks for a terminal) with `LocalPipelineHost`. No `CLAUDE*` variable
and no `KODEL_ENGINE` reached the servers, and `history.agent_log`, `usage` and `tool_calls` are off in the
scratch project. The script played the agents; the client the servers observed is the script
(`take-cancel-fixtures`). The runs were taken with `node scripts/take-format-fixture.mjs v2-cancel <run> <run>`
and `... v1-cancel <run>`; the workdir is the placeholder `/kodel-fixture/workdir/<run id>` and there is no
`seal.json`. On macOS the script was run with a `git` that is not the `xcrun` shim first on `PATH`, so that no
note of the shim (a cache file it could not write) reached a `changes_recorded` record.

- `v2-cancel/r_0mx08u614_ol5w` (canceled): `write` handed in through the worker's server, then, waiting at the
  gate `approve`, canceled through the manager's server (`manager_cancel_run`): `run_finished` with `reason`,
  `decided_by: agent`, `instruction` and `decided_via: manager`, then the patch of the run (`changes_recorded`).
- `v2-cancel/r_0mx08u6cx_t0j2` (canceled): started through the worker's server, `write` served and never handed
  in, canceled by the person: `run_finished` with `reason` only.
- `v1-cancel/r_0mvxulvel_5xgk` (canceled, format 1): a copy of the paused run of `v1-open/` (same run id) made
  real in the scratch project as `packages/local/test/v1-continue.test.ts` does (its workdir set to the project),
  then canceled through the manager's server by the current engine. It stays format 1: `run_finished` (`v: 1`)
  with `reason`, `decided_by: agent` and `instruction`, and no `decided_via`. The run's commits are not in the
  scratch repository, so `run_finished.head` and `commits` name the scratch repository's commit and
  `changes_recorded` holds `changes_error` (`bad object` of the run's last snapshot): what the engine writes
  for a run moved away from its repository.

The tests (`tne3n_` in `packages/pipeline-core/test/format-codecs.test.ts` and `packages/local/test/formats.test.ts`)
open each run (`status`, `report`, whose `agent_decisions` lists the agent's cancel as `what: cancel`), write it
back as it was read, check the fields of `run_finished`, and read the run as `canceled` with `reason`,
`decided_by`, `instruction` and `decided_via` taken out of it.

## `v2-origin/`

Two runs of run-state format 2 that carry `run_started.origin` and the journal event `agent_stopped` (manager_start_task,
manager_stop_agent; see `docs/run-formats.md`). Format 2 is amended in place for them (capabilities `origin` and
`agentStops`); the state has no new field. They were made by `bun scripts/take-v2-origin-fixture.mjs`, which drives
`LocalPipelineHost` in a scratch git repository with the pipeline `gated` (`write`, a gate `review`, `ship`) and plays the
path of the call (the `origin` a TUI key or a manager's tool gives), the agent and the person; no agent process ran and no
`CLAUDE*` variable reached the host. They were taken with `node scripts/take-format-fixture.mjs v2-origin <run dir> <run dir>`.

- `r_0mwx8a4t9_l1xz` (open): started as an agent through a manager (`by: agent`, `via: manager`, the agent's words,
  `forced: [full, conflict]`), then the host journaled `agent_stopped` (`by: agent`, `via: manager`, the agent's words); left
  served at `write` #1.
- `r_0mwx8a4z5_uhx1` (finished): started by a person at the TUI (`by: person`, `via: tui`), worked to its end.

The tests open both (`status`, `report`), write them back as they were read, and continue the open one in format 2.

## `v2-local/`

Two runs of run-state format 2 that carry the mark of the node's local socket (`docs/daemon.md`, "Local sign-in";
`docs/run-formats.md`, "The local socket"). Format 2 is amended in place for it (capability `decisionSource`); the state has
no new field. They were made by `bun scripts/take-v2-local-fixture.mjs`, which drives `LocalPipelineHost` in a scratch git
repository with the pipeline `gated` (`write`, a gate `review`, `ship`) and plays the path of the call (the `origin` and the
source a request at the socket gives), the agent and the person; no agent process ran and no `CLAUDE*` variable reached the
host. They were taken with `node scripts/take-format-fixture.mjs v2-local <run dir> <run dir>`.

- `r_0mx5ybxva_3npn` (open): started over the socket (`origin: {by: person, via: local}`), the gate `review` approved over it
  (`gate_decided` with `decided_via: local`, no `decided_by`); left served at `ship` #1.
- `r_0mx5ybyjy_isk4` (canceled): started at the TUI and canceled over the socket (`run_finished` with `decided_via: local`).

The tests open both (`status`, `report`), write them back as they were read, and continue the open one in format 2.
