// The start of the node by the app: no node runs and the app was not pointed at a socket, so it starts `kodel daemon
// run` itself. `kodel` is the fake of `test/fake-kodel.ts` (`src-tauri/tests/fixtures/kodel-daemon`, run with Bun),
// which serves the fake `/v1` node on `<state base>/run/node.sock` of a state base in a temporary folder, once the
// spec lets it (`fake-kodel.go`). Run apart from `wdio.conf.ts`, whose app is pointed at a socket.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser } from "@wdio/globals";
import { config as base } from "./wdio.conf.ts";

const tauriDir = join(import.meta.dirname, "..", "src-tauri");
let stateBase: string | undefined;

export const config: WebdriverIO.Config = {
  ...base,
  specs: ["./start/**/*.e2e.ts"],
  // A run of its own, so an app of its own and storage that starts empty: no reload, which would be a second window
  // on the node the first one started.
  before: async () => {
    await browser.switchToWindow(await browser.getWindowHandle());
  },
  onPrepare: () => {
    stateBase = mkdtempSync(join(tmpdir(), "kfd-"));
    writeFileSync(join(stateBase, "fake-kodel.mode"), "go");
    process.env.KODEL_STATE_DIR = stateBase;
    // The app's list of nodes and their secrets: in the temporary folder, never the person's.
    process.env.KODEL_DESKTOP_DATA_DIR = join(stateBase, "app-data");
    process.env.KODEL_DESKTOP_SECRET_STORE = "file";
    delete process.env.KODEL_DESKTOP_NODE_SOCKET;
    process.env.KODEL_DESKTOP_KODEL = join(tauriDir, "tests", "fixtures", "kodel-daemon");
  },
  onComplete: () => {
    if (stateBase === undefined) return;
    // The node the app started outlives it: it is stopped here.
    try {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const record = JSON.parse(readFileSync(join(stateBase, "daemon", `${uid}.json`), "utf8"));
      if (typeof record.pid === "number") process.kill(record.pid, "SIGTERM");
    } catch {
      // No node was started.
    }
    rmSync(stateBase, { recursive: true, force: true });
  },
};
