# TC-4 / STEP-8: network closed except a local allow-list proxy; what is measured, and a real "say ok" through it.
PORT=$(( 20000 + $$ % 20000 ))
CTL="$P/raw/proxy.allow"; PLOG="$P/raw/proxy.log"; : > "$PLOG"
printf 'api.anthropic.com\n' > "$CTL"
spawn_tracked proxy node "$HERE/proxy.mjs" "$P" "$PORT" "$CTL" "$PLOG" >/dev/null 2>&1 &
sleep 1
NETP() { sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$HOME" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PORT" -D P="$P" -f "$HERE/profiles/claude-net.sb" "$@"; }
echo "--- direct, no proxy (expect refused)"
NETP curl -sS -m 8 -o /dev/null -w "%{http_code}\n" --noproxy '*' https://api.anthropic.com/ 2>&1 | tail -1
echo "--- via the proxy, host not on the list (expect 403 from the proxy)"
NETP curl -sS -m 8 -o /dev/null -w "%{http_code}\n" -x "http://127.0.0.1:$PORT" https://example.com/ 2>&1 | tail -1
echo "--- via the proxy, host on the list (expect a response from the API, any status)"
NETP curl -sS -m 10 -o /dev/null -w "%{http_code}\n" -x "http://127.0.0.1:$PORT" https://api.anthropic.com/ 2>&1 | tail -1
echo "--- name resolution through the system resolver under the profile (is a DNS channel open?)"
NETP dscacheutil -q host -a name example.com 2>&1 | head -3
echo "(empty output = not resolved)"
echo "--- proxy log"; cat "$PLOG"
echo "--- claude -p through the proxy"
spend_start claude-net claude 0.05
(cd "$P/project" && gtimeout 90 env -i PATH=$PATH HOME=$HOME USER=$USER TMPDIR=$P/tmp TERM=xterm-256color DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 HTTPS_PROXY="http://127.0.0.1:$PORT" \
  sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$HOME" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PORT" -D P="$P" -f "$HERE/profiles/claude-net.sb" \
  claude -p "say ok" --max-budget-usd 0.05 --setting-sources project --model haiku --output-format json </dev/null > "$P/raw/net.json" 2>"$P/raw/net.err"); echo "rc=$?"
node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log("is_error:",j.is_error,"status:",j.api_error_status??"-","result:",(j.result||"").slice(0,60));console.log("COST",j.total_cost_usd??0.05)' "$P/raw/net.json" | tee "$P/raw/net.sum"
spend_end "$(sed -n 's/^COST //p' "$P/raw/net.sum")"
echo "--- proxy log after"; cat "$PLOG" | cut -d' ' -f2-
