//! The window's way to a remote node through the real IPC path and permissions, on the mock runtime, against a fake
//! node on a loopback TCP port (plain http, which the app takes for a loopback address): the pairing with a code,
//! the credential that Rust adds and the window never sees, calls and streams, refusals, and forgetting the node.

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
use tokio::net::{TcpListener, TcpStream};

const CODE: &str = "PAIR-CODE-1";
const CREDENTIAL: &str = "dev1.s3cr3t-credential";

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

/// A node of another machine as far as these tests need one: `POST /v1/pair` takes [`CODE`] once from its own origin
/// and sets [`CREDENTIAL`] as the device's cookie; every other call needs that credential as `Authorization: Bearer`
/// (`revoked` turns it down); `/v1/events` is a stream of two chunks.
struct RemoteNode {
    runtime: tokio::runtime::Runtime,
    address: String,
    seen: Arc<Mutex<Vec<Seen>>>,
    revoked: Arc<Mutex<bool>>,
}

impl RemoteNode {
    fn start() -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let listener =
            runtime.block_on(async { TcpListener::bind("127.0.0.1:0").await.expect("bind") });
        let address = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let revoked = Arc::new(Mutex::new(false));
        let used = Arc::new(Mutex::new(false));
        let (log, off, origin) = (seen.clone(), revoked.clone(), address.clone());
        runtime.spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let (log, off, origin, used) =
                    (log.clone(), off.clone(), origin.clone(), used.clone());
                tokio::spawn(async move {
                    let _ = serve(stream, log, off, origin, used).await;
                });
            }
        });
        Self {
            runtime,
            address,
            seen,
            revoked,
        }
    }

    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
}

async fn serve(
    mut stream: TcpStream,
    log: Arc<Mutex<Vec<Seen>>>,
    revoked: Arc<Mutex<bool>>,
    origin: String,
    used: Arc<Mutex<bool>>,
) -> std::io::Result<()> {
    loop {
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
        let json = |status: u16, value: Value, extra: &str| {
            let text = value.to_string();
            format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\nkodel-api: 1\r\n{extra}content-length: {}\r\n\r\n{text}",
                text.len()
            )
        };
        if seen.target == "/v1/pair" && seen.method == "POST" {
            let asked: Value = serde_json::from_str(&seen.body).unwrap_or(Value::Null);
            let answer = if seen.header("origin") != Some(origin.as_str()) {
                json(
                    403,
                    json!({ "ok": false, "code": "foreign_origin", "message": "no" }),
                    "",
                )
            } else if asked["code"] != CODE || std::mem::replace(&mut *used.lock().unwrap(), true) {
                json(
                    403,
                    json!({ "ok": false, "code": "bad_code", "message": "This code is wrong, used or old." }),
                    "",
                )
            } else {
                json(
                    200,
                    json!({ "ok": true, "device": { "id": "dev1", "name": asked["name"] } }),
                    &format!(
                        "set-cookie: kodel_device={CREDENTIAL}; Path=/; HttpOnly; SameSite=Strict\r\n"
                    ),
                )
            };
            stream.write_all(answer.as_bytes()).await?;
            continue;
        }
        let let_in = !*revoked.lock().unwrap()
            && seen.header("authorization") == Some(&format!("Bearer {CREDENTIAL}"));
        if !let_in {
            let answer = json(
                401,
                json!({ "ok": false, "code": "not_paired", "message": "This device is not paired." }),
                "",
            );
            stream.write_all(answer.as_bytes()).await?;
            continue;
        }
        if seen.target == "/v1/events" {
            stream
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nkodel-api: 1\r\ntransfer-encoding: chunked\r\n\r\n")
                .await?;
            for part in ["event: node\ndata: {\"projects\":", "[]}\n\n"] {
                stream
                    .write_all(format!("{:x}\r\n{part}\r\n", part.len()).as_bytes())
                    .await?;
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
            stream.write_all(b"0\r\n\r\n").await?;
            continue;
        }
        let answer = json(
            200,
            json!({ "ok": true, "projects": [{ "id": "remote-app" }], "body": seen.body }),
            "set-cookie: other=1\r\n",
        );
        stream.write_all(answer.as_bytes()).await?;
    }
}

type Messages = Arc<Mutex<Vec<(u32, Value)>>>;

fn app() -> (App<MockRuntime>, Messages) {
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
    // No node on this socket: the local node is not running in these tests.
    let node = Node::at(std::env::temp_dir().join("kodel-desktop-no-such-node.sock"));
    let app = kodel_desktop::configure(builder, Kodel::new(None, Duration::from_secs(5)), node)
        .build(tauri::generate_context!())
        .expect("the app builds");
    (app, messages)
}

fn invoke(app: &App<MockRuntime>, cmd: &str, args: Value) -> Result<Value, Value> {
    let window = app.get_webview_window("main").unwrap_or_else(|| {
        WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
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

fn code(answer: Result<Value, Value>) -> String {
    answer.expect_err("the command fails")["code"]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn pair(app: &App<MockRuntime>, node: &RemoteNode) -> Value {
    invoke(
        app,
        "node_pair",
        json!({ "address": node.address, "code": CODE, "name": "Build box" }),
    )
    .expect("the node pairs")
}

#[test]
fn a_paired_remote_node_is_opened_and_called_with_a_credential_the_window_never_sees() {
    let remote = RemoteNode::start();
    let (app, _) = app();
    let before = invoke(&app, "nodes_list", json!({})).unwrap();
    assert_eq!(before["current"], "local");
    assert_eq!(before["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(before["nodes"][0]["kind"], "local");

    let listed = pair(&app, &remote);
    // Named after the host.
    let id = "127-0-0-1";
    assert_eq!(listed["current"], id, "{listed}");
    let entry = &listed["nodes"][1];
    assert_eq!(entry["kind"], "remote");
    assert_eq!(entry["name"], "Build box");
    assert_eq!(entry["address"], remote.address.as_str());
    assert_eq!(entry["device"], "dev1");
    assert!(!listed.to_string().contains("s3cr3t"), "{listed}");
    // The device is named after the app on the node.
    let pairing = &remote.seen()[0];
    let asked: Value = serde_json::from_str(&pairing.body).unwrap();
    assert!(
        asked["name"].as_str().unwrap().starts_with("Kodel desktop"),
        "{asked}"
    );

    let answer = invoke(
        &app,
        "node_fetch",
        json!({ "request": {
            "node": id,
            "method": "POST",
            "path": "/v1/projects/remote-app/tasks",
            "headers": [["content-type", "application/json"], ["authorization", "Bearer window"], ["cookie", "kodel_device=x"]],
            "body": "{\"title\":\"t\"}",
        }}),
    )
    .expect("the call answers");
    assert_eq!(answer["status"], 200);
    assert!(!answer.to_string().contains("s3cr3t"), "{answer}");
    assert!(!answer.to_string().contains("set-cookie"), "{answer}");
    let call = remote.seen().last().cloned().unwrap();
    assert_eq!(call.target, "/v1/projects/remote-app/tasks");
    assert_eq!(
        call.header("authorization"),
        Some(format!("Bearer {CREDENTIAL}").as_str())
    );
    assert_eq!(call.header("cookie"), None);
    assert_eq!(call.header("content-type"), Some("application/json"));
    assert_eq!(call.body, "{\"title\":\"t\"}");

    // A path outside the allow-list never reaches it.
    let seen = remote.seen().len();
    let refused = invoke(
        &app,
        "node_fetch",
        json!({ "request": { "node": id, "method": "POST", "path": "/v1/pair" } }),
    );
    assert_eq!(code(refused), "NODE_PATH_REFUSED");
    assert_eq!(remote.seen().len(), seen);

    // The list is open again in the same state.
    let again = invoke(&app, "nodes_list", json!({})).unwrap();
    assert_eq!(again, listed);
}

#[test]
fn a_stream_of_a_remote_node_comes_through_the_channel() {
    let remote = RemoteNode::start();
    let (app, messages) = app();
    let id = pair(&app, &remote)["current"].as_str().unwrap().to_owned();
    let opened = invoke(
        &app,
        "node_stream_open",
        json!({ "node": id, "path": "/v1/events", "headers": [["last-event-id", "3"]], "channel": "__CHANNEL__:7" }),
    )
    .expect("the stream opens");
    assert_eq!(opened["status"], 200);
    let until = Instant::now() + Duration::from_secs(5);
    while !messages
        .lock()
        .unwrap()
        .iter()
        .any(|(_, m)| m["kind"] == "end")
    {
        assert!(Instant::now() < until, "the stream did not end");
        std::thread::sleep(Duration::from_millis(20));
    }
    let text: String = messages
        .lock()
        .unwrap()
        .iter()
        .filter(|(c, m)| *c == 7 && m["kind"] == "chunk")
        .map(|(_, m)| m["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(text, "event: node\ndata: {\"projects\":[]}\n\n");
    let call = remote.seen().last().cloned().unwrap();
    assert_eq!(call.header("last-event-id"), Some("3"));
    assert_eq!(
        call.header("authorization"),
        Some(format!("Bearer {CREDENTIAL}").as_str())
    );
}

#[test]
fn a_wrong_code_a_bad_address_and_a_node_that_is_not_there_are_said() {
    let remote = RemoteNode::start();
    let (app, _) = app();
    let wrong = invoke(
        &app,
        "node_pair",
        json!({ "address": remote.address, "code": "nope" }),
    );
    let err = wrong.expect_err("refused");
    assert_eq!(err["code"], "NODE_PAIR_REFUSED");
    assert!(
        err["message"].as_str().unwrap().contains("bad_code"),
        "{err}"
    );
    for address in [
        "http://8.8.8.8:4317",
        "https://node.example/v1",
        "node.example",
    ] {
        let bad = invoke(
            &app,
            "node_pair",
            json!({ "address": address, "code": CODE }),
        );
        assert_eq!(code(bad), "BAD_NODE_ADDRESS", "{address}");
    }
    // A port nothing listens on.
    let closed = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap()
    };
    let gone = invoke(
        &app,
        "node_pair",
        json!({ "address": format!("http://{closed}"), "code": CODE }),
    );
    assert_eq!(code(gone), "NODE_UNREACHABLE");
    assert_eq!(
        invoke(&app, "nodes_list", json!({})).unwrap()["nodes"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let unknown = invoke(
        &app,
        "node_fetch",
        json!({ "request": { "node": "nobody", "method": "GET", "path": "/v1/projects" } }),
    );
    assert_eq!(code(unknown), "NODE_UNKNOWN");
}

#[test]
fn a_revoked_device_gets_the_refusal_of_the_node_and_a_forgotten_node_is_gone() {
    let remote = RemoteNode::start();
    let (app, _) = app();
    let id = pair(&app, &remote)["current"].as_str().unwrap().to_owned();
    *remote.revoked.lock().unwrap() = true;
    let answer = invoke(
        &app,
        "node_fetch",
        json!({ "request": { "node": id, "method": "GET", "path": "/v1/projects" } }),
    )
    .expect("the refusal comes back as it is");
    assert_eq!(answer["status"], 401);

    let local = invoke(&app, "node_select", json!({ "id": "local" })).unwrap();
    assert_eq!(local["current"], "local");
    let back = invoke(&app, "node_select", json!({ "id": id })).unwrap();
    assert_eq!(back["current"], id.as_str());
    assert_eq!(
        code(invoke(&app, "node_select", json!({ "id": "nobody" }))),
        "NODE_UNKNOWN"
    );
    let forgotten = invoke(&app, "node_forget", json!({ "id": id })).unwrap();
    assert_eq!(forgotten["current"], "local");
    assert_eq!(forgotten["nodes"].as_array().unwrap().len(), 1);
    let after = invoke(
        &app,
        "node_fetch",
        json!({ "request": { "node": id, "method": "GET", "path": "/v1/projects" } }),
    );
    assert_eq!(code(after), "NODE_UNKNOWN");
    assert_eq!(
        code(invoke(&app, "node_forget", json!({ "id": "local" }))),
        "NODE_UNKNOWN"
    );
    drop(remote.runtime);
}
