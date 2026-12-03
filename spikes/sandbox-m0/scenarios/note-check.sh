# TC-1: every scenario the NOTE names exists; the header is complete.
rc=0
for n in $(grep -o '283x-[a-z0-9-]*' "$HERE/NOTE.md" | sort -u); do
  b=${n#283x-}
  [ -z "$b" ] && continue
  case "$b" in init|reap|rm|artifact|spend-check|note-check|leak-check) continue ;; esac
  [ -f "$HERE/scenarios/$b.sh" ] || { echo "MISSING scenario: $n"; rc=1; }
done
for k in "Date " "Versions:" "Code under test" "## Limits of the spike" "## Recommendations" "## Spend"; do grep -q "$k" "$HERE/NOTE.md" || { echo "MISSING in NOTE: $k"; rc=1; }; done
echo "recommendations marked: $(grep -c 'reasoning\|observation' "$HERE/NOTE.md") mentions"
[ $rc = 0 ] && echo "note-check: ok"
