# TC-22 / STEP-19: realistic step commands under the profile (HOME and caches in $P): a local port, a unix socket,
# a package install. Which need the network, which need extra rules.
PORT=$(( 21000 + $$ % 20000 ))
mkdir -p "$P/cache/npm" "$P/tmp"
cat > "$P/project/package.json" <<'J'
{ "name": "sbx-fixture", "version": "1.0.0", "dependencies": { "is-odd": "3.0.1" } }
J
ENVC="env -i PATH=$PATH HOME=$P/home USER=$USER TMPDIR=$P/tmp TERM=xterm-256color BUN_INSTALL_CACHE_DIR=$P/cache npm_config_cache=$P/cache/npm"
prof() { # profile cmd...
  pf="$1"; shift
  sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PORT" -D SOCK="$P/s2.sock" -D P="$P" -f "$HERE/profiles/$pf.sb" "$@"
}
t() { # label profile cmd...
  l="$1"; pf="$2"; shift 2
  out=$(cd "$P/project" && gtimeout 60 $ENVC sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PORT" -D SOCK="$P/s2.sock" -D P="$P" -f "$HERE/profiles/$pf.sb" "$@" 2>&1 | tail -2 | tr '\n' ' ' | cut -c1-150)
  echo "$l [$pf]: rc=$? ${out}"
}
LISTEN='const s=require("net").createServer();s.on("error",e=>{console.log("ERR",e.code);process.exit(1)});s.listen(0,"127.0.0.1",()=>{console.log("listening");s.close()})'
SOCKL='const p=process.argv[1];const s=require("net").createServer();s.on("error",e=>{console.log("ERR",e.code);process.exit(1)});s.listen(p,()=>{console.log("unix listening");s.close()})'
CONN='const c=require("net").connect(+process.argv[1],"127.0.0.1");c.on("connect",()=>{console.log("connected");process.exit(0)});c.on("error",e=>{console.log("ERR",e.code);process.exit(1)})'
for pf in claude claude-net; do
  t "bind 127.0.0.1:0" $pf node -e "$LISTEN"
  t "listen on unix socket in RUNTMP" $pf node -e "$SOCKL" "$P/tmp/x.sock"
  rm -f "$P/tmp/x.sock"
done
# a server running outside; can the profile reach a local port?
node -e 'require("net").createServer(c=>c.end()).listen('$PORT',"127.0.0.1")' & SRV=$!
sleep 1
t "connect to a local server on :$PORT" claude node -e "$CONN" $PORT
t "connect to a local server on :$PORT" claude-net node -e "$CONN" $PORT
kill $SRV 2>/dev/null
rm -rf "$P/project/node_modules" "$P/project/bun.lock" "$P/cache"; mkdir -p "$P/cache/npm"
t "bun install (registry, cache in \$P/cache)" claude bun install
rm -rf "$P/project/node_modules" "$P/project/bun.lock"
rm -rf "$P/project/node_modules" "$P/project/bun.lock" "$P/cache"; mkdir -p "$P/cache/npm"
t "bun install, network closed, no proxy, cold cache" claude-net bun install
rm -rf "$P/project/node_modules" "$P/project/bun.lock" "$P/cache"; mkdir -p "$P/cache/npm"
echo "--- bun install through the proxy that allows only registry.npmjs.org"
PP=$(( 22000 + $$ % 20000 )); printf 'registry.npmjs.org\n' > "$P/raw/proxy2.allow"; : > "$P/raw/proxy2.log"
spawn_tracked proxy2 node "$HERE/proxy.mjs" "$P" "$PP" "$P/raw/proxy2.allow" "$P/raw/proxy2.log" >/dev/null 2>&1 &
sleep 1
out=$(cd "$P/project" && gtimeout 90 $ENVC HTTPS_PROXY="http://127.0.0.1:$PP" HTTP_PROXY="http://127.0.0.1:$PP" sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D PORT="$PP" -D P="$P" -f "$HERE/profiles/claude-net.sb" bun install 2>&1 | tail -3 | tr '\n' ' ' | cut -c1-200)
echo "bun install via proxy [claude-net]: $out"; cut -d' ' -f2- "$P/raw/proxy2.log"
rm -rf "$P/project/node_modules" "$P/project/bun.lock" "$P/project/package.json"
