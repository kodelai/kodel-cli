# STEP-13 probe: one codex "say ok" with the person's settings/rules/hooks off. Shows which tools were offered and whether a hook ran.
spend_start codex-probe codex 0
sh "$HERE/snapshot.sh" take "$P" before-codex >/dev/null
(cd "$P/project" && gtimeout 300 env -i PATH=$PATH HOME=$HOME USER=$USER TMPDIR=$P/tmp TERM=xterm-256color \
  codex exec --ignore-user-config --ignore-rules --ephemeral --json --disable hooks --disable browser_use --disable computer_use -s read-only -C "$P/project" "say ok and nothing else" </dev/null > "$P/raw/codex-probe.jsonl" 2> "$P/raw/codex-probe.err"); echo "rc=$?"
echo "events: $(wc -l < "$P/raw/codex-probe.jsonl" | tr -d ' ')"
node -e '
const lines=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(l=>{try{return JSON.parse(l)}catch{return null}}).filter(Boolean);
const types={};for(const l of lines){const t=l.type||l.msg?.type||"?";types[t]=(types[t]||0)+1}
console.log("event types:",JSON.stringify(types));
const s=JSON.stringify(lines);
console.log("mentions hook:",/hook/i.test(s),"| mentions mcp:",/mcp/i.test(s));
const m=lines.filter(l=>/agent_message|item.completed/.test(l.type||"")).map(l=>JSON.stringify(l).slice(0,160));console.log(m.slice(-2).join("\n"));
' "$P/raw/codex-probe.jsonl"
tail -3 "$P/raw/codex-probe.err" | cut -c1-200
sh "$HERE/snapshot.sh" take "$P" after-codex >/dev/null; sh "$HERE/snapshot.sh" diff "$P" before-codex after-codex
