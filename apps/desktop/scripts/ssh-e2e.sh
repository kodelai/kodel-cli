#!/usr/bin/env bash
# The SSH installer and transport of the desktop against real servers (TASK-NSHZ, `src-tauri/tests/ssh_e2e.rs`): one
# container per Linux distribution (`e2e-ssh/<distro>.Dockerfile`), with systemd as PID 1 and sshd, the user `deploy`
# with no password (the batch-mode ssh of the app gets in with the `none` method: no key is made or used), and kodel
# installed beforehand from this checkout's packed CLI. The test then installs a node there as the app does, reaches
# it through the app's forward, and pairs with it.
#
#   apps/desktop/scripts/ssh-e2e.sh                     ubuntu, debian and fedora
#   DISTROS="ubuntu" apps/desktop/scripts/ssh-e2e.sh    some of them
#   KEEP=1 …                                            leaves the containers running (`docker rm -f kse-<distro>`)
#   STAND=<folder> …                                    a stand to try the app on by hand: the containers
#                                                       (kodel-stand-<distro>) stay, the ssh config is written in
#                                                       <folder>, and the command that starts the app with it is
#                                                       printed; no test runs
#
# Nothing of the person's ~/.ssh is read or written: ssh runs with a config of its own (`KODEL_DESKTOP_SSH_CONFIG`),
# whose known_hosts is in a temporary folder. The containers run privileged (systemd needs its cgroups) and listen on
# 127.0.0.1 only. The installer downloads Node from nodejs.org.
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/../.." && pwd)"
distros="${DISTROS:-ubuntu debian fedora}"
work="$(mktemp -d)"
names=()
stand="${STAND:-}"
prefix=kse
ssh_base=22100
node_base=24300
if [ -n "$stand" ]; then
  mkdir -p "$stand"
  stand="$(cd "$stand" && pwd)"
  prefix=kodel-stand
  ssh_base=22200
  node_base=24400
  KEEP=1
fi

cleanup() {
  if [ "${KEEP:-0}" != 1 ]; then
    for name in "${names[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
  fi
  rm -rf "$work"
}
trap cleanup EXIT

if [ ! -f "$root/packages/cli/dist/kodel.js" ]; then
  (cd "$root" && bun run build)
fi
(cd "$root/packages/cli" && npm pack --silent --pack-destination "$work" >/dev/null)
mkdir -p "$work/ctx"
cp "$here/e2e-ssh/sshd.conf" "$work/ctx/"
mv "$work"/kodel-ai-kodel-*.tgz "$work/ctx/kodel.tgz"
version="$(node "$root/packages/cli/dist/kodel.js" --version)"

keys="${stand:-$work}"
config="$keys/ssh_config"
: > "$config"
: > "$keys/known_hosts"
targets=()
i=0
for distro in $distros; do
  i=$((i + 1))
  name="$prefix-$distro"
  ssh_port=$((ssh_base + i))
  node_port=$((node_base + i))
  echo "== $distro: image"
  docker build -q -t "kodel-ssh-e2e:$distro" -f "$here/e2e-ssh/$distro.Dockerfile" "$work/ctx" >/dev/null
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker run -d --name "$name" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw \
    --tmpfs /run --tmpfs /run/lock \
    -p "127.0.0.1:$ssh_port:22" -p "127.0.0.1:$node_port:4317" "kodel-ssh-e2e:$distro" >/dev/null
  names+=("$name")
  cat >> "$config" <<CONF
Host $name
  HostName 127.0.0.1
  Port $ssh_port
  User deploy
  UserKnownHostsFile $keys/known_hosts
  GlobalKnownHostsFile /dev/null
  PubkeyAuthentication no
  IdentityAgent none
CONF
  # What the installer does about linger there, with sudo allowed: see the Dockerfile.
  case "$distro" in ubuntu) linger=ok ;; debian) linger=password ;; *) linger=no_sudo ;; esac
  targets+=("$name:$node_port:$linger")
done

for distro in $distros; do
  name="$prefix-$distro"
  echo "== $distro: waiting for systemd and sshd"
  for _ in $(seq 1 60); do
    state="$(docker exec "$name" systemctl is-system-running 2>/dev/null || true)"
    case "$state" in running|degraded) break ;; esac
    sleep 1
  done
  port="$(docker port "$name" 22/tcp | head -n 1 | sed 's/.*://')"
  for _ in $(seq 1 30); do
    if ssh-keyscan -p "$port" 127.0.0.1 2>/dev/null | sed "s/^\[127.0.0.1\]:$port/[127.0.0.1]:$port/" >> "$work/known_hosts.new" \
      && [ -s "$work/known_hosts.new" ]; then break; fi
    sleep 1
  done
  cat "$work/known_hosts.new" >> "$keys/known_hosts"
  rm -f "$work/known_hosts.new"
done

if [ -n "$stand" ]; then
  mkdir -p "$stand/data" "$stand/state"
  cat > "$stand/start-app.sh" <<START
#!/bin/sh
# Starts the desktop app from this checkout against the stand: its own data folder (nodes.json, secrets in a file),
# its own state base for this machine's node, and the stand's ssh config. Nothing of the person's app or ~/.ssh is used.
export KODEL_DESKTOP_SSH_CONFIG='$config'
export KODEL_DESKTOP_DATA_DIR='$stand/data'
export KODEL_DESKTOP_SECRET_STORE=file
export KODEL_STATE_DIR='$stand/state'
cd '$here' && exec bun run dev
START
  chmod +x "$stand/start-app.sh"
  echo "== the stand: $(IFS=' '; echo "${names[*]}")"
  grep '^Host ' "$config"
  echo "start the app: $stand/start-app.sh"
  echo "remove it: docker rm -f ${names[*]}"
  exit 0
fi

export KODEL_DESKTOP_SSH_CONFIG="$config"
export KODEL_SSH_E2E_TARGETS="$(IFS=,; echo "${targets[*]}")"
export KODEL_SSH_E2E_VERSION="$version"
export KODEL_REQUIRE_SSH=1
echo "== the test: $KODEL_SSH_E2E_TARGETS"
cd "$here/src-tauri"
cargo test --test ssh_e2e -- --nocapture
