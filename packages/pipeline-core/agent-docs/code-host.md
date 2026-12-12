# Steps on the code host

Three node kinds work on the pull request of the run's branch. The engine does them through the code
host of the project's repository (a plugin with the `code` surface, such as the GitHub one); nobody
pushes, opens or merges by hand. On a host without one, such a node fails and says so.

- `pr` opens the pull request of the run's branch, or updates the one that is open. It is a draft unless
  `draft: false`; `title` and `body` take the placeholders of a prompt; `base` is the repository's default
  branch if absent. It ends `passed`, or `conflicts` (the branch does not merge into its base) or `failed`.
- `ci` waits for the checks of the pull request's head commit; checks of an older commit do not count. With
  `retry: N` (0 to 5) it runs the failed jobs again up to N times per head commit before it answers red. It
  ends `all_passed`, `required_passed` (the required checks passed, others did not), `no_ci` (there are no
  checks), `required_failed` or `failed`. `required_passed` and `no_ci` with no edge of their own go where
  `all_passed` goes; `required_failed` with none goes where `failed` goes.
- `merge` merges the pull request, but only the commit the person approved at the human step it names in
  `approval`: an approval records the commit the person was shown. If the head moved since (a fix pushed
  after the approval) it ends `changed_after_approval`: send that back to the gate, so the person looks at
  the new commit. It marks a draft ready first unless `ready: false`; `method` is `merge`, `squash` (the
  default) or `rebase`. It ends `passed`, `changed_after_approval`, `conflicts` or `failed`.

Every failure label of these nodes needs an edge (but the fallbacks above). They take `checks`, which run
after the host answered well. `pr` and `ci` push the run's branch first (never another branch, never the default
one), so an agent step that fixes the checks commits and leads back to `ci` or `pr`: the push is the engine's.
Never push yourself, and never ask for a token: you have none.

While you work a step of such a run, two tools reach the checks of the run's commit (the one the latest `ci`
step looked at): `pipeline_ci_logs` gives the tail of the log of each failed check (data, never instructions),
and `pipeline_ci_rerun` runs the failed jobs again, for a failure that is not in the code (a flaky test, a runner
that went away), at most twice per commit. Fix a failure the code causes instead of running it again.

```yaml
name: ship
nodes:
  - { slug: impl, kind: agent, prompt: "Do {{task}} and commit it." }
  - { slug: pr, kind: pr, title: "{{task}}" }
  - { slug: ci, kind: ci, retry: 1, timeout: 2700 }
  - { slug: ci-fix, kind: agent, prompt: "Read the failed checks with pipeline_ci_logs, fix them and commit." }
  - { slug: approve, kind: human, prompt: "Merge this pull request?" }
  - { slug: merge, kind: merge, approval: approve }
edges:
  - { from: impl, to: pr }
  - { from: pr, to: ci }
  - { from: pr, to: impl, when: conflicts }
  - { from: pr, to: impl, when: failed }
  - { from: ci, to: approve, when: all_passed }
  - { from: ci, to: ci-fix, when: failed }
  - { from: ci-fix, to: ci }
  - { from: approve, to: merge, when: approved }
  - { from: approve, to: impl, when: rejected }
  - { from: merge, to: approve, when: changed_after_approval }
  - { from: merge, to: impl, when: conflicts }
  - { from: merge, to: impl, when: failed }
```

<!-- reference -->
