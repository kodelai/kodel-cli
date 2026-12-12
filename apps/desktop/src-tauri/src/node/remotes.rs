//! The nodes the window knows besides this one: the remote nodes the person paired, which of all is open, kept in
//! `nodes.json` in the app's data folder. That file holds no secret: the credential of each remote node is in the
//! keychain ([`crate::secrets`]), named by the node's id. One node is open at a time; the list holds as many as the
//! person pairs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{CommandError, NODE_NOT_PAIRED, NODE_UNKNOWN, NODES_STORE_FAILED};
use crate::node::remote::{Address, Paired};
use crate::node::windows::{Bounds, StoredWindow};
use crate::secrets::{self, NodeId, SECRET_NOT_FOUND, Secrets};

/// The id of this machine's node, reached over its socket. No remote node takes it.
pub const LOCAL_ID: &str = "local";
/// Names the app's data folder itself (development and the end-to-end tests); else the folder of the system
/// (`~/Library/Application Support/ai.kodel.desktop`, `~/.local/share/ai.kodel.desktop`).
pub const DATA_DIR_ENV: &str = "KODEL_DESKTOP_DATA_DIR";
/// The list of nodes in the data folder.
pub const NODES_FILE: &str = "nodes.json";
/// The version of `nodes.json`.
const VERSION: u32 = 1;

/// A remote node as the app keeps it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteNode {
    pub id: String,
    pub name: String,
    /// `https://host[:port]`.
    pub address: String,
    /// The id of the app's device on that node: what `kodel web revoke <id>` takes there.
    pub device: String,
    /// When it was paired, in milliseconds since the epoch.
    pub paired_at: u64,
    /// A node reached through SSH rather than at an address (`ssh_tunnel.rs`): it has no credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ssh: Option<SshPlace>,
}

/// Where a node reached through SSH is: the server as the person named it, and the node's socket there.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshPlace {
    pub server: String,
    pub socket: String,
}

/// Whether the person set up this machine's node in the app: the app starts it on its own only when it is `On`
/// (the first run asks, `docs/desktop.md`, "The first run").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LocalSetup {
    On,
    Off,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Stored {
    v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    current: Option<String>,
    /// Where the main window lay when the app last ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    main_bounds: Option<Bounds>,
    /// The windows other than the main one, each with its node, opened again at the next start.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    windows: Vec<StoredWindow>,
    /// Not set: the person has not said (the first run has not been through, or the last remote node was forgotten
    /// while this machine's node was off).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local: Option<LocalSetup>,
    #[serde(default)]
    remotes: Vec<RemoteNode>,
}

struct Inner {
    /// `nodes.json`, or nothing for a list kept in memory (tests).
    file: Option<PathBuf>,
    stored: Stored,
    secrets: Secrets,
    /// The credentials read from the keychain once, so a call does not ask it again.
    credentials: HashMap<String, String>,
}

/// The remote nodes and the one that is open. Made in memory, then [`Remotes::open`]ed in the app's data folder
/// once the app knows it.
pub struct Remotes {
    inner: Mutex<Inner>,
}

impl Default for Remotes {
    fn default() -> Self {
        Self::in_memory(Secrets::memory())
    }
}

fn failed(what: &str, path: &Path, e: impl std::fmt::Display) -> CommandError {
    CommandError::new(
        NODES_STORE_FAILED,
        format!("cannot {what} {}: {e}", path.display()),
    )
}

fn unknown(id: &str) -> CommandError {
    let shown: String = id.chars().take(70).collect();
    CommandError::new(NODE_UNKNOWN, format!("the app knows no node {shown:?}"))
}

/// Writes `bytes` to `path` for this user only: the folder 0700, the file 0600, written beside and moved in place.
pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("the file has no folder"))?;
    std::fs::create_dir_all(dir)?;
    let next = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        options.mode(0o600);
    }
    let mut file = options.open(&next)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A file left from before keeps its mode through `open`.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(&next, path)
}

/// A new id for a node at `host`: its name in `a-z0-9-`, never `local`, not one of `taken`.
fn id_for(host: &str, taken: &[String]) -> String {
    let mut base: String = host
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    base = base.trim_matches('-').chars().take(50).collect();
    while base.contains("--") {
        base = base.replace("--", "-");
    }
    if base.is_empty() || base == LOCAL_ID {
        base = format!("node-{base}").trim_end_matches('-').to_owned();
    }
    let mut id = base.clone();
    let mut n = 2;
    while taken.contains(&id) {
        id = format!("{base}-{n}");
        n += 1;
    }
    id
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Remotes {
    /// A list kept in memory, with secrets in `secrets`.
    pub fn in_memory(secrets: Secrets) -> Self {
        Self {
            inner: Mutex::new(Inner {
                file: None,
                stored: Stored {
                    v: VERSION,
                    ..Stored::default()
                },
                secrets,
                credentials: HashMap::new(),
            }),
        }
    }

    /// Reads the list from `<dir>/nodes.json` (none yet is an empty list) and keeps it there from now on.
    pub fn open(&self, dir: &Path, secrets: Secrets) -> Result<(), CommandError> {
        let file = dir.join(NODES_FILE);
        let stored = match std::fs::read_to_string(&file) {
            Ok(text) => {
                let stored: Stored =
                    serde_json::from_str(&text).map_err(|e| failed("read", &file, e))?;
                if stored.v != VERSION {
                    return Err(failed(
                        "read",
                        &file,
                        format!(
                            "it is version {}; this app reads version {VERSION}",
                            stored.v
                        ),
                    ));
                }
                stored
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Stored {
                v: VERSION,
                ..Stored::default()
            },
            Err(e) => return Err(failed("read", &file, e)),
        };
        let mut inner = self.lock();
        *inner = Inner {
            file: Some(file),
            stored,
            secrets,
            credentials: HashMap::new(),
        };
        Ok(())
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save(inner: &Inner) -> Result<(), CommandError> {
        let Some(file) = &inner.file else {
            return Ok(());
        };
        let text =
            serde_json::to_string_pretty(&inner.stored).map_err(|e| failed("write", file, e))?;
        write_private(file, text.as_bytes()).map_err(|e| failed("write", file, e))
    }

    /// The id of the open node: [`LOCAL_ID`] unless a remote node is chosen (and still known).
    pub fn current(&self) -> String {
        let inner = self.lock();
        match &inner.stored.current {
            Some(id) if inner.stored.remotes.iter().any(|r| &r.id == id) => id.clone(),
            _ => LOCAL_ID.to_owned(),
        }
    }

    /// Whether this machine's node is set up in the app; `None` until the person says.
    pub fn local(&self) -> Option<LocalSetup> {
        self.lock().stored.local
    }

    /// Keeps whether this machine's node is set up.
    pub fn set_local(&self, local: LocalSetup) -> Result<(), CommandError> {
        let mut inner = self.lock();
        let before = inner.stored.clone();
        inner.stored.local = Some(local);
        if let Err(e) = Self::save(&inner) {
            inner.stored = before;
            return Err(e);
        }
        Ok(())
    }

    /// The windows of the last run: where the main one lay, and the others with their nodes.
    pub fn windows(&self) -> (Option<Bounds>, Vec<StoredWindow>) {
        let inner = self.lock();
        (inner.stored.main_bounds, inner.stored.windows.clone())
    }

    /// Keeps the windows for the next start.
    pub fn set_windows(
        &self,
        main_bounds: Option<Bounds>,
        windows: Vec<StoredWindow>,
    ) -> Result<(), CommandError> {
        let mut inner = self.lock();
        if inner.stored.main_bounds == main_bounds && inner.stored.windows == windows {
            return Ok(());
        }
        let before = inner.stored.clone();
        inner.stored.main_bounds = main_bounds;
        inner.stored.windows = windows;
        if let Err(e) = Self::save(&inner) {
            inner.stored = before;
            return Err(e);
        }
        Ok(())
    }

    pub fn list(&self) -> Vec<RemoteNode> {
        self.lock().stored.remotes.clone()
    }

    pub fn get(&self, id: &str) -> Result<RemoteNode, CommandError> {
        self.lock()
            .stored
            .remotes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| unknown(id))
    }

    /// Opens the node `id` ([`LOCAL_ID`] or a remote one) in the window, and keeps the choice.
    pub fn select(&self, id: &str) -> Result<(), CommandError> {
        let mut inner = self.lock();
        let current = if id == LOCAL_ID {
            None
        } else if inner.stored.remotes.iter().any(|r| r.id == id) {
            Some(id.to_owned())
        } else {
            return Err(unknown(id));
        };
        if inner.stored.current != current {
            let before = std::mem::replace(&mut inner.stored.current, current);
            if let Err(e) = Self::save(&inner) {
                inner.stored.current = before;
                return Err(e);
            }
        }
        Ok(())
    }

    /// The address and the credential of the remote node `id`.
    pub async fn credential(&self, id: &str) -> Result<(Address, String), CommandError> {
        let (node, cached, secrets) = {
            let inner = self.lock();
            let node = inner
                .stored
                .remotes
                .iter()
                .find(|r| r.id == id)
                .cloned()
                .ok_or_else(|| unknown(id))?;
            (
                node,
                inner.credentials.get(id).cloned(),
                inner.secrets.clone(),
            )
        };
        let address = Address::parse(&node.address)?;
        if let Some(credential) = cached {
            return Ok((address, credential));
        }
        let key = NodeId::parse(&node.id)?;
        let credential = secrets::blocking(&secrets, move |store| store.get(&key))
            .await
            .map_err(|e| {
                if e.code == SECRET_NOT_FOUND {
                    CommandError::new(
                        NODE_NOT_PAIRED,
                        format!(
                            "the app keeps no credential for {} any more: pair it again with a code of \
                             `kodel web pair` there",
                            node.address
                        ),
                    )
                } else {
                    e
                }
            })?;
        self.lock()
            .credentials
            .insert(node.id.clone(), credential.clone());
        Ok((address, credential))
    }

    /// Keeps a node the app has just paired: its credential in the keychain first, then the node in the list. The window
    /// that paired it opens it (`node_pair`).
    /// A node already known at the same address is the same node paired again: it keeps its id, and its new
    /// credential replaces the old one.
    pub async fn add(
        &self,
        address: &Address,
        name: Option<&str>,
        paired: Paired,
    ) -> Result<RemoteNode, CommandError> {
        let (node, secrets) = {
            let inner = self.lock();
            let known = inner
                .stored
                .remotes
                .iter()
                .find(|r| r.address == address.origin());
            let taken: Vec<String> = inner.stored.remotes.iter().map(|r| r.id.clone()).collect();
            let name = name
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(|n| n.chars().take(80).collect::<String>())
                .or_else(|| known.map(|k| k.name.clone()))
                .unwrap_or_else(|| address.host());
            let node = RemoteNode {
                id: known
                    .map(|k| k.id.clone())
                    .unwrap_or_else(|| id_for(&address.host(), &taken)),
                name,
                address: address.origin().to_owned(),
                device: paired.device.clone(),
                paired_at: now_ms(),
                ssh: None,
            };
            (node, inner.secrets.clone())
        };
        secrets::check_secret(&paired.credential)?;
        let key = NodeId::parse(&node.id)?;
        let credential = paired.credential.clone();
        secrets::blocking(&secrets, move |store| store.set(&key, &credential)).await?;
        let mut inner = self.lock();
        let before = inner.stored.clone();
        inner.stored.remotes.retain(|r| r.id != node.id);
        inner.stored.remotes.push(node.clone());
        if let Err(e) = Self::save(&inner) {
            inner.stored = before;
            return Err(e);
        }
        inner.credentials.insert(node.id.clone(), paired.credential);
        Ok(node)
    }

    /// Keeps a node reached through SSH (installed by the app): no credential, the server and the node's socket there.
    /// A node already known through the same server is the same node.
    pub fn add_ssh(
        &self,
        server: &str,
        socket: &str,
        name: Option<&str>,
    ) -> Result<RemoteNode, CommandError> {
        let mut inner = self.lock();
        let known = inner
            .stored
            .remotes
            .iter()
            .find(|r| r.ssh.as_ref().is_some_and(|s| s.server == server))
            .cloned();
        let taken: Vec<String> = inner.stored.remotes.iter().map(|r| r.id.clone()).collect();
        let host = server
            .rsplit_once('@')
            .map_or(server, |(_, h)| h)
            .split(':')
            .next()
            .unwrap_or(server);
        let node = RemoteNode {
            id: known
                .as_ref()
                .map(|k| k.id.clone())
                .unwrap_or_else(|| id_for(host, &taken)),
            name: name
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(|n| n.chars().take(80).collect())
                .or_else(|| known.as_ref().map(|k| k.name.clone()))
                .unwrap_or_else(|| host.to_owned()),
            address: format!("ssh://{server}"),
            device: String::new(),
            paired_at: now_ms(),
            ssh: Some(SshPlace {
                server: server.to_owned(),
                socket: socket.to_owned(),
            }),
        };
        let before = inner.stored.clone();
        inner.stored.remotes.retain(|r| r.id != node.id);
        inner.stored.remotes.push(node.clone());
        if let Err(e) = Self::save(&inner) {
            inner.stored = before;
            return Err(e);
        }
        Ok(node)
    }

    /// Forgets the remote node `id`: out of the list and its credential out of the keychain. The device stays
    /// paired on the node until a person revokes it there (`kodel web revoke <device>`).
    pub async fn forget(&self, id: &str) -> Result<RemoteNode, CommandError> {
        let node = self.get(id)?;
        if node.ssh.is_none() {
            let secrets = self.lock().secrets.clone();
            let key = NodeId::parse(&node.id)?;
            secrets::blocking(&secrets, move |store| store.delete(&key)).await?;
        }
        let mut inner = self.lock();
        let before = inner.stored.clone();
        inner.stored.remotes.retain(|r| r.id != node.id);
        if inner.stored.current.as_deref() == Some(id) {
            inner.stored.current = None;
        }
        // No node is left to open: the first run asks again where tasks run.
        if inner.stored.remotes.is_empty() && inner.stored.local == Some(LocalSetup::Off) {
            inner.stored.local = None;
        }
        inner.credentials.remove(id);
        if let Err(e) = Self::save(&inner) {
            inner.stored = before;
            return Err(e);
        }
        Ok(node)
    }
}

/// The app's data folder: [`DATA_DIR_ENV`] when it is set (an absolute path), else `system`.
pub fn data_dir(
    lookup: impl Fn(&str) -> Option<String>,
    system: Option<PathBuf>,
) -> Option<PathBuf> {
    lookup(DATA_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or(system)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{MemoryStore, SecretStore};
    use std::sync::Arc;

    fn paired(device: &str, credential: &str) -> Paired {
        Paired {
            device: device.into(),
            credential: credential.into(),
        }
    }

    fn block<T>(f: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(f)
    }

    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("kdr-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            Self(dir)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn ids_are_names_of_the_host_and_never_local() {
        assert_eq!(id_for("Node.Example.com", &[]), "node-example-com");
        assert_eq!(id_for("192.168.1.2", &[]), "192-168-1-2");
        assert_eq!(id_for("::1", &[]), "1");
        assert_eq!(id_for("local", &[]), "node-local");
        assert_eq!(id_for("", &[]), "node");
        assert_eq!(id_for("a.b", &["a-b".into(), "a-b-2".into()]), "a-b-3");
        for host in ["x".repeat(300), "-a-".into(), "é.example".into()] {
            assert!(NodeId::parse(&id_for(&host, &[])).is_ok(), "{host}");
        }
    }

    #[test]
    fn a_paired_node_is_kept_without_its_secret_and_opened() {
        let dir = Dir::new("keep");
        let store = Arc::new(MemoryStore::new());
        let remotes = Remotes::default();
        remotes
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        assert_eq!(remotes.current(), LOCAL_ID);
        let address = Address::parse("https://node.example.com:8443").unwrap();
        let node =
            block(remotes.add(&address, Some(" Build box "), paired("d1", "d1.secret"))).unwrap();
        assert_eq!(node.id, "node-example-com");
        assert_eq!(node.name, "Build box");
        // The window that paired it opens it (`node_pair`): adding it opens nothing.
        assert_eq!(remotes.current(), LOCAL_ID);
        remotes.select(&node.id).unwrap();
        assert_eq!(remotes.current(), "node-example-com");
        let text = std::fs::read_to_string(dir.0.join(NODES_FILE)).unwrap();
        assert!(!text.contains("d1.secret"), "{text}");
        assert!(text.contains("https://node.example.com:8443"), "{text}");
        assert_eq!(
            store
                .get(&NodeId::parse("node-example-com").unwrap())
                .unwrap(),
            "d1.secret"
        );
        // Read again from the file, with the secret from the store.
        let again = Remotes::default();
        again
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        assert_eq!(again.current(), "node-example-com");
        let (addr, credential) = block(again.credential("node-example-com")).unwrap();
        assert_eq!(addr, address);
        assert_eq!(credential, "d1.secret");
        // Paired again at the same address: the same id, the new credential.
        let node = block(again.add(&address, None, paired("d2", "d2.secret"))).unwrap();
        assert_eq!(
            (node.id.as_str(), node.name.as_str()),
            ("node-example-com", "Build box")
        );
        assert_eq!(
            block(again.credential("node-example-com")).unwrap().1,
            "d2.secret"
        );
        assert_eq!(again.list().len(), 1);
    }

    #[test]
    fn choosing_and_forgetting_a_node() {
        let dir = Dir::new("forget");
        let store = Arc::new(MemoryStore::new());
        let remotes = Remotes::default();
        remotes
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        let a = Address::parse("https://a.example").unwrap();
        let b = Address::parse("http://192.168.1.9:4317").unwrap();
        block(remotes.add(&a, None, paired("da", "da.x"))).unwrap();
        block(remotes.add(&b, None, paired("db", "db.x"))).unwrap();
        remotes.select("192-168-1-9").unwrap();
        assert_eq!(remotes.current(), "192-168-1-9");
        remotes.select("a-example").unwrap();
        assert_eq!(remotes.current(), "a-example");
        remotes.select(LOCAL_ID).unwrap();
        assert_eq!(remotes.current(), LOCAL_ID);
        assert_eq!(remotes.select("nope").unwrap_err().code, NODE_UNKNOWN);
        remotes.select("a-example").unwrap();
        let gone = block(remotes.forget("a-example")).unwrap();
        assert_eq!(gone.device, "da");
        assert_eq!(remotes.current(), LOCAL_ID);
        assert!(!store.has(&NodeId::parse("a-example").unwrap()).unwrap());
        assert_eq!(
            block(remotes.credential("a-example")).unwrap_err().code,
            NODE_UNKNOWN
        );
        assert_eq!(
            block(remotes.forget("a-example")).unwrap_err().code,
            NODE_UNKNOWN
        );
        assert_eq!(remotes.list().len(), 1);
    }

    #[test]
    fn a_lost_secret_asks_for_a_new_pairing_and_a_failing_keychain_keeps_nothing() {
        let dir = Dir::new("lost");
        let store = Arc::new(MemoryStore::new());
        let remotes = Remotes::default();
        remotes
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        let a = Address::parse("https://a.example").unwrap();
        block(remotes.add(&a, None, paired("da", "da.x"))).unwrap();
        store.delete(&NodeId::parse("a-example").unwrap()).unwrap();
        let fresh = Remotes::default();
        fresh
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        assert_eq!(
            block(fresh.credential("a-example")).unwrap_err().code,
            NODE_NOT_PAIRED
        );
        store.fail_with(secrets::SECRET_STORE_LOCKED);
        let b = Address::parse("https://b.example").unwrap();
        assert_eq!(
            block(fresh.add(&b, None, paired("db", "db.x")))
                .unwrap_err()
                .code,
            secrets::SECRET_STORE_LOCKED
        );
        assert_eq!(fresh.list().len(), 1);
    }

    #[test]
    fn the_list_file_is_private_and_a_foreign_one_is_refused() {
        let dir = Dir::new("file");
        let remotes = Remotes::default();
        remotes.open(&dir.0, Secrets::memory()).unwrap();
        let a = Address::parse("https://a.example").unwrap();
        block(remotes.add(&a, None, paired("da", "da.x"))).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.0.join(NODES_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::write(dir.0.join(NODES_FILE), r#"{"v":2,"remotes":[]}"#).unwrap();
        assert_eq!(
            Remotes::default()
                .open(&dir.0, Secrets::memory())
                .unwrap_err()
                .code,
            NODES_STORE_FAILED
        );
    }

    #[test]
    fn the_data_folder_can_be_named() {
        let env = |v: &'static str| move |name: &str| (name == DATA_DIR_ENV).then(|| v.to_owned());
        let system = Some(PathBuf::from("/sys/app"));
        assert_eq!(
            data_dir(env("/tmp/d"), system.clone()),
            Some("/tmp/d".into())
        );
        assert_eq!(data_dir(env(""), system.clone()), system);
        assert_eq!(data_dir(env("rel"), system.clone()), system);
    }

    #[test]
    fn tasknshz_the_local_setup_is_kept_and_cleared_when_no_node_is_left() {
        let dir = Dir::new("local-setup");
        let remotes = Remotes::default();
        remotes.open(&dir.0, Secrets::memory()).unwrap();
        assert_eq!(remotes.local(), None);
        remotes.set_local(LocalSetup::Off).unwrap();
        let again = Remotes::default();
        again.open(&dir.0, Secrets::memory()).unwrap();
        assert_eq!(again.local(), Some(LocalSetup::Off));
        let text = std::fs::read_to_string(dir.0.join(NODES_FILE)).unwrap();
        assert!(text.contains("\"local\": \"off\""), "{text}");
        let address = Address::parse("https://a.example").unwrap();
        let id = block(again.add(&address, None, paired("d", "d.c1")))
            .unwrap()
            .id;
        block(again.forget(&id)).unwrap();
        assert_eq!(
            again.local(),
            None,
            "no node is left: the first run asks again"
        );
        again.set_local(LocalSetup::On).unwrap();
        assert_eq!(again.local(), Some(LocalSetup::On));
    }

    #[test]
    fn tasknshz_a_node_reached_through_ssh_is_kept_without_a_credential() {
        let dir = Dir::new("ssh-node");
        let store = Arc::new(MemoryStore::new());
        let remotes = Remotes::default();
        remotes
            .open(&dir.0, Secrets::new(Arc::clone(&store)))
            .unwrap();
        let node = remotes
            .add_ssh(
                "deploy@kodel-box:2222",
                "/home/deploy/.kodel/run/node.sock",
                None,
            )
            .unwrap();
        assert_eq!(node.id, "kodel-box");
        assert_eq!(node.name, "kodel-box");
        assert_eq!(node.address, "ssh://deploy@kodel-box:2222");
        // The same server again is the same node.
        let again = remotes
            .add_ssh(
                "deploy@kodel-box:2222",
                "/home/deploy/.kodel/run/node.sock",
                Some("Box"),
            )
            .unwrap();
        assert_eq!(again.id, node.id);
        assert_eq!(remotes.list().len(), 1);
        let text = std::fs::read_to_string(dir.0.join(NODES_FILE)).unwrap();
        assert!(
            text.contains("\"socket\": \"/home/deploy/.kodel/run/node.sock\""),
            "{text}"
        );
        assert!(!store.has(&NodeId::parse(&node.id).unwrap()).unwrap());
        block(remotes.forget(&node.id)).unwrap();
        assert!(remotes.list().is_empty());
    }
}
