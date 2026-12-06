// Runs the specs against a build with the `e2e` feature (`cargo build --features e2e`), which carries the
// embedded WebDriver server; release builds never do. `kodel` is a fake from the Rust fixtures, so the
// window shows a known version, and the node is the fake `/v1` node of `test/fake-node.ts` on a unix socket in a
// temporary folder, started here before the app; the app finds it by `KODEL_DESKTOP_NODE_SOCKET`, and the specs
// change its mode over the same socket. A second fake node plays a node on another machine (a loopback TCP port, a
// pairing code); the app keeps its list of nodes in a temporary data folder and their secrets in a file there
// (`KODEL_DESKTOP_SECRET_STORE=file`), never in the keychain of whoever runs the tests.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser } from "@wdio/globals";
import { FAKE_PROJECTS, type FakeNode, startFakeNode } from "../test/fake-node.ts";

const tauriDir = join(import.meta.dirname, "..", "src-tauri");
const binary =
  process.env.KODEL_DESKTOP_E2E_BINARY ?? join(tauriDir, "target", "debug", "kodel-desktop");

process.env.KODEL_DESKTOP_KODEL ??= join(tauriDir, "tests", "fixtures", "kodel-ok");

let node: FakeNode | undefined;
let remote: FakeNode | undefined;

/** The pairing code of the remote fake node, and the project only it has. */
const REMOTE_CODE = "246-810";
const REMOTE_PROJECT = "faraway";

export const config: WebdriverIO.Config = {
  // The workers and the app they start inherit the launcher's environment.
  onPrepare: async () => {
    node = await startFakeNode();
    process.env.KODEL_DESKTOP_NODE_SOCKET = node.socket;
    remote = await startFakeNode({
      remote: { code: REMOTE_CODE, credential: "fakedev.e2e-credential" },
      projects: [...structuredClone(FAKE_PROJECTS), { id: REMOTE_PROJECT, state: "idle" }],
    });
    process.env.KODEL_DESKTOP_E2E_REMOTE = remote.address;
    process.env.KODEL_DESKTOP_E2E_REMOTE_SOCKET = remote.socket;
    process.env.KODEL_DESKTOP_E2E_REMOTE_CODE = REMOTE_CODE;
    process.env.KODEL_DESKTOP_E2E_REMOTE_PROJECT = REMOTE_PROJECT;
    process.env.KODEL_DESKTOP_DATA_DIR = mkdtempSync(join(tmpdir(), "kdd-"));
    process.env.KODEL_DESKTOP_SECRET_STORE = "file";
    // What the app would show as a notification goes to this file (an e2e build only).
    process.env.KODEL_DESKTOP_E2E_NOTIFY_LOG = join(
      mkdtempSync(join(tmpdir(), "kdn-")),
      "notify.log",
    );
  },
  onComplete: async () => {
    await node?.close();
    await remote?.close();
  },
  runner: "local",
  specs: ["./specs/**/*.e2e.ts"],
  maxInstances: 1,
  capabilities: [{ browserName: "tauri" }],
  services: [
    [
      "tauri",
      {
        appBinaryPath: binary,
        driverProvider: "embedded",
        // DIAGNOSTICS (temporary)
        captureBackendLogs: process.env.KODEL_E2E_DIAG_DIR !== undefined,
        backendLogLevel: "debug",
      },
    ],
  ],
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: { timeout: 60_000 },
  logLevel: "warn",
  waitforTimeout: 15_000,
  // The service brings the focused window forward before each command by asking the app for its windows
  // through the global Tauri API, which the app does not expose (`withGlobalTauri: false`), so every command
  // would wait 5 s for it. The app has one window: an explicit switch to it turns that probe off.
  before: async () => {
    await browser.switchToWindow(await browser.getWindowHandle());
  },
  // DIAGNOSTICS (temporary): on a failed test on macOS, what the app and WebKit's processes are doing.
  afterTest: (test, _context, result) => {
    if (result.passed || process.platform !== "darwin") return;
    const dir = process.env.KODEL_E2E_DIAG_DIR;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    const run = (cmd: string, args: string[]) => {
      try {
        return execFileSync(cmd, args, { encoding: "utf8", timeout: 60_000, maxBuffer: 64 << 20 });
      } catch (e) {
        return `${cmd} failed: ${String(e)}`;
      }
    };
    const stamp = `${Date.now()}-${test.title.replace(/[^a-z0-9]+/gi, "_").slice(0, 40)}`;
    const ps = run("ps", ["-axo", "pid,ppid,pcpu,rss,state,etime,command"]);
    const lines = ps.split("\n").filter((l) => /kodel-desktop|WebKit|PID/.test(l));
    console.log(`[diag] ${test.title}\n${lines.join("\n")}`);
    writeFileSync(join(dir, `${stamp}-ps.txt`), ps);
    for (const l of lines) {
      const m = /^\s*(\d+)\s/.exec(l);
      if (!m?.[1]) continue;
      const out = join(dir, `${stamp}-sample-${m[1]}.txt`);
      run("sample", [m[1], "3", "-file", out]);
    }
  },
};
