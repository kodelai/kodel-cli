#!/usr/bin/env bash
# Runs the steps of the `desktop` CI job (and the TypeScript and license checks before it) on Ubuntu 24.04 in
# Docker, from a copy of this checkout. Uncommitted changes are included.
#
#   apps/desktop/scripts/linux-check.sh          fast: 6 CPUs, cargo, bun and downloads kept in Docker volumes
#   apps/desktop/scripts/linux-check.sh --ci     as on a CI runner: 2 CPUs, nothing kept from an earlier run
#
# CPUS=<n> changes the CPUs of the fast run. `docker volume rm $(docker volume ls -q -f name=kodel-desktop-)`
# forgets the caches. The image (linux-check.Dockerfile) is built on the first run and when that file changes.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/../.." && pwd)"
dockerfile="$here/scripts/linux-check.Dockerfile"
image="kodel-desktop-linux-check:$(shasum -a 256 "$dockerfile" 2>/dev/null | cut -c1-12 || sha256sum "$dockerfile" | cut -c1-12)"

ci=false
[ "${1:-}" = "--ci" ] && ci=true

if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker build -q -t "$image" -f "$dockerfile" "$here/scripts" >/dev/null
fi

args=(--rm -v "$root:/src:ro")
if $ci; then
  args+=(--cpus 2)
else
  args+=(
    --cpus "${CPUS:-6}"
    -v kodel-desktop-rustup:/root/.rustup
    -v kodel-desktop-cargo-registry:/root/.cargo/registry
    -v kodel-desktop-cargo-git:/root/.cargo/git
    -v kodel-desktop-bun:/root/.bun/install/cache
    -v kodel-desktop-target:/work/apps/desktop/src-tauri/target
    -v kodel-desktop-downloads:/work/apps/desktop/.cache
  )
fi

exec docker run "${args[@]}" "$image" bash -c '
set -euo pipefail
step() { echo; echo "=== $*"; }
rsync -a --exclude node_modules --exclude target --exclude dist --exclude .cache --exclude .git /src/ /work/
cd /work
git init -q && git add -A && git commit -qm check
step "typecheck, lint, licenses"
bun install --frozen-lockfile >/dev/null
bun run typecheck
bun run lint
node scripts/check-licenses.mjs | tail -1
(cd apps/desktop/e2e && bun install --frozen-lockfile >/dev/null)
node scripts/check-licenses.mjs --dir apps/desktop/e2e | tail -1
step "rust"
cd apps/desktop && rustup toolchain install >/dev/null
bun run build:web
(cd src-tauri && cargo fmt --check && cargo clippy --locked --all-targets --all-features -- -D warnings && cargo test --locked)
step "typescript tests"
bun run test
step "bundles and smoke"
APPIMAGE_EXTRACT_AND_RUN=1 bun run build -- --ci
xvfb-run -a bun run smoke
step "e2e"
(cd src-tauri && cargo build --locked --features e2e)
(cd e2e && xvfb-run -a bun run test)
step "ALL OK"
'
