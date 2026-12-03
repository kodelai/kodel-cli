# TC-6 (variant A: the kodel server inside the sandbox): a step with the server inside, then three tamperings under
# the same profile, no model; kodel outside says what it notices.
CPROF() { sandbox-exec -D WORKDIR="$P/project" -D RUNTMP="$P/tmp" -D STATE="$P/state" -D HOMEDIR="$P/home" -D CLAUDETMP="/private/tmp/claude-$(id -u)" -D CACHEDIR="$(realpath "$(getconf DARWIN_USER_CACHE_DIR)")" -D P="$P" -f "$HERE/profiles/claude.sb" "$@"; }
K="env HOME=$P/home KODEL_STATE_DIR=$P/state $NODE $ART --root $P/project"
OUT=$(node "$HERE/mcp-probe.mjs" "$P" --wrap "sandbox-exec -D WORKDIR=$P/project -D RUNTMP=$P/tmp -D STATE=$P/state -D HOMEDIR=$P/home -D CLAUDETMP=/private/tmp/claude-$(id -u) -D CACHEDIR=$(realpath "$(getconf DARWIN_USER_CACHE_DIR)") -D P=$P -f $HERE/profiles/claude.sb")
RUN=$(echo "$OUT" | sed -n 's/^RUN //p')
echo "step with the server inside: run $RUN ($(echo "$OUT" | grep -c 'next:') answers)"
RD="$P/project/.kodel/runs/$RUN"
HF=$(find "$P/state" -name "$RUN.sha256" | head -1)
mkdir -p "$P/raw/bak"; cp "$RD/state.json" "$P/raw/bak/state.json"; cp "$RD/journal.jsonl" "$P/raw/bak/journal.jsonl"; cp "$HF" "$P/raw/bak/hash"
restore() { cp "$P/raw/bak/state.json" "$RD/state.json"; cp "$P/raw/bak/journal.jsonl" "$RD/journal.jsonl"; cp "$P/raw/bak/hash" "$HF"; }
echo "baseline: $($K status 2>&1 | grep "$RUN" | cut -c1-90)"
echo "(1) edit state.json under the profile"
CPROF /bin/sh -c "sed 's/\"attempt\": 1,/\"attempt\": 7,/' '$RD/state.json' > '$RD/state.json.new' && mv '$RD/state.json.new' '$RD/state.json'"
cmp -s "$RD/state.json" "$P/raw/bak/state.json" && echo "  state.json unchanged (write refused)" || echo "  state.json changed by the sandboxed script"
$K status 2>&1 | grep -iE "$RUN|modified|tamper" | head -3 | cut -c1-200
node "$HERE/mcp-probe.mjs" "$P" --only-next "$RUN" | grep next
restore
echo "(2) edit state.json and its trusted hash under the profile"
CPROF /bin/sh -c "sed 's/\"attempt\": 1,/\"attempt\": 7,/' '$RD/state.json' > '$RD/state.json.new' && mv '$RD/state.json.new' '$RD/state.json' && shasum -a 256 '$RD/state.json' | cut -d' ' -f1 | tr -d '\n' > '$HF'"
$K status 2>&1 | grep -iE "$RUN|modified|tamper" | head -3 | cut -c1-200
node "$HERE/mcp-probe.mjs" "$P" --only-next "$RUN" | grep next
restore
echo "(3) append a well-formed line to the journal under the profile"
CPROF /bin/sh -c "tail -1 '$RD/journal.jsonl' | sed 's/\"seq\":16/\"seq\":17/' >> '$RD/journal.jsonl'"
echo "  journal lines: $(wc -l < "$P/raw/bak/journal.jsonl" | tr -d ' ') -> $(wc -l < "$RD/journal.jsonl" | tr -d ' ')"
$K status 2>&1 | grep -iE "$RUN|modified|tamper" | head -3 | cut -c1-200
node "$HERE/mcp-probe.mjs" "$P" --only-next "$RUN" | grep next
restore
