# `kodel daemon`: one node for all your projects

`kodel daemon` is one process per user and state base (TASK-JEGN). It serves every project in its registry
from one address:

- the **serve work** of each project whose serve is on (`docs/serve.md`): it starts matching tasks in background
  agents, resumes them after your decisions, notes the ones that are gone and finishes the sessions of runs
  that are over;
- the **web UI** (`docs/web.md`): one page with a project switcher and one list of what waits for you across
  projects;
- the **API** `/v1` the page uses (the shape a future Kodel Server keeps);
- with `--mcp`, the **manager's MCP tools** over HTTP, one endpoint per project (`docs/mcp-roles.md`).

It replaces `kodel serve` and `kodel web`, which ran one per checkout. Those two commands start nothing now:
they say what to run instead and exit with 78 (see [Moving from kodel serve and kodel web](#moving-from-kodel-serve-and-kodel-web)).
`kodel web pair|devices|revoke|token` are unchanged.

## The registry

The node reads only its registry, `projects.yaml` in the state base (`KODEL_STATE_DIR`, else `~/.kodel`). It is
a file of yours with a strict schema; the commands below rewrite it whole (comments are not kept):

```yaml
version: 1
projects:
  - id: etude                  # [a-z0-9][a-z0-9-]{0,39}; by default the folder's name in lower case
    path: /home/me/code/etude  # the real path of the main checkout; one entry per checkout
    serve: false               # optional; written by kodel project serve on|off and project add --serve
    serve_on_at: 1796112001000 # written with serve: true; a new value is a turn-off and on again
```

| Command | What it does |
| --- | --- |
| `kodel project add [--id <id>] [--serve]` | registers the project of this folder; says how many paired devices and tokens can now reach it, and whether a node runs for this state base |
| `kodel project serve on\|off [<id>]` | lets the node start and resume agents in a project (this one by default), or stops it; on asks first |
| `kodel project rm [<id>]` | takes a project out: the node does nothing more there; its agents go on |
| `kodel project ls` | lists the projects |

`add`, `rm` and `serve` are a person's commands: they refuse under `KODEL_ENGINE`, inside a kodel agent session
and without a terminal. One checkout cannot be added twice (also through a symlink or another case spelling),
and two clones that keep their history in one place (`storage: home` with one `project_id`) cannot both be
added. A running node picks a change up at its next cycle (5 seconds). A file it refuses (an unknown
`version` or key, a bad value) leaves a running node on the last one it read, and a node started with it
refuses with 78; the message names the key.

### The `manager:` block

An optional block says which model each engine uses for a manager conversation (below). A file with it is
`version: 2`; one without stays `version: 1`, and `kodel project add|rm|serve` never raise the version and keep the block
word for word (a wrong one too: it is yours):

```yaml
version: 2
manager:
  engines:
    claude:   { model: opus }                          # optional; the engine's own default without it
    opencode: { model: anthropic/claude-sonnet-5-5 }   # opencode needs it
projects:
  - { id: etude, path: /home/me/code/etude }
```

A mistake inside the block (an unknown key, a model that is not `[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}`, the block
under `version: 1`) switches only the managers off: the projects go on, and the reason is in `kodel daemon status`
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
GET  /v1/managers/engines          the engines a conversation can be started with: [{name, default?}]
GET  /v1/managers                  the conversations, finished ones too
POST /v1/managers                  {text, refs?: [{project, task}], engine?}   start one
GET  /v1/managers/{id}             one conversation
GET  /v1/managers/{id}/events      server-sent events through every session of the conversation, id: <session>:<seq>
POST /v1/managers/{id}/send        {text, refs?}   a message; it continues a conversation that is over
POST /v1/managers/{id}/interrupt   ends the turn that runs
POST /v1/managers/{id}/stop        ends the conversation's session
GET  /v1/events                    also `event: managers` when the list changed
```

They are a paired device's only (a person's); an MCP token opens none of them. Errors are `no_manager_engine`,
`not_found`, `not_running` (`interrupt`, `stop`), `cannot_resume` (`send`), `bad_request`, `read_only`.

- **Rights.** In a project the manager may do what the manager server of that project may, by the keys of
  `decisions.agent` **as committed** (a key on only in the working copy gives nothing, a project whose config is not in git
  gives nothing): `manager_start_task` and `manager_stop_agent` need their key, and `force` the word of the person in
  the conversation. What no agent can do (`ack`, trust, `seal`, `task approve`, applying a pipeline proposal) is not
  there. One check reads the rights, at every call.
- **A conversation** is one session or a chain of them, each continuing the one before; all carry one name
  `km-<n>` (`kodel agent ls` lists them under "manager sessions of the node"), and the window's `id` is the id of the
  first. A message to a conversation that is not running continues it with the same engine, after a stop, a death of
  its process, a restart of the machine or of the node; if the engine no longer has its conversation, a new one starts
  with a recap of what was said (the person's and the manager's words, at most 24 KiB, as quoted history). Two
  messages at once make one new session. If the engine cannot run now (the program is gone, no sign-in, no model for
  opencode), `send` says `no_manager_engine` and the history stays readable.
- **Wake-up.** The holder of a conversation looks at the agents it started every 10 s and, when a gate waits or a run
  ended, gives the manager one fixed message (no text of the events), at most once in 30 s and 20 in an hour, never
  during a turn, and writes a line to `web/audit.log`. A conversation that is not running is woken by nobody.
- **Limits.** The engine is listed only when its closure is built and a real run of its scenario is recorded
  (`docs/engines.md`). `kodel daemon stop` leaves the conversations running and says how many. After a continuation the
  wake-up announces the state of the agents once more, instead of starting from the last turn of the earlier session.

## Two switches

The node starts and resumes agents in a project only when **both** are on:

1. `serve` of the project in the registry: yours, off for a new project; `kodel project serve on` turns it on;
2. `serve.enabled` in the project's config (`docs/serve.md`): the project's rules, off by default.

| registry `serve` | `serve.enabled` | the node in this project |
| --- | --- | --- |
| off | any | `off`: no cycle and no serve record; the TUI works as with no daemon |
| on | not `true` | `idle`: the record says so; nothing is started or resumed |
| on | `true` | `active`: starts and resumes by the rules of the `serve` block |

Turning either off on a running node stops its actions from the next cycle; the agents go on. Decisions and
starts by hand from the page work in every registered project, whatever the switches say.

Every time the node starts acting in a project (a registry entry appears or is switched on, by a command or by
an edit of the file, or `serve.enabled` becomes `true`) it says so: a line in its log and in the audit
(`<state base>/web/audit.log`), an event to the page, and `serving since <time>` in `kodel daemon status`:

```
etude: the node now starts and resumes agents here (registry serve on, serve.enabled true)
```

`kodel project serve off`, then `on`, also lifts a pause of one project's starts (three dead workers in a
row) and the give-ups it keeps in memory, without stopping the node; `on` writes `serve_on_at`, so the node
sees it even when both commands ran between two of its looks.

## `kodel daemon run`

```
$ kodel daemon run --mcp
kodel daemon
state base: /home/me/.kodel
build:      0.1.0+abc1234
Kodel web UI …
  http://127.0.0.1:4317
MCP (manager tools): http://127.0.0.1:4317/v1/projects/<id>/mcp for every project · 1 token(s)
projects:   2 (etude, my-app)
```

Flags (they hold for every project; a running node keeps them until it is started again):

- `--host`, `--port` (default `127.0.0.1:4317`), `--url`: where the page listens and the address it is opened
  at from outside (`docs/web.md`);
- `--ask`: paired devices may ask questions about a run to a read-only copy of its Claude Code session;
- `--mcp`: the manager's tools at `/v1/projects/<id>/mcp` (and `/mcp` while one project is registered) for
  clients with a token (`kodel web token add`); off without it;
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

## `kodel daemon status` and `stop`

`kodel daemon status` reads the node's record and the registry: no login and no network. It says whether the
node runs (its pid, since when, its address), each project's state with its reason (`starts are blocked: …`
when a project's agents cannot start in the node's environment), since when the node acts in it, and
`no cycle finished since …` when the last cycle is older than 2 minutes. A project in `error` shows what went
wrong (the error's text, redacted) here only; the API and the page get fixed words. `--project <id>` adds what
`kodel serve --status` printed for that project: the limits, the start rules and the queues.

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
  "projects": [{ "id": "etude", "path": "/home/me/code/etude", "state": "active", "serving_since": 1796112001000 }]
}
```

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

systemd (Linux):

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

## Moving from `kodel serve` and `kodel web`

There is no compatibility layer (decision D-10): a unit that runs `kodel serve` or `kodel web` stops working
on the day of the upgrade, with 78 and the line that names the replacement. To move:

1. In each project the old unit served: `kodel project add`, then `kodel project serve on` where `kodel serve`
   ran (and the config has `serve.enabled: true`).
2. Replace the per-project units with one unit that runs `kodel daemon run` (above), with the flags your
   `kodel web` unit had (`--ask`, `--mcp`, `--port`, `--url`).
3. Paired devices and tokens stay valid; they now reach every registered project. Bookmarks of the page keep
   working; the page moved from `/api/*` to `/v1/*` with the server.

| Before | Now |
| --- | --- |
| `kodel serve` | `kodel project add` + `kodel project serve on`, then `kodel daemon run` |
| `kodel serve --status` | `kodel daemon status --project <id>` |
| `kodel web [--ask] [--mcp] [--port N]` | `kodel daemon run [--ask] [--mcp] [--port N]` |
| `kodel web --demo` | `kodel daemon run --demo` |
| `/mcp` of `kodel web --mcp` | `/v1/projects/<id>/mcp` (`/mcp` while one project is registered) |
| restart `kodel serve` to lift a pause | `kodel project serve off`, then `on` |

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

- **Anything that can write the registry or a config can turn the node's work on** (Q-11, accepted as A). The
  registry and the config are plain files. The deny rule of background workers keeps them from editing the
  state base with their edit tools, not through a shell, and an agent in your IDE has no such rule. An agent
  with a shell can add an entry with `serve: true`, or set `serve.enabled: true` (even uncommitted), and a running
  node acts there within seconds; before, it also had to start `kodel serve`. The node cannot tell who wrote
  the file. What stands against it: both switches are off for a new project, the commands are a person's, the
  instructions of the MCP server and `AGENTS.md` forbid it, and every turn-on is announced where you see it (log,
  audit, page, `kodel daemon status`) — you learn of it at once, but after the fact.
- The other risks of the serve work are the ones of `docs/serve.md`.
