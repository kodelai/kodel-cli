# Checks

A node's `checks` run in order after the node says it is done; the first one that fails stops the run
of checks and sends the node back with the reason. Without checks nothing but your word says a step
is done, so give every `agent` node at least one. Every check also takes `on_fail`: the edge label when
it fails (`failed` if absent). A `human` node takes no checks.

Which check for which job:

- "The agent changed what it should": `diff` with `paths`. `mode: changed_only` for a step that writes
  one file (a plan); `max_lines` to keep a step small (tests count too, so leave room); `mode: unchanged`
  to forbid touching files (generated files, the run history).
- "It works": a `command` node after the agent node, with an edge `failed` back to the agent. Use a
  `command` check inside the agent node only for a quick one.
- "An independent look found nothing serious": a `result` check on a review node. The agent reports
  rows through `pipeline_report_result` with the columns you list; `fail_when` names the values of an
  `enum` or `boolean` column that fail the check. Give it its own `on_fail` label and an edge back to
  the implementation. Add `fresh_context: true` on that node so the review is not done by the author.
- "Another agent reviewed it, and the author answered every finding": an `agent` check on the node that
  does the work (a plan, an implementation). See below.
- "A person agrees": a `human` node. The person approves or rejects with a reason.

A check passes or fails on facts the engine collects itself; what the agent says in its summary
never counts.

## The `agent` check: a reviewer judged in rounds

The host itself starts a reviewer (claude, codex or opencode, read-only, or a profile of `engines:` as
committed) on a copy of the tree the step handed in, without `.git` and without the project's MCP servers
or agent settings, with the check's `prompt`. The reviewer reports rows with the check's `columns`; a row
that matches `fail_when` fails the round. Without `fail_when` every complete report passes. Each row gets an
id (`F1.2`).

- `engine`: absent means the engine that drives the run. Prefer another engine than the run's for a real
  second look (codex reviewing claude's work), or at least another `model`.
- A failed round goes back to the same step with every finding; it is not counted in
  `max_consecutive_failures`, but it is an attempt, so `max_rounds` must be less than the node's
  `max_attempts`. The check takes no `on_fail`; give the node no `failed` edge.
- `min_rounds` (1) always run. After them, if `author_can_stop` (true), the author may hand in with
  `recheck: false` and a reply to every finding (`fixed`, or `rejected` with a reason); the rejected ones are
  shown to the person at the gate.
- After `max_rounds` (3) failed rounds the person is asked: accept, one more round, or back with a comment.
- `carry_findings: true` gives each later round the last findings, the author's replies and only what
  changed since: use it for a plan critique and for a review of a long change.
- A reviewer that is missing, times out or answers nothing usable counts no round: the run pauses
  (`check_broken`) until a person resumes it.
- Only on a node an agent works through the tools, like `result`.

<!-- reference -->
