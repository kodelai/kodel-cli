# Connectors

A **connector** is an outside MCP server (an HTTP one, a local command, or the tools of a trusted plugin) whose
tools the agent of a run, or the node's manager, may call (TASK-YX58). This page says what works in this build and
what the rest of the design is; the parts not built yet are marked **later**.

## The rule in one line

A pipeline **asks** for connectors; the person **grants** them. What a step may call is its request, within what the
person granted the project, within the tools the person approved in the node's catalog. A pipeline lives in the
repository and an agent can propose one, so a pipeline never grants anything.

## In a pipeline

```yaml
version: 1
name: feature
mcp:                                  # every agent step asks for these unless it says otherwise
  servers:
    - { name: github, tools: ["get_*", "list_*"] }
    - { name: sentry, optional: true }

nodes:
  - slug: plan                        # github (get_*, list_*) and sentry, if available
    kind: agent
    prompt: …
  - slug: impl
    kind: agent
    prompt: …
    mcp:
      servers:
        - { name: playwright }                                       # added
        - { name: github, tools: ["get_*", "create_pull_request"] }  # replaces the pipeline's github whole
      remove: [sentry]
  - slug: review
    kind: agent
    prompt: …
    mcp:
      inherit: false                  # only what is listed here
      servers: [{ name: github, tools: ["create_pull_request_review"] }]
```

- `servers` entries are `{ name, tools?, optional? }`, the shape of `agent.mcp.servers` of Kodel Server, so a pipeline
  means the same on both.
  - `name` is a connector's id in the node's catalog: lowercase letters, digits and dashes, 2 to 31 long, starting with a
    letter; never `kodel`.
  - `tools` are tool names or masks. `*` stands for any run of characters; nothing else is special, and case
    matters. Absent: every tool the grant allows.
  - `optional: true`: the step goes on without the connector when it is not available (its tools are not served). A
    required connector that is not available refuses the start of a new run (below); a pause of a run that is going,
    when a connector goes away under it, is **later**: until then its calls are refused.
- A step's set: the pipeline's set (unless `inherit: false`); a step's entry with the name of a pipeline's entry
  **replaces it whole**, so a step can narrow or widen the masks of a connector; new names are added after the
  pipeline's; `remove` drops names of the pipeline's set. A step never gets more than the grant.
- Only an agent step takes `mcp`. On a `command` or `human` step it is refused, and so is a step with `engine` (it
  gets no connectors yet). The pipeline's set applies to agent steps only.
- Refused with the reason (`PIPELINE_INVALID`): a name listed twice in one block, a name both added and removed, a
  `remove` of a name the step does not inherit, a bad id or mask, an unknown key.
- A name the catalog does not have is not an error of the pipeline: each node has its own catalog, and a pipeline is
  shared. It is a status of the step (below).

## The node's catalog

The connectors a node knows are the person's file `<state base>/connectors/catalog.yaml`. A person changes it with
`kodel connector add|rm` in a terminal on the node, or from the window (below); an agent never writes it.

```yaml
version: 1
connectors:
  github:
    title: GitHub
    transport:
      kind: http                       # Streamable HTTP, or SSE for an older server
      url: https://api.githubcopilot.com/mcp/
      headers: { Authorization: "Bearer ${secret:GITHUB_TOKEN}" }
    timeout_s: 60                      # one call; 60 without it
    tools: { allow: ["get_*", "list_*", "create_pull_request"] }   # served at most
  playwright:
    transport:
      kind: stdio                      # a program this node starts; no shell
      command: [npx, -y, "@playwright/mcp@0.0.41"]
      env: { }                         # the only variables it gets, besides PATH, HOME, LANG and TMPDIR
    log: args_off                      # keep the names and times of its calls, not their arguments
```

- An id is lowercase letters, digits and dashes, 2 to 31 long, starting with a letter; `kodel` is kodel's own server.
- A secret is named, `${secret:NAME}`, in a header or a variable, never in a url or a command. Its value is looked up
  in the project's secrets, then the node's (`kodel secret set NAME --node`, `<state base>/secrets/node.json`, never
  given to agents); never in the node's environment. It is put in when the connector is reached, by kodel, outside
  the agent; an agent never sees it, and every value is redacted from what the node writes.
- A stdio connector starts **in the node's sandbox** (`docs/sandbox.md`), the mode the person set in `executor.sandbox`
  of the registry (`disk` by default): its folder (`cwd`, else `kodel-connectors-<node>/<id>` in the system's temporary
  folder, outside the state base) is its area, which it may write; it gets a private home; the state base (the
  catalog, the approvals, every secret) and the person's home are closed to it, as to an agent. It gets the
  variables its entry names, `PATH`, `LANG` and the sandbox's `HOME` and `TMPDIR` (and `LOGNAME`, `SHELL`, `TERM`, `USER`,
  which the MCP SDK adds). A sandbox that does not work on the machine refuses the connector with the reason, never
  starts it without one; `mode: none` runs it as the node's user. Its program must be readable from the sandbox: a
  program on `PATH`, or a script in its folder.

## Your own tools: a plugin

A connector may be a **plugin** of yours (`docs/plugins.md`) whose `tools` surface is its tools: a folder with a
manifest that declares each tool and its input, and the code that handles them. Nothing is installed and no MCP
server is written:

```json
{
  "id": "mytools",
  "version": "0.1.0",
  "api": 1,
  "entry": "plugin.mjs",
  "env": ["MYTOOLS_TOKEN"],
  "tools": [
    {
      "name": "add",
      "description": "Add two numbers.",
      "read_only": true,
      "input": {
        "type": "object",
        "properties": { "a": { "type": "number" }, "b": { "type": "number" } },
        "required": ["a", "b"]
      }
    }
  ]
}
```

```js
// plugin.mjs
export default {
  setup(host) {
    host.tools.handle("add", async ({ a, b }) => ({ sum: a + b }));
  },
};
```

- `tools`: at most 32, each with a `name` (lowercase letters, digits and `_`), a `description`, its `input` (an object
  schema of the subset of `options`), and optionally `read_only` and `timeout_s` (60 by default, at most 600).
- A handler gets the agent's arguments and returns JSON (given to the agent as text) or MCP's `{ content: [...] }`; an
  error it throws is the tool's error, its message shown to the agent. A declared tool with no handler, or a handler
  of a tool not declared, stops the plugin.
- `kodel plugin new <id> --tools [--dir <folder>]` writes one to start from (a tool `hello`, its handler, a README)
  into `.kodel/plugins/<id>` of the project (shared with the team through git) or the folder given; it runs and trusts
  nothing, so an agent may write one when asked.
- `kodel plugin test <folder> --tool <name> --args '<json>' [--option name=value]… [--env-file <file>]` calls one tool
  of the folder as it is, untrusted: its arguments are checked against its input, it runs in a plugin process under
  Node's `--permission` with only the variables given (this environment or the file: test values, never the node's
  secrets), and nothing is approved or recorded. An agent iterates with it; the person turns the plugin on at the end.
- **In the window**, the node's settings → Connectors → **Write a tool** opens the tool workshop: the plugin's
  manifest and code (a new id starts from the same files as `kodel plugin new`), kept on the node in
  `<state base>/plugins/local/<id>/`; **Try** calls one tool as the files are, untrusted, with test values of its
  variables (never a secret), and shows its answer, its time and its log; **Add to connectors** puts it in the
  catalog (`kind: plugin`, that folder), where it is approved and granted like any. **Your tools** lists them, to
  edit; an edit of an approved one waits for a new approval.
- `kodel connector add <id> --plugin <folder> [--option name=value]…`: the connector's id is the plugin's. Its tools
  are listed from the manifest, without running anything; `approve` pins **the code and the manifest** with the
  rest, and copies the code to `<state base>/verified/`: that copy is what runs. A changed file makes the connector
  not approved until the person approves it again.
- It runs in a plugin process under Node's `--permission`: it reads its verified copy and writes its own folder
  `<state base>/plugins/storage/<id>/`, with only the variables its manifest's `env` names, from the project's or the
  node's secrets by those names. The network is open to it, as to a plugin.

## The person's approval

A connector in the catalog serves nothing until the person approves it: `kodel connector approve <id>` shows how it is
reached, starts it (a stdio one only after a yes) and lists its tools, and on a second yes records what was shown in
`<state base>/trust/connectors/<id>.json`:

- the transport as it stands: another url, header template, command or variable makes it **not approved** again;
- each tool with its description and input schema. A tool whose definition the server gives otherwise later is not
  served until the person approves it again (a "rug pull"); a new tool is not served either. `kodel connector doctor`
  says which.

`tools.allow`, `timeout_s` and `log` are the person's narrowing, not part of what is approved: changing them needs no
new approval. A tool whose full name for an engine (`mcp__kodel__<id>__<tool>`) would be longer than 64 characters, or has
characters an engine does not take, is never served (`approve` says so); kodel's prefix counts.

## A project's grant

A project's agents may call a connector only when the person granted it to the project, in the project's settings on
the node (`<state base>/projects/<id>/settings.yaml`, `kodel connector grant <id> [--tools <mask>…]`):

```yaml
connectors:
  github: { tools: ["get_*", "list_*"] }   # these approved tools only
  playwright: {}                           # every approved tool
```

**The node's manager** has a grant of its own, in the `manager:` block of the registry (`projects.yaml` in the state
base, the person's; `kodel connector grant <id> --manager [--tools <mask>…]`, `revoke <id> --manager`, or the
connector's **The node's manager** switch in the window):

```yaml
manager:
  connectors:
    github: { tools: ["get_*", "list_*"] }
```

A manager session's server serves those connectors' tools as `<connector>__<tool>`, beside the manager tools and
without `project`: a manager has no step, so each call is checked against that grant, the approval and the secrets
as they stand. It reads the node's secrets only (never a project's). Its calls are recorded in
`<state base>/connectors/calls/manager/sessions.jsonl`, with the session. claude's allow list of a manager names
them; a name its server would not serve refuses the start.

## Commands

| Command | Who | What |
| --- | --- | --- |
| `kodel connector ls [--json]` | anyone | the catalog and each connector's state for this project |
| `kodel connector tools <id>` | anyone | the tools this project's agents may call |
| `kodel connector doctor [id]` | anyone | reaches each approved connector and compares its tools with the approval |
| `kodel connector add <id> --url <url> [--header 'Name: value']…` | person | an HTTP connector |
| `kodel connector add <id> [--env NAME=value]… -- <command…>` | person | a stdio connector |
| `kodel connector approve <id>` / `unapprove <id>` | person | approve what is shown / withdraw it |
| `kodel connector grant <id> [--tools <mask>]…` / `revoke <id>` | person | this project's grant (`--manager`: the node's manager's) |
| `kodel connector rm <id>` | person | out of the catalog, with its approval |
| `kodel secret set <NAME> --node` | person | a secret of the node (`ls` and `rm` take `--node` too) |

In the window (the desktop app, the web UI):

- **The node's settings → Connectors**: the catalog. Add an HTTP server or a local program (secrets written as
  `${secret:NAME}`), set the node's secrets, **Review the tools** (a local program is started only after a yes: its
  tools are listed as the server gives them now, marked `new` or `changed` against the last approval, with any
  that an engine could not be given) and **Approve** them; **Withdraw approval**, **Remove**.
- **A project's settings → Connectors**: each connector of the catalog with its state for the project; **Grant** it
  (every approved tool, or masks), change the masks, **Revoke**.

The window's calls are the node's API (`docs/web.md`); like the person's commands they are open to every paired
device and audited, and an approval names the device:

| Call | What |
| --- | --- |
| `GET /v1/node/connectors` | the catalog: each entry, the secrets it reads and whether the node has them, its approval |
| `POST /v1/node/connectors` `{id, entry}` | add or change an entry (it serves nothing until approved as it stands) |
| `DELETE /v1/node/connectors/{connector}` | remove it, with its approval |
| `POST /v1/node/connectors/{connector}/probe` `{project?}` | reach it and list its tools now, with the hashes the approval sends back |
| `POST /v1/node/connectors/{connector}/approve` `{config, tools_hash, project?}` | the node lists the tools again and records them only if they are what was shown (`409 connector_changed` otherwise) |
| `POST /v1/node/connectors/{connector}/unapprove` | withdraw the approval |
| `POST`, `DELETE /v1/node/connectors/{connector}/manager` `{tools?}` | the grant to the node's manager |
| `GET`, `POST /v1/node/secrets`, `DELETE /v1/node/secrets/{name}` | the node's secrets, never a value back |
| `GET /v1/node/tools`, `GET`, `POST /v1/node/tools/{tool}` `{manifest, code}` | the tool workshop: your plugins of tools, their files |
| `POST /v1/node/tools/{tool}/try` `{tool, args, env?}` | one untrusted call of a tool, with test values of its variables |
| `POST /v1/node/tools/{tool}/connect` | make it a connector of the catalog (not approved) |
| `GET /v1/projects/{id}/connectors` | the catalog as the project sees it, with its grants |
| `POST /v1/projects/{id}/connectors/{connector}/grant` `{tools?}`, `DELETE …/grant` | the project's grant |

A save of a project's other settings from the window keeps its grants.

`doctor` starts only connectors approved as they stand. The person's commands refuse without a terminal and inside
an agent's session (`AGENTS.md`).

## What a step gets

The access of each connector a step asks for is worked out from the facts its source gives
(`evaluateConnectorAccess`), one function for the start of a run, the start of a step, every call and "why is it not
there":

| Status | Meaning |
| --- | --- |
| `available` | it can be called; its tools are the approved ones, narrowed by the grant, narrowed by the masks |
| `not_configured` | no connector of that id in the node's catalog |
| `not_granted` | the project (or the manager) has no grant of it |
| `untrusted` | its command or code changed since the person trusted it, or was never trusted |
| `needs_secret` | a secret it names is not set |
| `needs_auth` | its sign-in is missing or expired |
| `unavailable` | configured and allowed, but it does not answer |
| `no_tools_match` | no approved and granted tool matches the masks |

With the `local` source, `untrusted` is a connector not approved as it stands, `needs_secret` one whose
`${secret:…}` is set neither for the project nor for the node; `needs_auth` comes with sign-ins (**later**); a connector
that does not answer is `CONNECTOR_UNAVAILABLE` at the call. A required connector that is not `available` is `CONNECTOR_UNAVAILABLE`, with each one's status in `details`.

## How the agent reaches them

The engine never talks to a connector itself. **kodel's own MCP server serves the connectors' tools** to the agent of a
background run, beside the pipeline tools: each as `<connector>__<tool>` (`github__get_issue`; in claude
`mcp__kodel__github__get_issue`). That server runs in the session's holder, outside the agent's sandbox
(`docs/sandbox.md`), so it is there that the secret is put in, the call checked, recorded and redacted; the agent
sees neither the connector's address nor its credential.

- **Which tools.** The launcher tells the run's server its run (`kodel mcp --run <id>`). The server lists, for the
  life of the session, the tools of the connectors the run's agent steps ask for (the union of the steps,
  `sessionConnectors`), as far as they are approved and granted now; nothing is started to list them (the schemas are
  the approved ones). A session a person started by hand (no run) gets the connectors granted to the project.
- **Each call is checked** against the steps an agent works now, read from the run's state at that call (`running`,
  or `rework` after a failed check): a step at a gate, a finished step or one not entered yet lends nothing. A tool
  outside them is refused with `CONNECTOR_NOT_IN_STEP`, which names the step and what it may call; with no step being
  worked, every call is refused. Fork workers of one session are checked against the union of the steps being worked.
  The grant, the approval and the secrets are read again too, so a change reaches the next call.
- **A changed tool** (its server describes it otherwise than at the approval) is not called; the connection is made
  at the first call and the tools are compared then.
- **Answers** are given as the server gives them, with the connector's secret values taken out (in the text and in
  JSON) and the redaction rules applied. A refusal or a failure is the tool's error, with kodel's code.
- **claude** gets each served name in its `--allowedTools`; codex and opencode take every tool of kodel's server.
- **The start of a run** is refused (`CONNECTOR_UNAVAILABLE`, with each connector's status in `details`) when a
  connector a step requires (not `optional`) is not available; a run that goes on is not stopped.
- Not yet: an agent the person runs themselves (Claude Code with `.mcp.json`) gets no connector from kodel;
  `pipeline_next_step` naming a step's connectors (**later**).

## The record of a call

Every call is recorded with the run, the step, the attempt, the session, the status (`ok`, `error`, `denied`,
`unavailable`), the code and the time, as a record of format 1 (`connectorCallSchema`), one line each in
`connector-calls/<run>.jsonl` (`sessions.jsonl` without a run) of the project's folder under the state base: never in
the repository, never where an agent's sandbox reaches. Its arguments are kept as
JSON text of at most 16 KB, after:

- every value under a key that names a credential (`token`, `secret`, `password`, `authorization`, `api_key`,
  `headers`, `env`, `cookie`, …) is replaced by `***`, six levels down;
- the literal values of the connector's secrets and the redaction rules of the project are applied.

Of the result only its size and an excerpt of at most 4 KB are kept, redacted the same way. A connector set to keep no
arguments keeps only the names, the status and the time.

## Sources

`ConnectorSource` (`packages/pipeline-core/src/connectors.ts`) is what a source of connectors implements: `list`,
`facts`, `tools`, `open` (a channel for calls) and an optional `propose`. Every call takes the scope, a project or the
node's manager, and answers only for what the person granted it. The node's own catalog is the `local` source
(`packages/local/src/connectors/`): `open` reaches the connector, lists its tools again and serves only those still as
approved, granted and allowed; Kodel Server's registry, with its grants, sign-ins and managed servers, is another (**later**).
