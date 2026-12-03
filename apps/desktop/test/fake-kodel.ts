/**
 * A fake `kodel` for the start of the node (`src-tauri/src/node/start.rs`): `--version` answers like `kodel-ok`, and
 * `daemon run` behaves as the file `<state base>/fake-kodel.mode` says (each test has a state base of its own):
 *
 * - `ok` (the default): takes the node's record (`<state base>/daemon/<uid>.json`) and serves the fake `/v1` node of
 *   `fake-node.ts` on `<state base>/run/node.sock` until `SIGTERM`, then removes both;
 * - `slow`: the same, after a second;
 * - `go`: the same, once the file `<state base>/fake-kodel.go` exists (the e2e spec sees the window wait first);
 * - `refuse`: says on stderr that a node runs already and exits with 78, as `kodel daemon` does;
 * - `hang`: takes the record and never listens.
 *
 * Every call is appended to `<state base>/fake-kodel.calls`, so a test can count the starts. Run with Bun, through
 * the fixture `src-tauri/tests/fixtures/kodel-daemon`.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { startFakeNode } from "./fake-node.ts";

const args = process.argv.slice(2);
const base = process.env.KODEL_STATE_DIR;

if (args[0] === "--version") {
  console.log("0.1.0");
  process.exit(0);
}
if (args[0] !== "daemon" || args[1] !== "run" || base === undefined) {
  console.error(
    `fake kodel: not a call it knows: ${args.join(" ")} (KODEL_STATE_DIR ${base ?? "unset"})`,
  );
  process.exit(2);
}

appendFileSync(join(base, "fake-kodel.calls"), `${args.join(" ")}\n`);
const modeFile = join(base, "fake-kodel.mode");
const mode = existsSync(modeFile) ? readFileSync(modeFile, "utf8").trim() : "ok";
if (mode === "refuse") {
  console.error(
    "kodel: kodel daemon is already running (pid 4242, since 2026-12-01T10:00:00.000Z)",
  );
  process.exit(78);
}

const uid = typeof process.getuid === "function" ? process.getuid() : 0;
const record = join(base, "daemon", `${uid}.json`);
mkdirSync(join(base, "daemon"), { recursive: true, mode: 0o700 });
writeFileSync(record, JSON.stringify({ v: 1, pid: process.pid }));
console.log("kodel daemon (fake)");

if (mode === "hang") {
  setInterval(() => undefined, 60_000);
} else {
  if (mode === "slow") await new Promise((done) => setTimeout(done, 1_000));
  if (mode === "go") {
    while (!existsSync(join(base, "fake-kodel.go"))) {
      await new Promise((done) => setTimeout(done, 100));
    }
  }
  mkdirSync(join(base, "run"), { recursive: true, mode: 0o700 });
  const node = await startFakeNode({ socket: join(base, "run", "node.sock") });
  console.log(`listening on ${node.socket}`);
  const stop = async () => {
    await node.close();
    rmSync(record, { force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}
