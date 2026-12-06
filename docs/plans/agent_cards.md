# `show_*`: cards in a manager conversation, compatible with MCP Apps

Status: PR 1 built: tools and the event (the `show_*` tools on the node's manager server, the `ui.show` session event,
the holder keeping it). PR 2 built: the card line and the catalogue in the window, and the gate card
(`packages/ui/src/cards.tsx`; its decision flow is the gate pin's, `gate-decide.tsx`). The `ui.show` event names the card's
tool, not the call, so the line of the call it replaces is the latest call of that tool in the same turn. PR 3 built:
the inbox, tasks, run and task cards (`card-lists.tsx`, `card-items.tsx`; the gate card moved to `card-gate.tsx`). A
card asks the node what this device may do in the card's own project (`me(project)`), not in the open one. The
workspace has no Inbox screen of its own, so "Open inbox", "Open board" and "Show current" open the home board, which
marks what waits. A task's approval has no call on the node's API (it is `kodel task approve`, a terminal command), so
the task card names the command instead of an Approve button. PR 4 built: links in text. PR 5 built: notes to the agent
(`via: "card:<id>"` on the gate's decision calls, from a gate card or a gate opened in a list, the node's note, the
holder's batching and delivery, `message.kodel` in the feed; `docs/daemon.md`, "Notes of cards"); task starts from a
card carry no `via` yet. PR 6 built: the node's manager is always given the paragraph of "Instructions for the
manager" (`CARDS_INSTRUCTIONS` in `manager-node-server.ts`), each `show_*` description starts with when to use it, the
node's `manager_inbox` and `task_list` point at their card, and a real-agent scenario
(`tests/agents/claude-code-manager-cards.test.ts`) asks a node manager "what waits for me?" and expects a `ui.show`, not
a `kodel gate approve`. The project manager's `show_*` tools and their capability check are not built; PR 7 waits. The mockups
of the cards (inbox, tasks, gate confirm, gate approved) were made with this design and are not kept in the repository.

## Goal

The manager answers "what's in the inbox?" or "which tasks are in review?" with a card the person acts on in place,
not with text that ends in `kodel gate approve r_…` for a terminal. The agent says *what* to show (ids, a query);
the window draws it from live data of the node and the person decides through the node's API with their own rights.
The tools are valid MCP Apps tools, so other hosts could draw kodel's cards later and plugins can bring their
own result UI the MCP Apps way.

## MCP Apps in one paragraph (spec 2026-01-26, `io.modelcontextprotocol/ui`)

A tool declares `_meta.ui.resourceUri: "ui://…"`. The resource is HTML (`text/html;profile=mcp-app`), read with
`resources/read`, with optional `_meta.ui.csp` (`connectDomains`, `resourceDomains`, `frameDomains`,
`baseUriDomains`; default `default-src 'none'`), `permissions`, `domain`, `prefersBorder`. A host that supports it
says so in `capabilities.extensions["io.modelcontextprotocol/ui"].mimeTypes`. The host renders the resource in a
sandboxed iframe (on the web, through a sandbox proxy on another origin) and talks JSON-RPC over `postMessage`: the view
sends `ui/initialize` and gets `hostContext` (theme, `styles.variables`, locale, time zone, display mode); the host sends
`ui/notifications/tool-input` and `ui/notifications/tool-result`; the view may call `tools/call` (only tools whose
`_meta.ui.visibility` includes `"app"`), `resources/read`, `ui/open-link`, `ui/message`, `ui/update-model-context`,
`ui/request-display-mode`, and reports `ui/notifications/size-changed`. The tool result must still carry a
meaningful text `content` for the model.

## The tools

One tool per card, `show_<card>`, on the node's manager server (`kodel mcp --role manager --node --session-required`)
and on a project manager. Each has its own input schema in its own description, so the model sees what it may pass
without a second call, and the client checks it; each points at its own resource, the plainest MCP Apps (a tool has
exactly one `_meta.ui.resourceUri`). All are read-only: they show, they decide nothing, so they need no key of
`decisions.agent`.

Not one `ui_show({kind, …})`: its fields would be the union of every card's, each "only for kind X", which a model
fills badly and OpenAI's strict mode cannot express as a union at the top level. Not a second tool that returns the
schemas: a round trip before every card, and the schema reaches the model as a result, not as a tool definition.

```ts
// `project` is in every tool, as in every node-manager tool; optional when the node serves one project.
show_gate({ project?, run: RunId, node?: string })       // node: the gate's slug when a run waits at several (fork)
show_run({ project?, run: RunId })
show_task({ project?, key: TaskKey })
show_tasks({                                              // a query, or a list of keys (not both)
  projects?: string[],                                    // absent = every project of the node
  status?: string[], priority?: string[], source?: string[], parent?: TaskKey,
  keys?: TaskKey[],                                       // at most 50
})
show_inbox({ projects?: string[], kinds?: InboxKind[] }) // gate, paused, pipeline_change, task_approval, run_failed, …
```

Cost: five definitions, about 100–200 tokens each. When the catalogue grows, tools are turned on by role or project,
as the `mcp` roles do today. A plugin's card is a tool of that plugin with its own `ui://<plugin-id>/…` and its own
schema; there is no shared registry of card schemas.

Not attached to the reading tools (`manager_inbox`, `task_list`), though MCP Apps would allow it: the agent reads those
for itself while it thinks, and every read would drop a card into the conversation. Showing is a deliberate act.

Rules, checked by the server (zod, `strict`), fail closed:

- Only ids, enums and names: **no free text, no titles, no data, no labels, no actions**. Unknown keys are refused
  (`INVALID_ARGUMENTS` names the stray one).
- `run` and `key` must match `RUN_ID_PATTERN` and the task key pattern; `status`/`priority` must exist in that
  project's tracker.
- The server resolves the call before it answers: a run that does not exist, a gate the run is not waiting at
  (`NOT_AT_GATE`), a task the tracker does not know: `ok:false`, nothing is shown.

The answer (what the model sees) is a short summary, never the card's data beyond what the agent could read anyway:

```json
{ "content": [{ "type": "text", "text": "Shown to the person: the inbox, 20 waiting (5 shown, 15 more) in demo-shop and kodel-demo-shop. They act in the card; kodel sends you a note when they decide there; to see how it stands otherwise, read manager_inbox." }],
  "structuredContent": { "count": 20, "listed": 5 } }
```

## The catalogue

| URI | Tool | What it draws (live, from the node) | Actions (the person's, through the node API) |
| --- | --- | --- | --- |
| `ui://kodel/gate` | `show_gate` | gate name and slug, waiting since, task key and title, project, pipeline, step n of m, attempt, "What to decide" (the gate's `instructions` from the pipeline), what to look at (attachments, changed files with +/−, comment count) | Open run, Pipeline, Send back, Approve; the confirm panel (`GateDecisionPanel`: comments, overall comment, "Are you sure?", carry / delete); afterwards "approved by you · 12:40" and where the run is now |
| `ui://kodel/run` | `show_run` | state, current step, task, time, last failure line | Open run, Pipeline; Approve / Send back when it waits at a gate (the gate card's actions) |
| `ui://kodel/task` | `show_task` | key, title, status, priority, source, parent, the task's runs | Open task, Start (only where the node lets the person start it), Approve (task approval) |
| `ui://kodel/tasks` | `show_tasks` | the query as chips; rows: key, title, priority, run state, age | Open board; row: Open; a row expands into `ui://kodel/task` |
| `ui://kodel/inbox` | `show_inbox` | rows: kind, key, title, detail (gate slug, failed step, quiet for), age | Open inbox; gate rows: Send back / Approve on hover; a row expands into its card (`gate`, `run`, `task`) |

Lists (`tasks`, `inbox`): the first 5 by age (oldest first), grouped by project (a group's header has the
project's full count, groups ordered by their oldest row), "and N more" with "Show all N", which opens the rest in place
(paged by 20) or the full screen (Inbox, Board). A row expands in place into its full card; only one at a time. What the
opened row already says (kind, key, title, age) is not repeated in its body. Hover (and keyboard focus) shows the row's actions in place of its
age.

**A card is frozen at the time it was shown, with a subscription on top.** When the server resolves a `show_*` call it
also takes the snapshot of what the card shows (the rows of a list with their counts, a gate's step and files) from the
node, and the holder keeps it in the event: `ui.show { turn, tool, uri, args, snapshot, at }`. The snapshot comes from the
node, never from the agent, and is redacted like every record. So the card always says what the agent was talking
about: "20 waiting" stays 20 rows, and a reload (or another device) replays the same card from the session's history.

On top of the snapshot the card subscribes to the node's event stream (`/v1/events`) for the things it lists, and
marks what changed since, without taking a row away:

- a row whose thing is decided or gone is dimmed and says what happened: "approved by you · 12:40", "started",
  "no longer waits", "run r_… is no longer kept";
- the header says both numbers: "20 when shown · 3 still waiting", with "Show current" that opens the live list (the
  full Inbox or Board screen, or a fresh card in place);
- the buttons act only on what still waits: a decided gate has no Approve. They always act on the live state through
  the node API, never on the snapshot.

After a reload the card reads the current state once to mark its rows, then follows the stream.

Run ids and task keys in the agent's plain text become links (`Markdown` gets a linker for `RUN_ID_PATTERN` and the
task key patterns of the node's projects); a press opens the run or the task in a window. Only ids that the node
knows become links.

## Metadata

Tools (in `tools/list`), one per card:

```json
{ "name": "show_gate",
  "title": "Show the person a gate",
  "inputSchema": { "type": "object", "additionalProperties": false, "required": ["run"],
                   "properties": { "project": {…}, "run": {…}, "node": {…} } },
  "_meta": { "ui": { "resourceUri": "ui://kodel/gate", "visibility": ["model"] } },
  "annotations": { "readOnlyHint": true, "idempotentHint": true } }
```

kodel's window keys its catalogue by the tool's `resourceUri`. kodel serves no resource for it: the window draws its own cards.

## Rendering

### Native: kodel's own `ui://kodel/*` (the desktop app and the web UI)

1. The server answers a `show_*` call and hands the validated call `{ uri, args }` to its holder (the manager server
   already finds and checks its holder at every call). The holder appends a session event
   `ui.show { turn, tool, uri, args, snapshot, at }` (a new type in `sessions/events.ts`, strict schema, redacted like all).
   The window never parses the engine's tool input: it reads only this event, which kodel wrote.
2. `chatReduce` turns `ui.show` into a line `{ kind: "card", uri, args }` in place, and hides the `tool.started` line of
   that `show_*` call.
3. `Conversation` renders a card line through a catalogue: `Record<"ui://kodel/…", PreactComponent>`. The window
   validates `args` again with the same zod schema (from `@kodel-ai/pipeline-core`), then the component fetches with the
   page's own `NodeClient` (`inbox()`, `detail()`, `tasks()`, `check()`/`decide()`) and the person's cookie or
   device token. No iframe, no `postMessage`: it is the page's own code.
4. A URI outside the catalogue, or a `ui://kodel/*` this window does not know (an older app), shows one quiet line:
   "A card this app cannot show: ui://…" and the agent's text stays readable.

### Iframe: a plugin's `ui://<plugin>/…` (a later stage)

- A plugin declares in its manifest (`ui`, the key already reserved in `docs/plans/plugin_design.md`) its static
  resources, and its tools (stage 2) carry `_meta.ui.resourceUri: "ui://<plugin-id>/…"`. The host serves only URIs under
  the plugin's own id, and only resources that are files of the trusted plugin: hashed at trust, refused when changed
  (like the tracker's code today).
- The window renders it per the spec: a sandbox proxy iframe on another origin (the node serves it from a separate
  origin, e.g. its own port or `sandbox.<node>`; the desktop app may use a custom scheme), the inner iframe with
  `sandbox="allow-scripts"` and the CSP from `_meta.ui.csp` (default `default-src 'none'`), `object-src 'none'`.
- The host side is `@modelcontextprotocol/ext-apps/app-bridge` (justify the dependency in its PR) or a small bridge of
  our own: `ui/initialize` with `hostContext` built from the app's theme (`--ws-*` mapped onto the standard
  `--color-*` / `--font-*` variables), `tool-input`, `tool-result`, `size-changed`, `resource-teardown`.
- What the iframe may ask: `tools/call` only to **that plugin's** tools with `"app"` in `visibility`, through the
  node, which runs them in the plugin's process with the plugin's rights; `ui/open-link` after the person's click,
  through the app's confirmation; `ui/update-model-context` shown to the person. `ui/message` is refused in the first
  version (it would write as the person).

### External hosts: not planned

Nobody needs kodel's cards in another vendor's host. kodel serves no `ui://kodel/*` resources, no `ui_card_data`; the
`_meta.ui` on the `show_*` tools only keeps them in the MCP Apps shape, so a plugin's cards and kodel's own go through
one model.

## Security rules

1. **The agent supplies neither data nor actions.** A `show_*` tool takes ids and a query only; every string the card shows
   comes from the node at render time; the set of buttons is fixed by the card type and the person's rights
   (`me()`: "This device may not decide gates" disables them, as at the gate pin). A card cannot be made to say
   "Approve to fix the build" in the agent's words: the agent's text stays in the agent's bubble above it.
2. **Every action is the person's**, a press of theirs, through the node API with their own credentials, through the
   existing confirm panel (Approve and Send back always open it; comments carry/delete is never chosen for them;
   `GATE_COMMENTS_UNDECIDED` and the check's questions are handled as at the gate pin). The audit marks the decision as the
   person's from the web/desktop, as today. Nothing in the card calls the agent's tools.
3. **No widening of the manager's rights.** The `show_*` tools are read-only and served to every manager; it does not make
   decision tools available, and the node manager still serves none.
4. **A card validates again in the window** (the same schema): the holder's event is trusted only as far as its schema.
   An args object that fails it draws nothing but the "cannot show" line.
5. **A plugin's view runs isolated**: separate origin, `sandbox` without `allow-same-origin` on the inner frame, CSP
   from its declaration with `'none'` defaults, no cookie, no device token, no access to the node API or the page's
   storage. It reaches only its own plugin's app-only tools via the bridge, and every bridged call is logged. It is
   framed with the plugin's name so it cannot pass for kodel's own UI, and it never renders under `ui://kodel/`.
6. **Only trusted, hashed resources render.** A plugin's resource changed since trust, or not declared in its manifest,
   is refused like its code.
7. **The agent is told what the person did, in kodel's words.** Notes are written by the node from its own records, not
   by the card, and carry ids and outcomes only (below).

## Telling the agent what the person did

When the person changes something through a card this agent showed, the agent's session gets one note, so the
agent does not act on what it said before. Only actions that change state, never a look:

| Notified | Not notified |
| --- | --- |
| a gate approved or sent back (with how many comments went to the run's agent) | expanding a row, hover, Open run, Pipeline, Show all |
| a task approved, started or stopped | a decision taken elsewhere (the board, the CLI, another device): `manager_inbox` and the usual wake-ups cover those |
| a pipeline change or a proposal accepted or discarded | the confirm panel opened and cancelled |

The note is a message of kodel's, marked as such in the feed, built from the node's record of the decision:

> Kodel: from your card, the person approved plan-approval of r_0mxaxhwbv_3och (TASK-ZDXQ, demo-shop) at 12:40;
> 2 comments went to the run's agent. Read manager_inbox before you act on anything else it showed.

- **Batched:** decisions within a few seconds go out as one note (approving five gates in a row is one note of five lines).
- **When:** to a session that is in a turn, after that turn ends; to an idle live session, as a turn of its own; to an
  asleep session, prepended to the person's next message, with no wake-up of its own (a decision must not cost a new
  session by itself).
- **Where it comes from:** the holder knows the `ui.show` events of its session; the node tells it when a decision
  names a run or task that one of them showed and was made by a device of the person through the card (the web call
  carries `via: "card:<event id>"`). A decision without that mark sends no note.

## Instructions for the manager (added to the server's instructions)

> To show the person something they act on, call a `show_*` tool instead of listing it in text: `show_inbox` for what
> waits for them, `show_gate` with the run id for one gate, `show_run` for one run, `show_task` with the key for one
> task, and `show_tasks` with a query (`status`, `priority`, `source`, `parent`, `projects`) or `keys` for a list. Give ids and the query only; the
> card reads everything else from the node and marks what changed since. Before the card, say in one or two sentences what
> matters (the oldest wait, a failure, what you suggest); do not repeat the rows, and do not tell the person a
> command when the card has the button. The person decides in the card; when they do, kodel sends you one note with
> what they did: take it as the current state. Write run ids and task keys as they are (`r_…`, `TASK-…`):
> the window makes them links. If a `show_*` tool refuses or this client shows no cards, fall back to text with the commands.

(The engine, not the window, is the MCP client, so the server cannot ask it whether cards are drawn. The node's
manager server knows its conversation is shown in kodel's window and always serves the instruction; a project manager
in a terminal serves the `show_*` tools and this paragraph only when the client advertises `io.modelcontextprotocol/ui`.)

## Order of PRs

1. **Engine and event.** The `show_*` schemas and resolvers in `pipeline-core` (manager tools, node and project manager),
   the `_meta.ui` fields on each tool (the MCP SDK passes `_meta` through `registerTool`), the summary answer, the
   `ui.show` session event and its codec, the holder writing it, tests named by the task key (refusals: free text,
   stray fields, unknown run, not at a gate).
2. **The card frame and the gate card.** Catalogue and the `card` line in `chat-model.ts` / `conversation.tsx`;
   `ui://kodel/gate` with the existing `GateDecisionPanel` lifted out of `task-feed.tsx` (`GatePin`'s decide logic into a
   hook shared by both), the snapshot in the event, the subscription and the decided state.
3. **Lists.** `ui://kodel/inbox` and `ui://kodel/tasks` (grouping, first 5, "and N more", expand in place, hover
   actions), `ui://kodel/run`, `ui://kodel/task`; the `tasks` query on the node API if `tasks()` cannot filter.
4. **Links in text.** Run ids and task keys in `Markdown` (and in the agent's text only).
5. **Notes to the agent**: `via: "card:…"` on the decision calls, the holder's batching and delivery, tests.
6. **Manager instructions** and the capability check (a project manager serves the `show_*` tools only to a client that draws cards), with a real-agent scenario
   in `tests/agents`: "what's in the inbox" ends in a `ui.show`, not a command.
7. **Plugin UI** (with plugin stage 2, tools): manifest `ui` resources, trust hashes, the sandbox proxy origin, the host
   bridge, the iframe renderer and its rules.

PRs 1–6 serve the main scenario (desktop → manager → decide); 7 waits, per `AGENTS.md`.

## Decisions taken

- No cards in external hosts.
- One tool per card (`show_gate`, `show_run`, `show_task`, `show_tasks`, `show_inbox`), each with its own schema and
  `resourceUri`; no router view, no schema tool.
- The server hands the call to the holder, which writes `ui.show`; the window reads only that event.
- Cards are kept in the session's history, frozen at the time shown, with a subscription that marks what changed.
- The agent gets a note for each state-changing action taken through its card, batched, not for looks.
- Lists oldest first; groups by their oldest row.
- No text of the agent inside a card.
