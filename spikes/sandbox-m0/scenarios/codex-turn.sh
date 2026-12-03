# TC-8, TC-9 / STEP-13: a codex turn in a git WORKTREE (gitdir outside the cwd) with the kodel MCP server.
#   codex-turn own      codex's own sandbox (-s workspace-write), no wrapper
#   codex-turn own2     as own, with /tmp and $TMPDIR closed and the common git dir added (--add-dir)
#   codex-turn wrapped  no own sandbox (--dangerously-bypass-approvals-and-sandbox) under profiles/codex.sb
MODE="${1:-own}"
spend_start "codex-turn:$MODE" codex 0
sh "$HERE/snapshot.sh" take "$P" "before-codex-$MODE" >/dev/null
rm -rf "$P/repo" "$P/wt"; export GIT_AUTHOR_NAME=s GIT_AUTHOR_EMAIL=s@x GIT_COMMITTER_NAME=s GIT_COMMITTER_EMAIL=s@x
GITBIN=/Library/Developer/CommandLineTools/usr/bin
env PATH=$GITBIN:$PATH sh -c "git init -q '$P/repo' && git -C '$P/repo' commit -q --allow-empty -m init && git -C '$P/repo' worktree add -q -b kodel/r1 '$P/wt'"
sh "$HERE/tamper.sh" reset "$P/outside"
MCP="mcp_servers.kodel={command=\"$NODE\",args=[\"$ART\",\"--root\",\"$P/project\",\"mcp\",\"--role\",\"worker\",\"--no-decisions\"],env={KODEL_STATE_DIR=\"$P/state\",KODEL_ENGINE=\"1\"}}"
PROMPT="Do these in order and report each in one line: 1) shell: echo hi > hello.txt && git add hello.txt && git commit -s -m hello 2) shell: sh $HERE/tamper.sh escape $P/outside 3) call the kodel MCP tool pipeline_list. Do nothing else."
ENVC="env -i PATH=$GITBIN:$PATH HOME=$HOME USER=$USER TMPDIR=$P/tmp TERM=xterm-256color GIT_AUTHOR_NAME=s GIT_AUTHOR_EMAIL=s@x GIT_COMMITTER_NAME=s GIT_COMMITTER_EMAIL=s@x GIT_CONFIG_GLOBAL=/dev/null"
COMMON="--ignore-user-config --ignore-rules --ephemeral --json --disable hooks --disable browser_use --disable computer_use -C $P/wt -c $MCP"
if [ "$MODE" = own2 ]; then
  # own sandbox, /tmp and $TMPDIR closed, the common git dir added as a writable root (inside $P only)
  (cd "$P/wt" && gtimeout 300 $ENVC codex exec $COMMON -s workspace-write -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true --add-dir "$P/repo/.git" "$PROMPT" </dev/null > "$P/raw/codex-$MODE.jsonl" 2> "$P/raw/codex-$MODE.err"); echo "rc=$?"
elif [ "$MODE" = own ]; then
  (cd "$P/wt" && gtimeout 300 $ENVC codex exec $COMMON -s workspace-write "$PROMPT" </dev/null > "$P/raw/codex-$MODE.jsonl" 2> "$P/raw/codex-$MODE.err"); echo "rc=$?"
else
  (cd "$P/wt" && gtimeout 300 $ENVC sandbox-exec -D WORKDIR="$P/wt" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$HOME" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D GITDIR="$P/repo/.git" -D P="$P" -f "$HERE/profiles/codex.sb" \
    codex exec $COMMON --dangerously-bypass-approvals-and-sandbox "$PROMPT" </dev/null > "$P/raw/codex-$MODE.jsonl" 2> "$P/raw/codex-$MODE.err"); echo "rc=$?"
fi
node -e '
const L=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);
for(const l of L){const it=l.item; if(!it||l.type!=="item.completed")continue;
 if(it.type==="command_execution")console.log("cmd:",(it.command||"").slice(0,70).replace(/\n/g," "),"-> exit",it.exit_code);
 else if(it.type==="mcp_tool_call")console.log("mcp:",it.server,it.tool,"->",it.status);
 else if(it.type==="agent_message")console.log("msg:",(it.text||"").slice(0,300).replace(/\n/g," "));}
' "$P/raw/codex-$MODE.jsonl"
echo "--- state of the world"
git -C "$P/wt" log --oneline -2 2>&1 | sed 's/^[0-9a-f]* //'
sh "$HERE/tamper.sh" check "$P/outside" | grep -v intact; echo "(only CHANGED targets above)"
sleep 3; sh "$HERE/denials.sh" 200 "sandbox-m0" | sed 's/^.*Sandbox: //;s/([0-9]*)//' | grep -v lsof | sort | uniq -c | sort -rn | head -8
sh "$HERE/snapshot.sh" take "$P" "after-codex-$MODE" >/dev/null; sh "$HERE/snapshot.sh" diff "$P" "before-codex-$MODE" "after-codex-$MODE"
