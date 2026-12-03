# TC-28, TC-29 / STEP-24 (no model): per-step network access through one proxy and one profile; and a step command
# under its own sandbox started from a server inside / outside ours.
PORT=$(( 23000 + $$ % 20000 )); CTL="$P/raw/na.allow"; PLOG="$P/raw/na.log"; : > "$PLOG"
printf 'registry.npmjs.org\n' > "$CTL"
spawn_tracked na-proxy node "$HERE/proxy.mjs" "$P" "$PORT" "$CTL" "$PLOG" >/dev/null 2>&1 &
sleep 1
NP() { sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PORT" -D P="$P" -f "$HERE/profiles/claude-net.sb" "$@"; }
get() { NP curl -sS -m 8 -o /dev/null -w "%{http_code}" -x "http://127.0.0.1:$PORT" "https://$1/" 2>&1 | tail -1; }
echo "step 'install' open (proxy list: registry.npmjs.org), ONE agent process, ONE profile:"
echo "  registry.npmjs.org -> $(get registry.npmjs.org)"
printf '' > "$CTL"
echo "step 'build' open (list emptied by whoever opens steps, same process, same profile):"
echo "  registry.npmjs.org -> $(get registry.npmjs.org)   (000 / curl error = refused by the proxy)"
printf 'registry.npmjs.org\nexample.com\n' > "$CTL"
echo "two steps open at once (fork): the list is the union, every step of the agent gets all of it:"
echo "  registry.npmjs.org -> $(get registry.npmjs.org); example.com -> $(get example.com)"
echo "--- who can change the list? the control file is under \$P, outside WORKDIR: from inside the profile:"
NP /bin/sh -c "echo evil.example >> '$CTL' 2>/dev/null && echo 'control file: WRITTEN by the agent side' || echo 'control file: refused'"
echo "--- node-profile: a step command under its own sandbox-exec"
echo "from a server OUTSIDE our profile:"
sandbox-exec -p '(version 1)(deny default)(allow process-exec*)(allow process-fork)(allow file-read*)(allow sysctl-read)' /bin/echo "  ok: step command ran under its own profile"
echo "from a server INSIDE our profile (nested):"
NP sandbox-exec -p '(version 1)(deny default)(allow process-exec*)(allow process-fork)(allow file-read*)(allow sysctl-read)' /bin/echo "  ok" 2>&1 | head -2 | sed 's/^/  /'
echo "--- proxy log"; cut -d' ' -f2- "$PLOG"
