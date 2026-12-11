//! The window's way to its nodes. This machine's node is reached by HTTP/1.1 over its unix socket,
//! `<state base>/run/node.sock` (TASK-E63M): a request on that socket is the local person (the socket's folder is
//! 0700, so only this OS user reaches it), and no device, token or cookie is involved. A node on another machine is
//! reached over HTTPS with the credential of a device the app paired there ([`remote`], [`remotes`]), which Rust adds
//! to every call. The webview's CSP allows nothing but IPC, so every call of the window to a node goes through the
//! commands `node_fetch` and `node_stream_open` here, which take only the paths of the node's route table for a
//! device ([`routes`]), and for a remote node not the person's local commands.

pub mod client;
pub mod remote;
pub mod remotes;
pub mod routes;
pub mod start;
pub mod tunnel;
pub mod voice;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::error::{BAD_NODE_SOCKET, CommandError, NODE_START_UNAVAILABLE};
use crate::node::remote::Address;
use crate::node::remotes::{LOCAL_ID, Remotes};
use crate::node::start::{DaemonCommand, START_TIMEOUT, Started, Starter};

/// Where a call of the window goes: this machine's socket, or a remote node with the app's credential there.
pub enum Target {
    Local(PathBuf),
    Remote {
        address: Address,
        credential: String,
    },
}

/// Names the socket itself: for development and the tests, which run a fake node in a temporary folder.
pub const SOCKET_ENV: &str = "KODEL_DESKTOP_NODE_SOCKET";
/// The state base of `kodel` (`packages/local/src/storage-paths.ts`, `resolveBase`).
pub const STATE_DIR_ENV: &str = "KODEL_STATE_DIR";

/// The socket of the node of this user: `KODEL_DESKTOP_NODE_SOCKET`, else `<state base>/run/node.sock`, where
/// the state base is found by the rule of `kodel` (`KODEL_STATE_DIR`, an absolute path, else `~/.kodel`), so the
/// app finds the node that a `kodel daemon` started in the same environment listens on.
pub fn socket_from(lookup: impl Fn(&str) -> Option<String>) -> Result<PathBuf, CommandError> {
    place_from(lookup).map(|place| place.socket)
}

/// Where the node is: its socket, and the state base it belongs to when the socket is that base's own (not one
/// named by [`SOCKET_ENV`]): only then may the app start a node for it ([`start`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub socket: PathBuf,
    pub base: Option<PathBuf>,
}

/// [`socket_from`], with the state base.
pub fn place_from(lookup: impl Fn(&str) -> Option<String>) -> Result<Place, CommandError> {
    let given = |name: &str| lookup(name).filter(|v| !v.is_empty());
    if let Some(socket) = given(SOCKET_ENV) {
        let path = PathBuf::from(&socket);
        if !path.is_absolute() {
            return Err(CommandError::new(
                BAD_NODE_SOCKET,
                format!("{SOCKET_ENV} must be an absolute path (got {socket:?})"),
            ));
        }
        return Ok(Place {
            socket: path,
            base: None,
        });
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
    Ok(Place {
        socket: base.join("run").join("node.sock"),
        base: Some(base),
    })
}

/// The most streams the window keeps open at once: a leak in the frontend ends here, not in the node.
pub const MAX_STREAMS: usize = 32;

/// The app's state for the node: where its socket is (or why it is not known), the state base when the app may
/// start the node there, and the open streams.
pub struct Node {
    place: Result<Place, CommandError>,
    starter: Starter,
    streams: Streams,
    remotes: Remotes,
}

impl Node {
    pub fn new(socket: Result<PathBuf, CommandError>) -> Self {
        Self::of(socket.map(|socket| Place { socket, base: None }))
    }

    fn of(place: Result<Place, CommandError>) -> Self {
        Self {
            place,
            starter: Starter::new(START_TIMEOUT),
            streams: Streams::default(),
            remotes: Remotes::default(),
        }
    }

    /// The node of the app's environment.
    pub fn from_env() -> Self {
        Self::of(place_from(|name| std::env::var(name).ok()))
    }

    /// A node at `socket`, which the app does not start (tests).
    pub fn at(socket: impl Into<PathBuf>) -> Self {
        Self::new(Ok(socket.into()))
    }

    /// The node of the state base `base`, at `<base>/run/node.sock`, which the app starts when nothing answers
    /// there (tests).
    pub fn in_base(base: impl Into<PathBuf>) -> Self {
        let base = base.into();
        Self::of(Ok(Place {
            socket: base.join("run").join("node.sock"),
            base: Some(base),
        }))
    }

    /// The same node, which the app does not start (the smoke check, which must leave the person's state base alone).
    pub fn without_start(mut self) -> Self {
        if let Ok(place) = &mut self.place {
            place.base = None;
        }
        self
    }

    /// How long [`Self::start`] waits for a node it started to answer.
    pub fn with_start_timeout(mut self, timeout: Duration) -> Self {
        self.starter = Starter::new(timeout);
        self
    }

    pub fn socket(&self) -> Result<&Path, CommandError> {
        self.place
            .as_ref()
            .map(|p| p.socket.as_path())
            .map_err(Clone::clone)
    }

    /// Whether the app may start this node: its socket is the one of a state base.
    pub fn can_start(&self) -> bool {
        matches!(&self.place, Ok(Place { base: Some(_), .. }))
    }

    /// The state base of a node the app may start ([`Self::can_start`]).
    pub fn base(&self) -> Option<&Path> {
        self.place.as_ref().ok().and_then(|p| p.base.as_deref())
    }

    /// Makes sure a node answers on the socket, starting `kodel daemon run` with `command` when none runs
    /// ([`start::start`]).
    pub async fn start(&self, command: Option<DaemonCommand>) -> Result<Started, CommandError> {
        let place = self.place.as_ref().map_err(Clone::clone)?;
        let Some(base) = place.base.as_deref() else {
            return Err(CommandError::new(
                NODE_START_UNAVAILABLE,
                format!(
                    "the app starts no node for {}: it was pointed at that socket ({SOCKET_ENV}), or it runs \
                     a smoke check",
                    place.socket.display()
                ),
            ));
        };
        self.starter.start(base, &place.socket, command).await
    }

    pub fn streams(&self) -> &Streams {
        &self.streams
    }

    /// The remote nodes the person paired, and which node is open.
    pub fn remotes(&self) -> &Remotes {
        &self.remotes
    }

    /// Where a call for the node `id` goes: [`LOCAL_ID`] (or none) is the socket, any other a remote node.
    pub async fn target(&self, id: Option<&str>) -> Result<Target, CommandError> {
        match id {
            None | Some(LOCAL_ID) => Ok(Target::Local(self.socket()?.to_path_buf())),
            Some(id) => {
                let (address, credential) = self.remotes.credential(id).await?;
                Ok(Target::Remote {
                    address,
                    credential,
                })
            }
        }
    }
}

/// One stream of the window: the node it comes from and, once open, the task that reads it and the word that makes it
/// end with an `error` the reader sees. A reserved stream holds its place before it is open, so streams being opened
/// count against [`MAX_STREAMS`], and a close of all (a new page, a forgotten node) reaches them before they open.
struct OpenStream {
    node: String,
    reading: Option<(tokio::task::AbortHandle, tokio::sync::oneshot::Sender<()>)>,
}

/// The open streams by id; closing one stops the task that reads it, which drops its connection.
#[derive(Default, Clone)]
pub struct Streams {
    next: Arc<AtomicU32>,
    open: Arc<Mutex<HashMap<u32, OpenStream>>>,
}

impl Streams {
    /// A new id for a stream of `node`, which holds its place until [`Self::insert`] or [`Self::release`], or `None`
    /// when [`MAX_STREAMS`] are open.
    pub fn reserve(&self, node: &str) -> Option<u32> {
        let mut open = self.lock();
        if open.len() >= MAX_STREAMS {
            return None;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        open.insert(
            id,
            OpenStream {
                node: node.to_owned(),
                reading: None,
            },
        );
        Some(id)
    }

    /// Gives back the place of a stream that did not open.
    pub fn release(&self, id: u32) {
        let mut open = self.lock();
        if open.get(&id).is_some_and(|s| s.reading.is_none()) {
            open.remove(&id);
        }
    }

    /// Registers the task that reads stream `id`; `cut` tells it to end with an `error` (see [`Self::close_all`]).
    /// A stream closed while it opened is not kept: `false`, and the caller ends it.
    pub fn insert(
        &self,
        id: u32,
        task: tokio::task::AbortHandle,
        cut: tokio::sync::oneshot::Sender<()>,
    ) -> bool {
        match self.lock().get_mut(&id) {
            Some(stream) if stream.reading.is_none() => {
                stream.reading = Some((task, cut));
                true
            }
            _ => false,
        }
    }

    /// Stops the stream `id`; an id that is not open (closed already, ended by the node) is no error.
    pub fn close(&self, id: u32) {
        if let Some(OpenStream {
            reading: Some((task, _)),
            ..
        }) = self.lock().remove(&id)
        {
            task.abort();
        }
    }

    /// Ends every stream (a new page in the window) with an `error` on its channel rather than in silence, so a
    /// reader that is still there sees it end and opens it again.
    pub fn close_all(&self) {
        let ending: Vec<OpenStream> = self.lock().drain().map(|(_, s)| s).collect();
        ending.into_iter().for_each(Self::cut);
    }

    /// Ends the streams of `node` (it is forgotten, or paired again), each with an `error` on its channel.
    pub fn close_for(&self, node: &str) {
        let mut open = self.lock();
        let ids: Vec<u32> = open
            .iter()
            .filter(|(_, s)| s.node == node)
            .map(|(id, _)| *id)
            .collect();
        let ending: Vec<OpenStream> = ids.into_iter().filter_map(|id| open.remove(&id)).collect();
        drop(open);
        ending.into_iter().for_each(Self::cut);
    }

    fn cut(stream: OpenStream) {
        if let Some((task, cut)) = stream.reading
            && cut.send(()).is_err()
        {
            task.abort();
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
                let id = streams.reserve(LOCAL_ID).expect("room");
                let task = tokio::spawn(std::future::pending::<()>());
                assert!(streams.insert(id, task.abort_handle(), tokio::sync::oneshot::channel().0));
            }
            assert_eq!(streams.reserve(LOCAL_ID), None);
            streams.close(1);
            let reserved = streams.reserve(LOCAL_ID).expect("a place again");
            streams.close(999);
            // A reserved stream holds its place until it opens or is given back.
            assert_eq!(streams.len(), MAX_STREAMS);
            assert_eq!(streams.reserve(LOCAL_ID), None);
            streams.release(reserved);
            assert_eq!(streams.len(), MAX_STREAMS - 1);
            streams.close_all();
            assert!(streams.is_empty());
        });
    }

    #[test]
    fn review_streams_of_a_node_end_and_one_closed_while_it_opened_is_not_kept() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let streams = Streams::default();
            let a = streams.reserve("box").unwrap();
            let (cut, mut cut_off) = tokio::sync::oneshot::channel();
            let task = tokio::spawn(std::future::pending::<()>());
            assert!(streams.insert(a, task.abort_handle(), cut));
            let b = streams.reserve(LOCAL_ID).unwrap();
            let opening = streams.reserve("box").unwrap();
            streams.close_for("box");
            // The open stream of the node is told to end; the local one stays.
            assert!(cut_off.try_recv().is_ok());
            assert_eq!(streams.len(), 1);
            let late = tokio::spawn(std::future::pending::<()>());
            assert!(!streams.insert(
                opening,
                late.abort_handle(),
                tokio::sync::oneshot::channel().0
            ));
            streams.release(b);
            assert!(streams.is_empty());
        });
    }
}
