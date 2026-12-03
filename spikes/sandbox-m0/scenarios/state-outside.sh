# TC-7 / STEP-10 (variant B): the kodel server outside the sandbox, reached through a unix socket.
SOCK="$P/s.sock"; SLOG="$P/raw/server-out.log"; : > "$SLOG"
spawn_tracked server-out node "$HERE/server-out.mjs" "$P" "$SOCK" "$SLOG" >/dev/null 2>&1 &
sleep 1
WRAP="sandbox-exec -D WORKDIR=$P/project -D RUNTMP=$P/tmp -D STATE=$P/state -D HOMEDIR=$P/home -D CLAUDETMP=/private/tmp/claude-$(id -u) -D CACHEDIR=$(realpath "$(getconf DARWIN_USER_CACHE_DIR)") -D SOCK=$SOCK -D P=$P -f $HERE/profiles/claude-out.sb"
OUT=$(node "$HERE/mcp-probe.mjs" "$P" --wrap "$WRAP" --relay "$SOCK")
echo "$OUT" | cut -c1-160
RUN=$(echo "$OUT" | sed -n 's/^RUN //p')
RD="$P/project/.kodel/runs/$RUN"
echo "--- command steps ran in the server outside (history written by the server, not the sandbox): $(ls "$RD" 2>/dev/null | wc -l | tr -d ' ') entries in the run dir"
echo "--- tamper from inside the profile: state.json and the hash dir"
sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D SOCK="$SOCK" -D P="$P" -f "$HERE/profiles/claude-out.sb" /bin/sh -c "echo x >> '$RD/state.json' 2>/dev/null && echo 'state.json: WRITTEN' || echo 'state.json: refused'; echo x >> '$RD/journal.jsonl' 2>/dev/null && echo 'journal: WRITTEN' || echo 'journal: refused'; for f in $P/state/*/*.sha256; do echo x >> \$f 2>/dev/null && echo 'hash: WRITTEN' || echo 'hash: refused'; break; done"
echo "--- a second client under the same profile asks about the same run (served? = finding)"
node "$HERE/mcp-probe.mjs" "$P" --wrap "$WRAP" --relay "$SOCK" --only-next "$RUN" | cut -c1-140
echo "--- an unsandboxed process on the same socket (anyone with the same uid can talk to it)"
node "$HERE/mcp-probe.mjs" "$P" --relay "$SOCK" --only-next "$RUN" | cut -c1-140
echo "--- server log"; cut -d' ' -f2- "$SLOG"
echo "--- does the product find this server? agent ls / sessions:"
env HOME=$P/home KODEL_STATE_DIR=$P/state $NODE $ART --root $P/project agent ls 2>&1 | head -3
