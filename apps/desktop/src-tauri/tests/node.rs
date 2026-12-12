//! The window's way to its node through the real IPC path and permissions, on the mock runtime, against a fake
//! node that listens on a real unix socket in a temporary folder.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kodel_desktop::kodel::Kodel;
use kodel_desktop::node::Node;
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody, InvokeResponseBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewUrl, WebviewWindowBuilder};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::mpsc;

/// A request as the fake node read it.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: String,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }
}

/// What the fake node does with a request.
enum Reply {
    Json(u16, Value),
    /// Holds the connection and never answers.
    Hang,
    /// A stream: the head, then each chunk sent on `chunks`, until it is dropped; `closed` hears when the
    /// client hung up.
    Stream {
        chunks: mpsc::UnboundedReceiver<Vec<u8>>,
        closed: mpsc::UnboundedSender<()>,
    },
}

type Handler = Arc<dyn Fn(&Seen) -> Reply + Send + Sync>;

struct FakeNode {
    runtime: tokio::runtime::Runtime,
    socket: PathBuf,
    seen: Arc<Mutex<Vec<Seen>>>,
    _dir: TempDir,
}

/// A folder of its own under the temporary folder, removed with the test. Short, for the length limit of a
/// socket's path.
struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        static COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("kdn-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("a temporary folder");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl FakeNode {
    fn start(handler: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Self {
        let dir = TempDir::new();
        let socket = dir.0.join("node.sock");
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let handler: Handler = Arc::new(handler);
        let listener = runtime.block_on(async { UnixListener::bind(&socket).expect("bind") });
        let log = seen.clone();
        runtime.spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let handler = handler.clone();
                let log = log.clone();
                tokio::spawn(async move {
                    let _ = serve(stream, handler, log).await;
                });
            }
        });
        Self {
            runtime,
            socket,
            seen,
            _dir: dir,
        }
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

async fn serve(
    mut stream: UnixStream,
    handler: Handler,
    log: Arc<Mutex<Vec<Seen>>>,
) -> std::io::Result<()> {
    let mut buffer = Vec::new();
    let head_end = loop {
        let mut chunk = [0u8; 4096];
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(i) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or_default().split(' ');
    let method = first.next().unwrap_or_default().to_owned();
    let target = first.next().unwrap_or_default().to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    let length: usize = headers
        .iter()
        .find(|(n, _)| n == "content-length")
        .and_then(|(_, v)| v.parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        let mut chunk = [0u8; 4096];
        let n = stream.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    let seen = Seen {
        method,
        target,
        headers,
        body: String::from_utf8_lossy(&body).into_owned(),
    };
    log.lock().unwrap().push(seen.clone());
    match handler(&seen) {
        Reply::Json(status, value) => {
            let text = value.to_string();
            let answer = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\nkodel-api: 1\r\nset-cookie: kodel_device=x\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}",
                text.len()
            );
            stream.write_all(answer.as_bytes()).await?;
        }
        Reply::Hang => {
            tokio::time::sleep(Duration::from_secs(60)).await;
        }
        Reply::Stream { mut chunks, closed } => {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nkodel-api: 1\r\ntransfer-encoding: chunked\r\n\r\n")
                .await?;
            let (mut read, mut write) = stream.into_split();
            loop {
                let mut probe = [0u8; 64];
                tokio::select! {
                    chunk = chunks.recv() => match chunk {
                        Some(bytes) => {
                            write.write_all(format!("{:x}\r\n", bytes.len()).as_bytes()).await?;
                            write.write_all(&bytes).await?;
                            write.write_all(b"\r\n").await?;
                        }
                        None => {
                            write.write_all(b"0\r\n\r\n").await?;
                            return Ok(());
                        }
                    },
                    n = read.read(&mut probe) => {
                        if matches!(n, Ok(0) | Err(_)) {
                            let _ = closed.send(());
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
    Ok(())
}

/// The messages channels got, by the channel's callback id.
type Messages = Arc<Mutex<Vec<(u32, Value)>>>;

fn app(node: Node) -> (App<MockRuntime>, Messages) {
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
    let app = kodel_desktop::configure(builder, Kodel::new(None, Duration::from_secs(5)), node)
        .build(tauri::generate_context!())
        .expect("the app builds");
    (app, messages)
}

fn invoke(app: &App<MockRuntime>, label: &str, cmd: &str, args: Value) -> Result<Value, Value> {
    let window = app.get_webview_window(label).unwrap_or_else(|| {
        WebviewWindowBuilder::new(app, label, WebviewUrl::default())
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

fn fetch(app: &App<MockRuntime>, request: Value) -> Result<Value, Value> {
    invoke(app, "main", "node_fetch", json!({ "request": request }))
}

fn code(answer: Result<Value, Value>) -> String {
    answer.expect_err("the command fails")["code"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn header<'a>(answer: &'a Value, name: &str) -> Option<&'a str> {
    answer["headers"]
        .as_array()?
        .iter()
        .find(|pair| pair[0] == name)
        .and_then(|pair| pair[1].as_str())
}

fn wait_until(what: &str, mut done: impl FnMut() -> bool) {
    let until = Instant::now() + Duration::from_secs(5);
    while !done() {
        assert!(Instant::now() < until, "timed out waiting: {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_call_reaches_the_node_and_its_answer_comes_back() {
    let node = FakeNode::start(|seen| match seen.target.as_str() {
        "/v1/projects" => Reply::Json(200, json!({ "ok": true, "projects": [{ "id": "etude" }] })),
        _ => Reply::Json(500, json!({})),
    });
    let (app, _) = app(Node::at(&node.socket));
    let answer = fetch(
        &app,
        json!({
            "method": "GET",
            "path": "/v1/projects",
            "headers": [["accept", "application/json"], ["authorization", "Bearer kt_x"], ["cookie", "kodel_device=a.b"]],
        }),
    )
    .expect("the call answers");
    assert_eq!(answer["status"], 200);
    assert_eq!(header(&answer, "kodel-api"), Some("1"));
    assert_eq!(header(&answer, "set-cookie"), None, "{answer}");
    let body: Value = serde_json::from_str(answer["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["projects"][0]["id"], "etude");
    let seen = node.seen();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].method, "GET");
    assert_eq!(seen[0].header("authorization"), None);
    assert_eq!(seen[0].header("cookie"), None);
    assert_eq!(seen[0].header("accept"), Some("application/json"));
}

#[test]
fn a_write_carries_its_json_body_and_query() {
    let node = FakeNode::start(|_| Reply::Json(200, json!({ "ok": true, "key": "TASK-1" })));
    let (app, _) = app(Node::at(&node.socket));
    let answer = fetch(
        &app,
        json!({
            "method": "POST",
            "path": "/v1/projects/my%20app/tasks?x=1",
            "headers": [["content-type", "application/json"]],
            "body": "{\"title\":\"Ünïcode\"}",
        }),
    )
    .expect("the call answers");
    assert_eq!(answer["status"], 200);
    let seen = &node.seen()[0];
    assert_eq!(seen.method, "POST");
    assert_eq!(seen.target, "/v1/projects/my%20app/tasks?x=1");
    assert_eq!(seen.body, "{\"title\":\"Ünïcode\"}");
    assert_eq!(seen.header("content-type"), Some("application/json"));
}

#[test]
fn a_refusal_of_the_node_comes_back_as_it_is() {
    let node = FakeNode::start(|seen| {
        if seen.target.ends_with("/me") {
            Reply::Json(
                401,
                json!({ "ok": false, "code": "not_paired", "message": "no" }),
            )
        } else {
            Reply::Json(
                404,
                json!({ "ok": false, "code": "unknown_project", "message": "no such project" }),
            )
        }
    });
    let (app, _) = app(Node::at(&node.socket));
    let me = fetch(
        &app,
        json!({ "method": "GET", "path": "/v1/projects/a/me" }),
    )
    .unwrap();
    assert_eq!(me["status"], 401);
    assert!(me["body"].as_str().unwrap().contains("not_paired"));
    let runs = fetch(
        &app,
        json!({ "method": "GET", "path": "/v1/projects/b/runs" }),
    )
    .unwrap();
    assert_eq!(runs["status"], 404);
    assert!(runs["body"].as_str().unwrap().contains("unknown_project"));
}

#[test]
fn a_path_outside_the_allow_list_never_reaches_the_node() {
    let node = FakeNode::start(|_| Reply::Json(200, json!({ "ok": true })));
    let (app, _) = app(Node::at(&node.socket));
    for (method, path) in [
        ("POST", "/v1/pair"),
        ("POST", "/mcp"),
        ("GET", "/v1/projects/a/mcp"),
        ("GET", "/app.js"),
        ("DELETE", "/v1/projects"),
        ("GET", "/v1/projects/../runs"),
        ("GET", "http://127.0.0.1:4317/v1/projects"),
        ("GET", "/v1/events"),
    ] {
        assert_eq!(
            code(fetch(&app, json!({ "method": method, "path": path }))),
            "NODE_PATH_REFUSED",
            "{method} {path}"
        );
    }
    assert_eq!(
        code(invoke(
            &app,
            "main",
            "node_stream_open",
            json!({ "path": "/v1/projects", "channel": "__CHANNEL__:7" })
        )),
        "NODE_PATH_REFUSED"
    );
    assert!(node.seen().is_empty(), "{:?}", node.seen());
}

#[test]
fn no_socket_is_a_node_that_is_not_running() {
    let dir = TempDir::new();
    let (app, _) = app(Node::at(dir.0.join("node.sock")));
    let err = fetch(&app, json!({ "method": "GET", "path": "/healthz" })).unwrap_err();
    assert_eq!(err["code"], "NODE_UNREACHABLE");
    assert!(
        err["message"].as_str().unwrap().contains("node.sock"),
        "{err}"
    );
    assert_eq!(
        code(invoke(
            &app,
            "main",
            "node_stream_open",
            json!({ "path": "/v1/events", "channel": "__CHANNEL__:7" })
        )),
        "NODE_UNREACHABLE"
    );
}

#[test]
fn a_node_that_hangs_is_given_up_on() {
    let node = FakeNode::start(|_| Reply::Hang);
    let (app, _) = app(Node::at(&node.socket));
    let started = Instant::now();
    assert_eq!(
        code(fetch(
            &app,
            json!({ "method": "GET", "path": "/healthz", "timeoutMs": 300 })
        )),
        "NODE_TIMEOUT"
    );
    assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn a_socket_the_environment_cannot_place_is_said_by_every_call() {
    let (app, _) = app(Node::new(Err(kodel_desktop::error::CommandError::new(
        "BAD_NODE_SOCKET",
        "KODEL_STATE_DIR must be an absolute path",
    ))));
    assert_eq!(
        code(invoke(&app, "main", "node_config", json!({}))),
        "BAD_NODE_SOCKET"
    );
    assert_eq!(
        code(fetch(&app, json!({ "method": "GET", "path": "/healthz" }))),
        "BAD_NODE_SOCKET"
    );
}

#[test]
fn node_config_names_the_socket() {
    let (app, _) = app(Node::at("/run/user/kodel/node.sock"));
    assert_eq!(
        invoke(&app, "main", "node_config", json!({})),
        Ok(json!({ "socket": "/run/user/kodel/node.sock", "canStart": false }))
    );
}

#[test]
fn a_stream_comes_through_the_channel_until_the_node_ends_it() {
    let (send, chunks) = mpsc::unbounded_channel::<Vec<u8>>();
    let (closed, _heard) = mpsc::unbounded_channel::<()>();
    let pending = Mutex::new(Some((chunks, closed)));
    let node = FakeNode::start(move |_| {
        let (chunks, closed) = pending.lock().unwrap().take().expect("one stream");
        Reply::Stream { chunks, closed }
    });
    let (app, messages) = app(Node::at(&node.socket));
    let opened = invoke(
        &app,
        "main",
        "node_stream_open",
        json!({
            "path": "/v1/events",
            "headers": [["last-event-id", "41"], ["authorization", "Bearer x"]],
            "channel": "__CHANNEL__:9",
        }),
    )
    .expect("the stream opens");
    assert_eq!(opened["status"], 200);
    assert_eq!(header(&opened, "content-type"), Some("text/event-stream"));
    assert!(opened["id"].as_u64().is_some());
    let seen = &node.seen()[0];
    assert_eq!(seen.header("last-event-id"), Some("41"));
    assert_eq!(seen.header("authorization"), None);

    // A character cut between two chunks arrives whole.
    let event = "id: 42\nevent: runs\ndata: {\"project\":\"étude\"}\n\n";
    let cut = event.find('é').unwrap() + 1;
    send.send(event.as_bytes()[..cut].to_vec()).ok();
    std::thread::sleep(Duration::from_millis(50));
    send.send(event.as_bytes()[cut..].to_vec()).ok();
    drop(send);
    wait_until("the end of the stream", || {
        messages
            .lock()
            .unwrap()
            .iter()
            .any(|(_, m)| m["kind"] == "end")
    });
    let got = messages.lock().unwrap().clone();
    assert!(got.iter().all(|(callback, _)| *callback == 9), "{got:?}");
    let text: String = got
        .iter()
        .filter(|(_, m)| m["kind"] == "chunk")
        .map(|(_, m)| m["text"].as_str().unwrap())
        .collect();
    assert_eq!(text, event);
    assert_eq!(got.last().unwrap().1, json!({ "kind": "end" }));
}

#[test]
fn closing_a_stream_hangs_up_on_the_node() {
    let (send, chunks) = mpsc::unbounded_channel::<Vec<u8>>();
    let (closed, mut heard) = mpsc::unbounded_channel::<()>();
    let pending = Mutex::new(Some((chunks, closed)));
    let node = FakeNode::start(move |_| {
        let (chunks, closed) = pending.lock().unwrap().take().expect("one stream");
        Reply::Stream { chunks, closed }
    });
    let (app, messages) = app(Node::at(&node.socket));
    let opened = invoke(
        &app,
        "main",
        "node_stream_open",
        json!({ "path": "/v1/projects/a/runs/r_1/agent/events", "channel": "__CHANNEL__:3" }),
    )
    .expect("the stream opens");
    send.send(b"data: one\n\n".to_vec()).ok();
    wait_until("the first event", || !messages.lock().unwrap().is_empty());
    invoke(
        &app,
        "main",
        "node_stream_close",
        json!({ "id": opened["id"] }),
    )
    .expect("the stream closes");
    let hung_up = node
        .runtime
        .block_on(async { tokio::time::timeout(Duration::from_secs(5), heard.recv()).await });
    assert!(
        matches!(hung_up, Ok(Some(()))),
        "the node did not see the close"
    );
    let before = messages.lock().unwrap().len();
    send.send(b"data: two\n\n".to_vec()).ok();
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(
        messages.lock().unwrap().len(),
        before,
        "a message after close"
    );
    // Closing again, or an id never opened, is no error.
    invoke(
        &app,
        "main",
        "node_stream_close",
        json!({ "id": opened["id"] }),
    )
    .expect("no error");
    invoke(&app, "main", "node_stream_close", json!({ "id": 9999 })).expect("no error");
}

#[test]
fn a_window_without_the_capability_cannot_reach_the_node() {
    let node = FakeNode::start(|_| Reply::Json(200, json!({ "ok": true })));
    let (app, _) = app(Node::at(&node.socket));
    for (cmd, args) in [
        (
            "node_fetch",
            json!({ "request": { "method": "GET", "path": "/healthz" } }),
        ),
        (
            "node_stream_open",
            json!({ "path": "/v1/events", "channel": "__CHANNEL__:1" }),
        ),
        ("node_stream_close", json!({ "id": 1 })),
        ("node_config", json!({})),
    ] {
        let err = invoke(&app, "other", cmd, args).expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
    assert!(node.seen().is_empty());
}

#[test]
fn a_new_page_ends_the_streams_of_the_old_one_with_an_error() {
    let (send, chunks) = mpsc::unbounded_channel::<Vec<u8>>();
    let (closed, mut heard) = mpsc::unbounded_channel::<()>();
    let pending = Mutex::new(Some((chunks, closed)));
    let node = FakeNode::start(move |_| {
        let (chunks, closed) = pending.lock().unwrap().take().expect("one stream");
        Reply::Stream { chunks, closed }
    });
    let (app, messages) = app(Node::at(&node.socket));
    invoke(
        &app,
        "main",
        "node_stream_open",
        json!({ "path": "/v1/events", "channel": "__CHANNEL__:4" }),
    )
    .expect("the stream opens");
    send.send(b"data: one\n\n".to_vec()).ok();
    wait_until("the first event", || !messages.lock().unwrap().is_empty());
    // What `page_loaded` does when a page starts loading.
    app.state::<Node>().streams().close_all("main");
    wait_until("the error", || {
        messages
            .lock()
            .unwrap()
            .iter()
            .any(|(_, m)| m["kind"] == "error" && m["code"] == "NODE_STREAM_BROKEN")
    });
    let hung_up = node
        .runtime
        .block_on(async { tokio::time::timeout(Duration::from_secs(5), heard.recv()).await });
    assert!(
        matches!(hung_up, Ok(Some(()))),
        "the node did not see the close"
    );
    assert!(app.state::<Node>().streams().is_empty());
}

/// WebKitGTK holds the end of a streamed `fetch` chunk until the server writes more; the channel must not: an
/// event the node wrote reaches the window whole, with no write after it and the stream still open.
#[test]
fn an_event_is_forwarded_whole_without_a_following_write() {
    let (send, chunks) = mpsc::unbounded_channel::<Vec<u8>>();
    let (closed, _heard) = mpsc::unbounded_channel::<()>();
    let pending = Mutex::new(Some((chunks, closed)));
    let node = FakeNode::start(move |_| {
        let (chunks, closed) = pending.lock().unwrap().take().expect("one stream");
        Reply::Stream { chunks, closed }
    });
    let (app, messages) = app(Node::at(&node.socket));
    invoke(
        &app,
        "main",
        "node_stream_open",
        json!({ "path": "/v1/events", "channel": "__CHANNEL__:6" }),
    )
    .expect("the stream opens");
    let event = "id: 1\nevent: runs\ndata: {\"project\":\"etude\"}\n\n";
    send.send(event.as_bytes().to_vec()).ok();
    let text = || -> String {
        messages
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, m)| m["kind"] == "chunk")
            .map(|(_, m)| m["text"].as_str().unwrap_or_default().to_owned())
            .collect()
    };
    wait_until("the whole event", || text() == event);
    // Nothing else came: no end, no error; the stream is still open.
    assert!(
        messages
            .lock()
            .unwrap()
            .iter()
            .all(|(_, m)| m["kind"] == "chunk"),
        "{:?}",
        messages.lock().unwrap()
    );
    assert_eq!(app.state::<Node>().streams().len(), 1);
    drop(send);
}

#[test]
fn tasknshz_the_first_run_asks_where_tasks_run_until_the_person_says() {
    // Nothing answers here and no remote node is paired: the window asks.
    let (app, _) = app(Node::at(
        std::env::temp_dir().join("kodel-desktop-first-run-none.sock"),
    ));
    let first = invoke(&app, "main", "nodes_list", json!({})).unwrap();
    assert_eq!(first["setup"]["local"], "unknown", "{first}");
    assert_eq!(first["setup"]["onboarding"], true);
    assert_eq!(first["setup"]["canStart"], false);

    let on = invoke(&app, "main", "node_setup", json!({ "local": "on" })).unwrap();
    assert_eq!(on["setup"]["local"], "on");
    assert_eq!(on["setup"]["onboarding"], false);
    assert_eq!(on["current"], "local");
    let again = invoke(&app, "main", "nodes_list", json!({})).unwrap();
    assert_eq!(again["setup"]["local"], "on");

    let off = invoke(&app, "main", "node_setup", json!({ "local": "off" })).unwrap();
    assert_eq!(off["setup"]["local"], "off");
    assert!(
        invoke(&app, "main", "node_setup", json!({ "local": "maybe" })).is_err(),
        "only on and off"
    );
    let refused =
        invoke(&app, "other", "node_setup", json!({ "local": "on" })).expect_err("refused");
    assert!(
        refused.as_str().unwrap_or_default().contains("not allowed"),
        "{refused}"
    );
}

#[test]
fn tasknshz_a_node_that_already_answers_here_is_set_up_without_asking() {
    let node = FakeNode::start(|_| Reply::Json(200, json!({ "ok": true })));
    let (app, _) = app(Node::at(&node.socket));
    let list = invoke(&app, "main", "nodes_list", json!({})).unwrap();
    assert_eq!(list["setup"]["local"], "on", "{list}");
    assert_eq!(list["setup"]["onboarding"], false);
}
