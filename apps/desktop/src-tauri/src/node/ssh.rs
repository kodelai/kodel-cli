//! A node on a server, set up over SSH from the app (`docs/desktop.md`, "Installing a node over SSH"). The app runs
//! the system's `ssh` (never a library): it reads the person's `~/.ssh/config`, their ssh-agent, their `known_hosts`
//! and their jumps, and asks for nothing. Every call is in batch mode, refuses an unknown host key, forwards no agent
//! and shares no connection of the person's. The app never reads a private key, never holds a passphrase or a
//! password: a server that does not let the person in with a key is set up by the person in Terminal.
//!
//! What runs on the server is a program of this file, never text of the window: the window chooses a plan (an
//! address, whether the node updates itself, linger), each value is checked against an allow-list and quoted, and the
//! program reads them as variables.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::error::{CommandError, NODE_REQUEST_INVALID, SSH_FAILED};

/// The program the app runs.
pub const SSH: &str = "/usr/bin/ssh";
/// How long a probe of the server may take.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(30);

/// The options of every call: batch mode (nothing asked), the host key checked, nothing forwarded, no connection of
/// the person's shared (`ControlMaster`), and none of their forwardings.
pub const BASE_OPTIONS: &[&str] = &[
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    "ConnectTimeout=10",
    "ForwardAgent=no",
    "ForwardX11=no",
    "PermitLocalCommand=no",
    "RequestTTY=no",
    "ControlMaster=no",
    "ControlPath=none",
    "ClearAllForwardings=yes",
];

/// Names a config file of `ssh` in place of the person's `~/.ssh/config` (`-F`): for the tests, which run against
/// servers in containers with a `known_hosts` of their own. `ssh` reads the person's files from their account's home,
/// not from `$HOME`, so nothing else keeps a test off them. An absolute path; anything else is ignored.
pub const CONFIG_ENV: &str = "KODEL_DESKTOP_SSH_CONFIG";

/// `-F <file>` when [`CONFIG_ENV`] names one.
pub fn config_args() -> Vec<String> {
    match std::env::var(CONFIG_ENV) {
        Ok(path) if path.starts_with('/') && !path.contains('\n') => vec!["-F".to_owned(), path],
        _ => Vec::new(),
    }
}

/// A server as the person names it: an alias of `~/.ssh/config`, or `user@host[:port]`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Server {
    pub host: String,
    pub user: Option<String>,
    pub port: Option<u16>,
}

fn word_ok(word: &str) -> bool {
    !word.is_empty()
        && word.len() <= 253
        && !word.starts_with('-')
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn invalid(message: impl Into<String>) -> CommandError {
    CommandError::new(NODE_REQUEST_INVALID, message)
}

impl Server {
    /// Reads `alias`, `host`, `user@host`, `host:port` or `user@host:port`, refusing anything else: a host and a user
    /// are letters, digits, `.`, `_` and `-`, never starting with `-`; a port is a number.
    pub fn parse(text: &str) -> Result<Self, CommandError> {
        let text = text.trim();
        let (user, rest) = match text.split_once('@') {
            Some((user, rest)) => (Some(user), rest),
            None => (None, text),
        };
        let (host, port) = match rest.rsplit_once(':') {
            Some((host, port)) => {
                let port: u16 = port
                    .parse()
                    .ok()
                    .filter(|p| *p > 0)
                    .ok_or_else(|| invalid(format!("{port:?} is not a port")))?;
                (host, Some(port))
            }
            None => (rest, None),
        };
        if !word_ok(host) {
            return Err(invalid(
                "a server is an alias of ~/.ssh/config or user@host[:port], of letters, digits, '.', '_' and '-'",
            ));
        }
        if let Some(user) = user
            && !word_ok(user)
        {
            return Err(invalid("a user name is letters, digits, '.', '_' and '-'"));
        }
        Ok(Self {
            host: host.to_owned(),
            user: user.map(str::to_owned),
            port,
        })
    }

    /// How the person wrote it.
    pub fn shown(&self) -> String {
        let mut text = self.host.clone();
        if let Some(user) = &self.user {
            text = format!("{user}@{text}");
        }
        if let Some(port) = self.port {
            text = format!("{text}:{port}");
        }
        text
    }

    /// The arguments of `ssh` for this server with `options` and then [`BASE_OPTIONS`], up to the destination; the
    /// remote command follows. `ssh` takes the first value of an option, so the app's own `options` (constants, such
    /// as `StrictHostKeyChecking=accept-new` into a file of its own) come first.
    pub fn args(&self, options: &[&str]) -> Vec<String> {
        let mut args = config_args();
        for option in options.iter().chain(BASE_OPTIONS) {
            args.push("-o".to_owned());
            args.push((*option).to_owned());
        }
        if let Some(port) = self.port {
            args.push("-p".to_owned());
            args.push(port.to_string());
        }
        if let Some(user) = &self.user {
            args.push("-l".to_owned());
            args.push(user.clone());
        }
        args.push("--".to_owned());
        args.push(self.host.clone());
        args
    }
}

/// `text` in single quotes for `sh`.
pub fn quote(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The names of `Host` lines of `config` (`~/.ssh/config`), without patterns: the app reads nothing else of it.
pub fn hosts_of(config: &str) -> Vec<String> {
    let mut hosts = Vec::new();
    for line in config.lines() {
        let line = line.trim();
        let Some((key, rest)) = line.split_once(char::is_whitespace) else {
            continue;
        };
        if !key.eq_ignore_ascii_case("host") {
            continue;
        }
        for name in rest.split_whitespace() {
            if word_ok(name) && !hosts.iter().any(|h| h == name) {
                hosts.push(name.to_owned());
            }
        }
    }
    hosts
}

/// What a run of `ssh` gave.
#[derive(Debug, Clone)]
pub struct Ran {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs `program` with `args` (and `input` on its stdin), within `within`.
pub async fn run(
    program: &str,
    args: &[String],
    input: Option<&str>,
    within: Duration,
) -> Result<Ran, CommandError> {
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| CommandError::new(SSH_FAILED, format!("could not run {program}: {e}")))?;
    if let Some(input) = input
        && let Some(mut stdin) = child.stdin.take()
    {
        let _ = stdin.write_all(input.as_bytes()).await;
    }
    let output = tokio::time::timeout(within, child.wait_with_output())
        .await
        .map_err(|_| CommandError::new(SSH_FAILED, format!("{program} did not end in time")))?
        .map_err(|e| CommandError::new(SSH_FAILED, format!("{program} failed: {e}")))?;
    Ok(Ran {
        ok: output.status.success(),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}

/// Why the app does not get in, in a word the window turns into what to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Auth {
    Ok,
    /// No key on this computer: `ssh-keygen`.
    NoKey,
    /// A key here, which the server does not know: `ssh-copy-id`.
    KeyNotOnServer,
    /// A key here, not in the agent (a passphrase the batch mode cannot ask): `ssh-add`.
    KeyNotInAgent,
    /// The server lets no key in, or refuses the person.
    Denied,
    /// The server's key is not known here: the person checks its fingerprint.
    HostUnknown,
    /// The server's key is not the one known here: a person looks before anything goes on.
    HostChanged,
    /// The name is neither an alias of the SSH config nor a name the network knows: most often a typo.
    UnknownName,
    /// No answer: a port shut, no network, a firewall.
    Unreachable,
}

/// The ways in a server takes, from `Permission denied (publickey,password).`.
pub fn methods_of(stderr: &str) -> Vec<String> {
    stderr
        .lines()
        .find_map(|line| {
            let start = line.find("Permission denied (")? + "Permission denied (".len();
            let end = line[start..].find(')')? + start;
            Some(
                line[start..end]
                    .split(',')
                    .map(|m| m.trim().to_owned())
                    .collect(),
            )
        })
        .unwrap_or_default()
}

/// What a failed `ssh … true` says, before the ways in are asked.
pub fn failure_of(stderr: &str) -> Option<Auth> {
    if stderr.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") {
        return Some(Auth::HostChanged);
    }
    if stderr.contains("Host key verification failed") || stderr.contains("No ED25519 host key") {
        return Some(Auth::HostUnknown);
    }
    if stderr.contains("Permission denied") {
        return None;
    }
    if stderr.contains("Could not resolve hostname") {
        return Some(Auth::UnknownName);
    }
    Some(Auth::Unreachable)
}

/// Why a refused person is refused: the server's ways in, the key files `ssh` tries (that exist), and whether the
/// agent holds a key.
pub fn why_denied(methods: &[String], keys_here: bool, agent_has_keys: bool) -> Auth {
    if !methods.iter().any(|m| m == "publickey") {
        return Auth::Denied;
    }
    if !keys_here && !agent_has_keys {
        return Auth::NoKey;
    }
    if !agent_has_keys {
        return Auth::KeyNotInAgent;
    }
    Auth::KeyNotOnServer
}

/// `~` at the start of `path`, the home folder.
fn expand(path: &str, home: &Path) -> PathBuf {
    match path.strip_prefix("~/") {
        Some(rest) => home.join(rest),
        None => PathBuf::from(path),
    }
}

/// The values `ssh -G` resolves for the server: its key files and its `known_hosts`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Resolved {
    pub identity_files: Vec<PathBuf>,
    pub known_hosts: Vec<PathBuf>,
    pub hash_known_hosts: bool,
}

pub fn resolved_of(text: &str, home: &Path) -> Resolved {
    let mut resolved = Resolved::default();
    for line in text.lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        match key {
            "identityfile" => resolved.identity_files.push(expand(value.trim(), home)),
            "userknownhostsfile" => {
                resolved.known_hosts = value.split_whitespace().map(|p| expand(p, home)).collect();
            }
            "hashknownhosts" => resolved.hash_known_hosts = value.trim() == "yes",
            _ => {}
        }
    }
    resolved
}

/// What the probe found on the server once in: one `key=value` line each.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Facts {
    pub os: String,
    pub arch: String,
    pub user: String,
    pub home: String,
    pub systemd: bool,
    pub linger: bool,
    /// The user is root, or in a group that sudo lets in by default (`sudo`, `wheel`, `admin`). Read from the groups
    /// only: the probe never runs sudo, which may report a user it does not let in.
    pub admin: bool,
    /// `v22.21.0`, or empty.
    pub node: String,
    pub git: String,
    /// The version of a kodel there, or empty.
    pub kodel: String,
    pub node_running: bool,
}

/// The program that reads the facts: it only reads, and prints `key=value` lines.
pub const FACTS_SCRIPT: &str = r#"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
PATH="$HOME/.kodel-node/bin:$HOME/.kodel-npm/bin:$PATH"
echo "os=$(uname -s)"
echo "arch=$(uname -m)"
echo "user=$(id -un)"
echo "home=$HOME"
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then echo "systemd=yes"; else echo "systemd=no"; fi
echo "linger=$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)"
case " $(id -Gn) " in *" sudo "*|*" wheel "*|*" admin "*) echo "admin=yes" ;; *) if [ "$(id -u)" = 0 ]; then echo "admin=yes"; else echo "admin=no"; fi ;; esac
echo "node=$(node --version 2>/dev/null)"
echo "git=$(git --version 2>/dev/null)"
echo "kodel=$(kodel --version 2>/dev/null | head -n 1)"
if kodel daemon status --json 2>/dev/null | grep -q '"running": true'; then echo "running=yes"; else echo "running=no"; fi
"#;

pub fn facts_of(text: &str) -> Facts {
    let mut facts = Facts::default();
    for line in text.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let value: String = value.trim().chars().take(200).collect();
        match key {
            "os" => facts.os = value,
            "arch" => facts.arch = value,
            "user" => facts.user = value,
            "home" => facts.home = value,
            "systemd" => facts.systemd = value == "yes",
            "linger" => facts.linger = value == "yes",
            "admin" => facts.admin = value == "yes",
            "node" => facts.node = value,
            "git" => facts.git = value,
            "kodel" => facts.kodel = value,
            "running" => facts.node_running = value == "yes",
            _ => {}
        }
    }
    facts
}

/// A fix the person runs in Terminal, as `ssh_open_terminal` writes it: one of three programs of the app, with the
/// checked server or key file in quotes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Fix {
    Keygen,
    CopyId,
    Add,
    /// Linger, turned on with sudo on the server: the person types sudo's password in Terminal.
    Linger,
}

pub fn fix_command(fix: Fix, server: &Server, key: Option<&Path>) -> String {
    match fix {
        Fix::Keygen => "ssh-keygen -t ed25519".to_owned(),
        Fix::CopyId => {
            let mut line = "ssh-copy-id".to_owned();
            if let Some(port) = server.port {
                line.push_str(&format!(" -p {port}"));
            }
            let target = match &server.user {
                Some(user) => format!("{user}@{}", server.host),
                None => server.host.clone(),
            };
            line.push(' ');
            line.push_str(&quote(&target));
            line
        }
        Fix::Add => {
            let key = key
                .map(|k| k.display().to_string())
                .unwrap_or_else(|| "~/.ssh/id_ed25519".to_owned());
            let apple = if cfg!(target_os = "macos") {
                " --apple-use-keychain"
            } else {
                ""
            };
            format!("ssh-add{apple} {}", quote(&key))
        }
        Fix::Linger => {
            let mut line = "ssh -t".to_owned();
            for arg in config_args() {
                line.push(' ');
                line.push_str(&quote(&arg));
            }
            if let Some(port) = server.port {
                line.push_str(&format!(" -p {port}"));
            }
            let target = match &server.user {
                Some(user) => format!("{user}@{}", server.host),
                None => server.host.clone(),
            };
            line.push(' ');
            line.push_str(&quote(&target));
            line.push(' ');
            line.push_str(&quote(LINGER_COMMAND));
            line
        }
    }
}

/// What turns linger on for the user, run on the server as root.
pub const LINGER_COMMAND: &str = r#"sudo loginctl enable-linger "$(id -un)""#;

/// How the node is reached once installed, as the window chooses it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    /// `address`: the node listens at an address of a private network and the app pairs with it; `ssh`: it listens
    /// only on the server and the app reaches it through SSH.
    pub transport: String,
    /// The address it listens at (for `address`): an IP address or a host name.
    #[serde(default)]
    pub listen_host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    /// The node updates itself from the channel of the app.
    pub self_update: bool,
    /// The installer may run `sudo -n` to turn linger on, so the node runs while the person is logged out and after a
    /// reboot. Without it the installer never runs sudo.
    pub sudo: bool,
}

/// What the installer gets from the app: every value checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Install {
    /// What npm installs: a version, or `alpha` for a build of the app that is no release.
    pub kodel_spec: String,
    pub channel: Option<&'static str>,
    pub listen_host: Option<String>,
    pub port: u16,
    pub sudo: bool,
    pub node_version: String,
    pub sha_x64: String,
    pub sha_arm64: String,
}

/// The channel and the npm spec of the app's version: a release installs its own version, a development build the
/// newest alpha.
pub fn spec_of(version: &str) -> (String, &'static str) {
    let dev = version.contains("dev") || version.contains('+');
    if dev {
        return ("alpha".to_owned(), "alpha");
    }
    let channel = if version.contains("alpha") {
        "alpha"
    } else if version.contains("beta") {
        "beta"
    } else {
        "stable"
    };
    (version.to_owned(), channel)
}

/// The Node the app carries (`kodel-bundle.json`): its version and the hashes of its Linux tarballs, which the server's
/// download is checked against (never against what a server says).
pub fn bundled_node() -> Result<(String, String, String), CommandError> {
    let text = include_str!("../../../kodel-bundle.json");
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| CommandError::new(SSH_FAILED, format!("kodel-bundle.json: {e}")))?;
    let get = |path: &[&str]| -> Option<String> {
        let mut v = &value;
        for key in path {
            v = v.get(key)?;
        }
        v.as_str().map(str::to_owned)
    };
    let version = get(&["node", "version"]);
    let x64 = get(&["node", "sha256", "linux-x64"]);
    let arm = get(&["node", "sha256", "linux-arm64"]);
    match (version, x64, arm) {
        (Some(v), Some(x), Some(a)) => Ok((v, x, a)),
        _ => Err(CommandError::new(
            SSH_FAILED,
            "kodel-bundle.json does not name Node's Linux tarballs",
        )),
    }
}

fn spec_ok(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 64
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+'))
}

fn hex_ok(text: &str) -> bool {
    text.len() == 64 && text.chars().all(|c| c.is_ascii_hexdigit())
}

impl Install {
    /// Checks every value the installer reads.
    pub fn check(&self) -> Result<(), CommandError> {
        if !spec_ok(&self.kodel_spec) || !spec_ok(&self.node_version) {
            return Err(invalid("a version is letters, digits, '.', '-' and '+'"));
        }
        if !hex_ok(&self.sha_x64) || !hex_ok(&self.sha_arm64) {
            return Err(invalid("a hash of Node is 64 hex digits"));
        }
        if let Some(host) = &self.listen_host
            && (!word_ok(host) && host.parse::<std::net::IpAddr>().is_err())
        {
            return Err(invalid(
                "the address the node listens at is an IP address or a host name",
            ));
        }
        Ok(())
    }

    /// The installer: the variables, then [`INSTALL_SCRIPT`].
    pub fn script(&self) -> Result<String, CommandError> {
        self.check()?;
        let mut vars = vec![
            format!("KODEL_SPEC={}", quote(&self.kodel_spec)),
            format!("CHANNEL={}", quote(self.channel.unwrap_or(""))),
            format!(
                "LISTEN_HOST={}",
                quote(self.listen_host.as_deref().unwrap_or(""))
            ),
            format!("PORT={}", self.port),
            format!("SUDO={}", if self.sudo { 1 } else { 0 }),
            format!("NODE_VERSION={}", quote(&self.node_version)),
            format!("SHA_X64={}", quote(&self.sha_x64)),
            format!("SHA_ARM64={}", quote(&self.sha_arm64)),
        ];
        vars.push(INSTALL_SCRIPT.to_owned());
        Ok(vars.join("\n"))
    }
}

/// The installer. It prints `@@STEP <step> <run|ok|warn|fail> <words>` for each step, and `@@CODE <code>` once: a
/// pairing code the node issued over its own socket (`POST /v1/pair/code`, as the person's device would), for the
/// `address` transport. Each step checks first whether it is done, so a second run goes through what is.
pub const INSTALL_SCRIPT: &str = r#"
set -u
step() { printf '@@STEP %s %s %s\n' "$1" "$2" "$3"; }
fail() { step "$1" fail "$2"; exit 1; }
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
PATH="$HOME/.kodel-node/bin:$HOME/.kodel-npm/bin:$PATH"
export PATH

step node run "Node.js"
need_node=1
v=$(node --version 2>/dev/null | sed 's/^v//')
if [ -n "$v" ]; then
  major=${v%%.*}; rest=${v#*.}; minor=${rest%%.*}
  if [ "$major" -gt 22 ] || { [ "$major" -eq 22 ] && [ "$minor" -ge 19 ]; }; then need_node=0; fi
fi
if [ "$need_node" = 1 ]; then
  case $(uname -m) in
    x86_64) A=x64; S=$SHA_X64 ;;
    aarch64|arm64) A=arm64; S=$SHA_ARM64 ;;
    *) fail node "this machine is $(uname -m): Node.js is installed for x86_64 and arm64" ;;
  esac
  N="node-v$NODE_VERSION-linux-$A"
  T=$(mktemp -d) || fail node "no temporary folder"
  U="https://nodejs.org/dist/v$NODE_VERSION/$N.tar.gz"
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$U" -o "$T/n.tgz"; else wget -q -O "$T/n.tgz" "$U"; fi || fail node "could not download $U"
  echo "$S  $T/n.tgz" | sha256sum -c - >/dev/null 2>&1 || fail node "the download of Node.js does not match the hash the app carries"
  rm -rf "$HOME/.kodel-node" && mkdir -p "$HOME/.kodel-node" && tar -xzf "$T/n.tgz" -C "$HOME/.kodel-node" --strip-components=1 || fail node "could not unpack Node.js"
  rm -rf "$T"
  step node ok "installed Node.js $NODE_VERSION in ~/.kodel-node"
else
  step node ok "Node.js v$v is there"
fi

step kodel run "kodel"
have=$(kodel --version 2>/dev/null | head -n 1)
if [ "$have" != "$KODEL_SPEC" ]; then
  npm install -g --silent --no-fund --no-audit --prefix "$HOME/.kodel-npm" "@kodel-ai/kodel@$KODEL_SPEC" 1>&2 || fail kodel "npm could not install @kodel-ai/kodel@$KODEL_SPEC"
fi
kodel daemon status --json >/dev/null 2>&1 || fail kodel "this kodel is older than the app: it has no 'kodel daemon status --json'"
step kodel ok "kodel $(kodel --version 2>/dev/null | head -n 1)"

step service run "the service"
command -v systemctl >/dev/null 2>&1 || fail service "no systemd here: a node is installed on Linux with systemd"
systemctl --user show-environment >/dev/null 2>&1 || fail service "systemd --user does not answer for $(id -un)"
mkdir -p "$HOME/.config/systemd/user" || fail service "cannot write ~/.config/systemd/user"
set -- --port "$PORT"
[ -n "$LISTEN_HOST" ] && set -- "$@" --host "$LISTEN_HOST"
[ -n "$CHANNEL" ] && set -- "$@" --self-update "$CHANNEL"
# In the person's login environment, so the unit's PATH finds the engines and git installed for them.
"${SHELL:-/bin/sh}" -lc 'PATH="$HOME/.kodel-node/bin:$HOME/.kodel-npm/bin:$PATH"; exec kodel daemon unit "$@"' kodel-unit "$@" > "$HOME/.config/systemd/user/kodel-daemon.service.new" || fail service "kodel daemon unit failed"
mv "$HOME/.config/systemd/user/kodel-daemon.service.new" "$HOME/.config/systemd/user/kodel-daemon.service"
systemctl --user daemon-reload && systemctl --user enable kodel-daemon >/dev/null 2>&1 && systemctl --user restart kodel-daemon || fail service "systemctl --user could not start kodel-daemon"
step service ok "kodel-daemon runs under systemd --user"

# Linger keeps the user's systemd running with no session, so the node runs while the person is logged out and starts
# at boot. A warning names why it is off: sudo not allowed (off), no sudo here (no_sudo), or sudo wants a password,
# which the app never types (password).
step linger run "running after logout and reboot"
me=$(id -un)
lg() { loginctl show-user "$me" -p Linger --value 2>/dev/null; }
l=$(lg)
if [ "$l" = yes ]; then step linger ok "linger is on"
else
  loginctl enable-linger "$me" >/dev/null 2>&1; l=$(lg)
  if [ "$l" = yes ]; then step linger ok "turned linger on"
  elif [ "$SUDO" != 1 ]; then step linger warn off
  elif ! command -v sudo >/dev/null 2>&1; then step linger warn no_sudo
  elif sudo -n loginctl enable-linger "$me" >/dev/null 2>&1 && [ "$(lg)" = yes ]; then step linger ok "turned linger on with sudo"
  else step linger warn password; fi
fi

step answer run "the node answers"
i=0
while [ $i -lt 30 ]; do
  out=$(kodel daemon status --json 2>/dev/null) && printf '%s' "$out" | grep -q '"running": true' && break
  i=$((i+1)); sleep 1
done
[ $i -lt 30 ] || fail answer "the node did not answer within 30 s: journalctl --user -u kodel-daemon"
sock=$(printf '%s' "$out" | node -e 'const j=JSON.parse(require("fs").readFileSync(0,"utf8"));process.stdout.write(j.socket||"")')
printf '@@SOCKET %s\n' "$sock"
step answer ok "the node answers"

if [ -n "$LISTEN_HOST" ]; then
  step pair run "a pairing code"
  code=$(node -e 'const h=require("http");const r=h.request({socketPath:process.argv[1],path:"/v1/pair/code",method:"POST",headers:{"content-type":"application/json","content-length":2}},(s)=>{let b="";s.on("data",(d)=>{b+=d});s.on("end",()=>{try{const j=JSON.parse(b);if(j.ok&&j.code){process.stdout.write(j.code)}else{process.exit(1)}}catch(e){process.exit(1)}})});r.on("error",()=>process.exit(1));r.end("{}")' "$sock") || fail pair "the node issued no pairing code"
  printf '@@CODE %s\n' "$code"
  step pair ok "a pairing code"
fi
"#;

/// A line of the installer, as the window is told it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InstallLine {
    Step {
        step: String,
        state: String,
        text: String,
    },
    Log {
        line: String,
    },
}

/// What a line of the installer's output is: a step, the pairing code (never shown), the node's socket, or a line of
/// its log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Read {
    Line(InstallLine),
    Code(String),
    Socket(String),
}

pub fn read_line(line: &str) -> Read {
    if let Some(code) = line.strip_prefix("@@CODE ") {
        return Read::Code(code.trim().to_owned());
    }
    if let Some(socket) = line.strip_prefix("@@SOCKET ") {
        return Read::Socket(socket.trim().to_owned());
    }
    if let Some(rest) = line.strip_prefix("@@STEP ") {
        let mut parts = rest.splitn(3, ' ');
        let step = parts.next().unwrap_or_default().to_owned();
        let state = parts.next().unwrap_or_default().to_owned();
        let text = parts.next().unwrap_or_default().to_owned();
        return Read::Line(InstallLine::Step { step, state, text });
    }
    let line: String = line.chars().filter(|c| !c.is_control()).take(500).collect();
    Read::Line(InstallLine::Log { line })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tasknshz_a_server_is_an_alias_or_user_at_host_port_and_nothing_else() {
        assert_eq!(
            Server::parse("kodel-box").unwrap(),
            Server {
                host: "kodel-box".into(),
                user: None,
                port: None
            }
        );
        let full = Server::parse(" deploy@build-1.lab:2222 ").unwrap();
        assert_eq!(full.user.as_deref(), Some("deploy"));
        assert_eq!(full.port, Some(2222));
        assert_eq!(full.shown(), "deploy@build-1.lab:2222");
        for bad in [
            "",
            "-oProxyCommand=touch /tmp/x",
            "host;rm -rf ~",
            "$(id)",
            "host name",
            "a`b`",
            "x'y",
            "h\nx",
            "user@",
            "@host",
            "host:0",
            "host:99999",
            "-l@host",
            "a|b",
        ] {
            assert!(Server::parse(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn tasknshz_every_call_is_in_batch_mode_shares_nothing_and_ends_options_before_the_host() {
        let server = Server::parse("deploy@box:2222").unwrap();
        let args = server.args(&["PreferredAuthentications=none"]);
        for option in BASE_OPTIONS {
            assert!(
                args.windows(2).any(|w| w[0] == "-o" && w[1] == *option),
                "{option}"
            );
        }
        let dash = args.iter().position(|a| a == "--").unwrap();
        assert_eq!(&args[dash + 1..], ["box"]);
        assert!(args.windows(2).any(|w| w[0] == "-p" && w[1] == "2222"));
        assert!(args.windows(2).any(|w| w[0] == "-l" && w[1] == "deploy"));
    }

    #[test]
    fn tasknshz_only_the_host_names_of_the_config_are_read() {
        let config = "Host kodel-box build-*\n  HostName 10.0.0.2\n  IdentityFile ~/.ssh/k\nhost  nas\nMatch all\nHost *\n";
        assert_eq!(hosts_of(config), vec!["kodel-box", "nas"]);
    }

    #[test]
    fn tasknshz_why_the_person_is_not_let_in() {
        let methods = methods_of("deploy@box: Permission denied (publickey,password).\n");
        assert_eq!(methods, vec!["publickey", "password"]);
        assert_eq!(why_denied(&methods, false, false), Auth::NoKey);
        assert_eq!(why_denied(&methods, true, false), Auth::KeyNotInAgent);
        assert_eq!(why_denied(&methods, true, true), Auth::KeyNotOnServer);
        assert_eq!(why_denied(&["password".into()], true, true), Auth::Denied);
        assert_eq!(
            failure_of("Host key verification failed."),
            Some(Auth::HostUnknown)
        );
        assert_eq!(
            failure_of("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@"),
            Some(Auth::HostChanged)
        );
        assert_eq!(
            failure_of("ssh: Could not resolve hostname nope: nodename nor servname provided"),
            Some(Auth::UnknownName)
        );
        assert_eq!(
            failure_of("ssh: connect to host 10.0.0.9 port 22: Connection refused"),
            Some(Auth::Unreachable)
        );
        assert_eq!(failure_of("Permission denied (publickey)."), None);
    }

    #[test]
    fn tasknshz_ssh_g_gives_the_key_files_and_known_hosts() {
        let home = Path::new("/Users/a");
        let r = resolved_of(
            "user a\nidentityfile ~/.ssh/id_ed25519\nidentityfile ~/.ssh/id_rsa\nuserknownhostsfile ~/.ssh/known_hosts ~/.ssh/known_hosts2\nhashknownhosts yes\n",
            home,
        );
        assert_eq!(
            r.identity_files[0],
            PathBuf::from("/Users/a/.ssh/id_ed25519")
        );
        assert_eq!(r.known_hosts[0], PathBuf::from("/Users/a/.ssh/known_hosts"));
        assert!(r.hash_known_hosts);
    }

    #[test]
    fn tasknshz_a_fix_is_one_of_four_programs_with_the_server_quoted() {
        let server = Server::parse("deploy@box:2222").unwrap();
        assert_eq!(
            fix_command(Fix::Keygen, &server, None),
            "ssh-keygen -t ed25519"
        );
        assert_eq!(
            fix_command(Fix::CopyId, &server, None),
            "ssh-copy-id -p 2222 'deploy@box'"
        );
        let add = fix_command(Fix::Add, &server, Some(Path::new("/Users/a/.ssh/it's")));
        assert!(add.starts_with("ssh-add"), "{add}");
        assert!(add.ends_with(r"'/Users/a/.ssh/it'\''s'"), "{add}");
        let linger = fix_command(Fix::Linger, &server, None);
        assert!(linger.starts_with("ssh -t "), "{linger}");
        assert!(
            linger.ends_with(r#"-p 2222 'deploy@box' 'sudo loginctl enable-linger "$(id -un)"'"#),
            "{linger}"
        );
    }

    #[test]
    fn tasknshz_the_installer_reads_only_checked_values() {
        let (version, x64, arm) = bundled_node().unwrap();
        let install = Install {
            kodel_spec: "0.1.0-alpha.14".into(),
            channel: Some("alpha"),
            listen_host: Some("100.64.1.2".into()),
            port: 4317,
            sudo: true,
            node_version: version,
            sha_x64: x64,
            sha_arm64: arm,
        };
        let script = install.script().unwrap();
        assert!(
            script.starts_with("KODEL_SPEC='0.1.0-alpha.14'\n"),
            "{script}"
        );
        assert!(script.contains("LISTEN_HOST='100.64.1.2'"));
        assert!(script.contains("\nSUDO=1\n"));
        let mut no_sudo = install.clone();
        no_sudo.sudo = false;
        assert!(no_sudo.script().unwrap().contains("\nSUDO=0\n"));
        // sudo runs only when allowed, and never asks: no password ever goes in.
        for line in INSTALL_SCRIPT.lines().filter(|l| l.contains("sudo ")) {
            assert!(
                !line.contains("sudo loginctl") || line.contains("sudo -n loginctl"),
                "{line}"
            );
        }
        assert!(INSTALL_SCRIPT.contains(r#"elif [ "$SUDO" != 1 ]; then step linger warn off"#));
        assert!(script.ends_with(INSTALL_SCRIPT));
        for bad in ["$(id)", "a;b", "a b", "'", ""] {
            let mut wrong = install.clone();
            wrong.kodel_spec = bad.into();
            assert!(wrong.script().is_err(), "{bad:?}");
            let mut wrong = install.clone();
            wrong.listen_host = Some(bad.into());
            assert!(wrong.script().is_err(), "{bad:?}");
        }
        let mut wrong = install.clone();
        wrong.sha_x64 = "abc".into();
        assert!(wrong.script().is_err());
    }

    #[test]
    fn tasknshz_a_release_installs_its_own_version_and_a_dev_build_the_newest_alpha() {
        assert_eq!(
            spec_of("0.1.0-alpha.14"),
            ("0.1.0-alpha.14".into(), "alpha")
        );
        assert_eq!(spec_of("0.1.0-beta.3"), ("0.1.0-beta.3".into(), "beta"));
        assert_eq!(spec_of("0.2.0"), ("0.2.0".into(), "stable"));
        assert_eq!(spec_of("0.1.0-dev.4.gabc"), ("alpha".into(), "alpha"));
        assert_eq!(spec_of("0.1.0+abc"), ("alpha".into(), "alpha"));
    }

    #[test]
    fn tasknshz_the_installers_lines_are_steps_a_hidden_code_and_log() {
        assert_eq!(
            read_line("@@STEP linger warn password"),
            Read::Line(InstallLine::Step {
                step: "linger".into(),
                state: "warn".into(),
                text: "password".into()
            })
        );
        assert_eq!(read_line("@@CODE AbC-123"), Read::Code("AbC-123".into()));
        assert_eq!(
            read_line("@@SOCKET /home/d/.kodel/run/node.sock"),
            Read::Socket("/home/d/.kodel/run/node.sock".into())
        );
        assert_eq!(
            read_line("npm warn\u{1b}[0m x"),
            Read::Line(InstallLine::Log {
                line: "npm warn[0m x".into()
            })
        );
    }

    #[test]
    fn tasknshz_the_facts_are_read_as_given() {
        let facts = facts_of(
            "os=Linux\narch=x86_64\nuser=d\nhome=/home/d\nsystemd=yes\nlinger=no\nadmin=yes\nnode=v22.21.0\ngit=git version 2.43\nkodel=\nrunning=no\n",
        );
        assert_eq!(facts.os, "Linux");
        assert!(facts.systemd);
        assert!(!facts.linger);
        assert!(facts.admin);
        assert_eq!(facts.node, "v22.21.0");
        assert_eq!(facts.kodel, "");
        assert!(!facts.node_running);
    }
}
