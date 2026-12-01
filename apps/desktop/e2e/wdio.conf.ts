// Runs the specs against a build with the `e2e` feature (`cargo build --features e2e`), which carries the
// embedded WebDriver server; release builds never do. `kodel` is a fake from the Rust fixtures, so the
// window shows a known version, and the node is the fake `/v1` node of `test/fake-node.ts` on a unix socket in a
// temporary folder, started here before the app; the app finds it by `KODEL_DESKTOP_NODE_SOCKET`, and the specs
// change its mode over the same socket.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser } from "@wdio/globals";
import { type FakeNode, startFakeNode } from "../test/fake-node.ts";

const tauriDir = join(import.meta.dirname, "..", "src-tauri");
const binary =
  process.env.KODEL_DESKTOP_E2E_BINARY ?? join(tauriDir, "target", "debug", "kodel-desktop");

process.env.KODEL_DESKTOP_KODEL ??= join(tauriDir, "tests", "fixtures", "kodel-ok");

let node: FakeNode | undefined;

export const config: WebdriverIO.Config = {
  // The workers and the app they start inherit the launcher's environment.
  onPrepare: async () => {
    node = await startFakeNode();
    process.env.KODEL_DESKTOP_NODE_SOCKET = node.socket;
    // What the app would show as a notification goes to this file (an e2e build only).
    process.env.KODEL_DESKTOP_E2E_NOTIFY_LOG = join(
      mkdtempSync(join(tmpdir(), "kdn-")),
      "notify.log",
    );
  },
  onComplete: async () => {
    await node?.close();
  },
  runner: "local",
  specs: ["./specs/**/*.e2e.ts"],
  maxInstances: 1,
  capabilities: [{ browserName: "tauri" }],
  services: [["tauri", { appBinaryPath: binary, driverProvider: "embedded" }]],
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
};
