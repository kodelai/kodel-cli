# The `agent` check: a reviewer judged in rounds (TASK-F8Y4)

A check of kind `agent` is a review that the step's own agent cannot skip or soften. When the step is handed in,
the host starts a second coding agent, the reviewer, on a copy of the work, with the check's own prompt. The
reviewer answers with rows of findings, judged like the rows of a `result` check. A failed review sends the step
back to its author with every finding, and the reviewer looks again: the check is judged in **rounds**. When the
rounds run out, the person decides.

The agent of the run never sees the reviewer's session and never reports for it. What decides the check is the
reviewer's report, read by the host.

## An example

```yaml
version: 1
name: feature
description: Plan, implement and review a change, with reviewers judged in rounds.

nodes:
  - slug: plan
    kind: agent
    prompt: |
      Write the plan of this task to docs/plans/{{task.slug}}.md: {{task}}
    checks:
      - { kind: diff, paths: ["docs/plans/{{task.slug}}.md"], mode: changed_only }
      - kind: agent
        prompt: |
          Critique the plan in docs/plans/{{task.slug}}.md against the task and the code:
          missing steps, wrong assumptions, risks it does not name.
        engine: codex
        max_rounds: 2
        carry_findings: true
        columns:
          severity: { enum: [blocker, major, minor] }
          location: location
          description: text
        fail_when: { severity: [blocker, major] }

  - slug: impl
    kind: agent
    prompt: Implement the plan in docs/plans/{{task.slug}}.md, with tests.
    checks:
      - { kind: diff, paths: ["src/**", "test/**"] }
      - kind: agent
        prompt: Review the change against the plan in docs/plans/{{task.slug}}.md.
        max_rounds: 3
        carry_findings: true
        timeout: 1200
        columns:
          severity: { enum: [blocker, major, minor] }
          location: location
          description: text
        fail_when: { severity: [blocker, major] }

  - slug: approve
    kind: human
    prompt: Look at the change and the review notes. Approve, or reject with a reason.

edges:
  - { from: plan, to: impl }
  - { from: impl, to: approve }
  - { from: approve, to: impl, when: rejected }
```

The plan is critiqued by codex, whatever drives the run. The change is reviewed by the engine that drives the run,
since that check names no `engine`.

## The fields

| field | default | meaning |
| --- | --- | --- |
| `prompt` | required | What the reviewer checks. `{{task}}` and `{{task.slug}}` are filled in. |
| `engine` | the engine that drives the run | `claude`, `codex`, `opencode`, or the name of a profile of `engines:` |
| `model` | the engine's own | The model the reviewer is asked to use. A profile without `model_flag` ignores it. |
| `min_rounds` | 1 | Rounds the reviewer always runs, whatever the author says. |
| `max_rounds` | 3, or `min_rounds` if that is more | Rounds at most. After the last failed one, the person is asked. |
| `author_can_stop` | `true` | Whether the author may stop the rounds after `min_rounds` (below). |
| `carry_findings` | `false` | A round after the first gets the last round's findings, the author's replies and only what changed since. |
| `timeout` | 1800 | Seconds one round may take. |
| `columns` | required | The columns of each row the reviewer reports, as for a `result` check. The name `id` is taken. |
| `fail_when` | none | A row that has one of the listed values in every column named here fails the round. |

Without `fail_when` every complete report passes: the reviewer's rows are kept, and nothing sends the step back.

The parser refuses:

- `on_fail` on the check. A failed round always goes back to the same step.
- `max_rounds` less than `min_rounds`.
- `max_rounds` equal to or more than the node's `max_attempts`. Every round is an attempt of the node.
- a column named `id`. The host numbers the findings itself.
- a `fail_when` that names an unknown column, or a column that is not an enum or a boolean, as for `result`.
- the check on a node no agent works through the tools: a `command` node, or a step with `engine:`. The reviewer
  reviews what an author handed in.

The check needs run-state format 3. A run of an older format refuses a pipeline with it
(`UNSUPPORTED_FORMAT_FEATURE`, `docs/run-formats.md`).

## What the reviewer gets

When the step's other checks before it have passed, the host:

1. takes a snapshot of the tree the step handed in and copies it into a new temporary folder with `git archive`.
   The copy has no `.git`, so the reviewer cannot commit or read the history.
2. removes from the copy the files that would hand the reviewer the project's tools or settings: `.mcp.json`,
   `.claude`, `.codex`, `.cursor`, `.opencode`, `opencode.json`, `opencode.jsonc` and `.kodel`.
3. writes into `.kodel-review/` of the copy the patch of the run so far (`change.patch`, at most 2 MB), the latest
   version of each text attachment of the run (`attachment-<name>`, so a reviewer of a plan kept as an attachment
   sees the plan; `docs/attachments.md`) and the prompt (`prompt.md`). The prompt has the task, the check's prompt, the rule to only read and not to run tests
   or builds, the questions the step's agent asked the person (`pipeline_ask`, `docs/questions.md`) with the person's
   answers, as data between markers (at most 16 KB, the newest kept), so that a reviewer does not count a choice the
   person made against the author, and the shape of the JSON report it must answer with. Every text is redacted first.
4. starts the reviewer in the copy, read-only and without the project's MCP servers or hooks:

| engine | started as |
| --- | --- |
| `claude` | `claude -p` with no MCP server (`--strict-mcp-config`), the user's settings only (`--setting-sources user`), and the tools `Read`, `Grep` and `Glob` |
| `codex` | `codex exec --sandbox read-only --ephemeral --ignore-rules` with no MCP server; only the last message it writes to a file is read, and none is a broken round |
| `opencode` | `opencode run --standalone --agent plan` (the agent of opencode that does not edit), the prompt as an attached file |
| a profile of `engines:` | the profile's `command` with the prompt on stdin, and `model_flag` for `model` |

A profile is used **only as committed**: the reviewer is the judge, and a judge read from a config the author's
shell could have edited would be the author's. A profile that differs from the last commit is a broken round.

The host keeps the step's heartbeat going while the reviewer runs. The reviewer's answer is the JSON object
`{"completeness": "complete", "rows": [...]}`, found in the engine's output (a fenced block is unwrapped). Each
row gets an id, `F<round>.<n>`. The report of each round is kept in the run's folder
(`reports/<node>-<attempt>-check<n>-r<round>.json`), with the engine and the tree it reviewed.

A workspace of several repositories (`docs/workspaces.md`) is not reviewed yet: there the round is broken.

## The engine of the run

A check without `engine` reviews with the coding agent that drives the run. Kodel learns which one at the start:

- the starter that also starts that agent says it: `kodel daemon`, a person's start from the TUI or the window;
- otherwise the name the MCP client gives itself picks `claude`, `codex` or `opencode` (a name that contains one
  of the words). The name only picks one of the three engines kodel knows; it never names a command.

A start that cannot tell, for a pipeline with such a check, is refused before anything is written, with the check
ids that need `engine:`. A run that has no engine of its own recorded (one started before this change) gets a
broken round for such a check.

## The rounds

A round that fails sends the step back to its author. Its failure is not counted in
`max_consecutive_failures`: the rounds, and the person's question after the last, bound it instead. It is an
attempt of the node like any other, so it counts in `max_attempts`.

The step comes back with:

- `reentry_feedback`: the blocking findings, each a JSON row with its `id` (at most 32 KB of them);
- `rounds`: `{check_id, round, max_rounds, can_stop}`.

A failed round ends the attempt with the label `round_failed`, which no edge takes: the step is entered again
whatever edges the node has, also when it has one for `failed` (that one is for its other checks).

When the author hands the step in again with `pipeline_complete_step`, it may answer the findings in `replies`:
`{check, finding, status, reason?}`, where `check` is the check id (`impl/agent#2`), `finding` an id of the last
round of that check, and `status` is `fixed` or `rejected`. A rejection needs a `reason` (at most 2000
characters). A reply to a finding the last round did not have, or two replies to one finding, is refused.

### The author stops the rounds

From `min_rounds` on, the author may say the reviewer need not look again: `recheck: false` on
`pipeline_complete_step`. This is offered only where the step's `rounds.can_stop` is `true`. Then:

- the stop ends the rounds of each check that has run its `min_rounds` (at least one) and lets the author stop;
  every other check of the step runs as usual: one that has not run its minimum yet, and one with
  `author_can_stop: false`;
- every failing finding of the last round of a check the stop ends needs a reply, else the hand-in is refused
  with `FINDINGS_UNANSWERED`, which lists the missing ones;
- a stop that would end no check, because every check that has run its minimum has `author_can_stop: false`,
  is refused with `RECHECK_NOT_ALLOWED`; one before any minimum changes nothing: the reviewer runs.

A stop skips the reviewer of each check it ends for that hand-in, and the journal says so (`check_round` with
`stopped_by_author: true`). The findings the author rejected go to the person at the gate (below).

### The rounds run out

When the round numbered `max_rounds` fails, the step does not fail. The engine asks the person (`docs/questions.md`):

| option | what follows |
| --- | --- |
| `accept` | the check counts as passed and is not run again in this visit of the step (a later hand-in skips it, `check_round` with `accepted_by_person: true`); its findings need no reply and go on to the gate |
| `round` (the recommendation) | one more round: the author gets the findings again and the reviewer looks once more |
| `back` | one more round, with the person's words for the author (the answer's `reply`) |

`accept` is the person's alone. A manager that answers for the person (`decisions.agent.answer_question`,
`docs/decisions.md`) may choose `round` or `back`, never `accept`.

### A broken reviewer

A reviewer that is missing, exits with an error, takes longer than `timeout`, prints no JSON report with rows, or
reports `completeness` other than `complete` cannot judge. That is no round, and the author cannot fix it: the step
waits and the run pauses with the reason `check_broken`. Once the reviewer works again, the person runs
`kodel resume <run>`, which runs the check again.

### `carry_findings`

From round 2, the reviewer also gets the last round's findings and the author's replies to them, between markers
and as data, and the patch since the last round (`since-last-round.patch`). It is asked to check whether each
finding is fixed, to let a rejected one stand only if its reason does not hold, and to look for new problems only
in what changed. A finding that still stands keeps its id; a new one gets a new id. A prompt over 256 KB is a broken
round.

Without it every round is a fresh review of the whole change.

Rounds are counted per visit of the step: a step entered again along an edge (after a rejection at a gate, say)
starts its rounds over.

## At the gate and in the report

At the next gate, the `waiting` answer carries `review_notes`: the findings the author rejected, with the reason
(a later `fixed` reply to the same finding takes it off), and the checks a person accepted after their last round.
The agent is told to name them to the person.

The run report (`kodel report`, `manager_run_report`, `history_run_details`) has, per check judged in rounds,
`rounds`: how many ran, how many failed, how often the author stopped them, the findings counted, the rejected
findings with their reasons, what the person answered (`accept`, `round`, `back`), the seconds the reviewer
ran over all rounds, and what it used (`usage`: USD, tokens in and out, summed over the rounds whose engine said:
claude's envelope, opencode's step events, the token count of codex's log). Each `check_finished` of such a
check carries the `usage` of its round, and the kept report of the round has it too.

The journal has one `check_round` per round (the check id, the round, whether it passed, the finding ids) and the
author's `recheck` and `replies` on `agent_completed`.

## What the tests cannot show

The read-only modes of claude, codex and opencode are the engines' own; the tests check the command lines kodel
builds, not that an engine keeps to them. A reviewer started from a profile runs as its command says.
