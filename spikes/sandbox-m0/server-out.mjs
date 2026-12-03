// TASK-283X variant B: the kodel server runs OUTSIDE the sandbox; each connection to a unix socket gets its own
// `kodel mcp --role worker --no-decisions` child (KODEL_ENGINE=1), stdio piped to the socket.
//   node server-out.mjs <P> <socket-path> <log>
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const [, , Pin, sock, logFile] = process.argv;
const P = fs.realpathSync(Pin ?? "");
if (!/^\/private\/tmp\/sandbox-m0\.[A-Za-z0-9]{8}$/.test(P)) throw new Error("not a spike folder");
const log = (l) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${l}\n`);
fs.rmSync(sock, { force: true });
net
  .createServer((c) => {
    log(`connection (clients so far: ${++n})`);
    const child = spawn(
      process.execPath,
      [
        `${P}/src/packages/cli/dist/kodel.js`,
        "--root",
        `${P}/project`,
        "mcp",
        "--role",
        "worker",
        "--no-decisions",
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: `${P}/home`,
          TMPDIR: `${P}/tmp`,
          KODEL_STATE_DIR: `${P}/state`,
          KODEL_ENGINE: "1",
        },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    c.pipe(child.stdin);
    child.stdout.pipe(c);
    c.on("close", () => child.kill());
    child.on("exit", () => c.destroy());
  })
  .listen(sock, () => log(`listening ${sock}`));
let n = 0;
