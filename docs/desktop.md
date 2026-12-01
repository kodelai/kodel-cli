# The desktop app (`apps/desktop`)

The desktop app is a [Tauri 2](https://tauri.app) shell around the same `kodel` the command line runs. Rust
owns only what a browser cannot do: the window, and later the tray, system notifications, the keychain
(Keychain on macOS, Secret Service on Linux) and the updater. Everything else stays in `kodel`, which the shell
calls: managing the node and its daemon, installing a node over SSH, the tunnel. The screens are TypeScript: the
shared UI package (`packages/ui`) that the web UI uses too, under a thin level of the desktop's own that finds the
node and lists its projects (see "The node" below).

It is built for macOS and Linux. Windows comes later; until then Windows users use the web UI. Builds are not
signed yet.

## Layout

```
apps/desktop/
  index.html, src/main.tsx  the frontend entry; renders src/shell.tsx
  src/shell.tsx             the node's states, its projects, and a project in the shared screens (`App`)
  src/node/                 the node layer: api.ts (/healthz, /v1/projects), routes.ts (the route seam),
                            credentials.ts (the sign-in seam)
  src/platform.ts           the `Platform` the shared screens get (no-ops for now)
  src/bridge.ts             typed wrappers of the Rust commands: the one place that names them
  build.ts                  Bun.build of the frontend into dist/
  test/                     TypeScript unit tests (bun test) and fake-node.ts, a fake `/v1` node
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
    src/error.rs            the error every command returns
    tests/                  commands through the real IPC and permissions, with fake `kodel` programs
    deny.toml               licenses and sources of the Rust crates (cargo-deny)
```

The logic lives in the library so the tests build the same app as `main.rs` does: `configure` takes the
builder, `run` passes the real one and the tests pass `tauri::test::mock_builder()`. Modules for the tray,
the keychain and the updater are added with the work that needs them, not before.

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

`src/kodel.rs` takes, in order: the program named by `KODEL_DESKTOP_KODEL`, the one in the app bundle (when
the bundle carries Node and `kodel.js`, a later step), the first `kodel` on the `PATH`. A call has a timeout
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
| `ready` | `GET /v1/projects` answers | the projects, kept current by `GET /v1/events` (`node`, `runs`) |

Opening a project mounts the shared `App` of `packages/ui` with a `@kodel-ai/node-client` client for that node
and a `Platform` (`src/platform.ts`, every member a no-op until notifications and the terminal are added).

Two seams are meant to go away, and each lives in one file:

- **Routes** (`src/node/routes.ts`). `node-client` still calls the routes of a node of one project (`/api/me`,
  `/api/sessions`, `/api/runs/…`, `/api/events`). The project's client gets a `fetch` that moves them to
  `/v1/projects/{id}/…` (`sessions` to `runs`) and cuts the node's one stream to that project's `runs` events,
  renamed `sessions`. It goes once `node-client` speaks `/v1` itself (TASK-JEGN).
- **Sign-in** (`src/node/credentials.ts`). How the app gets a device token for a node is not decided. Every token
  comes from a `NodeCredentials`; the only one now reads `KODEL_DESKTOP_NODE_TOKEN` (through `node_config`), for
  development and the e2e tests. Without it the window shows "not signed in".

What the window needs of a node, besides the `/v1` routes: it is another origin (`tauri://localhost` on macOS and
Linux), so the node must answer CORS for it, preflights included (`Authorization`, `Last-Event-ID`), accept the
device token as `Authorization: Bearer` on `/v1`, and list `Kodel-Api` in `Access-Control-Expose-Headers`, or the
window cannot read the version and calls every node another API.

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
| Rust unit | parsing, finding `kodel`, the runner (`#[cfg(test)]` in `src/`) | `bun run test:rust` |
| Rust integration | each command through the real IPC path and the real capabilities, on the mock runtime, with fake `kodel` programs (`src-tauri/tests/fixtures`): success, bad output, failure, timeout, missing, a window without the grant | `bun run test:rust` |
| TypeScript unit | `bridge.ts` against `mockIPC` from `@tauri-apps/api/mocks`; the node layer and the route seam against the fake node (`test/fake-node.ts`), with the real `node-client` | `bun run test` (also part of `bun test` at the root) |
| End-to-end | the real window driven by WebdriverIO: it loads, shows the version from the Rust command, refuses a call it was not granted; the fake node's projects, a project in the shared screens, and every state of the node | see below |
| Smoke | each built bundle starts with `--smoke`, loads its window and exits 0; the release binary carries no test-only code | `bun run smoke` after `bun run build` |

The Rust tests need `dist/` (`bun run build:web`), because the app embeds it.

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
