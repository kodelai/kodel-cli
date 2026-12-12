# Questions to the person (TASK-F8Y4)

The agent of a step can stop and ask the person, with `pipeline_ask`. The step waits until the person answers,
and then comes back to the same agent with the answer. The engine asks the same way when a check judged in rounds
fails its last round (`docs/agent-checks.md`).

## When to ask

Ask when the agent cannot go on well without the person:

- a fork in the work that neither the plan nor the code settles, and the result depends on it;
- a contradiction between the task, the plan and the code;
- being stuck on the same error.

Not to confirm what the plan already decided, and not for what the repository can tell. The tool's description
and the server's instructions say this to the agent.

## `pipeline_ask`

| parameter | required | meaning |
| --- | --- | --- |
| `run_id` | yes | the run |
| `node_slug` | no | the step that asks; needed only when several steps are open (a fork), else `AMBIGUOUS_STEP` |
| `attempt` | no | the attempt of the step |
| `claim_token` | no | the token of `pipeline_take_step`, for a worker of a fork |
| `message` | yes | what is going on, what the agent tried, what it needs (at most 4000 characters) |
| `questions` | no | at most 10 questions, each a choice |

A question has:

- `id`: `Q-1` to `Q-10`, each once;
- `question`: the text (at most 1000 characters);
- `context`: what part of the project it is about and where it comes from, readable without the code (optional,
  at most 2000);
- `options`: 2 to 5, each `{id, label, leads_to?}`. An id is a letter `A`-`E` or a short lowercase word;
  `leads_to` says what follows from choosing it. An open question goes in the message, not here;
- `recommendation`: the id of the option the agent would choose. It is taken for a question the person leaves
  unanswered.

A malformed ask is refused with `INVALID_ASK`, which names the problem. Every text is redacted before it is kept.

A step has one open question at a time: a second ask while one is open is refused with `QUESTION_OPEN`. Only an
open agent step can ask; a step set aside when the run was marked to stop cannot.

## While it waits

The step goes to the phase `question`. `pipeline_next_step` answers `waiting` with the reason `question`,
`question_id`, `question_from` (`agent` or `engine`), the message, the questions and `how_to_decide`
(`kodel answer <run>`, with `--node <slug>` when several steps wait). The agent tells the person what is asked,
with the options and the recommendation, and ends its turn, as at a gate. It does not answer the question itself.

There is no timeout: the step waits like a gate, and the run report counts the time from the question to its
answer as waiting for a person, not as work of the step (`questions`: how many were asked, and the seconds they waited). Its heartbeat stops, and a waiting question is listed in
`also_waiting` beside other decisions.

What wakes whoever waits:

- `kodel wait <run>` ends on the answer (`question answered at "<node>"`);
- `kodel monitor` and `manager_inbox` list an open question (kind `question`, with the command);
- `kodel daemon` resumes a background agent after the answer, as after a gate, and a background agent of
  `worker: sdk` gets one message that names the step;
- the TUI shows that a step asks a question; the person answers with `kodel answer` or in the window.

## How the person answers

**At a terminal:** `kodel answer <run>`. It prints the message and each question with its options, the
recommended one marked, and asks for an answer per question: an option's id picks it, Enter keeps the
recommendation, and any other text is the person's own answer in place of the options ("Other" in Claude Code). Then
it asks for a reply to the message. With flags it asks nothing:

```sh
kodel answer <run> --choice Q-1=B --other Q-2="both, the journal first" --reply "go on"
```

`--node <slug>` picks the step when several wait. It is a person's command: it refuses to run for an agent.

**In the window and on the web page:** the run's feed shows the questions one at a time, as Claude Code does: a row
of tabs (‹ ›, and the arrow keys) moves between them, each shows its options with the recommendation chosen and
"Your own answer", a pick moves on to the next, and the last tab, Review, lists every answer (a click goes back to
it) with the reply and Send. Send is on every tab: what is left takes its recommendation. A single question shows
with the reply and Send, without tabs. The node takes it in two calls, `answers/check` and `answers`, like a
gate's decision (`docs/web.md`).

**Through a manager:** with `decisions.agent.answer_question` in the project config, a manager (and a server with no
role) is served `pipeline_answer_question` and answers when the person tells it to in the chat
(`docs/decisions.md`). The answer is journaled as made by an agent. A manager never chooses `accept` of the
engine's question; that stays with the person. A worker is never given the tool.

## The answer

The answer is the person's `reply` (optional, at most 4000 characters) and one answer per question: the option
chosen, or the person's own words in place of the options (`other`, at most 2000 characters), or the recommendation
with `by: "default"` for a question left out. An option and own words for one question, an option the question does
not have, or a question answered twice, is refused. The engine's question takes one of its options only: the
person's words for the author of the step go in the `reply`.

The same step then comes back to its agent, in the same attempt, with `question`: the message, the questions, the
reply, the answers and `decided_by` (`person`, or `agent` when a manager answered). The agent goes on with the step
and hands it in as usual.

The journal keeps the texts: `question_opened` (the message and the questions) and `question_answered` (the
answers, the reply, and who answered). The run's state keeps only ids.

## Not yet

- a question that does not stop the step (the agent asks and works on);
- a form in the TUI;
- an answer in an MCP dialog (`decisions.dialog`, elicitation): the dialog is not offered for a question.
