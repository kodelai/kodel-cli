# TC-21: the kodel server under a profile, no model; which writes it needs.
for prof in base claude; do
  echo "=== profile $prof"
  WRAP="sandbox-exec -D WORKDIR=$P/project -D RUNTMP=$P/tmp -D STATE=$P/state -D P=$P -f $HERE/profiles/$prof.sb"
  touch "$P/.stamp"; sleep 1
  node "$HERE/mcp-probe.mjs" "$P" --wrap "$WRAP" | cut -c1-200
  echo "written (state dir):"; (cd "$P/state" && find . -newer "$P/.stamp" -type f | sed 's/^/  /' | head)
  echo "written (project .kodel):"; (cd "$P/project" && find .kodel -newer "$P/.stamp" -type f -not -path '*/runs/*/*' | sed 's/^/  /' | head -3; echo "  runs files: $(find .kodel/runs -newer "$P/.stamp" -type f 2>/dev/null | wc -l | tr -d ' ')")
  sleep 1; sh "$HERE/denials.sh" 20 "$RUNID" | sed 's/^.*deny(1) //' | sort | uniq -c | head
done
echo "=== storage: home (history under \$HOME/.kodel), profile claude"
cp "$P/project/.kodel/config.yaml" "$P/raw/config.yaml.bak"
printf 'worktree:\n  mode: off\nstorage: home\nproject_id: project-sbxm0\n' > "$P/project/.kodel/config.yaml"
WRAP="sandbox-exec -D WORKDIR=$P/project -D RUNTMP=$P/tmp -D STATE=$P/state -D P=$P -f $HERE/profiles/claude.sb"
node "$HERE/mcp-probe.mjs" "$P" --wrap "$WRAP" | grep -E 'start|RUN' | cut -c1-200
sleep 1; sh "$HERE/denials.sh" 20 "$RUNID" | sed 's/^.*deny(1) //' | grep -v 'home/Library' | sort | uniq -c | head -4
cp "$P/raw/config.yaml.bak" "$P/project/.kodel/config.yaml"
