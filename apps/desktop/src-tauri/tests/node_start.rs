//! `node_start` through the real IPC path and permissions, on the mock runtime, with a fake `kodel` that serves a
//! fake node on the socket of its state base (`tests/fixtures/kodel-daemon`, which runs `test/fake-kodel.ts` with
//! Bun), refuses, or hangs. Each test has a state base of its own in a temporary folder. Needs `bun` in the `PATH`
//! and a sandbox that lets a test listen on a unix socket.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use kodel_desktop::kodel::Kodel;
use kodel_desktop::node::Node;
use kodel_desktop::node::start::{Outcome, answers, log_paths, record_path, started_by_app};
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, Manager, WebviewUrl, WebviewWindowBuilder};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

/// A state base of its own, short for the length limit of a socket's path. Removing it stops the fake node the
/// test started there, if it still runs.
struct Base(PathBuf);

impl Base {
    fn new(mode: &str) -> Self {
        static COUNTER: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("kns-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("a temporary folder");
        std::fs::write(dir.join("fake-kodel.mode"), mode).unwrap();
        Self(dir)
    }

    fn socket(&self) -> PathBuf {
        self.0.join("run").join("node.sock")
    }

    /// How many times `kodel daemon run` was started here.
    fn starts(&self) -> usize {
        std::fs::read_to_string(self.0.join("fake-kodel.calls"))
            .map(|t| t.lines().filter(|l| *l == "daemon run").count())
            .unwrap_or(0)
    }

    fn recorded_pid(&self) -> Option<u32> {
        let text = std::fs::read_to_string(record_path(&self.0)).ok()?;
        let record: Value = serde_json::from_str(&text).ok()?;
        record["pid"].as_u64().map(|p| p as u32)
    }
}

impl Drop for Base {
    fn drop(&mut self) {
        if let Some(pid) = self.recorded_pid()
            && pid != std::process::id()
        {
            stop(pid);
        }
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn stop(pid: u32) {
    let _ = std::process::Command::new("kill")
        .arg(pid.to_string())
        .status();
}

fn app(kodel: Kodel, node: Node) -> App<MockRuntime> {
    kodel_desktop::configure(mock_builder(), kodel, node)
        .build(tauri::generate_context!())
        .expect("the app builds")
}

fn fake_kodel() -> Kodel {
    Kodel::new(Some(fixture("kodel-daemon")), Duration::from_secs(5))
}

fn invoke(app: &App<MockRuntime>, label: &str, cmd: &str) -> Result<Value, Value> {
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
            body: InvokeBody::Json(json!({})),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|body| body.deserialize::<Value>().expect("a json answer"))
}

fn error(answer: Result<Value, Value>) -> (String, String) {
    let err = answer.expect_err("the command fails");
    (
        err["code"].as_str().unwrap_or_default().to_owned(),
        err["message"].as_str().unwrap_or_default().to_owned(),
    )
}

fn node_answers(socket: &Path) -> bool {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(answers(socket, Duration::from_secs(2)))
}

#[test]
fn with_no_node_the_app_starts_one_that_outlives_it_and_never_a_second() {
    let base = Base::new("ok");
    let app = app(fake_kodel(), Node::in_base(&base.0));
    let started = invoke(&app, "main", "node_start").expect("the node starts");
    assert_eq!(started["outcome"], "started", "{started}");
    let pid = started["pid"].as_u64().expect("its pid") as u32;
    assert_eq!(base.recorded_pid(), Some(pid));
    let (log, _) = log_paths(&base.0);
    assert_eq!(started["log"], log.display().to_string());
    assert!(
        std::fs::read_to_string(&log)
            .unwrap()
            .contains("listening on"),
        "what the node prints goes to its log"
    );
    assert!(node_answers(&base.socket()));
    // The app notes the node it started: an update restarts that one.
    assert_eq!(started_by_app(&base.0), Some(pid));
    let check = invoke(&app, "main", "update_check").expect("a build with no updater answers");
    assert_eq!(check["node"], "app", "{check}");
    assert_eq!(check["install"], "none", "{check}");

    // Asked again, the app finds it running and starts nothing.
    let again = invoke(&app, "main", "node_start").expect("the node runs");
    assert_eq!(again["outcome"], "running", "{again}");
    assert_eq!(again["pid"].as_u64(), Some(u64::from(pid)));
    assert_eq!(base.starts(), 1);

    // The app goes, the node stays.
    drop(app);
    std::thread::sleep(Duration::from_millis(300));
    assert!(node_answers(&base.socket()), "the node outlives the app");
    let app = self::app(fake_kodel(), Node::in_base(&base.0));
    assert_eq!(
        invoke(&app, "main", "node_start").unwrap()["outcome"],
        "running"
    );
    assert_eq!(base.starts(), 1);
}

#[test]
fn a_node_that_comes_up_slowly_is_waited_for() {
    let base = Base::new("slow");
    let app = app(fake_kodel(), Node::in_base(&base.0));
    let at = Instant::now();
    let started = invoke(&app, "main", "node_start").expect("the node starts");
    assert_eq!(started["outcome"], "started");
    assert!(at.elapsed() >= Duration::from_millis(900));
    assert_eq!(base.starts(), 1);
}

#[test]
fn two_starts_at_once_start_one_node() {
    let base = Base::new("slow");
    let node = Node::in_base(&base.0);
    let command = fake_kodel().daemon_command();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    let (a, b) = runtime
        .block_on(async { tokio::join!(node.start(command.clone()), node.start(command.clone())) });
    let mut outcomes = [a.unwrap().outcome, b.unwrap().outcome];
    outcomes.sort_by_key(|o| *o == Outcome::Running);
    assert_eq!(outcomes, [Outcome::Started, Outcome::Running]);
    assert_eq!(base.starts(), 1);
}

#[test]
fn a_daemon_that_exits_is_reported_with_its_first_error_line() {
    let base = Base::new("refuse");
    let app = app(fake_kodel(), Node::in_base(&base.0));
    let (code, message) = error(invoke(&app, "main", "node_start"));
    assert_eq!(code, "NODE_START_FAILED");
    assert!(message.contains("code 78"), "{message}");
    assert!(
        message.contains("kodel daemon is already running (pid 4242"),
        "{message}"
    );
}

#[test]
fn a_daemon_that_never_answers_is_given_up_on_and_left_running() {
    let base = Base::new("hang");
    // Long enough for the fake (a Bun process) to take its record on a loaded machine: a shorter wait gave up before
    // the record was there, and the answer named no pid.
    let app = app(
        fake_kodel(),
        Node::in_base(&base.0).with_start_timeout(Duration::from_secs(6)),
    );
    let (code, message) = error(invoke(&app, "main", "node_start"));
    assert_eq!(code, "NODE_START_TIMEOUT");
    let pid = base.recorded_pid().expect("the hanging node's record");
    assert!(message.contains(&format!("pid {pid}")), "{message}");
    assert!(message.contains("left running"), "{message}");
    // Asked again, the app sees the record of a live node and does not start another.
    let (code, message) = error(invoke(&app, "main", "node_start"));
    assert_eq!(code, "NODE_NOT_ANSWERING");
    assert!(message.contains(&format!("pid {pid}")), "{message}");
    assert_eq!(base.starts(), 1);
}

#[test]
fn a_live_node_in_the_record_is_not_started_again() {
    let base = Base::new("ok");
    std::fs::create_dir_all(base.0.join("daemon")).unwrap();
    // This very process stands for a node that runs and does not answer on the socket.
    std::fs::write(
        record_path(&base.0),
        json!({ "v": 1, "pid": std::process::id() }).to_string(),
    )
    .unwrap();
    let app = app(
        fake_kodel(),
        Node::in_base(&base.0).with_start_timeout(Duration::from_millis(500)),
    );
    let (code, message) = error(invoke(&app, "main", "node_start"));
    assert_eq!(code, "NODE_NOT_ANSWERING");
    assert!(message.contains("Update kodel"), "{message}");
    assert_eq!(base.starts(), 0);
}

#[test]
fn the_record_of_a_node_that_is_gone_does_not_stop_a_start() {
    let base = Base::new("ok");
    std::fs::create_dir_all(base.0.join("daemon")).unwrap();
    let mut gone = std::process::Command::new("true").spawn().unwrap();
    let gone_pid = gone.id();
    gone.wait().unwrap();
    std::fs::write(
        record_path(&base.0),
        json!({ "v": 1, "pid": gone_pid }).to_string(),
    )
    .unwrap();
    let app = app(fake_kodel(), Node::in_base(&base.0));
    assert_eq!(
        invoke(&app, "main", "node_start").unwrap()["outcome"],
        "started"
    );
}

#[test]
fn without_kodel_nothing_is_started() {
    let base = Base::new("ok");
    let app = app(
        Kodel::new(None, Duration::from_secs(5)),
        Node::in_base(&base.0),
    );
    assert_eq!(
        error(invoke(&app, "main", "node_start")).0,
        "KODEL_NOT_FOUND"
    );
    let missing = Kodel::new(
        Some(PathBuf::from("/nonexistent/kodel")),
        Duration::from_secs(5),
    );
    let app = self::app(missing, Node::in_base(&base.0));
    assert_eq!(
        error(invoke(&app, "main", "node_start")).0,
        "KODEL_NOT_FOUND"
    );
}

#[test]
fn a_socket_the_app_was_pointed_at_is_not_started() {
    let base = Base::new("ok");
    let app = app(fake_kodel(), Node::at(base.socket()));
    assert_eq!(
        invoke(&app, "main", "node_config").unwrap()["canStart"],
        false
    );
    assert_eq!(
        error(invoke(&app, "main", "node_start")).0,
        "NODE_START_UNAVAILABLE"
    );
    assert_eq!(base.starts(), 0);
    let app = self::app(fake_kodel(), Node::in_base(&base.0).without_start());
    assert_eq!(
        error(invoke(&app, "main", "node_start")).0,
        "NODE_START_UNAVAILABLE"
    );
    assert_eq!(base.starts(), 0);
    let app = self::app(fake_kodel(), Node::in_base(&base.0));
    let config = invoke(&app, "main", "node_config").unwrap();
    assert_eq!(config["canStart"], true);
    assert_eq!(config["socket"], base.socket().display().to_string());
}

#[test]
fn a_window_without_the_grant_cannot_start_the_node() {
    let base = Base::new("ok");
    let app = app(fake_kodel(), Node::in_base(&base.0));
    assert!(invoke(&app, "other", "node_start").is_err());
    assert_eq!(base.starts(), 0);
}
