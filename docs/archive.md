# The archive of a project

A project moves to another host (a node on another machine, later a server) as one archive: the old host drains the
project, writes the archive, the new host reads it and takes the next epoch (`docs/run-formats.md`, "Format 3"). The
archive is the whole state one host keeps of one project, in one versioned, self-describing format that a file node
and a server on a database both write and read. Everything is always in it, with no options. Two things never are:
the code, which is in git (the new host clones the repositories by their URL), and secrets (engine keys and git
access stay with each machine).

The codec is in `@kodel-ai/pipeline-core` (`archive.ts`: `encodeProjectArchive`, `decodeProjectArchive`,
`readArchiveManifest`), with no file system access. The file node gathers its state into it and places an archive
into an empty project in `@kodel-ai/local` (`project-archive.ts`: `exportProjectArchive`, `importProjectArchive`).
There is no command and no API route yet: `kodel project export|import` and the move itself come next.

## The stream

An archive is UTF-8 text, one JSON object per line, every line ending with a line break:

1. The **manifest**:

   ```json
   {"kind":"kodel.project-archive","version":1,"project":"<uuid>","epoch":3,"exported_at":1800000000000,
    "sections":[{"name":"project","entries":1,"bytes":214,"sha256":"…","unscanned":0}, …]}
   ```

   - `kind` and `version` say what the stream is and which version of the format it is in. This kodel writes and
     reads version 1 only.
   - `project` is the uuid of the project and `epoch` the epoch of the host when it wrote the archive.
   - `exported_at` is the time of the export in ms.
   - `sections` lists every section, in the order below, with the count of its entries, their size in bytes, the
     hash of the section and the number of entries that could not be scanned for secrets.

2. One line per **entry**, section by section in the order of the manifest, and within a section by path (byte
   order):

   ```json
   {"section":"runs","path":"r_0mx5ybxva_3npn/state.json","encoding":"utf8","data":"{\"v\":3,…}"}
   ```

   An entry is a file of the project's state: its path in its section (relative, `/`-separated, with no empty, `.` or
   `..` part, no control character, no backslash) and its bytes. `encoding` is `utf8` when the bytes are UTF-8 text
   (`data` is the text) and `base64` otherwise (`data` is canonical base64). Text is always written as `utf8`, so
   every text entry is scanned.

The **hash of a section** is the sha256 of its listing: one line `<sha256 of the entry's bytes>  <path>\n` per
entry, in path order (the output of `sha256sum`). An empty section hashes the empty text. The same content is always
the same bytes, whatever order the writer gathered the entries in.

## The sections

Every section is in every archive, empty or not.

| Section | What it holds | On a file node |
|---|---|---|
| `project` | `project.json`: the uuid, the name people know the project by, the epoch and the repositories (name, `clone_url`, default branch, which one is primary) | made by the codec from the archive's project |
| `settings` | `settings.yaml`: the host's settings of the project, with its identity (`project:`), its task store and the limits of its agents | the project's settings under the state base (`docs/tasks.md`) |
| `pipelines` | `pipelines/<file>`: the project's pipelines; `proposals/<…>`: the pipelines proposed outside a run | `.kodel/pipelines/` of the checkout; the proposals' folder |
| `tasks` | the task files, when the host keeps them (`tasks.store: home`); empty when they are kept in the repository (they are code then) | `tasks/` of the project's folder under the state base |
| `runs` | `<run id>/…`: every file of a run (the state, the journal, the pipeline snapshots, the served steps, the patches, the reports, the agent logs); `sessions.jsonl`: the index of hook sessions | the runs' folder of the project's place |
| `attachments` | `<run id>/attachments/…`: the files steps kept with their runs (`docs/attachments.md`) | the `attachments/` of each run |
| `sessions` | `<session id>/…`: every file of an agent session that names the project (its record, status, stop, feed, tails) | the session folders of the checkout (`docs/session-formats.md`) |

Records keep their global ids and epochs: every journal record has its uuid `id` and `epoch`, every event of a
session's feed its `id`. A later version can follow an archive with deltas keyed by record id, so a project could
move without a pause.

What is the machine's own is never in an archive: the trusted hashes of runs (the new host keeps its own, from the
state it placed), the name markers and sockets of sessions, locks, worktrees and workspaces. Paths
inside records (`root` and `cwd` of a session) are kept as written: they say where a session ran, not where the
project is now.

## Reading fails closed

The reader takes an archive whole or not at all:

- a stream that does not start with a manifest of kind `kodel.project-archive` is refused (`ARCHIVE_INVALID`);
- a version other than 1 is refused before anything else is read (`UNSUPPORTED_FORMAT`: "written by a newer kodel;
  upgrade kodel" for a greater one);
- a manifest that misses a section, lists one twice or out of order, and an archive cut short are refused
  (`ARCHIVE_INVALID`);
- every section's count, size and hash must match the manifest (`ARCHIVE_INVALID`, naming the section), and the
  project's own entry must name the manifest's project and epoch;
- an entry out of its place (a file of a run outside its run, an attachment in `runs`), out of path order, twice, or
  text written as base64 is refused;
- the settings must be the settings of this project at this epoch, with the same repositories;
- every journal record has a uuid `id` and an `epoch` no greater than the archive's; every event of a feed has an
  `id`.

The writer checks the same rules and never writes an archive another host would refuse.

## No secret is in an archive

Every entry is held to the secrets boundary of the formats (`docs/run-formats.md`, "No record carries a
credential"), on the way out and on the way in (`SECRET_IN_RECORD`, naming the entry and the field, never the
value):

- in JSON, JSON Lines and YAML, a field whose name says it holds a credential, whatever its value, and a value with
  the shape of one;
- in any other text (patches, tails, Markdown), a text with the shape of a credential;
- a repository's `clone_url` with a user, a password or a token in it.

Only an entry of `attachments` may be other than UTF-8 text (an image a step kept). It cannot be scanned and is
counted in the section's `unscanned`, as it is marked `not scanned for secrets` with its run
(`docs/attachments.md`). Binary data anywhere else is refused.

## Placing an archive on a file node

`importProjectArchive` places an archive into the project at a checkout (a fresh clone of the primary repository)
on this node. It checks everything before it writes the first file and never replaces one:

- the node must keep nothing of the project there yet: no settings, no run, no proposal, no task file of the node,
  no session of the project;
- a pipeline file the checkout already has must be the archive's byte for byte, and is kept; one it lacks is
  written;
- the epoch stays the archive's. Taking the next epoch, so that the old host only reads, is a step of the move.

## Not yet

- `kodel project export|import` and the routes of the node's API.
- The move itself: drain, export, import, the switch of the epoch, clients that follow the project.
- Deltas by record id.
- A server on a database that writes and reads the same format.
