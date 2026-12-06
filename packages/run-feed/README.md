# @kodel-ai/run-feed

One model of a run of a pipeline as a person follows it: the rail of steps (one element per attempt), the gate
that waits, the step cards of the feed, and the feed of the agent's session that works the run. Pure types and
functions: no rendering, no framework, no I/O and no dependency, so a Preact client (`packages/ui`) and Kodel
Server's React web can both use it. The one side effect is the timer of `createFeedBatcher`.

## What is in it

| File | What |
| --- | --- |
| `run-view.ts` | The model: `RunView`, `RunStep`, `StepHolder`, `StepMetrics`, `StepArtifact`, `StepCheck`, `PendingGate`, and its helpers (`currentStep`, `execKey`, `findExec`, `showAttempt`, `stepLabel`, `statusKeyOf`, `stepTone`, `pendingGate`, `isRunLive`). |
| `run-detail.ts` | The input `RunDetail` (a run's steps as the source stores them, snake case) and the adapter: `detailToRunView`, `runCards`, `runStartCard`, `mergeRunCards`, `pairStepSubagents`, and the readers of one node (`nodeStatus`, `toMetrics`, `summaryOf`, `outputOf`, `errorOf`, `checkOf`, `checkFailureCode`, `statusChangeOf`, `parseTs`). |
| `feed-entry.ts` | One line of the feed (`FeedEntry`) and what hangs off it: `FeedEntryBody`, `FeedPermission`, `Approval`, `Offer`. |
| `feed.ts` | `FeedEvent`, `FeedTurn`, the reducer (`feedReducer`, `EMPTY_FEED`) and the view (`buildFeedView` → `FeedView`, `SubagentView`), `createFeedViewCache`, `liveEntries`, `previewFromInput`. |
| `feed-batch.ts` | Gathering the live stream into batches: `createFeedBatcher`, `coalesceFeedActions`, `sameTurns`. |
| `contract.ts` | What a source serves for one run: `RunFeedAnswer`, `RunFeedStreamEvent`, and the reducer's actions for them. |

## Names in Kodel Server

The model was ported from Kodel Server's web (`components/coding-sessions/kodel/`). To switch, rename:

| Kodel Server | Here |
| --- | --- |
| `StripRun` | `RunView` |
| `StripStep` | `RunStep` |
| `StripStepStatus` | `RunStepStatus` |
| `StripHolder` | `StepHolder` |
| `StripGate` | `PendingGate` |
| `detailToStripRun` | `detailToRunView` |
| `PipelineExecutionDetail`, `PipelineRunNode`, `PipelineSpecNode`, `PipelineNodeHolder`, `PipelineNodeMetrics` | `RunDetail`, `RunNode`, `RunSpecNode`, `RunNodeHolder`, `RunNodeMetrics` (the fields the adapter reads; the server's types are assignable to them) |
| `KodelFeedEvent`, `KodelTurnRow` | `FeedEvent`, `FeedTurn` |
| `AgentWorkEntry`, `AgentWorkEntryBody`, `AgentWorkPermission` | `FeedEntry`, `FeedEntryBody`, `FeedPermission` (same field names; a `FeedEntry` is assignable to `AgentWorkEntry`) |
| `KodelApproval`, `KodelOffer` | `Approval`, `Offer` |

Everything else keeps its name. The status key of a retried attempt is still `failedRetried`, and a tone is still
`pass | fail | wait | human | idle`: a client maps them to its own words and colours.

## The node's side: one run's feed

A Kodel node serves it (`packages/cli/src/web/run-feed.ts`, `docs/web.md`, "The feed of a run"); this is the shape.

**`GET /v1/projects/{project}/runs/{run}/feed`** answers a `RunFeedAnswer`:

```ts
{
  ok: true,
  run: RunView,               // the rail, built with `sessionId` of the run's latest session
  start: RunStartInfo | null, // the "pipeline started" block
  events: FeedEvent[],        // ascending by seq
  turns: FeedTurn[],          // the messages of the run's sessions
  cursor: string,             // opaque: where the stream goes on from
  truncated?: true,           // older events were dropped
  changes?: RunFeedChanges,   // what each gate and each agent attempt changed; only in the answer
}
```

`run.steps[].inputs` are the steps with an edge into each step (from `spec_snapshot.edges`): a gate shows the notes of
the steps that lead into it by them. `changes.gates` has one window per time the run reached a gate: the files changed
since it reached the gate before (`since`; the run's start for the first), each with its lines `added` and `removed`.
`changes.attempts` has one per agent hand-in, from the hand-in before it, where the run keeps the patches of its
hand-ins (`history.changes`). A window that cannot be told has no `files` and says why in `unavailable`: never shown as
"nothing changed". A file's diff from a gate is `GET .../runs/{run}/diff?path=<path>&since=<node>:<attempt>`.

**`GET /v1/projects/{project}/runs/{run}/feed/events[?from=<cursor>]`** is a `text/event-stream` of
`RunFeedStreamEvent` frames (the SSE event name is `event`, its data is the JSON of `data`):

| Event | Data | When |
| --- | --- | --- |
| `run` | `RunView` | the run changed (a step started or closed, a gate waits or was decided); the whole view |
| `events` | `{ events: FeedEvent[] }`, with `id: <cursor>` | new events of the feed |
| `turns` | `{ turns: FeedTurn[] }` | a message was sent, queued, started or closed; the whole list |
| `delta` | `{ messageId, text }` | a piece of an answer being written; no `id`, never stored |
| `reset` | `{}` | the cursor is no longer known (the feed was cut, or it is of another feed): read the answer again |
| `end` | `{ status }` | the run ended and its sessions stopped |

`Last-Event-ID` wins over `from`, as on the node's other streams. A client starts the reducer from an answer with
`feedActionsOfAnswer` and applies each frame with `feedActionOf` (which is null for `run`, `turns`, `reset` and
`end`: those are kept beside the feed). The node's rules for every route hold here too (a paired device, every
string redacted with the project's rules).

**`seq`** is unique and ascending within one run's feed, across every session of the run (`kw-<run>`,
`kw-<run>-d<seq>`): the reducer drops repeats by it. The node assigns it; a session's own `seq` is not enough.

### The vocabulary of a `FeedEvent`

`type` and the `payload` fields the builder reads. Every event may carry `parent_id` (the subagent it belongs to);
events of a step's turn carry `run_id` and `node_slug` on the event itself.

| `type` | Payload |
| --- | --- |
| `turn.start` | `turn_id`, `message_id` (the id of the `FeedTurn` whose `prompt` it answers) |
| `message` | `text` (the whole answer; no `turn_id`: it belongs to the turn it lies in) |
| `reasoning` | `text`, `duration_ms` |
| `tool.call` | `call_id`, `tool`, `object` (a path or a command), `input` (JSON text), `truncated` |
| `tool.result` | `call_id`, `ok`, `exit`, `output`, `duration_ms`, `diffstat: {added, removed}` |
| `file.change` | `call_id`, `kind`: `create`, `modify` or `delete` |
| `approval.request` | `approval_id`, `call_id`, `tool`, `class`, `summary` |
| `approval.resolved` | `approval_id`, `call_id`, `decision` (`approve`, `approve_always`, `deny`, `auto`, `aborted`), `via`, `policy`, `rule`, `note` |
| `approval.rule.revoked` | `rule` |
| `task.offer` | `offer_id` |
| `subagent.start` / `subagent.end` | `subagent_id`, `description`, `model`, `tools` / `status`, `summary` |
| `pipeline.step` | `node_slug`, `status`, `attempt`, `run_id` |
| `turn.end` | `turn_id`, `status` (`failed` and `aborted` make a line), `error`, `error_code` |
| `usage` | `tokens_in`, `tokens_out`, `context_window` |
| `context.compacted` | `after_tokens` |

Any other type is kept and ignored.

### From the node's session events

The node's sessions write their own events (`docs/session-formats.md`, `mode: sdk`). The route reads every sdk record
of the run (`kw-<run>`, each resume `kw-<run>-d<seq>`, a restart under the same name) and translates them; the rail
is read from the run's journal, report, attachments and kept command output, never from a second record. Where the
node's mapping differs from the first draft of this table, the table says what the node does (the draft had
`call_id` = `tool` and one `turn.start` per session turn):

| Session event | `FeedEvent` |
| --- | --- |
| `turn.started` | `turn.start` with `turn_id` = `message_id` = `<session>:<turn>`; a `FeedTurn` of the same id carries the message |
| `message.person` | the `prompt` of that turn's `FeedTurn` (not an event); a turn the host gives (`origin: wake`) has none |
| `message.delta` | a `delta` frame (not stored), under the message id of the turn's open part |
| `message.completed` | `message`, with the `turn_id` of the turn's part it lies in |
| `tool.started` / `tool.completed` | `tool.call` (`call_id` = `<session>:<tool>`, so two sessions' calls never meet; `tool` = `name`, `object` = `summary`) / `tool.result` (`ok`, `output` = `summary`) |
| `turn.completed` | `turn.end` (`ok` → `completed`, `error` → `failed` with the text of the turn's last `error` event, `interrupted` → `aborted`), then `usage` from its `tokens` (`tokens_in` = input + cache read + cache write) |
| the run's journal: a step entered, a gate waiting or decided, a step closed | `pipeline.step` with `run_id`, `node_slug`, `attempt`, `status` (`running`, `waiting`, `approved`, `rejected`, `passed`, `failed`) |
| `permission.denied`, `usage.limits`, `tool.output.delta`, `session.*`, `native` | no counterpart yet: left out |
| `log.truncated` | `truncated` in the answer; a `reset` frame on the stream |

**Which step an event is of.** Session events do not name a step. The node stamps an event with `run_id` and
`node_slug` of the one agent step that was open (entered and not closed, by the journal) at the event's time; the
agent's last words after it handed the step in stay with that step until its turn ends. A turn that goes on into
another step (an agent that drives its run itself and works several steps in one turn, or a turn that began before
its step was entered) gets a `turn.start` of its own for the step's part, `<session>:<turn>~<node>:<attempt>`, with a
`FeedTurn` of the same id and no prompt: so each attempt is one block. A person's turn is not a step's: its prompt
stays in the main feed. With two agent steps open at once (a fork) nothing is stamped: which one is not known.

**`seq` and the cursor.** `seq` is made from the event alone: milliseconds since 2026-01-01 UTC times 1024, plus 64
slots for each of 16 sources (the journal first, then the sessions by their start) and the event's place in its source.
So it is ascending in time, the same in the answer and on the stream, and unique unless one session writes more than 16
events within a millisecond. The cursor is where each source was read to (`j:<journal seq>;<session>:<event seq>…`):
a stream resumes from it exactly, a late event of one source included. A cursor that names a session the run never
had is of another feed: `reset`. A stream without a cursor starts at the beginning of the feed; it sends `run` and
`turns` first, and `end` once the run is over and no session of it runs.
