# Plugins

A plugin extends Kodel from outside the repository of Kodel: a **task tracker** your company runs, served as a task
source beside the local tracker, a code host, or **tools** an agent may call, served as a connector
(`docs/connectors.md`, "Your own tools: a plugin"). The design, with what comes later (notifications,
the UI), is [`docs/plans/plugin_design.md`](plans/plugin_design.md); this page is what works now (TASK-PC62).

One mechanism for every kind of extension: a plugin is a folder with a static manifest, `kodel-plugin.json`, and an
entry module. It runs in **its own Node process**, never inside Kodel, and **only after a person trusted it**.

## A tracker plugin as a task source

A project's task sources are your settings of the project, kept by the node (`docs/tasks.md`, "Where tasks are
kept"). A plugin is one more source, `kind: plugin:<id>`:

```yaml
# <state base>/projects/<project_id>/settings.yaml (or checkouts/<key>/settings.yaml): yours, never committed
version: 3
tasks:
  sources:
    - kind: local
      prefix: KDL
    - kind: plugin:acme-tracker
      from: git:git@git.example.com:tools/acme-tracker.git#4f2c9e1d0a6b…   # the full commit; or a folder on the node
      prefix: ENG                       # the part of its keys before the dash
      options:                          # checked against the plugin's manifest
        base_url: https://tracker.example.com/api/v1
        token_env: ACME_TRACKER_TOKEN   # the name of a variable, never the token
        space: ENG
  default_create: local
```

- The local tracker stays on. A key goes to the source that owns its prefix; `task_list` shows both, each task with
  its `source`.
- A source that is not trusted, missing or broken does not take the others down: its keys answer why
  (`PLUGIN_UNTRUSTED` with the command, `PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`), and everything else works.
- Who may create tasks in a source, who may move their status and which of its tasks the node starts on its own are
  its **policies** (below), kept by the node, not in this file. `create` and `transition` are checked before the
  plugin is called; `off` never reaches the tracker.
- Nothing of a particular tracker is in Kodel or in your project: its name is only in your settings.

## The GitHub plugin bundled with kodel

Kodel ships one plugin of its own, `github` (`plugins/github/` in this repository, `dist/plugins/github/` beside the
built `kodel.js`, its entry turned into JavaScript there: npm puts kodel under `node_modules`, where Node strips no
types). It is a plugin like any other (its own process, its manifest, the same contract), but its code is
trusted with kodel: a source `from: builtin:github` without options needs no trust record, and the trust summary says
`bundled with kodel <version>`. A source of it that gives options (`api_url`, `web_host`) says where it talks and where
the node's GitHub sign-in goes, so the person trusts that source like any other (`kodel plugin trust github`, or the
Review step of the window); its record pins the source, not kodel's code, and a change of its options turns it off until
it is trusted again. A GitHub Enterprise source added before this rule is untrusted until the person trusts it.

```yaml
    - kind: plugin:github
      from: builtin:github
      prefix: GH                        # GH-12 is the issue #12
```

Its policies (who creates tasks there, who moves them, which start on their own) are kept by the node: see
"Policies" below.

- **Tasks**: the issues of the project's own repository, the first GitHub remote of its checkout (`origin` first);
  there is no `repo` option. Statuses Open, In progress (the label `in progress`), Closed and Not planned; the other
  labels are the task's labels (`capabilities.labels`: a task is created and changed with them, the list filters by
  one, and the source's Autostart can wait for one); the runs of a task are comments marked `<!-- kodel:run … -->`.
  Such a mark counts only in a comment written by the node's own GitHub login: anyone can write the same text in a
  comment of their own, and it ties no run to the task. The list reads the newest 1000 issues of the repository (and
  says so when there are more).
- **Code host**: pull requests, their checks and merges (below) for every remote on `github.com`, with no source to
  add: when no trusted plugin of the project names the host of a remote, the bundled one serves `github.com`.
- It uses the node's GitHub sign-in at every request (`credentials: ["github"]`), sent only to the API's own origin.
  Options: `api_url` and `web_host` for a GitHub Enterprise server; `api_url` must be an `https` address, and a source
  with options needs the person's trust (above).
- Added as a task source like any plugin, with `builtin:github` for its place: `kodel plugin add builtin:github
  --prefix GH`, or the folder `builtin:github` in the window's add form.

## The code host surface

A plugin may serve a **code host** beside a tracker, or alone: `"code": { "hosts": ["github.com"] }` in its manifest
names the hosts of the remotes it serves, and `host.code.provide(impl)` registers the methods of the contract
`CodeHost` (`packages/pipeline-core/src/code.ts`): `resolveRepo`, `defaultBranch`, `findPr`, `openPr`, `getPr`,
`checks` (every check of a commit, each with `required` from the branch's protection and rulesets, and
`required_known: false` when those cannot be read), `failedLogs` (the tail of each failed check's log, 64 KB at
most), `rerunFailed`, `ready` and `merge` (of exactly `expect_head_sha`: a head that moved is refused, never merged).
`host.project.repos` lists the git remotes of the project's checkout, so a plugin needs no option to name its
repository. The engine reads every answer against the contract, so a plugin that answers something else fails
closed with `CODE_ADAPTER_FAILED`. Push is not part of it: the node does it. What the engine does with a code host
(the nodes `pr`, `ci` and `merge`, the push, the gate, the agent's CI tools) is in `docs/code-host.md`.

The node picks the code host of a remote (`openCodeHost`): the trusted plugin source of the project whose
`code.hosts` holds the remote's host, else the bundled GitHub plugin for `github.com`. A source that names the host
but is not trusted is refused with its reason, never replaced by the bundled one.

## Policies

Every task source, the local tracker included, has three policies:

| Policy | Values | Default |
| --- | --- | --- |
| `create`: who may create tasks there | `off`, `person`, `agent` | `agent` for the local tracker, `off` for a plugin |
| `transition`: who may move their status (`agent` lets the engine's `tasks.on_run` move it too) | `off`, `person`, `agent` | the same |
| `autostart`: which of its tasks the node starts on its own | `off`, `all`, or `{ labels: [...], match: any \| all, status?: <status> }` | `all` for the local tracker, `off` for a plugin |

- **Kept by the node, changed only by a person** (T-48 as revised on 2026-12-07): in the record
  `<state base>/trust/<project folder>/_policies.json`, beside the trust records and outside the history base an agent's
  sandbox opens. The window's plugin settings (**Task sources**) and `kodel plugin policy` on the node change them; the
  window's change is written to the node's audit. No tool of an agent does, and the settings file does not decide them.
- **A change never resets trust.** The trust pins the code, the manifest and the source entry without its policies.
- **Your earlier settings keep working.** A source whose `create` and `transition` sit in `settings.yaml` (as before
  this change) keeps those values until the node keeps its own: adding a plugin and trusting it write them to the
  node's record. A trust given before this change still holds and, while it does, pins those values in the file, as it
  did.
- **`autostart`** is checked by the core where the daemon chooses what to start, for every tracker alike; the plugin
  takes no part in it. A task it does not take stays in the backlog, and a person still starts it by hand. It comes on
  top of the approval rule, not in its place: a task an agent made or changed still waits for `kodel task approve`.
  Labels compare without case. A condition by labels needs a tracker that keeps labels (`capabilities.labels`; the
  local tracker does); for one that does not, the window and the command refuse it.

```bash
kodel plugin policy                                   # every source and its policies (only reads)
kodel plugin policy github --autostart kodel,ready --match all --status todo
kodel plugin policy local --create person --autostart off
```

## Adding one from the window

The project's settings in the desktop app or the page have a **Plugins** section:

1. **Add** from a git repository (a url, a branch, tag or commit, and the folder inside it) or from a folder on the
   node. The node fetches it with its own git credentials (no hooks, no submodules), keeps the commit, reads the
   manifest, and adds the source. Nothing runs.
2. **Options**: a form drawn from the manifest's schema. Options that do not fit keep the plugin off.
3. **Secrets**: the section lists the variables the manifest reads and whether each is set. They are the project's
   secrets, set on its Secrets screen (below), by name; a plugin keeps none of its own.
4. **Review and turn on**: what it reads, the hosts it talks to, what it receives, its source settings, its options
   and the hash of its code. Turning it on is trust (below).

The same from a shell on the node:

```bash
kodel plugin add git@git.example.com:tools/acme-tracker.git --ref main --prefix ENG --option space=ENG
kodel secret set ACME_TRACKER_TOKEN                          # type the value (not shown), then Enter
kodel plugin trust acme-tracker
kodel plugin doctor
```

`kodel plugin update <id>` fetches the latest of the ref (or `--ref`), `kodel plugin rm <id>` removes the source, its
trust and its policies (the project's secrets stay), `kodel plugin ls` and `kodel plugin doctor` only read.

`kodel plugin doctor` checks each source: its trust, its options, its secrets, the node's GitHub sign-in when the plugin
uses it, and the tracker's own `verify` (a trusted plugin is started for it). `--json` gives the report the window reads
from `GET /v1/projects/{id}/plugins/doctor`: when a source has a problem, the project's board shows a banner with a link
to its plugin settings.

## Developing a plugin on the node

A plugin can be developed on the node itself (TASK-YX58), with an agent, and used by the version a person accepted.
This is the way to write your own tools, tracker or code host without a repository of their own.

```bash
kodel plugin dev new weather            # a working folder, with a plugin of tools to start from (or --from <folder>)
kodel plugin diff weather               # what accepting it now would make: the next version, the files, what it reads
kodel plugin accept weather --note "…"  # the person: shows the same, asks, then makes v1
kodel plugin versions weather           # v1, v2, …: each named plugin:weather@v<N>
kodel plugin dev restore weather --to v1   # the person: the working folder holds v1 again
```

On disk, in the state base:

| | |
|---|---|
| `plugins/dev/<id>/` | the working folder: the files of the plugin as they are being written |
| `plugins/repos/<id>.git/` | its repository: one commit and one tag `v<N>` per accepted version |
| `plugins/versions/<id>/v<N>/` | the copy of version N that runs |
| `trust/plugins/<id>/v<N>.json` | the person's acceptance of version N: its commit and the hashes of its code and manifest |

- **The working folder is the one folder of the state base a sandbox opens** (`docs/sandbox.md`, "The working folder
  of a plugin"), to the session that develops that plugin. The repository, the copies and the records are closed to it,
  as the rest of the base is.
- **The repository is kept apart from the working folder.** kodel runs git on it outside any sandbox, so a `.git` an
  agent could write (a hook, a config with `core.fsmonitor` or a filter) would run with the node's rights. Every git
  call names the repository and the working folder, reads no system or global config and runs no hook; a `.git` in
  the working folder is a file of the folder like any other and is never part of a version.
- **Accepting is one step.** The files of the working folder are written into the repository as a tree (ignored files
  too: the version is the folder as it was tried), and that tree is what the person is shown: what changed since the
  last version, the diff, what the plugin reads, where it talks. Their yes commits exactly that tree, tags it `v<N>`,
  keeps its copy and writes the record; a folder that changed since it was shown is refused. A link in the folder is
  refused, as in any plugin.
- **A version is trusted on the whole node by its acceptance.** A place that uses it names it: `from:
  plugin:<id>@v<N>` in a task source or a code host of a project's settings, `--plugin plugin:<id>@v<N>` for a connector
  (which the person still approves and grants, `docs/connectors.md`). It needs no `kodel plugin trust` per project.
  Before each start its copy is hashed again; one that is missing or changed is made again from its tag, and one that
  still does not match the record does not run.
- **Going back** is naming an older version where the plugin is used. `dev restore` puts an older version's files
  back into the working folder, to go on from there; nothing accepted is lost.
- Publishing a plugin to a git repository or to Kodel Server comes later.

### The session that develops it

A person develops a plugin by talking to an agent about it: a session of the node, like a conversation with a
manager, named `kp-<n>` in the place of that plugin (its working folder is the place's root). The first message starts
it, the next ones continue it; idle, it frees its process, and a message continues it.

- **It runs in the node's sandbox**, its area the plugin's working folder (`docs/sandbox.md`, "The working folder of a
  plugin"): it reads and writes that folder and nothing else of the state base. With `executor.sandbox.mode: none` it
  runs as any session there does, but **without a shell**: nothing would hold a command to the working folder, so
  `Bash` is not given and is refused (its file tools stay, and are not held to the folder either).
- **Its tools:** the file tools and, in the sandbox, a shell (claude's `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`),
  and the tools of `kodel mcp --role plugin-dev --plugin <id>`, which its holder runs outside the sandbox:
  - `plugin_check`: the folder as accepting it now would read it (the next version, the files changed, what it reads,
    where it talks, its tools), or why it cannot be accepted; no code runs;
  - `plugin_try_tool`: one tool of the folder as it is, with the arguments given, in the plugin's own process under
    Node's `--permission`, with no secret. It runs a private copy of the folder, made for that one try, inside the
    node's sandbox (the session's own code is not trusted, so the try is not either), and it is refused while the
    node's sandbox is off (`executor.sandbox.mode: none`): then `kodel plugin test --tool` at a terminal is the
    person's way to try it;
  - `plugin_versions`: the versions the person accepted.

  It has no subagent, no web tool, no decision tool, and the person's commands are refused to its shell.
- **Its rules** are the skill `kodel-plugin`, the first part of its prompt (`packages/cli/src/plugin-dev-rules.ts`):
  what a plugin is, its manifest, its limits, and how to work: say what will be built, write in small steps, check and
  try after each, and tell the person when it is ready. It never accepts a version: the person does.
- **The engine** is claude (the node's default), signed in for the sandbox (`kodel agent login claude`).

The window reaches all of it over the node's API (a paired device only; `POST …/accept` names the device in the record):

| Route | Answer |
| --- | --- |
| `GET /v1/node/plugins/dev` | `{plugins: [{id, last?, changed, problem?}]}`: `changed` is the count of files changed since the last version, `null` when the folder cannot be accepted |
| `POST /v1/node/plugins/dev` `{id, description?}` | `{plugin}`: a working folder with a plugin of tools to start from, and its repository |
| `GET /v1/node/plugins/dev/{plugin}` | `{check: {next, last?, tree, changes, summary, tools, diff}}`: what accepting it now would make |
| `POST /v1/node/plugins/dev/{plugin}/accept` `{shown, note?}` | `{version}`; `409 changed_since_shown` when the folder is not the `tree` shown |
| `GET /v1/node/plugins/dev/{plugin}/versions` | `{versions: [{version, ref, commit, accepted_at, by, note?, manifest_version}]}` |
| `POST /v1/node/plugins/dev/{plugin}/restore` `{version}` | the working folder holds that version again |
| `GET`, `POST /v1/node/plugins/dev/{plugin}/sessions` `{text}` | the conversations about the plugin, or a new one |
| `GET /v1/node/plugins/dev/{plugin}/sessions/{session}`, `…/events` (a stream), `POST …/send` `{text}`, `…/interrupt`, `…/stop` | as for a manager's conversation (`/v1/managers…`, `docs/daemon.md`) |

### The Plugins window

**Plugins** in the left column of the window lists the plugins developed on the node, each with its state (No version
yet, `v<N>`, Changed since `v<N>`, Needs attention with the reason). **New plugin** asks what it is (tools for agents, a
task tracker, a code host) and what it should do, picks a name from those words (the person may change it), creates the
working folder and starts the first conversation with that text.

A plugin's screen is the conversation in the centre and, beside it:

- **Version**: what accepting the folder now would make, read again after each turn of the agent: the next version,
  the files changed, what it may do (its tools, the variables it reads, where it goes, the sign-ins it gets), the diff in
  a fold, a note, and **Accept v<N>**. A folder changed after it was shown is refused and shown again.
- For a plugin of tools, the last version as a connector of the catalog: **Add to connectors**, or **Use v<N>** when the
  connector of the same id runs another version; the connector then waits for the person's approval of its tools
  again (`docs/connectors.md`). A connector of the same id from another source is left alone.
- **Accepted versions**: each with its date, who accepted it and its note; **Use** moves the connector to it (a rollback
  is using an older version), **Restore files** puts its files back in the working folder to go on from it (what the
  folder has that is in no version is lost, and the window asks first).
- **Conversations**: the earlier conversations, and **New** for another one on the folder as it is.

### When an agent proposes a plugin

An agent that sees a plugin would help says so to the person instead of writing one: the node's manager with
`manager_propose_plugin {kind, idea, why, project?}`, the agent of a run with `pipeline_propose_plugin {kind, idea, why,
run_id?}`. `kind` is `tools`, `tracker` or `code-host`. The proposal is kept on the node, its words redacted, in
`<state base>/plugins/proposals/<id>.json` (20 at most wait at once), and nothing is created or started.

In the manager's conversation the proposal is a card (`ui://kodel/plugin-proposal`), shown by `manager_propose_plugin`
itself (`show_plugin_proposal {proposal}` shows it again while it waits): the kind, who proposed it, and the agent's own
words, marked as such, with **Start developing** (the Plugins window, New plugin filled from it) and **Dismiss**; once the
person is done with it the card says so. It is the one card that shows an agent's words, since they are what is judged;
the node redacted them when it kept the proposal.

The Plugins window shows them above the list, under **Proposed by agents**, with who proposed it, for which project and
why; the count beside **Plugins** in the left column says how many wait. **Start developing** opens New plugin filled with
the proposal (the reason goes with the first message to the agent) and is done with the proposal once the conversation
starts; **Dismiss** is done with it. The calls: `GET /v1/node/plugins/proposals` and `DELETE
/v1/node/plugins/proposals/{proposal}` (a paired device).

## Trust

A plugin runs only after a person trusted its **exact code, manifest and source entry** (`from`, `prefix`, `options`;
not its policies, above). Any change of any of them turns it off until it is trusted again; `trust` then shows what
changed, and the files that changed.

- From a terminal on the node's machine: `kodel plugin trust <id>`. From the window: the button, on this machine's
  node or a remote one. A paired device has the rights of the node's socket (TASK-PSBC, `docs/web.md`); the record
  and the audit name the device. A stolen device credential can therefore run code on the node; revoking the device
  (`kodel web revoke`) ends that.
- The window sends back the hashes it showed; a plugin that changed in between is refused, not trusted.
- The records are in `<state base>/trust/`, the copies that run in `<state base>/verified/`, beside and never inside
  the history base `<state base>/projects/`. An agent's sandbox opens `<state base>/projects/<project_id>/` only: one
  opened for the whole state base can write the records.

What this holds against: a cloned repository, a pulled branch, an agent that writes only the repository and its
history folder (your settings included). It does not hold against an agent with an unsandboxed shell of your user.

## Secrets

A project's secrets (TASK-PSBC) are one store and one screen for everything of the project that needs a token or a
password: the window's **Project → Settings → Secrets**, or `kodel secret ls|set|rm` in a terminal on the node.

- **Kept by the node, for one project.** `<state base>/secrets/projects/<project>.json`, mode 0600, beside and never
  inside the history base and every repository. Another project of the same node, and its agents, never see it.
- **Written, never read back.** A secret has a name (`GITHUB_TOKEN`), a value that is never shown again, who set it
  (`local`, or the device) and when, and its expiry where you give one. The window sees only that; the audit line
  names the device and the secret, never the value. Any paired device may set one (`docs/web.md`); revoking the device
  takes that away.
- **Used by name, never copied:**
  - a plugin reads the variables its manifest declares in `env` from the project's secrets, else from the node's
    environment (on a server, the unit's `EnvironmentFile=` of mode 0600 is the other way: `docs/daemon.md`);
  - the project's agents, and the command steps of its runs, get the secrets marked **the agents get it** (`--agents`
    in the terminal), and only those, only when they work under the project's root (its runs' worktrees too);
  - a clone with a token from the window keeps that token as such a secret (`docs/web.md`, `POST /v1/projects/clone`);
    a clone with the node's GitHub sign-in keeps a **link** to it instead, read each time it is used (`docs/daemon.md`,
    "Connect GitHub").
- **Redacted everywhere.** The node redacts every value it keeps, as a literal, from everything it writes: the
  history, the audit, the answers, the agents' sessions. An agent is told the names of the secrets it got
  (`KODEL_SECRET_NAMES`, never a value), so the kodel it runs (its MCP server) redacts those values too, the results
  of its steps included.
- **Expiry.** Give the date a token stops working (a GitHub token shows it where it is made); the screen warns seven
  days before and after, and the node's readiness has a row for each such secret.
- **At once.** A change from the window reaches the plugins, the next agent and the redaction at once; one made with
  `kodel secret set` in a terminal at the node's next change of a plugin or a secret, or its next start.

The node drops every variable a trusted plugin reads from the environment of every agent it starts, unless it is a
secret the project gives its agents. An interactive agent you start yourself has whatever your shell has: keep a
token in the project's secrets, not in your shell.

For `git push`, the checkout needs a credential helper that reads the variable: clone the repository from the window
with a token (`docs/web.md`), or add one yourself: `git config credential.https://github.com.helper '!f() { test
"$1" = get && test -n "$GITHUB_TOKEN" && echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'`.

Later, not now: a GitHub App in place of the OAuth sign-in, references to an outside vault
(`op://`, `vault://`), and a value encrypted to the node's key behind a TLS proxy.

## Writing a plugin

```text
acme-tracker/
  kodel-plugin.json
  plugin.ts            # or plugin.mjs; relative imports only, no node_modules (bundle what you use)
```

```json
{
  "id": "acme-tracker",
  "version": "0.1.0",
  "api": 1,
  "entry": "plugin.ts",
  "env": ["ACME_TRACKER_TOKEN"],
  "network": ["tracker.example.com"],
  "options": {
    "type": "object",
    "properties": {
      "base_url": { "type": "string", "format": "url" },
      "token_env": { "type": "string", "format": "env-name" },
      "space": { "type": "string" },
      "components": { "type": "array", "items": { "type": "string" } }
    },
    "required": ["base_url", "token_env", "space"]
  },
  "tasks": {
    "capabilities": { "subtasks": true, "runs": "attach", "comment": "append", "fields": true, "priority": true, "types": true }
  }
}
```

```ts
import type { KodelPlugin } from "@kodel-ai/pipeline-core/plugins"; // types only; erased

export default {
  setup(host) {
    const o = host.options as { base_url: string; token_env: string; space: string };
    // host.prefix is the source's prefix: ENG here, so keys are ENG-12.
    const token = () => host.env(o.token_env);
    host.tasks.provide({
      resolveKey: async (input) => (/^[A-Z]+-\d+$/.test(input) ? input : undefined),
      schema: async (_q, { signal }) => /* statuses, priorities, types, fields */ fetchSchema(o, token(), signal),
      create: async (t, { signal }) => /* … */ createTask(o, token(), t, signal),
      get: async (key, { signal }) => /* undefined for a task outside the space */ getTask(o, token(), key, signal),
      list: async (f, { signal }) => listTasks(o, token(), f, signal),
      update: async (key, p, { signal }) => updateTask(o, token(), key, p, signal),
      verify: async ({ signal }) => ((await whoAmI(o, token(), signal)) ? [] : [{ message: "the token is not accepted" }]),
    });
  },
} satisfies KodelPlugin;
```

- A tracker that keeps labels declares `"labels": true` among its capabilities: it then returns `labels` on its tasks
  and summaries, takes `labels` in `create` and `update` (the whole list) and filters `list` by `label`. A source's
  `autostart` condition by labels needs it.
- `host.prefix` is the source's `prefix` (`ENG` of `ENG-12`): the keys the tracker makes carry it, since Kodel
  routes a key to the source that owns its prefix.
- `provide` takes a plain object or an instance of a class (methods on its prototype count); an own function that is
  not a tracker method is refused, so a misspelt method name does not go unnoticed.
- A type-only import (`import type … from "…"`, `export type … from "…"`) is erased before the code runs and may name
  a package; any other import of a package is refused.
- The contract is `TaskAdapter` (`packages/pipeline-core/src/tasks.ts`, `docs/tasks.md`, "Writing an adapter").
  Throw an error with a `code` from the task codes (`TASK_AUTH_FAILED`, `TASK_RATE_LIMITED`, `INVALID_TASK`,
  `TASK_NOT_FOUND`, …); anything else becomes `TASK_ADAPTER_FAILED`.
- A plugin that serves part of a tracker (one space, some components) enforces it in `list`, and answers
  `undefined` from `get`, `update` and `resolveKey` for a task outside it; the fields that define the part are not
  writable.
- Never print to stdout: it is the protocol. `console.*` and `host.log` go to the plugin's log
  (`<state base>/plugins/logs/<id>.log`, redacted).
- The process runs on Node 22.18 or later (`KODEL_NODE` names one) under `--permission`: it reads only its own folder
  and writes only `host.storageDir`. A call that passes its deadline kills the process.
- **The node's GitHub sign-in.** A plugin that works with GitHub declares `"credentials": ["github"]` in its manifest
  and asks for the token when it needs it: `const token = await host.credentials.get("github")` (undefined when the
  node is not signed in). The node reads its sign-in at each call, so ask again for every request rather than keeping
  the token: a person who signs in again is seen at once, with no restart. The token is never in the process's
  environment, and it is redacted from the plugin's log. Trust shows that the plugin gets the node's GitHub sign-in,
  which reaches every repository of that account; a name the manifest does not declare is refused.
- The conformance suite `taskAdapterContract` of `@kodel-ai/testkit` runs against a plugin through its process
  (`packages/local/test/plugin-tracker.test.ts` does it for a fixture).

## Errors

| Code | When |
| --- | --- |
| `PLUGIN_NOT_FOUND` | the folder or the commit is not on the node; git could not fetch it |
| `PLUGIN_UNTRUSTED` | not trusted, or changed since (`details.changed`: code, manifest, config); the person trusts it. For a version (`plugin:<id>@v<N>`): never accepted, or its code is not what was accepted |
| `PLUGIN_API_UNSUPPORTED` | the plugin speaks a protocol this Kodel does not |
| `PLUGIN_INVALID` | a bad manifest, an import that leaves the folder, a link, `node_modules`, a surface this Kodel does not build yet (`ui`, `events`) |
| `PLUGIN_FAILED` | the process could not start, died, or passed its deadline |
| `CODE_AUTH_FAILED` | the code host refused the sign-in, or the node is not signed in |
| `CODE_RATE_LIMITED` | the code host's rate limit is used up (`details.retry_after_s`) |
| `CODE_NOT_FOUND` | the repository or what was asked of it is not there, or the sign-in cannot see it |
| `CODE_ADAPTER_FAILED` | any other failure of a code host, and an answer the contract cannot read |
