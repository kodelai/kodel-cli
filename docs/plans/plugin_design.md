# Kodel plugins: trackers, MCP tools and notifications

Status: revision 3; **stage 1 is implemented** (TASK-PC62: the tracker as a task source, installed from the window;
`docs/plugins.md`), the later stages are design. Proposed decision ids: T-47 (what a plugin is and how it runs), T-48
(who trusts a plugin, and what that holds against); the tests of stage 1 carry the task's key (`pc62_…`). The scheduler design proposes
T-45 and T-46; renumber if the log moves on.

Revision 3 (2026-12-05) brings the design in line with what landed after revision 2: the task settings are the
person's settings of the project kept by the node, not the project config (tasks always on, PR #88); a project has
**several task sources** at once (decided 2026-12-05); `kodel serve` is now the serve work of the node,
`kodel daemon`. It makes one mechanism of all surfaces, reserves the UI as one, and makes the first stage the
tracker and its installation from the window. What changed and why is at the end ("Revision 3").

Decided by the person (2026-11-22):

- A plugin comes from one of three places: **a published package**, **code in the project**, or **code in the
  Kodel home** (`~/.kodel`).
- **Three surfaces**: a task tracker, MCP tools for the agent, and notifications on engine events. Revision 3
  builds the tracker first (stage 1) and leaves the tools and the notifications for later stages, unchanged in
  design.
- **Plugins run in a child process from v1**, described by a **static manifest**, after an independent review of
  the first draft (in-process loading) found it could not keep its own promises. What the review found and what
  changed is at the end ("Revision 2").

Decided by the person (2026-11-22, the open questions of revision 2; decision 1 replaced on 2026-12-05):

1. ~~Only the project chooses its tracker.~~ **Replaced** by the decision of 2026-12-05 below: the person's
   settings of the project choose its task sources, and the repository never does.
2. **Trust lives in the state base, in folders of its own** (`<base>/trust/`, `<base>/verified/`; the base is
   `~/.kodel` or `KODEL_STATE_DIR`), apart from the history base `<base>/projects/`. A sandbox is opened for
   `<base>/projects/<project_id>/`, never for the base as a whole; the docs and `kodel init` say so.
3. **The node keeps plugin secrets from workers**: a variable named in the `env` of a trusted plugin is not
   passed to the agent of a worker the node starts, unless the plugin's source entry lists it in `pass_env`.
4. **Notifications are delivered by `kodel mcp` and the node (`kodel daemon`) only.** With neither running,
   events wait. No extra delivery command, no background process after a decision command. (A later stage.)
5. **Windows is supported** (decision kept; revision 3 moves the Windows work of the plugin process to the stage
   after the tracker, open question 1).

Decided by the person (2026-12-05, several task sources):

1. **The local tracker is always on; an external tracker comes beside it, not instead of it.** The one
   `tasks.adapter` of the settings becomes a list `tasks.sources`, routed by key (each source owns its key
   prefixes, overlaps are refused). A tracker plugin is one entry of that list, `kind: plugin:<id>`.
2. **Creating tasks in an external tracker is allowed, and set per source**: `create: off | person | agent`, and
   the same for moving a status, `transition: off | person | agent`. Fields a tracker must force (a space, a
   component) are the plugin's options; the agent cannot change them.
3. **A run without a task stays.** A manual worker session offers once to create or link a task, and a run or a
   session can be linked to a task afterwards. (Not a plugin matter; named here because the plugin follows it.)

Decided by the person (2026-12-05, the shape of plugins):

1. **One plugin mechanism for everything a plugin extends**: one manifest, one set of sources, one trust, one way
   to install, update and remove. A surface is a key of the manifest; a plugin may have several. Surfaces differ
   only in where their code runs ("One mechanism, several surfaces").
2. **The UI is a surface of the architecture, not of a stage yet.** The manifest key `ui` and the place its code
   would run (the client, never the node's plugin process) are reserved; how a UI extension runs (declarative
   places drawn by Kodel, or the plugin's own code in an isolated frame) is decided when it is built.
3. **Stage 1 is the tracker and its installation from the window** (the desktop app and the page): the person adds
   a plugin from a git repository or a folder on the node, fills its options and secrets, and turns it on, without
   a shell on the node.
4. **Trust from the window is the node's choice.** By default a plugin is turned on (trusted) in a terminal on the
   node's machine, or by a call from that machine itself (the desktop app beside its local node). A person who sets
   `plugins.trust_from_devices: on` on the node, once, in a terminal there, lets every paired device confirm trust
   from the window too; each such trust names the device in the audit and in the record. A second confirmation
   (a code shown elsewhere, another device) is a later hardening.

## TL;DR

- **One mechanism** for every surface (tracker, MCP tools, notifications, and later the UI and more): a plugin is a
  folder, a git repository or an npm package with a **static manifest** `kodel-plugin.json` and an entry module.
  The manifest says everything Kodel needs without running the plugin: what it provides, its tools with their
  input schemas, the events it wants, the variables it reads, the hosts it talks to.
- Kodel runs each plugin in **its own Node process** (`kodel-plugin-host`, a small bundle like `kodel-hook`),
  talking NDJSON JSON-RPC over stdio. A plugin cannot corrupt the MCP stream, crash `kodel mcp`, see objects
  that decide gates, or outlive its deadline: the process is killed.
- **Trust**: a plugin runs only after a person trusted it: `kodel plugin trust` in a terminal on the node's machine,
  or the window (from the node's machine; from any paired device where the node allows it). The
  record pins the **code, the manifest and the plugin's config** (for a tracker, its whole source entry: `from`,
  `options`, `prefix`, `create`, `transition`, `pass_env`) by hash, and lives in `<base>/trust/`, apart from the
  history base `<base>/projects/`. Any change of any of them stops the plugin until trusted again. What this holds
  against is stated plainly: an agent confined to the repository and its history folder, not a same-user shell.
- **Tracker** (stage 1): a task source `kind: plugin:<id>` in the person's settings of the project, beside the
  local tracker. The plugin implements the existing `TaskAdapter` contract behind a proxy in `packages/local`.
  Its token reaches the plugin's process only, from the node's secret store (or the node's environment), never a
  worker's agent.
- **MCP tools** (a later stage): declared in the manifest, so the list is fixed at server start, workers can be
  allowed them, and a changed definition (a "rug pull") needs a new trust. A tool may ask for the run it is called in.
- **Notifications** (a later stage): a cursor per plugin over the append-only journals; delivered at least once by
  the long-lived Kodel processes (`kodel mcp`, the node). No event lost, decision commands load no plugin code.
- **Installed from the window** (stage 1): the node fetches the plugin (a git repository at a commit, or a folder
  it already has) without running it, the window shows its options as a form and keeps its secrets in the node's
  secret store, then the person trusts it. Nothing of a tracker is configured over SSH.
- **The UI** is a reserved surface: its code would run in the client, isolated from the page's rights, never in
  the node's plugin process. Not built yet.
- **The agent can write a plugin for its person**: `kodel plugin new` and `kodel plugin test` are the agent's
  (`test` runs the plugin under the agent's own sandbox); only `trust`, one command at the end, is the person's.
- **No stage changes the stored run format.** New machine-local records only (trust, delivery cursors), each with `v`
  and a codec.

## Where a plugin is declared

A tracker is a task source of the project, and the task sources are **the person's settings of the project**, kept
by the node under its state base (`docs/tasks.md`, "Where tasks are kept"). The tools and the notifications of the
later stages keep the places of revision 2 (the project config's `plugins:` block, the user config), to be looked at
again when those stages start.

### The tracker: a task source in the person's settings (stage 1)

```yaml
# <base>/projects/<project_id>/settings.yaml   (or <base>/checkouts/<key>/settings.yaml): the person's, never committed
version: 3
tasks:
  store: home
  sources:
    - kind: local                        # always present
      prefix: KDL
    - kind: plugin:acme-tracker          # plugin:<id>, the id of the plugin's manifest
      from: git:https://git.example.com/tools/acme-tracker.git#4f2c9e1   # or a folder on the node; npm:… later
      prefix: [ENG, OPS]                 # the key prefixes this source owns; an overlap with another source is CONFIG_INVALID
      options:                           # checked against the manifest's `options` schema
        base_url: https://tracker.example.com/api/v1
        token_env: ACME_TRACKER_TOKEN    # the name of a variable, never the token
        space: ENG                       # fields the plugin forces on what it reads and writes
        components: [Backend]
      create: person                     # off | person | agent; default off
      transition: off                    # off | person | agent; default off
      pass_env: []                       # plugin variables a worker's agent may still see; default none
  default_create: local                  # where task_create goes when it names no source
```

- **The shape of `tasks.sources` belongs to the work on several task sources**, and `create` and `transition` to
  the per-source policy that follows it; this design only adds what a plugin source needs: `from`, `options` and
  `pass_env`. The names may move with those
  tasks; the rule does not: everything that decides what a plugin runs, reaches or may do is in one source entry,
  and that entry is pinned by trust.
- **The repository never chooses a tracker.** `.kodel/config.yaml` has no `tasks.sources`, `tasks.adapter` or
  `tasks.adapters` (refused, as today). A teammate who clones the repository gets the local tracker until they, or
  the node they use, set a source up. On a shared node (a server) the settings are that node's for the project, so
  everyone who works through that node sees the same sources. This replaces decision 1 of 2026-11-22, whose reason
  ("everyone sees the same tasks") the node now gives instead of the repository.
- **Nothing about a particular tracker is in Kodel or in the project.** The plugin lives in its own repository and
  reaches the node as a folder the person puts there; its name appears only in that person's settings. Kodel ships
  the mechanism and a neutral fixture plugin.
- **Who writes the entry.** The person: the desktop app and the page (`POST /v1/projects/{id}/settings`, a call
  from the node's machine only), or by hand. The settings file sits in the project's history folder, which an
  agent's sandbox may open; that is why trust pins the entry (below): an agent that edits `from`, `options`,
  `prefix`, `create`, `transition` or `pass_env` stops the plugin, it does not re-target or widen it.
- **`create` and `transition`** are applied by the proxy adapter in Kodel before the plugin is called, so a plugin
  need not know them: `off` refuses, `person` lets only the person's commands and the UI through (the agent's
  `task_create` goes to `default_create`), `agent` lets the agent name the source. A plugin whose tracker cannot
  create says so in its capabilities, and `create` other than `off` is then `CONFIG_INVALID`. An earlier
  draft of a tracker plugin had `allow_create` / `allow_transition` among its options; the source keys replace them.
- **Provenance.** A task the agent creates in a source without `capabilities.provenance` gets a local record in
  Kodel (made by an agent, in run X), so the node's serve work does not start it before `kodel task approve`, as
  for a local task the agent made.
- **`tasks.timeout_s`** stays in the project config, for every source.

### A. A published package: the team's Linear tracker (a later stage)

```yaml
# a source entry in the person's settings, as above
- kind: plugin:linear
  from: npm:@acme/kodel-linear@1.4.2       # an exact version; a range is CONFIG_INVALID
  prefix: ENG
  options:
    team: ENG
    token_env: LINEAR_API_KEY
```

```console
$ kodel plugin install linear
linear  @acme/kodel-linear@1.4.2  from https://registry.npmjs.org/
        integrity sha512-Qm9…  verified  → ~/.kodel/plugins/npm/@acme+kodel-linear@1.4.2

$ kodel plugin trust linear
linear 1.4.2  from npm:@acme/kodel-linear@1.4.2 (registry.npmjs.org, sha512-Qm9…)
  provides   tasks (subtasks, runs, comments, fields, priority)
  reads      LINEAR_API_KEY
  talks to   api.linear.app
  receives   task titles, bodies and comments the agent writes; run ids
  source     prefix=ENG create=off transition=off pass_env=-
  options    team=ENG token_env=LINEAR_API_KEY
  code       sha256 9c1e…41af (3 files, 180 KB)
Run this plugin for project etude? [y/N] y
trusted. The node picks it up now; reconnect the agent's MCP server (Claude Code: /mcp) to use it there.
```

- `kodel plugin install` downloads the tarball (`npm pack <pkg>@<version>`: no install scripts run for a
  registry tarball), checks it against the registry's `dist.integrity`, and unpacks it into the Kodel home,
  **not** the project, so a Python or Go repository works too. The registry is the one npm would use (a
  project's `.npmrc` may change it), and `trust` shows it.
- **A package must be self-contained**: an empty `dependencies` (bundle what you use) and a `kodel-plugin.json`
  at its root. Anything else is `PLUGIN_INVALID` at install. No `node_modules` is ever installed for a plugin.
- An upgrade is a settings change (`@1.5.0`), then `install` and `trust`; `trust` shows the manifest diff (new
  variables, hosts, tools, surfaces).
- Stage 1 takes a folder only (`from: <path>`); the package source is task 5.

### B. Code in the project: tools the repository needs (a later stage)

```
.kodel/plugins/preview/
  kodel-plugin.json
  plugin.ts
  deploy.ts
```

```yaml
# .kodel/config.yaml: the plugins block is the person's, like decisions
plugins:
  preview:
    from: ./.kodel/plugins/preview           # inside the project root
    options: { environment: staging }
```

- **Self-contained folder**: relative imports inside it only, no bare imports, no `node_modules`. The loader
  refuses an import that leaves the folder (`PLUGIN_INVALID`). A plugin with dependencies is bundled into the
  folder (or becomes a package).
- `.ts` runs without a build: the plugin process is always Node (22.18+ strips types; erasable syntax only, no
  `enum` or `namespace`, imports with `.ts` extensions). Kodel itself may run under Bun in development; the
  plugin process does not, so a plugin behaves the same everywhere.
- Every change of a file, of `kodel-plugin.json` or of `plugins.preview` in the config changes the hash, and the
  plugin stops until a person trusts it again. `trust` shows the diff against the copy it trusted last.
- This is the case the trust step exists for: the agent can write into the project.
- A tracker's code may also sit in the repository (a source entry's `from` may point inside the project); it is
  still the person's settings that choose it, and the same trust applies.

### C. Code in the Kodel home: my notifications in every project (a later stage)

```
~/.kodel/plugins/local/tg-notify/
  kodel-plugin.json
  plugin.ts
```

```yaml
# ~/.kodel/config.yaml (new: the user's config; only `plugins`)
plugins:
  tg-notify:
    from: ~/.kodel/plugins/local/tg-notify
    projects: all                            # or a list of project ids
    options: { chat_id: "123456789", token_env: TG_BOT_TOKEN }
```

```console
$ kodel plugin trust tg-notify --all-projects
```

- Declared in the user's config, never in a repository; teammates do not see it.
- Trust is still required, and `--all-projects` is allowed only here: the person, not a repository, chose it.
  The record pins the code, the manifest and the user config's block.
- Whether a node's notifications belong to the user config or to the node's registry is for the stage that builds
  them (open question 2).

### How they combine

| | tracker (stage 1) | A. package | B. project | C. home |
| --- | --- | --- | --- | --- |
| declared in | the person's settings of the project (`tasks.sources`) | the settings (tracker) or `.kodel/config.yaml` | `.kodel/config.yaml` | `~/.kodel/config.yaml` |
| code lives in | a folder the person names (`~/.kodel/plugins/local/<id>/` usually) | `~/.kodel/plugins/npm/<pkg>@<ver>/` | the repository | `~/.kodel/plugins/local/<id>/` |
| who gets it | whoever uses these settings: this person, or everyone on a shared node | as declared | everyone on the repository, each after their own trust | this person |
| put there by | the person | `kodel plugin install` | git | the person |
| trusted per | project | project | project | project, or `--all-projects` |

- One plugin id is one source of a project; the same id twice in `tasks.sources`, or declared both in the settings
  and in a config's `plugins:` block, is `CONFIG_INVALID` naming both places.
- No config chooses a task source: `tasks` stays out of the user config and out of the project config's `plugins:`
  block. A plugin with the `tasks` surface is used as a tracker only through a source entry.

## Installing from the window (stage 1)

The person adds, updates and removes a plugin from the window: the desktop app and the page, on the node's
machine or on a paired device. Every step but trust changes only data on the node; no plugin code runs before
trust. The commands stay for a shell and for scripts (`kodel plugin add|update|rm`, below).

### Sources

| `from` | What the node does | Pinned by trust |
| --- | --- | --- |
| `git:<url>#<commit>` (stage 1) | clones the repository at that exact commit into `<base>/plugins/git/<id>/<commit>/` with git and the node's own credentials (an SSH key or a credential helper of the node's user); a branch or tag name is resolved to a commit when added and stored as the commit | the commit, the url and the tree hash |
| a folder on the node (stage 1) | reads it where it is | the tree hash |
| `npm:<pkg>@<version>` (later) | `kodel plugin install`, as in "A. A published package" | the registry, its integrity and the tree hash |

- A git source is fetched with no hooks and no submodules (`-c core.hooksPath=/dev/null`, `--no-recurse-submodules`),
  and the clone must hold a self-contained plugin, as any folder: a `kodel-plugin.json` at the root (or in the path
  after `//`, `git:<url>//plugins/tracker#<commit>`), relative imports only, no `node_modules`.
- An update is a new commit: the window shows the latest commit of the ref the person named, the person picks it,
  the node fetches it beside the old one, and the old one keeps running until the new one is trusted.
- The url is refused with a user, a password or a token in it, as a `clone_url` of the settings is: credentials stay
  with the node.

### The steps

1. **Add.** The person gives a git url and a ref (or picks a folder the node lists under `<base>/plugins/local/`).
   The node fetches it into its plugins folder, reads `kodel-plugin.json` (data only) and answers what the
   plugin is: id, version, surfaces, variables, hosts, the options schema. A manifest with a surface this Kodel
   does not build yet (`ui`, and in stage 1 `tools` and `events`) is refused with the surface named.
2. **Options.** The window draws a form from the manifest's `options` schema (the declared JSON Schema subset:
   strings, numbers, booleans, enums, lists of those). For a tracker the form adds the keys of the source entry:
   `prefix`, `create`, `transition`, `pass_env`. The node writes the entry into the person's settings of the
   project, as the settings call does today.
3. **Secrets.** Every variable the manifest names in `env` gets a password field. The value goes to the node's
   secret store (below), never into the settings, the history or an answer; the window only ever sees whether it
   is set.
4. **Trust.** The window shows what `kodel plugin trust` shows (surfaces, variables, hosts, what the plugin
   receives, the options, the source entry, the commit and the code hash, and on an update the diff against the
   copy trusted last). The person confirms it there when the call comes from the node's machine, or from any
   paired device on a node with `plugins.trust_from_devices: on` (decided 2026-12-05, "the shape of plugins", 4); otherwise the window gives the
   command to run in a terminal on the node's machine and says how to allow trust from devices.
5. **On.** The node starts the plugin with the project and shows its `verify` (the tracker answers, the token is
   accepted). The readiness of the project (`kodel daemon check`, the page) says whether each plugin source is
   trusted and answers.

Removing a plugin removes its source entry, its trust record and its secrets; its fetched code is removed once no
project of the node names that commit.

### The node's secret store

- `<base>/secrets/plugins/<id>.json`, mode 0600, beside the trust records and outside the history base, so the
  sandbox of an agent that keeps history at home cannot read it. One record per plugin of the node, with `v` and a
  codec; values are kept as given (encryption with a key from the OS keychain is a later hardening).
- **Write-only over the API**: a call sets or clears a value and reads back `set: true | false`, never the value.
- **Only the plugin's process gets the values**, as the variables its manifest names. A value in the store wins
  over a variable of the same name in the node's environment; the environment (a systemd `EnvironmentFile`,
  launchd) stays a way to give the node a secret without the window.
- The node drops these names from every worker's environment as it drops the plugin variables of its environment
  (task 15); `pass_env` of a source passes a value on to that project's workers, and is pinned by trust.
- The literal values join the redaction of everything the plugin sends back and of the plugin's log.

### The node's API

New calls, per project (a plugin's trust and its source entry are a project's), under the rules of `docs/web.md`
(a paired device or the local socket; every one in the audit, a secret's value never):

| Call | What it does |
| --- | --- |
| `GET /v1/projects/{id}/plugins` | its plugin sources: id, from, state (trusted, changed, untrusted, broken), the trust summary, which secrets are set, the options and their schema; and whether this node lets devices trust |
| `POST /v1/projects/{id}/plugins` | add from a git url and ref (and a folder inside it), or a folder on the node: fetch, read the manifest, write the source entry (step 1) |
| `POST /v1/projects/{id}/plugins/{plugin}/update` | fetch another commit of the same url (the latest of a ref) |
| `POST /v1/projects/{id}/plugins/{plugin}/options` | set its options, checked against the manifest's schema |
| `POST /v1/projects/{id}/plugins/{plugin}/secrets` | set or clear one secret (a name the manifest declares); answers which are set |
| `POST /v1/projects/{id}/plugins/{plugin}/trust` | records trust of the exact hashes the window showed (sent back with the call, so a change in between is refused); a local call, or a paired device on a node that allows it, else `PLUGIN_TRUST_NOT_ALLOWED` with the command |
| `POST /v1/projects/{id}/plugins/{plugin}/untrust` | removes the trust record |
| `DELETE /v1/projects/{id}/plugins/{plugin}` | removes the source, its trust and its secrets |

- Fetching code onto the node, setting options and setting secrets run no plugin code: what reaches the node over
  the network is data until trust. So the calls are open to paired devices, unlike the eight calls of a project's
  registration that stay local (`docs/web.md`, "Projects of this machine").
- The agent has no tool for any of them, and a worker's server none either. The manager gets no plugin action in
  stage 1.

### Commands

The same steps from a shell on the node: `kodel plugin add <git-url>#<ref> | <folder>`, `kodel plugin update <id>
[--ref <ref>]`, `kodel plugin rm <id>`, `kodel plugin secret set <id> <NAME>` (reads the value from the terminal,
never from an argument), then `kodel plugin trust <id>`. `add`, `update`, `rm` and `secret` are the person's
commands (they refuse without a terminal and under `KODEL_ENGINE`), like `project add`.

### Creating a plugin from scratch (a later stage)

The window's "New plugin" starts a Worker session (`kx-…`) with the `kodel-plugin` skill in a new git repository
under `<base>/plugins/local/<id>/`; the agent writes and tests the plugin with `kodel plugin new|test` (tasks 13,
14) and the window opens the add and trust steps on that folder at the end. It needs nothing beyond stage 1 but
those two tasks.

## What a plugin is

### One mechanism, several surfaces

A surface is a key of the manifest. Everything else (sources, the manifest, trust, installing, the node's secret
store, errors) is the same for every surface; only where the code runs differs:

| Surface | Manifest key | Where the plugin's code runs | Built in |
| --- | --- | --- | --- |
| task tracker | `tasks` | the plugin process on the node (and of `kodel mcp`, a one-shot `kodel task`) | stage 1 |
| MCP tools for the agent | `tools` | the plugin process | stage 2 |
| notifications on engine events | `events` | the plugin process | stage 3 |
| the UI (a panel or fields in a task card, an action, a settings tab) | `ui` (reserved) | the client (the desktop app, the page), never the plugin process | not planned yet |
| more later (check kinds, node kinds, history collectors) | their own keys | the plugin process | not planned |

- **A key this Kodel does not build is refused** at add and at trust (`PLUGIN_INVALID`, the surface named), so a
  plugin written for a later Kodel never half-loads. `ui` is reserved now so that no other key takes its name and
  so that the trust summary and the threat model already have a row for it.
- **The UI surface runs in the client, not on the node**, because what it draws lives there. A page is signed in
  as the person and may decide gates and approve tasks, so a UI extension never runs as code of the page. The two
  ways open, decided when the surface is built (open question 3): places Kodel draws itself from data the
  plugin's node part returns (no plugin code in the client), or the plugin's own code in an isolated frame of
  another origin, without the page's cookie, speaking a narrow message API whose actions the person confirms.
- **One plugin, one trust, across its surfaces.** A tracker that later adds a panel to the task card is still one
  plugin; the new surface is a changed manifest, so a new trust, which shows it.

### The manifest: `kodel-plugin.json`

```json
{
  "id": "preview",
  "version": "0.1.0",
  "api": 1,
  "entry": "plugin.ts",
  "env": ["VERCEL_TOKEN"],
  "network": ["api.vercel.com"],
  "fs": ["run:read"],
  "options": { "type": "object", "properties": { "environment": { "type": "string" } }, "required": ["environment"] },
  "tools": [
    {
      "name": "status",
      "description": "List the preview deployments that are up.",
      "read_only": true,
      "needs": "none",
      "input": { "type": "object", "properties": {} }
    },
    {
      "name": "deploy",
      "description": "Deploy the run's workdir to a preview URL and return the URL.",
      "read_only": false,
      "needs": "run",
      "timeout_s": 300,
      "input": { "type": "object", "properties": { "note": { "type": "string", "maxLength": 200 } } }
    }
  ]
}
```

- `id` (`[a-z][a-z0-9-]{1,30}`, equals the config key, or the `<id>` of a source's `kind: plugin:<id>`), `version`,
  `api`, `entry`.
- What it provides: `tasks` (an object with `capabilities`), `tools` (a list), `events` (a list of event types),
  and the reserved `ui`. Each present key is a surface ("One mechanism, several surfaces"); the process may serve
  only those.
- What it touches, shown at trust and enforced where the runner can: `env` (the only variables the process gets),
  `network` (hosts it talks to: shown, not enforced; Node has no network permission), `fs` (`run:read` lets it
  read the workdir of the run a tool is called for; nothing else is readable but its own folder and its storage).
- `options`: a JSON Schema the host checks the config block (for a tracker, the source entry's `options`) against
  before trust and before every start.
- Input schemas are **JSON Schema, a declared subset** (object of string, number, integer, boolean, enum, and
  arrays of those, with `maxLength`, `minimum`, `maximum`, `maxItems`, `required`). The host converts it to its own
  zod for the MCP SDK. No zod crosses the plugin API, so a zod major is never a plugin-API major.
- Unknown keys are `PLUGIN_INVALID` (a manifest written for a newer API must not half-load).
- A package may put the manifest in `package.json` under `"kodel"` instead; one of the two, not both.

### The entry module

```ts
// .kodel/plugins/preview/plugin.ts
import type { KodelPlugin } from "@kodel-ai/plugin-api"; // types only; erased
import { deploy, status } from "./deploy.ts";

export default {
  setup(host) {
    const o = host.options as { environment: string };
    host.tools.handle("status", async (_args, _ctx, signal) => ({ deployments: await status(host, signal) }));
    host.tools.handle("deploy", async (args, ctx, signal) => {
      const url = await deploy(host, ctx.run!.workdir, o.environment, args.note, signal);
      return { url };
    });
  },
} satisfies KodelPlugin;
```

- `setup(host)` registers implementations for what the manifest declares, and only that: a handler for an
  undeclared tool, or a declared tool with no handler, fails the start (`PLUGIN_INVALID`).
- `host` (inside the plugin process): `options` (already validated), `env(name)` (declared names only; they are
  also the only variables in the process), `fetch` (Node's), `log` (to the plugin log), `storageDir` (its own,
  machine-local), and `tasks.provide`, `tools.handle`, `events.on`.
- **Nothing from Kodel at run time.** `@kodel-ai/plugin-api` is types only; `satisfies KodelPlugin` instead of a
  helper function. A plugin may use any library it bundles, zod included.

### The plugin process

```
kodel mcp / kodel daemon / kodel task …
   │  spawn: node --permission --allow-fs-read=<verified copy>,<storage>[,<workdir>] --allow-fs-write=<storage>
   │         <kodel-plugin-host.js> <verified copy>/<entry>        env: PATH HOME LANG LC_ALL TMPDIR + manifest.env
   ▼
kodel-plugin-host ── NDJSON JSON-RPC 2.0 over stdin/stdout ── stderr → plugin log (redacted)
```

- **Handshake**: `initialize {api, options}` → `{api, provides}`; a mismatch with the manifest or an `api` outside
  the host's range ends the process (`PLUGIN_API_UNSUPPORTED` / `PLUGIN_INVALID`).
- **Calls**: `tasks.<method>`, `tools.call`, `events.deliver`, each with an id; `$/cancel {id}` when the caller's
  signal aborts. The host's deadline is real: past it the process is killed (`SIGKILL` on its group) and the call
  is `PLUGIN_FAILED`.
- **stdout is the protocol**: the host shim points `console.*` to stderr before importing the entry; a line on
  stdout that is not a protocol message kills the process.
- **Lifetime**: started on the first call, kept for the life of a long-lived process (`kodel mcp`, the node),
  one per plugin and project; a one-shot command (`kodel task ls`) starts and stops it. The node stops a project's
  plugin processes when it lets the project go and starts them again when it opens the project anew (it already
  does so when the settings file changes). Three crashes in a row disable the
  plugin for the life of that Kodel process; `kodel plugin doctor` shows why.
- **Cost**: about 50-100 ms of start for a one-shot command that needs a tracker; nothing per call after that.
- **`--permission`** (stable in Node 22) limits files, child processes and workers. It is a second fence, not a
  sandbox (the Node docs say so), and it does not limit the network.
- **Node only.** The process is started with a `node` of at least 22.19 (`KODEL_NODE` or the first on `PATH`); a
  missing or old Node is `PLUGIN_FAILED` naming the version. Kodel under Bun (this repository's `.mcp.json`) still
  starts plugins on Node.
- **Windows** (decision 5; the stage after the tracker, open question 1). The deadline kills the process tree with the code the command runner already
  has (`packages/local/src/command.ts`: a Job Object or `taskkill /T /F`), since a `node.exe` found through a
  version manager's shim (volta, fnm, nvm-windows) may be a parent of the real one. `--permission` paths are
  given in Windows form and tested there. The Node lookup takes `node.exe` and the shims. CI gets a Windows job
  for the plugin tests (the whole suite there is a separate decision).

### The plugin API and compatibility

| Surface | Contract | Version |
| --- | --- | --- |
| `tasks` | `TaskAdapter` (`pipeline-core/src/tasks.ts`), sent over the protocol | `TASK_CONTRACT = 1` |
| `tools` | manifest tool definition + `tools.call` | 1 |
| `events` | `EngineEvent` | `v: 1` on each event |
| the protocol | handshake, calls, cancel | `api: 1` |

- `api` is a major, negotiated in the handshake (as Terraform's provider protocol does). Inside it everything new
  is optional: a new method, field or capability reads as off; an event type a plugin did not subscribe to is
  never sent to it. The host supports a range (`PLUGIN_API_SUPPORTED = [1, 1]`); outside it the plugin is refused
  with both numbers named.
- After the first release a major is supported for at least one more minor release of Kodel after the next one
  appears, with a warning at trust and in `doctor` (Backstage's deprecation rule).

### Names

A name without a prefix is Kodel's; a plugin's names carry its id.

| Where | Form | Example |
| --- | --- | --- |
| task source (`tasks.sources[].kind`) | `plugin:<id>` | `plugin:linear` |
| MCP tool | `<id>__<name>` | `preview__deploy` |

So a built-in `jira` adapter and a plugin `jira` never collide, and Kodel can add built-ins freely.

## Trust

### What it holds against (the threat model)

| Who | Holds? | Why |
| --- | --- | --- |
| A cloned repository, a pulled branch, a teammate's change | **yes** | nothing in the repository runs until this person trusts its exact content |
| An agent that can write only in the repository and the history base | **yes** | the trust records and the verified copies are outside both (`<base>/trust/`, `<base>/verified/`, beside `<base>/projects/`) |
| The same agent editing the person's settings of the project (they sit in the history folder) | **yes** | the source entry is pinned: a changed `from`, `options`, `prefix` or `pass_env` stops the plugin, it does not re-target it; the policies (`create`, `transition`, `autostart`) are not read from there but from the node's record beside the trust records (T-48 as revised on 2026-12-07), so an edit of them widens nothing |
| An agent whose sandbox was opened for the state base as a whole | **no** | it can write the records; the docs and `kodel init` tell the person to open `<base>/projects/<project_id>/` only |
| A worker's agent of the node reading the tracker's token | **yes** | the node drops the plugin's variables from a worker's environment (task 15); only the plugin's process gets them |
| An interactive agent whose own environment holds the token (the person exported it in the shell the agent runs in) | **no** | Kodel does not start that agent; keep the token in the node's environment, not in the shell |
| A package swapped on the registry, a squatted name | **yes**, for a pinned version | exact version, registry integrity, hash in the record |
| A tool definition changed after trust ("rug pull") | **yes** | definitions come from the manifest, which is in the hash; the process cannot add or change tools |
| An agent with a same-user shell outside any sandbox | **no** | it can write the record, or run `trust` under a pseudo-terminal: `requireHuman` is "a guard against mistakes, not a security boundary" (`packages/cli/src/cli.ts`) |
| A paired device, or a stolen device token, adding a plugin, its options or its secrets | **yes**, for running code, while the node does not allow trust from devices | what it adds is data on the node until trust, and trust then needs the node's machine |
| A stolen device token on a node with `plugins.trust_from_devices: on` | **no** | it can add and trust a plugin, which is code run on the node; the person chose this risk on the node, the audit names the device, and revoking the device (`kodel web revoke`) ends it |
| An agent reading a plugin's secret | **yes** | the node's secret store is outside the history base and write-only over the API; workers do not inherit the variables |
| A UI extension acting as the person in the page | **yes**, by design (not built) | a UI extension never runs as code of the page (open question 3) |
| A trusted plugin that is malicious | **partly** | it gets only its declared variables and files; it can still send what it receives to any host |

The docs say this table as it is. T-48's refutation criterion is written against the first two rows, not the
fifth.

### The record

- **Where** (decision 2): `<base>/trust/` for the records and `<base>/verified/<sha256>/` for the verified
  copies, in the node's state base (`~/.kodel`, `KODEL_STATE_DIR`; `%USERPROFILE%\.kodel\…` on Windows). They sit
  beside the history base `<base>/projects/`, not in it. An agent's sandbox that keeps history at home
  (`storage: home`, the default of `kodel init`) needs write access to `<base>/projects/<project_id>/` only;
  opening the whole base gives the agent the trust records too. A remote node has its own base: the person trusts
  there, in a terminal on that machine (over SSH).
  `kodel init` prints the exact folder to open, `docs/plugins.md` says why, and `kodel plugin doctor` reminds the
  person once a plugin is trusted. Kodel cannot see a sandbox's settings, so this stays the person's setting.
  A signature of the records with a key from the OS keychain is a later hardening; the record's `v` leaves room
  for it.
- **What it pins**: per (project, plugin id): the sha256 of the code tree (every file of the folder or the
  unpacked package or the clone), of the manifest, and of the canonical config block: for a tracker the whole source entry
  (`kind`, `from`, `prefix`, `options`, `create`, `transition`, `pass_env`), for the later surfaces the
  `plugins.<id>` block (`from`, `options`, `projects`); for a git source also the url and the commit, for a
  package the registry and its integrity. Secrets are not pinned (a changed token does not change the code that
  runs); they are set only by the person. Any change → the plugin is not started (`PLUGIN_UNTRUSTED`).
- **Format**: `v` on the record, one codec, a fixture, a newer `v` refused with "upgrade kodel" (the rules of the
  session and serve records).
- **Written only by the person**: `kodel plugin trust`, which refuses without a terminal and under `KODEL_ENGINE`,
  or the node's trust call from the window ("the shape of plugins", 4): from the node's machine, or from a paired device where
  the node has `plugins.trust_from_devices: on`. The record says which (`via: terminal | local | device <id>`). No
  MCP tool, no `decisions.agent` switch, no `serve` rule writes it, and no agent has a tool for the trust call.
- **The switch** `plugins.trust_from_devices` lives in the node's registry (`projects.yaml`, the person's, like the
  rest of it), off by default, and is changed only by `kodel plugin trust-from-devices on|off`, a person's command
  on the node's machine (no API call changes it).

### Loading, step by step

1. Read the source entry (or the config block) and `kodel-plugin.json` (data, no code).
2. Hash the tree, the manifest and the block; find a record that matches; else `PLUGIN_UNTRUSTED`.
3. Use the verified copy for that hash (`verified/<sha256>/`, written by `trust`, read-only); re-hash it before
   each start (small: no `node_modules`). A missing or changed copy is rewritten from the source only if the
   source still has the trusted hash.
4. Start the process on the verified copy. The bytes that run are the bytes that were hashed, and nothing in the
   repository or the state base can change them in between.

`trust` reads only data (the manifest, the config, the files to hash and diff): no plugin code runs before the
person says yes.

### After trust

The MCP server reads the task settings and the plugins when it starts, and its tool list is fixed for its life
(clients handle `list_changed` unevenly). So `trust` ends with: reconnect the agent's MCP server (Claude Code:
`/mcp`). The node needs no restart: it re-reads the trust records with the project's settings, starts a plugin
whose record appeared and stops one whose record went away or no longer matches.

### Commands

| Command | What it does | Agent |
| --- | --- | --- |
| `kodel plugin ls` | declared plugins (task sources and config blocks), source, hashes, trusted or not, what each provides, last failures | yes (data only) |
| `kodel plugin doctor [id]` | starts trusted plugins, calls the tracker's `verify`, shows delivery state | yes (runs only trusted code) |
| `kodel plugin new <id> [--tracker] [--tools] [--events] [--home]` | writes a plugin folder and its config block; never trusts | yes |
| `kodel plugin test <id\|path> [--contract\|--tool …\|--event …]` | runs the plugin as a child of the caller, untrusted (see "Writing a plugin with the agent") | yes |
| `kodel plugin add <git-url>#<ref>\|<folder>`, `update <id>`, `rm <id>` | fetch (no code runs), update to another commit, remove; the window does the same over the API | **no** |
| `kodel plugin secret set\|clear <id> <NAME>` | sets a value in the node's secret store, read from the terminal | **no** |
| `kodel plugin install [id]` (later) | downloads, verifies and unpacks the npm packages the settings and the config name | **no** (network) |
| `kodel plugin trust <id> [--all-projects]` | shows everything above and the diff since the last trust; asks; records | **no**: terminal only |
| `kodel plugin untrust <id>` | removes the record | **no** |

## The three surfaces by example

### 1. A task tracker (stage 1)

```json
{ "id": "linear", "version": "1.4.2", "api": 1, "entry": "dist/plugin.mjs",
  "env": ["LINEAR_API_KEY"], "network": ["api.linear.app"],
  "options": { "type": "object", "properties": { "team": { "type": "string" }, "token_env": { "type": "string" } },
               "required": ["team", "token_env"] },
  "tasks": { "capabilities": { "subtasks": true, "runs": "full", "comment": "append",
                               "fields": true, "priority": true, "types": false } } }
```

```ts
export default {
  setup(host) {
    const o = host.options as { team: string; token_env: string };
    const gql = client(host.fetch, () => host.env(o.token_env));
    host.tasks.provide({
      resolveKey: async (input) => (/^[A-Z]+-\d+$/i.test(input) ? input.toUpperCase() : undefined),
      schema: async (_q, { signal }) => mapStates(await gql.states(o.team, signal)),
      create: async (t, { signal }) => toTask(await gql.issueCreate(o.team, t, signal)),
      get: async (key, { signal }) => wrap(await gql.issue(key, signal)),
      list: async (f, { signal }) => page(await gql.issues(o.team, f, signal)),
      update: async (key, p, { signal }) => wrap(await gql.issueUpdate(key, p, signal)),
      verify: async ({ signal }) => ((await gql.viewer(signal)) ? [] : [{ message: "LINEAR_API_KEY is not accepted" }]),
    });
  },
} satisfies KodelPlugin;
```

- **Kodel side**: a proxy `TaskAdapter` in `packages/local` (`contract: 1`, `kind: "plugin:linear"`,
  `capabilities` from the manifest, so `TaskService` and the worker launcher know them without starting the
  process). Each method is one call over the protocol with the service's signal and `tasks.timeout_s`, which
  `TaskService` already applies (`task-service.ts`). `openTaskService` builds one adapter per source of the
  settings; for a `plugin:<id>` source it builds the proxy when the source is trusted, and otherwise a
  stand-in that answers every call with `PLUGIN_UNTRUSTED` (or `PLUGIN_NOT_FOUND`), so **the local tracker and the
  other sources keep working** while one plugin is untrusted, missing or failing.
- **Routing**: `TaskService` routes by key to the source that owns its prefix. The proxy also asks the
  plugin's `resolveKey`, and a key the plugin does not claim is `undefined`, as for any adapter.
- **Options**: a plugin's options are the `options` of its source entry; there is no `tasks.adapters` block any
  more and no `plugins.<id>` block for a tracker.
- **The policy of the source** (`create`, `transition`) is checked by the proxy before it calls the plugin: a
  refused call is `INVALID_TASK` that names the key and the setting, and never reaches the tracker. `tasks.on_run`
  moves a status only where `transition` allows it.
- **A plugin that serves only part of a tracker** (one space, some components) enforces it itself, in three places:
  `list` asks the tracker with that filter; `get`, `update` and `resolveKey` answer `undefined` for a task outside it
  (as if it did not exist), so a key typed by the agent cannot reach another team's task; and the fields that
  define the part (space, component, assignee) are not offered as writable fields. A token that the tracker itself
  limits to that part is the second fence; the docs recommend one.
- **The agent** sees the same `task_*` tools; items carry `source`, and `task_schema` takes one.
  **The person**: `kodel task`, the board of the desktop app and the page, and the node's serve work see the
  plugin's tasks beside the local ones; `kodel task doctor` and `kodel plugin doctor` call `verify`.
- **Errors**: a throw in the plugin carries a `code` from the task codes (`TASK_AUTH_FAILED`,
  `TASK_RATE_LIMITED`, …) or becomes `TASK_ADAPTER_FAILED`; all gain `details.plugin`. Not trusted:
  `PLUGIN_UNTRUSTED` with the command for the person, and the agent is told it cannot run it.
- **Redaction**: what the service sends to and receives from the plugin goes through the project's rules too,
  not only the built-in ones (today `TaskService` uses the built-in rules; this is new work for all trackers).
  A tracker's bodies and comments often hold credentials of test environments, internal addresses and e-mail;
  they reach the run's history once an agent reads them, so the docs ask for project rules before a tracker is
  turned on.
- **Approval of agent-made tasks** needs `provenance`; a source without it gets Kodel's local provenance record
  for tasks the agent creates there, so the node does not auto-start them before `kodel task approve`. The
  tracker's own tasks are the people's: a serve rule that matches every open task of a tracker would start them
  all, so serve rules take `match.source` and the docs show a rule for one status with a small `max_runs`.
- **Under the node**: a tracker plugin that is not trusted or keeps failing means no task of that source is
  started; `kodel daemon status` and the project's serve status say so, and the node keeps serving the other
  sources and resuming runs that do not need the tracker.
- **Secrets** (decision 3, task 15): the tracker's token is in the node's environment, nowhere else. On a server
  that is the systemd unit's `EnvironmentFile=` (a file of mode 0600 outside the state base and every repository;
  `kodel daemon unit` can name one); under launchd, the plist's `EnvironmentVariables`. A worker's agent today
  inherits every non-`KODEL_` variable of the node (`packages/local/src/session-env.ts`; codex and opencode
  already get an allow-list). So the node drops from a worker's environment every variable named in the `env` of
  a trusted plugin of that project; only the plugin's process gets it. A variable the agent needs as well
  (`GITHUB_TOKEN` for `gh` and for a GitHub Issues plugin) is listed in that source's `pass_env`, which trust pins.
  `docs/daemon.md` shows the recipes. The desktop app's secret store is not a source of the node's environment in
  stage 1.

### 2. MCP tools (a later stage)

The `preview` plugin above. The agent sees:

```jsonc
{ "name": "preview__deploy",
  "description": "[plugin preview] Deploy the run's workdir to a preview URL and return the URL.",
  "inputSchema": { "type": "object",
    "properties": { "run_id": { "type": "string" }, "note": { "type": "string", "maxLength": 200 } },
    "required": ["run_id"] } }
```

```jsonc
→ preview__deploy { "run_id": "r_0mwq8k2x1_a7fd" }
← { "ok": true, "data": { "url": "https://etude-r0mwq.vercel.app" } }

→ preview__deploy { "run_id": "r_nope" }
← { "ok": false, "code": "UNKNOWN_RUN", "message": "…" }
```

- **`needs: "none" | "run"`.** With `run`, the host adds `run_id` to the schema, checks it names an open run of
  this project, and passes a read-only `ctx.run`: `{ run_id, pipeline, title, task_key?, workdir, open_steps }`.
  With `fs: ["run:read"]` the process may read that workdir for this call (the permission flags of the process are
  set when it starts, so a plugin with `run:read` gets read access to the project's worktrees folder and the root).
- **Fixed list.** Tools come from the trusted manifests when the server starts; a plugin process cannot add one.
  A changed description or schema is a changed manifest, so a new trust.
- **Workers get them.** The worker launcher builds the worker's `--allowedTools` from the built-in lists today
  (`packages/cli/src/worker-factory.ts`); it adds the tools of the trusted manifests, read without starting any
  plugin. The served surface fingerprint (`surface.tools`, `mcp-server.ts`) includes them, so a run records that
  its tool surface changed. Servers inside an engine step's session serve none (T-42, unchanged).
- **Answers.** `{ok: true, data}` (JSON, at most 64 KB, redacted with the built-in and project rules and the
  literal values of the plugin's variables before the agent sees it) or `{ok: false, code: "PLUGIN_FAILED",
  details: {plugin, plugin_code?}}`. A plugin cannot return a Kodel answer type (`waiting`, `tell_the_person`)
  and adds no text to Kodel's instructions: they list plugin tools by name, under a heading that says so.
- **History.** Nothing new: the existing pass over the agent's log records every tool call, these included, with
  the server and the step (`tool_calls_recorded`, `history.tool_calls`). Which plugin and which hash were served
  is in the surface fingerprint.
- **Why through Kodel at all**, when a plain MCP server in `.mcp.json` also works: workers run with
  `--strict-mcp-config` and an allow-list (`packages/cli/src/claude-worker.ts`), so a person's own MCP servers do
  not reach the node's workers; plugin tools do. And `needs: "run"` checks the run for the tool.
- **Later**, with a run-format change: limiting a tool to the steps that list it (`tools:` on a node, a stored
  field under the format rules), and plugin provenance on the tool-call rows.

### 3. Notifications (a later stage)

```json
{ "id": "tg-notify", "version": "0.1.0", "api": 1, "entry": "plugin.ts",
  "env": ["TG_BOT_TOKEN"], "network": ["api.telegram.org"],
  "events": ["gate_waiting", "run_done", "step_failed"],
  "options": { "type": "object", "properties": { "chat_id": { "type": "string" }, "token_env": { "type": "string" } },
               "required": ["chat_id", "token_env"] } }
```

```ts
export default {
  setup(host) {
    const o = host.options as { chat_id: string; token_env: string };
    host.events.on(async (e, signal) => {
      await host.fetch(`https://api.telegram.org/bot${host.env(o.token_env)}/sendMessage`, {
        method: "POST", signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: o.chat_id, text: render(e) }),
      });
    });
  },
} satisfies KodelPlugin;
```

The event for a waiting gate:

```json
{ "v": 1, "id": "r_0mwq8k2x1_a7fd:41", "type": "gate_waiting", "ts": "2026-11-22T14:03:11.204Z",
  "project": "etude", "run_id": "r_0mwq8k2x1_a7fd", "title": "fix-login-timeout", "pipeline": "dev",
  "task_key": "TASK-9RZD", "node": "final-approval", "attempt": 1,
  "prompt": "Approve the change for merge", "decide_command": "kodel gate r_0mwq8k2x1_a7fd" }
```

Events of the first events stage, a pure projection of journal records (`projectEvents(records)` in `pipeline-core`, reading the
records as the store wrote them, so already redacted):

| Event | Fields besides `v`, `id`, `type`, `ts`, `project`, `run_id`, `title`, `pipeline`, `task_key?` |
| --- | --- |
| `run_started` | — |
| `step_failed` | `node`, `attempt`, `check_id?`, `message` |
| `gate_waiting` | `node`, `attempt`, `prompt`, `decide_command` |
| `gate_decided` | `node`, `decision`, `decided_by` (`person` / `agent`) |
| `change_waiting` | `change_hash` |
| `run_done` | `status` |

**Delivery: a cursor per plugin over the journals** (the journal is the outbox):

- A **delivery pass** reads, for each plugin with `events`, the journal records after its cursor, projects them,
  sends the matching events in order (`events.deliver`, 10 s each), and moves the cursor after each success. One
  pass at a time per project (a lock); a pass never blocks the run or a tool answer.
- **Who runs it**: the long-lived processes only. `kodel mcp` after each of its own journal writes and every few
  seconds while it lives; the node every serve cycle. Decision commands (`kodel gate`, `resume`, `ack`, the TUI, the
  dialog) load no plugin code; what they write is delivered by the next pass. A `gate_waiting` written by a
  `claude -p` worker is delivered by the node that started it, even though the worker's server is shutting down.
  With neither process running, events wait and go out when one starts (decision 4). Before it exits, `kodel mcp`
  runs one last pass, bounded like `stopAndWait`, so a `gate_waiting` it wrote just before the agent was closed
  usually goes out; a retry that falls due after that waits for the next start. A person who wants every
  notification on time keeps the node running.
- **At least once**: a failure is retried with backoff (1 min, 5 min, 30 min, then every hour, for 24 hours), then
  the event is skipped and logged. `id` (`<run_id>:<seq>`) is stable, so a handler can drop a repeat.
- **From now on**: a newly trusted plugin's cursor starts at the end of every journal; history is not replayed.
- **State**: the cursors and the retry queue are machine-local (`<state base>/plugins/<id>/delivery.json`, `v`
  and a codec), not history.
- **What leaves the machine**: run titles, step names, gate prompts, failure messages and the decide command. The
  store redacts secrets in them but keeps paths as they are, so `workdir` is not in the event. `trust` lists
  "receives" for an events plugin.

A reference plugin `notify` (a Slack-compatible webhook) could ship with Kodel, built only on the public API.

## Writing a plugin with the agent

A person asks their agent for a plugin ("send me a Telegram message when a gate waits"). The agent does all of
it except one step: making the plugin run inside Kodel's own processes, which is the person's `trust`.

```console
# the agent
$ kodel plugin new tg-notify --events --home          # or --project (default), --tracker, --tools
created ~/.kodel/plugins/local/tg-notify/{kodel-plugin.json,plugin.ts}
declared in ~/.kodel/config.yaml (not trusted: nothing runs until the person trusts it)

$ kodel plugin test tg-notify --event gate_waiting
manifest      ok
process       started (node 22.19.0), handshake api 1
event         gate_waiting (sample) → delivered in 412 ms
not trusted   the person runs: kodel plugin trust tg-notify

$ kodel plugin test linear --contract                 # a tracker: the conformance suite
$ kodel plugin test preview --tool status --args '{}'  # a tool: one call, the answer printed
```

```text
# the agent to the person
The plugin is ready and tested. To turn it on, run in your terminal:
  kodel plugin trust tg-notify --all-projects
then reconnect the MCP server (/mcp). It reads TG_BOT_TOKEN and talks only to api.telegram.org.
```

- **`kodel plugin test` is the agent's.** It starts the plugin process **as a child of the command that runs
  it**, so the agent's own sandbox and permission prompts apply to the plugin's code, as they would to `node
  plugin.ts`. Nothing reaches `kodel mcp`, the node or a worker, which run outside that sandbox; no trust
  record is read or written. That is why it needs no trust and gives the agent nothing it did not have.
- What `test` does: the checks of `manifestCheck`; a start with the handshake; then one of: `--contract` (the
  `taskAdapterContract` suite against the tracker, or against a recorded tracker with `--fixture`), `--tool <name>
  --args <json>` (one call; `needs: "run"` takes `--run <id>` or a sample run), `--event <type>` (a sample event
  of that type, or `--from-run <id>` to replay the projection of a real run without moving any cursor). The
  plugin gets the variables named in its manifest from the caller's environment, and `--env-file` for test values.
- **`kodel plugin new`** writes the folder (manifest, an entry with empty handlers, a `README.md` that says what the
  plugin may read and send) and, for tools and events, the config block. It never trusts. `--project` is the
  default; `--home` writes into the Kodel home and the user config. With `--tracker` it writes the folder only
  (into `~/.kodel/plugins/local/<id>/` by default) and prints the source entry: the person's settings are never
  the agent's to write, so the person adds it from the desktop app, the page or by hand.
- **Iterating** needs no person: write, `test`, fix, `test`. The person trusts once at the end. Every later change
  stops the plugin until the next trust, and `trust` then shows only the diff. That cost is the point: otherwise an
  agent that edits a plugin runs its own code outside its sandbox.
- **Through a pipeline**: a project plugin is a change like any other, so it can go through the project's
  pipeline. A check `kodel plugin test <id> --contract` (or `--tool …`) fits as a `command` check, and the final
  gate is where the person reads the plugin; `trust` follows the gate. A home plugin is outside the repository and
  is done without a run.
- **A skill**, `kodel-plugin` (as `kodel-design` is for pipelines), tells the agent the order (`new` → code →
  `test` → hand the person the trust command) and the rules: a self-contained folder with relative imports only,
  secrets as `*_env` names, nothing printed to stdout, the smallest `env`, `network` and `fs` that work, never
  edit `.kodel/config.yaml` beyond the `plugins` block it was asked for, and never write the person's settings.
- What the agent is told when it tries to use a plugin that is not trusted (`PLUGIN_UNTRUSTED`): that only the
  person can turn it on, with the command, so it tells the person instead of looking for a way around.

## Stored data

- **No run-format change in any stage.** No new journal event, no new field on a node or on a tool-call row, no new
  state of a run: a tool's run check reads the state, a tracker writes to the tracker, notifications read the
  journal.
- **New machine-local records**, each with `v` and one codec, a newer `v` refused with "upgrade kodel": the trust
  record, the delivery state. Before the first release they change in place, like every other format (AGENTS.md,
  "Direction and compatibility"): no readers of an old shape, no golden fixtures of one.
- **The person's settings** gain the plugin keys of a source entry (`from`, `options`, `pass_env`) in the same
  version bump as `tasks.sources`; an old file is refused plainly, as today.
- **Kodel's local provenance record** for tasks an agent creates in a source without provenance belongs to the
  per-source policy work, not to this design.
- **A plugin's own data** is in its `storageDir`; it versions it.

## Errors

New codes (additions to `ERROR_CODES`):

| Code | When | `details` |
| --- | --- | --- |
| `PLUGIN_NOT_FOUND` | `from` does not resolve, a package is not installed | `plugin`, `from`, `command?` |
| `PLUGIN_UNTRUSTED` | no record, or the code, manifest or config block changed | `plugin`, `changed: ["code" \| "manifest" \| "config"]`, `command` |
| `PLUGIN_API_UNSUPPORTED` | `api` outside the host's range | `plugin`, `api`, `supported` |
| `PLUGIN_INVALID` | bad manifest, unknown key, id differs, an import leaves the folder, a handler missing or undeclared, a package with dependencies | `plugin`, `issues` |
| `PLUGIN_FAILED` | a call threw, passed its deadline, or the process died; no Node | `plugin`, `plugin_code?` |
| `PLUGIN_TRUST_NOT_ALLOWED` | a trust call from a paired device on a node that does not allow it | `plugin`, `command` |

A tracker keeps the `TASK_*` codes with `details.plugin`. An answer with `PLUGIN_UNTRUSTED` or `PLUGIN_NOT_FOUND`
tells the agent that only the person can fix it and gives the command.

## Testing

`@kodel-ai/plugin-testkit` (public) gives an author:

- `startPluginForTest(path, { options, env })`: starts the real plugin process on the folder (no trust), returns a
  client for the three surfaces.
- `taskAdapterContract` (exists in `@kodel-ai/testkit`) runnable against that client.
- `manifestCheck(path)`: what `trust` and `doctor` check (schema, subset of JSON Schema, self-contained folder,
  handlers match the manifest).

Kodel's own tests: a fixture plugin per source under `fixtures/plugins/` (a neutral tracker folder in `.ts` in
stage 1; a packed package and a home folder with the later stages), the plugin process against the built artifact
on plain Node, `taskAdapterContract` through the process and through `TaskService` beside the local tracker, the
trust refusals, delivery across a killed process, and the decision tests below. Stage 1 needs only
`startPluginForTest` and the contract over it (task 6 in part); the rest of the testkit comes with `kodel plugin
test`.

## Kodel Server

The server runs the same plugin folders through the same protocol, in its own runner (a container or a worker
pool), with trust granted by an administrator. Since Kodel already runs plugins out of process over a versioned
protocol, the server reuses the plugin, the protocol and the proxy adapter, and only replaces how the process is
started and where secrets come from.

## Decisions for the log

**T-47 — A plugin is a folder or package with a static manifest, run in its own Node process over a versioned
protocol, from a package, the project or the Kodel home.** Tests of stage 1: `t47_project_ts_plugin_runs_without_build`,
`t47_import_outside_folder_refused`, `t47_api_outside_range_refused_with_both_versions`,
`t47_handler_without_declaration_refused`, `t47_stdout_noise_kills_plugin_not_server`,
`t47_deadline_kills_plugin_process`, `t47_crashing_plugin_leaves_server_serving`,
`t47_plugin_source_beside_local_tracker` (a `plugin:<id>` source and the local tracker in one `TaskService`, routed
by key), `t47_untrusted_source_leaves_other_sources_working`, `t47_source_policy_checked_before_plugin_call`
(`create`/`transition` refused without a call to the plugin), `t47_unbuilt_surface_refused_naming_it` (a manifest
with `ui`), `t47_git_source_fetched_without_hooks_or_submodules`. Tests of the later stages:
`t47_package_plugin_runs_from_artifact_on_node`, `t47_home_plugin_applies_to_listed_projects`,
`t47_same_id_in_settings_and_config_refused`, `t47_tools_list_fixed_from_manifest`,
`t47_worker_allowed_plugin_tools`, `t47_event_delivered_after_writer_was_killed`,
`t47_decision_commands_load_no_plugin`. Refuted if a real plugin (a tracker of the person's company, the preview
tools, the Telegram notifier) cannot be written without importing Kodel at run time, if a plugin can make `kodel mcp`
or the node fail, if a failing tracker plugin takes the local tracker down with it, or if a supported plugin stops
loading after a minor Kodel update.

**T-48 — Declaring a plugin never runs it; a person's trust of its exact code, manifest and config does.** Tests of
stage 1: `t48_declared_untrusted_plugin_not_started`, `t48_changed_code_not_started`,
`t48_changed_options_not_started`, `t48_changed_source_policy_not_started` (a changed `create`, `transition`,
`prefix` or `pass_env`), `t48_verified_copy_is_what_runs`, `t48_trust_runs_no_plugin_code`,
`t48_trust_refuses_without_terminal`, `t48_trust_refuses_under_kodel_engine`,
`t48_trust_store_beside_not_inside_history_base`, `t48_node_worker_does_not_inherit_plugin_env`,
`t48_pass_env_reaches_worker_only_when_trusted`, `t48_project_config_cannot_choose_a_task_source`,
`t48_no_tool_or_config_switch_writes_trust`, `t48_device_trust_refused_unless_node_allows`,
`t48_device_trust_records_the_device`, `t48_trust_call_refused_when_hashes_changed_since_shown`,
`t48_trust_from_devices_switch_changed_only_on_node`, `t48_plugin_added_from_window_not_started_before_trust`,
`t48_git_source_pins_commit`, `t48_secret_store_write_only_and_outside_history_base`,
`t48_secret_reaches_plugin_process_only`. Tests of the later stages: `t48_changed_tool_description_not_started`,
`t48_install_checks_registry_integrity`, `t48_plugin_test_runs_as_child_of_caller_and_reads_no_trust`,
`t48_plugin_new_declares_but_never_trusts`. Refuted if code from a repository or a package runs in a Kodel process
without a matching record, or a plugin runs with a source entry other than the one trusted, **for an agent that can
write only the repository and the history base** (the person's settings included). An agent with an unsandboxed
same-user shell is outside this decision, and the docs say so.

**T-48 as revised on 2026-12-07 (decided by the person): the policies of a source are outside the trust.** `create`,
`transition` and the new `autostart` (`off | all | { labels, match: any | all, status? }`: which tasks of the source
the node starts on its own) are no longer part of the trust hash, which pins `from`, `prefix`, `options` and the rest
of the entry. They live in a record of the node, `<state base>/trust/<project folder>/_policies.json` (format 1, codec
`pipeline-core/src/plugins/policies.ts`, fixtures `fixtures/policy-formats/`), beside the trust records and outside the
history base an agent's sandbox opens, and only a person changes them: the window's plugin settings
(`POST /v1/projects/{id}/sources/{source}/policies`, written to the audit) or `kodel plugin policy` on the node. No tool
of an agent writes them, and the settings file no longer decides them: its `create` and `transition` are only the
first value, read until the node keeps its own (at `add` and at `trust` it writes them). So a change of a policy never
turns a plugin off, and the protection T-48 gave them holds by where they are kept instead of by the hash. A trust
record written before the revision hashed the whole entry: it still matches, and while it does, the settings' policies
it pinned stay in force; an edit of them is then a change of what was trusted, as before. The test
`t48_changed_source_policy_not_started` is replaced by `ghpol_policy_change_keeps_trust` (a changed `prefix` still
stops the plugin: `pc62_changed_source_entry_not_started`), with `ghpol_policy_not_writable_from_project_settings_file`,
`ghpol_options_change_resets_trust` and
`ghpol_trust_record_written_before_the_change_still_holds_and_pins_the_policies`. Refuted if an agent that writes only
the repository and the history base (the person's settings included) changes who may create or move tasks, or which
tasks start on their own.

## Stages and tasks

Stage 1 is **a tracker plugin as a task source**, and nothing else: no package source, no tools, no events, no
Windows work. It needs the several-task-sources work first: without it, a tracker plugin would replace the local
tracker of the project. None of the stages changes the run format.

| # | Task | Stage | Depends on | Size |
| --- | --- | --- | --- | --- |
| 1 | `@kodel-ai/plugin-api` types; manifest schema (zod, in `pipeline-core`), JSON-Schema subset and its conversion; `PLUGIN_API_SUPPORTED`; error codes. One schema for every surface; stage 1 takes manifests with `tasks` only (`tools`, `events` and the reserved `ui` are `PLUGIN_INVALID` naming the surface until their stages) | 1 | — | M |
| 2 | Declaration: the plugin keys of a source entry (`from`, `options`, `pass_env`) in the person's settings, next to the several-sources shape; later, `plugins:` in the project config (person-owned: `AGENTS.md`, deny rules) and `~/.kodel/config.yaml` | 1 (source entry); 2-3 (config blocks) | several task sources | S |
| 3 | Plugin process: `kodel-plugin-host` bundle, protocol, handshake, cancel, kill on deadline, stdout guard, `--permission` flags, Node lookup (macOS and Linux) | 1 | 1 | L |
| 4 | Trust: store outside the history base, record codec, tree/manifest/source-entry hashes, verified copies, `kodel plugin trust|untrust|ls|doctor` for folder and git sources | 1 | 1, 2 | L |
| 5 | `kodel plugin install`: `npm pack`, registry integrity, self-contained check, unpack into the Kodel home | later | 4 | M |
| 6 | Plugin testkit: `startPluginForTest` and `taskAdapterContract` over it (stage 1); `manifestCheck` and publishing (later) | 1 (part) | 3 | M |
| 7 | Tracker: proxy adapter per `plugin:<id>` source in `openTaskService`, stand-in for an untrusted source, the source policy before the call, `details.plugin`, project redaction rules in `TaskService`, the node's serve work without a tracker | 1 | 3, 4, 6, per-source policy | M |
| 8 | Reference tracker plugin (Linear or GitHub Issues) | later | 7 | L |
| 9 | MCP tools: from manifests at server start, `needs: run`, answer bounds and redaction, worker allow-list, surface fingerprint, instructions section | 2 | 3, 4 | M |
| 10 | Events: `projectEvents` in `pipeline-core`, delivery pass with cursors, lock, retries, delivery-state codec; run by `kodel mcp` and the node | 3 | 3, 4 | L |
| 11 | Reference `notify` plugin (Slack-compatible webhook); Telegram example in the docs | 3 | 10 | S |
| 12 | `docs/plugins.md`: sources, the threat model, trust, the surfaces, writing a plugin; `AGENTS.md` lines. Stage 1 writes the tracker part | each | each | S |
| 13 | `kodel plugin new` (templates per surface, project or home) and `kodel plugin test` (`--contract`, `--tool`, `--event`, `--from-run`, `--env-file`) | later | 3, 6 | M |
| 14 | Skill `kodel-plugin` for the agent; the `PLUGIN_UNTRUSTED` answer text; the pipeline-check example in the docs | later | 13 | S |
| 15 | The node: drop plugin variables from the environment of every worker it starts (claude terminal and sdk; codex and opencode keep their allow-lists), `pass_env` of the source; secrets recipes (systemd `EnvironmentFile`, launchd) in `docs/daemon.md`, `kodel daemon unit` naming an environment file | 1 | 4, 7 | S |
| 16 | Windows: tree kill and Node lookup for the plugin process, `--permission` paths, a Windows CI job for the plugin tests | 2 | 3 | M |
| 17 | `kodel init` and the docs: the sandbox folder to open (`<base>/projects/<id>/`, not the base); the reminder in `doctor` | 1 | 4 | S |
| 18 | The window: a Plugins screen of the node (add from a git url or a folder, update, remove, the options form drawn from the manifest, secrets, the trust summary and diff, trusted or not with the command for the person); a plugin source in the project's settings; the readiness says whether each plugin source is trusted and answers `verify` | 1 | 7, 19, 20, 21 | L |
| 19 | Git source: fetch at a commit (no hooks, no submodules, the node's credentials), `//path`, refs resolved to commits, update beside the running one, removal of unused commits; `kodel plugin add|update|rm` | 1 | 4 | M |
| 20 | The node's secret store: record and codec, mode 0600 outside the history base, write-only, values to the plugin process only, dropped from workers with task 15, redaction of the values; `kodel plugin secret set|clear` | 1 | 3 | M |
| 21 | The node's API for plugins (`/v1/plugins…`, the trust call included) and its contract in `node-client`; the audit of each call; the settings call takes plugin sources; `plugins.trust_from_devices` in the registry and `kodel plugin trust-from-devices on\|off` | 1 | 4, 19, 20 | M |
| 22 | The UI surface: decide how it runs (open question 3), then the client side, the manifest's `ui` key and its trust rows | later | 21 | L |

Order of stage 1: 1, then 3 and 4 in parallel (2 beside 4, once the several-sources shape has landed), then 7 with the
part of 6 its tests need, 19 and 20 beside it, then 21, 15 and 17, and last 18, with 12 written along the way. Stages 2 (tools, Windows) and
3 (events) follow the tracker, in either order.

Later: the package source (5) and the reference tracker (8); `kodel plugin new|test` and the skill (13, 14); tools
limited to steps (`tools:` on a node) and plugin provenance on tool-call rows (both run-format changes); task events
and `worker_gave_up`; check kinds (provenance in the journal, kept snapshots that tolerate an unknown kind); redaction
rules and agent-history collectors from plugins; agent-hook handlers (after TASK-R7AF); an external MCP server proxied
as a plugin; node kinds. Storage backends are not a plugin surface.

## Open questions

1. **Windows in stage 1?** Decision 5 says Windows is supported; revision 3 moves its work (task 16) to stage 2, so
   that the first tracker, which runs on a Linux or macOS node, is not held up. Until then a plugin source on a
   Windows node is refused with a plain message. Confirm, or keep task 16 in stage 1.
2. **Where the later surfaces are declared on a node.** Tools in the project config and notifications in the user
   config were decided before nodes; a node may want notifications in its registry or per project in the person's
   settings. Decide when stage 2 or 3 starts.
3. **How a UI extension runs.** Places Kodel draws itself from data the plugin's node part returns, or the
   plugin's own code in an isolated frame of another origin with a narrow message API. Decide when the UI surface
   is built; until then only the key `ui` is reserved.

## Revision 2: what the review found and what changed

An independent review of the first draft (in-process plugins) and a survey of comparable tools (OpenCode, Claude
Code plugins, VS Code, Terraform/go-plugin, Backstage, ESLint, MCP gateways, npm supply-chain incidents of 2025)
led to these changes:

| First draft | Problem found (checked against the code) | Now |
| --- | --- | --- |
| plugins in-process in `kodel mcp` | stdout is the MCP stream; no `uncaughtException` handler outside the hook binary; a sync loop cannot be timed out; the decider is in the same heap | a child process per plugin from v1 |
| manifest exported by the entry | `trust`, `ls`, `doctor` would run untrusted code | static `kodel-plugin.json` |
| trust pins the code only | changing `options` (a token variable, a URL) re-targets a trusted plugin silently | code + manifest + config block pinned |
| trust and cache mixed with the history base | `~/.kodel` with `storage: home` is what an agent's sandbox opens | own folders `~/.kodel/trust/`, `~/.kodel/verified/` beside `projects/`; the sandbox opens `projects/<id>/` only; threat model stated |
| hash cached by mtime, `--dev` trust | same-size edit plus `utimes` passes; `--dev` is standing code execution | re-hash the verified copy at each start; no `--dev` |
| `host.z` (zod) in the API | a zod major becomes a plugin-API major | JSON Schema subset in the manifest |
| npm install with dependencies | install scripts, unpinned trees | `npm pack` + registry integrity, self-contained packages only |
| `tools:` on nodes, provenance on tool-call rows, `PLUGIN_NOT_LOADED` in runs | each is a stored-format change (node shapes and tool-call rows are strict) | cut from v1; listed for later |
| plugin tools invisible to workers | the worker allow-list is built from the built-in tools | allow-list includes manifest tools |
| events fired by the writing process | every decision command would load plugins; a worker's `gate_waiting` fires while its server shuts down | cursor per plugin over the journal, delivered by `kodel mcp` and `kodel serve`, at least once |
| adapter options in `tasks.adapters.<kind>`, bare adapter name | two places for options; collides with a later built-in | `plugins.<id>.options`, `tasks.adapter: plugin:<id>` |

## Revision 3: tasks always on, several task sources, the node

| Revision 2 | What changed since (checked against the code and the docs) | Now |
| --- | --- | --- |
| a tracker declared in `.kodel/config.yaml` (`plugins.<id>`, `tasks.adapter: plugin:<id>`) | `tasks.adapter` and `tasks.adapters` are refused in the project config; the task settings are the person's, kept by the node under its state base (PR #88, `docs/tasks.md`) | a tracker is a source entry `kind: plugin:<id>` of `tasks.sources` in the person's settings, with `from`, `options`, `prefix`, `create`, `transition`, `pass_env` |
| decision 1: only the project chooses its tracker | decided on 2026-12-05: the local tracker is always on, an external tracker comes beside it, `create` and `transition` per source | decision 1 replaced; a shared node gives everyone on it the same sources |
| one adapter per project | several sources routed by key | a proxy per plugin source; an untrusted or failing plugin leaves the other sources working |
| `allow_create` / `allow_transition` thought of as plugin options | the source keys `create`, `transition` | policy checked by the proxy before the call; forced fields (space, component) stay plugin options, enforced in `list`, `get`, `update`, `resolveKey` |
| trust pins `from`, `options`, `projects` | the settings sit in the history folder an agent's sandbox may open | trust pins the whole source entry, so an edit of it stops the plugin |
| `kodel serve` restarts plugins, drops secrets, `serve.pass_env` | `kodel serve` is now the serve work of the node, `kodel daemon`; the `serve` block is committed config, the repository's | the node does it; `pass_env` moves into the source entry (pinned); secrets come from the node's environment (systemd `EnvironmentFile`, launchd) |
| trust in `~/.kodel/trust/`, only from a terminal | the state base may be `KODEL_STATE_DIR`; a node may be remote and driven from the desktop app | `<base>/trust/` of the node's base; trust in a terminal on the node's machine, from that machine's window, or from any paired device where the node allows it ("the shape of plugins", 4) |
| v1 = all three surfaces, Windows included | the first real plugin is a tracker on a Linux node | stage 1 = the tracker and its installation from the window (tasks 1, 3, 4, 7, 15 with 2, 6 in part, 12, 17 and the new 18-21); tools, events, packages and Windows later |
| a plugin came from a folder, the project or npm; set up from a shell | the person adds plugins from the desktop app, also to a remote node | a git source at a commit, the node's secret store, `/v1/plugins…` and a Plugins screen; trust stays the one step that runs code |
| three surfaces, each described on its own | plugins will extend the UI and more | one mechanism with surfaces as manifest keys; `ui` reserved, its code runs in the client, never as code of the page |
| fixtures of old record formats | no backward compatibility before the first release (AGENTS.md) | records change in place; no fixtures of old shapes |
