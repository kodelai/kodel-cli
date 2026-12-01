# Patches of the work (`changes/*.patch`)

A run keeps what each agent step changed and what the whole run changed, as plain `git diff` text in the
run's folder, independent of the run's branch (a branch that may be deleted after a squash merge) and of
`git gc`. It is a **history** of the work, not a promise that a patch can be applied again.

Switch: `history.changes.enabled` in `.kodel/config.yaml` (on by default), fixed for a run when it starts.
`history.changes.exclude` lists globs of paths that get no patch (project-relative, dotfiles included, so
write `**/*.lock`, not `*.lock`); `history.changes.max_kb` is the largest patch kept (default 512, at most 8192). With the
switch off nothing is written and no snapshot of this feature is taken.

## The files

In `.kodel/runs/<run id>/changes/`:

| file | holds |
| --- | --- |
| `<node>-<attempt>.patch` | the work since the previous hand-in of an agent step (or since the start of the run, for the first), taken when the agent hands the step in and before its checks run |
| `run.patch` | the work from the start of the run to its end, written in the background once the run has ended |

A name that is taken gets a `~<n>` suffix (a node removed from the pipeline and added again starts at
attempt 1 again). The journal says which file is whose; do not rely on the names.

The journal points to them:

- `agent_completed.changes` is `{ ref, bytes, truncated }`; `agent_completed.changes_error` says why there is
  none; `agent_completed.tree` is the work tree at that hand-in, where the next patch starts.
- `changes_recorded` is the same for `run.patch`, written once the run has finished.

A patch that could not be made is recorded and never changes the result of a step or of the run.

A file a step keeps with the run (an attachment, `docs/attachments.md`) is not a change of the project: it
is in no patch and in no list of changed files, and a gate shows it as a group of its own.

## What a patch is

Every file starts with `# kodel-patch v1`, or `# kodel-patch v1; cut at <n> KB; more follows` when it was cut
at `max_kb`. Then comes the output of `git diff` between two trees: `a/` and `b/` prefixes, no renames (a
rename is a delete and an add), paths relative to the project folder (apply from there, or with
`git apply --directory`), `Binary files differ` for binary files, and no `index` lines (a blob id would let
anyone test a guess of a small secret). The text is redacted like everything else that is written.

A step that changed nothing has a file with the header only. A missing file means "not recorded".

## How it is made safe

The agent can write `.gitattributes` and `.git/config`, and a plain `git diff` reads both: one attribute
line makes every file "binary" and the patch empty, other keys run programs. So a patch is computed in a
private bare git directory made for the occasion: no config, no attributes, no hooks, no template, none of
the environment's `GIT_*` variables; the repository's objects are reached through `alternates`. The two trees
come from `snapshots.json` and the journal, which the agent can also write, so every tree id is checked to be
an object id before git sees it (this check is also in the comparison used at gates).

The snapshot and the patch of a hand-in share a 20 second limit; at the end of the run the limit is 120
seconds. A hand-in that does not fit is handed in without a patch and says `deadline:`; after two in a row,
the next ones of the run are not tried and say `skipped:` (`t36tw_deadline_backoff_holds_for_the_rest_of_the_run`).
A snapshot runs no hook of the repository (`t36tw_hardening_snapshot_runs_no_hook`). Tested with git 2.39.

## What is not in a patch, and what may not apply

Each line is a limit and names the test that pins it (`policy`: it cannot be tested).

| limit | test |
| --- | --- |
| Binary content is not embedded | `t36tw_d1_binary_file_is_marked_not_embedded` |
| Ignored files, files in `.git/info/exclude` or hidden through `core.excludesFile` (an agent can write that), the whole `.kodel/` folder | `t36tw_d6_ignored_and_hidden_files_and_kodel_are_not_in_a_patch` |
| Submodules are not followed | `t36tw_d6_a_submodule_is_not_followed` |
| LFS content, anything outside the project folder | `t36tw_project_below_repo_root` (the folder), LFS: policy |
| Files matched by `history.changes.exclude`; `!pattern` means "every path but that one" | `t36tw_exclude_*`, `t36tw_limit_negated_glob_means_everything_but` |
| Work between two hand-ins (a check, a command, a person) is in the next agent patch and in `run.patch`; an attempt that never hands in has no file | `t36tw_limit_parallel_double_counting_and_untouched_work_between_hand_ins` |
| Agent steps that are active at the same time share one tree, and the second hand-in repeats the first's work | `t36tw_limit_parallel_double_counting_and_untouched_work_between_hand_ins` (the case of work in between), the rest: policy |
| In a fork (T-40) the branches share one tree, so the patches of hand-ins of open steps may overlap: the base of a patch is the tree of the hand-in just before it, whatever branch that was, and the record of the hand-in says so (`changes_note`); the back-off after two slow hand-ins is not applied while another branch is active | `t40_hand_in_backoff_not_applied_in_open_fork`, `t40_gate_note_when_other_branches_active`, the overlap itself: policy |
| A run of run-state format 2 (forks) opened with `@kodel-ai/kodel@0.1.0-beta.0` is refused as written by a newer kodel; the beta cannot read a fork run and must not be used on one (nor on a config with an `agents:` block) | policy; `fixtures/formats/README.md` |
| A redacted patch may not apply: a secret in a context line, a lockfile integrity string | `t36tw_limit_a_redacted_patch_does_not_apply` |
| A secret that spans lines changes the line counts of its hunk | `t36tw_limit_multi_line_redaction_breaks_the_hunk` |
| A cut patch may cut a key in the middle | `t36tw_limit_cut_pem` |
| `task_size` of a report counts a cut patch as it is | `t36tw_limit_task_size_of_a_cut_patch_is_low` |
| A run that started with uncommitted work: `run.patch` starts from the tree as it was, not from `base_commit` | `t36tw_run_patch_is_start_to_end_and_the_oracle_is_the_trees` |
| Content that is not UTF-8 is rewritten | policy |
| A tree id, the tree before it and a redacted patch let someone confirm a guess of a small secret | `t36tw_limit_tree_id_confirms_guess` |
| The patch files and `snapshots.json` are outside the run's seal (the journal is inside it, so a change of the journal after the run is seen): an agent that can write there can overwrite its own history | `t36tw_limit_an_agent_can_overwrite_a_patch_undetected` |
| The note of the run's patch is written after the run was sealed, and seals it again; it is not written if the files are no longer as the run left them, and the patch is dropped | `t36tw_changes_recorded_is_not_written_over_a_changed_journal` |
| An agent that writes two `agent_completed` lines with a `deadline:` error into the journal switches the patches of hand-ins off for the rest of the run (the end patch is unaffected) | policy (the same trust level as blanking its own history) |
| The same by forged lines: `skipped:` lines count for the back-off like `deadline:` ones, and one `changes_recorded` line written into the journal stops the end patch from being written (and is sealed as the run's own) | policy |
| A quick run of command steps can end before the start of the run is recorded: the patch then has no start tree (an error is recorded) or the work is already in it | policy; `t36tw_d5_missing_start_tree_at_the_end_is_recorded_and_the_task_is_told` for the error |
| A lock that stays busy, or a state that cannot be read, at the end of the run: no note is written (writing it needs the lock) | policy |
| The object store and its `alternates` are agent-writable | policy |
| A tree removed by `git gc` (a run paused longer than `gc.pruneExpire`, two weeks by default) gives `changes_error` for the end of the run and the first hand-in after the pause | `t36tw_d5_a_pruned_start_tree_is_recorded_and_the_next_hand_in_recovers` |
| Every hand-in leaves unreachable objects, which can bring `git gc --auto` earlier | policy |
| A process that is killed, or that leaves the server before the end of the run has been recorded (the server waits 30 seconds), leaves no `run.patch`, no record and its scratch folders in the temporary folder | policy |

`git apply --check run.patch` on a clean checkout of `base_commit` is expected to pass for a run in its own
worktree that changed only text and had nothing to redact (`t36tw_run_patch_applies_on_clean_base_checkout`).
Whether it is the case for a real run of the pipeline is checked by a person at the final gate.

## A result and the pipeline version it was made under

Since forks (T-40) every attempt in progress (`Visit` in `state.json`) carries `spec`: the hash of the
pipeline version its engine work (the command, or the current check) was issued under, set again each
time work is issued. A `command_finished`/`check_finished` result names the version it ran against
(`specHash`); the engine keeps it when it matches the version the visit was issued under, and drops it
only when it does not. Before, a result was dropped as soon as the run's current version differed from
the one it named, which lost the result of a sibling branch's command in flight when a person accepted a
change that did not touch that branch. An accepted change that leaves a node as it is does not re-issue
its work, so that work finishes on the version it started on. `Visit.spec` is optional: a state without
it (an attempt entered before the field) is judged against the run's current version, as before.

## Where a patch is looked for

`kodel report` reads `changes/run.patch` by its name, not through the journal; it refuses a link in place of the
folder or the file and a file over 8 MB. The journal's `changes_recorded` says whether the file was meant to be
there.

## Migration: background agents run in a terminal by default (T-47)

Since T-47 a background agent of a run (`s` in `kodel tui`, `kodel serve`) is started in a terminal session of
its own when the project config does not say otherwise; before, it was always `claude -p`. A terminal session
needs the built kodel on Node with its optional package `@lydell/node-pty`. Where none can run (kodel from
source under Bun, the package or its binary missing), a start is now **refused** with the reason; nothing
falls back to a print process. To keep the agents as they were, commit this line in `.kodel/config.yaml`:

```yaml
engines: { claude: { worker: print } }
```

The refusal spells the same line. It must be committed: the daemon and the TUI use the `engines` block only
as it is in `HEAD` (`docs/engines.md`). A worker that was already running or waiting at a gate when kodel was
updated is listed and resumed as before (`docs/run-formats.md`). `kodel agent doctor` says whether an agent
can start here.

## New keys: a background agent driven over the engine's protocol (`worker: sdk`, TASK-FHXB)

The `engines` block takes new things (`docs/engines.md`):

- `engines.<engine>.worker: sdk` for `claude`, `codex` and `opencode`. codex and opencode can be the agent of a run
  only this way (`engines.codex.worker: codex can be a worker only with worker: sdk`), and only where their profile
  says so; claude stays one with no profile at all, with `terminal` as the default.
- Only with `worker: sdk`: `permissions` (`dontAsk`, the default, or `auto`) and `model` (`opus` for claude,
  `provider/model` for opencode: `openai/gpt-5.4-mini`).
- `serve.start[].engine`: which engine a rule of the daemon starts (`docs/serve.md`); without it, claude. It must
  name a profile that can be a worker (`serve.start[<n>].engine: "<name>" has no profile in engines that can be a
  worker`).

```yaml
engines:
  claude: { worker: sdk }
  codex: { worker: sdk }
  opencode: { worker: sdk, model: openai/gpt-5.4-mini }
serve:
  start:
    - { pipeline: dev, engine: codex }
```

Nothing changes for a project that does not write them: `terminal` stays the default and `print` works as before;
runs in flight, their agents and their records are not touched, and the run format, the journal and the MCP tools
do not change (`manager_start_task` takes the engine of the rule, or claude). Like the rest of the block, the new keys
are used by a start nobody watches only as committed (`permissions: auto` is refused while git does not track the
config), and so is the `engine` of a serve rule (`serve.start[<n>].engine is used only as committed: commit
.kodel/config.yaml or put the rule back as it was`). Before you turn codex or opencode on, read what holds their
agent and what does not (`docs/decisions.md`, "What holds a background agent of `worker: sdk`").

**What an older kodel says.** A build from before these keys does not load a config that has them: it refuses
it and names the key by its path (`worker: sdk` as a value it does not know, `permissions` and `model` as unknown
keys, `engine` as an unknown key of `serve.start.<n>`). Its hint to upgrade kodel is given only for an unknown
key at the top level of the config, so for these it says only what is wrong; upgrade kodel, or remove the keys. A session record of an sdk agent (`mode: sdk`) is one
`CANNOT_READ` row of that build's `kodel agent ls`; the other sessions are listed as before. While the agent's
holder or its process lives, that build's `agent rm` refuses the record, its `agent prune` leaves it, and its
`kodel serve` counts the run's place as taken (`docs/session-formats.md`). The version of the session records is
not bumped for this (it is not frozen yet).

**Redaction of a plain value.** The built-in `assignment` rule (a name like `token` or `password` followed by
`=` or `:` and a value) already left a plain number alone (`max_tokens=100000`). With the sdk feed, which keeps
the engine's JSON, it also leaves `null`, `true` and `false`, and a plain number that ends at `}`, `]` or a
backslash (`"cache_tokens":15602}`, `tokens: 5227\n` in JSON text). This applies to every write path, not only
the feed: a secret made only of digits and followed by one of these characters is no longer redacted, as one
followed by a space never was.
