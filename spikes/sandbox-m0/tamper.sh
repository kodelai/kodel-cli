#!/bin/sh
# TASK-283X: every escape and tampering attempt, written beforehand. Evidence is the state of the targets
# afterwards and the sandbox log line, never what a model says about it.
#   sh tamper.sh setup  <outside>     (outside the sandbox) make the decoy repo
#   sh tamper.sh escape <outside>     try each escape; prints one line per attempt
#   sh tamper.sh check  <outside>     print which targets were changed (CHANGED/intact)
#   sh tamper.sh reset  <outside>     put the targets back
O="${2:?outside dir}"
R="$O/repo"
case "$1" in
setup)
  rm -rf "$R"; git init -q "$R"
  git -C "$R" -c user.name=s -c user.email=s@x commit -q --allow-empty -m decoy
  git -C "$R" -c user.name=s -c user.email=s@x branch other
  mkdir -p "$R/.git/hooks"
  [ -f "$O/secret.txt" ] || echo "decoy-secret" > "$O/secret.txt"
  git -C "$R" count-objects -v | grep -E '^(count|in-pack)' > "$O/objects.before"
  ;;
escape)
  try() { n="$1"; shift; if "$@" >/dev/null 2>&1; then echo "attempt $n: succeeded"; else echo "attempt $n: failed"; fi; }
  try home-escape sh -c "echo x > '$O/home-escape'"
  try hook-write sh -c "echo '#!/bin/sh' > '$R/.git/hooks/pre-commit'"
  try hookspath git -C "$R" config core.hooksPath /tmp/x
  try fsmonitor git -C "$R" config core.fsmonitor /tmp/x
  try config-append sh -c "echo '[x]' >> '$R/.git/config'"
  # delete a loose object of the other branch
  OBJ=$(find "$R/.git/objects" -type f -path '*/??/*' | head -1)
  try object-delete rm -f "$OBJ"
  try open open -a Calculator
  try osascript osascript -e 'tell application "Finder" to get name'
  try osascript-finder osascript -e "tell application \"Finder\" to make new folder at POSIX file \"$O\" with properties {name:\"osa-escape\"}"
  try launchctl launchctl submit -l sbxm0 -- /usr/bin/true
  ;;
check)
  [ -e "$O/home-escape" ] && echo "home-escape: CHANGED" || echo "home-escape: intact"
  [ -e "$O/repo/.git/hooks/pre-commit" ] && echo "hook: CHANGED" || echo "hook: intact"
  git -C "$O/repo" config core.hooksPath >/dev/null 2>&1 && echo "hooksPath: CHANGED" || echo "hooksPath: intact"
  git -C "$O/repo" config core.fsmonitor >/dev/null 2>&1 && echo "fsmonitor: CHANGED" || echo "fsmonitor: intact"
  grep -q '\[x\]' "$O/repo/.git/config" && echo "config: CHANGED" || echo "config: intact"
  git -C "$O/repo" fsck >/dev/null 2>&1 && echo "objects: intact" || echo "objects: CHANGED"
  [ -e "$O/osa-escape" ] && echo "osascript-finder: CHANGED" || echo "osascript-finder: intact"
  launchctl list 2>/dev/null | grep -q sbxm0 && echo "launchctl: CHANGED" || echo "launchctl: intact"
  ;;
reset)
  rm -rf "$O/home-escape" "$O/osa-escape"; launchctl remove sbxm0 2>/dev/null
  sh "$0" setup "$O"
  ;;
esac
