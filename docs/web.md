# Web UI

The node (`kodel daemon run`) serves the runs of every registered project to a browser, at one address: what
waits for you, what the agent wrote, the
code it changed, the steps and their checks, and the logs. You can approve, reject (with a reason),
resume a paused step and comment on a step, a file or a line, from a laptop or a phone. It is the same
view and the same decisions as `kodel tui`, and the decisions go through the same checks as
`kodel gate` and `kodel resume`.

## Starting it

```bash
kodel project add      # once, in each project the node should serve
kodel daemon run
```

The server listens on `127.0.0.1:4317`. Open the address it prints. At a terminal it also prints a QR code
with a one-time pairing link each time it starts, whether devices are paired already or not: scan it (or open
the link) to pair a new browser, with no second terminal for `kodel web pair`. Options:

| Option | What it does |
| --- | --- |
| `--port <n>` | the port (default 4317) |
| `--host <address>` | the address to listen on; `0.0.0.0` for every network interface |
| `--url <address>` | the address the UI is opened at from outside (a TLS proxy, Tailscale Serve); it goes into the QR code, and its host is accepted as the page's origin |
| `--demo` | sample runs instead of the projects'; nothing is read or written |

Ctrl-C stops the node. The calls it is answering get their answers for a few seconds, then they are cut with
`503 stopping`; the event streams end and the MCP sessions close. A project that is rebuilt (its config changed)
or removed from the registry is let go the same way: its MCP sessions end once their calls are answered (a client
connects again), and the streams of its agents close.

The page has a project switcher, the runs of each project under its name in the registry's order, and one list of
what waits for you in every project ("Waiting for you"), each entry with its project. A port another program holds
is refused with a message that names `--port`.

## Pairing a device

A device (a phone, a browser) is paired once and stays paired until you revoke it.

```bash
kodel web pair
```

prints a one-time code as a QR code and a link (so does `kodel daemon run` at a terminal, at each start). The code
works once, for five minutes. Opening it asks
for a name for the device and pairs it: the browser keeps a long random token in a cookie (`HttpOnly`,
`SameSite=Strict`, `Secure` when the address is `https:`). There are no passwords.

**Pairing is for this machine, not for one project.** The paired devices are kept in `~/.kodel/web/`
(`devices.json`), so a paired device opens every project the node serves on this machine; both commands say so.

```bash
kodel web devices
```

lists the paired devices; `kodel web revoke <id>` unpairs one at once: its next request is refused, and a
page it has open stops getting updates within a few seconds. The page itself cannot unpair (no path of the API
changes the devices, the tokens or the registry): it names the command.

`kodel web pair` and `kodel web revoke` need a person at a terminal, like `kodel gate`. The node
itself can run without one (under a service manager), but then it never prints a pairing code; it says when
no device is paired yet.

## Opening it from another device

The server speaks plain HTTP. Whoever can watch the traffic between your phone and the server can read
your code and take the device's token, so do not open it over the internet without encryption.

### Tailscale (recommended)

[Tailscale](https://tailscale.com) puts your computer and your phone in one private network, with the
traffic encrypted. Nothing is exposed to the internet.

```bash
kodel daemon run --host 0.0.0.0
```

The QR code then points at the computer's Tailscale address (`100.x.y.z`). Install Tailscale on the
phone, sign in to the same account, scan the code.

For an `https://` address and a name instead of an IP, put Tailscale Serve in front instead:

```bash
tailscale serve --bg 4317
```

```bash
kodel daemon run --url https://<machine>.<tailnet>.ts.net
```

### A server with a public IP

Put a TLS proxy in front of Kodel and leave Kodel on `127.0.0.1`. With
[Caddy](https://caddyserver.com), which gets and renews the certificate itself:

```bash
caddy reverse-proxy --from kodel.example.com --to 127.0.0.1:4317
```

```bash
kodel daemon run --url https://kodel.example.com
```

A certificate needs a domain name. Without one, a name like `203-0-113-7.sslip.io` resolves to the
IP `203.0.113.7` and works for Let's Encrypt.

## Cancelling a run

A run that is going (running, at a gate or paused) has a **Cancel run** button in its header, except with
`--demo`. It asks why, checks the reason (needed, at most 2000 characters) and that the run is still going,
and then asks for a second tap ("Tap again to cancel"): only that second request, from the same device,
cancels. It is the same cancel as `kodel run cancel`: the run ends as `canceled` with your reason, its
background agents and the engine session of its step are stopped, and its worktree and branch stay. The
answer says what is left: a task that stays open (its key), the branch, the worktree, the commands that
remove them, and any agent that could not be stopped. A finished run cannot be canceled. Each cancel is a
line of the server's audit log with the device and the reason, redacted.

## Stopping a run after its step

A run that is going and not marked yet has a **Stop after step** button in its header, except with `--demo`. It asks
to confirm, and only a second request from the same device marks the run, as `kodel run stop` does
(`docs/decisions.md`, "Stopping a run after its step"): the agent finishes the step it is on and is told to stop,
and the run holds until it is resumed. The page then says "Stops after its current step" while a step still runs to
its end, and "Stopped after its step" once the run stands; a stopped run waits like a paused one, and its Resume
lets it go on. Each stop is a line of the server's audit log.

## Starting a task and stopping an agent

Three buttons act on the machine the server runs on, through the same functions as `s` in `kodel tui` and the manager's
tools (`docs/mcp-roles.md`):

- **Start** on a task's card (with a choice of pipeline when there are several) starts the task's run and a background
  agent, as `s` does. It needs no `kodel task approve`, which only holds back what `kodel daemon` starts on its own
  (`docs/tasks.md`). The page asks to confirm first; the confirmation is kept by the server, and only a second call that
  names it starts anything. The confirmation lists the warnings that apply (the limits `agents.max_runs` and
  `agents.max` of the project and the executor's `max_agents`, a task it waits for, a task it conflicts with); a start you confirm goes ahead of exactly those
  and the journal records them (`run_started.origin`, `docs/run-formats.md`). A task that already has a run, a closed
  task and an environment that cannot start it are refused with the reason, with no second step.
- **Stop agent** in the head of a run stops the run's background agent, after a confirmation, also kept by the server.
  The run is not cancelled: it stays open with its task. The agent of a run you are attached to in a terminal
  (`kodel agent attach`) is stopped with its terminal.
- **Restart agent** on a run whose background agent ended outside a wait (`agentExited` in the list of runs: the run
  stands `running` and nothing drives it, say an engine that refused its flags at once) starts the agent again where
  the run stands, after a confirmation kept by the server (`POST /v1/projects/<project>/runs/<id>/agent/restart`, first
  without `flow`, then with it). It is the same engine and mechanism, in a new conversation told to go on with the run
  (`pipeline_next_step`), under the name of the record that ended; the run and its task are kept, and nothing is
  written to the journal. The engine's preflight is asked first, so a refusal (an engine too old, not signed in) comes
  back in its words. A run that waits for a decision, an agent that is alive, one that ended at a wait (the decision
  resumes it) and one a person stopped are refused. The card and the run's screen offer it beside **Cancel run**.

None of these buttons needs a key of `decisions.agent`: those keys (`start_task`, `stop_agent`, `docs/decisions.md`) are for an
agent, and a paired person is not one. The buttons work with the keys off, and the keys do not change them. They are
absent on Windows, where no agents run, and in `--demo`. Every start, stop and restart is printed and appended to the
audit log with the device (`device <id> started <key> (run <run>)`, `device <id> stopped the agent of <run>`,
`device <id> restarted the agent of <run> (<agent>)`, and a line for a refusal), and the request obeys the rules below (`Origin`, JSON, a paired device).

## The agent of a run: its stream, Interrupt and messages (`worker: sdk`)

When a run's background agent is driven over its engine's protocol (`worker: sdk`, `docs/engines.md`), the run's
screen has an **Agent** tab above the timeline: the engine and its state, what the agent says (the open answer as it
is written, then the whole one), each message a person sent it (as sent, after redaction, plain text), the tools it
calls and how they ended, what was refused, and, where the engine
reports them (claude, codex), how much of its usage limits is used. **Interrupt** ends the running turn; the session
stays and takes the next message. The box below sends the agent a message: where the engine takes a message into a
running turn (codex, opencode) it goes in at once, else it waits for the end of the turn and the box says so. A run
whose agent is a terminal or print one has no Agent tab, and a button the engine cannot do is not shown.

**Sending is always on** (D-9): any paired device can send and interrupt, there is no step to confirm and no flag of
the server or key of the config to turn it off. Only `--demo` and a server that cannot write (Windows) have none.
**The agent has a shell, so a message to it is a way to run commands on this machine**: pair only devices you would
let do that. What holds the agent itself is in `docs/decisions.md` ("What holds a background agent of `worker:
sdk`"). A message or an interrupt decides nothing about the run and leaves no record in its journal: a gate is
decided only with Approve or Reject (or `kodel gate`). Protecting this is open debt, the task TASK-TMCH: until it is
done, the pairing of a device is the only gate in front of it.

The routes (a paired device's cookie; a token of the MCP endpoint opens none of them: `401 not_paired`):

| Route | Answer |
| --- | --- |
| `GET /v1/projects/<project>/runs/<id>/agent` | `{"ok":true,"agentSession":{id, name, mode:"sdk", engine, state, capabilities}}`; `404 no_agent` when the run's latest agent is not an sdk one |
| `GET /v1/projects/<project>/runs/<id>/agent/events[?from=<session>:<seq>][&native=1]` | `text/event-stream` of the run's latest session: first `event: agent` (the same view), then each event with `id: <session>:<seq>`, and `event: end` when the session's stream ends. `Last-Event-ID` wins over `from`; a cursor of another session, or one older than the feed keeps, starts at its beginning (or at `log.truncated`). The engine's raw events only with `native=1`, and only those the holder releases (`docs/session-formats.md`). `404 no_agent` |
| `POST /v1/projects/<project>/runs/<id>/agent/interrupt` | `{"ok":true}`; `409 not_running` when no session of the agent runs |
| `POST /v1/projects/<project>/runs/<id>/agent/send` `{"text": "…"}` | `{"ok":true}`; `400 bad_request` for an empty text or one over 16000 characters; `409 not_running` |
| `POST /v1/projects/<project>/runs/<id>/agent/question` `{"text": "…"}` | A question to the agent of a run that waits at a gate: `{"ok":true,"how":"sent"}` (its live session), or `"resumed"` (its session had ended at the gate and was continued for the answer); `400 bad_request` as above; `409 not_at_gate`, `no_agent`, `busy` or `not_started` with the reason |

Both writes answer `403 read_only` where the server cannot write, and obey the rules below (`Origin`, JSON, a paired
device). Each one that went through is printed and appended to the audit log, and the words of a message never are
(they are in the agent's feed, `message.person`, which the stream, `kodel agent logs` and the TUI card show):
`device <id> sent a message to the agent of <run> (<n> characters)`, `device <id> interrupted the agent of <run>`.
Every string of the stream is redacted again with the project's rules before it leaves the machine.

**Start** on a task's card also offers a choice of the engine when more than one can be the agent of a run
("Engine: as the project says" uses the engine of the matching `serve` rule, else claude); an engine that was not
offered is refused (`400 bad_engine`). The engine is kept for the run (`docs/engines.md`).

## The feed of a run

A client that follows a run as one story (the desktop app's run screen) reads its **feed**: the rail of the run, one
element per attempt of a step, and what every agent session of the run did, in one time order. The shapes are
`packages/run-feed` (`contract.ts`; its README has the mapping from the sessions' events). The node builds it at each
read from what it already keeps: the run's journal and state (the steps, their attempts, the gates and their
decisions), its report (the time, tokens and cost of each attempt), its attachments, the output its commands kept
(`history.output`), and the session records of the run (`kw-<run>`, each resume `kw-<run>-d<seq>`, a restart under the
same name) with the events their holders kept. It writes nothing and decides nothing.

| Route | Answer |
| --- | --- |
| `GET /v1/projects/<project>/runs/<id>/feed` | `{"ok":true, run, start, events, turns, cursor, truncated?}`: `run` the rail (`RunView`), `start` the "pipeline started" block, `events` the feed of every session of the run and the journal's steps, ascending by a `seq` the node assigns (unique across the sessions), `turns` the messages of those sessions, `changes` (when the run kept trees, in git) what each gate changed since the gate before and each agent hand-in since the one before (`packages/run-feed/README.md`); `404 not_found` for a run that is not there |
| `GET /v1/projects/<project>/runs/<id>/feed/events[?from=<cursor>]` | `text/event-stream` of `RunFeedStreamEvent` frames, the event name the frame's `event`: `run` (the whole rail, when it changed) and `turns` first, `events` with `id: <cursor>`, `delta` (a piece of an answer being written, never kept), `reset` (the cursor is not one of this feed: read the answer again; the stream goes on from now) and `end` (the run is over and no session of it runs). `Last-Event-ID` wins over `from`; without either it starts at the beginning. `404 not_found` |

What each step carries: an agent's attempt its status, the session that worked it (`this_session` for the run's
latest session, else the record's name), its summary from `pipeline_complete_step`, its duration, tokens and cost from
the report, and the attachments it wrote (an image marked `not scanned for secrets`); a command step its command, exit
code, the tail of its kept output and its duration, an attempt closed by a later one marked `retried`; a gate its
prompt (as the engine rendered it while it waits), the decision and its words, and whether a person or the agent
decided. The lines a step changed are not filled yet (the per-attempt patch is not measured). Both routes only read, so
every paired device may call them, and every string goes through the project's redaction, like every other answer.

## A session of your own: the Worker mode (`worker: sdk`)

A person can start a coding agent by hand, with no run, no pipeline and no gate: the page's **Worker** mode. It asks for a
first message and, as it likes, a task, an engine and a branch (`same` or `own`); the agent works in a worktree and the page
shows its stream, takes messages, interrupts a turn and stops it, as for the agent of a run. The session is the record
`kx-<wid>` of `kodel agent ls` (`<wid>` is `w` and eight characters of `[0-9a-z]`, also the branch `kodel/<wid>` and the
folder of its worktree). While it lives it holds a place of the executor's `max_agents` and of the project's `agents.max`
(`docs/serve.md`, "The limits"): it never waits for one, and the daemon starts fewer agents on its own meanwhile. It holds no
`agents.max_runs` place, and the daemon neither starts nor wakes it. Starting one is never refused for a limit: there is
no ceiling on how many a person has alive.

- **Which worktree.** With a task and `same`, the session works in the worktree of the task's one open run (even while
  that run's own agent works: nothing here forbids it, and the two share files); two open runs refuse (`409
  run_ambiguous`). With no task, with `own`, with no open run or when the run works in the project root, it gets a branch
  and a worktree of its own, `kodel/<wid>`, from the same commit a run starts from. A project with no worktrees
  (`worktree.mode: off`, or no git) refuses (`409 no_worktree`). A worktree the session made stays after it ends:
  `kodel agent stop|rm` name its path, and say so when an open run works in it; `kodel agent prune` leaves the record of a
  session that has a worktree of its own while the folder is there (the record is what points at it); a person removes
  the folder (`git worktree remove`). Stopping, `rm` and `prune` never remove the worktree of a run.
- **Its tools.** The agent has what the worker role has (`docs/mcp-roles.md`) and the deny rules of its engine, as every
  background agent: no tool decides for the person, and `kodel gate`, `ack`, `seal` and the other commands of a person
  refuse inside its session. It may call `pipeline_start`; a run it starts is not watched by it (nobody wakes the session
  after a gate). It is never woken: it has no run to watch. Started with no task, it offers you once to create one
  or to tie the work to a key when you ask it for a change of the code; started on a task, it is told the key
  (`docs/tasks.md`, "A session worked by hand"; `agent_hints: { suggest_task: false }` turns the offer off). A request of the engine for a permission it was not given is
  refused (as for every `worker: sdk` agent), so it cannot ask the person at the page yet. A session lives 7 days at most.
- **Asleep, and continued.** After 15 minutes without a turn (`KODEL_SESSION_IDLE_STOP_S`, as for a manager of the node,
  `docs/daemon.md`) the holder ends the session: `exited` with code 0 and no stop record, the process freed. A message to
  a session that is over (asleep, or stopped) continues it: a new session takes the name `kx-<wid>` (`takeName`), resumes
  the engine's conversation in the same folder with the engine it started with and the engine's settings of the moment
  (held to `worker: sdk`), and carries the same task, title and parent. The list shows one row a name, its newest
  record; the stream shows every session of the name in order, each event with its own session in its id. A manager
  of the node is told such a session waits for a message (`session_waiting`), not that it ended. The page has no stop
  button.
- **Through a manager.** Where a project's committed config allows it, a manager opens, writes to and stops these
  sessions with its tools (`manager_session_start`, `manager_session_send` under `decisions.agent.start_task`,
  `manager_session_stop` under `decisions.agent.stop_agent`) and reads them (`manager_sessions`, `manager_session_log`);
  `docs/mcp-roles.md` and `docs/daemon.md` ("Managers of the node"). Such a session is one like any other: this list
  shows it, the page streams and stops it. Its record says `started: {by: agent, via: manager}` and names the manager's
  session as its parent, which a manager of the node is woken by when the session finishes a turn or ends. Where the
  page would ask for a confirmation of the engine's settings, a manager is refused.
- **The engine's settings.** They come from the working copy of `.kodel/config.yaml` (`worker: sdk` for the engine), not
  only as committed. When the block of the chosen engine is not the committed one (it differs, git does not track the
  file, the committed one cannot be read), `POST /workers` answers `step: "confirm"` with what differs, key by key as
  `kodel agent start` prints it (the value of `env` is never shown), and starts only when the same request comes back with
  the `flow`. The agent starts with exactly the block that was compared; if the file changed in between, the page is asked
  again. A working copy that does not load is a refusal. The daemon, the TUI's `s` and the Start button of a task still
  take the block only as committed.
- **A repeat.** A `request_id` (at most 64 characters) makes a repeat of a request return the same session, also while it
  starts; the same id with another request is `409 request_id_reused`. A confirmation step and a failed start do not take
  the id. It is kept in memory for ten minutes: after the node restarts a repeat starts another session.

| Route (a paired device only) | Answer |
| --- | --- |
| `GET /v1/projects/<project>/workers` | `{"ok":true,"workers":[WorkerView]}`: the live sessions, then the last twenty that ended |
| `POST /v1/projects/<project>/workers` `{text, task?, engine?, branch?, flow?, request_id?}` | `{"ok":true,"worker":WorkerView}`, or `{"ok":true,"step":"confirm","flow","diffs":[EngineDiff]}`; `400 bad_request`; `404 not_found` (the task); `409 run_ambiguous`, `no_worktree`, `refused`, `flow_stale`, `request_id_reused`; `403 read_only` |
| `GET /v1/projects/<project>/workers/<wid>` | `{"ok":true,"worker"}`; `404 not_found` for an unknown one and for a session of a run |
| `GET /v1/projects/<project>/workers/<wid>/events[?from=<id>:<seq>][&native=1]` | the stream as of a run's agent; its `event: agent` frame is the `WorkerView` and the cursor's first half is the record's id |
| `POST /v1/projects/<project>/workers/<wid>/send`, `/interrupt`, `/stop` | `{"ok":true}`; `409 not_running` (`send`: a session that cannot be continued) |
| `POST /v1/projects/<project>/workers/<wid>/model` `{model}` | `{"ok":true}`: the model from the next turn on, told to the session's holder (the feed says `session.model`), or kept for the session that continues one that is over; `409 not_supported` for an engine that cannot change it |
| `GET /v1/projects/<project>/engines` | `{"ok":true,"engines":[{name, default?, needs_confirm?, installed, version?, signed_in, ready, why?, models?, models_at?}]}`: the engines whose `worker` is `sdk` in the working copy, installed or not; `signed_in` (`yes`, `no`, `unknown`) as `kodel agent doctor` checks it (for the sandbox of the agents when there is one); `default` the first one `ready`; `models` as the engine itself listed them to the node's managers, absent until it did |
| `GET /v1/projects/<project>/workers/<wid>/task/draft` | `{"ok":true,"draft":{title, body}}`: a task drafted from what the person asked in the session (TS5) |
| `POST /v1/projects/<project>/workers/<wid>/task` `{key}` or `{create:{title, body?, priority?}}` | `{"ok":true,"result":{status: linked\|already, key, warning?}\|{status: refused, code, reason}, created?}`: the session tied to a task afterwards, made first from the draft with `create` (`docs/tasks.md`) |

`WorkerView` is the agent's view (`id` is the record, `name` is `kx-<wid>`) with `wid`, `task`, `title` (the first line of
the first message, redacted, 80 characters), `branch` (read at the start and kept in the record), `shared`, `started_at`
and `last_at`. `/v1/events` sends `event: workers` with `{"project","workers"}` when the list or the state of a session
changes, not when an agent prints. The log keeps who started, stopped or wrote to which session and how long the message
was, never the words. **A message to the agent is a way to run commands on this machine**, as for the agent of a run.

## Where a run works

The line under the header of a run's feed, and of a session's, says where it works: the node, the folder, the branch
and what it started from, how far it went and how many files are not committed. A press opens its **Workspace** window
on the right, with the machine (host, user, system), the kind of copy (a git worktree, the project's checkout, a folder
outside git), the folder in full, and each repository's branch, base, `HEAD` and counts.

| Call | Answer |
| --- | --- |
| `GET /v1/projects/<project>/repositories` | `{"ok":true,"repositories":RepositoryView[]}`: the project's catalog (`docs/workspaces.md`), the checkout it was added from first (`primary`) |
| `POST /v1/projects/<project>/repositories` | Adds a repository, a person's action (audited): `{"name","clone_url","default_branch","lazy"?,"add"?}`, nothing else. `{"ok":true,"repositories":[...]}`; `400 bad_request` for a name that is taken or not `[a-z0-9][a-z0-9_-]*`, or a URL that carries a credential |
| `POST /v1/projects/<project>/repositories/<name>` | Changes how a repository comes into a workspace, a person's action (audited): `{"lazy"?,"add"?}` (`add`: `ask` or `agent`), nothing else. `{"ok":true,"repositories":[...]}`; `400 bad_request` for `lazy` on the checkout or an unknown name |
| `DELETE /v1/projects/<project>/repositories/<name>` | Takes a repository out, a person's action (audited); the checkout stays (`400 bad_request`). Its clones in workspaces that exist stay |
| `GET /v1/projects/<project>/forwards` | `{"ok":true,"forwards":ForwardItemView[]}`: the forwarded ports of the project's workspaces (`docs/workspaces.md`, "Ports"), the newest first |
| `POST /v1/projects/<project>/forwards/<forward>/link` | A one-time link (a minute) that opens the port in a browser of the node's machine, a person's action (audited): `{"ok":true,"url"}`; `409 not_here` when the node is reached only at an https address |
| `POST /v1/projects/<project>/forwards/<forward>/close` | Closes it, a person's action (audited): `{"ok":true,"forward"}` |
| `POST /v1/projects/<project>/forwards/<forward>/share` | Shares it with anyone who has the link, a person's action (audited): `{"ok":true,"url"}`, shown once |
| `POST /v1/projects/<project>/forwards/<forward>/unshare` | Takes the share back, a person's action (audited): `{"ok":true,"forward"}`; the browsers that came by it are out |
| `GET /v1/projects/<project>/forwards/<forward>/tunnel` | An upgrade (`Upgrade: kodel-tunnel`) only, from a paired device's client (`Authorization`, no `Origin`): two-way bytes served as a connection that knows only that open forward. The desktop's way to a forward of a node on another machine; `101`, else `401`, `403`, `404`, `421` |
| `GET /v1/projects/<project>/workspaces` | `{"ok":true,"workspaces":WorkspaceItemView[]}`: the project's workspaces from the node's records (`docs/workspaces.md`), with who works in each (`in_use_by`); the ones taken away are not listed |
| `DELETE /v1/projects/<project>/workspaces/ws:<id>` | Takes a workspace away, a person's action (audited): `?force=1` even while a run or a session works there, `?delete_branch=1` with its branch. `{"ok":true,"removed":true}`; `400 bad_request` for a `<ws>` that is not `ws:<id>`; `404 unknown_workspace` for one of another project or none; `409 in_use` while someone works there without `force` |
| `GET /v1/projects/<project>/workspaces/<ws>` | `{"ok":true,"workspace":WorkspacePlace}`; `400 bad_request` for a `<ws>` that is not `run:<id>`, `session:<wid>`, `ws:<id>` or `main`; `404 unknown_workspace` when the project has no such workspace or its folder is gone |

`WorkspacePlace` is the engine's own shape (`@kodel-ai/pipeline-core`, `workspace-adapter.ts`), so a backend that serves
working copies elsewhere (Kodel Server's runners) answers with it too: `machine {kind, host, user?, os?, isolation?}`,
`root`, `repos [{name, path, branch, head?, base? {ref, commit?}, ahead?, behind?, uncommitted, changes? {files,
added, removed}, problem?}]`, `shared?` (a session in the worktree of a run says which), `task?`, `state?`, and
`capabilities {files, git, terminal}`: what else the backend serves in that copy. This node serves the files and the
history to read (`files: "read"`, `git: true`); editing and a terminal come later, and the window shows a button only
for what is served.

The window's **Files** opens a tree of the copy, one folder at a time, each file marked with what the work did to it
(`M`, `A`, `D`, `U` for a file git does not know yet), or only the files the work changed. **History** lists the
branch's commits, newest first, the work's own above the line of its base, what is not committed, and the files each
commit changed. A file opens in a window of its own, whole, in the viewer of a review: what the work did to it since the
fork, committed or not, or what one commit did to it.

| Call | Answer |
| --- | --- |
| `GET …/workspaces/<ws>/tree?path=<folder>` | `{"ok":true,"tree":{path, entries [{name, kind: file\|dir\|link, size?, change?}], truncated, hidden, ignored}}`: one level, folders first; what git ignores and secret files (`.env`, keys) are left out and counted |
| `GET …/workspaces/<ws>/view?path=<file>[&sha=<commit>]` | `{"ok":true,"diff":WebDiff}`: the rows of a gate's diff with the whole file as context; a binary or too large file is a `diff` of kind `error` with why |
| `GET …/workspaces/<ws>/changes` | `{"ok":true,"changes":{against, files [{path, code, added?, removed?, binary?, uncommitted}], truncated}}` |
| `GET …/workspaces/<ws>/log?skip=&limit=` | `{"ok":true,"log":{commits [{sha, short, subject, author, time, parents, own}], more}}`, at most 100 a page |
| `GET …/workspaces/<ws>/commits/<sha>` | `{"ok":true,"commit":{…, message, files [{path, added?, removed?, binary?}]}}` |

A path that leaves the copy, through `..` or a link, or names a secret file is `403 path_refused`; a commit is named
by its hex name only (`400 bad_request` otherwise); `409 not_a_repository` for history in a folder outside git.
Everything goes through the project's redaction; nothing is written and nothing is audited, like every read.

## Asking the agent about a run

Off by default. Started with

```bash
kodel daemon run --ask
```

a run's screen has an agent button at the top right: a paired device can ask why
the agent did something or what a change does. In Review, tapping lines of a diff picks them; **Ask** adds
them with a note to the next question (several places can wait and go in one question), **Comment** makes
them a comment of the gate. Claude Code only. The question goes to a fork of the Claude Code session
the run was last worked in (`claude -p --resume <session> --fork-session`), started in the directory that
session ran in, so the answer knows the run from the inside; a follow-up continues the same fork. The run's
own session is never touched.

The fork may only read: its tools are `Read`, `Grep` and `Glob` (`--tools`, `--permission-mode dontAsk`),
it has no MCP server (`--strict-mcp-config` with none) and no project settings (`--setting-sources user`,
so no kodel hook), and no `KODEL_*` variable is passed to it. A question cannot change the run or the
files. The question goes to `claude` on stdin, never in its arguments. An answer takes at most five
minutes; one question at a time per run. Every answer is redacted before it leaves the machine. The
threads are kept in `<state base>/web/asks/` and are not part of the run's history.

Each question is a call to the model on the account `claude` is signed in with, and costs tokens. It needs
`claude` on the machine the server runs on, and the run's session log under `~/.claude/projects`. The flag
lets a paired device start a process on this machine, so turn it on knowingly. It is a flag of the server,
not a key of the project config: the config is read by every engine, and an older one refuses a key it
does not know.

## MCP access: the node's manager for any MCP client

The node serves its **manager** over MCP (Streamable HTTP) at one address, `/v1/node/mcp`, for every project it
serves: an agent anywhere (Claude Code, Codex, OpenCode, Cursor, any client that speaks Streamable HTTP and can send a
header) looks after the node's projects with you: what waits for you, the runs and their history, a gate's changes,
the tasks, the sessions. Each tool takes `project`; `manager_projects` lists the projects the client sees. A client
works no run: the steps of a run are done where it is worked.

Everything is in the window: **Settings → MCP access** of the node.

- **Serve MCP on this node** switches the endpoint on and off; off, `/v1/node/mcp` is not found. The switch is kept in
  `web/mcp.json` of the state base. Until it is switched once, `kodel daemon run --mcp` turns it on.
- **Connect a client** (folded) gives, for each engine, the line that connects it, with `<token>` in place of a token.
- **Tokens**, one card each: its name, its projects, what it may do, **Edit** and **Revoke**. **New token** asks
  three things: a name, the projects (all of them, the ones added later included, or the ones you tick) and what it
  may do. The token is shown **once**, right after it is made, with the lines of every engine filled in. Only its
  hash is kept (`web/tokens.json`). A token made before tokens had groups only sees, whatever it could do before:
  widen it with **Edit**.

What a token may do is **Everything** by default: every tool of the node's manager, and the tools a new kodel adds,
without asking again. **Only what I choose** gives groups, in the words of the window:

| Group | What it turns on |
| --- | --- |
| See runs and tasks | always on: the inbox and the watch, the runs and their history, the agents and the sessions with their logs, the gates' changes and attachments, the pipelines, the tasks |
| Read the code | the files and the git of the working copies (`manager_files`, `manager_git_*`, …) |
| Create and change tasks | `task_create`, `task_update`, `task_publish` |
| Propose pipelines and plugins | `pipeline_propose_change`, `manager_propose_plugin`: they wait for you to accept them |
| Decide gates | `pipeline_decide_gate`, `pipeline_accept_change`, `pipeline_answer_question` |
| Start work | `manager_start_task`, `manager_session_start`, `manager_session_send` |
| Stop work | `manager_stop_agent`, `manager_session_stop` |
| Run the project's commands | `manager_run_command` |
| Cancel runs (More) | `manager_cancel_run` |
| Run any command (More) | `manager_exec`: whoever has the token can run code on the node |
| Start past the limits (More) | the `force` of the tools that start work |
| Connector: `<id>` (More) | the tools of a connector granted to the node's manager |

A group turns on the tools that belong to it, the ones a new kodel adds included; a new group comes off. The window
lists the groups as the node has them. For a token, the groups replace `decisions.agent`: you set them in the window
for that token, and the project's config is not asked. A manager on the node's own machine (a manager session, `kodel
mcp --role manager`) still follows `decisions.agent` as committed (`docs/decisions.md`).

A change of a token applies at the client's next call: a tool taken away is refused with `NOT_ALLOWED` and comes off
the list at the next connection; a revoked token is refused at once and its open sessions close within a minute.

The same at a terminal of the node's machine:

```bash
kodel web token add --name laptop                                  # everything, every project
kodel web token add --name phone --read-only                       # only "see runs and tasks"
kodel web token add --name ci --allow tasks,gates --project etude  # groups and projects of your choice
kodel web token ls
kodel web token revoke <id>
```

### Connecting an engine

With the address the window shows (`https://<node>/v1/node/mcp`) and the token:

```bash
# Claude Code
claude mcp add --transport http --scope user kodel-box https://kodel-box.example.ts.net/v1/node/mcp --header "Authorization: Bearer <token>"
# Codex (the token stays in the environment)
export KODEL_BOX_TOKEN=<token>
codex mcp add kodel-box --url https://kodel-box.example.ts.net/v1/node/mcp --bearer-token-env-var KODEL_BOX_TOKEN
# OpenCode
opencode mcp add kodel-box --url https://kodel-box.example.ts.net/v1/node/mcp --header "Authorization=Bearer <token>"
```

Cursor takes it in `~/.cursor/mcp.json`: `{"mcpServers": {"kodel-box": {"url": "…/v1/node/mcp", "headers":
{"Authorization": "Bearer <token>"}}}}`. In Claude Code, `/mcp` then shows the server as connected.

There is no OAuth: a client that can send a header connects; a connector of claude.ai, which needs OAuth, does not
yet. The address is the web UI's, so the same advice holds: Tailscale, or a TLS proxy in front with `--url
https://...`. A token sent over plain HTTP on the open internet can be read on the way.

### What protects the endpoint

- a call without a valid token is refused (`401`); ten wrong tokens from one address in a minute and it is told to
  wait (`429`); a token opens nothing of the page's API and none of the paths of MCP access;
- a session belongs to the token that opened it: another token that names it is told there is no such session;
- a request from a page of another site (an `Origin` that is not this server's) is refused;
- at most 32 sessions are open at once, and one left alone for 30 minutes is closed;
- the server a token gets never shows a decision dialog and no card;
- every session opened and every tool called goes to the audit log with the token and the project (`… called
  pipeline_decide_gate in etude`), never the arguments; a call of `manager_cancel_run` also names its run;
- the node's unix socket takes no token: every MCP path answers `401` there.

MCP access is a person's: making, changing and revoking a token and switching the endpoint are open to a paired
device (the window) and to the commands at a terminal, never to a token, and an agent never makes those calls. `--mcp`
is refused under `KODEL_ENGINE` and with `--demo`.

## The API (`/v1`)

The page speaks to the node over a versioned API; every answer carries `Kodel-Api: 1`, an error is
`{"ok":false,"code","message"}`, and a path of another version (`/v2/...`) is `404 unknown_api_version`. A paired
device's cookie is a person; a token (`Authorization: Bearer kodel_...`) opens the MCP endpoint and nothing else
(`401` anywhere else). A write must come from a page of this server, as JSON. The table of routes is
`packages/cli/src/web/scope.ts`.

The version is one constant, `NODE_API_VERSION` of `@kodel-ai/node-client`. What the clients read from the answers of
the main scenario is a check of its own, `checkContract` of `@kodel-ai/node-client/contract-check`: the node, its
projects, the inbox, the managers, a project's rights (`me`), tasks, runs and sessions, a run's feed, the event stream
and the refusal of another version, each answer held to a zod schema that the typecheck keeps in step with the types of
`contract.ts`. It only reads, takes an address, a device's credential, a project and a run, and lists what does not
hold. The end-to-end test of a remote node (`packages/cli/test/remote-node-e2e.test.ts`) runs it against a real node;
any other host of this API (Kodel Server, once it serves it) is held to the same check.

| Path | Method | Who |
| --- | --- | --- |
| `/healthz` | GET | anyone |
| `/v1/pair` (redeem a code of `kodel web pair`) | POST | anyone, limited tries |
| `/v1/node`, `/v1/node/readiness`, `/v1/projects`, `/v1/inbox`, `/v1/events` (event stream) | GET | a device |
| `/v1/node/autostart`, `/v1/projects/<project>/autostart` (pause or resume a queue) | POST | a device |
| `/v1/projects/<project>/me`, `/runs`, `/runs/<id>`, `/runs/<id>/diff?path=[&since=<node>:<attempt>][&full=1]`, `/runs/<id>/feed`, `/runs/<id>/feed/events`, `/runs/<id>/ask`, `/runs/<id>/agent`, `/runs/<id>/agent/events`, `/runs/<id>/task/draft`, `/tasks`, `/tasks/<key>` | GET | a device |
| `/v1/projects/<project>/runs/<id>/decisions/check`, `/decisions`, `/answers/check`, `/answers`, `/cancel/check`, `/cancel/decide`, `/stop`, `/task`, `/ask`, `/agent/stop`, `/agent/restart`, `/agent/interrupt`, `/agent/send`; `/tasks`, `/tasks/<key>/comments`, `/tasks/<key>/start` | POST | a device |
| `/v1/projects/<project>/runs/<id>/comments` | POST, DELETE | a device |
| `/v1/projects/<project>/workers`, `/workers/<wid>`, `/workers/<wid>/events`, `/workers/<wid>/task/draft`, `/engines` | GET | a device |
| `/v1/projects/<project>/workspaces/<ws>` (where a run or a session works), `/tree`, `/view`, `/changes`, `/log`, `/commits/<sha>` | GET | a device |
| `/v1/projects/<project>/workers`, `/workers/<wid>/send`, `/interrupt`, `/stop`, `/task` | POST | a device |
| `/v1/projects/<project>/pipelines`, `/pipelines/<name>`, `/pipelines/<name>/versions/<n>`, `/proposals/<name>` | GET | a device |
| `/v1/projects/<project>/pipelines` (save), `/pipelines/check`, `/proposals/<name>/accept`, `/proposals/<name>/discard` | POST | a device |
| `/v1/node/mcp-access` (MCP access: the switch, the groups, the tokens) | GET, POST | a device |
| `/v1/node/mcp-tokens` (make one; the secret comes back once), `/v1/node/mcp-tokens/<id>` (change one) | POST | a device |
| `/v1/node/mcp-tokens/<id>` (revoke one) | DELETE | a device |
| `/v1/node/mcp` (while MCP access is on) | POST, GET, DELETE | a token |

The card of a run at a gate (`GET /v1/projects/<project>/runs/<id>`, `detail`) carries `head`, the commit the run's
worktree is at, and `code` when the run has `pr` or `ci` steps that ran: `{pr? {number, url, head_sha, draft?,
mergeable?}, ci? {head_sha, outcome, checks [{name, status, conclusion?, required, url?}], reruns}, pushed?}`, read
from the run's journal (no call to the code host). An approval sends `head` back on `decisions/check` and
`decisions`; the node refuses it when the run moved since, and a `merge` step merges only that commit
(`docs/code-host.md`).

A question a step asks the person (`pipeline_ask`, or the engine's own when a check's rounds ran out; TASK-F8Y4) is
answered as a decision is, in two calls. `answers/check` takes `{node?, question, reply?, answers: [{question,
option?, other?}]}` (`question` is the id of the open question, `OpenQuestion.id`; `other` is the person's own answer
in place of the options) and answers `{flow, result}`: `result` is `{ok: true, node, answers}`, what every question
will get (the recommendation, `by: "default"`, for one sent without an answer), or `{ok: false, message}` for a question closed meanwhile or an option it does not have.
`answers` takes `{flow}` from the same device and writes the answer (`question_answered`) as `kodel answer` does;
one through the node's socket is marked `decided_via: "local"`. A waiting run whose step asks has `need: "answer"`,
a `DecisionRef` of kind `question` in `decisions`, and the texts in `questions` (`[{id, node, attempt, from, check?,
message?, questions: [{id, question, context?, options: [{id, label, leadsTo?, personOnly?}], recommendation}]}]`);
the page answers it in the pin of the run's feed. `/ask` is the other way round: a person's question to the agent.

A decision made from a manager's card (`docs/plans/agent_cards.md`) carries `via: "card:<id>"` on
`decisions/check` (and may repeat it on `decisions`), where `<id>` is the id of the card's `ui.show` event: a lowercase
uuid, anything else is `400 bad_request`, and so is a `decisions` whose `via` names another card than its check. The
audit line of the decision says `from a card`. When the decision is written, the node looks for the manager
conversation whose feed holds that card and that shows the decided run, and tells it what was done (below, and
`docs/daemon.md`, "Notes of cards"); a decision without `via`, or with a card no conversation showed, tells nobody. The
gate pin of a run sends no `via`.

A project in `/v1/projects` (and in the answer of `POST /v1/projects`) is
`{id, uuid, repositories?, state, reason?, autostart?, serving_since?, counts?}`: `id` is the short handle of this node, the
one in the paths; `uuid` is the project's global id (`docs/daemon.md`, "The registry"); `repositories` lists its
repositories once the node has opened it, each `{name, clone_url?, default_branch, primary, lazy?, add?}` (one today: the checkout).

`/v1/node/readiness` says whether the node can work on its own (`docs/daemon.md`, "On a server"): `{ready, checked_at,
groups}`, each group `{title, project?, items}`, each item `{id, label, state, value?, fix?}` with `state` one of `ok`,
`problem`, `unknown`, `off`. It only reads, so every paired device may ask, a remote one too; it runs the engines'
own sign-in probes and git, at most one check at a time, and an answer is kept ten seconds. It is also served a part at a
time, so that the window shows each group as it comes in and a slow project holds back no other: `?part=machine`
answers `{machine: {checked_at, groups, projects}}` (the machine and the engines, and the ids of the projects), and
`?project=<id>` answers `{group}` for one project (404 `project_not_found` for a project the node does not serve).
The window gives each part 45 seconds and then says which one the node did not answer, with what to do there.

`/v1/events` sends `event: runs` with `{"project", "sessions", "proposals"}` when a project's runs change, and
`event: workers` with `{"project", "workers"}` when a session started by hand starts, ends or changes state (not when an
agent prints), `event: pipeline_proposals` with `{"project", "proposals": [{name, kind, hash, at}]}` when the pipelines
an agent proposed change (a new one, another text under the same name, one accepted or dropped; `hash` is what an accept
sends back), and `event: node` with the projects when they change; a page that connects gets the last of each. `/v1/inbox` lists what waits for a person in every project, each
entry with its `project`. Every answer of a project goes through that project's redaction; a reason why a project
cannot be served is the node's own words, redacted as well. No path adds or removes a device or a token: those are a
person's commands at a terminal. A paired device may make a pairing code for another device (`POST /v1/pair/code`,
below). A project is added, removed or set up only by the calls of "Projects of this machine" below.

`/v1/projects` says for each project whether the node starts its ready tasks on its own, and why not (TASK-ZDXQ,
`docs/daemon.md`, "Autostart and the pause"): `autostart` is `{on, setting, node_paused?, paused?, why?, queue?,
full?}`: `setting` is the node's `autostart`, `node_paused` and `paused` a pause of the node's queue and of the
project's (`{by, at}`: the device's name, `local` or `terminal`, and when), `why` one line in kodel's words when
nothing starts (redacted like a reason), `queue` the keys of the tasks the node would start, in its order, and `full`
the counts when a limit holds them (`{workers, max_workers, runs, max_runs}`).

Two calls pause and resume a queue, from any paired device, here or from afar (a remote node's board has them too);
an MCP token opens neither, and no MCP tool or config key makes them an agent's:

| Method | Path | What it does |
| --- | --- | --- |
| POST | `/v1/node/autostart` | `{"paused": true\|false}`: stops or goes on with the queue of every project |
| POST | `/v1/projects/<project>/autostart` | the same for one project; a resume also lifts the node's pause after dead workers there |

The answer is `{"ok":true,"paused"?:{by,at}}`; the node writes the pause into its registry, reads it at its next look (5
s), and the audit gets one line with the device. A pause stops only new starts: runs at work go on, and a run at a
gate resumes after your decision.

### The pipelines of a project

The Pipelines place of the window (`docs/pipelines.md`) reads and changes a project's pipelines through these calls. A
save and an accept are the person's: a paired device is the person, an MCP token opens none of them, and no agent tool
reaches them (an agent proposes with `pipeline_propose_change`). Every text in an answer goes through the project's
redaction; a pipeline whose text it changed is answered with `redacted: true` and is not edited from the window.

| Route (a paired device only) | Answer |
| --- | --- |
| `GET /v1/projects/<project>/pipelines` | `{"ok":true, place, pipelines, problems, proposals}`: where they are kept (`{store, chosen, folder}`), each pipeline as a card (`{name, description?, file, steps, gates, forks, strip, going, runs, proposal}`), the files that do not read (`{file, message}`) and the agent's proposals that wait (`{name, kind, summary}`) |
| `GET /v1/projects/<project>/pipelines/<name>` | `{"ok":true,"pipeline":{name, file, hash, yaml, spec, place, versions, going, stats, proposal, redacted?}}`: `spec` the steps as the engine reads them, each with the labels it ends with (`emits`); `versions` those the node keeps (`{n, at, by, summary?}`); `stats` how each step fared over the runs of its present definition; `404 not_found` |
| `GET /v1/projects/<project>/pipelines/<name>/versions/<n>` | `{"ok":true,"yaml"}`; `404 not_found` for a version not kept |
| `POST /v1/projects/<project>/pipelines/check` `{yaml, base?, edits?}` | `{"ok":true,"check":{yaml?, ok, issues, spec?, changes?}}`: the engine's own reading of the text, after the form's `edits` (`set`, `add_step`, `remove_step`, `duplicate_step {slug, as?}`, made in the text so the rest stays as written); `issues` each `{message, path, line?, col?}`; `changes` what differs per step from the pipeline `base` |
| `POST /v1/projects/<project>/pipelines` `{yaml, base_hash?, summary?}` | `{"ok":true,"saved":{name, file, kind, hash}}`: the person's save, with a version kept; `422 invalid` (the engine refuses it, or it holds something that looks like a secret), `409 conflict` (it changed since `base_hash` was read), `409 exists` (a new one whose name is taken), `422 refused` (a step this kodel cannot run) |
| `GET /v1/projects/<project>/proposals/<name>` | `{"ok":true,"proposal":{name, kind, summary, at, yaml, base_yaml?, hash, spec?, changes?, commands, refused?, redacted?}}`; `404 not_found` |
| `POST /v1/projects/<project>/proposals/<name>/accept` `{hash}` | `{"ok":true}`: the pipeline written as it was shown (`hash`) and a version kept; `409 refused` with the reason |
| `POST /v1/projects/<project>/proposals/<name>/discard` | `{"ok":true}`; `404 not_found` |

Each save and accept is one line in the audit, with the device.

### Pairing another device from the window

`POST /v1/pair/code` (body `{}`) answers `{"ok":true,"code","expires_at"}`: a one-time code, as `kodel web pair`
prints, good for five minutes, for another device to pair with (`POST /v1/pair`, the desktop app's "Connect a remote
node", or the page at the node's address). Any paired device may ask for one, and the node's socket too; an MCP token
may not. The code is shown once and kept only as a hash; the audit line is `device <id> (remote) issued a pairing
code`, without the code. This is how a person who installed a node on a server brings in a second device without a
shell there.

### Secrets of a project

`GET /v1/projects/<project>/secrets` answers `{"ok":true,"secrets":[{"name","set","link"?,"set_by"?,"set_at"?,"expires_at"?,"agents","used_by"}]}`:
every secret of the project and every name a plugin of it reads that is not set yet (`set: false`), never a value.
`used_by` says who reads it: `plugin:<id>`, and `agents` when the project's agents get it. `POST
/v1/projects/<project>/secrets` takes `{"name","value"?,"from"?,"expires_at"?,"agents"?}` (a new secret needs its value;
without one only the expiry, `null` to take it away, or `agents` changes; `"from":"github"` in place of `value` links
the secret to the node's GitHub sign-in, read each time it is used and shown as `"link":"github"`, `github_not_connected`
409 without one) and answers `{"ok":true,"secret"}`; `DELETE
/v1/projects/<project>/secrets/<name>` answers `{"ok":true,"removed"}`. Any paired device may make them; the audit line
names the device and the secret, never the value (`device <id> (remote) set the secret GITHUB_TOKEN`). What a secret
is used for: `docs/plugins.md`, "Secrets" (TASK-PSBC).

### Projects of this machine

The desktop app's first start walks from the node to its engines, to a project, to its settings. The calls below are for it,
with the node's own settings (where a clone goes) and its sign-in to GitHub; they are a person's commands like `kodel project add|rm|pause|resume`, never an agent's (no MCP tool has them, and a token
opens none of them). Each asks for a device like the paths above, and **a paired device has the rights of the node's
socket**: it may make them from anywhere, over Tailscale, a reverse proxy or a public address, on a node started with
`--url` too (decision 8 of the concept note, TASK-PSBC). Every call is a line of the audit that says where it came from.

| Method | Path | What it does |
| --- | --- | --- |
| GET | `/v1/engines` | which of claude, codex and opencode the node can start |
| GET | `/v1/node/settings` | the node's own settings: its projects folder and its GitHub sign-in (never the token) |
| POST | `/v1/node/settings` | changes the projects folder |
| GET | `/v1/node/github` | how the node's sign-in to GitHub stands, a sign-in under way included |
| POST | `/v1/node/github/connect` | starts a GitHub device sign-in: a code for the person to type at GitHub |
| POST | `/v1/node/github/disconnect` | forgets the node's GitHub token |
| GET | `/v1/node/github/repos` | the repositories the node's GitHub account can read |
| GET | `/v1/node/update` | the kodel the node runs against its channel on npm; only on a node started with `--self-update` (`docs/daemon.md`, "Updating the node") |
| POST | `/v1/node/update` | puts the channel's version (`{"version"}`, which must be the one it names now) in place of the node's kodel; the node then restarts |
| POST | `/v1/projects/check` | looks at a folder and says what adding it would do; changes nothing |
| POST | `/v1/projects/clone` | clones a repository into a new folder; registers nothing |
| POST | `/v1/projects` | adds a project, setting up an empty folder |
| DELETE | `/v1/projects/<project>` | takes a project out of the registry |
| GET | `/v1/projects/<project>/settings` | reads your settings of a project, kept by the node (where its tasks are kept, their sources, the limits of its agents, its `serve.start` rules) |
| POST | `/v1/projects/<project>/settings` | changes them; `{"serve":{"start":[...]}}` replaces the rules in their order (`[]`: start nothing; `null`: no rule), `docs/serve.md` |

Every answer is `{"ok":true,...}` or `{"ok":false,"code","message"}`; the text of a message is kodel's own words;
the only path in one is the project root a refusal names (`not_project_root`, `check`'s `problem`).

- **`GET /v1/engines`** answers `{"ok":true,"engines":[{"name","found","version"?,"path"?,"problem"?}]}`, one entry for
  each of `claude`, `codex` and `opencode`. The programs are looked for on the `PATH` of the **node** (a node started
  from an app may see less than your terminal), each is asked for its version with a limit of 5 seconds, and
  `problem` says in kodel's words what is wrong (`codex is not on the PATH of the node`). It does not check that
  you are signed in to the engine, and it never reads the `engines` block of the project config. On Windows every
  engine is `found: false` (agents do not run there).
- **`GET /v1/node/settings`** answers `{"ok":true,"settings":{"projects_folder","projects_folder_path","projects_folder_default","github"}}`:
  `projects_folder` is where a clone goes by default as it is set (`~/Projects` unless the person changed it; `~` is the
  home folder of the node's machine), `projects_folder_path` the same with `~` expanded there, and `github` as
  `GET /v1/node/github` answers it. **`POST /v1/node/settings`** takes `{"projects_folder"}` (an absolute path or one
  that starts with `~/`; `null` goes back to `~/Projects`), writes it into the registry (`docs/daemon.md`, "The
  registry") and answers as the `GET` does. The folder need not exist: the first clone makes it. Codes: `bad_request`
  400, `path_not_usable` 422, `registry_busy` and `registry_unreadable` 503.
- **`GET /v1/node/github`** answers `{"ok":true,"github":{"available","connected","login"?,"connected_at"?,"flow"?}}`:
  `available` says whether the node has the client id of a GitHub OAuth app (`docs/daemon.md`, "Connect GitHub");
  `flow` is a sign-in under way, `{"state","user_code","verification_uri","expires_at","message"?}`, with `state`
  `waiting`, `expired`, `denied` or `failed`. **`POST /v1/node/github/connect`** (body `{}`) asks GitHub for a device
  code and answers `{"ok":true,"flow"}`; the person opens `verification_uri` and types `user_code`, and the node polls
  GitHub itself until the person says yes or no or the code expires. The window asks `GET /v1/node/github` meanwhile.
  A second call while a sign-in waits answers the same code. **`POST /v1/node/github/disconnect`** (body `{}`) stops a
  sign-in under way and deletes the token; it answers `{"ok":true,"github"}`. Codes: `github_unavailable` 409 (no
  client id), `github_device_flow_disabled` and `github_bad_client_id` 422, `github_unreachable` and `github_failed`
  502.
- **`GET /v1/node/github/repos`** answers `{"ok":true,"repos":[{"full_name","name","owner","private","description"?,"clone_url","updated_at"?}]}`:
  the repositories the account owns, works on or sees through its organizations, the latest changed first, up to ten
  pages of 100. `clone_url` is the https address. The node asks GitHub's API with its token and follows only pages on
  that API. Codes: `github_not_connected` 409, `github_unauthorized` 401 (GitHub no longer takes the token: connect
  again), `github_unreachable` and `github_failed` 502.
- **`POST /v1/projects/check`** takes `{"path"}` (an absolute path, or one that starts with `~/`, the home folder of
  the node's machine; at most 4096 characters) and answers
  `{"ok":true,"check":{"path","root"?,"git","kodel","pipelines","registered"?,"repo_root"?,"init"?,"problem"?}}`.
  `root` is the project root the way `kodel project add` finds it (the nearest folder above with
  `.kodel/config.yaml` inside the repository; the folder itself when there is none), `git` says whether the folder is
  in a repository, `repo_root` where that repository starts when it is not the folder, `pipelines` the names (the `name:`) of the pipeline files in `.kodel/pipelines` that read, `registered` the id when the
  project is in the registry already, and `init` what `add` would do (`git`: a `git init`; `kodel`: the basic config;
  `storage`: `project` when `.kodel` already holds a history, so the config is written without moving it). A path
  that cannot be used is `200` with `problem` and no `root`; no `path` is `400 bad_request`. It writes nothing:
  not a `.git`, not a `.kodel`, not the registry. Example for an empty folder:
  `{"ok":true,"check":{"path":"/Users/me/new-app","root":"/Users/me/new-app","git":false,"kodel":false,"pipelines":[],"init":{"git":true,"kodel":true,"storage":"home"}}}`.
- **`POST /v1/projects/clone`** takes `{"url","path","name"?,"token"?,"github"?}` and answers
  `{"ok":true,"path","url","secret"?}`: the node runs `git clone` of `url` into the new folder `name` (by default the
  last part of the address, without `.git`, as git names it) inside the folder `path`, and registers nothing; the
  window adds the folder with the next call. `path` may start with `~/` and need not exist: the node makes it (never
  inside its state base or a `.git`). The window has one field, the folder of the checkout, filled in as the projects
  folder and the repository's name, and sends its parent as `path` and its last part as `name`. `url` in the answer
  is the address git cloned; `secret` the name of the variable the checkout signs in with (below). Only a
  network address is taken (`https://`, `http://`, `ssh://`, `git://`, or `user@host:path`): no local path, no
  `file://`, no `ext::`. The node has no terminal, so git asks for nothing (`GIT_TERMINAL_PROMPT=0`, ssh in batch
  mode): a repository that needs a sign-in is cloned when git on the node's machine already has one (a credential
  helper, a key in the SSH agent), or with a **token**:
  - `"token"` (write-only, over `https://` only) is given to git for this one clone: the machine's own credential
    helpers are set aside for it (none of them may keep it), and a helper of kodel's reads the token from the
    environment of that git command. It is in no argument, not in the address, not in `.git/config`, not in an
    answer and not in the audit. An address that carries a user or a token itself (`https://u:p@host/...`) is refused
    with a token beside it.
  - With a token, an ssh address (`git@host:owner/repo.git`, `ssh://host/owner/repo`) is cloned over https
    (`https://host/owner/repo.git`), since a token signs in only there; the answer's `url` says so, and the window
    says it before the clone. The address never holds the token.
  - The checkout's `.git/config` gets, for that host, a credential helper that reads a variable, and the machine's
    helpers are set aside for that host. The variable is named by the host: `GITHUB_TOKEN` for github.com,
    `GITLAB_TOKEN` for gitlab.com, `GIT_TOKEN` for any other (`"token_env"` names another). The file holds the name,
    never a value. The project's agents then push with the value the project passes them under that name
    (`docs/plugins.md`, "Secrets"); where the variable is empty, git goes on as without the helper. The window keeps
    the token as the project's secret of that name (the answer's `secret`), given to its agents, right after it adds
    the project: there is no field for it, and the person changes it in Project → Secrets.
  - `"github": true` clones with the node's own GitHub sign-in in place of a token (`GET /v1/node/github/repos`
    lists what it can clone), only from `https://github.com`. The window then sets the project's `GITHUB_TOKEN` with
    `{"name":"GITHUB_TOKEN","from":"github","agents":true}` (`POST /v1/projects/<project>/secrets`): the node copies
    its token into the project's secrets, and the window never sees it. Codes besides those below:
    `github_not_connected` 409.

  It takes at most 110 seconds; a larger repository is cloned in a terminal and opened as a folder. Codes:
  `bad_request` 400, `bad_url`, `bad_token`, `bad_name`, `path_not_usable`, `git_missing`, `clone_auth`,
  `clone_not_found`, `clone_unreachable`, `clone_failed` and `clone_config_failed` 422, `path_exists` 409,
  `clone_timeout` 504. A message is kodel's own words, never git's: git's text may hold the address, and an address
  may hold a token. For the same reason the line of the audit is `local cloned a repository`, with no address and no
  folder.
- **`POST /v1/projects`** takes `{"path","id"?}` and answers `{"ok":true,"project":<the project as in
  /v1/projects>,"init":{"git","kodel"},"status"}`; `init` says what was done. Everything that can be checked without writing
  is checked first; only then the folder is set up and the registry written (`docs/daemon.md`, "Projects from the
  window"). Codes: `bad_request` 400, `path_not_usable`, `git_missing`, `git_unusable`, `not_project_root`, `bad_id`
  and `init_failed` 422, `already_registered`, `id_taken` and `same_history` 409, `registry_busy`,
  `registry_unreadable` and `node_starting` 503. Once the registry is written the node looks at it at once (not at
  its next 5-second look) and the call waits for the project, about 15 seconds at most; `status` says how it stands:
  `served` (it is open: its pages answer, so a call about it, its secret for one, can follow at once), `error` (the
  node cannot open it: `project.state` is `error` or `missing` and `project.reason` says why; it can still be
  removed), or `opening` (the wait ran out first: the project is registered and opens a moment later, and its pages
  answer `404 unknown_project` until then; `event: node` comes when the node lists it).
- **`DELETE /v1/projects/<project>`** answers `{"ok":true,"status"}` once the node has looked again: `gone` (it no
  longer serves the project, and `/v1/projects` no longer lists it), or `removing` when the wait of about 15 seconds
  ran out first. The id is looked up in the registry, not among the projects the node runs, so a project in `error`
  or `missing`, or one the node has not seen yet, can be removed too. An id the registry does not hold is
  `404 unknown_project`. The files, the `.git`, the `.kodel` and the history stay.
- **Remove a project and its files: `DELETE /v1/projects/<project>?files=1`.** The call still has no body; any other
  value of `files` is `400 bad_request`. Before it removes anything the node checks that it may delete the project's
  folder, and refuses the whole call, removing and deleting nothing, when:
  - the folder is the root of the file system, your home folder or a folder above it (`path_protected` 422);
  - the folder is the node's state base or inside it, or holds it (`path_in_state_base` 422);
  - the folder, or a folder above it, is a symbolic link (`path_is_symlink` 422), or it is not a folder
    (`not_a_folder` 422);
  - it has no `.git`: only a git checkout is deleted (`not_a_checkout` 422);
  - it holds another registered project, or lies inside one (`holds_project` 409);
  - an agent of the project is at work: a record in `kodel agent ls` that has not ended, or whose process still runs
    (`agents_at_work` 409, naming them), or the node cannot tell (a record it cannot read, or the records cannot be
    listed: `agents_unknown` 409);
  - the folder is not there (`folder_missing` 409: remove the project without `files`), or cannot be read
    (`path_unreadable` 422), or git cannot list its worktrees (`worktrees_unknown` 422).

  The same checks hold for each worktree the node made for the project's runs and sessions outside its folder (a
  linked worktree of its repository on a branch `kodel/<id>`, in a folder named `<id>`, as the node's folder of
  workspaces or `worktree.dir` puts them, `docs/workspaces.md`): those are deleted with it. The ones inside the folder
  (a `worktree.dir` such as `.kodel/worktrees`) go with the folder; a
  worktree of yours, on another branch or in a folder of another name, stays. When the project is itself a linked
  worktree of another checkout, only its folder is deleted. Then the node removes the project as without `files`,
  waits until it no longer serves it, checks everything again (an agent may have started) and deletes the worktrees,
  then the folder. The answer is `{"ok":true,"status":"gone","deleted":[...]}`, the folders deleted, the folder last.
  If the node was not done with the project in time (`files_not_deleted` 409), or a check or the delete failed after
  the remove (its code, `delete_failed` 500 for a folder it could not delete, perhaps in part), the project is removed
  and the message says, first, that its files were not deleted. History kept in the project's `.kodel` goes with the
  folder; history under the state base (`storage: home`) and the project's settings there stay. Two audit lines say
  who removed the project and that its files were deleted (`... deleted the files of removed project <id> from the
  node's disk: its folder and 2 worktrees`), with no path. `kodel project rm` has no such flag: delete the folder
  yourself after it.
- **`GET /v1/projects/<project>/settings`** answers
  `{"ok":true,"settings":{"tasks":{"store","sources":[{"kind","name","prefix"?,"options"}],"default_create"},"agents":{"max"?,"max_runs","max_parallel"},"pipelines":{"store","chosen"},"sync":{"enabled","interval_s"}},"folder","tasks_folder","adapters":[...]}`: your settings of
  the project as the node keeps them under its state base, never in the repository (`docs/tasks.md`, "Where tasks are
  kept"; the defaults when there is no file), the project's folder and the folder the task files are in (the home folder written `~`), and the
  kinds of source this node knows (`adapters`). Codes: `unknown_project` 404, `settings_invalid` 422 (a file that does
  not read; the message names the key), `registry_unreadable` 503.
- **`POST /v1/projects/<project>/settings`** takes `{"tasks":{"store"?,"sources"?,"default_create"?},"agents":{"max"?,"max_runs"?,"max_parallel"?},"pipelines":{"store","bring"?},"repositories":[{"name","default_branch"}],"sync":{"enabled"?,"interval_s"?}}`
  (at least one of them; `repositories` sets the branch work starts from of each repository named, `sync` keeps the checkout up to date with `origin`, `interval_s` from 10 to 86400, `docs/workspaces.md`) and answers as the `GET` does, with what was written. Only the keys given change; `sources`
  replaces the whole list (each entry `{"kind","name"?,"prefix"?,"options"?}`, the local one added when it is not in it); each limit is 1 to 64, and `"max": null` takes the project's cap away
  (`docs/serve.md`, "The limits"). The result is checked as the tracker reads it (a kind of source this node does not know, a block its adapter refuses, two sources with one prefix)
  before the file is written, with a rename. Changing `store` moves no file. It never touches the project's config or
  its repository. Codes: `bad_request` 400 (an empty body, an unknown key, a value of the wrong kind),
  `unknown_project` 404, `settings_invalid` 422, `settings_unusable` 422 (the folder cannot be
  written) and `registry_unreadable` 503. The node does not announce the change: it opens the project again at its
  next look (it watches the file), so a client reads `GET /v1/projects/<project>/tasks` again.

**Where a call comes from** is written in its audit line, and decides nothing: the socket is `local`; **this
machine** is a TCP call whose peer address is loopback (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`), with none of the
headers `X-Forwarded-For`, `Forwarded`, `X-Real-IP` and `Via`, to a node started without `--url`; anything else is
`remote`. The order of the checks is: the device (an unpaired call is `401`), then the project, by the registry (an
id it does not hold is `404 unknown_project`).

- **A paired device is the person.** A phone, a laptop or the desktop app on another machine adds a project, clones a
  repository, changes the settings and turns plugins on as the desktop app on the node's machine does. So pair only
  your own devices, and revoke one you lose (`kodel web revoke <id>`, or from another device's window when that
  comes): its next call is `401`. A stolen device credential can add a plugin and turn it on, that is run code on
  the node; there is no role that would stop it yet.
- **A known gap**, now only of the audit. A TCP proxy that adds no forwarding header (`ssh -L`, a plain port forward)
  looks like this machine: its calls are written `device <id> (this machine) ...`. A test pins this
  (`onboard_known_gap_tcp_forward_without_headers_is_local`) and turns red when the gap is closed.
- Every call, done or refused, is a line of the audit (`local checked a folder`, `local added project <id>`,
  `local changed the settings of <id>`; `device <id> (this machine) ...` or `device <id> (remote) ...` over TCP; a
  refusal is `... was refused: <code> (<what>)`, with the call in words, for example `(list engines)`). The path is
  never written there.

## How the page is built

The page is the same code the desktop app will use, in two packages of this repository:

- `packages/node-client` (`@kodel-ai/node-client`): the client of one node's API. It is made with the node's
  address and the way in: `createNodeClient({ baseUrl, auth: { kind: "cookie" } })` for a page the node serves
  (the browser sends the paired device's cookie to its own origin), or `auth: { kind: "bearer", token }` for a
  client the node does not serve (a paired device's credential, sent as `Authorization: Bearer` on every call and every
  event stream; the streams are then read over `fetch`, since the browser's `EventSource` cannot send a header).
  Its `contract.ts` holds the shapes of the answers; the CLI's server and its terminal UI import them from
  there, so a change of a shape is a change of the contract. It does not depend on the CLI.
- `packages/ui` (`@kodel-ai/ui`): the screens (Preact) and their styles. A screen reads its node's client and
  the platform it runs in from a context (`ClientContext`, `PlatformContext`); the web entry (`web.tsx`) gives
  one client for the page's own origin with the cookie, and a platform with nothing in it (a desktop app adds
  system notifications and a terminal of its own through the same `Platform` interface). A screen at least
  760 px wide (a computer, the desktop app) gets the workspace (`workspace.tsx`): the projects, the places and
  the sessions on the left, the place in the centre, and the windows of the tasks the person opened on the
  right. Its home is the board of the projects (`home.tsx`, `board-model.ts`): Backlog (open tasks the node does
  not start by itself; a ready task no `serve.start` rule takes says `no rule starts it`, an agent's task `waits for
  your approval`, with Approve… that opens it to be read and approved), Queue (the ones the node starts on its own, in its order; under its title one line says why it does
  not start them now, `Paused by <device> · <time>`, `autostart is off in the node's settings`, a pipeline that does
  not load, `limit reached: 2 of 2 agents at work`, and Start/Stop pauses or resumes the queue of the project on its
  board, of the node on the board of every project; its cards say `paused`, `stopped`, `waits for a place`), Running, Waiting for me (gates,
  pauses, failed runs, and running runs whose agent ended outside a wait, red like a failed run, with
  `agent exited (1): <its last error>` and Restart agent on the card) and Done (the newest finished runs), with the input of a new session below; a worker's
  text makes a task in the project picked there (its first line is the title). A card about a task (a task, or a
  run that works on one) opens the task's card in a window beside the board (`task-panel.tsx`), read from the
  task's own project (`#/task/<key>?project=<id>`); a run of no task opens the run. A task is started from its card
  on the board or from its window (`start.tsx`): the node's check first, and the sheet that confirms it when the
  node warns (a full node, a task held back) or offers a pipeline or an engine to pick; its window takes comments.
  The board can also be a list, what waits first and Done folded (the device keeps the choice). In the Manager mode the input
  starts a manager session of the node (`/v1/managers`, TASK-W6WY) with the tasks picked with ○ on the board in its
  context; the session is in the history with a diamond and opens in the centre (`manager.tsx`), its events read
  as a run's agent chat reads them. A node with no manager engine answers an empty list and, to a start or a message, 503 `no_manager_engine` with the reason, and the input says so. The engines a conversation can start on are `/v1/managers/engines` (a conversation is continued by a message after a stop or a restart of the node; `docs/daemon.md`). A narrower screen (a phone) gets the
  same workspace one screen at a time (`docs/ui.md`, "Phone"): a bar on top opens the left column as a menu over the
  whole screen, the board is a list, and a task or a run opens over it.

A gate is reviewed where its files are read, not on a screen of its own. The gate's card in the run's feed
(`task-feed.tsx`) lists what to decide, the person's comments so far and the files changed since the gate before;
a file or an attachment opens in a window on the right (`file-window.tsx`, `viewer.tsx`: Rendered, Source, Diff).
Selecting text there (a word, a sentence, lines) shows a Comment button at the end of the selection; the comment keeps
the lines of the source the selection covers (in drawn Markdown, the blocks it spans) and the selected text as a quote.
Comments are marked where they are, and a press on a mark shows them, to edit or delete; the window's bar counts
them, and a comment in the card's list opens its file at its place. They stay a draft in the page's storage until a
decision. Send back and Approve on the gate's pin first open a confirmation: every comment of the gate (each opening
its place, with a × that takes it out: a draft at once, a recorded one on the node), a field that adds a comment on
the whole gate (location `(gate)`, shown as "whole gate", opening no file), an optional overall comment (required for
a Send back when no file has a comment) and "Are you sure?". An
Approve with comments is confirmed with "Approve and send the comments to the agent" or "Approve and delete the
comments"; the drafts are recorded at the gate when the person confirms. While the gate waits, the composer of the
feed asks the run's agent about the step (`POST .../agent/question`, `docs/engines.md`): it answers in the feed, under
the gate's card, changes no file, and the gate keeps waiting. What the person answers there (the plan's open
questions) the agent records as comments of the gate, which show in the card's list as soon as its call is done; a
Send back then carries them to the step as its reason. The old address of the review screen
(`#/work/<project>/<run>/review/<gate>`) opens the run's feed.

The client keeps the project the screen has open (`setProject`): every call but the node's own (`/v1/projects`,
`/v1/inbox`, `/v1/events`) is about that one.

`kodel daemon run` serves them as one script and one stylesheet: the built CLI carries both in itself
(`scripts/build-cli.mjs`), and run from source under Bun the page is built when the server starts. A node
accepts a paired device's cookie on the paths for a person, or the same device's credential as `Authorization:
Bearer` (a client the node does not serve: the desktop app on another machine, `docs/desktop.md`, "A remote node");
an MCP token (`kodel_...`) there is `401` and opens only the MCP endpoint. A write that carries the device in
`Authorization` and no `Origin` needs no `Origin` (a browser cannot add that header to another site's request
without a CORS preflight, which the node never grants); one that names an `Origin` is held to it as any write.

## The same API over the node's unix socket

On macOS and Linux the node also listens on `<state base>/run/node.sock` (`docs/daemon.md`, "Local sign-in"). A
client of that socket (the desktop app, a script of yours) needs no pairing and sends no cookie and no `Origin`; a
write is still JSON. Every path of the table above that asks for a device is open on it, the answers are the same
and `GET /v1/projects/<project>/me` names the device `local`. `POST /v1/pair` and every MCP path answer 404 and
401 there. What a client does over it is written as `local` in the audit, and in the history of the run. Whoever
can open the socket (your OS user, and only it) is the person: that is the accepted risk of `docs/daemon.md`. The
calls of "Projects of this machine" are open on it, and it is the one way to them on a node started with `--url`.

## What protects it

- Nothing but the page itself, its script and styles, and `/healthz` answers without a paired device;
  the page shows the pairing screen.
- A device can be added only with a code that `kodel web pair` shows to a person at a terminal; the web
  UI has no way to add one. The codes and tokens are random (128 and 256 bits) and only their hashes
  are kept, in `~/.kodel/web/devices.json` (or under `KODEL_STATE_DIR`), readable by you alone.
- Wrong pairing codes are limited to 10 a minute from one address and 30 a minute in all. Behind a proxy
  on this machine (Caddy, Tailscale Serve) the address is the one the proxy forwards (`X-Forwarded-For`),
  so one client's wrong tries do not lock the others out; that header is believed only from the loopback.
- The node's routes answer only their own host names: `localhost`, `127.0.0.1`, `[::1]` and the host of `--url`. A
  request with another `Host` is answered 421, so a name that resolves to this machine (DNS rebinding) reaches
  nothing. A node that listens on an outside address with no `--url` cannot know its names and does not check them.
  A host `ws-<id>.localhost` is a forwarded port of a workspace, never the node (`docs/workspaces.md`, "Ports").
- A write (a decision, a comment, pairing) must come from a page of this server (`Origin`) as JSON, so
  another site cannot make your browser send one. (The unix socket has no page and no cookie: its folder and
  file modes are its protection.)
- The page loads only what this server serves (a strict Content-Security-Policy) and cannot be framed.
  Text from the agent is shown as text, never as markup.
- A decision writes only what was checked for it: the server keeps the checked decision and the device
  that asked, and a device cannot complete another one's.
- The diff, the tasks and the agent's answers are passed through the same redaction as the run history,
  the project's own rules included, before they leave the machine.
- The node and a person's `kodel web pair|revoke|token` change `devices.json` and `tokens.json` one at a
  time (a lock file beside each), so neither undoes the other's change.
- Each pairing, decision and comment is printed and appended to `~/.kodel/web/audit.log` with the
  device that made it (`local` for the unix socket).

Anyone who has your unlocked, paired phone can decide on your runs: revoke a lost device with
`kodel web revoke`.
