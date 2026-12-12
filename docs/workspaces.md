# Workspaces

A **workspace** is one folder the node prepared for work: today the git worktree of a run (`kodel/<run>`) or of a
session started by hand (`kodel/<wid>`). The word and the fields are Kodel Server's (`WorkspaceView`), so the two
answer the same questions the same way.

## Where the folders are

A workspace's folder lies outside the project's checkout, in the node's folder of workspaces, one folder per project:
`kodel-workspaces/<project>/<run or session id>` beside the state base (`~/kodel-workspaces` for `~/.kodel`).
`<project>` is the project's id on the node, else the checkout's folder name and a hash of its path. Never inside
the state base, which every sandbox closes. The person moves the whole folder with `executor.workspaces_dir` of the
registry (`~/…` or absolute), and a project keeps them in a folder of its own with `worktree.dir` of its config
(relative to the repository, as `.kodel/worktrees` was the default before). The hook, the CLI and the history find the
project from a workspace through git, whatever folder it is in.

## Several repositories: clones

A project made of several repositories gets a workspace of clones (`isolation: "clone"`): one clone of its own per
repository, `<workspace>/<name>/`, on the run's branch from the repository's base. The node keeps a mirror of each
repository in `<state base>/repos/<project>/<name>.git`, which no sandbox opens, and only fetches into it and clones out
of it, with git hardened:
- no system or global configuration (`GIT_CONFIG_NOSYSTEM`, `GIT_CONFIG_GLOBAL=/dev/null`);
- no hooks and no templates;
- no `ext::` transport, no submodules, no LFS smudge, no password prompt;
- a timeout.

The files are checked out in the workspace's sandbox, never by the node. A clone has its own objects (no hard links, no
alternates) and names no remote, so nothing an agent does in one workspace reaches another or the mirror. Its `config`,
`hooks`, `info` and `objects/info` are made by the node and kept read-only to the sandbox, because the node later runs
git there. A `.git` that is not the record's folder refuses the start. Removing such a workspace takes its clones away,
with their commits that were never published.

The changes of such a workspace are those of every clone, each path with its repository's folder (`api/server.ts`): the
list of changes, the diff of a file, the patch kept at the end of a run and at each hand-in, and the `diff` check all
read them so. A snapshot of the workspace is the map of the tree of each clone; the engine keeps the sha256 of the map
as its id, and the node keeps the map next to the workspace's record, so an id written into a run's files by an agent
is only ever a key into the node's own maps.

### Keeping the checkout up to date

A project of one repository on the node can have its checkout kept up to date with `origin` (`sync` of its settings,
Settings → Repositories, "Keep up to date with origin"): at most every `interval_s` seconds (60 by default, from 10 to
86400) the node fetches the project's main branch and, when the checkout is on that branch with no change of its own to
a tracked file and its history is behind `origin`'s, moves it forward (`git merge --ff-only`), with no hook and no
password prompt. It never switches a branch, overwrites a change or rewrites history: a checkout on another branch, with
changes, or with commits `origin` has not is left as it is, and the node's log says why, once, in kodel's words (git's
own may hold an address with a credential). Each move is said too. What the checkout holds then is current: its
pipelines in `.kodel/pipelines`, the files a manager reads, the base of a session.

It is on for a project whose checkout the node cloned (`POST /v1/projects/clone`, then the add of that folder) and off
for a folder that was there: that one is the person's to pull. A run starts from its main branch as `origin` has it
either way (above). A project of several repositories works in clones made fresh from the node's mirrors and has no
checkout to keep.

### The repositories of a project

A project's repositories are its catalog, in its settings on the node (`project.repositories`): the checkout it was
added from, and the ones a person adds with `kodel project repo add <name> <url> [--branch <branch>]` (a person's
command; `kodel project repo rm <name>` takes one out, the checkout stays; `kodel project repo ls` lists them). A
project with more than one repository works in clones: each new run and each session started by hand in a folder of
its own gets a workspace of clones of all of them, works from the workspace's folder, and is told where each
repository is and to commit in each one it changes. A later run of a task works in the task's workspace of clones,
and a session started in a run's folder shares it, as with worktrees. A project of one repository keeps its worktrees.

The branch work starts from is each repository's `default_branch` in the catalog: taken from `origin`'s own main
branch when the project is added, and the person's to change in Settings → Repositories ("Work starts from"), or with
`repositories` of `POST /v1/projects/<project>/settings`.

A new worktree of a project of one repository on the node starts from its main branch (the catalog's `default_branch`) as
`origin` has it, not from what the checkout holds: the node first fetches that branch into the checkout's
`refs/remotes/origin/<branch>`, with no hook and no password prompt, and the person never has to pull for a run to
see the newest code. When `origin` cannot be reached the worktree starts from that branch as it was last fetched, and
from the checkout's `HEAD` when it was never fetched; the note of the run's folder says which, in kodel's words (git's
own may hold an address with a credential). A checkout no node serves starts from its `HEAD`, as before. The branch the
run is based on is kept with the run and fills `{{run.base_branch}}` in the pipeline's prompts and commands (the
branch of the checkout where no node names one), so a pipeline opens its pull request into it without naming a
branch.

A repository added with `--lazy` is not cloned when a workspace is made: it is added to a workspace that needs it,
with `kodel workspace add-repo <workspace> <name> [--branch <branch>]` (a person's command), as is a repository the
catalog gained after the workspace was made. The node clones it into a folder of its own beside the workspace, which
no sandbox opens, and moves it to `<workspace>/<name>` only when nothing is there in any form (a link, a file, an
empty folder): what is there is left as it is and the addition refused. The clone is on the workspace's branch, from
the catalog's branch or `--branch`; a failure leaves no folder and no entry in the record.

The run's agent asks for one with `workspace_add_repo {run_id, name, base_branch?}`. Who adds it is the catalog's
`add` of the repository (`kodel project repo add --add ask|agent`): with `ask`, the default, the answer only names the
person's command (`kodel workspace add-repo <workspace> <name>`) for the agent to tell them; with `agent` the node adds
it at once and the run's journal keeps a `repo_added` event (`by: agent`, the name, the branch asked for, the commit it
started at). With `ask` the journal keeps a `repo_requested` event (once per name), and the inbox lists it as
`repo_request` with the person's command until the repository is in the workspace or the run ends (`docs/mcp-roles.md`). Only a repository of the catalog can be added, at most 8 per run, and the name and the branch are checked
before they reach git or the command a person is told. A repository in the catalog is one the agent may read: it can
take what it reads out over the network, so a repository the agents must not read stays out of the catalog.

In the sandbox of a workspace of clones the workspace's own folder is read only, and each clone of its record is
written (its trusted git folders still read only, see `docs/sandbox.md`). Nothing can be planted where a repository
will be added, and a sandbox started before an addition reads the new clone without writing it: a session started
after it writes it. `post_setup` runs there too, so a command of a template that writes at the root of such a
workspace fails; it works in a clone's folder.

The project's settings have a **Repositories** section: one card per repository (the checkout first, which stays), and a
form to add one. The form asks for the address, fills the name from it and starts the work from `main` unless told
otherwise. Each card but the checkout's, and the form, say when the repository is cloned (when a workspace is made, or
only when it is needed: `lazy`) and who adds it to a workspace that lacks it (you, or the run's agent: `add`); a choice
on a card takes effect at once, for workspaces made after it. Taking one out asks first; its clones in workspaces that
exist stay. The routes are `GET`/`POST /v1/projects/{id}/repositories`, `POST` and `DELETE
/v1/projects/{id}/repositories/{name}`, a person's calls, audited (`docs/web.md`).

A manager's place of a workspace of clones lists every repository, each with its branch, its head and its changes not
committed. Its files are read by folder; the git tools (`manager_git_log`, `manager_git_diff`, `manager_git_show`) take
`repo`, the name of one repository, and refuse to read without it. There `against: base` compares with the commit that
clone started at.

When a run in a workspace of clones ends, its `run_finished` record keeps `head` as a gate shows it (the id of the map
of the heads) and, under `repos`, the `head`, the `commits` and `commits_truncated` of each repository.

### Publishing

A `pr` step of a run in a workspace of clones opens a pull request in each repository that has commits past its base,
and leaves the others alone. The node takes the run's branch out of each clone into its own mirror as data, with git
hardened, and pushes from the mirror to the repository's address in the catalog, with its own sign-in: nothing of the
clone the agent wrote (its hooks, its config) takes part in the push. The answer lists the pull requests (`prs`, each
with its `repo`) and the repositories skipped; a pull request that does not merge makes the step `conflicts`. A `ci` or
`ci` step pushes each repository with commits from the mirror and waits for its checks; the step's outcome is the
worst of them, and the answer lists each (`repos`).

The head of such a run is the map of each clone's `HEAD`. What a gate shows and a person approves is the id of that map
(the sha256 of it, 64 hex digits where a run of one repository has a 40-digit commit), and the node keeps the map next to
the workspace's record. A `merge` step reads the map of the approved id and checks every pull request first: when one
of them is not at the approved commit, nothing is merged (`changed_after_approval`). Then it merges each at exactly that
commit; one that the code host refuses stops the step and says which were merged before it.

## The node's record

When the node makes the folder it writes a record of it, `<state base>/workspaces/<id>.json` (the id is a UUID):

| Field | What it is |
|---|---|
| `project` | The project's checkout the folder belongs to |
| `path` | The folder |
| `status` | `preparing`, `ready`, `failed`, `deleting` or `deleted` |
| `isolation` | `worktree`: a git worktree of the project's checkout |
| `owner`, `users` | The run or session the folder was made for, and everyone who works or worked there (a session started in a run's worktree, a run started from a session's folder) |
| `task` | The task the folder was made for, when there is one |
| `repos` | Each repository of the folder: `clone_path` (`.` for one), the `branch` the node made, the `base_commit`, and git's own folders of the worktree (`gitdir`, `common_dir`) |
| `created_at`, `last_activity_at` | When it was made and last changed |

The state base is closed to every sandbox (`docs/sandbox.md`), so an agent never writes a record; the node changes one
under a lock of its own. Everything the node later asks about the folder is answered from the record, never from the
files in the folder, which an agent writes: what a sandbox opens of git comes from it (`docs/sandbox.md`). A record of
another format is not read (a workspace made before records goes by the folder's own checks).

A folder that is taken away after a start that did not complete keeps its record, marked `deleted`.

## Templates

A **workspace template** says what a new workspace of a project is prepared with. It is the person's file
`<state base>/projects/<id>/workspace-templates/<slug>.yaml`. Only a project of the node has templates: the file lies
under the state base, which no sandbox opens, so no agent writes one. The same file in a checkout's `.kodel` is never
read.

```yaml
version: 1
slug: mobile            # the file's name
name: Mobile
post_setup:             # run in order in the new workspace; the first failure stops them
  - bun install --frozen-lockfile
select:                 # which tasks take it
  labels: [mobile]      # any one of them on the task (case ignored)
  types: [bug]          # and the task's type is one of them
  pipelines: [feature]  # and the run's pipeline is one of them
  priority: 10          # the highest of the matching ones wins
```

The template of a new run's workspace is chosen at the start, by the task's labels and type and the run's pipeline.
- The matching template with the highest `priority` wins.
- Two matches with the same priority refuse the start (`TEMPLATE_AMBIGUOUS`): the person orders them.
- When none matches, the template `default` is used, if the project has one.
- A project without templates works as before.

### The node's layer

The image and the resources are the node's, as on Kodel Server the runner's operator sets them. They live in the
registry, by the template's slug:

```yaml
executor:
  sandbox:
    mode: docker
    docker: { image: kodel/agent:1, memory: 8g }
    workspace_paths: [~/caches]              # where a template may open folders of its own
    templates:
      mobile:
        docker: { image: kodel/agent-mobile:1, memory: 4g, cpus: 2 }
        write_paths: [~/caches/gradle]
```

A template's layer only ever narrows the node's sandbox. A registry whose layer would widen it is refused as a whole:
- a mode weaker than the node's;
- more memory, CPUs or processes than the node's;
- a folder outside `workspace_paths`;
- a docker key other than `image`, `memory`, `pids` and `cpus`.

The layer is pinned on the workspace's record when the folder is made. A later edit of the template does not change a
workspace that exists. A node tightened afterwards so that the pinned layer no longer narrows it refuses the next
start in that workspace rather than widen it. Every start in a workspace takes its sandbox this way: the session's
engine, the run's commands and checks, a manager's commands.

### post_setup

`post_setup` runs in the new workspace, in its sandbox:
- the environment holds only `PATH` and `LANG`;
- each command may run up to 30 minutes, and the first failure stops them;
- the workspace is `preparing` until they pass.

A failure leaves the record `failed`, with the end of the output (redacted, the command too), takes the folder away
and refuses the start (`WORKSPACE_SETUP_FAILED`, the workspace's id in `details.workspace`). Only the template file
names commands: neither a pipeline nor a start can add one.

## Where a run works

A run of a task works in the task's workspace when one is free, as on Kodel Server (`per_task`). A workspace is free
when the node made it for the task, it is `ready`, git still lists it, and no run that has not ended works there;
people's sessions may work beside a run. The run goes on with the workspace's branch, and its record gets the run as
a user. When none is free, a new workspace is made.

What decides, from the strongest:
1. **The start**: `workspace` of `pipeline_start`, `task` (the task's workspace when free) or `new` (one of its own).
   An agent passes it only when the person asks.
2. **The template**: `workspace: per_task` (the default) or `per_run` (always a new one).

A run without a task always gets a new workspace. A run started from inside a workspace (a session's or another
run's folder, given as `cwd`) works in that workspace, as before.

The template of a task is chosen at the start by its labels and type. `kodel task approve` shows the template the task
would start with. An agent's later change of the labels or the type is an edit that waits for a new approval
(`docs/tasks.md`), so what the person approves is what starts. A session started by hand in a folder of its own gets
the template of its task too.

## Who writes, and what is approved

One run of a task writes in the task's workspace at a time: a later run of the task gets the workspace only once every
run in it has ended (above). Two runs share a workspace only when one is started from inside the other's folder (a
pipeline used as a skill), and that is the person's choice. People's sessions may work beside a run, as on Kodel Server.

An approval at a gate is of the commit the person was shown. The page sends that commit; the command and the terminal
take the one the run is at. The approval is refused when the run's commit moved since:
- once when the decision is prepared;
- again under the run's lock, with the write, so a commit that lands between the look and the write (a session or a
  skill run sharing the workspace committed) is never approved unseen.

The commit approved is kept on the gate, and a `merge` that names the gate merges exactly that commit, not the
workspace as it is later.

## Who works in a workspace

A run that has not ended (`completed`, `failed`, `canceled`) and a session that is not over, whose folder lies in the
workspace, work in it: a run that waits at a gate works there too. Nothing below takes a workspace away under them.

## Commands

- `kodel workspace ls` lists the workspaces of the project of the current folder (`--all`: of every project of this
  machine, `--json`: the records). It only reads.
- `kodel workspace add-repo <id> <name> [--branch <branch>]` is a person's command: it adds a repository of the
  catalog to a workspace of clones (above).
- `kodel workspace rm <id>` is a person's command: it asks first, then takes the folder away (`git worktree remove`)
  and marks the record `deleted`. The branch kodel made stays, with its commits; `--delete-branch` deletes it too.
  While a run or a session works there it refuses and names them; `--force` takes the folder away all the same. A
  record that names a folder holding the project's checkout is refused, never followed.

## The sweep

`kodel daemon` sweeps each project's workspaces every 10 minutes: one nobody has used for a week (168 hours, as on Kodel
Server) is taken away, its branch kept. A workspace someone works in is marked as used at each sweep, so its idle time
counts from the last time anyone worked there. When the runs or the sessions of a project cannot be read, nothing of it
is swept.

## In the window

The project's settings have a **Workspaces** section: one card per workspace. A card shows:
- its state as a badge: Free, In use, Preparing, Setup failed;
- who works there, who it was made for, its branch, template and folder, and when it was last used;
- the end of the failed `post_setup`, when the setup failed.

Its actions are **Open files** (the workspace's files and history) and **Remove…**. Remove asks first and says what
happens: the folder goes, the branch stays unless the person switches on "Delete the branch too". While someone works
there it warns, names them, and offers "Remove anyway". The node keeps a line of its audit for every removal and every
refusal. The routes are `GET` and `DELETE /v1/projects/{id}/workspaces` (`docs/web.md`).

## In the manager's tools

`ws:<id>` names the copy of the run or the session the workspace was made for, wherever a workspace id is taken
(`manager_files`, `manager_git_*`, `manager_run_command`, the routes `/v1/projects/{id}/workspaces/{ws}`).
`manager_workspaces` and a place carry `workspace`, the id of the record, beside `run:<id>` and `session:<wid>`.

## Ports

A program an agent starts in its workspace (a dev server, a preview) is opened to the person through the node:

- The run's agent asks with `workspace_open_port {run_id, port, label?, visibility?}`; `workspace_list_ports` and
  `workspace_close_port {port | forward_id}` list and close them. A forward is the node's record,
  `<state base>/forwards/<id>.json` (`id`, `port`, `label`, `visibility`, `status` `open | closed | dead`,
  `created_via`); an agent never writes it.
- Only a port a program of a live session of the workspace listens on is opened: every process listening on it must
  descend from the holder of a session whose folder is in the workspace, below the holder's own child. The holder (its
  MCP bridge), the engine itself, kodel and anything outside the session are refused. Inside the workspace's docker
  sandbox the same holds by the container's own processes: a process `docker exec` started (the engine, its own server)
  and an orphan of the container's init are refused, a program the agent started is not. The node reaches it through a
  relay of `docker exec` on a unix socket in the state base (`run/fwd/`), which no sandbox opens.
- An agent's forward is its owner's: a wider `visibility` is not given (on a node of one person `members` is the owner,
  and only a person shares one publicly, which comes later).
- It is reached at `http://ws-<id>.localhost:<port of the node>`. A browser gets in with a link a person makes,
  `kodel port link <id>` (a person's command, good once for a minute), exchanged for a cookie of that host only; the
  node keeps hashes of both. `kodel port ls` lists the forwards, `kodel port close <id>` closes one.
- The proxy of a forward's host never reaches the node's routes, whatever the path. It does not pass the node's
  device cookie, its own cookie or `Authorization` to the program, drops `Domain=` and kodel's names from the program's
  `Set-Cookie`, and refuses a request whose `Origin` is another host (a neighbouring forward, the node's page). It
  checks that the program still listens at most every 5 seconds; when it is gone the forward is `dead`.
- A connection upgrade (a WebSocket of the program) goes through the same checks and is then joined byte for byte.
  Bun's `node:http` emits no `upgrade`, so a node run from the sources under Bun does not forward one; the built
  `kodel` runs on Node and does.
- The Workspace window lists the ports of the workspace (`Ports`, under its repositories): Open makes a one-time link
  and opens it, Share… gives a link for anyone, shown once, until Stop sharing, and Close… closes it. The same as
  `kodel port share <id>` and `kodel port unshare <id>`, the person's commands.
- The desktop app opens a port of a node on another machine through a tunnel of its own (`forward_tunnel`): it listens
  on a port of this machine's loopback, and each connection the browser opens there to `ws-<id>.localhost:<port>` is
  carried byte for byte through an upgrade of `GET /v1/projects/{id}/forwards/{forward}/tunnel`, with the device's
  credential, which stays in Rust. The node takes the tunnel from a paired device's client only (its credential in
  `Authorization`, no `Origin`: never a page), for an open forward of that project, and serves the bytes as a
  connection that knows only that forward: the node's own routes and other forwards are not found through it. The
  browser still logs in with the forward's one-time link. The window never opens a tunnel itself (`routes.rs`).

The relay of an engine's own port in a docker sandbox (`reach`, codex's app-server, opencode's server) still listens on
a port of the loopback; what is behind it asks for the engine's own token or password, which only the node holds.

## Not yet

A person naming a workspace by its id at a start, and a step of a pipeline with a workspace of its own
(`env.workspace`).

## Tests

`tws_*` tests (decision TASK-WS): the record and git from the record (`packages/local/test/workspace-records.test.ts`),
taking a workspace away, the sweep and `ws:<id>` (`packages/local/test/workspace-lifecycle.test.ts`), templates, the
narrowing (a property test over the axes), the registry's refusals and `post_setup`
(`packages/local/test/workspace-templates.test.ts`), where a run works and
an approval of a commit that moved (`packages/local/test/workspace-placement.test.ts`), where the folders are
(`packages/local/test/workspace-folders.test.ts`), the workspace of clones and the person's git config that cannot steer
the node's fetch (`packages/local/test/workspace-clones.test.ts`), the changes of such a workspace
(`packages/local/test/multi-snapshotter.test.ts`), runs and sessions of a project of several repositories
(`packages/local/test/workspace-clone-runs.test.ts`), the routes and the section of the repositories
(`packages/cli/test/node-web.test.ts`, `packages/cli/test/repositories-ui.test.ts`), publishing, the checks and
the merge of exactly the approved heads (`packages/local/test/workspace-publish.test.ts`), an agent in a clone on the real sandbox, `post_setup` on the real sandbox,
and a moved `HEAD` on the real sandbox (`packages/local/test/sandbox-attacks.test.ts`).
