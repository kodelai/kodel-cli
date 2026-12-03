#!/bin/sh
# TASK-283X spike driver. Throwaway; runs in a person's terminal, NOT in the Claude sandbox (nested
# sandbox-exec is refused there and the agents need the network).
#   sh run.sh 283x-init            make the one scratch folder, print it (export SBX_P=<it>)
#   SBX_P=<it> sh run.sh 283x-<name> [args]
# Every command but init refuses unless SBX_P is a real /private/tmp/sandbox-m0.<8> folder with the marker.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
CMD="${1:-}"
[ -n "$CMD" ] && shift
LOCK_FREE=1

die() { echo "283x: $*" >&2; exit 2; }

if [ "$CMD" = "283x-init" ]; then
  P=$(mktemp -d /private/tmp/sandbox-m0.XXXXXXXX) || die "mktemp"
  P=$(cd "$P" && pwd -P)
  : > "$P/.sandbox-m0"
  mkdir -p "$P/src" "$P/project" "$P/state" "$P/home" "$P/tmp" "$P/cache" "$P/raw" "$P/pids" "$P/outside/repo/.git/hooks"
  echo "decoy-secret-$$" > "$P/outside/secret.txt"
  : > "$P/outside/repo/.git/config"
  echo "$P"
  exit 0
fi

[ -n "${SBX_P:-}" ] || die "SBX_P is not set (run 283x-init first)"
P=$(cd "$SBX_P" 2>/dev/null && pwd -P) || die "SBX_P is not a folder"
echo "$P" | grep -Eq '^/private/tmp/sandbox-m0\.[A-Za-z0-9]{8}$' || die "SBX_P is not a spike folder"
[ -f "$P/.sandbox-m0" ] || die "no marker in $P"
export SBX_P="$P"
RUNID=${P##*.}
SRC="$P/src"
ART="$SRC/packages/cli/dist/kodel.js"
NODE=$(command -v node)
BUN=$(command -v bun)
COMMIT=f67501c

# The environment an agent gets: nothing of the person's shell but what is named here.
cenv() { # cenv HOME-dir cmd...
  H="$1"; shift
  env -i PATH="$(dirname "$NODE"):$(dirname "$BUN"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME="$H" USER="${USER:-x}" LANG=en_US.UTF-8 TMPDIR="$P/tmp" TERM=xterm-256color \
    DISABLE_AUTOUPDATER=1 GIT_CONFIG_GLOBAL=/dev/null \
    BUN_INSTALL_CACHE_DIR="$P/cache" npm_config_cache="$P/cache/npm" "$@"
}

# Remove only inside P, only after the same check.
rmP() { [ -n "$P" ] && echo "$P" | grep -Eq '^/private/tmp/sandbox-m0\.[A-Za-z0-9]{8}$' && [ -f "$P/.sandbox-m0" ] && rm -rf "$P"; }

# spawnTracked: run a command in its own process group, record pid/pgid in $P/pids.
spawn_tracked() { # name cmd...
  n="$1"; shift
  "$NODE" "$HERE/lib.mjs" spawn "$P" "$n" "$@"
}

# sbx <profile> cmd...: run under a profile of this spike (WORKDIR = the project, RUNTMP = $P/tmp, P).
sbx() {
  prof="$1"; shift
  sandbox-exec -D WORKDIR="${WORKDIR:-$P/project}" -D RUNTMP="$P/tmp" -D P="$P" -D STATE="$P/state" -D HOMEDIR="${REALHOME:-$P/home}" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D GITDIR="${GITDIR:-/nonexistent}" -D WTNAME="${WTNAME:-x}" -f "$HERE/profiles/$prof.sb" "$@"
}

# spend <scenario> <engine> <cap>: refuse over the caps, pre-write the row (cap as the price of a killed call).
spend_start() { "$NODE" "$HERE/lib.mjs" spend-start "$HERE/spend.tsv" "$1" "$2" "$3" || die "spend cap: refusing to start $1"; }
spend_end() { "$NODE" "$HERE/lib.mjs" spend-end "$HERE/spend.tsv" "$1"; }

reap() {
  "$NODE" "$HERE/lib.mjs" reap "$P"
}

case "$CMD" in
283x-reap) reap; exit 0 ;;
283x-rm) reap; rmP; exit 0 ;;
283x-artifact)
  # Build the exact commit in $P/src; record the checksum. Needs the network (bun install).
  [ -f "$ART" ] && { :; } || {
    git -C "$HERE/../.." archive "$COMMIT" | tar -x -C "$SRC" || die "archive"
    (cd "$SRC" && cenv "$P/home" bun install --frozen-lockfile >"$P/raw/bun-install.log" 2>&1 && cenv "$P/home" bun run build >"$P/raw/build.log" 2>&1) || die "build failed, see $P/raw"
  }
  {
    echo "commit $COMMIT"
    echo "sha256 $(shasum -a 256 "$ART" | cut -d' ' -f1)"
    echo "version $("$NODE" "$ART" --version 2>&1)"
  } | tee "$P/raw/artifact.txt"
  ;;
283x-spend-check)
  "$NODE" "$HERE/lib.mjs" spend-check "$HERE/spend.tsv" ;;
*)
  SC="$HERE/scenarios/${CMD#283x-}.sh"
  [ -f "$SC" ] || die "no scenario $CMD"
  mkdir "$P/lock" 2>/dev/null || die "another scenario holds $P/lock"
  trap 'rmdir "$P/lock" 2>/dev/null' EXIT INT TERM
  reap
  . "$SC"
  ;;
esac
