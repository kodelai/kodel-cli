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

Not implemented yet; this is the shape the node serves, so the route can be written without inventing it.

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
}
```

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

The node's sessions write their own events (`docs/session-formats.md`, `mode: sdk`). The route translates them;
this is the intended mapping, for the step that implements it:

| Session event | `FeedEvent` |
| --- | --- |
| `turn.started` | `turn.start` with `turn_id` = `message_id` = the turn; a `FeedTurn` of the same id carries the message |
| `message.person` | the `prompt` of that turn's `FeedTurn` (not an event) |
| `message.delta` | a `delta` frame (not stored) |
| `message.completed` | `message` |
| `tool.started` / `tool.completed` | `tool.call` (`call_id` = `tool`, `tool` = `name`, `object` = `summary`) / `tool.result` (`ok`, `output` = `summary`) |
| `turn.completed` | `turn.end` (`ok` → `completed`, `error` → `failed`, `interrupted` → `aborted`), then `usage` from its `tokens` |
| the run's journal: a step started, closed, a gate decided | `pipeline.step` with `run_id`, `node_slug`, `attempt`, `status` |
| `permission.denied`, `error`, `usage.limits`, `session.*`, `native` | no counterpart yet: left out |
| `log.truncated` | `truncated` in the answer; a `reset` frame on the stream |
