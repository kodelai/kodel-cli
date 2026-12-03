# One sandboxed "say ok" on the real login; costs <= 0.05 USD; prints the result and which denials are new.
spend_start claude-probe-sbx claude 0.05
REALHOME="$HOME"
(cd "$P/project" && gtimeout 90 env -i PATH=$PATH HOME=$REALHOME USER=$USER TMPDIR=$P/tmp TERM=xterm-256color DISABLE_AUTOUPDATER=1 sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$REALHOME" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D P="$P" -f "$HERE/profiles/${PROF:-claude}.sb" claude -p "say ok" --max-budget-usd 0.05 --setting-sources project --model haiku --output-format json </dev/null > "$P/raw/probe-sbx.json" 2>"$P/raw/probe-sbx.err"); echo "rc=$?"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("is_error:",j.is_error,"status:",j.api_error_status??"-","result:",(j.result||"").slice(0,60));console.log("COST",j.total_cost_usd??0.05)' "$P/raw/probe-sbx.json" | tee "$P/raw/probe-sbx.sum"
spend_end "$(sed -n 's/^COST //p' "$P/raw/probe-sbx.sum")"
sleep 3; sh "$HERE/denials.sh" 25 . | grep -E "2\.1\.|claude|security" | grep -v lsof | sed 's/^.*Sandbox: //;s/([0-9]*)//' | sort | uniq -c | sort -rn | head -12
echo "login fields hash: $(node "$HERE/login-hash.mjs")"
