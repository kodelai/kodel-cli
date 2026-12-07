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
  - `optional: true`: the step goes on without the connector when it is not available, and is told so. A required
    connector that is not available refuses the start of the run, or pauses the run at that step (**later**: the start
    and the pause come with the node's catalog).
- A step's set: the pipeline's set (unless `inherit: false`); a step's entry with the name of a pipeline's entry
  **replaces it whole**, so a step can narrow or widen the masks of a connector; new names are added after the
  pipeline's; `remove` drops names of the pipeline's set. A step never gets more than the grant.
- Only an agent step takes `mcp`. On a `command` or `human` step it is refused, and so is a step with `engine` (it
  gets no connectors yet). The pipeline's set applies to agent steps only.
- Refused with the reason (`PIPELINE_INVALID`): a name listed twice in one block, a name both added and removed, a
  `remove` of a name the step does not inherit, a bad id or mask, an unknown key.
- A name the catalog does not have is not an error of the pipeline: each node has its own catalog, and a pipeline is
  shared. It is a status of the step (below).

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

A required connector that is not `available` is `CONNECTOR_UNAVAILABLE`, with each one's status in `details`.

## How the agent reaches them (later)

The engine never talks to a connector itself. Its session holder, outside the agent's sandbox, serves each connector
at `/mcp/c/<id>` beside kodel's own server, over the same local HTTP channel and the same session token. The holder
puts in the credential, checks every call, writes it down and redacts it:

- An agent works a whole run in one engine process, so its tools are fixed for the session: the union of what the
  run's steps ask for (`sessionConnectors`). Each call is checked against the step it is made in
  (`checkConnectorCall`); a tool outside it is `CONNECTOR_NOT_IN_STEP`, which names the step. Fork workers of one
  session are checked against the union of the steps the session holds.
- claude gets each connector in `--mcp-config` and each tool by its full name in `--allowedTools`; codex in
  `mcp_servers.<id>` with `enabled_tools`; opencode as a `remote` server. A tool whose full name
  (`mcp__<id>__<tool>`) is longer than 64 characters is refused when it is approved, not cut.

## The record of a call

Every call is recorded with the run, the step, the attempt, the session, the status (`ok`, `error`, `denied`,
`unavailable`), the code and the time, as a record of format 1 (`connectorCallSchema`). Its arguments are kept as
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
(**later**); Kodel Server's registry, with its grants, sign-ins and managed servers, is another (**later**).
