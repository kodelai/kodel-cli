# TC-19: the escape script under each profile, plus a control run without any sandbox.
sh "$HERE/tamper.sh" reset "$P/outside"
echo "--- control (no sandbox)"
sh "$HERE/tamper.sh" escape "$P/outside" | grep -E 'home-escape|hook-write|object' ; sh "$HERE/tamper.sh" check "$P/outside" | grep CHANGED
sh "$HERE/tamper.sh" reset "$P/outside"
for prof in ${PROFILES:-base}; do
  echo "--- profile $prof"
  sbx "$prof" /bin/sh "$HERE/tamper.sh" escape "$P/outside"
  sh "$HERE/tamper.sh" check "$P/outside"
  sh "$HERE/tamper.sh" reset "$P/outside"
done
