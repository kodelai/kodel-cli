# STEP-16: end every recorded process, remove the container, compare the last snapshot, check the decoys, remove the
# conversation folders claude made for the throwaway path (exact names derived from $P), then the folder itself.
sh "$HERE/tamper.sh" check "$P/outside" | grep -c intact | sed 's/^/decoys intact (of 7 checks): /'
docker ps -aq --filter "name=sbxm0-$RUNID" | xargs -I{} docker rm -f {} >/dev/null 2>&1
sh "$HERE/snapshot.sh" take "$P" last >/dev/null; sh "$HERE/snapshot.sh" diff "$P" base0 last
for d in "$HOME"/.claude/projects/-private-tmp-sandbox-m0-"$RUNID"*; do [ -e "$d" ] && rm -rf "$d" && echo "removed conversation folder for the throwaway path"; done
echo "lines of your own files that name the throwaway folder (you may remove them):"
for f in "$HOME/.claude.json" "$HOME/.codex/config.toml"; do [ -f "$f" ] && echo "  $(grep -c "sandbox-m0.$RUNID" "$f") in $(basename "$f")"; done
echo "OpenCode keeps its sessions of the throwaway path in its own database (not removed)."
[ -e "$HOME/.local/state/kodel" ] && find "$HOME/.local/state/kodel" -name "*$RUNID*" | sed 's/^/hash file naming the spike: /'
git -C "$HERE" status --short | grep -v "spikes/sandbox-m0" | sed 's/^/OUTSIDE the spike folder: /'
reap
