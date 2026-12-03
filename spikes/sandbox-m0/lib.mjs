// TASK-283X spike helpers (throwaway). Process tracking and the spend ledger.
//   node lib.mjs spawn <P> <name> <cmd...>   start detached in its own group, record pid/pgid in <P>/pids
//   node lib.mjs reap <P>                    SIGTERM then SIGKILL every recorded group
//   node lib.mjs spend-check <spend.tsv>     verify the ledger against the caps
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [mode, ...rest] = process.argv.slice(2);

function checkP(p) {
  const real = fs.realpathSync(p);
  if (
    !/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}$/.test(real) ||
    !fs.existsSync(path.join(real, ".sandbox-m0"))
  ) {
    throw new Error("not a spike folder");
  }
  return real;
}

if (mode === "spawn") {
  const [p, name, ...cmd] = rest;
  const P = checkP(p);
  const child = spawn(cmd[0], cmd.slice(1), { detached: true, stdio: "inherit" });
  fs.writeFileSync(path.join(P, "pids", `${name}.${child.pid}`), `${child.pid}\n`);
  child.on("exit", (code) => process.exit(code ?? 1));
} else if (mode === "reap") {
  const P = checkP(rest[0]);
  const dir = path.join(P, "pids");
  const pids = fs.readdirSync(dir).map((f) => Number(f.split(".").pop()));
  for (const sig of ["SIGTERM", "SIGKILL"]) {
    for (const pid of pids) {
      try {
        process.kill(-pid, sig);
      } catch {}
      try {
        process.kill(pid, sig);
      } catch {}
    }
    if (sig === "SIGTERM") await new Promise((r) => setTimeout(r, 500));
  }
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
} else if (mode === "spend-check") {
  // columns: scenario<TAB>engine<TAB>cap_usd<TAB>actual_usd<TAB>note
  const rows = fs
    .readFileSync(rest[0], "utf8")
    .split("\n")
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("scenario"))
    .map((l) => l.split("\t"));
  let total = 0;
  let codex = 0;
  let oc = 0;
  for (const [, engine, cap, actual] of rows) {
    const cost = actual && actual !== "-" ? Number(actual) : Number(cap);
    if (!Number.isFinite(cost) || cost > Number(cap) + 1e-9)
      throw new Error(`bad row: ${engine} ${cap} ${actual}`);
    if (engine === "claude") total += cost;
    if (engine === "codex") codex++;
    if (engine === "opencode") oc++;
  }
  console.log(
    JSON.stringify({ claude_usd: total, codex_runs: codex, opencode_runs: oc, rows: rows.length }),
  );
  if (total > 10 || codex > 8 || oc > 3) {
    console.error("over the cap");
    process.exit(1);
  }
} else if (mode === "spend-start") {
  // node lib.mjs spend-start <spend.tsv> <scenario> <engine> <cap>: refuse over the caps, else pre-write the row.
  const [file, scenario, engine, cap] = rest;
  const rows = fs.existsSync(file)
    ? fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("scenario"))
        .map((l) => l.split("\t"))
    : [];
  let total = 0;
  let n = 0;
  for (const [, e, c, a] of rows) {
    if (e === engine) n++;
    if (e === "claude") total += a && a !== "-" ? Number(a) : Number(c);
  }
  if (engine === "claude" && total + Number(cap) > 10) throw new Error("claude budget exhausted");
  if (engine === "codex" && n >= 8) throw new Error("codex run limit");
  if (engine === "opencode" && n >= 3) throw new Error("opencode run limit");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "scenario\tengine\tcap_usd\tactual_usd\tnote\n");
  fs.appendFileSync(file, `${scenario}\t${engine}\t${cap}\t-\t\n`);
} else if (mode === "spend-end") {
  // node lib.mjs spend-end <spend.tsv> <actual>: set the actual cost of the last open row.
  const [file, actual] = rest;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const f = (lines[i] ?? "").split("\t");
    if (f.length >= 4 && f[3] === "-") {
      f[3] = actual;
      lines[i] = f.join("\t");
      break;
    }
  }
  fs.writeFileSync(file, lines.join("\n"));
} else {
  console.error("usage: lib.mjs spawn|reap|spend-check|spend-start|spend-end");
  process.exit(2);
}
