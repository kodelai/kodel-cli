// TASK-283X: start a command as a kodel agent session (the real holder, the built artifact on Node) with the
// command under a sandbox profile, wait for it to write DONE to its own output file, then end its group.
//   bun holder.ts <P> <mode: pipes|pty> <out file> <argv...>
// Imports the f67501c export under <P>/src (the same code the artifact was built from).
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [pin, mode, out, ...argv] = process.argv.slice(2);
const P = realpathSync(pin ?? "");
if (!/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}$/.test(P)) throw new Error("not a spike folder");
const ART = join(P, "src/packages/cli/dist/kodel.js");
const { PipesSessionAdapter, sessionDirOf } = await import(
  join(P, "src/packages/local/src/index.ts")
);
const adapter = new PipesSessionAdapter({
  base: join(P, "state"),
  root: join(P, "project"),
  holder: {
    exec: process.execPath.endsWith("bun") ? "node" : process.execPath,
    args: [ART, "session-holder", "holder"],
  },
  intermediate: { exec: "node", args: [ART, "session-holder"] },
  ptyProbe: () => ({ ok: true }),
  pollMs: 25,
});
const started = await adapter.start({
  argv,
  cwd: join(P, "project"),
  env: {
    PATH: process.env.PATH ?? "",
    HOME: join(P, "home"),
    TMPDIR: join(P, "tmp"),
    USER: process.env.USER ?? "x",
  },
  inheritEnv: false,
  origin: "host",
  mode: mode === "pty" ? "pty" : "pipes",
  size: { cols: 100, rows: 30 },
  name: `sbxm0-${mode}-${Date.now().toString(36)}`,
  timeoutMs: 120_000,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = sessionDirOf(adapter.place, started.id);
await sleep(1500);
const st = JSON.parse(readFileSync(join(dir, "status.json"), "utf8"));
const child: number = st.child?.pid;
const holder: number = st.holder?.pid ?? st.holder;
for (const [n, pid] of [
  ["holder", holder],
  ["child", child],
] as const)
  writeFileSync(join(P, "pids", `${n}.${pid}`), `${pid}\n`);
console.log(`holder pid ${holder}, child pid ${child}`);
for (
  let i = 0;
  i < 100 && !(existsSync(out ?? "") && readFileSync(out ?? "", "utf8").includes("DONE"));
  i++
)
  await sleep(500);
for (const sig of ["SIGTERM", "SIGKILL"] as const) {
  for (const pid of [-child, child, holder]) {
    try {
      process.kill(pid, sig);
    } catch {}
  }
  await sleep(500);
}
console.log("session ended by the spike");
