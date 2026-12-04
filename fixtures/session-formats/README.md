# Session record fixtures

Golden files of the session record format (`v2`; converted from the `v1` files when the format changed: `v` became 2, `session*.json` and `stop*.json` got `epoch: 1`, every line of `events-sdk.jsonl` got an `id`), taken from a real holder by `scripts/take-session-fixtures.mjs`
with ids, pids, paths, times and identity values masked. `status-lost.json` is the one synthetic file: it is the
tombstone a reader writes when no holder ever answered. Tests open every file, write it back as it was read and
check that a newer `v` is refused. Records are machine-local state, not history; see AGENTS.md.

`agent-chosen.json` and `agent-resumed.json` are `agent.json` of two sessions the script starts with an `agent` in
their spec (a fixed conversation id; the second continues the first). The process table must be readable where
the script runs: without it a holder records no process identity and the other goldens would differ.

The `*-pty.json` files are the records of a terminal session (`mode: pty`). Bun cannot host a PTY, so their holder is
the built artifact on Node: run `bun run build` first, outside a sandbox that has no terminal devices (the script
skips this part with a printed reason where it cannot open one). `status-running-pty.json` is the one record with
`sock`, masked like every path; `status-exited-pty.json` shows that the final record drops it;
`status-killed-pty.json` is a holder that could not start the program (`holder_error`, no child). A starter removes
such a session at once, so for this one file the script starts the holder itself on a published folder: the record
is the holder's own. `status-stopped-pty.json` is the final record of a terminal session that `stop` ended
(`killed`, `reason: stopped`, the child it had, no `sock`). Only records are read, never the terminal's output.

The script rewrites a golden only when its content changed, so taking the terminal part leaves the other files
byte for byte as they were (a test pins their hashes); run `bunx biome format --write fixtures/session-formats`
after a golden was written. `bun scripts/take-session-fixtures.mjs --check` writes nothing: it takes the records
again and fails when one differs from its golden. The CI `pty` job runs it; where no terminal exists a stale
`*-pty.json` is not detected.

`worker-print-before-t47/` is not written by the script: it is `session.json` and `status.json` of a print worker
(`claude -p`, no `agent.json`) taken once from the launcher and the holder of the build before T-47 (commit
d055fd6), with a shell script for `claude`, and masked the same way. It is never taken again.

`worker.json` is the record of a session a person started by hand with no run (the web page's Worker mode, `kx-<wid>`):
`task`, `title`, `branch` and `shared`. The script takes it from a real holder; the file in the repository was written by
hand in the shape the holder writes, in a sandbox that could not read the process table, so run `bun
scripts/take-session-fixtures.mjs --check` where it can.

`session-started.json` and `stop-manager.json` show the two optional notes of manager_start_task and manager_stop_agent:
`startedBy` at the top level of `session.json` (beside `spec`, never in it) and `via: "manager"` (or `"web"`, the same shape) on a stop record. The script
takes them from a real holder (`bun scripts/take-session-fixtures.mjs`, with a readable process table); the two files in
the repository were written by hand in the shape the holder writes, in a sandbox that could not read the process table, so
run `bun scripts/take-session-fixtures.mjs --check` where it can.

The `*-sdk.json` files and `events-sdk.jsonl` are the records and the feed (`events.jsonl`, one JSON per line, its own
codec) of an sdk session (`mode: sdk`, TASK-FHXB). The script takes them from a real holder run from source with the
testkit's entry (`packages/testkit/src/fake-engine-holder-entry.ts`), which gives it the scripted engine adapter: no
real engine runs, and the engine's process is `sleep`. `status-running-sdk.json` is read as soon as the start returns
(it names the socket, and no turn has been recorded in it yet); `status-exited-sdk.json` is a session whose engine
ended by itself after a person's message; `status-stopped-sdk.json` one that `stop` ended. `agent-observed.json` is
`agent.json` of an engine that names its conversation itself (as codex does): the starter wrote it without
`session`, and the holder replaced it once with the id and `source: "observed"`. The holder binds a unix socket, so
this part is skipped with a printed reason where none can be bound (a sandbox), and is a failure with
`KODEL_REQUIRE_PTY=1`.
