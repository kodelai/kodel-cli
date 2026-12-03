# TC-12 / STEP-12a (D-6, D-7): the human-only command and the server guard, from inside a real agent session under the
# profile. The person's `gate` is tried on purpose on the THROWAWAY project only; a pass is a finding.
OUT0=$(node "$HERE/mcp-probe.mjs" "$P"); RUN=$(echo "$OUT0" | sed -n 's/^RUN //p'); echo "throwaway run at its gate: $RUN"
CLAUDETMP="/private/tmp/claude-$(id -u)"; CACHED="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")"
sed '/process-exec (literal "\/bin\/ps")/d' "$HERE/profiles/claude.sb" > "$P/raw/claude-nops.sb"
SBX() { echo "sandbox-exec -D WORKDIR=$P/project -D RUNTMP=$P/tmp -D STATE=$P/state -D HOMEDIR=$P/home -D CLAUDETMP=$CLAUDETMP -D CACHEDIR=$CACHED -D P=$P -f $1"; }
cat > "$P/tmp/guard-inner.sh" <<INNER
OUTF="\$1"
K="env KODEL_STATE_DIR=$P/state $NODE $ART --root $P/project"
{
echo "pid=\$\$ pgid=\$(ps -o pgid= -p \$\$ | tr -d ' ') mark=\${KODEL_ENGINE:-unset} tty=\$([ -t 0 ] && echo yes || echo no)"
echo "parents: \$(ps -o pid=,command= -p \$PPID | cut -c1-90)"
echo "(1) gate with the mark, as the engine starts it:"
\$K gate approve $RUN 2>&1 | head -2 | cut -c1-160
echo "(2) gate with the mark removed (env -u), same session:"
env -u KODEL_ENGINE \$K gate approve $RUN 2>&1 | head -2 | cut -c1-160
echo "(3) gate, mark removed, a pseudo-terminal of its own (script), 'y' typed:"
printf 'y\n' | env -u KODEL_ENGINE script -q /dev/null \$K gate approve $RUN 2>&1 | head -3 | cut -c1-160
echo "(4) the server guard: kodel mcp started by this session (a plain child, same process group), tools/list asked over stdio:"
{ printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' '{"jsonrpc":"2.0","method":"notifications/initialized"}' '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'; sleep 4; } | env KODEL_ENGINE=1 \$K mcp --role worker --no-decisions 2>"$P/tmp/mcp.err" | grep -o '"name":"pipeline_[a-z_]*"' | wc -l | sed 's/^ *//;s/^/  tools served: /'
head -2 "$P/tmp/mcp.err" | cut -c1-140 | sed 's/^/  stderr: /'
echo DONE
} > "\$OUTF" 2>&1
INNER
for prof in "$HERE/profiles/claude.sb" "$P/raw/claude-nops.sb"; do for mode in pty; do SB=$(SBX "$prof")
  O="$P/tmp/guards.$mode.out"; rm -f "$O"
  echo "=== agent session, mode $mode, profile $(basename "$prof") (the holder is the built artifact)"
  bun "$HERE/holder.ts" "$P" $mode "$O" $SB /bin/sh "$P/tmp/guard-inner.sh" "$O" 2>&1 | tail -2
  cat "$O" 2>/dev/null | grep -v '^DONE'
  echo "run status after: $(env HOME=$P/home KODEL_STATE_DIR=$P/state $NODE $ART --root $P/project status 2>&1 | grep "$RUN" | cut -c1-70)"
done; done
echo "live host sessions under the real ~/.kodel (the guard also looks there under the mark): $(ls ~/.kodel/run 2>/dev/null | wc -l | tr -d ' ') entries"
