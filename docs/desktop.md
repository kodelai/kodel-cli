# The desktop app (`apps/desktop`)

The desktop app is a [Tauri 2](https://tauri.app) shell around the same `kodel` the command line runs. Rust
owns only what a browser cannot do: the window, the tray, system notifications, and later the keychain
(Keychain on macOS, Secret Service on Linux) and the updater. Everything else stays in `kodel`, which the shell
calls: managing the node and its daemon, installing a node over SSH, the tunnel. The screens are TypeScript and
will come from the shared UI package (`packages/ui`) that the web UI uses too. Until it exists, the window
shows a placeholder.

It is built for macOS and Linux. Windows comes later; until then Windows users use the web UI. Builds are not
signed yet.

## Layout

```
apps/desktop/
  index.html, src/main.ts   the frontend entry; mounts the UI (now: src/placeholder.ts)
  src/bridge.ts             typed wrappers of the Rust commands: the one place that names them
  src/platform.ts           the desktop's `Platform` for the shared screens (system notifications)
  build.ts                  Bun.build of the frontend into dist/
  test/                     TypeScript unit tests (bun test)
  e2e/                      end-to-end tests (WebdriverIO), installed apart from the workspace
  scripts/smoke.mjs         smoke check of a built bundle
  rust-toolchain.toml       the Rust version everyone builds with (here, so the tauri CLI gets it too)
  src-tauri/
    Cargo.toml, Cargo.lock  one crate, `kodel-desktop`: a library (`kodel_desktop`) and a thin binary
    build.rs                the commands a window can be granted (AppManifest)
    tauri.conf.json         window, CSP, bundle
    capabilities/main.json  what the main window may call
    src/lib.rs              `configure` (commands, state, plugins) and `run`
    src/commands/           one file per command
    src/kodel.rs            finds and runs the `kodel` CLI
    src/tray.rs             the tray icon, its menu and what closing the window does
    src/error.rs            the error every command returns
    tests/                  commands through the real IPC and permissions, with fake `kodel` programs
    deny.toml               licenses and sources of the Rust crates (cargo-deny)
```

The logic lives in the library so the tests build the same app as `main.rs` does: `configure` takes the
builder, `run` passes the real one and the tests pass `tauri::test::mock_builder()`. What the mock runtime
cannot have (the tray icon, the window's close handler) is added in `run` only. Modules for the keychain and
the updater are added with the work that needs them, not before.

## The boundary between Rust and TypeScript

- **The frontend runs no program.** It calls a command; the command runs `kodel` with arguments of its own.
  There is no shell plugin and no `Command` API in the window.
- **Few commands, typed both ways.** A command takes and returns plain data (`serde`). A failure is always
  `{ code, message }` (`src/error.rs`), with a stable code like `KODEL_NOT_FOUND`, never raw process output.
  `src/bridge.ts` turns any other rejection (a refused permission, say) into `BRIDGE_ERROR`.
- **Least privilege.** `build.rs` lists the commands a window can be granted at all; `capabilities/main.json`
  grants the main window exactly what it uses. It does not take `core:default`: a core API (events, window
  control) is added by name when the UI needs it. A window with any other label gets nothing.
- **CSP** (`tauri.conf.json`): scripts, styles, fonts and images only from the app itself (images also as
  `data:`), connections only to the IPC. The addresses of nodes (`127.0.0.1:<port>`, a tunnel) are added with
  the node client. `withGlobalTauri` is off and `freezePrototype` on.

### Which `kodel`

`src/kodel.rs` takes, in order: the program named by `KODEL_DESKTOP_KODEL`, the one in the app bundle (when
the bundle carries Node and `kodel.js`, a later step), the first `kodel` on the `PATH`. A call has a timeout
(10 s by default) and its process is killed when it is dropped.

## Notifications and the tray

The desktop tells the person when something waits for them (a gate, a pause) even while its window is hidden.
What triggers it comes from the node layer; the shell only gives the screens two commands:

- **`notify(title, body)`**: a system notification, through the `tauri-plugin-notification` crate called from Rust.
  The window is granted no permission of the plugin: its narrowest one, `allow-notify`, takes every option of a
  notification (an icon path, a sound, actions) unchecked. The app's own command takes two strings and refuses,
  with `NOTIFY_INVALID`, an empty title, a title over 120 or a body over 1000 characters, and any control
  character (a line break is allowed in the body). `src/platform.ts` cleans and cuts what it sends to those
  limits, so text from a node never makes it refuse; a failure is logged, never shown.
- **`tray_set_waiting(count)`**: how many things wait. The tray icon's tooltip says it, and its title (the text
  beside the icon, `99+` above 99) shows it when it is not 0.

The tray icon has a menu: open the window, quit. Closing the main window does not quit the app:

| | Closing the window | Bringing it back |
|---|---|---|
| macOS | hides it; the icon stays in the menu bar and the Dock | the tray menu, or a click on the Dock icon |
| Linux with a tray host (KDE, most panels, GNOME with the AppIndicator extension) | hides it | the tray menu (a click on the icon itself is not reported by AppIndicator) |
| Linux without one (plain GNOME) | minimizes it: a hidden window could not be reached again | the taskbar or the dock |

On Linux the icon is an AppIndicator (libayatana-appindicator, loaded at run time); whether a tray host is running
is asked on D-Bus (the owner of `org.kde.StatusNotifierWatcher`) each time the window is closed. The library
is required: the app does not start without it (`libappindicator` panics when it cannot load it). The `.deb`
depends on it and the AppImage carries it.

**Permission.** macOS asks the person once whether the app may notify. On desktop the plugin cannot ask or read
that answer (it always reports "granted"): a refused notification is dropped by the system without an error.
So a notification is only a hint: the tray and the window show what waits whatever the person answered. A debug
build notifies as Terminal (it has no bundle of its own); a bundle notifies as `ai.kodel.desktop`.

The screens' `Platform` (`packages/ui`) is `DESKTOP_PLATFORM` from `src/platform.ts`: `notify` sends through the
command above (the `runId` of a note is not used yet: opening the run from a click comes with the node layer), and
`openInTerminal` is not offered yet, so the screens show no control for it.

### Dependencies

- `tauri-plugin-notification` 2.8.1 (Apache-2.0 OR MIT), the official plugin: `notify-rust` (MIT OR Apache-2.0),
  on macOS `mac-notification-sys`, on Linux `zbus` 5 (MIT, D-Bus in pure Rust). `notify-rust` is held at 4.18 in
  `Cargo.lock`: 4.19 moved to `zbus` 6, a second copy of the D-Bus stack.
- `zbus` 5 on Linux, named directly for the tray host check; already in the tree through the plugin.
- The `tray-icon` feature of `tauri` (`tray-icon`, `libappindicator`: MIT OR Apache-2.0). It needs
  `libayatana-appindicator3` on Linux at run time and its headers to build.

## Building

Needs: Bun, Node >= 22.19, Rust (the version in `apps/desktop/rust-toolchain.toml`; rustup installs it on the
first build). On Linux also the WebKitGTK headers:

```bash
sudo apt-get install -y libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev patchelf xdg-utils
```

From `apps/desktop`:

```bash
bun run build:web     # the frontend into dist/ (the Rust build embeds it, so run it before cargo)
bun run dev           # the app, built in debug
bun run build         # release bundles: .app on macOS, .deb and AppImage on Linux
```

Where there is no FUSE (containers, CI runners), set `APPIMAGE_EXTRACT_AND_RUN=1` for `bun run build`: the
AppImage tools are AppImages themselves.

Tauri is held at 2.12 (crates `tauri ~2.12.7`, `tauri-build ~2.7.6`; npm `@tauri-apps/api` 2.12.5,
`@tauri-apps/cli` 2.12.6): tauri 2.13 links gtk 0.19, and `tauri-plugin-wdio-webdriver` (the e2e tests) still
links gtk 0.18, and one build cannot link two gtk-3. Move every Tauri package up together once the plugin
follows.

## Tests

| Level | What | Run (from `apps/desktop`) |
|---|---|---|
| Rust unit | parsing, finding `kodel`, the runner, the checks of `notify`, the tray's text and close action (`#[cfg(test)]` in `src/`) | `bun run test:rust` |
| Rust integration | each command through the real IPC path and the real capabilities, on the mock runtime, with fake `kodel` programs (`src-tauri/tests/fixtures`): success, bad output, failure, timeout, missing, a window without the grant; `notify` and `tray_set_waiting` with good and bad arguments, and the plugin's own API refused (notifications are recorded, not shown: `Notifications::record`) | `bun run test:rust` |
| TypeScript unit | `bridge.ts` and `platform.ts` against `mockIPC` from `@tauri-apps/api/mocks`; the placeholder | `bun run test` (also part of `bun test` at the root) |
| End-to-end | the real window driven by WebdriverIO: it loads, shows the version from the Rust command, refuses a call it was not granted, sets the tray's count, refuses a bad notification and the plugin's API | see below |
| Smoke | each built bundle starts with `--smoke`, loads its window and exits 0; the release binary carries no test-only code | `bun run smoke` after `bun run build` |

The Rust tests need `dist/` (`bun run build:web`), because the app embeds it.

No test sees a notification on the screen or reads the tray icon: the tests check what reaches the system's
API, and the smoke check and the e2e tests start the real app with its tray.

### End-to-end

`tauri-driver` drives an app on Linux and Windows only: macOS has no WebDriver for WKWebView. So the tests use
the **embedded** WebDriver server of `@wdio/tauri-service`: the plugin `tauri-plugin-wdio-webdriver` runs it
inside the app, on macOS and Linux alike. The plugin opens an automation port, so it is compiled only with the
`e2e` cargo feature; release bundles never have it, and the smoke check fails if one does.

```bash
cd apps/desktop
bun run build:web
cargo build --manifest-path src-tauri/Cargo.toml --features e2e
cd e2e && bun install && bun run test      # on Linux: xvfb-run -a bun run test
```

`KODEL_DESKTOP_E2E_BINARY` points the tests at another binary. They set `KODEL_DESKTOP_KODEL` to the fake
`kodel-ok`, so the window shows a known version. The e2e tools are installed apart from the workspace (their
own `bun.lock`), so a `bun install` at the root does not fetch WebdriverIO; `node scripts/check-licenses.mjs
--dir apps/desktop/e2e` checks their licenses.

## CI

The `desktop` job of `.github/workflows/ci.yml` runs on Ubuntu and macOS: rustfmt, clippy (warnings are
errors), cargo-deny, the Rust tests, the TypeScript tests, the release bundle and its smoke check, then the e2e
tests against an `e2e` build. The other jobs need no Rust: `bun run typecheck`, `bun run lint` and `bun test`
at the root already cover the TypeScript of the app.

## Adding a command

1. Write it in `src-tauri/src/commands/<name>.rs`: a `#[tauri::command]` function that returns
   `Result<T, CommandError>` with a `Serialize` type `T`, and unit tests for its logic.
2. Register it in `commands::handler` (`src/commands/mod.rs`).
3. Add its name to `AppManifest::commands` in `build.rs`. The build then generates the permission
   `allow-<name>` (dashes for underscores).
4. Grant `allow-<name>` in the capability of the window that needs it (`capabilities/main.json`). Nothing else.
5. Add its typed wrapper to `src/bridge.ts`; the UI imports only that.
6. Test it at each level: an integration test in `src-tauri/tests/` through `invoke` (including the failures
   and a window that was not granted it), a TypeScript test of the wrapper with `mockIPC`, and an e2e spec when
   the UI shows its result.

A command that runs `kodel` passes fixed arguments, or arguments it has checked itself; it never passes on
what the frontend sent unchecked.
