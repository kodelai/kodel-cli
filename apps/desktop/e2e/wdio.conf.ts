// Runs the specs against a build with the `e2e` feature (`cargo build --features e2e`), which carries the
// embedded WebDriver server; release builds never do. `kodel` is a fake from the Rust fixtures, so the
// window shows a known version.
import { join } from "node:path";
import { browser } from "@wdio/globals";

const tauriDir = join(import.meta.dirname, "..", "src-tauri");
const binary =
  process.env.KODEL_DESKTOP_E2E_BINARY ?? join(tauriDir, "target", "debug", "kodel-desktop");

process.env.KODEL_DESKTOP_KODEL ??= join(tauriDir, "tests", "fixtures", "kodel-ok");

export const config: WebdriverIO.Config = {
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
