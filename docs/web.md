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

## Starting a task and stopping an agent

Two buttons act on the machine the server runs on, through the same functions as `s` in `kodel tui` and the manager's
tools (`docs/mcp-roles.md`):

- **Start** on a task's card (with a choice of pipeline when there are several) starts the task's run and a background
  agent, as `s` does. It needs no `kodel task approve`, which only holds back what `kodel daemon` starts on its own
  (`docs/tasks.md`). The page asks to confirm first; the confirmation is kept by the server, and only a second call that
  names it starts anything. The confirmation lists the warnings that apply (the limits `serve.max_runs` and
  `serve.max_workers`, a task it waits for, a task it conflicts with); a start you confirm goes ahead of exactly those
  and the journal records them (`run_started.origin`, `docs/run-formats.md`). A task that already has a run, a closed
  task and an environment that cannot start it are refused with the reason, with no second step.
- **Stop agent** in the head of a run stops the run's background agent, after a confirmation, also kept by the server.
  The run is not cancelled: it stays open with its task. The agent of a run you are attached to in a terminal
  (`kodel agent attach`) is stopped with its terminal.

Neither button needs a key of `decisions.agent`: those keys (`start_task`, `stop_agent`, `docs/decisions.md`) are for an
agent, and a paired person is not one. The buttons work with the keys off, and the keys do not change them. They are
absent on Windows, where no agents run, and in `--demo`. Every start and stop is printed and appended to the audit log
with the device (`device <id> started <key> (run <run>)`, `device <id> stopped the agent of <run>`, and a line for a
refusal), and the request obeys the rules below (`Origin`, JSON, a paired device).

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

Both writes answer `403 read_only` where the server cannot write, and obey the rules below (`Origin`, JSON, a paired
device). Each one that went through is printed and appended to the audit log, and the words of a message never are
(they are in the agent's feed, `message.person`, which the stream, `kodel agent logs` and the TUI card show):
`device <id> sent a message to the agent of <run> (<n> characters)`, `device <id> interrupted the agent of <run>`.
Every string of the stream is redacted again with the project's rules before it leaves the machine.

**Start** on a task's card also offers a choice of the engine when more than one can be the agent of a run
("Engine: as the project says" uses the engine of the matching `serve` rule, else claude); an engine that was not
offered is refused (`400 bad_engine`). The engine is kept for the run (`docs/engines.md`).

## A session of your own: the Worker mode (`worker: sdk`)

A person can start a coding agent by hand, with no run, no pipeline and no gate: the page's **Worker** mode. It asks for a
first message and, as it likes, a task, an engine and a branch (`same` or `own`); the agent works in a worktree and the page
shows its stream, takes messages, interrupts a turn and stops it, as for the agent of a run. The session is the record
`kx-<wid>` of `kodel agent ls` (`<wid>` is `w` and eight characters of `[0-9a-z]`, also the branch `kodel/<wid>` and the
folder of its worktree), and it holds no place of the daemon: `serve.max_runs` and `serve.max_workers` count runs only, and
the daemon neither starts nor wakes it. There is no ceiling on how many a person has alive.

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
  after a gate). It is never woken: it has no run to watch. A request of the engine for a permission it was not given is
  refused (as for every `worker: sdk` agent), so it cannot ask the person at the page yet. A session lives 7 days at most.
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
| `POST /v1/projects/<project>/workers/<wid>/send`, `/interrupt`, `/stop` | `{"ok":true}`; `409 not_running` |
| `GET /v1/projects/<project>/engines` | `{"ok":true,"engines":[{name, default?, needs_confirm?}]}`: the engines whose `worker` is `sdk` in the working copy |

`WorkerView` is the agent's view (`id` is the record, `name` is `kx-<wid>`) with `wid`, `task`, `title` (the first line of
the first message, redacted, 80 characters), `branch` (read at the start and kept in the record), `shared`, `started_at`
and `last_at`. `/v1/events` sends `event: workers` with `{"project","workers"}` when the list or the state of a session
changes, not when an agent prints. The log keeps who started, stopped or wrote to which session and how long the message
was, never the words. **A message to the agent is a way to run commands on this machine**, as for the agent of a run.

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

## The manager's tools over HTTP (`--mcp`)

`kodel daemon run --mcp` also serves MCP (Streamable HTTP) at `/v1/projects/<project>/mcp` for each project, and at
`/mcp` while exactly one project is registered, so that an agent on another machine can look after the runs of this
one: what waits for you, the history, a gate's changes, the tasks. It serves the
**manager** role only (`docs/mcp-roles.md`): an agent elsewhere works no run, since the files of a run are
here. The decision tools and the two acting tools (`manager_start_task`, `manager_stop_agent`) are served only as far as
`decisions.agent` in the project config allows, as for any manager; a `--read-only` token gets none of them. The keys
`start_task` and `stop_agent` are **the same keys** that gate a manager an agent starts on this machine over stdio: one
setting covers both, so turning one on lets a token holder on another machine start a task without `task approve` (and,
with `force`, past the limits) and stop an agent here. There are no separate keys for the two paths, and none for
`force`. The tools answer `not_ready` where there is no start lock to hold, and on Windows. The audit log names the tool
called, never its arguments.

A client carries a token. A person makes one at a terminal; it is shown once and only its hash is kept:

```bash
kodel web token add --name laptop             # the manager's tools
kodel web token add --name phone --read-only  # only the ones that write nothing
kodel web token ls
kodel web token revoke <id>
```

`token add` prints the line that connects Claude Code on the other machine:

```bash
claude mcp add --transport http kodel https://<address>/v1/projects/<project>/mcp --header "Authorization: Bearer <token>"
```

There is no OAuth: a client that can send a header connects (Claude Code, Cursor and the like); a connector
of claude.ai, which needs OAuth, does not yet. The address is the same as the web UI's, so the same advice
holds: Tailscale, or a TLS proxy in front with `--url https://...`. A token sent over plain HTTP on the open
internet can be read on the way.

What protects the endpoint:

- a call without a valid token is refused (`401`), before the project is looked for; ten wrong tokens from one address in a minute and it is told to
  wait (`429`);
- a session belongs to the token that opened it: another token that names it is told there is no such session;
  a revoked token is refused at its next call, and its open sessions are closed within a minute;
- a request from a page of another site (an `Origin` that is not this server's) is refused;
- at most 32 sessions are open at once in each project, and one left alone for 30 minutes is closed;
- the node builds its servers with the decision dialog off: a client over HTTP is never shown one;
- every session opened and every tool called (its name, never its arguments) goes to the audit log, with the
  token that called it; a call of `manager_cancel_run` also names its run (`... called manager_cancel_run (run
  <id>)`). A read-only token is never served that tool, and a full one only with `decisions.agent.cancel_run`
  (`docs/decisions.md`).

`--mcp` is refused under `KODEL_ENGINE` and with `--demo`.

## The API (`/v1`)

The page speaks to the node over a versioned API; every answer carries `Kodel-Api: 1`, an error is
`{"ok":false,"code","message"}`, and a path of another version (`/v2/...`) is `404 unknown_api_version`. A paired
device's cookie is a person; a token (`Authorization: Bearer kodel_...`) opens the MCP endpoint and nothing else
(`401` anywhere else). A write must come from a page of this server, as JSON. The table of routes is
`packages/cli/src/web/scope.ts`.

| Path | Method | Who |
| --- | --- | --- |
| `/healthz` | GET | anyone |
| `/v1/pair` (redeem a code of `kodel web pair`) | POST | anyone, limited tries |
| `/v1/node`, `/v1/projects`, `/v1/inbox`, `/v1/events` (event stream) | GET | a device |
| `/v1/projects/<project>/me`, `/runs`, `/runs/<id>`, `/runs/<id>/diff?path=`, `/runs/<id>/ask`, `/runs/<id>/agent`, `/runs/<id>/agent/events`, `/tasks`, `/tasks/<key>` | GET | a device |
| `/v1/projects/<project>/runs/<id>/decisions/check`, `/decisions`, `/cancel/check`, `/cancel/decide`, `/ask`, `/agent/stop`, `/agent/interrupt`, `/agent/send`; `/tasks`, `/tasks/<key>/comments`, `/tasks/<key>/start` | POST | a device |
| `/v1/projects/<project>/runs/<id>/comments` | POST, DELETE | a device |
| `/v1/projects/<project>/workers`, `/workers/<wid>`, `/workers/<wid>/events`, `/engines` | GET | a device |
| `/v1/projects/<project>/workers`, `/workers/<wid>/send`, `/interrupt`, `/stop` | POST | a device |
| `/v1/projects/<project>/mcp`; `/mcp` while one project is registered (`--mcp` only) | POST, GET, DELETE | a token |

`/v1/events` sends `event: runs` with `{"project", "sessions", "proposals"}` when a project's runs change, and
`event: workers` with `{"project", "workers"}` when a session started by hand starts, ends or changes state (not when an
agent prints), and `event: node` with the projects when they change. `/v1/inbox` lists what waits for a person in every project, each
entry with its `project`. Every answer of a project goes through that project's redaction; a reason why a project
cannot be served is the node's own words, redacted as well. No path adds or removes a project, a device or a token,
or makes a pairing code: those are a person's commands at a terminal.

## How the page is built

The page is the same code the desktop app will use, in two packages of this repository:

- `packages/node-client` (`@kodel-ai/node-client`): the client of one node's API. It is made with the node's
  address and the way in: `createNodeClient({ baseUrl, auth: { kind: "cookie" } })` for a page the node serves
  (the browser sends the paired device's cookie to its own origin), or `auth: { kind: "bearer", token }` for a
  client the node does not serve (a device token, sent as `Authorization: Bearer` on every call and every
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
  not start by itself), Queue (the ones its serve starts when a place is free), Running, Waiting for me (gates,
  pauses, failed runs) and Done (the newest finished runs), with the input of a new session below; a worker's
  text makes a task in the project picked there (its first line is the title). A card about a task (a task, or a
  run that works on one) opens the task's card in a window beside the board (`task-panel.tsx`), read from the
  task's own project (`#/task/<key>?project=<id>`); a run of no task opens the run. In the Manager mode the input
  starts a manager session of the node (`/v1/managers`, TASK-W6WY) with the tasks picked with ○ on the board in its
  context; the session is in the history with a diamond and opens in the centre (`manager.tsx`), its events read
  as a run's agent chat reads them. A node without manager sessions answers 404 there, and the input says so. A narrower screen (a phone) keeps
  the tabs at the bottom. Both read the node through the same hook
  (`node-data.ts`), and the addresses of one lead to the same things in the other (`#/task/<key>` opens a
  window in the workspace).

The client keeps the project the screen has open (`setProject`): every call but the node's own (`/v1/projects`,
`/v1/inbox`, `/v1/events`) is about that one.

`kodel daemon run` serves them as one script and one stylesheet: the built CLI carries both in itself
(`scripts/build-cli.mjs`), and run from source under Bun the page is built when the server starts. A node
accepts only a paired device's cookie on the paths for a person; a device token there is for the desktop app to
come (`401` for now), and opens only the MCP endpoint.

## The same API over the node's unix socket

On macOS and Linux the node also listens on `<state base>/run/node.sock` (`docs/daemon.md`, "Local sign-in"). A
client of that socket (the desktop app, a script of yours) needs no pairing and sends no cookie and no `Origin`; a
write is still JSON. Every path of the table above that asks for a device is open on it, the answers are the same
and `GET /v1/projects/<project>/me` names the device `local`. `POST /v1/pair` and every MCP path answer 404 and
401 there. What a client does over it is written as `local` in the audit, and in the history of the run. Whoever
can open the socket (your OS user, and only it) is the person: that is the accepted risk of `docs/daemon.md`.

## What protects it

- Nothing but the page itself, its script and styles, and `/healthz` answers without a paired device;
  the page shows the pairing screen.
- A device can be added only with a code that `kodel web pair` shows to a person at a terminal; the web
  UI has no way to add one. The codes and tokens are random (128 and 256 bits) and only their hashes
  are kept, in `~/.kodel/web/devices.json` (or under `KODEL_STATE_DIR`), readable by you alone.
- Wrong pairing codes are limited to 10 a minute from one address and 30 a minute in all. Behind a proxy
  on this machine (Caddy, Tailscale Serve) the address is the one the proxy forwards (`X-Forwarded-For`),
  so one client's wrong tries do not lock the others out; that header is believed only from the loopback.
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
