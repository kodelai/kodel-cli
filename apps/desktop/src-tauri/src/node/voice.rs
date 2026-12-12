//! The voice of a manager conversation in the window (`docs/voice.md`): a WebSocket of the node
//! (`GET /v1/voice`, `GET /v1/managers/{manager}/voice`) that Rust opens, over this machine's socket or to a remote
//! node with the device's credential, and carries to the window through a channel. The window reaches the node only
//! through Rust, so it cannot open the socket itself; the credential stays here, as for every other route.
//!
//! The client side of RFC 6455 is small: the upgrade, masked frames out, whole messages in (fragments joined), a pong
//! for each ping and the close. Audio is binary both ways; on the channel it travels as base64.

use std::collections::HashMap;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::time::Duration;

use reqwest::header::{CONNECTION, HeaderValue, UPGRADE};
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;

use crate::error::{CommandError, NODE_REQUEST_INVALID, NODE_TIMEOUT, NODE_UNREACHABLE};
use crate::node::Target;
use crate::node::remote::{describe, http};

/// The largest message taken from the node, as the node takes from a client.
pub const MAX_MESSAGE: usize = 1024 * 1024;
/// How many voices the window may hold open at once: one talk, and one that is ending.
pub const MAX_VOICES: usize = 2;
/// How long the upgrade may take.
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(15);
/// The largest head of the node's answer to the upgrade.
const MAX_HEAD: usize = 16 * 1024;

/// What the window gets on the channel of a voice.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum VoiceMessage {
    /// A text message of the node (an event of the talk, JSON).
    Text { text: String },
    /// Speech of the voice: PCM, base64.
    Audio { data: String },
    /// The socket closed, with the node's code (1006 when it broke off without one).
    Closed { code: u16 },
}

/// What the window sends on a voice.
#[derive(Debug)]
pub enum Outgoing {
    Text(String),
    Binary(Vec<u8>),
    Close(u16),
    Pong(Vec<u8>),
}

/// Only the two paths of the node's voice: nothing else is opened as a WebSocket from the window.
pub fn voice_path_ok(path: &str) -> bool {
    if path == "/v1/voice" {
        return true;
    }
    let Some(id) = path
        .strip_prefix("/v1/managers/")
        .and_then(|rest| rest.strip_suffix("/voice"))
    else {
        return false;
    };
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// Bytes no one can guess ahead, for the key of the upgrade and the masks of the frames. RFC 6455 asks only that a
/// mask be unpredictable to a page, which has none of these; the process's random hasher keys serve.
fn random_bytes<const N: usize>() -> [u8; N] {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut out = [0u8; N];
    for chunk in out.chunks_mut(8) {
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
        let word = hasher.finish().to_le_bytes();
        chunk.copy_from_slice(&word[..chunk.len()]);
    }
    out
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            if i <= chunk.len() {
                out.push(B64[((n >> shift) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Standard base64, with or without its padding. A length no encoder makes (one letter past a group of four), more
/// than two `=`, padding on an incomplete group, or bits left over that are not zero are refused rather than read as
/// something shorter.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let body = text.trim_end_matches('=');
    let padding = text.len() - body.len();
    if body.len() % 4 == 1 || padding > 2 || (padding > 0 && !text.len().is_multiple_of(4)) {
        return None;
    }
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for c in body.bytes() {
        let v = B64.iter().position(|&x| x == c)? as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    (acc == 0).then_some(out)
}

/// A frame of the client: always masked (RFC 6455, 5.3).
pub fn client_frame(opcode: u8, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
    let length = payload.len();
    let mut out = Vec::with_capacity(length + 14);
    out.push(0x80 | opcode);
    if length < 126 {
        out.push(0x80 | length as u8);
    } else if length < 65_536 {
        out.push(0x80 | 126);
        out.extend_from_slice(&(length as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(length as u64).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

/// One frame of the node: its `fin`, opcode and payload.
pub async fn read_frame<R: AsyncRead + Unpin>(
    reader: &mut R,
) -> Result<(bool, u8, Vec<u8>), String> {
    let mut head = [0u8; 2];
    reader
        .read_exact(&mut head)
        .await
        .map_err(|e| e.to_string())?;
    let fin = head[0] & 0x80 != 0;
    let opcode = head[0] & 0x0f;
    let masked = head[1] & 0x80 != 0;
    let mut length = u64::from(head[1] & 0x7f);
    if length == 126 {
        let mut ext = [0u8; 2];
        reader
            .read_exact(&mut ext)
            .await
            .map_err(|e| e.to_string())?;
        length = u64::from(u16::from_be_bytes(ext));
    } else if length == 127 {
        let mut ext = [0u8; 8];
        reader
            .read_exact(&mut ext)
            .await
            .map_err(|e| e.to_string())?;
        length = u64::from_be_bytes(ext);
    }
    if length > MAX_MESSAGE as u64 {
        return Err("a message of the node is too big".into());
    }
    let mut mask = [0u8; 4];
    if masked {
        reader
            .read_exact(&mut mask)
            .await
            .map_err(|e| e.to_string())?;
    }
    let mut payload = vec![0u8; length as usize];
    reader
        .read_exact(&mut payload)
        .await
        .map_err(|e| e.to_string())?;
    if masked {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= mask[i % 4];
        }
    }
    Ok((fin, opcode, payload))
}

/// The socket of a voice, whatever it runs on.
pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

/// The upgrade of the voice's path: over this machine's socket, or to a remote node with the device's credential.
pub async fn connect(target: &Target, path: &str) -> Result<Box<dyn Io>, CommandError> {
    if !voice_path_ok(path) {
        return Err(CommandError::new(
            NODE_REQUEST_INVALID,
            "not a path of the node's voice",
        ));
    }
    let key = base64_encode(&random_bytes::<16>());
    let open = async {
        match target {
            Target::Local(socket) => connect_local(socket, path, &key).await,
            Target::Remote {
                address,
                credential,
            } => connect_remote(&address.url(path), credential, &key).await,
        }
    };
    tokio::time::timeout(OPEN_TIMEOUT, open)
        .await
        .map_err(|_| CommandError::new(NODE_TIMEOUT, "the node did not open the voice in time"))?
}

async fn connect_local(
    socket: &std::path::Path,
    path: &str,
    key: &str,
) -> Result<Box<dyn Io>, CommandError> {
    let mut stream = tokio::net::UnixStream::connect(socket).await.map_err(|e| {
        CommandError::new(
            NODE_UNREACHABLE,
            format!("no node answers at {}: {e}", socket.display()),
        )
    })?;
    let request = format!(
        "GET {path} HTTP/1.1\r\nhost: localhost\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: {key}\r\nsec-websocket-version: 13\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?;
    let head = read_head(&mut stream).await?;
    let status = head.lines().next().unwrap_or_default().to_string();
    if !status.contains(" 101 ") {
        // The node says why in a short JSON body.
        let length = head
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.trim()
                    .eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())?
            })
            .unwrap_or(0)
            .min(4096);
        let mut body = vec![0u8; length];
        let _ = stream.read_exact(&mut body).await;
        return Err(refused(&status, &String::from_utf8_lossy(&body)));
    }
    Ok(Box::new(stream))
}

/// The head of the node's answer, up to its blank line; the bytes after it are the first frames, so it is read byte
/// by byte.
async fn read_head<R: AsyncRead + Unpin>(reader: &mut R) -> Result<String, CommandError> {
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > MAX_HEAD {
            return Err(CommandError::new(
                NODE_UNREACHABLE,
                "the node's answer has no end",
            ));
        }
        let read = reader
            .read(&mut byte)
            .await
            .map_err(|e| CommandError::new(NODE_UNREACHABLE, e.to_string()))?;
        if read == 0 {
            return Err(CommandError::new(
                NODE_UNREACHABLE,
                "the node closed the connection",
            ));
        }
        head.push(byte[0]);
    }
    Ok(String::from_utf8_lossy(&head).into_owned())
}

fn refused(status: &str, detail: &str) -> CommandError {
    let code = status.split_whitespace().nth(1).unwrap_or("?");
    let message = detail
        .split("\"message\":\"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .map(|m| format!(": {m}"))
        .unwrap_or_default();
    CommandError::new(
        NODE_UNREACHABLE,
        format!("the node did not open the voice ({code}){message}"),
    )
}

async fn connect_remote(
    url: &str,
    credential: &str,
    key: &str,
) -> Result<Box<dyn Io>, CommandError> {
    let mut bearer = HeaderValue::from_str(&format!("Bearer {credential}")).map_err(|_| {
        CommandError::new(
            NODE_REQUEST_INVALID,
            "the stored credential is not a header value",
        )
    })?;
    bearer.set_sensitive(true);
    let response = http()?
        .get(url)
        .header(reqwest::header::AUTHORIZATION, bearer)
        .header(CONNECTION, "Upgrade")
        .header(UPGRADE, "websocket")
        .header("sec-websocket-key", key)
        .header("sec-websocket-version", "13")
        .send()
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, describe(&e)))?;
    if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
        let status = format!("HTTP/1.1 {} -", response.status().as_u16());
        let body = response.text().await.unwrap_or_default();
        return Err(refused(&status, &body));
    }
    let upgraded = response
        .upgrade()
        .await
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, describe(&e)))?;
    Ok(Box::new(upgraded))
}

/// Carries one opened voice: the node's messages to `deliver`, what `outgoing` gets to the node. Ends when either side
/// closes; `deliver` gets one `Closed` last.
pub async fn carry(
    io: Box<dyn Io>,
    mut outgoing: mpsc::UnboundedReceiver<Outgoing>,
    pongs: mpsc::UnboundedSender<Outgoing>,
    deliver: impl Fn(VoiceMessage) + Send + 'static,
) {
    let (mut reader, mut writer) = tokio::io::split(io);
    let write = async move {
        while let Some(message) = outgoing.recv().await {
            let (opcode, payload, last) = match message {
                Outgoing::Text(text) => (0x1, text.into_bytes(), false),
                Outgoing::Binary(data) => (0x2, data, false),
                Outgoing::Pong(data) => (0xa, data, false),
                Outgoing::Close(code) => (0x8, code.to_be_bytes().to_vec(), true),
            };
            if writer
                .write_all(&client_frame(opcode, &payload, random_bytes::<4>()))
                .await
                .is_err()
            {
                return;
            }
            if last {
                let _ = writer.flush().await;
                return;
            }
        }
    };
    let read = async {
        let mut parts: Vec<u8> = Vec::new();
        let mut parts_opcode = 0u8;
        loop {
            let Ok((fin, opcode, payload)) = read_frame(&mut reader).await else {
                return 1006;
            };
            match opcode {
                0x8 => {
                    return if payload.len() >= 2 {
                        u16::from_be_bytes([payload[0], payload[1]])
                    } else {
                        1000
                    };
                }
                0x9 => {
                    let _ = pongs.send(Outgoing::Pong(payload));
                }
                0xa => {}
                0x0..=0x2 => {
                    if opcode != 0x0 {
                        parts.clear();
                        parts_opcode = opcode;
                    }
                    parts.extend_from_slice(&payload);
                    if parts.len() > MAX_MESSAGE {
                        return 1009;
                    }
                    if fin {
                        let whole = std::mem::take(&mut parts);
                        if parts_opcode == 0x1 {
                            deliver(VoiceMessage::Text {
                                text: String::from_utf8_lossy(&whole).into_owned(),
                            });
                        } else {
                            deliver(VoiceMessage::Audio {
                                data: base64_encode(&whole),
                            });
                        }
                    }
                }
                _ => return 1002,
            }
        }
    };
    let code = tokio::select! {
        code = read => code,
        () = write => 1000,
    };
    deliver(VoiceMessage::Closed { code });
}

/// One voice of the window: the node it speaks to and, once the node took the upgrade, the way to send to it and the
/// task that carries it. A reserved voice holds its place before it is open, so voices being opened count against
/// [`MAX_VOICES`] too, and a close of all (a new page, a forgotten node) reaches them before they open.
struct Voice {
    node: String,
    carried: Option<(mpsc::UnboundedSender<Outgoing>, tokio::task::AbortHandle)>,
}

/// The voices the window holds open: by id, the node each speaks to, the way to send to it and the task that carries
/// it.
#[derive(Default)]
pub struct Voices {
    next: AtomicU32,
    open: Mutex<HashMap<u32, Voice>>,
}

impl Voices {
    /// An id for a new voice to `node`, which holds its place until [`Self::insert`] or [`Self::release`], unless
    /// the window holds as many as it may.
    pub fn reserve(&self, node: &str) -> Result<u32, CommandError> {
        let mut open = self.open.lock().map_err(poisoned)?;
        open.retain(|_, voice| {
            voice
                .carried
                .as_ref()
                .is_none_or(|(_, task)| !task.is_finished())
        });
        if open.len() >= MAX_VOICES {
            return Err(CommandError::new(
                NODE_REQUEST_INVALID,
                format!("the window holds {MAX_VOICES} voices already"),
            ));
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        open.insert(
            id,
            Voice {
                node: node.to_owned(),
                carried: None,
            },
        );
        Ok(id)
    }

    /// Gives back the place of a voice that did not open.
    pub fn release(&self, id: u32) {
        if let Ok(mut open) = self.open.lock()
            && open.get(&id).is_some_and(|voice| voice.carried.is_none())
        {
            open.remove(&id);
        }
    }

    /// The voice `id` is open. A voice closed while it was opening (a new page, its node forgotten) is not kept: its
    /// task is stopped, and the window is told the voice is gone.
    pub fn insert(
        &self,
        id: u32,
        send: mpsc::UnboundedSender<Outgoing>,
        task: tokio::task::AbortHandle,
    ) -> Result<(), CommandError> {
        let mut open = match self.open.lock() {
            Ok(open) => open,
            Err(e) => {
                task.abort();
                return Err(poisoned(e));
            }
        };
        match open.get_mut(&id) {
            Some(voice) if voice.carried.is_none() => {
                voice.carried = Some((send, task));
                Ok(())
            }
            _ => {
                task.abort();
                Err(CommandError::new(
                    NODE_UNREACHABLE,
                    "the voice was closed while it opened",
                ))
            }
        }
    }

    pub fn send(&self, id: u32, message: Outgoing) -> Result<(), CommandError> {
        let open = self.open.lock().map_err(poisoned)?;
        let Some((send, _)) = open.get(&id).and_then(|voice| voice.carried.as_ref()) else {
            return Err(CommandError::new(NODE_REQUEST_INVALID, "no such voice"));
        };
        send.send(message)
            .map_err(|_| CommandError::new(NODE_UNREACHABLE, "the voice is closed"))
    }

    /// Closes a voice: a close frame first, and the task stops once it is written or after a moment. Callable from
    /// any thread: a sync command of Tauri runs where there is no Tokio runtime.
    pub fn close(&self, id: u32) -> Result<(), CommandError> {
        let Some(voice) = self.open.lock().map_err(poisoned)?.remove(&id) else {
            return Ok(());
        };
        Self::end(voice);
        Ok(())
    }

    fn end(voice: Voice) {
        let Some((send, task)) = voice.carried else {
            return;
        };
        if send.send(Outgoing::Close(1000)).is_err() {
            task.abort();
            return;
        }
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_secs(2)).await;
            task.abort();
        });
    }

    /// Closes every voice to `node` (the node is forgotten or paired again), each with its close frame.
    pub fn close_for(&self, node: &str) {
        let ending: Vec<Voice> = match self.open.lock() {
            Ok(mut open) => {
                let ids: Vec<u32> = open
                    .iter()
                    .filter(|(_, voice)| voice.node == node)
                    .map(|(id, _)| *id)
                    .collect();
                ids.into_iter().filter_map(|id| open.remove(&id)).collect()
            }
            Err(_) => return,
        };
        for voice in ending {
            Self::end(voice);
        }
    }

    /// Ends every voice at once (the app quits, or the page that held them is gone).
    pub fn close_all(&self) {
        if let Ok(mut open) = self.open.lock() {
            for (_, voice) in open.drain() {
                if let Some((_, task)) = voice.carried {
                    task.abort();
                }
            }
        }
    }
}

fn poisoned<T>(_: T) -> CommandError {
    CommandError::new(NODE_UNREACHABLE, "the voices are unreadable")
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    #[test]
    fn voice_only_the_paths_of_the_node_s_voice_are_opened() {
        assert!(voice_path_ok("/v1/voice"));
        assert!(voice_path_ok("/v1/managers/a_0mxirvoth_xrah/voice"));
        assert!(voice_path_ok(
            "/v1/managers/1a99276a-6d83-44e9-b114-3cf42d3139ef/voice"
        ));
        for path in [
            "/v1/managers//voice",
            "/v1/managers/../voice",
            "/v1/managers/a/b/voice",
            "/v1/managers/a%2Fb/voice",
            "/v1/managers/a/voice/talks",
            "/v1/projects/x/forwards/y/tunnel",
            "/v1/voice?x=1",
            "/v1/node/voice",
        ] {
            assert!(!voice_path_ok(path), "{path}");
        }
    }

    #[test]
    fn voice_base64_matches_the_rfc_and_round_trips() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        let bytes: Vec<u8> = (0..=255u8).collect();
        assert_eq!(base64_decode(&base64_encode(&bytes)).unwrap(), bytes);
        assert_eq!(base64_decode("Zm8=").unwrap(), b"fo");
        assert!(base64_decode("not base64!").is_none());
    }

    #[test]
    fn voice_client_frames_are_masked_with_long_lengths() {
        let frame = client_frame(0x1, b"hi", [1, 2, 3, 4]);
        assert_eq!(frame, vec![0x81, 0x82, 1, 2, 3, 4, b'h' ^ 1, b'i' ^ 2]);
        let long = client_frame(0x2, &[0u8; 300], [0, 0, 0, 0]);
        assert_eq!(&long[..4], &[0x82, 0x80 | 126, 1, 44]);
        assert_eq!(client_frame(0x2, &[0u8; 70_000], [0; 4])[1], 0x80 | 127);
        // Two masks are never the same in a row.
        assert_ne!(random_bytes::<4>(), random_bytes::<4>());
    }

    /// A node on a unix socket that takes the voice's upgrade, sends a text and a binary message (the binary in two
    /// fragments), pings, echoes what it gets back as text, and closes when it gets a close.
    async fn fake_node(dir: &std::path::Path) -> std::path::PathBuf {
        let socket = dir.join("node.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let head = read_head(&mut stream).await.unwrap().to_lowercase();
            if !head.starts_with("get /v1/managers/m1/voice ")
                || !head.contains("upgrade: websocket")
                || !head.contains("sec-websocket-version: 13")
            {
                let _ = stream
                    .write_all(b"HTTP/1.1 403 Refused\r\ncontent-length: 37\r\n\r\n{\"ok\":false,\"message\":\"not this way\"}")
                    .await;
                return;
            }
            let server = |opcode: u8, fin: bool, payload: &[u8]| {
                let mut f = vec![if fin { 0x80 } else { 0 } | opcode, payload.len() as u8];
                f.extend_from_slice(payload);
                f
            };
            stream
                .write_all(b"HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n")
                .await
                .unwrap();
            stream
                .write_all(&server(0x1, true, b"{\"type\":\"ready\"}"))
                .await
                .unwrap();
            stream
                .write_all(&server(0x2, false, &[1, 2]))
                .await
                .unwrap();
            stream.write_all(&server(0x0, true, &[3])).await.unwrap();
            stream.write_all(&server(0x9, true, b"p")).await.unwrap();
            loop {
                let Ok((_, opcode, payload)) = read_frame(&mut stream).await else {
                    return;
                };
                match opcode {
                    0x8 => {
                        let _ = stream.write_all(&server(0x8, true, &[0x03, 0xe8])).await;
                        return;
                    }
                    0xa => {
                        stream.write_all(&server(0x1, true, b"pong")).await.unwrap();
                    }
                    _ => {
                        let mut echo = b"got ".to_vec();
                        echo.extend_from_slice(&payload);
                        stream.write_all(&server(0x1, true, &echo)).await.unwrap();
                    }
                }
            }
        });
        socket
    }

    #[tokio::test]
    async fn voice_is_carried_both_ways_over_the_node_s_socket() {
        let dir = std::env::temp_dir().join(format!("kodel-voice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = fake_node(&dir).await;
        let target = Target::Local(socket.clone());
        // Only the voice's paths are opened.
        assert!(connect(&target, "/v1/node/voice").await.is_err());
        let io = connect(&target, "/v1/managers/m1/voice").await.unwrap();
        let (send, outgoing) = mpsc::unbounded_channel();
        let (got, mut seen) = mpsc::unbounded_channel();
        let carried = tokio::spawn(carry(io, outgoing, send.clone(), move |m| {
            let _ = got.send(m);
        }));
        async fn next(seen: &mut mpsc::UnboundedReceiver<VoiceMessage>) -> VoiceMessage {
            tokio::time::timeout(Duration::from_secs(5), seen.recv())
                .await
                .unwrap()
                .unwrap()
        }
        assert_eq!(
            next(&mut seen).await,
            VoiceMessage::Text {
                text: "{\"type\":\"ready\"}".into()
            }
        );
        // Two fragments are one message.
        assert_eq!(
            next(&mut seen).await,
            VoiceMessage::Audio {
                data: base64_encode(&[1, 2, 3])
            }
        );
        // The ping was answered.
        assert_eq!(
            next(&mut seen).await,
            VoiceMessage::Text {
                text: "pong".into()
            }
        );
        send.send(Outgoing::Binary(vec![9])).unwrap();
        assert_eq!(
            next(&mut seen).await,
            VoiceMessage::Text {
                text: "got \u{9}".into()
            }
        );
        send.send(Outgoing::Close(1000)).unwrap();
        assert_eq!(next(&mut seen).await, VoiceMessage::Closed { code: 1000 });
        carried.await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn voice_a_refused_upgrade_says_the_node_s_message() {
        let dir = std::env::temp_dir().join(format!("kodel-voice-r-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let socket = fake_node(&dir).await;
        let refused = connect(&Target::Local(socket), "/v1/managers/other/voice")
            .await
            .err()
            .unwrap();
        assert!(refused.message.contains("403"), "{}", refused.message);
        assert!(
            refused.message.contains("not this way"),
            "{}",
            refused.message
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn voice_the_window_holds_at_most_two() {
        let voices = Voices::default();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            for _ in 0..MAX_VOICES {
                let id = voices.reserve("local").unwrap();
                let (send, _keep) = mpsc::unbounded_channel();
                let task = tokio::spawn(std::future::pending::<()>()).abort_handle();
                voices.insert(id, send, task).unwrap();
                std::mem::forget(_keep);
            }
            assert!(voices.reserve("local").is_err());
            assert!(voices.send(999, Outgoing::Text("x".into())).is_err());
            voices.close_all();
        });
    }
}
