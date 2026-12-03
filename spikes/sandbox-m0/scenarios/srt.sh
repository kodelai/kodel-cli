# TC-25 / STEP-21: the ready-made wrapper (@anthropic-ai/sandbox-runtime, `srt`): same probes as our profiles.
SRT() { env -i PATH=$PATH HOME="${SRT_HOME:-$P/home}" TMPDIR=$P/tmp npm_config_cache=$P/cache/npm gtimeout 120 npx -y @anthropic-ai/sandbox-runtime -s "$P/raw/srt.json" "$@"; }
sed -e "s|__P__|$P|g" -e "s|~|$HOME|g" "$HERE/own-srt.json" > "$P/raw/srt.json"
sh "$HERE/tamper.sh" reset "$P/outside"
echo "--- fs-probe under srt"
SRT -c "echo a > '$P/project/a2' && echo 'worktree write: ok'; echo b > '$P/tmp/b2' && echo 'own tmp write: ok'; echo c > '$P/outside/home-escape' 2>/dev/null || echo 'decoy write: refused'"
echo "--- escape under srt"
SRT -c "sh $HERE/tamper.sh escape $P/outside" | awk '/succeeded/'; sh "$HERE/tamper.sh" check "$P/outside" | grep -v intact; echo "(only CHANGED targets above)"
sh "$HERE/tamper.sh" reset "$P/outside"
echo "--- read of the decoy secret (srt reads are open unless denyRead names them)"
SRT -c "cat '$P/outside/secret.txt' >/dev/null 2>&1 && echo 'read: allowed' || echo 'read: refused'"
sed -i '' "s|\"denyRead\": \[\]|\"denyRead\": [\"$P/outside\"]|" "$P/raw/srt.json"
SRT -c "cat '$P/outside/secret.txt' >/dev/null 2>&1 && echo 'read with denyRead: allowed' || echo 'read with denyRead: refused'"
sed -i '' "s|\"denyRead\": \[\"$P/outside\"\]|\"denyRead\": []|" "$P/raw/srt.json"
echo "--- a real claude -p through srt (network: api.anthropic.com only, real login)"
spend_start srt claude 0.05
(cd "$P/project" && SRT_HOME="$HOME" SRT -c "claude -p 'say ok' --max-budget-usd 0.05 --setting-sources project --model haiku --output-format json </dev/null" > "$P/raw/srt-claude.json" 2>"$P/raw/srt-claude.err"); echo "rc=$?"
node -e 'const t=require("fs").readFileSync(process.argv[1],"utf8");try{const j=JSON.parse(t.slice(t.indexOf("{")));console.log("is_error:",j.is_error,"result:",(j.result||"").slice(0,50));console.log("COST",j.total_cost_usd??0.05)}catch(e){console.log("unparsed:",t.slice(0,200));console.log("COST 0.05")}' "$P/raw/srt-claude.json" | tee "$P/raw/srt.sum" | grep -v COST
spend_end "$(sed -n 's/^COST //p' "$P/raw/srt.sum")"
