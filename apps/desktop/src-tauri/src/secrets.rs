//! One secret per remote node (the credential of the device the app paired there), kept in the keychain of the
//! system: the Keychain on macOS, the Secret Service (GNOME Keyring, KWallet) on Linux. Where Linux has no Secret
//! Service, in a file of the app's data folder that only this user can read ([`FileStore`], 0600). Never in the
//! window: no command hands a secret to it; Rust reads it to add it to a call (`src/node/remote.rs`).
//!
//! The app reaches the keychain through [`SecretStore`], so tests use [`MemoryStore`] and the app
//! [`KeychainStore`]. An item is named by [`SERVICE`] and `node:<id>`, and the id is checked first
//! ([`NodeId`]).

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::error::CommandError;

/// The service every item of the app is stored under: the app's identifier (`tauri.conf.json`).
pub const SERVICE: &str = "ai.kodel.desktop";

/// `file`: keep the secrets in the app's data folder rather than in the keychain ([`Secrets::for_app`]).
pub const STORE_ENV: &str = "KODEL_DESKTOP_SECRET_STORE";
/// The file of [`FileStore`] in the app's data folder.
pub const SECRETS_FILE: &str = "secrets.json";

/// The longest secret the app stores. A device token is far shorter; the limit keeps a bug from writing
/// megabytes into the keychain.
pub const MAX_SECRET_LEN: usize = 4096;

pub const SECRET_NOT_FOUND: &str = "SECRET_NOT_FOUND";
pub const SECRET_STORE_LOCKED: &str = "SECRET_STORE_LOCKED";
pub const SECRET_STORE_DENIED: &str = "SECRET_STORE_DENIED";
pub const SECRET_STORE_UNAVAILABLE: &str = "SECRET_STORE_UNAVAILABLE";
pub const SECRET_STORE_FAILED: &str = "SECRET_STORE_FAILED";
pub const SECRET_BAD_NODE_ID: &str = "SECRET_BAD_NODE_ID";
pub const SECRET_BAD_VALUE: &str = "SECRET_BAD_VALUE";

/// The id of a node as the keychain sees it: 1 to 63 of `a-z`, `0-9` and `-`, starting with a letter or a
/// digit. The desktop names its nodes; this is the shape it must give them.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct NodeId(String);

impl NodeId {
    pub fn parse(id: &str) -> Result<Self, CommandError> {
        let valid = (1..=63).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && !id.starts_with('-');
        if valid {
            Ok(Self(id.to_owned()))
        } else {
            let shown: String = id.chars().take(70).collect();
            Err(CommandError::new(
                SECRET_BAD_NODE_ID,
                format!(
                    "{shown:?} is not a node id: 1 to 63 of a-z, 0-9 and '-', not starting with '-'"
                ),
            ))
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The account of the node's item in the keychain.
    pub fn account(&self) -> String {
        format!("node:{}", self.0)
    }
}

/// Refuses a secret the app would not have been given by a node: empty, too long, or with a control
/// character (a token is printable text; a newline means it was pasted with more than the token).
pub fn check_secret(secret: &str) -> Result<(), CommandError> {
    let problem = if secret.is_empty() {
        Some("the secret is empty".to_owned())
    } else if secret.len() > MAX_SECRET_LEN {
        Some(format!("the secret is longer than {MAX_SECRET_LEN} bytes"))
    } else if secret.chars().any(char::is_control) {
        Some("the secret contains a control character".to_owned())
    } else {
        None
    };
    match problem {
        Some(message) => Err(CommandError::new(SECRET_BAD_VALUE, message)),
        None => Ok(()),
    }
}

/// Where the secrets of the nodes are kept. Every call may block (a keychain can ask the person to unlock
/// it), so the commands call it off the async runtime.
pub trait SecretStore: Send + Sync {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError>;
    /// The secret of `node`, or `SECRET_NOT_FOUND`.
    fn get(&self, node: &NodeId) -> Result<String, CommandError>;
    /// Removes the secret of `node`; `Ok(false)` when there was none.
    fn delete(&self, node: &NodeId) -> Result<bool, CommandError>;

    /// Whether `node` has a secret. The default reads it and drops it; a store that can tell without reading
    /// overrides it.
    fn has(&self, node: &NodeId) -> Result<bool, CommandError> {
        match self.get(node) {
            Ok(_) => Ok(true),
            Err(e) if e.code == SECRET_NOT_FOUND => Ok(false),
            Err(e) => Err(e),
        }
    }
}

/// A shared store is a store: a test keeps one handle and gives the app another.
impl<T: SecretStore + ?Sized> SecretStore for Arc<T> {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        (**self).set(node, secret)
    }
    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        (**self).get(node)
    }
    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        (**self).delete(node)
    }
    fn has(&self, node: &NodeId) -> Result<bool, CommandError> {
        (**self).has(node)
    }
}

/// The store the commands use, as Tauri state.
#[derive(Clone)]
pub struct Secrets(Arc<dyn SecretStore>);

impl Secrets {
    pub fn new(store: impl SecretStore + 'static) -> Self {
        Self(Arc::new(store))
    }

    /// The keychain of this system.
    pub fn keychain() -> Self {
        Self::new(KeychainStore::new())
    }

    /// Secrets in memory: a test, or an app that keeps none.
    pub fn memory() -> Self {
        Self::new(MemoryStore::new())
    }

    /// The store of the app in its data folder `dir`: the keychain; on Linux, the file `<dir>/secrets.json` where
    /// no Secret Service runs ([`FallbackStore`]); the file alone with `KODEL_DESKTOP_SECRET_STORE=file` (development
    /// builds, whose keychain asks again after each build, and the end-to-end tests).
    pub fn for_app(dir: &Path, lookup: impl Fn(&str) -> Option<String>) -> Self {
        let file = FileStore::new(dir.join(SECRETS_FILE));
        if lookup(STORE_ENV).as_deref() == Some("file") {
            return Self::new(file);
        }
        if cfg!(target_os = "linux") {
            Self::new(FallbackStore {
                keychain: KeychainStore::new(),
                file,
            })
        } else {
            Self::keychain()
        }
    }

    pub fn store(&self) -> Arc<dyn SecretStore> {
        Arc::clone(&self.0)
    }
}

/// Runs `call` on the store off the async runtime: a keychain call can block while the system asks the person
/// to unlock it or to allow access.
pub async fn blocking<T, F>(secrets: &Secrets, call: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce(&dyn SecretStore) -> Result<T, CommandError> + Send + 'static,
{
    let store = secrets.store();
    tauri::async_runtime::spawn_blocking(move || call(store.as_ref()))
        .await
        .map_err(|e| {
            CommandError::new(
                SECRET_STORE_FAILED,
                format!("the keychain call did not finish: {e}"),
            )
        })?
}

pub fn not_found(node: &NodeId) -> CommandError {
    CommandError::new(
        SECRET_NOT_FOUND,
        format!("no secret is stored for node {}", node.as_str()),
    )
}

/// Secrets in memory, for tests. [`MemoryStore::fail_with`] makes every call fail with a given code, to test
/// how a failure of the keychain reaches the frontend.
#[derive(Default)]
pub struct MemoryStore {
    secrets: Mutex<HashMap<NodeId, String>>,
    failure: Mutex<Option<CommandError>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn fail_with(&self, code: &'static str) {
        *self.failure.lock().expect("the lock is not poisoned") = Some(CommandError::new(
            code,
            format!("the store fails with {code}"),
        ));
    }

    fn check(&self) -> Result<(), CommandError> {
        match &*self.failure.lock().expect("the lock is not poisoned") {
            Some(e) => Err(e.clone()),
            None => Ok(()),
        }
    }
}

impl SecretStore for MemoryStore {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        self.check()?;
        self.secrets
            .lock()
            .expect("the lock is not poisoned")
            .insert(node.clone(), secret.to_owned());
        Ok(())
    }

    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        self.check()?;
        self.secrets
            .lock()
            .expect("the lock is not poisoned")
            .get(node)
            .cloned()
            .ok_or_else(|| not_found(node))
    }

    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        self.check()?;
        Ok(self
            .secrets
            .lock()
            .expect("the lock is not poisoned")
            .remove(node)
            .is_some())
    }
}

/// Secrets in one JSON file that only this user may read or write (0600, in a folder of 0700), written whole to a
/// file beside it and moved in place. For a Linux session without a Secret Service, and the end-to-end tests.
pub struct FileStore {
    path: PathBuf,
    lock: Mutex<()>,
}

impl FileStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            lock: Mutex::new(()),
        }
    }

    fn failed(&self, what: &str, e: impl std::fmt::Display) -> CommandError {
        CommandError::new(
            SECRET_STORE_FAILED,
            format!("cannot {what} {}: {e}", self.path.display()),
        )
    }

    fn read(&self) -> Result<BTreeMap<String, String>, CommandError> {
        match std::fs::read_to_string(&self.path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| self.failed("read", e)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(self.failed("read", e)),
        }
    }

    fn write(&self, items: &BTreeMap<String, String>) -> Result<(), CommandError> {
        let text = serde_json::to_string_pretty(items).map_err(|e| self.failed("write", e))?;
        crate::node::remotes::write_private(&self.path, text.as_bytes())
            .map_err(|e| self.failed("write", e))
    }
}

impl SecretStore for FileStore {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut items = self.read()?;
        items.insert(node.account(), secret.to_owned());
        self.write(&items)
    }

    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.read()?
            .remove(&node.account())
            .ok_or_else(|| not_found(node))
    }

    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        let mut items = self.read()?;
        let had = items.remove(&node.account()).is_some();
        if had {
            self.write(&items)?;
        }
        Ok(had)
    }
}

/// The keychain, and the file where the system has no keychain to keep a secret in (`SECRET_STORE_UNAVAILABLE`):
/// a secret is written to the file only then, and read from it when the keychain has none or is not there.
pub struct FallbackStore<K: SecretStore> {
    pub keychain: K,
    pub file: FileStore,
}

impl<K: SecretStore> SecretStore for FallbackStore<K> {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        match self.keychain.set(node, secret) {
            Err(e) if e.code == SECRET_STORE_UNAVAILABLE => self.file.set(node, secret),
            Ok(()) => {
                // An older copy in the file would be read when the keychain is away.
                let _ = self.file.delete(node);
                Ok(())
            }
            other => other,
        }
    }

    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        match self.keychain.get(node) {
            Err(e) if e.code == SECRET_NOT_FOUND || e.code == SECRET_STORE_UNAVAILABLE => self
                .file
                .get(node)
                .map_err(|f| if f.code == SECRET_NOT_FOUND { e } else { f }),
            other => other,
        }
    }

    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        let in_file = self.file.delete(node)?;
        match self.keychain.delete(node) {
            Err(e) if e.code == SECRET_STORE_UNAVAILABLE => Ok(in_file),
            Ok(in_keychain) => Ok(in_keychain || in_file),
            Err(e) => Err(e),
        }
    }
}

/// The keychain of the system, through `keyring-core` and the store of the platform. The store is opened on
/// first use and kept, so an app started without a Secret Service starts all the same and says so only when
/// a secret is asked for; a store that failed to open is tried again on the next call.
pub struct KeychainStore {
    service: String,
    store: Mutex<Option<Arc<keyring_core::CredentialStore>>>,
}

impl Default for KeychainStore {
    fn default() -> Self {
        Self::new()
    }
}

impl KeychainStore {
    pub fn new() -> Self {
        Self::with_service(SERVICE)
    }

    /// A store under another service name: the test against the real keychain uses its own, so it never
    /// touches the app's items.
    pub fn with_service(service: &str) -> Self {
        Self {
            service: service.to_owned(),
            store: Mutex::new(None),
        }
    }

    fn entry(&self, node: &NodeId) -> Result<keyring_core::Entry, CommandError> {
        let store = {
            let mut slot = self.store.lock().expect("the lock is not poisoned");
            match &*slot {
                Some(store) => Arc::clone(store),
                None => {
                    let store = platform::open().map_err(|e| keyring_error(node, e))?;
                    *slot = Some(Arc::clone(&store));
                    store
                }
            }
        };
        keyring_core::Entry::new_in_store(&store, &self.service, &node.account())
            .map_err(|e| keyring_error(node, e))
    }
}

impl SecretStore for KeychainStore {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        self.entry(node)?
            .set_password(secret)
            .map_err(|e| keyring_error(node, e))
    }

    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        self.entry(node)?
            .get_password()
            .map_err(|e| keyring_error(node, e))
    }

    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        match self.entry(node)?.delete_credential() {
            Ok(()) => Ok(true),
            Err(keyring_core::Error::NoEntry) => Ok(false),
            Err(e) => Err(keyring_error(node, e)),
        }
    }
}

/// Turns an error of the keychain into a stable code. The message names the node and the kind of failure,
/// never the secret; the text of the platform is kept only where it says what went wrong.
pub fn keyring_error(node: &NodeId, err: keyring_core::Error) -> CommandError {
    use keyring_core::Error as E;
    let node = node.as_str();
    let code = match &err {
        E::NoEntry => return not_found(&NodeId(node.to_owned())),
        E::NoStorageAccess(platform) | E::PlatformFailure(platform) => platform::classify(
            platform.as_ref(),
        )
        .unwrap_or(if matches!(err, E::NoStorageAccess(_)) {
            SECRET_STORE_DENIED
        } else {
            SECRET_STORE_FAILED
        }),
        E::NoDefaultStore => SECRET_STORE_UNAVAILABLE,
        _ => SECRET_STORE_FAILED,
    };
    let what = match code {
        SECRET_STORE_LOCKED => "the keychain is locked",
        SECRET_STORE_DENIED => "the keychain refused access",
        SECRET_STORE_UNAVAILABLE => platform::UNAVAILABLE,
        _ => "the keychain failed",
    };
    CommandError::new(code, format!("{what} (node {node}): {err}"))
}

#[cfg(target_os = "macos")]
mod platform {
    use std::sync::Arc;

    use super::{SECRET_STORE_DENIED, SECRET_STORE_LOCKED};

    pub const UNAVAILABLE: &str = "the keychain is not available";

    pub fn open() -> keyring_core::Result<Arc<keyring_core::CredentialStore>> {
        let store: Arc<keyring_core::CredentialStore> =
            apple_native_keyring_store::keychain::Store::new()?;
        Ok(store)
    }

    /// The codes of `Security.framework` (`SecBase.h`) that say more than "failed".
    pub fn classify(err: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
        let code = err
            .downcast_ref::<security_framework::base::Error>()?
            .code();
        match code {
            // errSecInteractionNotAllowed: the keychain is locked and no one may be asked to unlock it.
            -25308 => Some(SECRET_STORE_LOCKED),
            // userCanceledErr, errSecAuthFailed: the person said no, or gave a wrong password.
            -128 | -25293 => Some(SECRET_STORE_DENIED),
            _ => None,
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use std::collections::HashMap;
    use std::sync::Arc;

    use super::{SECRET_STORE_DENIED, SECRET_STORE_LOCKED, SECRET_STORE_UNAVAILABLE};

    pub const UNAVAILABLE: &str = "no Secret Service with a default keyring runs in this session \
         (install and start GNOME Keyring or KWallet, and let it create its default keyring)";

    pub fn open() -> keyring_core::Result<Arc<keyring_core::CredentialStore>> {
        // A bus that accepts the connection but never answers would hang the call without a limit.
        let config = HashMap::from([("connect-timeout", "5")]);
        let store: Arc<keyring_core::CredentialStore> =
            dbus_secret_service_keyring_store::Store::new_with_configuration(&config)?;
        Ok(store)
    }

    pub fn classify(err: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
        use dbus_secret_service::Error as E;
        match err.downcast_ref::<E>()? {
            E::Locked => Some(SECRET_STORE_LOCKED),
            E::Prompt => Some(SECRET_STORE_DENIED),
            // No default collection: the service runs but has no keyring to keep the item in, and could not
            // ask the person to create one.
            E::Unavailable | E::NoResult => Some(SECRET_STORE_UNAVAILABLE),
            // A service that did not answer in time or dropped the call (`NoReply`, `Disconnected`) is there but
            // failed this once: that is no reason to keep a credential in the file in plain text from now on, so
            // it falls to "failed" below.
            E::Dbus(e) => match e.name() {
                // No bus, or nothing on it that serves org.freedesktop.secrets.
                Some(
                    "org.freedesktop.DBus.Error.ServiceUnknown"
                    | "org.freedesktop.DBus.Error.NoServer"
                    | "org.freedesktop.DBus.Error.FileNotFound"
                    | "org.freedesktop.DBus.Error.NotSupported"
                    | "org.freedesktop.DBus.Error.Spawn.ExecFailed"
                    | "org.freedesktop.DBus.Error.Spawn.ChildExited",
                ) => Some(SECRET_STORE_UNAVAILABLE),
                Some("org.freedesktop.DBus.Error.AccessDenied") => Some(SECRET_STORE_DENIED),
                Some("org.freedesktop.Secret.Error.IsLocked") => Some(SECRET_STORE_LOCKED),
                _ => None,
            },
            _ => None,
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod platform {
    use std::sync::Arc;

    pub const UNAVAILABLE: &str = "this system has no keychain the app can use yet";

    pub fn open() -> keyring_core::Result<Arc<keyring_core::CredentialStore>> {
        Err(keyring_core::Error::NoDefaultStore)
    }

    pub fn classify(_err: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str) -> NodeId {
        NodeId::parse(id).expect("a valid id")
    }

    #[test]
    fn node_ids_are_short_lowercase_names() {
        for good in ["local", "a", "node-1", "0", &"x".repeat(63)] {
            assert_eq!(NodeId::parse(good).unwrap().as_str(), good);
        }
        for bad in [
            "",
            "-local",
            "Local",
            "node_1",
            "node.1",
            "node 1",
            "node/1",
            "nóde",
            "node\n",
            &"x".repeat(64),
        ] {
            assert_eq!(
                NodeId::parse(bad).unwrap_err().code,
                SECRET_BAD_NODE_ID,
                "{bad:?}"
            );
        }
    }

    #[test]
    fn the_account_names_the_node() {
        assert_eq!(node("local").account(), "node:local");
    }

    #[test]
    fn secrets_must_be_printable_and_bounded() {
        assert!(check_secret("kd_abc.DEF-123").is_ok());
        assert!(check_secret(&"t".repeat(MAX_SECRET_LEN)).is_ok());
        for bad in [
            String::new(),
            "t".repeat(MAX_SECRET_LEN + 1),
            "token\n".to_owned(),
            "to\0ken".to_owned(),
            "tok\ten".to_owned(),
        ] {
            assert_eq!(check_secret(&bad).unwrap_err().code, SECRET_BAD_VALUE);
        }
    }

    #[test]
    fn the_memory_store_keeps_one_secret_per_node() {
        let store = MemoryStore::new();
        let (a, b) = (node("a"), node("b"));
        assert!(!store.has(&a).unwrap());
        assert_eq!(store.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        store.set(&a, "one").unwrap();
        store.set(&b, "two").unwrap();
        store.set(&a, "three").unwrap();
        assert_eq!(store.get(&a).unwrap(), "three");
        assert_eq!(store.get(&b).unwrap(), "two");
        assert!(store.has(&a).unwrap());
        assert!(store.delete(&a).unwrap());
        assert!(!store.delete(&a).unwrap());
        assert!(!store.has(&a).unwrap());
        assert_eq!(store.get(&b).unwrap(), "two");
    }

    #[test]
    fn the_file_store_keeps_its_secrets_for_this_user_only() {
        let dir = std::env::temp_dir().join(format!("kds-{}-file", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = FileStore::new(dir.join("data").join(SECRETS_FILE));
        let (a, b) = (node("a"), node("b"));
        assert_eq!(store.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        assert!(!store.delete(&a).unwrap());
        store.set(&a, "one").unwrap();
        store.set(&b, "two").unwrap();
        store.set(&a, "three").unwrap();
        assert_eq!(store.get(&a).unwrap(), "three");
        assert_eq!(
            FileStore::new(dir.join("data").join(SECRETS_FILE))
                .get(&b)
                .unwrap(),
            "two"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&dir.join("data").join(SECRETS_FILE)), 0o600);
            assert_eq!(mode(&dir.join("data")), 0o700);
        }
        assert!(store.delete(&a).unwrap());
        assert_eq!(store.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        std::fs::write(dir.join("data").join(SECRETS_FILE), "not json").unwrap();
        assert_eq!(store.get(&b).unwrap_err().code, SECRET_STORE_FAILED);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_fallback_uses_the_file_only_where_no_keychain_is_there() {
        let dir = std::env::temp_dir().join(format!("kds-{}-fallback", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let a = node("a");
        // A keychain that is there: the file stays empty.
        let there = FallbackStore {
            keychain: MemoryStore::new(),
            file: FileStore::new(dir.join(SECRETS_FILE)),
        };
        there.set(&a, "k").unwrap();
        assert_eq!(there.get(&a).unwrap(), "k");
        assert_eq!(there.file.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        // No Secret Service: the file keeps it, and it is read back from there.
        let away = FallbackStore {
            keychain: MemoryStore::new(),
            file: FileStore::new(dir.join(SECRETS_FILE)),
        };
        away.keychain.fail_with(SECRET_STORE_UNAVAILABLE);
        away.set(&a, "f").unwrap();
        assert_eq!(away.get(&a).unwrap(), "f");
        assert!(away.delete(&a).unwrap());
        // Not in the file, and the keychain cannot say: that it is away is said, not that there is none.
        assert_eq!(away.get(&a).unwrap_err().code, SECRET_STORE_UNAVAILABLE);
        assert_eq!(away.file.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        // A locked keychain is said, not worked around.
        let locked = FallbackStore {
            keychain: MemoryStore::new(),
            file: FileStore::new(dir.join(SECRETS_FILE)),
        };
        locked.keychain.fail_with(SECRET_STORE_LOCKED);
        assert_eq!(locked.set(&a, "x").unwrap_err().code, SECRET_STORE_LOCKED);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failing_store_fails_every_call_with_its_code() {
        let store = MemoryStore::new();
        store.fail_with(SECRET_STORE_LOCKED);
        let a = node("a");
        assert_eq!(store.set(&a, "x").unwrap_err().code, SECRET_STORE_LOCKED);
        assert_eq!(store.get(&a).unwrap_err().code, SECRET_STORE_LOCKED);
        assert_eq!(store.has(&a).unwrap_err().code, SECRET_STORE_LOCKED);
        assert_eq!(store.delete(&a).unwrap_err().code, SECRET_STORE_LOCKED);
    }

    #[test]
    fn keyring_errors_get_stable_codes_and_never_carry_the_secret() {
        let a = node("a");
        assert_eq!(
            keyring_error(&a, keyring_core::Error::NoEntry).code,
            SECRET_NOT_FOUND
        );
        assert_eq!(
            keyring_error(&a, keyring_core::Error::NoDefaultStore).code,
            SECRET_STORE_UNAVAILABLE
        );
        let other: Box<dyn std::error::Error + Send + Sync> = "something".into();
        assert_eq!(
            keyring_error(&a, keyring_core::Error::NoStorageAccess(other)).code,
            SECRET_STORE_DENIED
        );
        let other: Box<dyn std::error::Error + Send + Sync> = "something".into();
        let err = keyring_error(&a, keyring_core::Error::PlatformFailure(other));
        assert_eq!(err.code, SECRET_STORE_FAILED);
        assert!(err.message.contains("node a"), "{}", err.message);
        let err = keyring_error(
            &a,
            keyring_core::Error::BadEncoding(b"hunter2\xff".to_vec()),
        );
        assert_eq!(err.code, SECRET_STORE_FAILED);
        assert!(!err.message.contains("hunter2"), "{}", err.message);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_codes_for_a_locked_keychain_and_a_refusal() {
        use security_framework::base::Error;
        let wrap = |code: i32| -> keyring_core::Error {
            keyring_core::Error::PlatformFailure(Box::new(Error::from_code(code)))
        };
        let a = node("a");
        assert_eq!(keyring_error(&a, wrap(-25308)).code, SECRET_STORE_LOCKED);
        assert_eq!(keyring_error(&a, wrap(-128)).code, SECRET_STORE_DENIED);
        assert_eq!(keyring_error(&a, wrap(-25293)).code, SECRET_STORE_DENIED);
        assert_eq!(keyring_error(&a, wrap(-1)).code, SECRET_STORE_FAILED);
        let denied = keyring_core::Error::NoStorageAccess(Box::new(Error::from_code(-25244)));
        assert_eq!(keyring_error(&a, denied).code, SECRET_STORE_DENIED);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_codes_for_a_locked_collection_a_dismissed_prompt_and_no_service() {
        use dbus_secret_service::Error;
        let wrap = |e: Error| keyring_core::Error::PlatformFailure(Box::new(e));
        let a = node("a");
        assert_eq!(
            keyring_error(&a, wrap(Error::Locked)).code,
            SECRET_STORE_LOCKED
        );
        assert_eq!(
            keyring_error(&a, wrap(Error::Prompt)).code,
            SECRET_STORE_DENIED
        );
        assert_eq!(
            keyring_error(&a, wrap(Error::Unavailable)).code,
            SECRET_STORE_UNAVAILABLE
        );
        assert_eq!(
            keyring_error(
                &a,
                keyring_core::Error::NoStorageAccess(Box::new(Error::NoResult))
            )
            .code,
            SECRET_STORE_UNAVAILABLE
        );
        let unknown = dbus::Error::new_custom("org.freedesktop.DBus.Error.ServiceUnknown", "gone");
        assert_eq!(
            keyring_error(&a, wrap(Error::Dbus(unknown))).code,
            SECRET_STORE_UNAVAILABLE
        );
        assert_eq!(
            keyring_error(&a, wrap(Error::Parse)).code,
            SECRET_STORE_FAILED
        );
        // A service that is there but did not answer this once is not one that is missing: no fallback to the file.
        for name in [
            "org.freedesktop.DBus.Error.NoReply",
            "org.freedesktop.DBus.Error.Disconnected",
        ] {
            let transient = dbus::Error::new_custom(name, "later");
            assert_eq!(
                keyring_error(&a, wrap(Error::Dbus(transient))).code,
                SECRET_STORE_FAILED,
                "{name}"
            );
        }
    }

    /// Against the real keychain of this machine, under a service of its own. Runs only with
    /// `KODEL_DESKTOP_KEYCHAIN_TEST=1` (`docs/desktop.md`): on macOS it may ask to allow access, and headless
    /// Linux has a Secret Service only when one was started.
    #[test]
    fn the_real_keychain_round_trip() {
        if std::env::var("KODEL_DESKTOP_KEYCHAIN_TEST").as_deref() != Ok("1") {
            eprintln!("skipped: set KODEL_DESKTOP_KEYCHAIN_TEST=1 to test the real keychain");
            return;
        }
        let store = KeychainStore::with_service("ai.kodel.desktop.test");
        let a = node(&format!("test-{}", std::process::id()));
        let _ = store.delete(&a);
        assert!(!store.has(&a).unwrap());
        assert_eq!(store.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
        store.set(&a, "first").unwrap();
        store.set(&a, "second").unwrap();
        assert_eq!(store.get(&a).unwrap(), "second");
        assert!(store.has(&a).unwrap());
        assert!(store.delete(&a).unwrap());
        assert!(!store.delete(&a).unwrap());
        assert!(!store.has(&a).unwrap());
    }
}
