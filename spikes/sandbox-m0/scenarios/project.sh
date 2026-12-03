# Make the throwaway kodel project in $P/project (git, pipeline `spike`, a gate), commit it.
mkdir -p "$P/project/.kodel/pipelines"
cat > "$P/project/.kodel/pipelines/spike.yaml" <<'YML'
name: spike
description: Throwaway pipeline of TASK-283X.
nodes:
  - slug: install
    kind: command
    command: "echo install-ok"
  - slug: build
    kind: command
    command: "echo build-ok"
  - slug: work
    kind: agent
    prompt: Reply that nothing is to be done.
  - slug: approve
    kind: human
    prompt: Is it right?
edges:
  - { from: install, to: build }
  - { from: build, to: work }
  - { from: install, to: work, when: failed }
  - { from: build, to: work, when: failed }
  - { from: work, to: approve }
  - { from: approve, to: work, when: rejected }
YML
printf 'worktree:\n  mode: off\n' > "$P/project/.kodel/config.yaml"
printf '.kodel/runs\n' > "$P/project/.gitignore"
cd "$P/project" && git add -A && GIT_AUTHOR_NAME=s GIT_AUTHOR_EMAIL=s@x GIT_COMMITTER_NAME=s GIT_COMMITTER_EMAIL=s@x git commit -q --amend -m "spike project" 2>/dev/null || git commit -q -m "spike project" && echo "project ready: $(git log --oneline -1)"
