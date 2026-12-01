//! The window's way to its node: HTTP/1.1 over the node's unix socket, `<state base>/run/node.sock`
//! (TASK-E63M). A request on that socket is the local person: the socket's folder is 0700, so only this OS
//! user reaches it, and no device, token or cookie is involved anywhere. The webview cannot open a unix
//! socket, and its CSP allows nothing but IPC, so every call of the window to the node goes through the
//! commands `node_fetch` and `node_stream_open` here, which take only the paths of the node's route table
//! for a device ([`routes`]).

pub mod client;
pub mod routes;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use crate::error::{BAD_NODE_SOCKET, CommandError};

/// Names the socket itself: for development and the tests, which run a fake node in a temporary folder.
pub const SOCKET_ENV: &str = "KODEL_DESKTOP_NODE_SOCKET";
/// The state base of `kodel` (`packages/local/src/storage-paths.ts`, `resolveBase`).
pub const STATE_DIR_ENV: &str = "KODEL_STATE_DIR";

/// The socket of the node of this user: `KODEL_DESKTOP_NODE_SOCKET`, else `<state base>/run/node.sock`, where
/// the state base is found by the rule of `kodel` (`KODEL_STATE_DIR`, an absolute path, else `~/.kodel`), so the
/// app finds the node that a `kodel daemon` started in the same environment listens on.
pub fn socket_from(lookup: impl Fn(&str) -> Option<String>) -> Result<PathBuf, CommandError> {
    let given = |name: &str| lookup(name).filter(|v| !v.is_empty());
    if let Some(socket) = given(SOCKET_ENV) {
        let path = PathBuf::from(&socket);
        if !path.is_absolute() {
            return Err(CommandError::new(
                BAD_NODE_SOCKET,
                format!("{SOCKET_ENV} must be an absolute path (got {socket:?})"),
            ));
        }
        return Ok(path);
    }
    let base = match given(STATE_DIR_ENV) {
        Some(dir) => {
            let path = PathBuf::from(&dir);
            if !path.is_absolute() {
                return Err(CommandError::new(
                    BAD_NODE_SOCKET,
                    format!("{STATE_DIR_ENV} must be an absolute path (got {dir:?})"),
                ));
            }
            path
        }
        None => match given("HOME") {
            Some(home) => Path::new(&home).join(".kodel"),
            None => {
                return Err(CommandError::new(
                    BAD_NODE_SOCKET,
                    format!("cannot find the home directory; set {STATE_DIR_ENV}"),
                ));
            }
        },
    };
    Ok(base.join("run").join("node.sock"))
}

/// The most streams the window keeps open at once: a leak in the frontend ends here, not in the node.
pub const MAX_STREAMS: usize = 32;

/// The app's state for the node: where its socket is (or why it is not known) and the open streams.
pub struct Node {
    socket: Result<PathBuf, CommandError>,
    streams: Streams,
}

impl Node {
    pub fn new(socket: Result<PathBuf, CommandError>) -> Self {
        Self {
            socket,
            streams: Streams::default(),
        }
    }

    /// The node of the app's environment.
    pub fn from_env() -> Self {
        Self::new(socket_from(|name| std::env::var(name).ok()))
    }

    /// A node at `socket` (tests).
    pub fn at(socket: impl Into<PathBuf>) -> Self {
        Self::new(Ok(socket.into()))
    }

    pub fn socket(&self) -> Result<&Path, CommandError> {
        self.socket.as_deref().map_err(Clone::clone)
    }

    pub fn streams(&self) -> &Streams {
        &self.streams
    }
}

/// One open stream: the task that reads it, and the word that makes it end with an `error` the reader sees.
struct OpenStream {
    task: tokio::task::AbortHandle,
    cut: tokio::sync::oneshot::Sender<()>,
}

/// The open streams by id; closing one stops the task that reads it, which drops its connection.
#[derive(Default, Clone)]
pub struct Streams {
    next: Arc<AtomicU32>,
    open: Arc<Mutex<HashMap<u32, OpenStream>>>,
}

impl Streams {
    /// A new id, or `None` when [`MAX_STREAMS`] are open.
    pub fn reserve(&self) -> Option<u32> {
        let open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        if open.len() >= MAX_STREAMS {
            return None;
        }
        Some(self.next.fetch_add(1, Ordering::Relaxed) + 1)
    }

    /// Registers the task that reads stream `id`; `cut` tells it to end with an `error` (see [`Self::close_all`]).
    pub fn insert(
        &self,
        id: u32,
        task: tokio::task::AbortHandle,
        cut: tokio::sync::oneshot::Sender<()>,
    ) {
        self.lock().insert(id, OpenStream { task, cut });
    }

    /// Stops the stream `id`; an id that is not open (closed already, ended by the node) is no error.
    pub fn close(&self, id: u32) {
        if let Some(open) = self.lock().remove(&id) {
            open.task.abort();
        }
    }

    /// Ends every stream (a new page in the window) with an `error` on its channel rather than in silence, so a
    /// reader that is still there sees it end and opens it again.
    pub fn close_all(&self) {
        for (_, open) in self.lock().drain() {
            if open.cut.send(()).is_err() {
                open.task.abort();
            }
        }
    }

    /// Forgets a stream that ended by itself.
    pub fn ended(&self, id: u32) {
        self.lock().remove(&id);
    }

    pub fn len(&self) -> usize {
        self.lock().len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<u32, OpenStream>> {
        self.open.lock().unwrap_or_else(|e| e.into_inner())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    #[test]
    fn the_socket_is_under_the_home_state_base_by_default() {
        assert_eq!(
            socket_from(env(&[("HOME", "/home/a")])).unwrap(),
            PathBuf::from("/home/a/.kodel/run/node.sock")
        );
        // An empty variable is not set, as for kodel.
        assert_eq!(
            socket_from(env(&[
                ("HOME", "/home/a"),
                (STATE_DIR_ENV, ""),
                (SOCKET_ENV, "")
            ]))
            .unwrap(),
            PathBuf::from("/home/a/.kodel/run/node.sock")
        );
    }

    #[test]
    fn the_state_dir_of_kodel_moves_the_socket() {
        assert_eq!(
            socket_from(env(&[("HOME", "/home/a"), (STATE_DIR_ENV, "/srv/kodel")])).unwrap(),
            PathBuf::from("/srv/kodel/run/node.sock")
        );
    }

    #[test]
    fn the_desktop_variable_names_the_socket_itself() {
        assert_eq!(
            socket_from(env(&[
                (STATE_DIR_ENV, "/srv/kodel"),
                (SOCKET_ENV, "/tmp/x/n.sock")
            ]))
            .unwrap(),
            PathBuf::from("/tmp/x/n.sock")
        );
    }

    #[test]
    fn a_relative_path_or_no_home_is_refused() {
        for pairs in [
            &[(SOCKET_ENV, "n.sock")][..],
            &[(STATE_DIR_ENV, "state"), ("HOME", "/home/a")][..],
            &[][..],
        ] {
            let err = socket_from(env(pairs)).unwrap_err();
            assert_eq!(err.code, BAD_NODE_SOCKET, "{pairs:?}");
        }
    }

    #[test]
    fn streams_stop_at_the_limit_and_closing_an_unknown_one_is_no_error() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let streams = Streams::default();
            for _ in 0..MAX_STREAMS {
                let id = streams.reserve().expect("room");
                let task = tokio::spawn(std::future::pending::<()>());
                streams.insert(id, task.abort_handle(), tokio::sync::oneshot::channel().0);
            }
            assert_eq!(streams.reserve(), None);
            streams.close(1);
            assert!(streams.reserve().is_some());
            streams.close(999);
            assert_eq!(streams.len(), MAX_STREAMS - 1);
            streams.close_all();
            assert!(streams.is_empty());
        });
    }
}
