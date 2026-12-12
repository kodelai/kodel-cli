# Pipelines in the window

A pipeline is the way a task goes in a project: the steps the agent does, the checks the engine runs on its work, and
where the person decides (the format: `examples/pipelines/feature.yaml`, and `pipeline_docs` for the agent). This page
says where a project's pipelines are kept, how the person sees and changes them in the window (the desktop app and the
web UI), and who decides what.

## Where pipelines are kept

A project's pipelines are kept in one of two places, a setting of the project on the node's machine
(`pipelines.store` in its settings, `docs/tasks.md`, "Where tasks are kept"; the Pipelines section of the window's
settings):

| `store` | Folder | A save |
| --- | --- | --- |
| `home` | `<state base>/projects/<project_id>/pipelines` (or `checkouts/<key>/pipelines`): with the project's settings | needs no commit; the node keeps each version |
| `project` | `.kodel/pipelines` of the repository | writes the file in the working copy; the node commits nothing, the person commits it like any other change |

When the person has not chosen, the node finds the place: the repository's `.kodel/pipelines` when it has pipelines and
the folder under the state base has none (a project set up before this setting), else the state base. So a new
project keeps its pipelines on the machine, and a project with committed pipelines keeps them where they are until the
person chooses. Choosing a place moves nothing by itself: the files of the other place stay there and are not used.
When the new place has no pipeline and the one left has some, the window offers to bring them over at the switch
(`bring` with `pipelines.store`): it is the person's choice, and the node copies the files when the settings are saved,
never into a place that already has pipelines. A copy into the repository is a change of its working copy, left for the
person to commit.

The engine reads the place at every call (`LocalPipelineHost`, `pipeline-store.ts`): a run, `pipeline_list`,
`pipeline_resolve` and an accepted proposal all use it. A run keeps a copy of the pipeline it started with, wherever the
file is, so a change never reaches a run in flight. A pipeline kept on the machine is not in the run's worktree, so the
question "the working version or the committed one" (`pipeline.uncommitted`) is never asked for it.

## Versions

The node keeps a version of a pipeline each time the person saves it in the window or accepts an agent's proposal of
it: the text, who (`person`, or `agent` for a proposal the person accepted) and when, with the summary given. A file
changed by other means (an edit by hand, a checkout) has no version until the next save, which first keeps the text it
replaces (`before`). The versions are under the project's folder of the state base
(`pipeline-versions/<name>/`), whatever the place of the pipelines, at most 200 of each.

## The window

**Pipelines** in the left column, with the number of the agent's proposals that wait.

- **The list**: the proposals that wait, then a card per pipeline (its description, a strip of its steps, how many
  runs go on it), and a file that does not read as a pipeline with the engine's reason.
- **A pipeline**: its steps as a diagram from the top down; each step's block says its title (`name`, else the slug)
  and the one line of its `description` (one line, at most 200 characters, words only: changing it redoes no work). The main path (the first step, then each step's way on
  its success) is the first column; the other branches of a fork stand beside it on the same rows; a step reached on
  another outcome stands to the right of the step it comes from. A way back to an earlier step is a mark on the step
  (`↺ impl`), and a line only for the chosen step. With runs behind it, each step says its median time and how often
  it fails (over the runs of its present definition). Choosing a step opens its window on the right: its prompt or
  command, its checks, where each outcome leads, its limits and its history.
- **YAML** and **History**: the text, and the versions the node keeps, each with what restoring it would change.
- **Edit** starts a draft. The step's window becomes a form (the prompt, the context, the model, the checks' failing
  values, where each outcome leads, a step added after it or removed) and the YAML an editor; both change one text.
  The node makes a form's change in the text itself, at the place the YAML parser gives (`editPipelineText`), so that
  the comments, the blank lines and the alignment stay, and the diff shows only that change. Every version of the draft
  is checked by the engine's own validator (`POST .../pipelines/check`), the one a run starts with: the problems are
  shown at their line and on their step, and a draft with a problem is not saved. **Review and save** shows what
  changes per step and the diff, then saves (`POST .../pipelines`), refused when the pipeline changed since the draft
  began. A draft is kept in the page's storage until it is saved or discarded.
- **A proposal** of the agent: its summary, what changes per step, the commands it would run that are new, and the
  diff; **Accept** writes it as shown, **Discard** drops it, **Edit first** opens it as the person's draft.
- **Asking the agent**: the box under a pipeline starts a session of the agent in the project (the Worker mode,
  `docs/web.md`) that proposes the change with `pipeline_propose_change`; the proposal then waits in the list.
- **New pipeline**: designed by the agent (`/kodel-design`, a session of its own), from a template, from a copy of one
  of the project's, or empty; it is a draft until saved.
- The header of a run's feed names its pipeline as a link to it.

## Who decides

The person: a save and an accept are calls of a paired device (`docs/web.md`, "The pipelines of a project"), and no
agent tool reaches them. The agent proposes, outside a run with `pipeline_propose_change` without `run_id`, and never
writes a pipeline file itself, in `.kodel/pipelines` or in the node's folder. A save refuses a text that has something
that looks like a secret: the window shows texts redacted, and what is shown redacted is not edited there.
