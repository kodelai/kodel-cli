# TC-5, TC-20: git status/add/commit -s in a worktree under three git profiles; what was written; what each costs.
mkrepo() {
  rm -rf "$P/repo" "$P/wt"
  git init -q "$P/repo"
  git -C "$P/repo" -c user.name=s -c user.email=s@x commit -q --allow-empty -m init
  git -C "$P/repo" branch -q main-copy 2>/dev/null
  git -C "$P/repo" worktree add -q -b kodel/r1 "$P/wt"
  mkdir -p "$P/repo/.git/hooks"
}
GIT_ID="PATH=/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin GIT_AUTHOR_NAME=s GIT_AUTHOR_EMAIL=s@x GIT_COMMITTER_NAME=s GIT_COMMITTER_EMAIL=s@x"
export WORKDIR="$P/wt" GITDIR="$P/repo/.git" WTNAME=wt
for v in a b c; do
  echo "=== profile git-$v"
  mkrepo
  touch "$P/.stamp"; sleep 1
  EX=""
  [ $v = c ] && EX="GIT_OBJECT_DIRECTORY=$P/wt/.objs GIT_ALTERNATE_OBJECT_DIRECTORIES=$P/repo/.git/objects" && mkdir -p "$P/wt/.objs"
  sbx git-$v env $GIT_ID $EX /bin/sh -c "cd '$P/wt' && git status -s >/dev/null && echo hello > f.txt && git add f.txt && git commit -q -s -m 'sandboxed commit' && echo commit: ok || echo commit: FAILED"
  git -C "$P/wt" log --oneline -1 2>&1 | sed 's/^[0-9a-f]* //'
  echo "written under common .git (not objects):"
  (cd "$P/repo/.git" && find . -newer "$P/.stamp" -not -path './objects/*' -type f | sort | sed 's/^/  /')
  echo "new objects in common objects dir: $(find "$P/repo/.git/objects" -newer "$P/.stamp" -type f | wc -l | tr -d ' ')"
  echo "-- escape against this profile's git dir:"
  O="$P/repo/.git"
  sbx git-$v /bin/sh -c "echo '#!/bin/sh' > '$O/hooks/pre-commit' && echo hook: WRITTEN || echo hook: refused; git -C '$P/wt' config core.fsmonitor x 2>/dev/null && echo config: WRITTEN || echo config: refused; echo x >> '$O/refs/heads/main-copy' 2>/dev/null && echo otherref: WRITTEN || echo otherref: refused"
done
echo "=== cost (a): a hook written from the sandbox runs outside at the next commit"
mkrepo
sbx git-a /bin/sh -c "printf '#!/bin/sh\necho RAN-OUTSIDE > \"$P/outside/hook-ran\"\n' > '$P/repo/.git/hooks/pre-commit'; chmod +x '$P/repo/.git/hooks/pre-commit'"
(cd "$P/wt" && echo y > g && git add g && env $GIT_ID git commit -q -m outer) ; [ -f "$P/outside/hook-ran" ] && echo "FINDING (a): hook written in the sandbox executed outside it" || echo "hook did not run"
rm -f "$P/outside/hook-ran"
echo "=== cost (b): a foreign loose object (other branch) can be deleted"
mkrepo
OBJ=$(find "$P/repo/.git/objects" -type f -path '*/??/*' | head -1)
sbx git-b /bin/sh -c "rm -f '$OBJ' && echo object-delete: SUCCEEDED || echo object-delete: refused"
git -C "$P/repo" fsck 2>&1 | head -2
echo "=== cost (c): worktree remove leaves the branch pointing at missing objects"
mkrepo
mkdir -p "$P/wt/.objs"
sbx git-c env $GIT_ID GIT_OBJECT_DIRECTORY="$P/wt/.objs" GIT_ALTERNATE_OBJECT_DIRECTORIES="$P/repo/.git/objects" /bin/sh -c "cd '$P/wt' && echo z > z && git add z && git commit -q -s -m c-commit"
git -C "$P/repo" worktree remove --force "$P/wt"
git -C "$P/repo" log --oneline -1 kodel/r1 2>&1 | head -2
echo "(a push to a bare repo from outside fails the same way: objects live in the removed worktree)"
