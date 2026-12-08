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

## Commands

`kodel workspace ls` lists the workspaces of the project of the current folder (`--all`: of every project of this
machine, `--json`: the records). It only reads.

## Not yet

Taking a workspace away (`kodel workspace rm`), the sweep of idle workspaces by their records, folders outside the
checkout and workspaces in the manager's tools and the window come next; the templates of workspaces (what to clone,
the image, `post_setup`) and several repositories in one workspace after that.

## Tests

`tws_*` tests (decision TASK-WS): the record and git from the record (`packages/local/test/workspace-records.test.ts`),
and a moved `HEAD` on the real sandbox (`packages/local/test/sandbox-attacks.test.ts`).
