# TC-13, TC-14 / STEP-12a (parts without the gate command): `kodel wait` and the session hook under the profile.
CP() { sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D P="$P" -f "$HERE/profiles/claude.sb" "$@"; }
OUT=$(node "$HERE/mcp-probe.mjs" "$P"); RUN=$(echo "$OUT" | sed -n 's/^RUN //p'); echo "run at the gate: $RUN"
KS="env -i PATH=$PATH HOME=$P/home TMPDIR=$P/tmp KODEL_STATE_DIR=$P/state"
echo "--- kodel wait under the profile; the person (decide.ts, outside) decides after 4 s"
( $KS sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D P="$P" -f "$HERE/profiles/claude.sb" "$NODE" "$ART" --root "$P/project" wait "$RUN" --timeout 40 > "$P/raw/wait.out" 2>&1; echo "wait exit: $?" >> "$P/raw/wait.out" ) &
sleep 4
cp "$P/raw/wait.out" "$P/raw/wait.before"; echo "before the decision: $(cat "$P/raw/wait.before" | tr '\n' ' ')"
env HOME="$P/home" "$BUN" "$HERE/decide.ts" "$P/project" "$P/state" "$RUN" approve approved 2>&1 | tail -1 | cut -c1-120
sleep 4; echo "after the decision: $(cat "$P/raw/wait.out" | tr '\n' ' ' | cut -c1-200)"
echo "--- the session hook under the profile (SessionStart, a made-up event)"
EV='{"hook_event_name":"SessionStart","session_id":"sbx-0000","cwd":"'"$P/project"'","source":"startup"}'
hook() { # workdir
  rm -f "$P/project/.kodel/sessions.jsonl" "$P/project/.kodel/hooks.log"
  echo "$EV" | $KS sandbox-exec -D WORKDIR="$1" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D P="$P" -f "$HERE/profiles/claude.sb" "$NODE" "$ART" --root "$P/project" hook claude-code; echo "  hook exit: $?"
  [ -f "$P/project/.kodel/sessions.jsonl" ] && echo "  sessions.jsonl written" || echo "  sessions.jsonl NOT written"
  [ -f "$P/project/.kodel/hooks.log" ] && echo "  hooks.log: $(tail -1 "$P/project/.kodel/hooks.log" | cut -c1-140)" || echo "  no hooks.log"
}
echo "project writable:"; hook "$P/project"
echo "project NOT writable (the worktree elsewhere):"; hook "$P/tmp"
