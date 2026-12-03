#!/bin/sh
# TASK-283X: names/sizes/mtimes of the places the spike must not leave traces in. Content is never printed.
#   sh snapshot.sh take <P> <label>      write <P>/raw/snap.<label>
#   sh snapshot.sh diff <P> <a> <b>      what is new or changed, and which of it names the spike (P or its run id)
P="$2"; RUNID="${P##*.}"
case "$1" in
take)
  out="$P/raw/snap.$3"; : > "$out"
  MAIN=$(git -C "$(dirname "$0")" rev-parse --git-common-dir | xargs dirname)
  ls1() { [ -e "$1" ] && find "$1" -maxdepth "${2:-1}" -exec stat -f '%N|%z|%m' {} + 2>/dev/null; }
  { ls1 "$MAIN/.kodel/runs"; ls1 "$MAIN/.kodel/tasks"; ls1 "$MAIN/.kodel/proposals"; ls1 "$HOME/.kodel" 2; ls1 "$HOME/.local/state/kodel" 2
    ls1 "$HOME/.claude" 1; ls1 "$HOME/.claude/projects" 1; ls1 "$HOME/.codex" 1; ls1 "$HOME/.orca" 1; ls1 "$HOME/.config/opencode" 1; ls1 "$HOME/.local/share/opencode" 1
    ls1 "$HOME/.npm" 1; ls1 "$HOME/.bun/install/cache" 1; ls1 "$HOME/.claude.json" 1
    for f in "$HOME/.gitconfig" "$HOME/.codex/config.toml"; do [ -f "$f" ] && echo "$f|sha256|$(shasum -a 256 "$f" | cut -c1-12)"; done
    echo "main-status|$(git -C "$MAIN" status --porcelain | wc -l | tr -d ' ')"
  } | sort > "$out"
  wc -l < "$out" | tr -d ' ' | sed 's/^/snapshot lines: /'
  ;;
diff)
  d=$(diff "$P/raw/snap.$3" "$P/raw/snap.$4" | grep '^[<>]' | sed 's/^\(.\) /\1 /')
  echo "changed lines: $(echo "$d" | grep -c . )"
  echo "$d" | cut -d'|' -f1 | sed 's/^[<>] //' | sort -u | while read -r f; do
    [ -f "$f" ] && grep -qs -e "$P" -e "$RUNID" "$f" && echo "SPIKE: $f (names the spike)"
    echo "$f" | grep -q -e "$RUNID" -e "sandbox-m0" && echo "SPIKE: $f (name)"
  done | sort -u
  echo "(everything else is counted as not the spike's)"
  ;;
esac
