# Session records

`kodel agent` runs long-lived processes ("agents") and keeps one folder per session under
`<state base>/run/<uid>/<checkout key>/<id>/`, outside the repository and independent of the `storage` key.
The state base is `KODEL_STATE_DIR` or `~/.kodel`. A session folder holds:

| File | Written by | When |
|------|------------|------|
| `session.json` | the starter | once, in a temporary folder that is renamed into place |
| `agent.json` | the starter (and, once, the holder of an sdk session whose engine names its own conversation) | once, before `session.json` in the same temporary folder; only for a session that runs a coding agent (see "The agent record" below) |
| `status.json` | the holder (or once, as a `lost` tombstone, by the first reader that finds no holder) | at start, when the child runs, at the end |
| `stop.json` | whoever asks for the stop: `agent stop` (a person, `by: "stop"`), or kodel ending the session of a run that is over (`by: "finish"`) | before the child is signalled; a person's record is never replaced, and it replaces a `finish` |
| `tail.txt`, `stdout.txt`, `stderr.txt` | the holder | redacted output tails (interleaved, and each stream alone), replaced while output arrives; `kodel agent logs <id> [--stdout\|--stderr]` prints them. A terminal session (`mode: pty`) and an sdk session (`mode: sdk`) have `tail.txt` only: they have one stream, and `--stdout` and `--stderr` answer `UNSUPPORTED` |
| `events.jsonl` | the holder of an sdk session (`mode: sdk`) | the feed: one completed event per line, appended as it is released, replaced whole when it is cut (see "Sessions driven over a protocol" below) |
| `boot.txt` | the holder | the boot report: `ready` or `HOLDER_BOOT_FAILED:<why>` |
| `in.fifo` | the holder | only for a session started with `input` |

A terminal session and an sdk session also have a **socket**, outside the folder (see "Terminal sessions" and
"Sessions driven over a protocol" below).

A **name marker** (`<checkout key>.names/<name>.json`) is written once by `start`. For a session a host started
(`origin: host`) it stays after `rm`: a name that was used and is gone answers `NAME_USED`, so a retried step never runs
its command a second time; only a person frees it (`kodel agent forget-name`). Only a session that says `origin: "cli"` (what `kodel agent exec` does)
frees its name with its folder; a starter that does not say keeps the name used.

Every record carries `v`. This kodel reads and writes **version 2** only; a record of version 1 is not read
(`CANNOT_READ`), and a reader that meets a newer `v` answers `NEWER_FORMAT` ("upgrade kodel"). `decode` ignores unknown
optional fields of the version it reads, `encode` refuses anything outside the model. Version 2 brought:

- `session.json` names the **project** of the session by its uuid (`project`, `docs/daemon.md`, "The registry"),
  when the starter knows of one, and carries the **epoch** of the host that started it (`epoch`, 1 until a project
  moves to another host). `root` and `spec.cwd` stay: they say where the session runs on this machine.
- `stop.json` carries the `epoch` of the host that asked for the stop.
- Every event of the feed (`events.jsonl`, version 2 of its own codec) has a globally unique `id` (a uuid), so a copy
  of the feed elsewhere can be added to by id. A line of version 1 is skipped.
- No record and no event may carry a credential: a field named for one, or a text that still has the shape of one,
  is refused when it is written (`docs/run-formats.md`, "No record carries a credential"). An event the holder cannot
  write is not released at all.

The word "session" also names `sessions.jsonl` in a run's storage (the index of coding-agent hook sessions). That is a
different thing and is not touched here.

**Engine steps** (`docs/engines.md`) start host sessions named `ke-<run id>-<visit id>-<attempt>` (`origin: "host"`,
`timeoutMs` always set). The host never removes them, so `ke-` records accumulate until a person runs `kodel agent rm`
(follow-up "Free finished `ke-` records"). The record format does not change.

**Who started a session, and a note on a stop (manager_start_task, manager_stop_agent).** `session.json` may carry
`startedBy: {by, via}` at the top level, beside `spec`: `by` is `person` or `agent`, `via` is `tui`, `web`, `cli`, `manager` or
`local`. It names a kind and never holds a text, a name or a device, and the words an agent gave are only in the journal
of the run (`run_started.origin`, `docs/run-formats.md`). It is not in `spec`, where `origin` already means `cli` or
`host`; a session that the daemon started, or any older one, has none. `stop.json` may carry `via: "manager"`,
`via: "web"` or `via: "local"` beside `by`: the stop is still a person's (`by: "stop"`), and `via` only says that a manager's server,
the web page's Stop button or the node's local socket asked for it (`kodel agent ls` says "by a manager", "from the web page" or
"over the local socket"). A session of the Worker mode a manager opened (`manager_session_start`) says
`{by: "agent", via: "manager"}` and names the manager's session in `spec.parent`; one a person opened at the page says
`{by: "person", via: "web"}`; a stop by `manager_session_stop` is `via: "manager"`. `v` stays 1
and both keys are optional, so nothing is bumped: a build from before them drops the key on `decode`, reads the same
status, and takes a manager's stop as a person's, so its daemon and its resume still leave the agent stopped.
A record written by this build is read by an older one without any change; a dev build from before the field keeps
working on a record that has it. Golden files: `session-started.json` and `stop-manager.json`.

Golden fixtures: `fixtures/session-formats/v2/` (`scripts/take-session-fixtures.mjs`), the sdk ones among them
(`session-sdk.json`, `status-running-sdk.json`, `status-exited-sdk.json`, `status-stopped-sdk.json`,
`events-sdk.jsonl`, `agent-observed.json`).

## The agent record (`agent.json`)

A session that runs a coding agent says which one in a record of its own:
`{ v, engine, session?, source?, resumes?, driver? }`.

- `engine` is the name of the engine's profile (`claude`).
- `session` is the id of the agent's own conversation, and `source` says who named it: `chosen` (the starter chose
  it and gave it to the program) or `observed` (the engine named it itself after the start, and the holder of an
  sdk session wrote it down; see the one exception below).
- `resumes` is the id of the session whose conversation this one continues.
- `driver: "host"` marks the agent of a run that the node drives one step at a time (decision V13,
  `docs/daemon.md`, "The host drives a background run"): its holder runs no watcher, and the node gives it each step as
  a turn. Only an sdk session has it; a resume of such an agent keeps it.

The starter writes it once, before `session.json`, and both appear with the folder in one rename, so no session
exists without the id of its conversation. Nothing rewrites it, with **one exception**: an engine that names its
conversation only once it runs (codex, whose thread id comes in its server's answer) gets a record without
`session` from the starter, and the holder of its sdk session replaces the file **once**, atomically (a new file
renamed over it), with the same record plus `session` and `source: "observed"`. A record that already names a
conversation, or that cannot be read, is never replaced; a session of such an engine whose holder ended before the
id came has a record without `session`, and continuing it is refused with `the id of the agent's conversation is
not known`. The golden file is `agent-observed.json`. It holds validated shapes only: never a prompt,
never an argv, and nothing the agent printed. The id says which conversation to continue, never whether anything
is done. `SessionSpec.agent` (`{ engine, session?, resumes? }`) is how a starter gives it; the stored `spec` of
`session.json` does not repeat it.

It is a file of its own, and not a field of `session.json`, because `session.json` is written once and an
engine's id may be known only later. `kodel agent ls` shows it in two columns beside `MODE` (`pipes`, `pty` or `sdk`):
`AGENT` is the engine (`claude`) and `CONVERSATION` the id of its conversation (`-` when there is none; an id
longer than a UUID is cut). The table is `ID NAME STATE MODE AGENT CONVERSATION`; the command a session runs is
not a column, `--json` has it whole, with `mode` and `agent`.

`kodel agent stop`, `rm` and `logs` take a name or an id, as `attach` does: of the sessions that used a name
the one that runs is meant, then the newest. `stop` and `rm` find the session before they ask, so an unknown
name fails at once (`NOT_FOUND: no agent "<name>"`) and the question names the session found (`Stop agent
<name> (<id>)?`).

**Builds of different age.** A build from before this record never reads the file: it derives the same status,
lists the session without an agent and removes the folder whole. A session with no `agent.json` is an older one
(or runs no agent) and is listed with `AGENT` empty. A record with a newer `v` makes the session `NEWER_FORMAT`
like any other file of the folder; one that cannot be read changes no status, and the session is listed without
an agent. No change of `v`.

**A worker of a run** (`kw-<run>`, `kw-<run>-d<seq>` for a resume after a decision) has the record whether it
runs in a terminal or as a print process. The launcher takes the id of the conversation to continue from it,
never from the screen or the tail. For a worker's record from before this file the id is read from the argv
the record keeps (the last `--session-id`, else the last `--resume`), which the launcher wrote; nothing is
written for such a record (fixture `worker-print-before-t47/`). A terminal record's argv is never read for an
id: its prompt comes last, and a prompt is a person's text.

### Continuing a finished agent: `kodel agent start --resume`

`kodel agent start --resume <name|id>` starts a new terminal session that continues the stored conversation
(`agent.json` of the new record has the same `session` and `resumes: <the old id>`) and **keeps the name**.
`kodel agent ls` prints, under the table, `<name> can be continued: kodel agent start --resume <name>` for a
session this holds for. It is refused, with the reason, for a session that runs, one whose process still runs
without a holder, one whose id is not known or whose record does not name `claude`, a `kw-` or `ke-`
session, a session a host started, and a session on pipes. The old record stays listed until `rm` or `prune`.

**The name marker moves.** A marker is written once by `start`; a resume is the one case where it changes
hands, and only from a finished session a person started (`origin: "cli"`) of the same name:

1. a claim `<name>.json.take` is made exclusively: of two resumes of one name, one gets it;
2. the new record is published (its folder renamed into place);
3. the claim is renamed over the marker: the name now points at the new record, in one rename;
4. if the start then fails, the old marker is written back by a rename.

A crash before step 3 leaves the name with the old record; a claim whose session never began within 15 s, or
is over, was left by a process that died and is taken away by the next resume. While a claim is in progress
`rm` and `prune` refuse the old record (`STILL_RUNNING`, "is being resumed"), so a failed resume has a session
to give the name back to; a plain `agent start --name` of that name answers `NAME_TAKEN` at every point. A
host session's marker is never moved, and the marker of a session whose process still runs is not either.
`rm` of the old record afterwards keeps the name with the new one.

### `kodel agent prune`

Removes finished records, after one question that names the count (`--dry-run` removes nothing,
`--older-than <days>` keeps younger ones). It never removes a record that runs or whose process still runs,
one that cannot be read, is of another machine or of a newer format, or a `kw-` or `ke-` record whose run is
open or cannot be read. Each record is read again, by its id, right before its removal, and `remove` itself
refuses a live one. A person's name is freed with its record; a host session's marker stays. When a record
that goes holds a conversation `kodel agent start --resume` could still continue, a line before the question
names it and the question counts it: the conversation cannot be continued through kodel once its record is
removed.

## A holder that went away: "child still runs"

A session whose holder is gone is `lost` (or `killed`, when a stop record is there), and `childAlive` ("child
still runs" in `kodel agent ls`) says that its process is not: a consumer must not take it for finished, and
`agent rm` refuses it (`STILL_RUNNING`). "Still runs" is the process the holder started, told by its recorded
identity, **or a process left in that child's process group**: an agent behind a wrapper that died is seen.

The group is looked at only for a record whose holder went away without recording its child's end. A holder that
recorded the end (an exit, a stop, its own timeout) answers for its child, and what the child left behind is not
looked at. A member of the group counts only when all of this holds:

- the process table was read (`ps -A -o pid=,pgid=,stat=,lstart=`, once for a listing, and only when the listing
  holds such a record);
- the machine was not restarted after the session began (Linux `/proc/stat` `btime`, macOS `sysctl
  kern.boottime`): after a restart every number is given out anew;
- no live process that is not the recorded child has the group's number as its pid: the kernel gives a group's
  number to a new process only once the group is empty, so with such a process nothing of the session is left.

Where the table or the boot time cannot be read (a sandbox), or the process that has the group's number as
its pid cannot be told from the recorded child (its start time cannot be read now), the group is not looked at and the recorded child
alone decides, as before this rule: nothing is held for good, and the stated limit is that an agent behind a dead
wrapper is not seen there. The status then carries `group: "unread"`; `group: "stranger"` says that the number
changed hands.

A member that counts is **not known to be the session's**. The group has no leader any more, so once it was
empty its number may have gone to another program's process that made a group of it (`setsid`), started its own
processes there and went away: nothing in the process table tells those from an agent left behind a wrapper. So
the members count only for "something may still run" (fail closed: the session is not taken for finished, the
daemon holds its places and resumes nothing, `rm` and `prune` refuse), the status says `group: "leaderless"` and
names them in `leftover` (`pid`, and `command` in the answer of a stop), and **kodel never signals a process
group without its live leader**.

`kodel agent stop <id>` therefore signals nothing of such a group. It writes the stop record (you did ask: a
session a person stopped is never resumed by the daemon), prints `not stopped`, each process of the group with
its pid and command line, and what to do: look at each (`ps -o pid,lstart,command -p <pid>`), end the ones that
are this agent's yourself (`kill <pid>`), and run `kodel agent stop <id>` again. With no member left that
command settles the record: the session is `stopped`, and `agent rm` removes it. `agent rm` refuses with the
same instruction until then. The stated limit: while a process of the group lives, another program's too, the
record stays and its run is held.

A session whose recorded child lives is stopped as ever: the child's identity is checked, its group gets
`SIGTERM`, and what ignores it gets `SIGKILL` after the grace. That last signal goes to the group only while the
recorded child still lives; once it is gone, the members that were listed while it lived are signalled one by
one, each only while its pid, group and start time are still those of the listing.

## Who asked for a stop

`stop.json` says who asked, in `by`: `stop` is a person (`kodel agent stop`), `finish` is kodel itself, which
ends the terminal session of a run that is over (`kodel daemon`, or an open TUI). Any other value, and a record
from before the two were told apart (every one said `stop`), reads as a person's: nobody else is ever taken
for the person. A person's record is never replaced, and a person's stop replaces a `finish` record, so the
file keeps the person's word whichever came first.

A status carries it as `stoppedBy` (`person` or `finish`; in `agent ls --json` too) for every session that is
over, **whatever the status record says of the end**. The reason `stopped` in `status.json` only says that a
stop record was there when the holder wrote its last record. A holder that had already recorded another end (its
timeout, a `holder_error`, a signal) and left its program running is still stopped by the person who then runs
`kodel agent stop`: the record keeps `killed (timeout)`, the status says `stoppedBy: person`, and `agent ls`
reads `stopped (after timeout)`. "A person stopped it" is `stoppedBy: person` (or the reason `stopped` from an
adapter that keeps no stop record); `kodel daemon` leaves such an agent of a run to the person
(`docs/serve.md`), and never one with `stoppedBy: finish`. A stop record that cannot be read makes the
session `CANNOT_READ` once it is over: it is never read as "nobody asked". A live session names no stop.

**Builds of different age.** `by` was always a string, so the format does not change: an older build reads a
`finish` record as a stop (`stopped`, as it read every stop record), and this build reads an older record as a
person's.

**Limits.** A zombie is not a process that runs. A process that left the group (its own `setsid`, as the shell
commands of Claude Code do) is not a member: it is neither seen nor ended this way; `stop` of a session whose
recorded child lives reaches the child's descendants as before. On macOS the boot time moves with the wall
clock, so a clock set forward by more than the time between the boot and the session's start reads as a restart.

**Refutation.** The record format is wrong if a reader of the same `v` must change to read a record a later compatible build
writes, if a run in flight is refused, orphaned or changed by an update of kodel, or if `stop` ever signals a process
that is not the one the record names.

**`parent`** (`spec.parent`, fixture `session-with-parent-sdk.json`) is the id of the session that started this one: a link only, never a cascade (the cascade is `lifetime: with-starter` alone). An older build reads a record that has it as before and ignores the meaning; it cannot start a session with `parent`.

**Not built yet** (the first version of the family): `lifetime: with-starter`, the check of a
record written by another build, and Windows.

**Limits worth knowing.** On macOS and without `/proc` a process identity is its start time at one-second resolution, so a
pid recycled within the same second compares as the same process; `stop` signals only a process whose recorded identity
matches, and refuses (`IDENTITY_UNKNOWN`) when none was recorded. The redacted tail is cut after redaction with a
margin of 1 KiB (as `runCommand` does), which is a heuristic: a secret split at the cut can leave a fragment no rule
matches. A session of another machine (a shared state folder) is listed but never judged, removed or signalled.

**A limit of the combined view.** `tail.txt` holds both streams in the order they came and is redacted as one text; a secret
that reaches one stream in pieces with the other stream writing in between can escape it there. `stdout.txt` and
`stderr.txt` hold each stream whole and are redacted whole.

## The record of a session started by hand (`worker.json`)

A session a person starts from the web page's Worker mode (`docs/web.md`) has no run. Its `session.json` is that of any sdk
session, its name is `kx-<wid>`, and a file of its own, `worker.json`, says what it is about:
`{"v":1,"task":"<key>","title":"…","branch":"kodel/<wid>","shared":false}` (`task` only when it has one). `title` is the
first line of the first message, redacted before it is written; `branch` is the branch of its worktree when it started
(`(detached)` for a detached head); `shared` says it works in the worktree of an open run, which it did not make. The path
of the folder is the session's `cwd`. The file is written with the folder (in the temporary directory that is renamed in,
beside `agent.json` and before `session.json`), so no session exists with one and not the other.

It is a compatible addition and the `v` stays 1: the format is not released, and a build that does not know the file never
reads it and derives the same status. Such a build does list the session, and its `kodel agent prune` removes the record of
a stopped one, which leaves the worktree with nothing that points at it; this build's `prune` keeps the record while the
folder is there. A `decode` ignores the fields of a known `v` it does not know, refuses a newer `v` with "upgrade kodel",
and `encode` writes every field or refuses. The golden is `fixtures/session-formats/v2/worker.json` (written by hand in the
shape the holder writes; `scripts/take-session-fixtures.mjs` takes it from a real holder where the process table can be
read). The holder is given the first message as `sdk.prompt` with `sdk.person_first: true`, which makes the turn the
person's and shows the message in the feed (`message.person`); it is an input of the holder and is stored nowhere.
`kodel agent start --resume` does not continue such a session.

## Terminal sessions (`mode: pty`)

`kodel agent start [prompt]` (for a person) runs the coding agent of the `claude` profile in a terminal of its
own, in the project root, and attaches unless `--bg`; it prints the argv, what a start nobody watches may
meet, and that a kodel daemonr the agent starts for itself is a worker inside the session (`docs/mcp-roles.md`). With `--pipeline <name>` the prompt is the task of a new run and the session is that run's worker
(`kw-<run>`), started by the same launcher as `s` in the TUI (`docs/serve.md`). `kodel agent exec --pty --attach
-- <command>` starts any command and attaches at once.

`kodel agent exec --pty -- <command>` (hidden, for a person) runs the command in a terminal of its own, and
`kodel agent attach <name|id>` (for a person; it asks for no confirmation) connects the person's terminal to it:
first the terminal modes the program has on, then the earlier output (up to 1 MiB, with terminal queries cut
out), then the live terminal. `Ctrl+\` detaches and leaves the agent running; on every way out the client resets
the terminal and prints `[detached: <name>]`, `[ended: <name>, exit <code>]` or `[killed: <name>]`. Several clients
may be attached (8 at most); the size of the one that resized last wins.

`kodel agent attach <name|id> --keep-screen` (not in the help: it is what `o` in `kodel tui` runs) is the same
client on a terminal that is on its starter's alternate screen and stays there: it clears the screen once,
for the session's first output, takes the switches of the screen (modes 1049, 1047, 47) out of the session's
output (a switch on becomes "save the cursor, clear", a switch off "clear, restore the cursor"), resets the
other modes on every way out, never leaves the screen and prints no line, because the starter draws over it.

The terminal is made by `@lydell/node-pty`, an optional dependency of the CLI that only the holder loads. Where it
cannot be used, `exec --pty` answers `UNSUPPORTED` with the reason before anything is written: the package was not
installed (`--omit=optional`), the platform has no binary package (a Linux without glibc such as Alpine/musl), its
`spawn-helper` is not executable, or kodel runs from source under Bun (use the built `packages/cli/dist/kodel.js`
on Node). On Windows every `kodel agent` command answers `PLATFORM_UNSUPPORTED`, this one too, before the module is
looked at. Sessions on pipes need none of it.

**`sock`.** `status.json` of a terminal session that runs has one more field, `sock`: the path of the attach socket.
It is optional and added without a change of `v`: a reader that ignores it derives the same status. Its lifetime:

- The holder creates `status.json` (`starting`) first, then binds and listens, starts the program, and only then
  writes `sock` with the `running` record and reports `ready`: an attach right after the start finds the socket.
- The final record has no `sock`, and the holder removes the socket file on every way out it can take.
- A holder that is told to end (`SIGTERM`, `SIGHUP`) stops the program as `stop` does and ends the same way: the
  clients are told, the socket is removed, and the final record says `killed` with that `signal`. Only a stop
  somebody asked for (it leaves `stop.json`, which says who: see "Who asked for a stop") is recorded with the
  reason `stopped`, on every way out of the holder, an unexpected error included: a
  shutdown of the machine sends the same signals, and the agent of a run it ended is resumed like any that ended
  at a wait (`docs/serve.md`).
- A holder that was killed (`SIGKILL`) leaves the record with `sock` and the file. So `sock` never means "somebody
  listens": `attach` asks the status first, and anything but a live `running` session, a missing file or a refused
  connect is `NOT_ATTACHABLE` with the reason. `agent rm`, `agent stop` (when it finds the holder gone) and a failed
  start remove the socket paths derived from the checkout and the id, and the stored one when it is one of them.
  A path in a record that is not this session's is never connected to and never removed.

**The socket's name and place.** A session id is unique only inside one checkout, while the folders a socket may
sit in are per user, so the name carries the checkout: `<state base>/run/<uid>/<id>-<k>.sock`, where `<k>` is the
first 8 hex characters of a hash of the checkout key. A socket path is limited to about 100 bytes; when that one is
longer the holder falls back to `<h>.sock` (16 hex characters of a hash of checkout key and id) in
`$TMPDIR/kodel-<uid>/`, then in `/tmp/kodel-<uid>/`. The folder must be a real directory of the user with mode 0700
and the socket has mode 0600; the holder checks that before it binds and the client before it connects, so a
`kodel-<uid>` folder made by somebody else refuses on both sides. Whether a path is this session's is decided
without `$TMPDIR`, so a holder and a client with different ones agree.

**Builds of different age.** A build from before this field drops `sock` when it reads a record: its `rm` and `stop`
remove no socket and it cannot attach; nothing else differs.

**Limits worth knowing (terminal sessions).**

- **The socket is not a security boundary.** Any process of the same user can connect, read the terminal and type
  into it, for example approve the agent's own tool prompts. `agent attach` refuses under `KODEL_ENGINE` and without
  a terminal, which guards against mistakes only: a program that unsets the variable passes, and the socket's path is
  in `status.json`. There is no attach key.
- **A decision dialog inside a terminal session is not protected.** With `decisions.dialog: true`, a kodel MCP
  server that runs inside the session may show a gate, a pause or a pipeline change as a dialog, and whoever can
  type into the session, through the socket too, can answer it; the journal records the person's decision
  (`docs/decisions.md`).
- **On Linux the end of a burst of output can be lost.** When the program that leads the session ends, the kernel
  hangs up its terminal and throws away what was written to it and nobody has read yet. A holder that is a few
  kilobytes behind at that moment (a loaded machine, megabytes written at once, then an exit) misses the end of the
  output, in the ring, in `tail.txt` and for every client. A program that writes less, or that does not leave at the
  moment it stops writing, is not touched. macOS keeps the data.
- **The replay is not redacted.** The holder keeps the last 1 MiB of raw terminal bytes in memory and gives them to
  every client that connects. Only `tail.txt` is on disk: stripped of escape sequences, then redacted.
- **The tail of a full-screen program is repaint fragments** (cursor moves between the pieces of a word), so a
  secret such a program draws may never be one string in `tail.txt`, and redaction finds less there than in the
  output of a program that writes lines. A secret printed as a line is caught
  (`tA_terminal_tail_redacts_a_printed_secret`); one painted in pieces stays in the bounded tail until newer
  output replaces it or `agent rm` or `prune` removes the record
  (`tA_terminal_tail_painted_secret_is_the_known_limit` pins the limit, so a change of it is seen). Since a
  background agent of a run is a terminal session by default (`docs/serve.md`), this limit holds for every
  such worker; there is no retention rule beyond the tail's size. What the TUI's card shows of a tail is
  stripped and redacted again.
- **A session's own timeout signals its child's process group, and only while its leader lives.** The holder
  sends `SIGTERM` to the group the child leads and, 2 seconds later, `SIGKILL` for what ignored it. The child
  is looked at again right before that second signal: while it still leads the group, the group gets it; once
  it has ended, no group is signalled, and the process table is read once instead: each process in a group of
  that number that had started before the `SIGTERM` is killed by its pid, its start time read again right
  before (the number was this group's at the `SIGTERM`, so a process that old in it is a member; one that
  started in the same clock tick as the `SIGTERM`, or with `ps` the same second, is not known to be and is
  left, and so is everything where the table or the clock cannot be read). A pipeline command that is timed
  out or stopped is ended the same way. That reading happens only if the process that sent the `SIGTERM` is
  still up 2 seconds later: the MCP server waits for it when it shuts down, a holder that has recorded its
  session's end does not. A terminal session's holder signals the group only when
  the identity it read of the child at the start is read again and is the same; when it was not read then
  or cannot be read now, the child alone is signalled, and only before its exit was reported.
  **A member that ignored `SIGTERM`, outlives the leader and is not reached by that reading is left, and kodel
  does not see it:** the
  holder records the end (`killed`, `timeout`), and the group of a session whose end is recorded is not
  looked at, so no status names it (`leftover` is only for a session whose holder went away without
  recording the end). A worker's terminal session lives 7 days at most; when the holder ends it
  by that timeout, a process the agent left in another process group (a background `kodel wait`, say) lives
  on to its own end (the wait command is given the same 7 days). `agent stop`, and the stop at the end of a
  run, reach the child's descendants as well.
- **After more than 1 MiB of output** the replay starts in the middle. The client is first given the modes the
  program had switched on by then (mouse, focus events, bracketed paste, the kitty keyboard, application keys, the
  alternate screen, the hidden cursor), not colours, the cursor's place, the scroll region or the screen's content:
  the picture is whole again when the program repaints, which the resize of an attach usually causes. A mode outside
  that list is not followed, and an OSC sequence cut by the start of the replay is shown as text.
- **Two clients answer a query twice.** A terminal query in the live output is answered by every attached terminal.
- **`Ctrl+\` is the client's.** It detaches (as the raw byte, the kitty form and xterm's modifyOtherKeys form) and
  cannot be typed into the agent from an attached terminal; inside a bracketed paste it is passed on. Every other
  key, `Ctrl+C` and `Ctrl+]` too, reaches the agent.
- **`send` and a person share one input.** `send`'s Enter may submit what the person has half typed.
- **`TERM`.** The program gets the starter's `TERM` and `COLORTERM` (`xterm-256color` when `TERM` is unset or
  `dumb`) and no `LINES` or `COLUMNS`; the terminal that attaches later may be another one.
- **Memory.** A session holds the 1 MiB replay, and each of at most 8 clients may lag 4 MiB before it is dropped
  (it may attach again): about 33 MiB at worst. Typed input the program has not taken is held to 64 KiB per client
  (the client is not read meanwhile), and text of `send` counts against the same bound. A client that goes away
  while it is paused is noticed within about 5 seconds (the holder writes it an empty frame) and its place is
  free again.
- **`send` to a program that reads nothing.** There is no `send` command: `SessionAdapter.send` is what an engine
  step uses to type into its agent. It is answered when the terminal has taken the text, so once the terminal's
  own small buffer is full it gives up after 10 seconds with `NOT_RUNNING` ("did not answer the send"), though
  the session is still running. The text of a send whose caller gave up stays queued in the holder and is typed
  when the program reads again, so a caller that sends again after that error has its text typed twice.
- **A client that is killed (`SIGKILL`) or stopped from outside (`SIGSTOP`, or a `SIGTSTP` another process
  sends)** leaves its terminal raw with the program's modes on; `reset` cleans it, and a stopped client goes on
  when it is continued (`fg`). The client does not handle `SIGTSTP`: `Ctrl+Z` typed while attached is a byte for
  the agent (the terminal is raw), so only a signal from outside stops it. On every other way out, also `SIGTERM`,
  `SIGHUP`, `SIGINT`, `SIGQUIT`, a lost connection and the end of its input, the client restores it and prints
  `[detached: <name>]`. (`Ctrl+C` and `Ctrl+\` typed while attached are not those signals either: the first goes
  to the agent and the second detaches.)
- **The holder waits for its clients at the end,** up to 1.5 s, so that a client that reads slowly still gets the
  last output and the line of the end; the final record is written after that wait. A client that does not read
  at all loses them after a second.
- **A cleaner of temporary files** (macOS, `systemd-tmpfiles`) may remove the fallback socket of a live session.
  The holder does not bind again: the session is `NOT_ATTACHABLE` until it ends, while `stop`, `logs` and `wait`
  keep working. A holder killed before it wrote `running`, whose socket fell back under a `TMPDIR` the later `rm`
  does not have, leaves that file (a dead socket in a 0700 folder of the user).
- **A command that cannot be executed.** The holder looks the program up before it starts the terminal, and a miss
  fails the start and frees the name, as on pipes. What the lookup cannot see (a bad interpreter line, a file
  removed in between) ends as `exited` with a non-zero code, and the name stays used until `rm`.

**Tests on a real terminal** are in `tests/pty/` and run against the built artifact on Node. Where no terminal can
be opened they are skipped with a printed, counted reason; `KODEL_REQUIRE_PTY=1` (the CI `pty` job, on Linux and
macOS) makes a skip, and a build older than the sources, a failure.

## Sessions driven over a protocol (`mode: sdk`)

A background agent of `worker: sdk` (`docs/engines.md`, TASK-FHXB) is a session whose holder drives the engine over
the engine's own protocol (for claude, `claude -p` with stream-json on its input and output). There is no terminal:
the holder turns what the engine writes into one stream of events, refuses at once whatever the engine asks for
(a permission, a question), and lives between turns, also while the run waits at a gate. `session.json` says
`mode: "sdk"` (and `spec.mode` the same); the engine is the one `agent.json` names, so `spec` has no field for it.
`v` stays 1 (version 1 is not frozen yet; it is bumped when it is, X-7).

What the folder holds besides the common files:

- **`events.jsonl`, the feed.** One event per line, each `{"v":1,"seq":…,"ts":…,"type":…}` with the fields of its
  type, read and written through one codec (`decodeEvents`, `encodeEvent` in
  `packages/pipeline-core/src/sessions/events.ts`). Only **completed** events are kept: `session.started` (the
  engine, its conversation, `permissions`, `model`, `effort`, the version it reported, only for show, all eleven
  `capabilities` and the `models` it lists, each with the `efforts` it takes), `session.model` and `session.effort`
  (a person's choice for the next turns), `session.status`, `turn.started` (`origin`: `start`, `person`, `wake` or `engine`; `wake` is a turn kodel began: the holder's watcher after a
  decision, or the host's step to an agent it drives; `engine` is one the engine began by itself while none ran,
  claude when background work it started ends), `message.person` (the
  text a person sent, as the engine was given it: after the `turn.started` it begins, or in the running turn when
  the engine took it there), `message.kodel` (kodel's own words to a manager, never the person's: the notes of what
  the person did through its cards, at the head of the turn that tells them), `message.completed`,
  `tool.started`, `tool.completed`, `permission.denied`, `turn.completed`, `usage.limits`, `task.started` and
  `task.completed` (work the engine left running in the background, a subagent or a command, by the engine's id:
  while one is open the session is not idle, its idle time does not end it, and a turn that ends meanwhile does not
  end it either; the end of work that never ran in the background is not written), `error`, `log.truncated`. A
`turn.completed` may say how full the conversation's `context` is after it (`{used, window?}`: the tokens of the turn's
last call to the model, and the model's window; claude: `usage.iterations` and `modelUsage.contextWindow` of its
`result`; codex: `tokenUsage.last` and `modelContextWindow`). The `cost` of a `turn.completed` is what that turn cost (claude says what the conversation cost
  so far: kodel keeps the difference); the first turn of a continued conversation names none, since its engine
  counts the turns before it too. The pieces of a message or a tool's output (`*.delta`) and the engine's raw events (`native`)
  go to live readers of the socket only, never to a file. Every text is redacted whole before it is written, then
  cut to 32 KiB (`truncated: true`).
  - **Its cap.** Past 4 MiB the older half goes: the file is replaced atomically by one whose first line is
    `log.truncated` with the count of events dropped since the session began; `seq` is never reset, so a reader's
    cursor (`from`) that points into the dropped part starts at that line. A reader that kept the old file open
    opens the new one and loses no new line.
  - **A torn line.** A last line with no line end is a write that is not finished: it is not read.
  - **A newer line.** A line with `v` above 1 stops the reading, with `the events of this session were written by
    a newer kodel; upgrade kodel`; the events before it are given. A line of an unknown `type`, or one with a field
    that does not fit, is skipped and counted; an unknown key of a known type is ignored.
- **`tail.txt`** is made from the feed: one readable line an event, what `kodel agent logs` prints and the TUI's
  card shows. There are no `stdout.txt` and `stderr.txt`.
- **`status.json`** has `sock` while the session runs, as a terminal session's does (the same lifetime, the same
  name and place of the socket), and `lastOutputAt` is the time of the last event of a turn, not of the holder's
  own events.

The prompt, the session's environment and the watcher's command (`kodel wait <run> --json --timeout 600`, which
the holder runs while the session lives, `docs/serve.md`) are given to the holder on its input and are never
written to the folder. `agent rm` and `prune` remove the folder whole, the feed with it.

**The socket.** The frames of a terminal session, with `mode: "sdk"` in `HELLO` and `WELCOME`: a client says
`HELLO {"v":1,"mode":"sdk","from"?:<seq>,"native"?:true}` and gets `WELCOME` with the last `seq` and the
`capabilities`, then the feed after `from`, the released text of an open turn as one delta, and then every
event as an `EVENT` frame (`native` only to a client that asked); `SEND {"text"}` gives the agent a message (a
message sent during a turn waits for its end), `INTERRUPT {}` ends the turn (`turn.completed` with `status:
"interrupted"`). A terminal client's `HELLO` gets `BYE` with the reason `protocol` (`this session has no terminal
(mode sdk)`); `kodel agent attach` says how to take the conversation over instead (`docs/engines.md`). As for a
terminal session, the socket is not a security boundary.
`NATIVE_ASK {}` (after the welcome) asks how the engine's own program joins the session beside the holder; the
holder answers `NATIVE {"argv":[…],"env":{…}}` where the engine's `nativeAttach` is `live` (opencode: `--server
<url> --session <id>` and, in `env`, the password of its server and its config folder), else `NATIVE
{"refused":"…"}`. It is the one frame that carries a secret of an engine: `kodel agent attach` gives it to the
program it starts and to nothing else. Any process of the same user can ask it, as it can read the server's own
environment (TASK-3BXC). A manager of the node's holder also takes `UI_SHOW` (a card to keep as `ui.show`, answered
`UI_SHOWN {"seq"}`) and `CARD_NOTE` (what the person did through one of its cards: ids, an outcome and counts, strict;
answered `NOTED {}`); any other session drops a client that sends them. The session's folder holds `opencode-config/` (an empty config folder opencode is pointed
at) for an opencode session, and `tmp/` for a codex one.

**Builds of different age.** A build from before `mode: sdk` cannot read the record: the session is one
`CANNOT_READ` row of `kodel agent ls`, and every other session is listed as before (TC-43 pins that path of the
code in this build; a real older build was not run against it). While its holder or its process lives, that
build's `agent rm` refuses it (`STILL_RUNNING`, "still runs; stop it first"), its `agent prune` leaves it and its
name is not freed; its `kodel daemon` counts the run's place as taken. Once the session is over, the person removes
it with this build. The feed is a file such a build never opens.

**Golden files** (taken from a real holder with a scripted engine adapter, `fixtures/session-formats/README.md`):
`session-sdk.json`, `status-running-sdk.json` (with `sock`), `status-exited-sdk.json`, `status-stopped-sdk.json`,
`events-sdk.jsonl`, and `agent-observed.json` for the one replacement of `agent.json`. The tests open each one,
write it back byte for byte, refuse a newer `v` (`fhxb_sdk_record_and_events_round_trip`), and check that the
golden files of the other modes are unchanged (`fhxb_older_session_goldens_are_unchanged`).

## The manager of the node (stage 4)

`spec.parent` of a manager's agent is the id of the **session of the manager** that started it (never the name `km-<n>`).
A conversation with a manager is a chain of records linked by `agent.resumes`; the first session has none. The `message.person`
event of a manager session is what the person said, with the lines about attached tasks, **not** the rules or the recap the
engine is given beside it: they are in the prompt only, which is never stored. The record of a conversation is
`origin: cli` (a session the person started through the window), which is what lets the existing move of a name
(`takeName`) hand the name `km-<n>` to the next session and lock the continuation.
