//! Review of 2026-12-11: the gaps of the desktop shell's way to a remote node. The tunnel of a forwarded port and the
//! voice of a manager against a fake node on a loopback TCP port (plain http, which the app takes for a loopback
//! address): the device's credential that Rust adds, the node's refusal, no redirect followed, the lifecycle of the
//! tunnels; the same commands through the real IPC path and capability on the mock runtime; the list of remote
//! nodes and the secret stores where they fail.
//!
//! Tests marked `#[ignore]` show a bug the review found; each names it and is enabled with its fix.

use std::sync::atomic::{AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use kodel_desktop::error::{
    BAD_NODE_ADDRESS, CommandError, NODE_REQUEST_INVALID, NODE_UNREACHABLE, NODES_STORE_FAILED,
};
use kodel_desktop::kodel::Kodel;
use kodel_desktop::node::client::Outgoing as Request;
use kodel_desktop::node::remote::{self, Address, Paired};
use kodel_desktop::node::remotes::{NODES_FILE, Remotes};
use kodel_desktop::node::tunnel::Tunnels;
use kodel_desktop::node::voice::{self, MAX_VOICES, Outgoing, VoiceMessage, Voices};
use kodel_desktop::node::{Node, Target};
use kodel_desktop::secrets::{
    FallbackStore, FileStore, MemoryStore, NodeId, SECRET_NOT_FOUND, SECRET_STORE_FAILED,
    SECRET_STORE_LOCKED, SecretStore, Secrets,
};
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const PAIR_CODE: &str = "PAIR-CODE-1";
const FORWARD: &str = "0123456789abcdef0123456789abcdef";

/// What a fake node knows: the credential it lets in now, every head it was sent (lowercased), and how many times it
/// paired a device. Each pairing issues `cred-<n>` and lets in that one alone (the device paired again, the old one
/// revoked).
#[derive(Clone, Default)]
struct NodeState {
    credential: Arc<Mutex<String>>,
    heads: Arc<Mutex<Vec<String>>>,
    pairings: Arc<AtomicU32>,
    /// When set, every call is answered with a redirect to this address.
    redirect: Arc<Mutex<Option<String>>>,
}

impl NodeState {
    fn with_credential(credential: &str) -> Self {
        let state = Self::default();
        *state.credential.lock().unwrap() = credential.to_owned();
        state
    }

    fn heads(&self) -> Vec<String> {
        self.heads.lock().unwrap().clone()
    }

    fn heads_with(&self, part: &str) -> Vec<String> {
        self.heads()
            .into_iter()
            .filter(|h| h.contains(part))
            .collect()
    }
}

/// A server frame (never masked), short payloads only.
fn server_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    assert!(payload.len() < 126);
    let mut frame = vec![0x80 | opcode, payload.len() as u8];
    frame.extend_from_slice(payload);
    frame
}

fn json_answer(status: u16, value: Value, extra: &str) -> String {
    let text = value.to_string();
    format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\nkodel-api: 1\r\n{extra}content-length: {}\r\n\r\n{text}",
        text.len()
    )
}

/// Starts a fake node on a loopback port of the current runtime; its address is `http://127.0.0.1:<port>`.
async fn spawn_node(state: NodeState) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = format!("http://{}", listener.local_addr().unwrap());
    let origin = address.clone();
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let state = state.clone();
            let origin = origin.clone();
            tokio::spawn(async move {
                let _ = serve(stream, state, origin).await;
            });
        }
    });
    address
}

async fn serve(mut stream: TcpStream, state: NodeState, origin: String) -> std::io::Result<()> {
    loop {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).await? == 0 {
                return Ok(());
            }
            head.push(byte[0]);
        }
        let text = String::from_utf8_lossy(&head).to_lowercase();
        state.heads.lock().unwrap().push(text.clone());
        let length: usize = text
            .lines()
            .find_map(|l| l.strip_prefix("content-length:"))
            .and_then(|v| v.trim().parse().ok())
            .unwrap_or(0);
        let mut body = vec![0u8; length];
        stream.read_exact(&mut body).await?;
        let redirect = state.redirect.lock().unwrap().clone();
        if let Some(to) = redirect {
            let answer = format!(
                "HTTP/1.1 302 Found\r\nlocation: {to}/v1/projects\r\ncontent-length: 0\r\n\r\n"
            );
            stream.write_all(answer.as_bytes()).await?;
            continue;
        }
        if text.starts_with("post /v1/pair ") {
            let n = state.pairings.fetch_add(1, Ordering::SeqCst) + 1;
            let asked: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let answer =
                if !text.contains(&format!("origin: {origin}")) || asked["code"] != PAIR_CODE {
                    json_answer(403, json!({ "ok": false, "code": "bad_code" }), "")
                } else {
                    let credential = format!("cred-{n}");
                    *state.credential.lock().unwrap() = credential.clone();
                    json_answer(
                        200,
                        json!({ "ok": true, "device": { "id": format!("dev{n}") } }),
                        &format!("set-cookie: kodel_device={credential}; Path=/; HttpOnly\r\n"),
                    )
                };
            stream.write_all(answer.as_bytes()).await?;
            continue;
        }
        let credential = state.credential.lock().unwrap().clone();
        let let_in = !credential.is_empty()
            && text.contains(&format!("authorization: bearer {credential}\r\n"));
        if !let_in {
            let answer = json_answer(
                401,
                json!({ "ok": false, "code": "not_paired", "message": "This device is not paired." }),
                "",
            );
            stream.write_all(answer.as_bytes()).await?;
            continue;
        }
        if text.contains("upgrade: kodel-tunnel") {
            stream
                .write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: kodel-tunnel\r\n\r\n")
                .await?;
            let (mut read, mut write) = stream.split();
            tokio::io::copy(&mut read, &mut write).await?;
            return Ok(());
        }
        if text.contains("upgrade: websocket") {
            stream
                .write_all(b"HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n")
                .await?;
            stream.write_all(&server_frame(0x1, b"ready")).await?;
            loop {
                let Ok((_, opcode, payload)) = voice::read_frame(&mut stream).await else {
                    return Ok(());
                };
                if opcode == 0x8 {
                    stream.write_all(&server_frame(0x8, &[0x03, 0xe8])).await?;
                    return Ok(());
                }
                let mut echo = b"got ".to_vec();
                echo.extend_from_slice(&payload);
                stream.write_all(&server_frame(0x1, &echo)).await?;
            }
        }
        let answer = json_answer(200, json!({ "ok": true }), "");
        stream.write_all(answer.as_bytes()).await?;
    }
}

/// A listener that only counts the connections it gets: where a redirect would lead.
async fn spawn_counter() -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let address = format!("http://{}", listener.local_addr().unwrap());
    let count = Arc::new(AtomicUsize::new(0));
    let seen = count.clone();
    tokio::spawn(async move {
        while let Ok((_socket, _)) = listener.accept().await {
            seen.fetch_add(1, Ordering::SeqCst);
        }
    });
    (address, count)
}

fn remote_target(address: &str, credential: &str) -> Target {
    Target::Remote {
        address: Address::parse(address).unwrap(),
        credential: credential.to_owned(),
    }
}

async fn next(seen: &mut tokio::sync::mpsc::UnboundedReceiver<VoiceMessage>) -> VoiceMessage {
    tokio::time::timeout(Duration::from_secs(5), seen.recv())
        .await
        .expect("a message in time")
        .expect("the voice is carried")
}

/// Sends `bytes` through the loopback port of a tunnel and reads what comes back until `want` bytes or the end.
async fn through_tunnel(port: u16, bytes: &[u8]) -> Vec<u8> {
    let mut browser = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    browser.write_all(bytes).await.unwrap();
    let mut back = vec![0u8; bytes.len()];
    let mut got = 0;
    let read = async {
        while got < back.len() {
            match browser.read(&mut back[got..]).await {
                Ok(0) | Err(_) => break,
                Ok(n) => got += n,
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(5), read)
        .await
        .expect("the tunnel answers or ends in time");
    back.truncate(got);
    back
}

/// Whether the loopback port stops taking connections within a few seconds.
async fn stops_listening(port: u16) -> bool {
    let until = Instant::now() + Duration::from_secs(3);
    while Instant::now() < until {
        if TcpStream::connect(("127.0.0.1", port)).await.is_err() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    false
}

// --- The voice of a remote node (`node/voice.rs`, `connect_remote`) ---

#[tokio::test]
async fn review_voice_to_a_remote_node_carries_the_device_credential_both_ways() {
    let state = NodeState::with_credential("cred-a");
    let address = spawn_node(state.clone()).await;
    let io = voice::connect(&remote_target(&address, "cred-a"), "/v1/managers/m1/voice")
        .await
        .expect("the node takes the upgrade");
    let head = state
        .heads_with("/voice")
        .pop()
        .expect("the upgrade reached the node");
    assert!(head.starts_with("get /v1/managers/m1/voice "), "{head}");
    assert!(head.contains("authorization: bearer cred-a\r\n"), "{head}");
    assert!(head.contains("upgrade: websocket"), "{head}");
    assert!(head.contains("sec-websocket-version: 13"), "{head}");
    assert!(head.contains("sec-websocket-key: "), "{head}");

    let (send, outgoing) = tokio::sync::mpsc::unbounded_channel();
    let (got, mut seen) = tokio::sync::mpsc::unbounded_channel();
    let carried = tokio::spawn(voice::carry(io, outgoing, send.clone(), move |m| {
        let _ = got.send(m);
    }));
    assert_eq!(
        next(&mut seen).await,
        VoiceMessage::Text {
            text: "ready".into()
        }
    );
    send.send(Outgoing::Text("hi".into())).unwrap();
    assert_eq!(
        next(&mut seen).await,
        VoiceMessage::Text {
            text: "got hi".into()
        }
    );
    send.send(Outgoing::Close(1000)).unwrap();
    assert_eq!(next(&mut seen).await, VoiceMessage::Closed { code: 1000 });
    carried.await.unwrap();
}

#[tokio::test]
async fn review_a_remote_node_refusing_the_voice_is_said_without_the_credential() {
    let state = NodeState::with_credential("cred-a");
    let address = spawn_node(state.clone()).await;
    let err = voice::connect(&remote_target(&address, "cred-old"), "/v1/voice")
        .await
        .err()
        .expect("refused");
    assert_eq!(err.code, NODE_UNREACHABLE);
    assert!(err.message.contains("401"), "{}", err.message);
    assert!(
        err.message.contains("This device is not paired."),
        "{}",
        err.message
    );
    assert!(!err.message.contains("cred-old"), "{}", err.message);
}

#[tokio::test]
async fn review_a_remote_voice_opens_only_the_voice_paths_and_a_credential_that_is_a_header() {
    let state = NodeState::with_credential("cred-a");
    let address = spawn_node(state.clone()).await;
    for path in ["/v1/projects", "/v1/managers/../voice", "/v1/voice?x=1"] {
        let err = voice::connect(&remote_target(&address, "cred-a"), path)
            .await
            .err()
            .expect("refused");
        assert_eq!(err.code, NODE_REQUEST_INVALID, "{path}");
    }
    let err = voice::connect(&remote_target(&address, "cred\r\nx-evil: 1"), "/v1/voice")
        .await
        .err()
        .expect("refused");
    assert_eq!(err.code, NODE_REQUEST_INVALID);
    assert!(
        state.heads().is_empty(),
        "nothing reached the node: {:?}",
        state.heads()
    );
}

// --- No redirect carries the credential (`node/remote.rs`, `http`) ---

#[tokio::test]
async fn review_a_redirect_of_a_remote_node_is_never_followed_with_the_credential() {
    let (elsewhere, reached) = spawn_counter().await;
    let state = NodeState::with_credential("cred-a");
    *state.redirect.lock().unwrap() = Some(elsewhere);
    let address = spawn_node(state.clone()).await;
    let node = Address::parse(&address).unwrap();

    let (head, _) = remote::fetch(
        &node,
        "cred-a",
        Request {
            method: "GET",
            target: "/v1/projects",
            headers: &[],
            body: None,
        },
        Duration::from_secs(5),
    )
    .await
    .expect("the redirect comes back as it is");
    assert_eq!(head.status, 302);

    let err = voice::connect(&remote_target(&address, "cred-a"), "/v1/voice")
        .await
        .err()
        .expect("a redirect is no upgrade");
    assert!(err.message.contains("302"), "{}", err.message);

    let tunnels = Tunnels::default();
    let port = tunnels
        .open(node, "cred-a".into(), "etude", FORWARD)
        .await
        .unwrap();
    assert!(through_tunnel(port, b"hello").await.is_empty());
    tunnels.close_all();

    assert_eq!(state.heads().len(), 3, "{:?}", state.heads());
    assert_eq!(reached.load(Ordering::SeqCst), 0, "a redirect was followed");
}

// --- The tunnel of a forwarded port (`node/tunnel.rs`) ---

#[tokio::test]
async fn review_a_tunnel_the_node_refuses_carries_nothing() {
    let state = NodeState::with_credential("cred-a");
    let address = spawn_node(state.clone()).await;
    let tunnels = Tunnels::default();
    let port = tunnels
        .open(
            Address::parse(&address).unwrap(),
            "cred-revoked".into(),
            "etude",
            FORWARD,
        )
        .await
        .unwrap();
    assert!(
        through_tunnel(port, b"GET / HTTP/1.1\r\n\r\n")
            .await
            .is_empty()
    );
    let head = state.heads_with("/tunnel").pop().expect("asked the node");
    assert!(
        head.starts_with(&format!(
            "get /v1/projects/etude/forwards/{FORWARD}/tunnel "
        )),
        "{head}"
    );
    tunnels.close_all();
}

#[tokio::test]
async fn review_a_closed_tunnel_stops_listening_and_opens_anew() {
    let state = NodeState::with_credential("cred-a");
    let address = spawn_node(state).await;
    let node = Address::parse(&address).unwrap();
    let tunnels = Tunnels::default();
    let port = tunnels
        .open(node.clone(), "cred-a".into(), "etude", FORWARD)
        .await
        .unwrap();
    assert_eq!(through_tunnel(port, b"one").await, b"one");
    tunnels.close_all();
    assert!(stops_listening(port).await, "the port {port} still listens");
    let again = tunnels
        .open(node, "cred-a".into(), "etude", FORWARD)
        .await
        .unwrap();
    assert_eq!(through_tunnel(again, b"two").await, b"two");
    tunnels.close_all();
}

#[tokio::test]
async fn review_tunnels_to_two_nodes_are_kept_apart() {
    let (a, b) = (
        NodeState::with_credential("cred-a"),
        NodeState::with_credential("cred-b"),
    );
    let (address_a, address_b) = (spawn_node(a.clone()).await, spawn_node(b.clone()).await);
    let tunnels = Tunnels::default();
    let port_a = tunnels
        .open(
            Address::parse(&address_a).unwrap(),
            "cred-a".into(),
            "etude",
            FORWARD,
        )
        .await
        .unwrap();
    let port_b = tunnels
        .open(
            Address::parse(&address_b).unwrap(),
            "cred-b".into(),
            "etude",
            FORWARD,
        )
        .await
        .unwrap();
    assert_ne!(port_a, port_b);
    assert_eq!(through_tunnel(port_a, b"to a").await, b"to a");
    assert_eq!(through_tunnel(port_b, b"to b").await, b"to b");
    assert_eq!(a.heads_with("/tunnel").len(), 1);
    assert_eq!(b.heads_with("/tunnel").len(), 1);
    assert!(a.heads()[0].contains("bearer cred-a\r\n"));
    assert!(b.heads()[0].contains("bearer cred-b\r\n"));
    tunnels.close_all();
}

#[tokio::test]
async fn review_a_tunnel_with_ids_the_node_does_not_make_never_listens() {
    let tunnels = Tunnels::default();
    let node = Address::parse("http://127.0.0.1:9").unwrap();
    for (project, forward) in [
        ("etude", "../../v1/pair".to_owned()),
        ("../v1", FORWARD.to_owned()),
        ("etude", FORWARD.to_uppercase()),
    ] {
        let err = tunnels
            .open(node.clone(), "cred".into(), project, &forward)
            .await
            .unwrap_err();
        assert_eq!(err.code, NODE_REQUEST_INVALID, "{project} {forward}");
    }
}

// --- The voices the window holds (`node/voice.rs`, `Voices`) and base64 ---

#[tokio::test]
async fn review_a_closed_voice_frees_its_place() {
    let voices = Voices::default();
    let mut ids = Vec::new();
    for _ in 0..MAX_VOICES {
        let id = voices.reserve().unwrap();
        let (send, keep) = tokio::sync::mpsc::unbounded_channel();
        std::mem::forget(keep);
        let task = tokio::spawn(std::future::pending::<()>()).abort_handle();
        voices.insert(id, send, task).unwrap();
        ids.push(id);
    }
    assert!(voices.reserve().is_err());
    voices.close(ids[0]).unwrap();
    // Closing one that is gone is no error, and a closed one takes no more messages.
    voices.close(ids[0]).unwrap();
    assert!(voices.send(ids[0], Outgoing::Text("x".into())).is_err());
    let id = voices.reserve().expect("a place again");
    assert!(!ids.contains(&id), "ids are not reused");
    voices.close_all();
}

// Bug (review 2026-12-11): Voices::reserve does not hold the slot until insert, so voice_open calls in flight all pass the limit; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): reserve does not hold the slot; enable with the fix"]
fn review_reserving_a_voice_holds_its_place() {
    let voices = Voices::default();
    for _ in 0..MAX_VOICES {
        voices.reserve().unwrap();
    }
    assert!(voices.reserve().is_err());
}

// Bug (review 2026-12-11): base64_decode silently takes a truncated input (a length of 1 mod 4); enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): base64_decode takes truncated input; enable with the fix"]
fn review_base64_refuses_a_truncated_input() {
    assert_eq!(voice::base64_decode("Z"), None);
    assert_eq!(voice::base64_decode("Zm9vY"), None);
    assert_eq!(voice::base64_decode("Zm9vY==="), None);
}

#[test]
fn review_base64_takes_unpadded_input_and_refuses_foreign_letters() {
    assert_eq!(voice::base64_decode("Zm8").unwrap(), b"fo");
    assert_eq!(voice::base64_decode("Zg").unwrap(), b"f");
    assert_eq!(voice::base64_decode("").unwrap(), b"");
    for bad in ["Zm9v-_", "Zm 9v", "Zm=9v", "Zm9v\n"] {
        assert!(voice::base64_decode(bad).is_none(), "{bad:?}");
    }
}

// --- The same through the window: IPC and capability on the mock runtime ---

type Messages = Arc<Mutex<Vec<(u32, Value)>>>;

struct Fixture {
    app: App<MockRuntime>,
    messages: Messages,
    state: NodeState,
    address: String,
    // Last: the fake node's runtime outlives the app's calls to it.
    _runtime: tokio::runtime::Runtime,
}

fn fixture() -> Fixture {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let state = NodeState::default();
    let address = runtime.block_on(spawn_node(state.clone()));
    let messages: Messages = Arc::default();
    let log = messages.clone();
    let builder = mock_builder().channel_interceptor(move |_webview, callback, _index, body| {
        let value = match body {
            InvokeResponseBody::Json(text) => serde_json::from_str(text).expect("json"),
            InvokeResponseBody::Raw(_) => Value::Null,
        };
        log.lock().unwrap().push((callback.0, value));
        true
    });
    let node = Node::at(std::env::temp_dir().join("kodel-desktop-review-no-node.sock"));
    let app = kodel_desktop::configure(builder, Kodel::new(None, Duration::from_secs(5)), node)
        .build(tauri::generate_context!())
        .expect("the app builds");
    Fixture {
        app,
        messages,
        state,
        address,
        _runtime: runtime,
    }
}

impl Fixture {
    fn invoke_from(&self, label: &str, cmd: &str, args: Value) -> Result<Value, Value> {
        let window = self.app.get_webview_window(label).unwrap_or_else(|| {
            WebviewWindowBuilder::new(&self.app, label, WebviewUrl::default())
                .build()
                .expect("the window builds")
        });
        get_ipc_response(
            &window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().expect("a url"),
                body: InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().expect("a json answer"))
    }

    fn invoke(&self, cmd: &str, args: Value) -> Result<Value, Value> {
        self.invoke_from("main", cmd, args)
    }

    /// Pairs the fake node and returns its id in the app.
    fn pair(&self) -> String {
        let listed = self
            .invoke(
                "node_pair",
                json!({ "address": self.address, "code": PAIR_CODE, "name": "Box" }),
            )
            .expect("the node pairs");
        listed["current"].as_str().unwrap().to_owned()
    }

    fn channel(&self, callback: u32) -> Vec<Value> {
        self.messages
            .lock()
            .unwrap()
            .iter()
            .filter(|(c, _)| *c == callback)
            .map(|(_, m)| m.clone())
            .collect()
    }

    fn wait_for(&self, callback: u32, want: &Value) -> bool {
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if self.channel(callback).contains(want) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    /// Runs `f` on the fake node's runtime.
    fn block<T>(&self, f: impl std::future::Future<Output = T>) -> T {
        self._runtime.block_on(f)
    }
}

fn error_code(answer: Result<Value, Value>) -> String {
    answer.expect_err("the command fails")["code"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

#[test]
fn review_a_window_without_the_capability_can_neither_speak_nor_tunnel() {
    let f = fixture();
    let id = f.pair();
    let calls = [
        (
            "voice_open",
            json!({ "node": id, "path": "/v1/voice", "channel": "__CHANNEL__:3" }),
        ),
        ("voice_send", json!({ "id": 1, "text": "x" })),
        ("voice_close", json!({ "id": 1 })),
        (
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": FORWARD }),
        ),
    ];
    let before = f.state.heads().len();
    for (cmd, args) in calls {
        let err = f.invoke_from("other", cmd, args).expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
    assert_eq!(f.state.heads().len(), before, "nothing reached the node");
}

#[test]
fn review_forward_tunnel_leads_to_a_paired_remote_node_only() {
    let f = fixture();
    assert_eq!(
        error_code(f.invoke(
            "forward_tunnel",
            json!({ "id": "local", "project": "etude", "forward": FORWARD })
        )),
        "NODE_REQUEST_INVALID"
    );
    assert_eq!(
        error_code(f.invoke(
            "forward_tunnel",
            json!({ "id": "nobody", "project": "etude", "forward": FORWARD })
        )),
        "NODE_UNKNOWN"
    );
    let id = f.pair();
    assert_eq!(
        error_code(f.invoke(
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": "../pair" })
        )),
        "NODE_REQUEST_INVALID"
    );
    let answer = f
        .invoke(
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": FORWARD }),
        )
        .expect("a port");
    assert!(!answer.to_string().contains("cred"), "{answer}");
    let port = answer["port"].as_u64().expect("a port") as u16;
    assert_eq!(f.block(through_tunnel(port, b"bytes")), b"bytes");
    let head = f.state.heads_with("/tunnel").pop().unwrap();
    assert!(head.contains("authorization: bearer cred-1\r\n"), "{head}");
    // Asked again, the same tunnel.
    let again = f
        .invoke(
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": FORWARD }),
        )
        .unwrap();
    assert_eq!(again["port"], answer["port"]);
}

#[test]
fn review_the_voice_of_a_paired_remote_node_through_the_window() {
    let f = fixture();
    let id = f.pair();
    assert_eq!(
        error_code(f.invoke(
            "voice_open",
            json!({ "node": id, "path": "/v1/projects", "channel": "__CHANNEL__:8" })
        )),
        "NODE_REQUEST_INVALID"
    );
    assert!(f.state.heads_with("upgrade: websocket").is_empty());
    let voice = f
        .invoke(
            "voice_open",
            json!({ "node": id, "path": "/v1/voice", "channel": "__CHANNEL__:9" }),
        )
        .expect("the voice opens");
    let voice_id = voice.as_u64().expect("an id");
    let head = f.state.heads_with("upgrade: websocket").pop().unwrap();
    assert!(head.contains("authorization: bearer cred-1\r\n"), "{head}");
    assert!(f.wait_for(9, &json!({ "kind": "text", "text": "ready" })));
    f.invoke("voice_send", json!({ "id": voice_id, "text": "hello" }))
        .expect("sent");
    assert!(f.wait_for(9, &json!({ "kind": "text", "text": "got hello" })));
    // "QUI=" is "AB".
    f.invoke("voice_send", json!({ "id": voice_id, "audio": "QUI=" }))
        .expect("sent");
    assert!(f.wait_for(9, &json!({ "kind": "text", "text": "got AB" })));
    assert!(!f.channel(9).iter().any(|m| m.to_string().contains("cred")));
}

// Bug (review 2026-12-11): voice_close is a sync command that calls tokio::spawn, which panics with no reactor where Tauri runs sync commands; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): voice_close panics outside a Tokio runtime; enable with the fix"]
fn review_closing_a_voice_from_the_window_ends_it() {
    let f = fixture();
    let id = f.pair();
    let voice_id = f
        .invoke(
            "voice_open",
            json!({ "node": id, "path": "/v1/voice", "channel": "__CHANNEL__:9" }),
        )
        .expect("the voice opens")
        .as_u64()
        .expect("an id");
    assert!(f.wait_for(9, &json!({ "kind": "text", "text": "ready" })));
    f.invoke("voice_close", json!({ "id": voice_id }))
        .expect("closed");
    assert!(f.wait_for(9, &json!({ "kind": "closed", "code": 1000 })));
}

#[test]
fn review_voice_send_refuses_what_it_cannot_send() {
    let f = fixture();
    for args in [
        json!({ "id": 77, "text": "x" }),
        json!({ "id": 77, "text": "x", "audio": "QUI=" }),
        json!({ "id": 77 }),
        json!({ "id": 77, "audio": "not base64!" }),
        json!({ "id": 77, "text": "x".repeat(256 * 1024 + 1) }),
        json!({ "id": 77, "audio": "A".repeat(256 * 1024 + 4) }),
    ] {
        assert_eq!(
            error_code(f.invoke("voice_send", args.clone())),
            "NODE_REQUEST_INVALID",
            "{}",
            &args.to_string()[..60.min(args.to_string().len())]
        );
    }
    // Closing a voice that is not open is no error.
    assert!(f.invoke("voice_close", json!({ "id": 77 })).is_ok());
}

#[test]
fn review_a_remote_node_refusing_the_voice_leaves_the_window_its_places() {
    let f = fixture();
    let id = f.pair();
    // The node now lets in another device only.
    *f.state.credential.lock().unwrap() = "cred-other".into();
    for n in 0..(MAX_VOICES + 1) {
        let err = f
            .invoke(
                "voice_open",
                json!({ "node": id, "path": "/v1/voice", "channel": format!("__CHANNEL__:{}", 20 + n) }),
            )
            .expect_err("refused");
        assert_eq!(err["code"], "NODE_UNREACHABLE", "{err}");
        assert!(err["message"].as_str().unwrap().contains("401"), "{err}");
    }
    *f.state.credential.lock().unwrap() = "cred-1".into();
    assert!(
        f.invoke(
            "voice_open",
            json!({ "node": id, "path": "/v1/voice", "channel": "__CHANNEL__:30" })
        )
        .is_ok()
    );
}

// Bug (review 2026-12-11): node_forget leaves the node's tunnels listening with the forgotten credential; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): forget does not close the node's tunnels; enable with the fix"]
fn review_forgetting_a_node_closes_its_tunnels() {
    let f = fixture();
    let id = f.pair();
    let port = f
        .invoke(
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": FORWARD }),
        )
        .unwrap()["port"]
        .as_u64()
        .unwrap() as u16;
    f.invoke("node_forget", json!({ "id": id })).unwrap();
    assert!(f.block(stops_listening(port)), "the tunnel still listens");
}

// Bug (review 2026-12-11): a node paired again keeps its tunnels on the old credential; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): a re-paired node keeps tunnels with the old credential; enable with the fix"]
fn review_pairing_a_node_again_moves_its_tunnels_to_the_new_credential() {
    let f = fixture();
    let id = f.pair();
    f.invoke(
        "forward_tunnel",
        json!({ "id": id, "project": "etude", "forward": FORWARD }),
    )
    .unwrap();
    // Paired again: the node lets in cred-2 alone.
    assert_eq!(f.pair(), id);
    let port = f
        .invoke(
            "forward_tunnel",
            json!({ "id": id, "project": "etude", "forward": FORWARD }),
        )
        .unwrap()["port"]
        .as_u64()
        .unwrap() as u16;
    assert_eq!(f.block(through_tunnel(port, b"after")), b"after");
}

// Bug (review 2026-12-11): node_forget leaves the node's voices open; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): forget does not close the node's voices; enable with the fix"]
fn review_forgetting_a_node_closes_its_voices() {
    let f = fixture();
    let id = f.pair();
    f.invoke(
        "voice_open",
        json!({ "node": id, "path": "/v1/voice", "channel": "__CHANNEL__:9" }),
    )
    .unwrap();
    assert!(f.wait_for(9, &json!({ "kind": "text", "text": "ready" })));
    f.invoke("node_forget", json!({ "id": id })).unwrap();
    let closed = f.channel(9).iter().any(|m| m["kind"] == "closed")
        || f.wait_for(9, &json!({ "kind": "closed", "code": 1000 }));
    assert!(closed, "the voice of a forgotten node goes on");
}

// --- The list of remote nodes (`node/remotes.rs`) ---

fn block<T>(f: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap()
        .block_on(f)
}

fn paired(device: &str, credential: &str) -> Paired {
    Paired {
        device: device.into(),
        credential: credential.into(),
    }
}

struct Dir(std::path::PathBuf);
impl Dir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("kdr-review-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for Dir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn review_an_unreadable_node_list_is_refused_and_never_overwritten() {
    let dir = Dir::new("unreadable");
    let file = dir.0.join(NODES_FILE);
    std::fs::write(&file, "{ not json").unwrap();
    let remotes = Remotes::default();
    let err = remotes
        .open(&dir.0, Secrets::new(MemoryStore::new()))
        .unwrap_err();
    assert_eq!(err.code, NODES_STORE_FAILED);
    for unknown in [
        r#"{"v":1,"remotes":[],"extra":true}"#,
        r#"{"v":2,"remotes":[]}"#,
    ] {
        std::fs::write(&file, unknown).unwrap();
        assert_eq!(
            remotes
                .open(&dir.0, Secrets::new(MemoryStore::new()))
                .unwrap_err()
                .code,
            NODES_STORE_FAILED,
            "{unknown}"
        );
    }
    std::fs::write(&file, "{ not json").unwrap();
    let _ = remotes.open(&dir.0, Secrets::new(MemoryStore::new()));
    // A pairing after that keeps the person's file as it was.
    let address = Address::parse("https://node.example.com").unwrap();
    block(remotes.add(&address, None, paired("d1", "d1.secret"))).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "{ not json");

    // The control: a list that opened is written on a pairing, so the file above was kept by the refusal alone.
    let fresh = Dir::new("unreadable-control");
    let opened = Remotes::default();
    opened
        .open(&fresh.0, Secrets::new(MemoryStore::new()))
        .unwrap();
    block(opened.add(&address, None, paired("d1", "d1.secret"))).unwrap();
    let written = std::fs::read_to_string(fresh.0.join(NODES_FILE)).unwrap();
    assert!(written.contains("node.example.com"), "{written}");
    assert!(!written.contains("d1.secret"), "{written}");
}

#[test]
fn review_two_nodes_on_one_host_get_two_ids_and_their_own_credentials() {
    let store = Arc::new(MemoryStore::new());
    let remotes = Remotes::in_memory(Secrets::new(Arc::clone(&store)));
    let one = Address::parse("http://127.0.0.1:4317").unwrap();
    let two = Address::parse("http://127.0.0.1:4318").unwrap();
    let a = block(remotes.add(&one, None, paired("d1", "c1"))).unwrap();
    let b = block(remotes.add(&two, None, paired("d2", "c2"))).unwrap();
    assert_eq!(a.id, "127-0-0-1");
    assert_eq!(b.id, "127-0-0-1-2");
    assert_eq!(remotes.list().len(), 2);
    assert_eq!(
        block(remotes.credential(&a.id)).unwrap(),
        (one, "c1".into())
    );
    assert_eq!(
        block(remotes.credential(&b.id)).unwrap(),
        (two, "c2".into())
    );
}

#[test]
fn review_a_node_whose_secret_cannot_be_removed_is_not_forgotten() {
    let store = Arc::new(MemoryStore::new());
    let remotes = Remotes::in_memory(Secrets::new(Arc::clone(&store)));
    let address = Address::parse("https://node.example.com").unwrap();
    let node = block(remotes.add(&address, None, paired("d1", "c1"))).unwrap();
    store.fail_with(SECRET_STORE_LOCKED);
    let err = block(remotes.forget(&node.id)).unwrap_err();
    assert_eq!(err.code, SECRET_STORE_LOCKED);
    assert_eq!(remotes.list().len(), 1);
    assert_eq!(remotes.current(), node.id);
}

#[test]
fn review_a_credential_that_is_not_a_secret_is_never_kept() {
    let store = Arc::new(MemoryStore::new());
    let remotes = Remotes::in_memory(Secrets::new(Arc::clone(&store)));
    let address = Address::parse("https://node.example.com").unwrap();
    for bad in ["", "a\r\nb", &"x".repeat(5000)] {
        assert!(block(remotes.add(&address, None, paired("d1", bad))).is_err());
    }
    assert!(remotes.list().is_empty());
    assert_eq!(
        store
            .get(&NodeId::parse("node-example-com").unwrap())
            .unwrap_err()
            .code,
        SECRET_NOT_FOUND
    );
}

/// A store whose `set` waits until `parties` calls are in it (at most a few seconds), so two pairings overlap.
struct Overlapping {
    inner: MemoryStore,
    parties: usize,
    arrived: Mutex<usize>,
    all: Condvar,
}

impl SecretStore for Overlapping {
    fn set(&self, node: &NodeId, secret: &str) -> Result<(), CommandError> {
        let mut arrived = self.arrived.lock().unwrap();
        *arrived += 1;
        self.all.notify_all();
        let _ = self
            .all
            .wait_timeout_while(arrived, Duration::from_secs(3), |n| *n < self.parties)
            .unwrap();
        self.inner.set(node, secret)
    }
    fn get(&self, node: &NodeId) -> Result<String, CommandError> {
        self.inner.get(node)
    }
    fn delete(&self, node: &NodeId) -> Result<bool, CommandError> {
        self.inner.delete(node)
    }
}

// Bug (review 2026-12-11): Remotes::add picks the id outside the lock, so two pairings at once on one host take one id and one replaces the other; enable with the fix.
#[test]
#[ignore = "Bug (review 2026-12-11): Remotes::add picks the id outside the lock; enable with the fix"]
fn review_two_pairings_at_once_keep_two_nodes() {
    let store = Overlapping {
        inner: MemoryStore::new(),
        parties: 2,
        arrived: Mutex::new(0),
        all: Condvar::new(),
    };
    let remotes = Remotes::in_memory(Secrets::new(store));
    let one = Address::parse("http://127.0.0.1:4317").unwrap();
    let two = Address::parse("http://127.0.0.1:4318").unwrap();
    let (a, b) = block(async {
        tokio::join!(
            remotes.add(&one, None, paired("d1", "c1")),
            remotes.add(&two, None, paired("d2", "c2"))
        )
    });
    let (a, b) = (a.unwrap(), b.unwrap());
    assert_ne!(a.id, b.id);
    assert_eq!(remotes.list().len(), 2);
}

// --- Addresses (`node/remote.rs`, `Address::parse`) ---

#[test]
fn review_plain_http_is_refused_for_public_unspecified_and_mapped_addresses() {
    for bad in [
        "http://0.0.0.0:4317",
        "http://[::]:4317",
        "http://[::ffff:8.8.8.8]:4317",
        "http://100.128.0.1",
        "http://100.63.255.255",
        "http://172.32.0.1",
        "http://192.169.0.1",
        "http://[fec0::1]",
        "http://[2001:4860::8888]",
        "http://node.example.com.",
        "http://local.example.com",
        "http://evil.lan.example.com",
    ] {
        assert_eq!(
            Address::parse(bad).unwrap_err().code,
            BAD_NODE_ADDRESS,
            "{bad}"
        );
    }
    for good in [
        "http://172.31.255.1",
        "http://100.127.255.254",
        "http://[fe80::1]",
        "http://box.internal",
        "http://app.localhost",
        "https://8.8.8.8",
    ] {
        assert!(Address::parse(good).is_ok(), "{good}");
    }
}

// --- The secret stores (`secrets.rs`) ---

#[test]
fn review_a_secrets_file_that_cannot_be_read_is_never_overwritten() {
    let dir = Dir::new("secrets");
    let path = dir.0.join("secrets.json");
    std::fs::write(&path, "garbage").unwrap();
    let store = FileStore::new(&path);
    let a = NodeId::parse("a").unwrap();
    assert_eq!(store.set(&a, "s").unwrap_err().code, SECRET_STORE_FAILED);
    assert_eq!(store.get(&a).unwrap_err().code, SECRET_STORE_FAILED);
    assert_eq!(store.delete(&a).unwrap_err().code, SECRET_STORE_FAILED);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "garbage");
}

#[test]
fn review_a_locked_keychain_is_never_read_around_through_the_file() {
    let dir = Dir::new("locked");
    let a = NodeId::parse("a").unwrap();
    let store = FallbackStore {
        keychain: MemoryStore::new(),
        file: FileStore::new(dir.0.join("secrets.json")),
    };
    // A copy left in the file from a time the keychain was away.
    store.file.set(&a, "stale").unwrap();
    store.keychain.fail_with(SECRET_STORE_LOCKED);
    assert_eq!(store.get(&a).unwrap_err().code, SECRET_STORE_LOCKED);
    assert_eq!(store.has(&a).unwrap_err().code, SECRET_STORE_LOCKED);
    // Forgetting through a locked keychain says so, though the file's copy is gone.
    assert_eq!(store.delete(&a).unwrap_err().code, SECRET_STORE_LOCKED);
    assert_eq!(store.file.get(&a).unwrap_err().code, SECRET_NOT_FOUND);
}
