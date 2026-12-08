# Workspaces

A **workspace** is one folder the node prepared for work: today the git worktree of a run (`kodel/<run>`) or of a
session started by hand (`kodel/<wid>`). The word and the fields are Kodel Server's (`WorkspaceView`), so the two
answer the same questions the same way.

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

## Who works in a workspace

A run that has not ended (`completed`, `failed`, `canceled`) and a session that is not over, whose folder lies in the
workspace, work in it: a run that waits at a gate works there too. Nothing below takes a workspace away under them.

## Commands

- `kodel workspace ls` lists the workspaces of the project of the current folder (`--all`: of every project of this
  machine, `--json`: the records). It only reads.
- `kodel workspace rm <id>` is a person's command: it asks first, then takes the folder away (`git worktree remove`)
  and marks the record `deleted`. The branch kodel made stays, with its commits; `--delete-branch` deletes it too.
  While a run or a session works there it refuses and names them; `--force` takes the folder away all the same. A
  record that names a folder holding the project's checkout is refused, never followed.

## The sweep

`kodel daemon` sweeps each project's workspaces every 10 minutes: one nobody has used for a week (168 hours, as on Kodel
Server) is taken away, its branch kept. A workspace someone works in is marked as used at each sweep, so its idle time
counts from the last time anyone worked there. When the runs or the sessions of a project cannot be read, nothing of it
is swept.

## In the manager's tools and the window

`ws:<id>` names the copy of the run or the session the workspace was made for, wherever a workspace id is taken
(`manager_files`, `manager_git_*`, `manager_run_command`, the routes `/v1/projects/{id}/workspaces/{ws}`).
`manager_workspaces` and a place carry `workspace`, the id of the record, beside `run:<id>` and `session:<wid>`.

## Not yet

Folders outside the checkout (today they are under `worktree.dir`), the list of workspaces in the window, the templates
of workspaces (what to clone, the image, `post_setup`) and several repositories in one workspace.

## Tests

`tws_*` tests (decision TASK-WS): the record and git from the record (`packages/local/test/workspace-records.test.ts`),
taking a workspace away, the sweep and `ws:<id>` (`packages/local/test/workspace-lifecycle.test.ts`),
and a moved `HEAD` on the real sandbox (`packages/local/test/sandbox-attacks.test.ts`).
