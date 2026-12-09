#!/usr/bin/env bash
# Brings the branch `alpha` to where the person uses it, without publishing anything: pulls it, builds the CLI and
# installs it on a node over ssh (kodel-box by default), then builds the desktop app and puts it in /Applications.
# Run it from a checkout on `alpha` with nothing uncommitted (docs/desktop.md, "Running alpha without a release").
#
#   scripts/deploy-alpha.sh                 pull, the node, the desktop
#   scripts/deploy-alpha.sh --no-pull       build what is checked out
#   scripts/deploy-alpha.sh --no-box        only the desktop
#   scripts/deploy-alpha.sh --no-desktop    only the node
#
# KODEL_BOX (ssh host, default kodel-box), KODEL_BOX_PREFIX (npm prefix there, default ~/.kodel-npm) and
# KODEL_BOX_SERVICE (systemd user unit, default kodel-daemon) say where the node is. Installing on the node restarts
# it: a desktop connected to it reconnects, and what was typed into it but not sent is lost.
#
# The build is versioned `<x.y.z>-dev.<commits>.g<sha>`, so `kodel --version` and the window say which commit runs.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

pull=true box=true desktop=true
for arg in "$@"; do
  case "$arg" in
    --no-pull) pull=false ;;
    --no-box) box=false ;;
    --no-desktop) desktop=false ;;
    *) echo "deploy-alpha: unknown argument $arg" >&2; exit 2 ;;
  esac
done

host="${KODEL_BOX:-kodel-box}"
prefix="${KODEL_BOX_PREFIX:-~/.kodel-npm}"
service="${KODEL_BOX_SERVICE:-kodel-daemon}"
step() { printf '\n=== %s\n' "$*"; }

branch="$(git branch --show-current)"
if [ "$branch" != alpha ]; then echo "deploy-alpha: this checkout is on '$branch', not alpha" >&2; exit 1; fi
if [ -n "$(git status --porcelain)" ]; then echo "deploy-alpha: the checkout has uncommitted changes" >&2; exit 1; fi

if $pull; then
  step "Pull"
  git pull --ff-only origin alpha
fi

base="$(jq -r .version packages/cli/package.json)"
version="${base%%-*}-dev.$(git rev-list --count HEAD).g$(git rev-parse --short=8 HEAD)"
echo "$version ($(git log -1 --format='%h %s'))"

step "Install"
bun install --frozen-lockfile

# The version goes into both package.json files only for this build.
restore() { git checkout -- packages/cli/package.json apps/desktop/package.json; }
trap restore EXIT
(cd packages/cli && npm pkg set version="$version")
(cd apps/desktop && npm pkg set version="$version")

if $box; then
  step "CLI"
  bun run build
  node scripts/check-artifact.mjs
  out="$(mktemp -d)"
  (cd packages/cli && npm pack --silent --pack-destination "$out" >/dev/null)
  tgz="$(ls "$out"/*.tgz)"

  step "Node on $host"
  remote="/tmp/$(basename "$tgz")"
  scp -q "$tgz" "$host:$remote"
  # shellcheck disable=SC2029 # the paths are meant to expand on the node
  ssh "$host" "set -e
    npm install -g --silent --no-fund --no-audit --prefix $prefix '$remote'
    rm -f '$remote'
    systemctl --user restart $service
    sleep 3
    systemctl --user is-active $service
    $prefix/bin/kodel --version"
  rm -rf "$out"
fi

if $desktop; then
  step "Desktop"
  # --ci: the bundle is made without Finder (its AppleScript times out on a person's Mac); only the .app is needed.
  (cd apps/desktop && bun run build -- --ci --bundles app)
  app="apps/desktop/src-tauri/target/release/bundle/macos/Kodel.app"
  if pgrep -xq kodel-desktop; then
    osascript -e 'quit app "Kodel"' || true
    for _ in $(seq 1 20); do pgrep -xq kodel-desktop || break; sleep 0.5; done
  fi
  rm -rf /Applications/Kodel.app
  ditto "$app" /Applications/Kodel.app
  open /Applications/Kodel.app
  echo "Kodel $version is in /Applications"
fi

step "Done: $version"
