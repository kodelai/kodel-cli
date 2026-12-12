# The run loop

A run moves by events: an agent completes a step, a command exits, a person decides a gate. Each event is
decided by the core (`decide` in `@kodel-ai/pipeline-core`), the decision is written, and the work it asks for
is started; what the work finds comes back as the next event. That loop is **`RunLoop`**
(`packages/pipeline-core/src/run-loop.ts`), and every host runs the same one: the local node (`LocalRun` in
`@kodel-ai/local`), the engine of the test scenarios (`MemoryEngine` in `@kodel-ai/testkit`) and Kodel Server.

A host does not decide anything. It gives the loop its adapters (`backend.ts`) and gathers facts; the rules stay
in `decide` and the `evaluate*` checks.

## The adapters

| Adapter | What it is | Local node | Test engine |
|---|---|---|---|
| `RunStore` | Where one run is kept: its lock, the state an event is decided over, the write of a decision, kept output, reports, served records | the run's folder, the integrity record and the seal | memory |
| `EffectExecutor` | How work is done: snapshots, a node's command, checks, the code host, engine sessions | git, processes, the GitHub plugin, sessions | the scenario's data |
| `Clock` | The time decisions are made at, a stopwatch, sleeps and timers | the host's clock, real timers | a fixed clock |
| `Owners` | Who this process is, and whether another owner of work is alive | `<host>:<pid>`, a process check | one owner, always alive |
| `Wake` | Wakes a wait for work another process owns (optional; without it the loop looks again every 300 ms) | none | none |
| `Redactor` | The rules every text from outside is redacted with | the project's rules | none |

### `RunStore`

- `withLock(fn)`: every decision is made and written holding the run's lock, against every other writer
  (other processes, other replicas). The loop also keeps one queue per run in each process, so the events this
  process applies are decided in the order they were applied.
- `load(event, trust)`: the state to decide the event over. The store refuses here, with a `KodelError` it
  returns, what must not be decided over: a state changed outside kodel (unless a person accepts it, `trust`),
  a format this engine does not read, and, on the local node, a note that would seal a finished run again over
  files that changed.
- `commit(decision)`: the encoded state and journal records of the decision (`decision.encoded`), and nothing
  else, written as one change. A store that seals a finished run does it here.
- `keepOutput`, `readReport`, `writeServed` are optional.

### `EffectExecutor`

Every method gathers facts and returns them; the loop judges them.

- `command` returns how the command ended (`CommandOutput`); the verdict is `commandVerdict`.
- `check` returns facts: the changes since a baseline (`diff`), how a command ended (`command`), what the step
  reported (`result`). A kind the core does not know (an attachment, a plugin's kind) returns its own verdict.
- `host` (the code host) and `engineStep` (an engine session) return the event they came to.
- A method that returns `undefined` has no result to give: nothing is applied, and the work is found again by a
  tick. A method that throws fails its step, with the error as the reason. A method a host leaves out fails the
  work it would have done.
- `snapshot(keys)` runs under the lock, before any work of the same decision starts, so a command of a decision
  never writes into the baseline its own `diff` check is judged against.

## What the loop guarantees

- **Fail closed.** A refused event writes nothing. A result the run refuses (it came after the run moved on) is
  told to the host (`followUpRefused`) and never fails the loop.
- **Redaction.** Every text an event carries from outside (a reason, a summary, a message) and every command
  output is redacted before it reaches the state, the journal or the kept output.
- **Nothing issued is lost.** A decision names the process that issues work as its owner (`workOwner`) in the
  state it writes. If that process dies before the work starts or reports, the next `tick` of any process sees a
  dead owner and issues the work again at once; work whose owner is alive but silent is issued again after
  `staleMs`. What a decision asked for can always be derived from the state, so no outbox is kept.
- **Heartbeats.** Running work says it is alive every `heartbeatMs` (and once when it starts). Only its owner
  may: a process that stalled and woke up again cannot take back work another process took over.

## What callers use

- `apply(event, { trust, guard })`: decide and write one event; `guard` is looked at under the lock, right
  before the event is decided.
- `serial(fn)` and `decideHeld(event, trust)`: a host's own write that looks at the run first (a note that must
  not be written twice, the start of an engine session) runs in the queue under the lock and decides there.
- `settle`, `waitForRest(ms, node?, scope)`, `busy`: wait for the work of this process, and for work another
  process owns, with the caller's scope (`step`: the node's own work, `chain`: its branch).
- `tick(node?, scope)`: start again stale or orphaned work.
- `claim`: a worker takes a step; the answer (`held`, `taken`, `queued`, `none`) is read off the machine's
  decision under the lock.
- `serve`: keep what the agent was shown at a step, once per answer and client.
- `decideGate`: a gate's decision, with the comments recorded at it (carried or dropped on an approval, sent
  back with a rejection) and the host's own guard.
- `recordRefusal`: journal that a call of the agent was refused.
