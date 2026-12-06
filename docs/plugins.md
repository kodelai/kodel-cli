# Plugins

A plugin extends Kodel from outside the repository of Kodel: today a **task tracker** your company runs, served as a
task source beside the local tracker. The design, with what comes later (MCP tools for the agent, notifications,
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
      create: person                    # off | person | agent: who may create tasks there
      transition: off                   # off | person | agent: who may move their status
      pass_env: []                      # plugin variables the project's agents may see too
  default_create: local
```

- The local tracker stays on. A key goes to the source that owns its prefix; `task_list` shows both, each task with
  its `source`.
- A source that is not trusted, missing or broken does not take the others down: its keys answer why
  (`PLUGIN_UNTRUSTED` with the command, `PLUGIN_NOT_FOUND`, `PLUGIN_INVALID`), and everything else works.
- `create` and `transition` are checked before the plugin is called; `off` never reaches the tracker.
- Nothing of a particular tracker is in Kodel or in your project: its name is only in your settings.

## Adding one from the window

The project's settings in the desktop app or the page have a **Plugins** section:

1. **Add** from a git repository (a url, a branch, tag or commit, and the folder inside it) or from a folder on the
   node. The node fetches it with its own git credentials (no hooks, no submodules), keeps the commit, reads the
   manifest, and adds the source. Nothing runs.
2. **Options**: a form drawn from the manifest's schema. Options that do not fit keep the plugin off.
3. **Secrets**: a password field for each variable the manifest reads. The value goes to the node's secret store
   and is never shown again; the window only sees whether it is set.
4. **Review and turn on**: what it reads, the hosts it talks to, what it receives, its source settings, its options
   and the hash of its code. Turning it on is trust (below).

The same from a shell on the node:

```bash
kodel plugin add git@git.example.com:tools/acme-tracker.git --ref main --prefix ENG --option space=ENG
kodel plugin secret set acme-tracker ACME_TRACKER_TOKEN      # type the value, then Ctrl-D
kodel plugin trust acme-tracker
kodel plugin doctor
```

`kodel plugin update <id>` fetches the latest of the ref (or `--ref`), `kodel plugin rm <id>` removes the source,
its trust and its secrets, `kodel plugin ls` and `kodel plugin doctor` only read.

## Trust

A plugin runs only after a person trusted its **exact code, manifest and source entry** (`from`, `prefix`, `options`,
`create`, `transition`, `pass_env`). Any change of any of them turns it off until it is trusted again; `trust` then
shows what changed, and the files that changed.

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

A plugin gets only the variables its manifest declares in `env`, from the node's secret store
(`<state base>/secrets/plugins/<id>.json`, mode 0600), else from the node's environment. On a server the environment
of a systemd unit is the other way (`docs/daemon.md`, "Running it as a service"):

```ini
EnvironmentFile=%h/.config/kodel/plugins.env     # mode 0600, outside the state base and every repository
```

The node drops every variable of a trusted plugin from the environment of every agent it starts. An interactive agent
you start yourself has whatever your shell has: keep a tracker's token in the node's store, not in your shell.

### Secrets for the agents

A variable the agents need as well (`GITHUB_TOKEN` for `git push` and `gh pr create`) goes into the source's
`pass_env`, which trust pins. Each such name of a trusted plugin is given to the agents **of that project only** (an
agent whose folder is under the project's root: its runs' worktrees too), with the value of the plugin's secret store,
else of the node's environment (TASK-PSBC). So a token typed in the window (Settings → Plugins → the secret) reaches
the agents without a file on the server and without a restart of the node: the node takes a change of a secret, a
source or a trust at once; one made with `kodel plugin secret set` in a terminal reaches the agents at the node's next
start or next change of a plugin.

- An agent started with an environment of its own (a worker of `kodel daemon`, `worker: sdk` or in a terminal) gets
  the value too; what a profile sets itself (`env:` of an engine profile) wins.
- The value is redacted, as a literal, from everything the agent's session writes (its output, its feed, its
  records), besides the built-in rules (a GitHub token is caught by them anyway). It is never written to the history.
- For `git push`, the checkout needs a credential helper that reads the variable: clone the repository from the
  window with a token and "Agents push with the variable" set (`docs/web.md`, `POST /v1/projects/clone`), or add one
  yourself: `git config credential.https://github.com.helper '!f() { test "$1" = get && test -n "$GITHUB_TOKEN" &&
  echo username=x-access-token && echo "password=$GITHUB_TOKEN"; }; f'`.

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
- The conformance suite `taskAdapterContract` of `@kodel-ai/testkit` runs against a plugin through its process
  (`packages/local/test/plugin-tracker.test.ts` does it for a fixture).

## Errors

| Code | When |
| --- | --- |
| `PLUGIN_NOT_FOUND` | the folder or the commit is not on the node; git could not fetch it |
| `PLUGIN_UNTRUSTED` | not trusted, or changed since (`details.changed`: code, manifest, config); the person trusts it |
| `PLUGIN_API_UNSUPPORTED` | the plugin speaks a protocol this Kodel does not |
| `PLUGIN_INVALID` | a bad manifest, an import that leaves the folder, a link, `node_modules`, a surface this Kodel does not build yet (`ui`, `tools`, `events`) |
| `PLUGIN_FAILED` | the process could not start, died, or passed its deadline |
