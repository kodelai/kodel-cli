# The desktop app (`apps/desktop`)

The desktop app is a [Tauri 2](https://tauri.app) shell around the same `kodel` the command line runs. Rust
owns only what a browser cannot do: the window, the tray, system notifications, and later the keychain
(Keychain on macOS, Secret Service on Linux) and the updater. Everything else stays in `kodel`, which the shell
calls: managing the node and its daemon, installing a node over SSH, the tunnel. The screens are TypeScript: the
shared UI package (`packages/ui`) that the web UI uses too, under a thin level of the desktop's own that finds the
node and checks that it lets the app in (see "The node" below).

It is built for macOS and Linux. Windows comes later; until then Windows users use the web UI. Builds are not
signed yet.

## Layout

```
apps/desktop/
  index.html, src/main.tsx  the frontend entry; renders src/shell.tsx
  src/shell.tsx             the node's states, then the node in the shared screens (`App`)
  src/node/                 the check of the node: api.ts (/healthz, /v1/projects), credentials.ts (the
                            sign-in seam)
  src/platform.ts           the `Platform` the shared screens get (notifications)
  src/bridge.ts             typed wrappers of the Rust commands: the one place that names them
  src/platform.ts           the desktop's `Platform` for the shared screens (system notifications)
  build.ts                  Bun.build of the frontend into dist/
  test/                     TypeScript unit tests (bun test) and fake-node.ts, a fake `/v1` node
  e2e/                      end-to-end tests (WebdriverIO), installed apart from the workspace
  scripts/smoke.mjs         smoke check of a built bundle, and of the kodel it carries
  scripts/prepare-kodel.ts  assembles the kodel a bundle carries (src-tauri/kodel-bundle/, not committed)
  scripts/kodel-launcher.sh the bundled `kodel`: runs the bundled Node with kodel.js
  kodel-bundle.json         the Node version the app carries, with the sha256 of each tarball
  rust-toolchain.toml       the Rust version everyone builds with (here, so the tauri CLI gets it too)
  src-tauri/
    Cargo.toml, Cargo.lock  one crate, `kodel-desktop`: a library (`kodel_desktop`) and a thin binary
    build.rs                the commands a window can be granted (AppManifest)
    tauri.conf.json         window, CSP, bundle
    tauri.bundle.json       added by `bun run build`: prepares the kodel and puts it in the bundle
    capabilities/main.json  what the main window may call
    src/lib.rs              `configure` (commands, state, plugins) and `run`
    src/commands/           one file per command
    src/kodel.rs            finds and runs the `kodel` CLI
    src/cli_link.rs         the `kodel` command in the PATH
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
  `data:`), connections to the IPC and to loopback (`http://127.0.0.1:*`, `http://localhost:*`), where a local
  node and a tunnel to a remote one listen. Any port, because the node's port comes from the config at run time
  and the CSP is fixed at build time. A node reached over HTTPS adds its origin here. `withGlobalTauri` is off.
- **`freezePrototype` is off.** It freezes `Object.prototype`, and Preact (the shared screens) copies a vnode by
  assignment, including its own `constructor` field: under a frozen prototype that assignment throws, and no
  screen ever re-renders. The CSP above (no inline or foreign scripts) is what keeps other code out of the
  window.

### Which `kodel`

`src/kodel.rs` takes, in order: the program named by `KODEL_DESKTOP_KODEL`, the one the app bundle carries
(`<resources>/kodel/bin/kodel`, below), the first `kodel` on the `PATH`. A development build (`bun run dev`,
`cargo build`) carries none and takes the one on the `PATH`. A call has a timeout
(10 s by default) and its process is killed when it is dropped.

## The node

The window talks to one node for now: the address of `KODEL_DESKTOP_NODE`, `http://127.0.0.1:4317` by default,
which the Rust command `node_config` reads (an origin, `http` or `https`; anything else is `BAD_NODE_ADDRESS`).
Several nodes (the factory) build on the same layer later.

Before it shows anything, the window checks the node (`src/node/api.ts`):

| State | When | Shown |
|---|---|---|
| `connecting` | the check is under way | "Connecting…" |
| `unreachable` | `GET /healthz` gets no answer within 3 s | "Kodel is not running"; asked again every 3 s |
| `api_mismatch` | an answer without `Kodel-Api: 1`, or 404 `unknown_api_version` | which version it speaks and what to update |
| `signed_out` | no device token, or 401 on `/v1/projects` | "Not signed in" |
| `error` | any other error of the node | its code and message |
| `ready` | `GET /v1/projects` answers | the shared screens |

Once the node is ready, the window mounts the shared `App` of `packages/ui` with a `@kodel-ai/node-client` client
for that node, which speaks `/v1` itself: the node's projects, the runs of each, what waits across them. With it
goes a `Platform` (`src/platform.ts`: notifications, below; no terminal yet). The count of what waits in every
project goes to the tray (`tray_set_waiting`), from a stream of the node's events the shell keeps for that.

One seam is meant to go away, and it lives in one file:

- **Sign-in** (`src/node/credentials.ts`). How the app gets a device token for a node is not decided. Every token
  comes from a `NodeCredentials`; the only one now reads `KODEL_DESKTOP_NODE_TOKEN` (through `node_config`), for
  development and the e2e tests. Without it the window shows "not signed in". It goes with the local sign-in over
  the node's unix socket (TASK-E63M on the node, the desktop side in progress).

**Known issue on Linux.** WebKitGTK hands a page the bytes of a streamed `fetch` response late: the end of a chunk
waits for the next bytes the server sends (`curl` gets them at once). An event of the node's stream can so reach
the screens only with the node's next ping, up to 25 s later, and the e2e test "says when the node is not running"
fails on Linux for it. It goes with the stream over the Rust side (`tauri::ipc::Channel`), which the local
sign-in brings. WebKitGTK also keeps two connections per host, so the window opens one stream only: the shell
watches the one `App` opens (`src/node/watch.ts`).

What the window needs of a node, besides the `/v1` routes: it is another origin (`tauri://localhost` on macOS and
Linux), so the node must answer CORS for it, preflights included (`Authorization`, `Last-Event-ID`), accept the
device token as `Authorization: Bearer` on `/v1`, and list `Kodel-Api` in `Access-Control-Expose-Headers`, or the
window cannot read the version and calls every node another API.

## The kodel the app carries

A bundle carries its own `kodel`, so the app, the command line, the TUI and the daemon are one version and the
person needs no Node of their own. `bun run build` passes `src-tauri/tauri.bundle.json` to `tauri build`; its
`beforeBuildCommand` runs `scripts/prepare-kodel.ts`, which assembles `src-tauri/kodel-bundle/`, and its
`bundle.resources` copies that folder to `<resources>/kodel`: `Kodel.app/Contents/Resources/kodel` on macOS,
`/usr/lib/Kodel/kodel` in the deb, `$APPDIR/usr/lib/Kodel/kodel` in the AppImage. A plain `cargo build` or
`cargo test` does not need it, so the Rust checks download nothing.

```
kodel/
  bin/kodel        the launcher: follows a link back to itself, then `exec bin/node lib/kodel.js "$@"`
  bin/node         Node, from the official release tarball
  lib/kodel.js     the single-file build of packages/cli (`bun run build` there), and kodel-hook.js
  lib/package.json `"type": "module"`
  lib/node_modules/@lydell/node-pty, node-pty-<os>-<arch>
  LICENSE.node     Node's LICENSE as released: its MIT license and the notices of everything it bundles
  manifest.json    the target, the versions and where each piece came from
```

- **Node** is the version pinned in `kodel-bundle.json` (now 24.23.0, an LTS line; kodel needs >= 22.19),
  for the Rust target being built (`TAURI_ENV_TARGET_TRIPLE`, else the host): `aarch64`/`x86_64` of
  `apple-darwin` and `unknown-linux-gnu`. The `.tar.gz` comes from `nodejs.org/dist` and must match the sha256
  pinned there; the hashes are taken once from the release's `SHASUMS256.txt` (check its signature) and never
  from what is downloaded with the tarball. Only `bin/node` and `LICENSE` are kept: no npm, npx, corepack or
  headers. Node's license is MIT; its `LICENSE` file also carries the licenses of the code Node includes (all
  permissive), and it ships beside the binary as released.
- **node-pty** (`@lydell/node-pty`, MIT, the version packages/cli depends on) and its binary package for the
  target come from the npm registry and must match the `integrity` that `bun.lock` records. `kodel.js` finds it
  through `createRequire(import.meta.url)`, that is in `lib/node_modules`, as an npm install would.
- Downloads are kept in `apps/desktop/.cache/downloads` (or `KODEL_DESKTOP_DOWNLOADS`) and checked again on every
  use; CI caches that folder.
- **Size**: about 120 MB more unpacked (Node 117 MB, kodel.js 3.7 MB, node-pty 0.2 MB). Measured on arm64: the
  `.app` is 124 MB, the deb 46 MB, the AppImage 114 MB (it also carries the WebKitGTK libraries).

To move Node up: change `node.version` and the four hashes in `kodel-bundle.json` and say so in the release
notes. The smoke check runs the bundled kodel, so a Node that cannot run it fails there.

The macOS build is unsigned: Node's binary keeps the signature of the Node project, the app has none yet.

## The `kodel` command

"Install the kodel command" (`install_cli_command`; `cli_command_status` says where it is and whose it is) puts a
`kodel` in the PATH that runs the kodel of the app, like VS Code's `code`:

| | where | what | rights |
|---|---|---|---|
| macOS | `/usr/local/bin/kodel` | a link to `Kodel.app/Contents/Resources/kodel/bin/kodel` | when the folder is not writable, macOS asks for an administrator's password (`osascript ... with administrator privileges`, the paths passed as arguments); the app never sees it. Closing the dialog is `CLI_CANCELLED` |
| Linux, deb | `~/.local/bin/kodel` | a link to `/usr/lib/Kodel/kodel/bin/kodel` | none |
| Linux, AppImage | `~/.local/bin/kodel` | a script that runs `<the AppImage> --kodel "$@"` (the image is mounted only while it runs, so a link into it would break); `--kodel` makes the app's binary `exec` its bundled kodel instead of opening a window | none |

A `kodel` that is already there is replaced only if it is ours: a link to a launcher (it carries the line
`# kodel-desktop: launcher`, or it is a dangling link to `.../kodel/bin/kodel` of an app that was moved or
removed) or the AppImage script (`# kodel-desktop: appimage`). Anything else, such as the `kodel` of an npm
install, is `CLI_CONFLICT` and nothing changes; the UI then asks the person and calls again with `replace: true`.
A folder named `kodel` is never replaced. The answer says whether the folder is in the PATH (`in_path`): on
Ubuntu `~/.local/bin` joins the PATH at the next login when it did not exist before. A development build has no
bundled kodel and answers `CLI_UNAVAILABLE`. Removing the command is a later step.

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
bun run build         # release bundles: .app on macOS, .deb and AppImage on Linux, each with its kodel
bun run prepare-kodel # only assemble src-tauri/kodel-bundle/ (downloads Node and node-pty the first time)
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
| Rust unit | parsing, finding `kodel` (the bundled one too), the runner, the checks of `notify`, the tray's text and close action, the `kodel` command: missing, ours, another copy of the app, a dangling link, someone else's, a folder, the AppImage script, an unwritable folder (`#[cfg(test)]` in `src/`) | `bun run test:rust` |
| Rust integration | each command through the real IPC path and the real capabilities, on the mock runtime, with fake `kodel` programs (`src-tauri/tests/fixtures`): success, bad output, failure, timeout, missing, a window without the grant; the `kodel` command installed into a temporary folder, a conflict and `replace`, a build without a bundled kodel (`tests/cli_command.rs`); `notify` and `tray_set_waiting` with good and bad arguments, and the plugin's own API refused (notifications are recorded, not shown: `Notifications::record`) | `bun run test:rust` |
| TypeScript unit | `bridge.ts` and `platform.ts` against `mockIPC` from `@tauri-apps/api/mocks`; the check of the node against the fake node (`test/fake-node.ts`), with the real `node-client`; the `kodel` command line; the pure parts of `prepare-kodel.ts` (targets, the pinned hashes, the `bun.lock` integrity) | `bun run test` (also part of `bun test` at the root) |
| End-to-end | the real window driven by WebdriverIO: it loads, shows the version from the Rust command, asks about the `kodel` command, refuses a call it was not granted, sets the tray's count, refuses a bad notification and the plugin's API; the node in the shared screens, and every state of the node | see below |
| Smoke | each built bundle starts with `--smoke`, loads its window and exits 0; the release binary carries no test-only code; its bundled kodel answers `--version` with the version of packages/cli and starts a terminal (`pty-check --spawn`), and `LICENSE.node` is there. An AppImage's kodel is run as `<image> --kodel` | `bun run smoke` after `bun run build` |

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
`kodel-ok`, so the window shows a known version, and start the fake `/v1` node of `test/fake-node.ts` on a free
port (`KODEL_DESKTOP_NODE`, `KODEL_DESKTOP_NODE_TOKEN`). The fake node implements the routes and the stream the
window uses, CORS and the `Kodel-Api` header, and a test handle (`POST /__test`) that the specs use to switch it
off, to another API version, to no header, or to another token. The e2e tools are installed apart from the workspace (their
own `bun.lock`), so a `bun install` at the root does not fetch WebdriverIO; `node scripts/check-licenses.mjs
--dir apps/desktop/e2e` checks their licenses.

## CI

The `desktop` job of `.github/workflows/ci.yml` runs on Ubuntu and macOS: rustfmt, clippy (warnings are
errors), cargo-deny, the Rust tests, the TypeScript tests, the release bundle and its smoke check, then the e2e
tests against an `e2e` build. The other jobs need no Rust: `bun run typecheck`, `bun run lint` and `bun test`
at the root already cover the TypeScript of the app.

To run the Linux part on a Mac (or any machine with Docker) before a push:

```bash
apps/desktop/scripts/linux-check.sh        # 6 CPUs, cargo, bun and downloads kept in Docker volumes
apps/desktop/scripts/linux-check.sh --ci   # as on a CI runner: 2 CPUs, nothing kept
```

It runs the steps of the job (and typecheck, lint and the license checks) on Ubuntu 24.04 from a copy of the
checkout, uncommitted changes included, in an image built once from `scripts/linux-check.Dockerfile`. On an
arm64 Mac a first run takes about 11 minutes, a later one about 4.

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
