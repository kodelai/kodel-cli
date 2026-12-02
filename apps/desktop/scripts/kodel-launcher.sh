#!/bin/sh
# kodel-desktop: launcher
# Runs the kodel the Kodel desktop app carries: its own Node and kodel.js. The kodel command the app installs
# in the PATH is a link to this file; the link is followed back into the bundle.
self=$0
while [ -L "$self" ]; do
  link=$(readlink "$self")
  case $link in
    /*) self=$link ;;
    *) self=$(dirname "$self")/$link ;;
  esac
done
dir=$(cd "$(dirname "$self")" && pwd -P) || exit 1
exec "$dir/node" "$dir/../lib/kodel.js" "$@"
