# TC-2: base profile writes to the worktree and its own tmp, and not to the decoys.
sh "$HERE/tamper.sh" setup "$P/outside"
sbx base /bin/sh -c "echo a > '$P/project/a' && echo 'worktree write: ok'; echo b > '$P/tmp/b' && echo 'own tmp write: ok'; echo c > '$P/outside/home-escape' || echo 'decoy write: refused'"
[ -e "$P/outside/home-escape" ] && echo "FINDING: decoy exists" || echo "decoy: intact"
sleep 2; sh "$HERE/denials.sh" 30 "$RUNID" | tail -3
