# The desktop app (`apps/desktop`)

The desktop app is a [Tauri 2](https://tauri.app) shell around the same `kodel` the command line runs. Rust
owns only what a browser cannot do: the window, the tray, system notifications, and later the keychain
(Keychain on macOS, Secret Service on Linux) and the updater. Everything else stays in `kodel`, which the shell
calls: managing the node and its daemon, installing a node over SSH, the tunnel. The screens are TypeScript: the
shared UI package (`packages/ui`) that the web UI uses too, under a thin level of the desktop's own that checks
the node first (see "The node" below). The window is wide, so the shared screens show their workspace of three
columns (`docs/web.md`, "How the page is built"). The window reaches its node only through Rust, over the
node's unix socket.

It is built for macOS and Linux. Windows comes later; until then Windows users use the web UI. Builds are not
signed yet.

## Layout

```
apps/desktop/
  index.html, src/main.tsx  the frontend entry; renders src/shell.tsx
  src/shell.tsx             the node's states, then the shared screens (`App`) with one client for the node
  src/node/                 the node layer: ipc-fetch.ts (the `fetch` of the client, over IPC), api.ts (the check
                            of the node: /healthz, /v1/projects), watch.ts (the shell's view of App's stream),
                            menu.ts (the node switch), onboarding.tsx (the first run), choose.tsx (a new window)
  src/bridge.ts             typed wrappers of the Rust commands: the one place that names them
  src/platform.ts           the desktop's `Platform` for the shared screens (system notifications)
  build.ts                  Bun.build of the frontend into dist/
  test/                     TypeScript unit tests (bun test); fake-node.ts, a fake `/v1` node on a unix socket;
                            fake-kodel.ts, a fake `kodel` whose `daemon run` serves it (or refuses, or hangs)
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
    src/node/               the node's socket, the allow-list of its paths, HTTP/1.1 over the socket, its start
    src/kodel.rs            finds and runs the `kodel` CLI
    src/cli_link.rs         the `kodel` command in the PATH
    src/tray.rs             the tray icon, its menu and what closing the window does
    src/error.rs            the error every command returns
    tests/                  commands through the real IPC and permissions, with fake `kodel` programs and a fake
                            node on a unix socket (tests/node.rs)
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
  control) is added by name when the UI needs it: the window has two, `start-dragging` and
  `internal-toggle-maximize`, so the strips marked `data-tauri-drag-region` move it. A window with any other label
  gets nothing.
- **Paths the node has not got yet.** The window may list a path of the node before the node serves it, while
  both are built at once: the manager sessions (`/v1/managers`, TASK-W6WY). The test that keeps the allow-list
  equal to the node's route table leaves those out (`NOT_IN_THE_NODE_YET` in `routes.rs`) and fails once the node
  serves one of them, so the list is emptied when the node's side lands.
- **Title bar.** On macOS the window's own buttons lie over the page (`titleBarStyle: Overlay`, no title shown), as
  in other desktop apps: the shell gives the shared screens a `titleBarInset` through `Platform`, and the top of
  the workspace's left column and of its places is where the window is dragged. Linux keeps the title bar of its
  window manager. Which kodel the app runs, and the button that installs the `kodel` command (shown only when there
  is one to install), are at the foot of the left column (`Platform.sideFooter`).
- **CSP** (`tauri.conf.json`): scripts, styles, fonts and images only from the app itself (images also as
  `data:`), connections only to the IPC. The window opens no connection of its own, to the node or anywhere
  else: its calls to the node go through Rust (see "The node"). `withGlobalTauri` is off.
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

The window opens one node at a time: this machine's, over its unix socket, or a node on another machine that the
person paired ("A remote node" below). The person decided (2026-12-01) that
the local desktop signs in with no pairing and no token: a request on the node's socket is the person, as a paired
device is (TASK-E63M builds the node's side). The socket is `<state base>/run/node.sock`, found by the rule `kodel`
uses for the state base (`KODEL_STATE_DIR`, an absolute path, else `~/.kodel`; a relative one is
`BAD_NODE_SOCKET`), so the app finds the node that `kodel daemon` runs for the same environment.
`KODEL_DESKTOP_NODE_SOCKET` names another socket (development, the tests). The Rust command `node_config` says
which socket, for the screens to show.

**The window reaches the node only through Rust.** The webview cannot open a unix socket, and its CSP allows only
IPC. `src-tauri/src/node/` speaks HTTP/1.1 over the socket (`hyper`'s client, a connection per request), and two
commands carry the window's calls:

- `node_fetch { method, path, headers, body, timeoutMs }` answers `{ status, headers, body }` as the node gave
  them (a 401 or a 404 is an answer, not an error), without `Set-Cookie`. 30 s by default, 120 s at most.
- `node_stream_open { path, headers, channel }` opens a stream (`GET /v1/events`, a run's `agent/events`) and
  answers `{ id, status, headers }` once the node sent the head; the body follows on the `tauri::ipc::Channel` as
  `chunk` messages (text, a character never cut in two), then one `end` or one `error`. Messages may come before
  the answer of `open`. `node_stream_close { id }` stops it and hangs up; closing one that is not open is no
  error. A window holds at most 32 streams. A page that starts loading in the window (a reload) ends the streams
  of the page before it with an `error` (`page_loaded` in `src/lib.rs`): their channels lead nowhere.

Both take only the paths of the node's route table for a device (`packages/cli/src/web/scope.ts`, `auth:
"device"`) and `GET /healthz`, each with its method, and a stream only as a stream: not the pairing, not `/mcp`,
not the page's files (`src-tauri/src/node/routes.rs`; a test reads `scope.ts` and fails when the two part). A path
outside it, or one that is not a plain request target (no leading `/`, a fragment, a space, `..` as a segment, a
`\` or an encoded `/` or `\` in a segment, which the node's URL parser would turn into another path), is
`NODE_PATH_REFUSED` and never reaches the node. Only `accept`, `content-type` and `last-event-id` are sent on; a
cookie and `Authorization` are dropped, whatever the window passes. The other errors: `NODE_UNREACHABLE` (nothing
listens on the socket), `NODE_TIMEOUT`, `NODE_BAD_ANSWER` (not HTTP, broken off, larger than 32 MiB),
`NODE_REQUEST_INVALID` (a body over 4 MiB, a header that is not one), `NODE_TOO_MANY_STREAMS`.

**The frontend** gives `@kodel-ai/node-client` the `fetch` of `src/node/ipc-fetch.ts` and the way in `{ kind:
"transport" }` (the `fetch` is the way in: no header, no cookie, streams read over that `fetch`). That `fetch`
sends a call asking for `text/event-stream` to `node_stream_open` and feeds the channel into the body of its
`Response`; every other call goes to `node_fetch`. The events themselves, `Last-Event-ID` and the reconnect stay
in `fetchEvents` of `node-client`, as for any client: Rust only carries bytes. Aborting a call, or cancelling a
stream's body, closes the stream in Rust, also when it is given up on while it opens.

Before it shows the node's screens, the window checks the node (`src/node/api.ts`). The frame of the workspace (the
left column with the node switch at its top, its sections and the foot, the middle) stands from the first moment and through every
state: while the node is not `ready`, the projects and sessions of the left column are muted rows of their shape, and
the middle shows the notice of the state:

| State | When | Shown |
|---|---|---|
| `connecting` | the check is under way | "Connecting…" |
| `unreachable` | nothing listens on the socket, or `GET /healthz` gets no answer within 3 s | "Kodel is not running", the socket, `kodel daemon run` and, where the app starts the node, "Start the node"; asked again every 3 s |
| `starting` | the app starts the node (below) | "Starting the Kodel node…" |
| `start_failed` | the start failed | why (kodel not found, the daemon exited with its first error line, it did not come up in time, a node runs that does not answer), "Try again"; asked again every 3 s, so a node that comes up later is found |
| `api_mismatch` | an answer without `Kodel-Api: 1`, or 404 `unknown_api_version` | which version it speaks and what to update |
| `error` | a 401 on `/v1/projects` (on this machine, a node that does not take its socket as the way in: older than TASK-E63M, "update kodel"; on a remote node, `not_paired`: the device was revoked there, "pair it again"), any other error of the node, or the shell's own refusal | its code and message |
| `ready` | `GET /v1/projects` answers | the shared `App` of `packages/ui`, under a bar with the version of kodel and the `kodel` command |

The version of the API (`Kodel-Api`, one constant in `@kodel-ai/node-client`: `NODE_API_VERSION`) stays `1` until the
first release, while the API itself changes without keeping the old one working: an app and a node of two releases
may both speak `1` and still not understand each other. So once a node is `ready` the window also reads its build
(`GET /v1/node`, `<version>+<commit>`) and compares its release with the kodel the app runs (`src/node/build.ts`). When
they differ, the node switch at the top of the left column says which side to update under the node's name
(`#node-build-flag`), and its menu says the whole of it (`#node-build-hint`): "This node runs kodel 0.1.0-beta.2, and
this app 0.1.0-beta.3", and which side to update (the older one; a release that is no semantic version is the node's to
update). The node opens all the same. Commits do not count: two builds of one release from source are the same.

From `ready` on the shared screens do the rest, as in the web UI: the projects, their runs, the inbox, the node's
stream. One client serves every project (`setProject`), and the `Platform` of `src/platform.ts` gives them system
notifications. The window holds one stream of the node: the one `App` opens. The shell watches it through the
client it hands `App` (`src/node/watch.ts`): a `node` event or the stream's failure makes the shell check the node
again, so a node that goes away shows "Kodel is not running" again. What waits on every node, for the tray, the
notifications and the node switch, the app counts itself ("Notifications and the tray" below).

### The first run

Where Kodel runs the tasks is the person's to say, once. `nodes.json` keeps it as `local`: `on` (this machine's node
is set up), `off` (only remote nodes), or no value until the person says. `nodes_list` settles what the machine says
by itself first (`src-tauri/src/commands/nodes_list.rs`): a node that answers on this machine's socket is `on` (the
person started it); with remote nodes paired and no answer, it is `on` when the app started this machine's node before
(its mark, `<state base>/desktop/node.pid`), else `off`. With nothing at all the window asks
(`src/node/onboarding.tsx`, "Where will Kodel run tasks?"): "On this computer" keeps `on` (`node_setup`) and starts the
node; "On a server" pairs a node that runs there and keeps `off`. A grey "On this computer" says why the app cannot
start a node here (no kodel in it, or `KODEL_DESKTOP_NODE_SOCKET` pointed it at another socket). While `local` is not
`on` the app does not start this machine's node, does not watch it in the background, and its row in the node switch
says "not set up · Set up". Forgetting the last remote node while `local` is `off` asks again.

### Starting the node

When the window opens, this machine's node is set up (`local: on`, "The first run" above) and nothing answers on the
socket, the app starts the node itself: `node_start` runs `kodel
daemon run` (`src-tauri/src/node/start.rs`) with the kodel of "Which kodel" above, and the window shows "Starting
the Kodel node…" until the node answers, then its projects. The app starts it on its own only once, when the window
opens; a node that goes away later (the person stopped it, say) is not started again behind their back: the window
offers "Start the node" instead.

- **Never a second node.** The app starts one only when nothing answers on the socket and the node's record
  (`<state base>/daemon/<uid>.json`, `docs/daemon.md`) names no live process; a record whose process is alive means
  a node is there (it may still be starting), so the app waits for it and starts nothing. `kodel daemon` itself
  refuses (78) while another node of the state base runs, and one start at a time runs in the app (a reload while
  it waits waits for the same start). The app checks only that the recorded pid is alive, not the process's
  identity as `kodel daemon` does: a pid a dead node left and another process took since shows as "a node runs
  that does not answer", with the pid; `kodel daemon status` tells, and `kodel daemon run` takes such a record over.
- **It outlives the window.** The node is a process of its own (its own process group, stdin from `/dev/null`, the
  folder `/`); the app waits for it on a thread only to reap it if it exits while the app runs. Closing or quitting
  the app leaves it running. It is started with `KODEL_STATE_DIR` set to the state base the app watches. A kodel the
  AppImage carries is started as `<image> --kodel daemon run`, so the image stays mounted while the node runs.
- **Its output** goes to `<state base>/desktop/node.log` (kept across starts) and `node.err` (this start's errors), in
  a folder only the user reads.
- **What the window is told**: `{ outcome: "started" | "running", pid, log }`, or one of `KODEL_NOT_FOUND`,
  `NODE_START_FAILED` (the daemon exited before it answered: its exit code and the first line of its errors, such as
  `kodel daemon is already running` or a registry it refuses), `NODE_START_TIMEOUT` (no answer within 20 s; it is left
  running, and the message says so with its pid and log), `NODE_NOT_ANSWERING` (the record names a live node that does
  not answer on the socket), `NODE_START_UNAVAILABLE`.
- **The app marks the node it started**: `<state base>/desktop/node.pid` holds its pid. A node counts as the app's
  while the node's record names that same live process; an update restarts only such a node ("Releases and
  updates" below), never one the person runs by hand or as a service.
- **Not for a socket the app was pointed at**: with `KODEL_DESKTOP_NODE_SOCKET` set the app starts nothing there
  (`node_config` answers `canStart: false`, `node_start` is `NODE_START_UNAVAILABLE`). Nor does the smoke check
  (`--smoke`), which runs in the environment of whoever builds.

The node gets the app's environment. An app opened from the Finder or the dock has the short `PATH` of the desktop
session (`/usr/bin:/bin:/usr/sbin:/sbin` on macOS), so the engines a project starts (`claude`, `git`, ...) may not be
found there: `kodel daemon status` then says `starts are blocked: …` for that project, and the window still works.
A node run as a service (`docs/daemon.md`) is the way to give it the environment of your choice; the app finds it
like any other. Until TASK-E63M a real `kodel daemon` does not listen on the socket: the app starts it, waits 20 s,
and says it did not come up (and, opened again, that a node runs and does not answer).

**Accepted risk** (the person's decision of 2026-12-01; the node states it in `docs/daemon.md` with TASK-E63M): any
process of this OS user, an agent with a shell included, can reach the node's socket and gets the person's rights
there: approve a gate, cancel a run, start a task, write to an agent. The desktop adds nothing to that and takes
nothing from it: it is one more client of the socket. What it keeps closed is the window: a page in the window has
no way to the node but the allow-list above, and there is no token it could leak.

### A remote node

A node on another machine (`kodel daemon run` on a server) is reached over HTTPS, at the address the person gives,
as a **paired device**: "Add a node…" in the menu of the node switch (the top of the left column) asks for the address and a pairing code that `kodel
web pair` shows on that machine (it works once, for five minutes). A pairing code rather than a token of `kodel web
token add`: those tokens are the MCP endpoint's, with a manager's (an agent's) rights, and the node refuses them on
the paths for a person by design; a pairing makes a device, a person, which `kodel web devices` lists there and
`kodel web revoke <id>` unpairs at once. Rust redeems the code (`POST /v1/pair`, from the node's own origin, as the
node asks of a write) and reads the device's credential from the cookie the node sets; the node takes that
credential as `Authorization: Bearer` on every path for a person (`docs/web.md`).

**The window never holds the credential.** `node_pair { address, code, name? }` keeps it in the keychain of the
system (`src-tauri/src/secrets.rs`: the Keychain on macOS, the Secret Service on Linux; where Linux has no Secret
Service, a file `secrets.json` of mode 0600 in the app's data folder), under the item `ai.kodel.desktop` /
`node:<id>`; no command hands it to the window. The list of nodes is `nodes.json` in the app's data folder (`~/Library/
Application Support/ai.kodel.desktop`, `~/.local/share/ai.kodel.desktop`; `KODEL_DESKTOP_DATA_DIR` names another):
each node's id, name, address, the id of the app's device there, and which node is open; no secret. `node_fetch`
and `node_stream_open` take the node's id (`node`; none or `local` is this machine's), and Rust adds `Authorization:
Bearer <credential>` to the call: the window's own `Authorization` and cookie are dropped there as on the socket.
`nodes_list` lists the nodes (this machine's first), the open one and the first run's `setup`, `node_select { id }`
opens another (kept for the next start), `node_setup { local }` keeps whether this machine's node is set up ("The
first run" above), `node_forget { id }` removes a remote one and its credential; the device stays paired on that node
until a person there runs `kodel web revoke <device>`, which the window names.

- **The address**: `https://host[:port]`, with nothing after the host. Plain `http://` only for a host of a local
  network: a loopback, private, link-local or carrier-grade NAT address (Tailscale's `100.64.0.0/10`), a name of
  one label (`nas`) or under `.local`, `.lan`, `.home.arpa` or `.internal`; anywhere else it is `BAD_NODE_ADDRESS`,
  since the credential crosses the network with every call. A node on the open internet goes behind a TLS proxy
  (`kodel daemon run --url https://...`, `docs/web.md`), or is reached over Tailscale.
- **TLS** is `reqwest` with rustls and the system's trust store (`rustls-platform-verifier`), so a certificate the
  system trusts (a company CA, Tailscale's) is trusted here; the crypto is `ring`. No redirect is followed: the
  credential never goes to another host.
- **The same allow-list**, the person's commands included (`ADMIN_ROUTES` of `scope.ts`: a folder's check, a clone,
  adding a project and its settings, and a project's plugins): a paired device has the rights of the node's socket
  (TASK-PSBC), so "Add project" on a remote node opens a folder or clones a repository on that machine, with a token
  for a private one, and its folder field takes a path typed in (the folder chooser shows this computer's folders).
  The node's settings make a pairing code for another device (`POST /v1/pair/code`) and manage its MCP access (the
  switch of `/v1/node/mcp` and the tokens of MCP clients, `docs/web.md`). The answers, the streams and the errors are those of the socket; a 401 is
  passed through, and the window then says the device was revoked there. The errors of its own: `BAD_NODE_ADDRESS`,
  `NODE_PAIR_REFUSED` (a wrong, used or old code, or too many tries: the node's words), `NODE_UNKNOWN` (no node of
  that id), `NODE_NOT_PAIRED` (the keychain has no credential for it any more: pair it again), `NODES_STORE_FAILED`
  (`nodes.json` unreadable), and the keychain's `SECRET_STORE_LOCKED`, `SECRET_STORE_DENIED`,
  `SECRET_STORE_UNAVAILABLE` and `SECRET_STORE_FAILED`.
- **The window** shows the open node at the top of the left column, above its projects: its name, its state in a word
  and what waits on every node; its menu lists the nodes with where each is, its state and what waits on it, their
  settings, and "Add a node…" (`src/node/menu.ts` gives the shared workspace the nodes as data, `Platform.nodes`;
  `packages/ui/src/node-switch-top.tsx` draws them, and the web page of a node draws its one node with the same
  switch). The switch stays through every notice of a node that is not there, so the person can always go back to
  this machine's. A node that is not open is not asked: its state is known only once its stream in the background
  has said what waits. A remote node is never started by the app: when it does not answer
  the window says so with its address and asks again every 3 s. Switching nodes keeps the frame of the workspace
  (the left column, its width and folded groups, the middle): only what the node fills in is drawn afresh on a client
  of the other node, its windows are closed, and while it is checked the middle shows its notice. The nodes that are not open are still watched (a stream of each): what waits on them is counted in
the tray and told in notifications ("Notifications and the tray" below).
- **Development and the tests** keep the secrets in the file with `KODEL_DESKTOP_SECRET_STORE=file` (an unsigned
  development build is asked by the macOS Keychain again after each build); the end-to-end tests set it and a data
  folder of their own, so they never touch the person's list or keychain.

To connect to a node on a server:

```bash
# on the server, once: the node on an address this computer reaches (here Tailscale's; or behind a TLS proxy)
kodel daemon run --host 100.101.102.103 --port 4317
# on the server, each time a device is added: a code for five minutes
kodel web pair
```

then, in the app, "Add a node…" with `http://100.101.102.103:4317` (or the `https://` address of the proxy)
and the code. `kodel web devices` on the server lists the app as a device; `kodel web revoke <id>` unpairs it.
`docs/daemon.md`, "On a server", walks through the whole setup of such a server: the engines and git, the systemd unit
`kodel daemon unit` prints, and `kodel daemon check`.

**Node readiness.** The settings of a node (its gear in the node switch, `#/readiness`,
`packages/ui/src/readiness.tsx`) show whether the open node can run tasks on its own: its machine (git), its engines
(installed, signed in), and for each project whether git reaches `origin`, whether the folder the agents work in is
trusted, and whether the node can start an agent there. One compact row a thing, a dot for its state (green holds, red is a problem, amber is not
known, grey is not set up and not needed) and under it what to do on the node's machine. It reads
`GET /v1/node/readiness`, which is not a local-only call: a remote node answers it to the paired app (`routes.rs`
allows it on both), and it is the same check as `kodel daemon check` there. "Check again" asks anew; the node keeps
an answer ten seconds. A node of an older build answers 404, and the screen says to update kodel there.

### Installing a node over SSH

"Add a node…" (the node switch, the first run, a new window) offers to install a node on a Linux server with systemd,
over SSH (`src/node/ssh-wizard.tsx`, `src-tauri/src/node/ssh.rs`, `src-tauri/src/commands/ssh.rs`). Three steps:

1. **The server**: an alias of `~/.ssh/config` (the app reads only its `Host` names, for suggestions in a list of
   its own under the field) or
   `user@host[:port]`. `ssh_probe` signs in with the person's own `/usr/bin/ssh`, keys and agent, and reads what the
   server has (system, user, systemd `--user`, linger, whether the user's groups let them use sudo, Node, git, kodel, a
   running node; the probe never runs sudo, which may report a user it does not let in). When it does not get in it
   says why and what to do, without a password ever passing through the app: no key here (`ssh-keygen`), a key not
   in the agent (`ssh-add`, which the batch mode cannot ask a passphrase for), a key the server does not know
   (`ssh-copy-id`: the person types the server's password once, in Terminal), a server that takes no key, an unknown
   or changed host key, a name that neither the config nor the network knows (with the alias one or two letters
   away, if there is one, to take instead), a known name where nothing answers. A fix is copied, or opened in Terminal on macOS (`ssh_open_terminal`: a
   `.command` file of the app's own, in a 0700 folder, written from one of four constants and the checked server).
   An unknown host key is read the way `ssh` reads it (its config, its jumps) into a file of the app's own;
   `ssh_trust_host` shows its fingerprint in a dialog of the app (not of the page) and, on the person's yes, adds that
   line to their `known_hosts` (hashed where their config hashes it). A changed key is not touched.
2. **How the app reaches the node**: through SSH (the default: "A node reached through SSH" below), or at an address
   of a private network the node listens at (a Tailscale or WireGuard address, a LAN), which the app pairs with; with
   a warning to protect that channel. Whether the node updates itself from the app's channel, and whether the app may
   use sudo to turn linger on (on by default, not asked where linger is already on): linger keeps the user's systemd
   running with no session, so the node runs while the person is logged out and starts after a reboot.
3. **The installation** (`node_install`), after the person said yes in a dialog of the app: one program of the app
   (`INSTALL_SCRIPT`), run with `sh -s` over SSH, whose only inputs are variables of checked values. It installs Node
   in `~/.kodel-node` when the server has none from 22.19 on (the tarball of nodejs.org, checked against the hash in
   the app's `kodel-bundle.json`; never in the state base `~/.kodel`, which the agents' sandbox closes), kodel with npm
   into `~/.kodel-npm` (the app's own version; a development build of the app installs the newest `alpha`), a
   `systemd --user` unit from `kodel daemon unit` run in the person's login environment (so the unit's `PATH` finds
   their engines and git), linger (below), then waits for `kodel daemon status --json`.
   At an address, the node issues a pairing code over its own socket on the server (`POST /v1/pair/code`, as the
   person's device); the app reads it from the program's output, never shows it, and pairs as with "Connect a running
   node". Through SSH there is nothing to pair: the app keeps the node's socket path. Each step
   checks first whether it is done, so "Try again" goes through what is; Stop ends the `ssh` and leaves what was done.

**Linger.** The installer tries `loginctl enable-linger` as the user (polkit lets some servers do it), then, only when
the person let the app use sudo, `sudo -n loginctl enable-linger`: `-n` never asks, so a password never goes in. Where
linger stays off the step warns with why (`off`: sudo not allowed; `no_sudo`; `password`: sudo wants one), the node is
kept and the wizard stays to say that it stops when the person logs out and does not start after a reboot, with the
command (`ssh -t <server> 'sudo loginctl enable-linger "$(id -un)"'`) to copy or open in Terminal, where the person
types sudo's password, and "Check again", which reads linger anew. No cron or other autostart is set up instead.

Every call of `ssh` is in batch mode (nothing asked), checks the host key strictly, forwards no agent, no X11 and no
local command, asks no terminal, shares no connection of the person's (`ControlMaster=no`, `ControlPath=none`) and
clears their forwardings; options come before `--` and the host. A server is letters, digits, `.`, `_` and `-`
(user and host), and a port; anything else is refused before `ssh` runs.

**Tested against real servers.** `apps/desktop/scripts/ssh-e2e.sh` starts Ubuntu 24.04, Debian 12 and Fedora 41 in
containers (`apps/desktop/e2e-ssh/`) with systemd as PID 1, sshd and a user with no password (sshd takes it as the
`none` method, so no key is made), kodel installed beforehand from the checkout's packed CLI, and Node too old or
missing; `src-tauri/tests/ssh_e2e.rs` then probes each, runs the installer as the app does through SSH (Node
downloaded and checked, the unit, the service), reaches the node through the app's forward, runs the installer again
at an address and pairs with the node's code. Linger is covered both ways: the first run has sudo not allowed and
must warn `off`; the second allows it, and Ubuntu (sudo with no password) turns linger on, Debian (sudo wants a
password) warns `password`, Fedora (no sudo) warns `no_sudo`. Then, with no session left, the node must still answer
where linger is on and be gone where it is off. `ssh` runs there with a config of the test's own
(`KODEL_DESKTOP_SSH_CONFIG`, `-F`: `ssh` reads the person's files from their account's home, not from `$HOME`), so
nothing of the person's `~/.ssh` is read or written. The desktop job of CI runs it on Linux; `KODEL_REQUIRE_SSH=1` makes a skip fail.
`STAND=<folder> apps/desktop/scripts/ssh-e2e.sh` starts the same servers as a stand to try the wizard by hand
(`kodel-stand-<distro>`, left running) and writes `<folder>/start-app.sh`, which starts the app from the checkout with
the stand's ssh config and a data folder and state base of its own.

### A node reached through SSH

A node installed with "Through SSH" (the wizard above) listens only on its server, on its own socket and 127.0.0.1.
The app keeps it in `nodes.json` with its server and the node's socket there (`ssh`, no credential, nothing in the
keychain), shows it as `ssh` in the node switch, and reaches it through a forward of its own
(`src-tauri/src/node/ssh_tunnel.rs`): `ssh -N -L <local>:<remote> -- <server>`, with the options of every call (batch
mode, strict host key, nothing shared: no `ControlMaster`, so the forward never outlives the app on a connection of
the person's) but `ClearAllForwardings`, and with `ExitOnForwardFailure`, `StreamLocalBindUnlink` and a keep-alive
every 15 s. The local socket is `<temp>/kodel-desktop-<uid>/s/<8 hex of the node's id>/node.sock` (short: macOS holds
104 bytes; folders 0700). The remote one is the path `kodel daemon status --json` named, checked to be a plain absolute
path (`ssh` expands nothing in it then). The app talks to the local socket as to this machine's node: the same client,
the same allow-list of routes, the same streams and voice; a forwarded port of a workspace goes through the same
upgrade over it. The forward starts at the first call (the app's watch makes one at its start), is started again
after it ended, and stops when the node is forgotten or the app quits. When it cannot start, the window says why in
words ("SSH: the server refused your key", "the server's host key has changed", "the server does not allow forwarding
a socket", nothing answering), as for a node that does not answer. What it means for the server is an accepted risk
(`docs/daemon.md`, "Accepted risks").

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

A release build signs these binaries on macOS when the Apple secrets are there ("Releases and updates" below);
any other build leaves them as they come: Node's binary keeps the signature of the Node project.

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

## Windows

Each window shows one node (`src-tauri/src/node/windows.rs`). The main window (`main`) opens first; File → New Window
(⌘N, macOS) and "New window" in the tray's menu open another (`node-<n>`), which asks which node to show
(`src/node/choose.tsx`); ⇧-click on a node in the node switch opens that node in a window of its own
(`window_open { id }`). One window per node: a node another window shows is marked "open in a window", and choosing it
(in the switch, in the new window's list, or with `window_open`) brings that window forward rather than opening it
twice; a new window that was opened for it closes then. A window is titled after its node ("Kodel — kodel-box"), from
Rust. `nodes_list`, `node_select`, `node_pair`, `node_setup` and `node_forget` act for the window that calls them: a
window's node, the nodes others show (`openElsewhere`), a node paired there opens there. A forgotten node leaves the
windows that showed it asking which node to open (the main one opens this machine's).

The windows other than the main one, with their nodes, and where every window lies, are kept in `nodes.json`
(`windows`, `main_bounds`) and opened again at the next start; a window whose place is on no screen any more opens
where the system puts it. Each window has its own streams of a node (at most 32), its own voice and its own
channels: a new page in it, or the window closing, ends them; a window other than the main one closes for good (the
main one hides to the tray, below). The capability grants `main` and `node-*` the same commands, and nothing to any
other window. There is no Dock menu: Tauri 2.12 has no API for it.

## Notifications and the tray

The desktop tells the person when something waits for them (a gate, a pause) or a run failed, on any node it is
paired with, this machine's or a remote one, even while its window is hidden: the factory on a server works with
the window closed, and the person learns of it from the system's notifications and the tray. The app watches its nodes
itself, in Rust (`src-tauri/src/node/watch.rs`), whatever windows are open:

- **Which nodes**: every remote node of `nodes_list`, and this machine's when it is set up ("The first run"): one
  stream of `/v1/events` per node, opened when the app starts or the node is paired or set up, and stopped when it is
  forgotten. A stream that ends or breaks off (a remote node that went offline, a laptop that slept) is opened again
  after a pause (3 s, doubling up to 30 s), from the last event it read (`Last-Event-ID`). A window's own screens keep
  their own stream of the node they show.
- **What is told**: the watch reads the `runs` events of those streams and tells, once, each new thing that waits for
  the person at a gate (`need: approve`) or a pause (`paused`), and each run that failed, while the app runs: "Waits for your decision: <run>", "Paused: <run>" or "Failed: <run>", with the project and
  the step (and, for a failure, the engine's reason when it says more than the step). A running run whose background
  agent ended outside a wait (`agentExited`) is told the same way, once for each end: "Agent exited (1): <run>", with
  the last error line of the agent's log. A wait is the run, what it waits
  for and since when, so the next gate of the same run is told again and the same wait sent again (a reconnect, a
  reload of the node) is not; a failure is the run and when it ended, so a run resumed and failing again is told
  again. The first snapshot of each project of each node after the app starts (or after a node is paired) is only
  taken in: what already waited or had failed then is shown in the window and the tray, not notified. The memory is
  per node, since two nodes may each have a project of the same id. Other waits (a hand edit, a change of the
  pipeline) are not notified yet.
- **What the tray counts**: what waits in every project of every node (a gate, a pause, a run whose agent ended
  outside a wait: `waitsForPerson` of `@kodel-ai/node-client`). A node's count is dropped while its stream is
  down and counted again from its first event.
- **`nodes_watch_listen(channel)`**: each window hears, at once and on every change, what waits on each node and
  whether its stream is up (the node switch shows it), and a word when the list of nodes changed in another window (it
  reads `nodes_list` again).
- **A click on a notification** brings back the window that shows the run's node (shown, not minimized, focused), or
  the main window when none does, and opens the run: the window's address becomes `#/run/<run>` and, in the main
  window, the run's node is opened.
  The system is handed only a number (the plugin's notification id); Rust keeps which node and run each of the last
  256 notifications was about and maps the click back. A click while no page listens (a page that is loading) is
  handed to the page as soon as it does.
- **`notify(title, body, target?)`**: a system notification, through the `tauri-plugin-notification` crate called
  from Rust. The window is granted no permission of the plugin: its narrowest one, `allow-notify`, takes every option
  of a notification (an icon path, a sound, actions) unchecked. The app's own command takes two strings and,
  optionally, the run a click opens (`{ node, run }`), and refuses, with `NOTIFY_INVALID`, an empty title, a title
  over 120 or a body over 1000 characters, any control character (a line break is allowed in the body), and a node
  or a run that is empty, over 256 characters or has a control character. `src/platform.ts` cleans and cuts what it
  sends to those limits, so text from a node never makes it refuse; a failure is logged, never shown. The screens'
  own `Platform.notify` sends no target: they do not know which node they show.
- **`notify_listen(channel)`**: the channel on which a window is handed the `{ node, run }` of a clicked
  notification; in each window, the page that called it last is told.
- **The tray** says how many things wait: its tooltip, and its title (the text beside the icon, `99+` above 99) when
  it is not 0.

How a click is reported depends on the system: on macOS every notification is watched by a thread of its own until it
is clicked or dismissed (`mac-notification-sys`); on Linux the notification offers the server's `default` action,
which is how a click on it is reported there (a server that does not report it only shows the notification); on
Windows a click is reported only while the toast is on screen, not from the Action Center. A notification shown
before the app's setup registered the click handler reports nothing.

The app's watch goes on while the windows are hidden; it stops when the app quits
(Quit in the tray menu, or closing the window where there is no tray: below). The node itself keeps working, and
what waited meanwhile is in the window and the tray when the app starts again, without a notification.

The tray icon has a menu: open the window, a new window ("Windows" below), quit. Where the icon is shown, closing the main window does not quit the app:

| | Closing the window | Bringing it back |
|---|---|---|
| macOS | hides it; the icon stays in the menu bar and the Dock | the tray menu, or a click on the Dock icon |
| Linux with a tray host (KDE, most panels, GNOME with the AppIndicator extension) | hides it | the tray menu (a click on the icon itself is not reported by AppIndicator) |
| Linux without one (plain GNOME) | quits the app: a hidden window could not be reached again, and with no tray there is no Quit to choose (the node keeps running) | open the app again |

On Linux the icon is an AppIndicator (libayatana-appindicator, loaded at run time); whether a tray host is running
is asked on D-Bus (the owner of `org.kde.StatusNotifierWatcher`) each time the window is closed. The library
is required: the app does not start without it (`libappindicator` panics when it cannot load it). The `.deb`
depends on it and the AppImage carries it.

**Permission.** macOS asks the person once whether the app may notify. On desktop the plugin cannot ask or read
that answer (it always reports "granted"): a refused notification is dropped by the system without an error.
So a notification is only a hint: the tray and the window show what waits whatever the person answered. A debug
build notifies as Terminal (it has no bundle of its own); a bundle notifies as `ai.kodel.desktop`.

The screens' `Platform` (`packages/ui`) is `DESKTOP_PLATFORM` from `src/platform.ts`: `notify` sends through the
command above (with no target: a click on it only brings the window back), `pickFolder` through `pick_folder` (below), and
`openInTerminal` is not offered yet, so the screens show no control for it.

**Web links.** The webview opens no window of its own: a link with `target="_blank"` and `window.open` do nothing
there, and a plain link to another site would replace the app. The shared screens keep writing ordinary links (the
web UI opens them as a browser does), and the shell sends them to the person's browser (`src/external-links.ts`,
installed by `src/main.tsx`): a click listener in the capture phase on the whole document takes a click on an
`<a href>` that opens a new window or goes to another origin, when the address is `https:` or `http:`, and
`window.open` of such an address is replaced the same way. Links within the app (`#/run/…`) stay in it. Done once in
the shell rather than as a `Platform` call, so every link of every screen (Markdown in a feed included) is covered
without a screen knowing it runs in the app.

- **`forward_tunnel(id, project, forward)`**: the port of this machine's loopback that leads to a forwarded port of a
  workspace on the remote node `id`, through the node's tunnel route with the device's credential
  (`src/node/tunnel.rs`, `docs/workspaces.md`, "Ports"). Ids are checked before a path is made of them.
- **`voice_open(path, channel)`, `voice_send(id, text | audio)`, `voice_close(id)`**: the voice of a manager
  conversation (`docs/voice.md`, "In the desktop app"). Rust opens the node's WebSocket on `/v1/voice` or
  `/v1/managers/{manager}/voice` only, over the socket or with the remote node's credential, and carries it: the node's
  messages come on the channel (text, base64 speech, one `closed` last), the window's go with `send` (at most 256 KiB).
  Two voices at most; a page that loads again ends them (`src/node/voice.rs`, `src/node/voice-socket.ts`).
- **`open_external(url)`**: opens the address in the default browser through the system's own opener, given the
  address as one argument with no shell (`/usr/bin/open` on macOS, `xdg-open` on Linux, `rundll32
  url.dll,FileProtocolHandler` on Windows). It opens only an `https:` or `http:` address with a host and no user name
  or password, at most 8 KiB, parsed with the `url` crate (`tauri::Url`); anything else (`file:`, a custom scheme, no
  host) is `OPEN_INVALID`, and an opener that cannot start or fails within five seconds is `OPEN_FAILED`. No
  dependency is added (not `tauri-plugin-opener`, whose window permissions this command does not need).

## Adding a project

The window adds a project from the project menu (`+ Add project`, `#/onboarding`), and on a node with none yet in
place of the board: open a folder of this machine, or clone a repository into one (`packages/ui/src/add-project.tsx`).
The node does the work with its local-only calls (`docs/web.md`, "Projects of this machine"): check, clone, add; the
window's allow-list (`src-tauri/src/node/routes.rs`) takes those three in. A clone may take two minutes, longer than
the 30 seconds a call is given by default: the client asks for 120 (the most `node_fetch` waits) with the request
header `x-kodel-wait-ms`, which `src/node/ipc-fetch.ts` turns into the call's `timeoutMs` and does not send on.

- **`pick_folder(title)`**: the system's folder chooser, through the `tauri-plugin-dialog` crate called from Rust.
  As with notifications, the window is granted no permission of the plugin (its `open` takes every option
  unchecked); the app's command takes a title (`PICK_INVALID` for an empty one, one over 120 characters or one with
  a control character) and answers `{ path }`, `null` when the person cancelled. The web UI has no chooser: there
  the folder is typed in.

**A click on a notification** does nothing yet. The plugin (2.8.1) does report a click on desktop (`on_action`, the
action `tap`), but opening a run of a given project from outside needs an entry of the shared `App` that it does not
have (it opens a run of the project it shows, by `#/run/<id>`).

### Dependencies

- `tauri-plugin-notification` 2.8.1 (Apache-2.0 OR MIT), the official plugin: `notify-rust` (MIT OR Apache-2.0),
  on macOS `mac-notification-sys`, on Linux `zbus` 5 (MIT, D-Bus in pure Rust). `notify-rust` is held at 4.18 in
  `Cargo.lock`: 4.19 moved to `zbus` 6, a second copy of the D-Bus stack.
- `zbus` 5 on Linux, named directly for the tray host check; already in the tree through the plugin.
- `tauri-plugin-dialog` 2.8.4 (Apache-2.0 OR MIT), the official plugin, for the folder chooser: `rfd` 0.17 (MIT, the
  native dialogs: AppKit on macOS, GTK 3 on Linux, already linked by tauri) and `tauri-plugin-fs` (Apache-2.0 OR MIT), which
  it depends on. 2.9 needs Rust 1.94; it stays on the tauri 2.12 line the e2e plugin holds.
- The `tray-icon` feature of `tauri` (`tray-icon`, `libappindicator`: MIT OR Apache-2.0). It needs
  `libayatana-appindicator3` on Linux at run time and its headers to build.
- `libc` (MIT OR Apache-2.0, already in the tree through tokio): the user's id names the node's record, and signal 0
  asks whether the process it names lives (`src/node/start.rs`).
- For the node's socket: `hyper` 1 (features `client`, `http1`), `hyper-util` (feature `tokio`, for `TokioIo`)
  and `http-body-util`, all MIT, the same versions the e2e build already linked through its WebDriver plugin. A
  maintained HTTP/1.1 parser and chunked bodies (the node's streams are chunked) rather than a client of our own;
  no TLS, no pool, no HTTP/2. `tokio` gains `net` and `rt` (it is in the tree through tauri).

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
| Rust unit | parsing, finding `kodel` (the bundled one too), the runner, the node's socket by the state base, the allow-list of its paths (pinned to `scope.ts`), the headers sent on, text cut between chunks, the checks of `notify`, the tray's text and close action, the `kodel` command: missing, ours, another copy of the app, a dangling link, someone else's, a folder, the AppImage script, an unwritable folder; the node's record (its file, a live or a gone process, a broken one), the mark of the node the app started and its graceful stop, how an update installs (`src/update.rs`: by the kind of bundle, the release page from a version only), the logs of a node the app starts and the first line of its errors, how it is started (through the AppImage) (`#[cfg(test)]` in `src/`) | `bun run test:rust` |
| Rust integration | each command through the real IPC path and the real capabilities, on the mock runtime, with fake `kodel` programs (`src-tauri/tests/fixtures`): success, bad output, failure, timeout, missing, a window without the grant; the `kodel` command installed into a temporary folder, a conflict and `replace`, a build without a bundled kodel (`tests/cli_command.rs`); `notify` with good and bad arguments, `window_open` (one window per node, a new window that asks which), and the plugin's own API refused (notifications are recorded, not shown: `Notifications::record`); the node's commands against a fake node on a real unix socket in a temporary folder (`tests/node.rs`): a call and its answer, a write with its body, 401 and 404 passed through, `Set-Cookie`, a cookie and `Authorization` never passed on, refused paths that never reach the node, no socket, a node that hangs, a stream through the channel (a character cut between chunks), closing it hangs up on the node, an event forwarded whole with no write after it (WebKitGTK's own `fetch` held it back), a new page ends the old page's streams with an error, a window without the grant; `update_check` and `update_install` in a build with no updater (no update, `UPDATE_UNAVAILABLE`, a window without the grant; `tests/commands.rs`); `node_start` with the fake `kodel` of `test/fake-kodel.ts` (`tests/fixtures/kodel-daemon`, run with Bun) in a state base of its own (`tests/node_start.rs`): no node, so it starts one that answers and outlives the app, and is not started again; a node that comes up slowly; two starts at once start one; a daemon that exits (its code and first error line), one that never answers (given up on, left running, then not started again); a live node in the record is not started again, a dead one's record does not stop a start; no kodel; a socket the app was pointed at; a window without the grant | `bun run test:rust` (opens unix sockets: outside a sandbox that forbids it; `node_start.rs` needs `bun`) |
| Rust, remote nodes | the address rules, the credential read from the pairing's cookie, the keychain's errors and the file store (0600, the fallback where no Secret Service runs), `nodes.json` (no secret in it, the same node paired again, choosing and forgetting, a lost secret) (`#[cfg(test)]` in `src/node/remote.rs`, `remotes.rs`, `secrets.rs`); through the real IPC path against a fake remote node on a loopback TCP port (`tests/remote.rs`): the pairing (a wrong code, a bad address, nothing listening), a call and a stream with the credential that no answer to the window carries, a refused path that never reaches it, a revoked device's 401 passed through, choosing, forgetting, an unknown node | `bun run test:rust` (binds a loopback port) |
| TypeScript unit | `bridge.ts` and `platform.ts` against `mockIPC` from `@tauri-apps/api/mocks`; the IPC `fetch` against `mockIPC` (a call, a refusal of the node, the shell's errors, aborts, a stream fed from the channel, its close, and `node-client` reading the node's stream over it with `Last-Event-ID`; a remote node's id on its calls and streams); the check of a remote node and its pairing against the fake node on a loopback port (`node-remote.test.ts`); the words of a failed pairing (`node-picker.test.ts`); the node switch's rows (`node-menu.test.ts`); the check of the node against the fake node on a unix socket (`test/fake-node.ts`); the shell's watch of the stream (`node-watch.test.ts`); what new wait is notified (`node-notes.test.ts`); the `kodel` command line; the pure parts of `prepare-kodel.ts` (targets, the pinned hashes, the `bun.lock` integrity, the Mach-O files it signs and how); the update line (`update.test.ts`: what a check shows, the progress, the schedule); `scripts/release.ts` (`release.test.ts`: version and channel, the release configuration, `latest.json`) | `bun run test` (also part of `bun test` at the root) |
| End-to-end | the real window driven by WebdriverIO: it loads, shows the version from the Rust command, asks about the `kodel` command, refuses a call it was not granted, sets the tray's count, refuses a bad notification and the plugin's API; against the fake node on a unix socket: its projects and runs in the shared screens, the screens kept current by its stream, offline and live again, and every state of the node; a remote node (the second fake node, on a loopback port) paired with a wrong code and then the right one, its projects and board, a task's pipeline, a session on a task and a manager session there, switching to this machine's node and back, the choice kept across a reload, a device revoked there and a node not answering, and forgetting it (`remote.e2e.ts`); a new gate on the fake node told once as a notification, and not what waited when the window opened; with no node, the app starting it ("Starting the Kodel node…", then the projects; `kodel daemon run` started once) | see below |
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
`kodel-ok`, so the window shows a known version, and start the fake `/v1` node of `test/fake-node.ts` on a unix
socket in a temporary folder (`KODEL_DESKTOP_NODE_SOCKET`). The fake node implements the routes and the stream the
screens use and the `Kodel-Api` header, and a test handle (`POST /__test` on the same socket) that the specs use to
switch it off, to another API version, to no header, or to a node that refuses its socket (401), and to change its
projects and runs. A second fake node also listens on a loopback TCP port as a node on another machine (a pairing
code, its credential as `Authorization: Bearer`, `revoked` through its test handle); the app keeps its list of nodes
in a temporary data folder (`KODEL_DESKTOP_DATA_DIR`) and the secrets in a file there (`KODEL_DESKTOP_SECRET_STORE=file`),
in both configurations. An e2e build with `KODEL_DESKTOP_E2E_NOTIFY_LOG` set writes each notification to that file as a
JSON line (`title`, `body` and the `target` a click opens) instead of showing it, so a spec reads what was sent; the variable does nothing in a release build. `bun run
test` then runs a second configuration, `wdio.start.conf.ts`: no socket is named, `KODEL_STATE_DIR` is a temporary
folder and `kodel` is the fake of `test/fake-kodel.ts`, which serves the fake node on that state base's socket once
the spec lets it; the configuration stops that node at the end. The e2e tools are installed apart from the workspace (their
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

## Releases and updates

One release carries the `kodel` CLI and the desktop app under one version: `.github/workflows/release.yml`. Every
release is started by hand: on the person's Mac (`apps/desktop/scripts/release-local.ts`, "A release from this machine"
below), or in Actions → release → Run workflow with the channel, the version (none for an alpha) and `dry_run`. Nothing
is built on a push: GitHub's macOS runners kept builds waiting.

| channel | version | made | npm dist-tag | GitHub release |
|---|---|---|---|---|
| `alpha` | `<package.json's x.y.z>-alpha.<n>`, `0.1.0-alpha.212`: one past every alpha of that x.y.z already tagged or on npm | by hand, from `alpha` | `alpha` | a prerelease |
| `beta` | a prerelease, `0.1.0-beta.2` | by hand, from `main` | `beta` | a prerelease |
| `stable` | a stable one, `0.1.0` | by hand, from `main` | `latest` | a release |

The way through them: a task's branch lands in `main-scenario`, where the agents' work comes together and nothing is
built; the person brings `main-scenario` into `alpha` when they want a build (`git push origin
origin/main-scenario:alpha`) and makes an alpha of it; the whole test suite runs from time to time and
before the work goes into `main`; a release is made from `main`. An alpha build
runs no more tests than its pull request had (typecheck and lint, not `bun test`), builds only Apple silicon and Linux
x86_64. Its number only grows, so the alpha channel always moves on; the
alpha channel takes only alpha builds, since a beta of the same version would count as newer than every alpha of it.
Alpha builds pile up as prereleases with their tags: delete the old ones by hand from time to time.

Its jobs: `plan` (the version, the channel and the platforms: from the inputs, and for an alpha from package.json and the
next free alpha number, checked against the channel); `check` (the tag not taken yet, typecheck, lint, and for a release the
tests); `desktop` on `macos-15` (Apple silicon), `macos-15-intel` (not for an alpha) and `ubuntu-22.04` (the oldest
glibc we build on), each with the version
set in `packages/cli` and `apps/desktop`, `bun run build` with the release configuration, the smoke check and, when
signed, a check of the signature, the entitlements and the notarization; `assemble` (the notes, `latest.json`,
`SHA256SUMS`, kept as the artifact `release-<version>`). A **dry run** stops there and publishes nothing; download that
artifact to try what would be released. A real run goes on: `npm` publishes the CLI (trusted publishing, as before),
then `github` creates the tag `v<version>` and its release with the assets, and moves the update channel on.

The assets: `Kodel_<v>_aarch64.dmg`, `Kodel_<v>_x64.dmg`, `Kodel_<v>_amd64.AppImage`, `Kodel_<v>_amd64.deb`, the
updater's `Kodel_<v>_<arch>.app.tar.gz`, the `.sig` of each update, `latest.json` and `SHA256SUMS`. Windows and Linux
on arm64 come later.

`bun scripts/release.ts` (in `apps/desktop`) holds what the workflow decides: `check`, `config` (the Tauri
configuration a release build adds: the dmg, and the updater with its key), `manifest` (`latest.json`), `channels`,
`npm-tag`, `alpha-version` and `alpha-next` (the next free alpha, past the tags and npm versions given on stdin).

### Running alpha without a release

`scripts/deploy-alpha.sh` puts the branch `alpha` where the person uses it and publishes nothing: in a checkout on
`alpha` with nothing uncommitted it pulls, builds the CLI, installs it on the node over ssh (`npm install -g` into
`~/.kodel-npm` of `kodel-box`, then restarts the `kodel-daemon` user unit; `KODEL_BOX`, `KODEL_BOX_PREFIX` and
`KODEL_BOX_SERVICE` name another), and builds the desktop app (`--bundles app`, no updater, unsigned) and replaces
`/Applications/Kodel.app` with it. `--no-pull`, `--no-box` and `--no-desktop` leave a part out. The build is versioned
`<x.y.z>-dev.<commits>.g<sha>`, so the node and the window say which commit they run; a node started with
`--self-update` shows the npm release of its channel as older than it. Installing restarts the node: a desktop
connected to it keeps what it showed under a bar that says the node does not answer, and reconnects in place. What was
typed into a field and not sent is kept in the page's storage by the place it was typed in (a run, a session, a
form), so it also comes back after the person went elsewhere, a reload or an update of the app; the open panels are
kept per node the same way.

### A release from this machine

When GitHub's macOS runners keep a build waiting, the person makes the same release on their Mac:

```bash
bun apps/desktop/scripts/release-local.ts                       # the next alpha of origin/alpha
bun apps/desktop/scripts/release-local.ts --dry-run             # build and put it together, publish nothing
bun apps/desktop/scripts/release-local.ts --channel beta --version 0.1.0-beta.3   # from origin/main
```

It goes through the steps of the workflow: the version (for an alpha the next free number, so builds of CI and of a
Mac never take the same one; the tag and the npm version must be free), a clean copy of the commit (`git archive`, so
the person's checkout is not touched and nothing uncommitted goes in), typecheck and lint (and the tests for a
release), the macOS app here (Apple silicon; for a release Intel too, cross-built and smoke-checked under Rosetta),
the Linux deb and AppImage in Docker on `ubuntu:22.04` for `linux/amd64` (`release-linux.Dockerfile`; emulated on
Apple silicon, so slow the first time; `--no-linux` leaves Linux out), the smoke check of each bundle, the notes,
`latest.json` and `SHA256SUMS`. Then it asks the person to type the version, and only then publishes: `npm publish`
with the channel's dist-tag (from the person's npm sign-in, so without provenance, which only CI can attest), `gh
release create` at the commit, and the `latest.json` of the update channels. Without a terminal it publishes nothing.

What it needs: Bun, rustup, Docker (OrbStack or Docker Desktop) unless `--no-linux`, and to publish `gh auth login`
and `npm login`. The secrets come from the environment or, when it has none, from the login keychain under the
service `kodel-release` (`security add-generic-password -U -s kodel-release -a TAURI_SIGNING_PRIVATE_KEY -w "$(cat <the .key file>)"`; typed at the prompt of `-w` a value is cut to 128 characters, too short for the key, and the script says so): `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` for the updater (required to publish,
since `updater-key.pub` is committed; a dry run without it builds no updates), and for a signed app
`APPLE_SIGNING_IDENTITY` (a Developer ID certificate in the keychain), `APPLE_API_ISSUER`, `APPLE_API_KEY` and either
`APPLE_API_KEY_PATH` or `APPLE_API_PRIVATE_KEY`. The script passes them to the builds through the environment, never on
a command line, and writes none of them except the `.p8` into a private temporary file it removes. Its sources, the
Rust build cache and each release (`out/<version>`, with `linux-<version>.log`) are kept in `KODEL_RELEASE_HOME`
(`~/.cache/kodel-release`).

### The updater

`tauri-plugin-updater` (2.14, Rust only: the window calls the app's own commands `update_check` and `update_install`,
never the plugin). A build has updates only when its configuration carries `plugins.updater`, which only the release
configuration adds; a development build and the bundles of CI have none, and `update_check` answers `install: none`.

- **Where it looks**: `https://releases.kodel.ai/desktop/<channel>/latest.json`, a domain of our own, so the files can
  move (to a bucket, a CDN) without a new app. Today it redirects to the `latest.json` of the GitHub release
  `updates-<channel>`, which each release replaces. A stable release moves the `stable` and the `beta` channel, so an
  app on `beta` takes it; an app follows the channel it was built for.
- **What it trusts**: `latest.json` itself is not signed; each update is, with the updater's key (minisign). The
  public key is `apps/desktop/updater-key.pub` (committed); the private key and its password are only in the
  repository's secrets `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Without both, the
  release builds no updates and says so in its notes; with one of them only, it fails.
- **What it updates**: the `.app` and the AppImage replace themselves. A deb is the system's package: the window says
  that a new version is out and links to the release's page (built from the version, never taken from the manifest);
  its entry in `latest.json` is there only for the version, and its signature may be `unsigned`.
- **The window**: a first check 10 s after it opens, then every 6 hours; a failed check says nothing. When a newer
  version is out, the foot of the left column says so, with "Install and restart" (or "Download" for a deb). The
  install downloads the update the last check found, checks its signature, installs it, restarts the node (below) and
  restarts the app. A failure shows its message and "Try again".

**The local node after an update.** The node outlives the app, so after an update it still runs the old kodel. The
app restarts only a node it started itself ("Starting the node" above): once the update is installed, it sends the
node `SIGTERM`, which stops it the way `kodel daemon` stops for a signal (`docs/daemon.md`, exit codes): it finishes
the calls in hand (at most 10 minutes), its agents go on, and a node started again picks up the runs it drives where
they were. So no step is cut: a step is the agent's, and it goes on through the restart. The app waits for the node to
be gone (at most 11 minutes; the window says "Waiting for the node to finish what it is doing…"), then restarts; the
new app finds no node and starts one from its new bundle. A node the person runs by hand or as a service is left alone:
before the install the window says to restart it. (On macOS such a node may stop by itself with 75 when the `.app`
it runs from is replaced: its service manager starts it again.) Remote nodes keep their version; the window's
version check (`api_mismatch`) says when one no longer fits.

### macOS signing and notarization

Optional until the Apple Developer account exists. The workflow signs when the secret `APPLE_CERTIFICATE` is set, and
then needs all of these (it fails when one is missing):

| secret | what |
|---|---|
| `APPLE_CERTIFICATE` | the Developer ID Application certificate with its key, `.p12`, base64 |
| `APPLE_CERTIFICATE_PASSWORD` | the password of that `.p12` |
| `APPLE_SIGNING_IDENTITY` | `Developer ID Application: <name> (<team id>)` |
| `APPLE_API_ISSUER`, `APPLE_API_KEY` | the issuer id and the key id of an App Store Connect API key (notarization) |
| `APPLE_API_PRIVATE_KEY` | that key's `.p8`, as text; the workflow writes it to a file and sets `APPLE_API_KEY_PATH` |

The certificate goes into a keychain of the job's own. `prepare-kodel.ts` then signs every Mach-O file of the bundled
kodel (`bin/node`, node-pty's `pty.node` and `spawn-helper`) with the hardened runtime, a timestamp and the
entitlements of `src-tauri/entitlements/kodel-node.plist` (V8's JIT, its unsigned executable memory, native modules);
Tauri signs the app around them, with the app's own entitlements (`src-tauri/entitlements/app.plist`: the microphone,
for the voice), and notarizes it. Without the secrets the app is built unsigned and the notes say how
to open it the first time. To try the signing path locally without a certificate: `APPLE_SIGNING_IDENTITY=- bun run
build -- --config <a file from release.ts config>` signs ad hoc (no timestamp, no notarization), and
`codesign -d --entitlements - Kodel.app/Contents/Resources/kodel/bin/node` shows the entitlements.

### Setting it up (once)

1. **The updater's key.** `bunx @tauri-apps/cli@2.12.6 signer generate -w ~/.tauri/kodel-updater.key` (with a
   password; the version of `@tauri-apps/cli` in `apps/desktop/package.json`: a bare `bunx tauri` outside the
   repository fetches an unrelated package). Put the private key file's content into the secret
   `TAURI_SIGNING_PRIVATE_KEY` (`gh secret set TAURI_SIGNING_PRIVATE_KEY --repo kodelai/kodel <
   ~/.tauri/kodel-updater.key`) and the password into `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; commit the public key (`.key.pub`) as `apps/desktop/updater-key.pub`. Keep
   the private key safe: an app only takes updates signed by it, so losing it means a manual reinstall for everyone.
2. **The domain** (Cloudflare, zone `kodel.ai`):
   - DNS → Add record: type `AAAA`, name `releases`, address `100::`, Proxied (orange cloud). The address is never
     reached: the redirect answers first.
   - Rules → Redirect Rules → Create rule, three times (`alpha`, `beta`, `stable`): "Custom filter expression",
     `(http.host eq "releases.kodel.ai" and http.request.uri.path eq "/desktop/beta/latest.json")`, then "Static",
     URL `https://github.com/kodelai/kodel/releases/download/updates-beta/latest.json`, status 302, without the query
     string.
   - Check: `curl -sIL https://releases.kodel.ai/desktop/beta/latest.json` ends in `200` (after the first release).
3. **npm**: the trusted publisher of `@kodel-ai/kodel` names `kodelai/kodel` and `release.yml`.
4. **Apple** (later): the secrets of the table above.

### Making a release

1. Run the workflow with `dry_run` on; download `release-<version>`, open the dmg or the AppImage, and read the notes.
2. Run it again with `dry_run` off. The tag is the commit the workflow ran on.
3. An app of the previous release finds the update within 6 hours (or at its next start).
4. After a release, raise the version in `packages/cli/package.json` on `main-scenario` (and so on `alpha`) to the next one: the alpha
   builds take theirs from it.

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
