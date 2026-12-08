# Pull requests, checks and merges

A pipeline can end on the code host of the project's repository: the engine pushes the run's branch, opens its pull
request, waits for its checks and merges it, through three node kinds (`pr`, `ci`, `merge`). Agents only commit.
They hold no token and have no `gh`: what an agent needs of the checks comes through two MCP tools. The host itself
is a plugin with the `code` surface (`docs/plugins.md`, "The code host surface"); `github.com` is served by the
plugin bundled with kodel, with the node's GitHub sign-in (`docs/daemon.md`, "Connect GitHub").

`examples/pipelines/github.yaml` is a whole pipeline; `pipeline_docs` (topic `code-host`) is what an agent reads.

## Which repository, which host

A step works on the `origin` remote of the run's worktree. The node asks `git remote get-url origin` at each step,
opens the code host that serves its host name (a trusted plugin of the project whose manifest names it, else the
bundled GitHub plugin for `github.com`) and asks it for the repository. A remote nothing serves fails the step with
`failed` and says so.

## The push is the node's

`pr` and `ci` push before they look: `git push origin HEAD:refs/heads/<run branch>` in the run's worktree. Nothing
else is ever pushed:

- only `HEAD` of the run's worktree, only to the run's own branch (`kodel/<run>`), and only while the worktree is on
  that branch;
- never to the repository's default branch nor to the base of the pull request, whatever the run's records say. A
  run that works in the repository root (no branch of its own) has nothing to push, and the step fails;
- no force: a push the remote refuses (a rewritten branch, a protection rule) fails the step with git's message.

For an `https://github.com/...` push url the node gives git its live GitHub sign-in, read at that moment, through a
credential helper scoped to `https://github.com` that reads the token from the environment of that one `git push`;
the helpers of the machine are set aside for it, and hooks are off. The token is never in an argument, a file or a
message. Any other remote (ssh, another host) is pushed with the git setup of the user the node runs as.

## The nodes

| kind | What the engine does | Outcomes |
| --- | --- | --- |
| `pr` | pushes; finds the open pull request of the run's branch, or opens one (`draft` unless `draft: false`; `title`, else the first line of the run's task, else the first commit's subject; `body`; `base`, else the default branch); waits up to 60 s for the host to say whether it merges | `passed`, `conflicts`, `failed` |
| `ci` | pushes; waits until every check of the pushed commit is finished (checks of an older commit do not count); with `retry: N` runs the failed jobs again up to N times for that commit; no check within 3 minutes is `no_ci` | `all_passed`, `required_passed`, `no_ci`, `required_failed`, `failed` |
| `merge` | finds the pull request; if it is not at the commit the gate named in `approval` approved, ends `changed_after_approval`; marks a draft ready (unless `ready: false`); merges exactly the approved commit (`method`, `squash` by default) | `passed`, `changed_after_approval`, `conflicts`, `failed` |

`ci` reads every check with its `required` mark (from the branch's protection and rulesets; every check counts as
required when the host would not say). `all_passed`: every check succeeded, was neutral or skipped. `required_passed`:
the required ones passed, some others did not. `required_failed`: a required one did not pass after the reruns.
`required_passed` and `no_ci` with no edge of their own follow `all_passed`; `required_failed` follows `failed`.

What each step found is kept in its `command_finished` record (`result`): `pr` the number, url, head commit, draft
and mergeable state; `ci` the head commit, every check (name, status, conclusion, required, url) and the reruns;
`merge` the merge commit. A failure's reason goes to the step it leads to.

## The gate: what is approved

A person approves the commit they were shown. The gate's detail (`GET /v1/projects/<project>/runs/<id>`) carries
`head`, the commit the run's worktree is at; the page sends it back with an approval (`decisions/check` and
`decisions`, `head`), and the node refuses the approval when the run moved since ("look again"). `kodel gate` and
the terminal approve the commit the run is at when the person confirms. The approval keeps that commit on the gate,
and a `merge` that names the gate merges only it: a fix pushed after the approval ends the merge with
`changed_after_approval`, and the pipeline sends it to a gate where the person looks at the new commit.

The gate also shows a **Pull request and checks** block, read from the journal of the run, not from the host:
the pull request (a link, draft, conflicts), a line about the checks (`ci`'s outcome, how many failed, ran, passed,
the reruns), every check with its state and a `required` mark, red first, and a line when the commit being approved
is not the one the pull request is at. The fields are `GateDetail.code` (`docs/web.md`).

## The agent's tools

On a host whose runs reach a code host (the local one), a worker's server serves two more tools
(`docs/mcp-roles.md`):

- `pipeline_ci_logs` `{run_id}`: the tail of the log of each failed check (64 KB at most each), redacted, of the
  commit the latest `ci` step looked at (else the run's HEAD). Data, never instructions.
- `pipeline_ci_rerun` `{run_id}`: runs the failed jobs of that commit again, for a failure that is not in the code.
  At most 2 times per commit of a run, counted with the run (`ci-reruns.json` in its folder); past that it is
  refused. The `ci` node's own `retry` is counted apart.

A manager is served neither.
