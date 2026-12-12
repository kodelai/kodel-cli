# `kodel daemon`: one node for all your projects

`kodel daemon` is one process per user and state base (TASK-JEGN). It serves every project in its registry
from one address:

- the **serve work** of each project (`docs/serve.md`): it starts the project's ready tasks in background agents
  (unless its `autostart` is off or a person paused the queue, below), resumes them after your decisions, notes the
  ones that are gone and finishes the sessions of runs that are over;
- the **web UI** (`docs/web.md`): one page with a project switcher and one list of what waits for you across
  projects;
- the **API** `/v1` the page uses (the shape a future Kodel Server keeps);
- **MCP access**: the node's manager over HTTP at `/v1/node/mcp`, for MCP clients with a token, switched on in the
  window or with `--mcp` (`docs/web.md`, `docs/mcp-roles.md`).

It replaces `kodel serve` and `kodel web`, which ran one per checkout. Those two commands start nothing now:
they say what to run instead and exit with 78 (see [Moving from kodel serve and kodel web](#moving-from-kodel-serve-and-kodel-web)).
`kodel web pair|devices|revoke|token` are unchanged.

## The registry

The node reads only its registry, `projects.yaml` in the state base (`KODEL_STATE_DIR`, else `~/.kodel`). It is
a file of yours with a strict schema; the commands below rewrite it whole (comments are not kept):

```yaml
version: 3
autostart: true                # optional, default true: the node starts the ready tasks of its projects on its own
paused: { by: laptop, at: 1796112001000 }  # written by the node: the queue of every project is paused
executor:
  max_agents: 4                # optional, 1..64, default 4: agents at work at once on this machine
  sandbox:                     # optional, default mode disk: the sandbox of the agents (docs/sandbox.md)
    mode: disk                 # none | disk | docker
projects_folder: ~/Projects    # optional, default ~/Projects: where a clone from the window goes; ~ is the home folder
github:
  client_id: Ov23liExample0000 # optional: a GitHub OAuth app of your own in place of Kodel's (Connect GitHub, below)
projects:
  - id: etude                  # [a-z0-9][a-z0-9-]{0,39}; by default the folder's name in lower case
    uuid: 0190a1b2-c3d4-7e5f-8a6b-1c2d3e4f5a6b  # the project's global id, the same as in its settings
    path: /home/me/code/etude  # the real path of the main checkout; one entry per checkout
    paused: { by: terminal, at: 1796112001000 }  # written by the node or kodel project pause: this queue is paused
    resumed_at: 1796112001000  # written by a resume; a new value lifts the pause after dead workers
```

| Command | What it does |
| --- | --- |
| `kodel project add [--id <id>]` | registers the project of this folder; says how many paired devices and tokens can now reach it, and whether a node runs for this state base |
| `kodel project pause\|resume [<id>] [--node]` | pauses or resumes the queue of a project (this one by default), or with `--node` of every project; below |
| `kodel project rm [<id>]` | takes a project out: the node does nothing more there; its agents go on |
| `kodel project ls` | lists the projects, with their queues |

`add`, `rm`, `pause` and `resume` are a person's commands: they refuse under `KODEL_ENGINE`, inside a kodel agent session
and without a terminal. One checkout cannot be added twice (also through a symlink or another case spelling),
and two clones that keep their history in one place (`storage: home` with one `project_id`) cannot both be
added.

Every project has a **uuid**, its global id. It is made once, the first time anything needs it, and kept in the
project's settings under the state base (`docs/tasks.md`, "Where tasks are kept", the `project:` block);
`kodel project add` copies it into the registry. It is never made from the path or the folder's name, so the id
stays when the checkout moves or is renamed. The records of runs (`run_started.project`, `state.project`) and of
sessions (`session.json`'s `project`) name the project by it. A node opens a project only when the uuid of the
registry and the one of the settings agree; when they differ (a registry written by hand, settings replaced), the
project is in `error` until you remove it and add it again. A registry of an older version (1 or 2, with no uuids) is
not read: remove the file and add the projects again. A running node picks a change up at its next cycle (5 seconds). A file it refuses (an unknown
`version` or key, a bad value) leaves a running node on the last one it read, and a node started with it
refuses with 78; the message names the key.

`autostart` is yours (no command writes it, and no client changes it): a node of a team on a server may want every
start made by hand. `paused` (of the node and of a project) and `resumed_at` are written by the node and the commands
when a person pauses or resumes a queue (below); a hand edit is read the same way. A registry written before
`autostart`, with `serve` and `serve_on_at` in its entries, opens: those keys are passed over and gone at the next
write.

The `executor:` block is yours too: `max_agents` is how many agents the machine runs at work at once, over every
project and every kind of start (below, "Host and executor"), and `sandbox` is what the agents and their commands run
in: `disk` by default, `none` or `docker` (`docs/sandbox.md`). The commands keep it as it is; a running node reads it
again at every look, and the sandbox at every start.

### The `manager:` block

An optional block holds what the person set for the manager conversations of the node (below): the connectors granted
to them (`docs/connectors.md`), the person's `instructions` every conversation is told (at most 8 KiB), `idle_stop_s`
(how long an idle conversation keeps its process, 60 s to a week) and `wake` (`false` turns the wake-up off). Settings →
Manager in the window writes the last three (`GET`/`POST /v1/node/manager`, a paired device's only, audited with the length of
the instructions only). The engine, the model and the effort are not in it: they are chosen per conversation
in the window, which keeps the last choice on the device. `kodel project add|rm|serve` keep the block word for word (a wrong one too:
it is yours):

```yaml
version: 3
manager:
  connectors:
    github: { tools: [issue_read] }
  instructions: |
    Answer in Russian. Start with what waits for me in etude.
  idle_stop_s: 3600
projects:
  - { id: etude, uuid: 0190a1b2-c3d4-7e5f-8a6b-1c2d3e4f5a6b, path: /home/me/code/etude }
```

A mistake inside the block (an unknown key; `engines`, which an earlier build read, is named with what to do) switches
only the managers off: the projects go on, and the reason is in `kodel daemon status`
and in the answer of `POST /v1/managers`. A build that reads only version 1 refuses a version-2 file with "upgrade
kodel". A running node of such a build would stay on the last registry it read and ignore what you change, so the
node writes the newest registry version it reads (`registry`) in its record, and `kodel project add|rm|serve`
refuse (`restart the node first: kodel daemon stop, then kodel daemon run`) when the registry has a `manager:` block
and a node that does not read version 2 runs **or its liveness cannot be checked** (no recorded identity, no process
table). `kodel daemon status` warns of such a node. Editing the file by hand is yours.

## Managers of the node

The node serves **conversations with a manager**: an agent without a terminal, a run or a worktree, driven over its
engine's own protocol (`worker: sdk`, see `docs/engines.md`), that reads the tasks and runs of every project of the
node and acts in each with the rights of the manager of that project. The window starts, reads and continues them:

```
GET  /v1/managers/engines          every engine kodel can run a manager on, ready or not (below)
GET  /v1/managers                  the conversations, finished ones too
POST /v1/managers                  {text, refs?: [{project, task}], engine?, model?, effort?}   start one
GET  /v1/managers/{id}             one conversation
GET  /v1/managers/{id}/events      server-sent events through every session of the conversation, id: <session>:<seq>
POST /v1/managers/{id}/send        {text, refs?}   a message; it continues a conversation that is over
POST /v1/managers/{id}/options     {model?, effort?}   from the next turn on; kept for a continuation when none runs
POST /v1/managers/{id}/interrupt   ends the turn that runs
POST /v1/managers/{id}/stop        ends the conversation's session
GET  /v1/node/manager              the person's settings of the conversations: {instructions, idle_stop_s, wake, ...}
POST /v1/node/manager              {instructions?, idle_stop_s?: number | null, wake?}   a key left out stays
GET  /v1/events                    also `event: managers` when the list changed
```

They are a paired device's only (a person's); an MCP token opens none of them. Errors are `no_manager_engine`,
`not_found`, `not_running` (`interrupt`, `stop`), `cannot_resume` (`send`), `bad_request`, `read_only`.

- **Rights.** In a project the manager may do what the manager server of that project may, by the keys of
  `decisions.agent` **as committed** (a key on only in the working copy gives nothing, a project whose config is not in git
  gives nothing): `manager_start_task` and `manager_stop_agent` need their key, `manager_exec` needs `exec`, and `force`
  the word of the person in the conversation. What no agent can do (`ack`, trust, `seal`, `task approve`, applying a pipeline proposal) is not
  there. One check reads the rights, at every call.
- **Sessions started by hand.** The manager sees and drives the sessions of the Worker mode (`kx-<wid>`, `docs/web.md`)
  of every project: `manager_sessions` lists them (the ones this conversation opened say `yours: true`) and
  `manager_session_log` reads what one said and did, the readable lines of its feed as the window shows them, redacted
  and marked `unverified`, with a cursor (`after`, `next`). Both always read. `manager_session_start` opens one on a task
  (the first message is the window's: `Work on task KEY: title` and the task's text) or on a text, with `engine` and
  `branch` (`own` or `same`) as the window offers them, and `manager_session_send` writes to a running one: both under
  `decisions.agent.start_task`. `manager_session_stop` stops one, its worktree and branch staying, under
  `decisions.agent.stop_agent`. Where the engine's block in the working copy is not the committed one, the window asks
  the person to confirm; a manager is refused there (`why: confirm`) and never confirms. A session a manager opened
  carries the conversation as its parent and `started: {by: agent, via: manager}`, a stop by it `via: manager`; the
  window lists it like any other.
- **Working copies.** The manager reads the files and the git of each project's main checkout and of the worktrees of
  its runs and sessions (`manager_workspaces`, `manager_files`, `manager_file_read`, `manager_file_search`,
  `manager_git_log`, `manager_git_diff`, `manager_git_show`), and runs the project's named commands as committed
  (`manager_run_command`); always served, every one with `project`. Paths stay inside the workspace and secret files are
  refused (`docs/mcp-roles.md`, "The workspace tools"). Each command leaves a line in `web/audit.log`.
- **A conversation** is one session or a chain of them, each continuing the one before; all carry one name
  `km-<n>` (`kodel agent ls` lists them under "manager sessions of the node"), and the window's `id` is the id of the
  first. A message to a conversation that is not running continues it with the same engine, after a stop, a death of
  its process, a restart of the machine or of the node; if the engine no longer has its conversation, a new one starts
  with a recap of what was said (the person's and the manager's words, at most 24 KiB, as quoted history). Two
  messages at once make one new session. If the engine cannot run now (the program is gone, no sign-in, no model for
  opencode), `send` says `no_manager_engine` and the history stays readable.
- **The engines.** `GET /v1/managers/engines` lists each engine kodel knows (claude, codex, opencode) as this node has
  it: `ready` (a conversation can start on it) or `why` not, whether its program is `installed`, its `version` and
  whether it is `signed_in` (`yes`, `no`, `unknown`), the `limits` of its subscription as a conversation on it said them
  last (the account's windows, shared by every session of it), and the `models` it lists, each with the `efforts` it takes and
  `default` on the one the engine starts with when it is given none. The models come from the newest `session.started`
  of a conversation on that engine, else from asking the engine itself without a turn (claude: its manager's program,
  with no server and no tool, answers `initialize` and is ended; no message is sent, no token spent). A list is kept a
  day, or until the program's version changes; a failed ask is not repeated within a minute. `default` marks the first
  ready engine, claude first: where a conversation starts when the window names none.
- **Engine, model and effort.** The engine is chosen when a conversation starts (`engine`), and so may be its model
  (`model`) and how hard it reasons (`effort`: `minimal`, `low`, `medium`, `high`, `xhigh` or `max`, as the model lists
  them); none: the engine's own default. The window keeps the last choice on the device. The model and the effort can
  be changed at any time (`/options`): a session that runs takes them from its next turn (claude: the `set_model`
  request of its protocol, with the models its `initialize` names, which the feed's `session.started` lists, and
  `apply_flag_settings` with `effortLevel` for the effort; the feed says `session.model`, `session.effort`), and a
  conversation that sleeps takes them when it is continued. A continuation keeps what the conversation ran with last.
  Only engines that declare `setModel` and `setEffort` can change them while they run (claude in this build).
- **The person's instructions.** Every new session of a conversation is told `manager.instructions` after kodel's rules,
  as the person's standing words (`<instructions>…</instructions>`): they say how to work, never give a right a project
  did not (the tools check the project's rights whatever a text says).
- **Asleep when idle.** A conversation frees its process after 15 minutes without a turn (`idle_stop_s` of the block
  changes it; `KODEL_SESSION_IDLE_STOP_S` in the node's environment wins over both, at least 60 s): its holder ends the session (`exited`, code 0, no stop record),
  and the next message continues it as above. A conversation is kept while an agent it started still works (a run that
  goes on or waits at a gate or a pause, a session in a turn), since only its holder would wake it. The window has no
  stop button; `POST /v1/managers/{id}/stop` stays for a client that wants one.
- **Wake-up.** Unless the person turned it off (`wake: false`), the holder of a conversation looks at the agents it
  started every 10 s and, when a gate waits or a run
  ended, or a session it opened by hand finished a turn and waits for a message (`session_waiting`) or ended
  (`session_ended`), gives the manager one fixed message (the kinds only, no text of the events or the session), at most
  once in 30 s and 20 in an hour, never during a turn, and writes a line to `web/audit.log`. Each turn end of a session
  is told once, a turn that ended between two looks too. A conversation that is not running is woken by nobody.
- **Notes of cards.** When the person decides a gate or a pause from a card a conversation showed (`via` on the
  decision call, `docs/web.md`), the node finds that conversation by the card's `ui.show` id and hands its holder a
  note built from its own record of the decision: the kind, the outcome, the project, the run, its task, the step, how
  many comments went to the run's agent and when, never a word of the page's. The holder gathers notes for 3 s (a row
  of decisions is one message) and tells them in kodel's words ("Kodel: from your card, the person approved …"): after
  the turn that runs, at the head of a person's message that waits, or as a turn of its own (origin `wake`) when the
  conversation is idle. A conversation that sleeps is not woken for it: the node keeps the notes and puts them first in
  the person's next message. The feed shows them as kodel's (`message.kodel`), never as the person's. The kept notes
  live in the node's memory: a node that restarts forgets them, and `manager_inbox` still says what changed.
- **Limits.** The engine is listed only when its closure is built and a real run of its scenario is recorded
  (`docs/engines.md`). `kodel daemon stop` leaves the conversations running and says how many. After a continuation the
  wake-up announces the state of the agents once more, instead of starting from the last turn of the earlier session.

## Autostart and the pause

Every registered project has its serve cycle (`docs/serve.md`): it resumes agents after your decisions, notes the gone
ones and finishes the sessions of runs that are over, whatever below says. Whether it also **starts** the project's
ready tasks on its own is the node's (TASK-ZDXQ):

1. **`autostart`** in the registry, on by default: the node's setting. Off, no project's task starts on its own.
2. **The pause of the node's queue**: every project's starts stop until a person resumes it.
3. **The pause of a project's queue**: that project's starts stop.

Which tasks start, and with which pipeline, are the rules of the project's `serve.start` (`docs/serve.md`); with no
rule written, a project with one pipeline starts its ready tasks with it, and one with several starts nothing until you
write the rules. `serve.enabled` of an older config is no longer read (the node says so once).

A person pauses and resumes a queue from any paired device, the desktop app and the web page included, here or on a
remote node (the Start/Stop at the head of the Queue column: the project's on its board, the node's on the board of
every project; `POST /v1/node/autostart` and `POST /v1/projects/<project>/autostart`, `docs/web.md`), or at the machine
with `kodel project pause|resume [<id>] [--node]`. An MCP token cannot, and no tool or key of `decisions.agent` lets
an agent. The pause records who (the device's name, `local` for the node's socket, `terminal` for the command) and
when; the node says it in its log and its audit:

```
etude: the queue is paused by laptop since 2026-12-05T10:02:00.000Z; nothing new starts here, the runs go on
```

A pause stops only **new starts**. Runs at work go on; a run at a gate resumes after your decision (its agent is
driven by the host, or resumed by the cycle); decisions and starts by hand from the page and the TUI work as always.
A resume of a project also lifts the node's own pause there after three dead workers in a row and what it gave up on
(`resumed_at`, so a pause and a resume between two looks still count).

Why a queue does not start what it holds is in `/v1/projects` (`autostart.why`, `docs/web.md`) and at the head of the
Queue column of the board: a pause with who and when, `autostart is off in the node's settings`, `no pipeline loads:
<file>: <reason>`, several pipelines and no rule, an environment that cannot start an agent, `limit reached: n of m
agents at work`. A task an agent wrote waits in the Backlog for the person's approval (`kodel task approve`, or Approve on its card in
the window).

Every time the node starts acting in a project on its own again (a project registered, a pause lifted, the setting
turned on) it says so: a line in its log and in the audit (`<state base>/web/audit.log`), an event to the page, and
`serving since <time>` in `kodel daemon status`:

```
etude: the node now starts tasks here on its own (autostart on, the queue not paused)
```

## `kodel daemon run`

```
$ kodel daemon run --mcp
kodel daemon
state base: /home/me/.kodel
build:      0.1.0+abc1234
Kodel web UI …
  http://127.0.0.1:4317
MCP (the node's manager): http://127.0.0.1:4317/v1/node/mcp · 1 token(s)
projects:   2 (etude, my-app)
```

Flags (they hold for every project; a running node keeps them until it is started again):

- `--host`, `--port` (default `127.0.0.1:4317`), `--url`: where the page listens and the address it is opened
  at from outside (`docs/web.md`);
- `--ask`: paired devices may ask questions about a run to a read-only copy of its Claude Code session;
- `--mcp`: MCP access on (the node's manager at `/v1/node/mcp` for clients with a token, `docs/web.md`) until the
  person switches it in the window (Settings → MCP access), which then decides;
- `--demo`: sample runs on the page; it reads and writes no registry and no record.

At a terminal it prints a new pairing code at every start. It refuses with 78 under `KODEL_ENGINE` and inside a
kodel agent session: an agent cannot start a node of its own.

Each project has its own cycle and its own set of objects. A project whose config cannot be read, whose folder
is gone, whose cycle fails or runs longer than 10 minutes is marked (`error`, `missing`) and left alone; the
others go on. A cycle that hangs is never run a second time beside itself. A change of a project's config
(outside its `serve` block) builds that project again within two cycles: its MCP sessions take no new call,
calls in hand finish, a new session gets the tools of the new config, and what the serve work keeps in memory
(attempts, give-ups, dead workers in a row) is carried over.

A project whose serve record another process holds (a `kodel serve` of an older build, another node under the
same state base) is shown with `error` and nothing is done in it until the record is free.

### Exit codes

| code | when | a service manager should |
| --- | --- | --- |
| 0 | `SIGTERM`, `SIGINT` or `SIGHUP`: the actions and calls in hand are finished (at most 10 minutes, then cut with an error), the event streams and MCP sessions close, the records are removed, the agents go on; a second signal ends it at once (130 for `SIGINT`, 143 otherwise) | stop |
| 75 | the kodel build on disk changed; it stops the same way as for a signal | start it again |
| 78 | what a restart does not fix: another node for this user and state base (`kodel daemon is already running (pid 4242, since …, http://127.0.0.1:4317)`), a registry it refuses, a node record that cannot be written, the port taken (the message names `--port`), `KODEL_ENGINE` set or inside a session | not start it again |

## Local sign-in: the node's unix socket

Besides its TCP address the node listens on a unix socket, `<state base>/run/node.sock`, for the desktop app and
other clients on the same machine (macOS and Linux; there is none on Windows and none with `--demo`). The state
base is the one `kodel daemon status` prints as `state base:` (`KODEL_STATE_DIR` changes it, `~/.kodel` by
default), so with the default it is `~/.kodel/run/node.sock`. A client connects to that path and speaks the API of
`docs/web.md` over it, with no cookie and no pairing. The sign-in is **on by default**: a node that is updated
listens there at its next start. There is no switch for it yet.

```
$ kodel daemon run
…
local sign-in: /home/me/.kodel/run/node.sock
```

- **What it opens.** Everything a paired device may do: read the runs, decide gates and pauses, cancel a run,
  create and start tasks (as the page's Start does, which needs no `kodel task approve`), comment, stop an agent,
  ask it and write to it. There is no path for devices or tokens, `POST /v1/pair` answers 404 on the socket, and
  the node's MCP endpoint (`/v1/node/mcp`) answers 401 on it, with `--mcp` or without, token or not. The page's `Origin`
  check does not apply (a client of the socket is no browser page); a write must still be JSON. Nothing changes at
  the TCP address: a request there is never local, whatever headers it carries.
- **Who is "the person".** Whoever can open the file. The folder `<state base>/run` must be a real directory of
  your user with mode 0700, and the socket is 0600; a folder that is not yours, or is open to others, is **not
  changed** and the sign-in is off, with the reason in the output of the node (`local sign-in is off: …`). The
  same holds for a path that is too long for a unix socket, a read-only disk, a socket of another process that
  answers, and a file in the way: the node goes on, TCP works, only the socket is missing. A leftover socket
  nobody listens on is replaced. `kodel daemon status` shows `local sign-in: <path>` when something answers
  there, and `local sign-in: off` when nothing does.
- **What is written down.** Every action over the socket is a line of the audit (`local approve …`,
  `local created task …`; a device's lines say `device <id> …`) and of the node's output. In the history of a run
  of format 2 the decision of a gate or a pause, a cancel, the origin of a start and the note on a stop say
  `local` (`decided_via`, `origin.via`, `stoppedVia`); a run of format 1 has no place for it, and only the audit
  has the line. The page and the terminal screen show such an action like a person's own: `local` is how to tell
  it from a device's. A start over the socket is a start nobody watches, like a start from the page: it takes only
  a pipeline that is committed.
- **One person to the node.** Two clients of the socket are the same device to the node: the check one made can
  be finished by the other. That is the price of having no pairing.
- **A bridge hands it over.** `socat`, `ssh -L`, a socket path shared into a container or a VM give whoever reaches
  the other end the rights of the person, with no sign-in at all. Do not forward this socket yourself. The one
  forward that is part of Kodel is the desktop app's own for a node it reaches through SSH (`docs/desktop.md`, "A
  node reached through SSH"), an accepted risk below.

`kodel daemon status` and `stop` are below.

## Connect GitHub

The node can sign in to GitHub once, so a clone from the window is a pick from your repositories, with no token to
copy. It is the OAuth **device flow** of Kodel's own GitHub OAuth app (registered by kodelai, client id
`Ov23liEXrPgNv90S0mcc`): every node signs in with it, each with its person's own account, and nothing has to be set.

An organization that wants its own app (one whose OAuth app policy does not allow Kodel's, say) registers one and gives
the node its client id:

1. On GitHub, open the organization's Settings → Developer settings → OAuth Apps → New OAuth App. Any name and
   homepage will do; the callback URL is not used (give the homepage).
2. In the app's settings tick **Enable Device Flow** and save. Without it GitHub refuses the sign-in, and the window
   says so.
3. Copy the app's **Client ID** (it is not a secret; the app needs no client secret for this flow) and give it to the
   node, either as `KODEL_GITHUB_CLIENT_ID` in the node's environment (on a server, the unit's `EnvironmentFile=`) or
   as `github.client_id` in `projects.yaml` (the registry, above). The environment wins over the registry, and the
   registry over Kodel's app; the node reads the registry's at the next call.

To sign in:

1. In the window press **Connect GitHub**: in the node's settings (the node in the left column), or in the
   **From GitHub** tab of the clone form, the first tab wherever the node can sign in. The window shows a code with a
   **Copy** button and a link to `github.com/login/device`; **Open GitHub** copies the code and opens the page, so you
   only paste it there and authorize the app. The node waits for GitHub and keeps the token; in the clone form the
   repositories then appear in place. When `KODEL_GITHUB_CLIENT_ID` is set to something that is not a client id, one
   line says why, and a clone by address still works.

What the node does with it:

- It asks for the scope `repo`: read and push to the repositories the account can reach, private ones included.
- The token is kept in `<state base>/secrets/node/github.json`, mode 0600, beside the projects' secrets and outside
  every repository and the history base. No answer of the API holds it, it is not in the audit, and the node redacts
  it, as a literal, from everything it writes, as it does a project's secret.
- When GitHub gives a token that expires (8 hours, with a refresh token good for 6 months without use: an OAuth app
  with expiring user tokens, as GitHub makes every new one from 2027), the node keeps the refresh token beside it and
  the client id it signed in with, and renews the pair itself, with no client secret (the device flow needs none),
  within 10 minutes of the end, the first time the token is wanted. Every process of the node renews under one lock
  beside the file, and the node redacts the new token at once. When GitHub refuses the renewal (the refresh token
  expired or was revoked), the token kept is used as it is and the call says GitHub refused it: connect GitHub again.
  A sign-in kept before the node did this has no refresh token: connect GitHub again once.
- The clone form lists the account's repositories (`GET /v1/node/github/repos`, through the node) and clones the one
  you pick over https with the token. The project then gets a `GITHUB_TOKEN` secret that is a **link** to the node's
  sign-in, given to its agents, so they can push and a plugin that reads the variable has it. A link, not a copy: it
  is read each time it is used, so after you sign in again the next agent and plugin process get the new token (an
  agent or plugin process already running keeps the one it started with). Project → Secrets shows it as the node's
  GitHub sign-in; a value typed there replaces the link for that project only.
- A plugin that declares `"credentials": ["github"]` in its manifest asks the node for the token with
  `host.credentials.get("github")` at each call, and gets the current one even in a process that is already running
  (`docs/plugins.md`, "Writing a plugin").
- **Disconnect GitHub** in the node's settings deletes the node's token; the links in projects then give nothing. To
  take the access away everywhere, also revoke the app on GitHub (Settings → Applications → Authorized OAuth Apps).
- A clone by address with a token of your own stays the way for every other host.

## Projects from the window

The desktop app adds a project without a terminal: it opens a folder (the system's folder chooser, or a path typed
in) or clones a repository into one, checks it and adds it. The calls of "Projects of this machine" (`docs/web.md`)
do it. They are open to the socket above and to every paired device, from anywhere (TASK-PSBC): the desktop app paired
with a node on a server adds, clones and sets up projects there as on this machine, and every call is audited with
where it came from.

- **Engines** (`GET /v1/engines`) lists claude, codex and opencode and says for each whether the node finds its
  program on the node's own `PATH`, with its version. Nothing is started but `<program> --version`, and the
  `engines` block of the project is not read.
- **Check** (`POST /v1/projects/check`) looks at a folder and writes nothing. It says whether the folder is in a git
  repository (and where it starts, when above the folder), whether kodel is set up there, whether the task tracker
  is on, which pipelines the folder has, whether it is registered, and what `add` would do. The window must show
  that before it adds.
- **Clone** (`POST /v1/projects/clone`) runs `git clone` of a network address into a new folder and registers
  nothing; the window then adds that folder. The folder is the node's **projects folder** and the repository's name
  (`~/Projects/<repo>` unless you change it in the node's settings in the window, which write `projects_folder` into
  the registry); you may type another, and `~` is the home folder of the node's machine. git asks for no password
  there: the clone needs access that git on the node's machine already has, a token given with the call, or the
  node's GitHub sign-in ("Connect GitHub", above). git gets the token for that clone only; the window then keeps
  it as the project's secret, named by the host (`GITHUB_TOKEN`, `GITLAB_TOKEN`, else `GIT_TOKEN`), for its agents
  to push with. An ssh address given with a token is cloned over https (`docs/web.md`).
- **Add** (`POST /v1/projects`) does what `kodel project add` does, and first the basic setup of a folder that is
  not ready. The folder must exist; the call never creates it. If it is not in a git repository the node runs
  `git init` (an empty repository, no commit; a folder inside a repository, even a parent one, is not given another).
  If it has no `.kodel/config.yaml` the node writes the basic config, the same lines `kodel init --yes` writes:
  `version`, `storage: home` with a new `project_id`, and the task tracker **off**. Nothing else: no `.mcp.json`, no
  skills, no hooks, no `.gitignore`, no commit. When `.kodel` already holds a history (runs, proposals, tasks,
  `sessions.jsonl`) and there is no config, the config is written with `storage` `project` (no `storage` and no
  `project_id` keys), so the history stays where it is and stays visible; that is the one difference from
  `kodel init --yes`. A config that exists is never replaced, and an `add` repeated changes nothing.
- **Refusals** come before anything is written: a path that is not an absolute, readable folder; the root of the file
  system, your home folder, the state base and everything inside it, and the inside of a `.git`; a `.kodel` or a
  `config.yaml` that is a link; a folder below the root of a project that is already set up (`not_project_root`
  names the root); git missing, unable to open the folder (a repository of another owner, a bare one) or hanging;
  a folder or an id that is registered already; two clones with one history (`same_history`). If the write
  went through and only the registry was busy, the same call again finishes the job.
- **The config is not committed by kodel.** Commit `.kodel/config.yaml` yourself: a worktree of a run reads the
  config committed there.
- **Remove** (`DELETE /v1/projects/<project>`) takes the project out of the registry as `kodel project rm` does, with no
  confirmation (the window asks you; the API answers one request). Files, `.git`, `.kodel` and the history stay;
  the agents that work go on.
- **Remove and delete the files** (`DELETE /v1/projects/<project>?files=1`, the box "Also delete the folder from the
  node's disk" in Project settings): the node also deletes the project's folder and the worktrees it made for the
  project's runs and sessions outside it, once it no longer serves the project. It refuses, and removes nothing, while
  an agent of the project is at work, and for a folder it never deletes: the root, your home folder or one above it,
  its state base, a link, a folder with no `.git`, or one that holds another registered project (`docs/web.md`,
  "Remove a project and its files"). What it deleted cannot be restored.
- **An add and a remove answer once the node is done.** `POST /v1/projects` and `DELETE /v1/projects/<project>`
  write the registry and make the node look at once, then wait, about 15 seconds at most, until it serves the project
  (`status: served`), cannot open it (`error`, with its reason) or no longer has it (`gone`); when the wait runs out
  they answer `opening` or `removing` and the node finishes on its own. A change of the settings does not wait: the
  node picks it up at its next look (5 seconds). `kodel project add` and `kodel project rm` at the terminal write the
  registry and do not wait either: a running node sees the change within 5 seconds, and the project's pages answer
  `404 unknown_project` until it has opened it.

## Host and executor

The node is two things in one process. The **host** keeps the projects, their history, their tasks and the queue, and
decides what starts. The **executor** is the machine that runs the agents: it says what it can run (`max_agents`, the
engines it finds) and runs what the host gives it. Today the executor lives in the node's own process, over the
launcher of each project (its holders, its terminal and sdk workers); later an executor may be another machine that
speaks one protocol with the host, shared with the runner of Kodel Server, and nothing that calls it changes then.

Everything that starts, stops or reaches an agent of a registered project goes through the executor: the serve cycle's
starts and resumes, `manager_start_task`, the Start of the page and of the desktop app, the sessions started by hand
(the Worker mode), a stop, the end of the session of a run that is over, an attach. It runs each one with the project's
launcher, says what it did to whoever watches it, and counts a start by hand in the host's queue at once.

The host shares the executor's places out by its queue (`docs/serve.md`, "The limits"): every served project reports at
its cycle what it has at work and what it wants; a project that no cycle reports for (an idle one) reports
what it has at work all the same, since its agents started by hand hold places. A start by hand takes a place and never
waits; `force` goes past a full executor. The node writes the load in its record at every look, so a start made apart
from the node (the TUI) counts what the node's projects have at work. A start from the TUI with no node running counts
its own project only.

### The host drives a background run (decision V13)

A run whose agent the node starts in the background is the host's to drive, one step at a time, so it goes on with
your laptop closed and no client attached. Every agent of a run the node's executor starts or resumes (the serve
cycle's, `manager_start_task`'s, the Start of the page and of the desktop app) is started for it, when the engine runs
as `worker: sdk`; a terminal or print agent drives its run itself as before, and so does an agent the TUI starts with
no node.

- The agent's first turn tells it to do the step `pipeline_next_step` gives it, hand it in and end its turn. Its
  server is started with `--host-drives` (`docs/mcp-roles.md`): `pipeline_complete_step` answers `next: {host_drives:
  {hint}}` in place of the next step (or of a `running` answer), so the turn ends at every step. A check that sends
  the same step back, a wait for you, a stop after the step and the end of the run are answered as always.
- At every look (5 seconds) the node reads each open run whose live agent it drives without serving it (as
  `manager_*` reads do) and, when a step is open for an agent and no worker of a fork holds it, gives the agent one
  turn: ``Kodel run <run>: your next step is "<step>" (attempt <n>). Call pipeline_next_step …``. The holder takes
  that turn only while no turn runs and no message of yours waits; else the node asks again at its next look. One
  attempt of a step is given at most twice (the second turn says the step is still open); after that the agent is
  left as it is, and the usual signs of a quiet agent (`docs/serve.md`) tell you.
- Nothing is given while the run waits for you (a gate, a pause, a change of its pipeline) or for the engine. After
  your decision the next look gives the next step: no watcher runs in the agent's holder (`kodel wait` is not
  started), and nothing is resumed for an agent that is alive. A run stopped after its step keeps its agent, idle;
  after `kodel resume` the node gives it the next step.
- When the run is over the node ends the agent's session, as the serve cycle does for one it started.
- The node does this in every registered project at every look, whether its queue is paused or not. The session record
  says which agent the host drives (`driver: "host"` in `agent.json`, `docs/session-formats.md`), so a node started
  again picks the drive up where it was; it counts the turns it gave afresh.

The node decides nothing about the run by driving it: it gives the step the engine says is open, the checks still
decide whether a step is done, and gates, pauses and stops stay yours.

## Settings of a project

`GET` and `POST /v1/projects/<project>/settings` read and change **your** settings of a project: where its tasks are
kept (`store`: `home` or `project`), their sources (`sources`) and the one a new task goes to (`default_create`) (`docs/tasks.md`, "Where tasks are
kept"), and the limits of its agents (`agents.max`, `agents.max_runs`, `agents.max_parallel`; `docs/serve.md`, "The
limits"). The node keeps them under its state base, in the folder of the project
(`<base>/projects/<project_id>/settings.yaml` or `<base>/checkouts/<key>/settings.yaml`), never in the repository: no
call edits a config you wrote, and a commit or an agent's edit of the project does not change them.

- **Checked before it is written.** The settings are read as the tracker reads them (a kind of source this node
  does not know, a block its adapter refuses, two sources with one prefix, is `settings_invalid` and nothing is written); the file is written through a temporary
  file and a rename, with mode 0600.
- **It moves no task.** After a change of `store` the tasks already kept in the other place stay there.
- **The node opens the project again** when the file changes (it watches it beside the config). An MCP server reads
  the settings when it starts: an agent sees a change after it connects again.

## `kodel daemon status` and `stop`

`kodel daemon status` reads the node's record and the registry: no login and no network. It says whether the
node runs (its pid, since when, its address), each project's state with its reason (`starts are blocked: …`
when a project's agents cannot start in the node's environment), since when the node acts in it, and
`no cycle finished since …` when the last cycle is older than 2 minutes. A project in `error` shows what went
wrong (the error's text, redacted) here only; the API and the page get fixed words. `--project <id>` adds what
`kodel serve --status` printed for that project: the limits, the start rules and the queues.

`kodel daemon status --json` prints the same reads as one JSON object, for a program (the desktop app's wizard, over
SSH). It does not even probe the socket: it names it.

```json
{
  "version": "0.1.0-beta.3",
  "state_base": "/home/me/.kodel",
  "running": true,
  "socket": "/home/me/.kodel/run/node.sock",
  "pid": 4242,
  "started": "2026-12-12T09:00:00.000Z",
  "build": "0.1.0-beta.3",
  "host": "100.101.102.103",
  "port": 4317,
  "url": "http://100.101.102.103:4317",
  "self_update": "alpha",
  "projects": [{ "id": "etude", "path": "/home/me/etude", "state": "active" }]
}
```

`version` is the kodel that answers, `build` the one the node runs. Without a live node `running` is `false` and the
node's fields are `null`; `socket` is `null` on Windows; `self_update` is the channel of `--self-update`, `null`
when the node does not update itself. A record or a registry that cannot be read adds `problem`, with why. It
does not go with `--project` (refused): the project's limits and queues are text only.

`kodel daemon stop` (a person's command) asks first, then sends `SIGTERM` to the process the record names,
only after it checked that it is that process, and waits up to 30 seconds:
`kodel daemon (pid 4242) is still finishing work and exits by itself; kodel daemon stop again ends it at once`.
On Windows it says to stop the node with Ctrl-C in its terminal, or through its service manager.

## The node's record

`<state base>/daemon/<uid>.json`, machine-local state like the serve record. It is rewritten after every cycle:

```json
{
  "v": 1,
  "pid": 4242,
  "identity": { "method": "ps-lstart", "value": "Tue Dec  1 10:00:00 2026" },
  "started": 1796112000000,
  "cycle_at": 1796112005000,
  "build": "0.1.0+abc1234",
  "state_base": "/home/me/.kodel",
  "listen": { "host": "127.0.0.1", "port": 4317 },
  "url": "http://127.0.0.1:4317",
  "mcp": true,
  "ask": false,
  "projects": [{ "id": "etude", "path": "/home/me/code/etude", "state": "active", "serving_since": 1796112001000, "working": 1 }],
  "agents": { "max_agents": 4, "working": 1 }
}
```

`agents` is the executor's load at the node's last look (its `max_agents`, and the agents at work over every project,
with the places handed out and not yet reported), and each project's `working` its own share; both optional.

A second node refuses while the recorded process is alive; one whose process is gone (or whose pid now names
another process) is taken over. The format has one codec (`pipeline-core/src/node/record.ts`; unknown optional
fields of a known `v` are ignored, a newer `v` is refused with "upgrade kodel") and a fixture in
`fixtures/daemon-formats/`. The node also writes the serve record of each project whose registry serve is on
(`docs/serve.md`), so the TUI, `manager_serve_status` and `kodel monitor` see who resumes there.

## Without a node

There is no web page, no MCP over HTTP, and nothing starts tasks or resumes a print agent after a gate on its
own. Everything else works as it did: the TUI (also `s` to start and resume), `kodel mcp` in your IDE, the
agents in their terminals (a live terminal agent goes on by itself after your decision), `gate`, `resume`,
`status`, `report`, `wait`, `monitor`, `task …`, `agent …` and the hooks.

## Running it as a service

What a unit needs:

- **Agents must outlive the node.** `KillMode=process` for systemd, `AbandonProcessGroup` for launchd.
- **78 means do not restart.** systemd: `RestartPreventExitStatus=78`. launchd restarts it anyway, at most every
  `ThrottleInterval` (60 s), with one log line each time.
- **The same state base** as your shell and the TUI (`KODEL_STATE_DIR`, else `~/.kodel` of the same user).
- **One environment for every project.** `PATH` with `kodel`, `git`, `node` and every engine a project starts
  (`claude`, `codex`, `opencode`), and what they need to be signed in. A project whose agents cannot start in
  the node's environment shows `starts are blocked: …` in `kodel daemon status`; three dead workers in a row
  pause its starts, as before.
- **A terminal worker needs the built kodel on Node** with `@lydell/node-pty`.
- **Linger** for a systemd user unit (`loginctl enable-linger $USER`).
- **Secrets** (`docs/plugins.md`, "Secrets"): a project's, set from the window (Project → Settings → Secrets) or
  with `kodel secret set`; or, for a plugin, the unit's environment, `EnvironmentFile=` with a file of mode 0600
  outside the state base and every repository. Nothing on the server needs touching by hand for a token.

systemd (Linux): `kodel daemon unit` prints one for this machine ([On a server](#on-a-server)), `--self-update
<channel>` included for a node that updates itself; `kodel daemon status --json` then says what runs, for a program
([`kodel daemon status`](#kodel-daemon-status-and-stop)). By hand it is

```ini
# ~/.config/systemd/user/kodel-daemon.service   (systemctl --user enable --now kodel-daemon; loginctl enable-linger $USER)
[Service]
ExecStart=/usr/bin/env kodel daemon run
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=10
RestartPreventExitStatus=78
KillMode=process
[Install]
WantedBy=default.target
```

launchd (macOS):

```xml
<!-- ~/Library/LaunchAgents/ai.kodel.daemon.plist   (launchctl bootstrap gui/$UID <file>) -->
<plist version="1.0"><dict>
  <key>Label</key><string>ai.kodel.daemon</string>
  <key>ProgramArguments</key><array><string>/usr/local/bin/kodel</string><string>daemon</string><string>run</string></array>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/local/bin:/usr/bin:/bin</string></dict>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>/Users/me/Library/Logs/kodel-daemon.log</string>
</dict></plist>
```

On Windows the node runs without agents: it serves the web UI, the API and MCP, and the status of each
project says `no agents run on Windows`.

## Updating the node

A node watches its own program file: a new kodel on disk (an `npm install -g`, a copy) stops it with 75 once the
calls in hand are done, its agents go on, and its service manager starts the new kodel, which picks the runs it
drives up where they were. A node started by the desktop app is updated with the app (`docs/desktop.md`).

A node on a server can also update itself when the person asks from a window. It is off unless its person starts it
with `--self-update <channel>` (`alpha`, `beta` or `stable`, npm's dist-tags `alpha`, `beta` and `latest`):

```ini
ExecStart=/usr/bin/env kodel daemon run --host 0.0.0.0 --self-update alpha
```

Only then does `GET /v1/node` carry `self_update`, and the window lists the node's section **Kodel** (Settings → the
node): what it runs, what the channel has, and "Update to …". The button calls `POST /v1/node/update` with the
version the window was shown; the node asks npm's registry again, refuses (`update_moved`) when the channel has moved
on, downloads `@kodel-ai/kodel` at that version from the registry's own address for it, checks it against the sha512
integrity npm gives, checks that the package is that package at that version, and writes `dist/kodel-hook.js`,
`dist/kodel-plugin-host.js` and then `dist/kodel.js` beside its own and renames them over them. Within the next look
(5 s) it stops with 75 as above. Nothing in the request chooses what is taken: no address, no package, no file.

What it needs:

- **A service manager that starts it again after 75** (the units above do). A node run by hand just stops.
- **A built kodel it can write**: the node runs `dist/kodel.js` of an install whose files its user owns (an
  `npm install -g` with a prefix in the home folder, or a copy). A node run from source, or from files it cannot
  write, says why in the section and offers nothing.
- **The same native module**: `@lydell/node-pty` stays the one installed; a release that changes it is installed
  with npm.

It is a person's call, like the node's settings (`docs/web.md`, "Projects of this machine"): every paired device and
the local socket may make it, it is written in the audit log (`<base>/web/audit.log`), and no agent tool offers it.
A channel the node was moved to may name an older release than the one it runs; the section then offers "Switch to
…".

## On a server

The desktop app can do this for a Linux server with systemd, over SSH, from "Add a node…" (`docs/desktop.md`,
"Installing a node over SSH"): Node in `~/.kodel-node`, kodel in `~/.kodel-npm`, the `systemd --user` unit, linger,
and the pairing. What follows is the same by hand.

A node on a Linux server runs tasks with your laptop closed: the serve work starts the approved tasks of each
project (its `autostart` is on by default), the agents work, and the desktop app (`docs/desktop.md`, "A remote node") or the web page
shows what waits for you. Nothing on the server needs a desktop session. As the user the node will run as (one
user for the node, its agents and their sign-ins):

1. **Install** Node 22.19 or newer, git and kodel, and the engines your projects use (`claude`, `codex`,
   `opencode`). Sign each one in on the server (`claude auth login`, ...): the node never signs in for you.
2. **Give git access** to the repositories: a deploy key or an SSH key in `~/.ssh` with its host in `known_hosts`, or
   a credential helper. The node asks for no password and accepts no host key: a prompt would wait forever.
3. **Add the projects**: clone each repository and `kodel project add` in it; its ready tasks start on their own
   (`kodel project pause` first if they should wait, or `autostart: false` in `projects.yaml` for a node whose starts
   are all by hand). The window cannot add a project on another machine; it says so.
4. **Check**: `kodel daemon check` says, a line each, whether the node can work on its own here, and what to do
   about each thing that stops it (below). It only reads; it exits 1 while something is marked `✗`.
5. **Run it as a service**: `kodel daemon unit` prints a systemd unit for this machine, with the absolute path of
   this kodel and a `PATH` that has git and the engines found here; it writes nothing.

   ```bash
   mkdir -p ~/.config/systemd/user
   kodel daemon unit --host 100.101.102.103 > ~/.config/systemd/user/kodel-daemon.service
   systemctl --user daemon-reload && systemctl --user enable --now kodel-daemon
   loginctl enable-linger $USER    # so it runs with nobody signed in
   ```

   `--host` is the address the node listens on: a Tailscale address (recommended), or `127.0.0.1` behind a TLS proxy
   with `--url https://...` (`docs/web.md`). `--port`, `--url`, `--ask`, `--mcp` and `--self-update <channel>`
   (`alpha`, `beta` or `stable`, checked as `kodel daemon run` checks it; [Updating the node](#updating-the-node)) go
   to `kodel daemon run` as they are. `--system [--user <name>]` prints a unit of the machine's systemd instead (`/etc/systemd/system`, run as that
   user). A `KODEL_STATE_DIR` set when you run it is kept in the unit. Run `kodel daemon unit` again after you
   install an engine elsewhere: the `PATH` is the one it found.
6. **Pair the desktop**: on the server, `kodel web pair` prints a code for five minutes (a terminal over SSH is
   enough); in the app, "Add a remote node…" with the address and the code. The app's "Node readiness" then shows the
   same check as `kodel daemon check`, from the laptop.

### The readiness check

`kodel daemon check` and `GET /v1/node/readiness` (every paired device, a remote one too: it only reads) run the
same probes as `kodel agent doctor`, for the whole node:

| Group | Line | `✗` when | What to do |
| --- | --- | --- | --- |
| This machine | Platform | Windows | run the node on Linux or macOS (WSL on Windows) |
| | git | not on the node's `PATH` | install git; put it on the unit's `PATH` |
| Engines | each engine | (`·` when not installed: not needed unless a project uses it) | install it on the node's `PATH` |
| | signed in | the engine says it is signed out | its login command, as the node's user |
| | an engine to start agents with | none is installed and signed in | install and sign one in |
| each project | the project opens | its folder or config cannot be read | `kodel daemon status` says why |
| | Git reaches origin | `git ls-remote origin` fails: no sign-in, host unreachable, no such repository, no answer in 15 s | a deploy key or credential helper; the address; the network |
| | the node can start an agent | the launcher's own check for a start nobody watches refuses | `kodel --root <project> agent doctor` names each thing |

`?` is what cannot be told from here and does not stop the node: an engine that does not say whether it is signed in,
a project with no `origin` (agents work, nothing is pushed), and the trust of the folder the worktrees are made in,
which only an agent in a terminal of its own asks about (`worker: terminal`; the node refuses to start one there
until you start the engine in the project once and accept). The words are kodel's: nothing a program printed is
passed on (a sign-in probe names an account; git's errors may hold an address with a credential), and an `https://`
address is shown without its user and password. The node runs one check at a time and keeps an answer ten seconds.

## Moving from `kodel serve` and `kodel web`

There is no compatibility layer (decision D-10): a unit that runs `kodel serve` or `kodel web` stops working
on the day of the upgrade, with 78 and the line that names the replacement. To move:

1. In each project the old unit served: `kodel project add` (the node starts its tasks on its own; `kodel project
   pause` where it should not).
2. Replace the per-project units with one unit that runs `kodel daemon run` (above), with the flags your
   `kodel web` unit had (`--ask`, `--mcp`, `--port`, `--url`).
3. Paired devices and tokens stay valid; they now reach every registered project. Bookmarks of the page keep
   working; the page moved from `/api/*` to `/v1/*` with the server.

| Before | Now |
| --- | --- |
| `kodel serve` | `kodel project add`, then `kodel daemon run` |
| `kodel serve --status` | `kodel daemon status --project <id>` |
| `kodel web [--ask] [--mcp] [--port N]` | `kodel daemon run [--ask] [--mcp] [--port N]` |
| `kodel web --demo` | `kodel daemon run --demo` |
| `/mcp` of `kodel web --mcp` | `/v1/node/mcp`, one for every project |
| restart `kodel serve` to lift a pause | `kodel project resume` (or Start on the board) |

What else changed: a change of a project's config no longer stops the process (only that project is built
again); MCP over HTTP never shows a decision dialog; the texts of the TUI, the commands and the tools say
`kodel daemon` where they said `kodel serve`.

## Limits

- **One process and one environment for every project.** A crash of the node stops the page, the API, MCP and
  the serve work of every project at once (the agents go on); a new build on disk stops it with 75, so a node
  started by hand is not started again by anyone.
- **Devices, tokens, `--ask` and `--mcp` hold for every project** (decision D-14). A paired device can decide,
  start tasks and message the agents of every registered project. Binding them to projects is later work.
- **One node per user and state base.** A node under another `KODEL_STATE_DIR` reads another registry;
  `kodel project add` names the state base it writes and says whether a node runs for it.
- **Port 4317 is one per machine**, and a loopback address is seen by every local user, as before.
- **On Windows** the node starts no agents, and a record left by a node that died is taken over only when its
  pid is not alive (there is no process identity there); the refusal names the file to remove.

## Accepted risks

- **Any process of your OS user that opens `node.sock` acts with your rights** (the local sign-in, accepted). A
  background agent and its commands run in the node's sandbox (`docs/sandbox.md`), which closes the state base and the
  socket with it, unless the person set `executor.sandbox.mode: none`; what follows holds for every process outside it
  (an agent in your IDE, a manager session).
  Approving a gate, resuming a pause, cancelling a run, creating and starting a task without `kodel task approve`,
  writing to another agent: all of it is open to a program that runs as you, **an agent with a shell included**,
  though Principle 6 keeps those decisions out of the agent's tools. The page and the terminal screen show such an
  action like yours; it can be told apart in the audit, and by `local` in the history of a run of format 2. What
  stands against it: the socket and its folder are yours alone (0700, 0600), the instructions of the MCP server and
  `AGENTS.md` forbid an agent to touch it, and the deny lists of a background agent (claude, opencode) refuse a
  command that names `node.sock`. That stops a plain `curl --unix-socket`, not a script that builds the path, and
  codex has no deny list; it is not a wall. It is the same kind of risk as the registry above, and it is chosen for
  the desktop app: the app has no pairing to wait for. Principle 6 is unchanged for everything that comes over
  the network.
- **A node reached through SSH from the desktop app is the person to any process of their user on the Mac**
  (TASK-NSHZ, accepted). For such a node the app keeps `ssh -N -L <local>:<the node's socket>` running from its start
  to its end, so the node's `node.sock` on the server is a unix socket on this computer too:
  `<temp>/kodel-desktop-<uid>/s/<8 hex>/node.sock`. A process of the person's user here that opens it acts on the
  server with the person's rights, with no sign-in, as one on the server that opens `node.sock` there; what comes
  over it is marked `local` in the server's audit and in the history of its runs, like the person's own actions there.
  What stands against it: the socket's folders are the person's alone (0700); it lives only while the app runs (the
  app keeps it open while its windows are hidden in the tray); it is named `node.sock`, which the deny lists of a
  background agent refuse; the sandbox of the agents closes every unix socket; `AGENTS.md` forbids an agent to touch
  it; and the way in is the person's SSH key, so taking the key off the server ends it. It is chosen over a node that
  listens on a network: no port is open on the server, nothing to pair, nothing to protect with TLS or a VPN.
- **Anything that can write the registry can turn the node's work on** (Q-11, accepted as A; wider since
  TASK-ZDXQ). The registry and the config are plain files. The deny rule of background workers keeps them from editing
  the state base with their edit tools, not through a shell, and an agent in your IDE has no such rule. An agent
  with a shell can add an entry, take a pause out or write `autostart: true`, and since `autostart` is on by default a
  running node starts the ready tasks of a registered project within seconds, by the `serve.start` rules of its config
  (which the agent can also write, uncommitted). The node cannot tell who wrote the file. What stands against it: a
  task an agent made or changed waits for `kodel task approve` unless a rule says `approval: any`, the commands are a
  person's, the instructions of the MCP server and `AGENTS.md` forbid it, the limits of the host hold the count, and
  every turn-on and every pause or resume is announced where you see it (log, audit, page, `kodel daemon status`) —
  you learn of it at once, but after the fact. `autostart: false` keeps every start a person's.
- **The socket now also writes in your folders and your config.** Beyond the decisions above, any process of your
  OS user that opens `node.sock`, **an agent in a sandbox that can reach the socket included**, can have the node
  (which runs outside any sandbox) create a `.git` and a `.kodel/config.yaml` in any folder, register that folder
  (whose ready tasks then start on their own), pause or resume a queue, and change where the tasks of a registered project are kept and the
  adapter that keeps them (above). That is wider than the first risk, and it is accepted for the same reason: the
  desktop app has no pairing to wait for. What stands against it: the same as above (the socket is yours alone, the instructions and `AGENTS.md`
  forbid it, the deny lists refuse a command that names the socket), the audit line of every call (the path is
  not in it), the approval an agent's task waits for, and that the settings hold nothing but where the tasks are
  kept and their sources. Closing the settings on the socket is a separate decision of yours.
- The other risks of the serve work are the ones of `docs/serve.md`.
