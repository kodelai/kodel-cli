//! The commands through the real IPC path and the real permissions of `tauri.conf.json` and `capabilities/`, on
//! the mock runtime (no window is opened), with fake `kodel` programs from `tests/fixtures`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kodel_desktop::commands::notify::{Notifications, Target, Told};
use kodel_desktop::kodel::Kodel;
use kodel_desktop::tray::Waiting;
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

fn app(kodel: Kodel) -> App<MockRuntime> {
    kodel_desktop::configure(
        mock_builder(),
        kodel,
        kodel_desktop::node::Node::at("/nonexistent/node.sock"),
    )
    .build(tauri::generate_context!())
    .expect("the app builds")
}

fn kodel(name: &str) -> Kodel {
    Kodel::new(Some(fixture(name)), Duration::from_secs(5))
}

/// Calls `cmd` from a window labelled `label`, as the frontend's `invoke` does.
fn invoke(app: &App<MockRuntime>, label: &str, cmd: &str) -> Result<Value, Value> {
    invoke_with(app, label, cmd, json!({}))
}

/// Calls `cmd` with `args` from a window labelled `label`.
fn invoke_with(
    app: &App<MockRuntime>,
    label: &str,
    cmd: &str,
    args: Value,
) -> Result<Value, Value> {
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

fn code(answer: Result<Value, Value>) -> Value {
    answer.expect_err("the command fails")["code"].clone()
}

#[test]
fn kodel_version_returns_the_version_kodel_prints() {
    let app = app(kodel("kodel-ok"));
    assert_eq!(
        invoke(&app, "main", "kodel_version"),
        Ok(json!({ "version": "0.1.0" }))
    );
}

#[test]
fn kodel_version_refuses_output_that_is_not_a_version() {
    let app = app(kodel("kodel-garbage"));
    assert_eq!(
        code(invoke(&app, "main", "kodel_version")),
        "KODEL_BAD_OUTPUT"
    );
}

#[test]
fn kodel_version_reports_a_failing_kodel_with_its_first_error_line() {
    let app = app(kodel("kodel-fails"));
    let err = invoke(&app, "main", "kodel_version").expect_err("the command fails");
    assert_eq!(err["code"], "KODEL_FAILED");
    assert!(
        err["message"]
            .as_str()
            .unwrap()
            .contains("kodel: something broke"),
        "{err}"
    );
}

#[test]
fn kodel_version_gives_up_on_a_kodel_that_does_not_answer() {
    let app = app(Kodel::new(
        Some(fixture("kodel-hangs")),
        Duration::from_millis(300),
    ));
    assert_eq!(code(invoke(&app, "main", "kodel_version")), "KODEL_TIMEOUT");
}

#[test]
fn kodel_version_without_kodel_is_not_found() {
    let app = app(Kodel::new(None, Duration::from_secs(5)));
    assert_eq!(
        code(invoke(&app, "main", "kodel_version")),
        "KODEL_NOT_FOUND"
    );
}

#[test]
fn a_window_without_a_capability_cannot_call_the_command() {
    let app = app(kodel("kodel-ok"));
    let err = invoke(&app, "other", "kodel_version").expect_err("refused");
    assert!(
        err.as_str().unwrap_or_default().contains("not allowed"),
        "{err}"
    );
}

#[test]
fn an_unknown_command_is_refused() {
    let app = app(kodel("kodel-ok"));
    assert!(invoke(&app, "main", "no_such_command").is_err());
}

/// An app whose notifications are kept for the test instead of shown.
fn quiet_app() -> App<MockRuntime> {
    let app = app(kodel("kodel-ok"));
    app.state::<Notifications>().record();
    app
}

#[test]
fn notify_hands_the_title_and_body_on() {
    let app = quiet_app();
    assert_eq!(
        invoke_with(
            &app,
            "main",
            "notify",
            json!({ "title": "Gate: review", "body": "Run r1 waits for you" })
        ),
        Ok(Value::Null)
    );
    let taken = app.state::<Notifications>().taken();
    assert_eq!(taken.len(), 1);
    assert_eq!(
        (
            taken[0].title.as_str(),
            taken[0].body.as_str(),
            &taken[0].target
        ),
        ("Gate: review", "Run r1 waits for you", &None)
    );
}

fn target(node: &str, run: &str) -> Target {
    Target {
        node: node.into(),
        run: run.into(),
    }
}

#[test]
fn notify_keeps_the_run_a_notification_is_about() {
    let app = quiet_app();
    let args = json!({
        "title": "Failed: ship it",
        "body": "etude · build",
        "target": { "node": "n-remote", "run": "r-7" },
    });
    assert_eq!(invoke_with(&app, "main", "notify", args), Ok(Value::Null));
    let taken: Vec<Told> = app.state::<Notifications>().taken();
    assert_eq!(taken[0].target, Some(target("n-remote", "r-7")));
    assert_eq!(
        app.state::<Notifications>().target(taken[0].id),
        Some(target("n-remote", "r-7"))
    );
}

#[test]
fn notify_refuses_a_target_that_is_not_a_node_and_a_run() {
    let app = quiet_app();
    for t in [
        json!({ "node": "", "run": "r" }),
        json!({ "node": "local", "run": "r\u{1b}" }),
        json!({ "node": "local", "run": "r".repeat(257) }),
    ] {
        let args = json!({ "title": "t", "body": "", "target": t });
        assert_eq!(
            code(invoke_with(&app, "main", "notify", args)),
            "NOTIFY_INVALID"
        );
    }
    let args = json!({ "title": "t", "body": "", "target": { "run": "r" } });
    assert!(invoke_with(&app, "main", "notify", args).is_err());
    assert!(app.state::<Notifications>().taken().is_empty());
}

/// A channel of the window's that keeps the runs it is handed.
fn opened_channel() -> (
    tauri::ipc::Channel<Target>,
    std::sync::Arc<std::sync::Mutex<Vec<Target>>>,
) {
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let keep = std::sync::Arc::clone(&seen);
    let channel = tauri::ipc::Channel::new(move |body| {
        keep.lock()
            .unwrap()
            .push(body.deserialize::<Target>().expect("a target"));
        Ok(())
    });
    (channel, seen)
}

#[test]
fn a_click_on_a_notification_hands_its_run_to_the_window() {
    let app = quiet_app();
    let args = json!({ "title": "Gate", "body": "", "target": { "node": "local", "run": "r-1" } });
    invoke_with(&app, "main", "notify", args).expect("sent");
    let plain = json!({ "title": "No run", "body": "" });
    invoke_with(&app, "main", "notify", plain).expect("sent");
    let taken = app.state::<Notifications>().taken();
    let (channel, seen) = opened_channel();
    app.state::<Notifications>().listen("main", channel);
    kodel_desktop::commands::notify::clicked(app.handle(), Some(taken[0].id));
    // A notification that named no run, or one the system did not say, only brings the window back.
    kodel_desktop::commands::notify::clicked(app.handle(), Some(taken[1].id));
    kodel_desktop::commands::notify::clicked(app.handle(), None);
    assert_eq!(*seen.lock().unwrap(), vec![target("local", "r-1")]);
}

#[test]
fn a_click_before_the_window_listens_is_handed_on_once_it_does() {
    let app = quiet_app();
    let args = json!({ "title": "Gate", "body": "", "target": { "node": "local", "run": "r-2" } });
    invoke_with(&app, "main", "notify", args).expect("sent");
    let id = app.state::<Notifications>().taken()[0].id;
    kodel_desktop::commands::notify::clicked(app.handle(), Some(id));
    let (channel, seen) = opened_channel();
    app.state::<Notifications>().listen("main", channel);
    assert_eq!(*seen.lock().unwrap(), vec![target("local", "r-2")]);
    // Handed once: a page that listens again later is not sent it a second time.
    let (again, seen_again) = opened_channel();
    app.state::<Notifications>().listen("main", again);
    assert!(seen_again.lock().unwrap().is_empty());
}

#[test]
fn notify_refuses_a_title_or_body_out_of_bounds() {
    let app = quiet_app();
    for args in [
        json!({ "title": "", "body": "x" }),
        json!({ "title": "a".repeat(121), "body": "" }),
        json!({ "title": "t", "body": "b".repeat(1001) }),
        json!({ "title": "t\u{1b}[2J", "body": "" }),
    ] {
        assert_eq!(
            code(invoke_with(&app, "main", "notify", args)),
            "NOTIFY_INVALID"
        );
    }
    assert!(app.state::<Notifications>().taken().is_empty());
}

#[test]
fn notify_without_its_arguments_is_refused() {
    let app = quiet_app();
    assert!(invoke_with(&app, "main", "notify", json!({ "title": "t" })).is_err());
    assert!(app.state::<Notifications>().taken().is_empty());
}

#[test]
fn tasknshz_a_node_opens_in_one_window_and_a_new_window_asks_which() {
    let app = app(kodel("kodel-ok"));
    // The main window shows this machine's node.
    let main = invoke_with(&app, "main", "nodes_list", json!({})).unwrap();
    assert_eq!(main["current"], "local");
    // A new window with no node asks which.
    let opened = invoke_with(&app, "main", "window_open", json!({})).unwrap();
    assert_eq!(opened["window"], "node-1");
    let fresh = invoke_with(&app, "node-1", "nodes_list", json!({})).unwrap();
    assert_eq!(fresh["current"], "", "{fresh}");
    assert_eq!(fresh["nodes"][0]["openElsewhere"], true);
    // A node another window shows brings that window forward rather than opening twice.
    let again = invoke_with(&app, "main", "window_open", json!({ "id": "local" })).unwrap();
    assert_eq!(again["window"], "main");
    assert_eq!(
        code(invoke_with(
            &app,
            "main",
            "window_open",
            json!({ "id": "nobody" })
        )),
        "NODE_UNKNOWN"
    );
    let chose = invoke_with(&app, "node-1", "node_select", json!({ "id": "local" })).unwrap();
    assert_eq!(
        chose["current"], "",
        "this window still shows nothing: main shows it"
    );
}

#[test]
fn a_window_without_a_capability_cannot_notify_or_open_a_window() {
    let app = quiet_app();
    for (cmd, args) in [
        ("notify", json!({ "title": "t", "body": "b" })),
        ("notify_listen", json!({ "channel": "__CHANNEL__:9" })),
        ("window_open", json!({})),
        ("nodes_watch_listen", json!({ "channel": "__CHANNEL__:9" })),
        ("node_setup", json!({ "local": "on" })),
    ] {
        let err = invoke_with(&app, "other", cmd, args).expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
    assert!(app.state::<Notifications>().taken().is_empty());
    assert_eq!(app.state::<Waiting>().get(), 0);
}

#[test]
fn the_main_window_is_granted_none_of_the_notification_plugin() {
    let app = quiet_app();
    for cmd in [
        "plugin:notification|notify",
        "plugin:notification|request_permission",
        "plugin:notification|is_permission_granted",
        "plugin:notification|register_action_types",
    ] {
        let err = invoke_with(&app, "main", cmd, json!({ "options": { "title": "t" } }))
            .expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
}

#[test]
fn the_main_window_is_granted_none_of_the_dialog_plugin() {
    let app = quiet_app();
    for cmd in [
        "plugin:dialog|open",
        "plugin:dialog|save",
        "plugin:dialog|message",
        "plugin:dialog|ask",
        "plugin:dialog|confirm",
    ] {
        let err = invoke_with(&app, "main", cmd, json!({ "options": {} })).expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
}

#[test]
fn a_window_without_a_capability_cannot_pick_a_folder() {
    let app = quiet_app();
    let err =
        invoke_with(&app, "other", "pick_folder", json!({ "title": "t" })).expect_err("refused");
    assert!(
        err.as_str().unwrap_or_default().contains("not allowed"),
        "{err}"
    );
}

#[test]
fn pick_folder_refuses_a_title_it_does_not_show() {
    let app = quiet_app();
    let err =
        invoke_with(&app, "main", "pick_folder", json!({ "title": "a\nb" })).expect_err("refused");
    assert_eq!(err["code"], "PICK_INVALID", "{err}");
}

#[test]
fn a_window_without_a_capability_cannot_open_an_address() {
    let app = quiet_app();
    let err = invoke_with(
        &app,
        "other",
        "open_external",
        json!({ "url": "https://github.com/login/device" }),
    )
    .expect_err("refused");
    assert!(
        err.as_str().unwrap_or_default().contains("not allowed"),
        "{err}"
    );
}

#[test]
fn open_external_refuses_what_is_not_a_web_address() {
    let app = quiet_app();
    for url in ["file:///etc/passwd", "vscode://file/x", "https://"] {
        let err =
            invoke_with(&app, "main", "open_external", json!({ "url": url })).expect_err("refused");
        assert_eq!(err["code"], "OPEN_INVALID", "{url}: {err}");
    }
}

#[test]
fn a_build_without_the_updater_finds_no_update_and_installs_none() {
    let app = app(kodel("kodel-ok"));
    let check = invoke(&app, "main", "update_check").expect("it answers");
    assert_eq!(check["install"], "none", "{check}");
    assert_eq!(check["available"], Value::Null);
    assert_eq!(check["node"], "none", "no node answers at the socket");
    assert_eq!(check["current"], app.package_info().version.to_string());
    assert_eq!(
        code(invoke_with(
            &app,
            "main",
            "update_install",
            json!({ "onProgress": "__CHANNEL__:7" })
        )),
        "UPDATE_UNAVAILABLE"
    );
}

#[test]
fn a_window_without_the_grant_cannot_install_an_update() {
    let app = app(kodel("kodel-ok"));
    assert!(invoke(&app, "other", "update_check").is_err());
    assert!(invoke(&app, "other", "update_install").is_err());
}

#[test]
fn tasknshz_the_ssh_commands_check_the_server_and_refuse_other_windows() {
    let app = app(kodel("kodel-ok"));
    for host in ["-oProxyCommand=touch /tmp/x", "a;b", "$(id)", "x y"] {
        assert_eq!(
            code(invoke_with(
                &app,
                "main",
                "ssh_probe",
                json!({ "host": host })
            )),
            "NODE_REQUEST_INVALID",
            "{host}"
        );
        assert_eq!(
            code(invoke_with(
                &app,
                "main",
                "ssh_open_terminal",
                json!({ "host": host, "fix": "keygen" })
            )),
            "NODE_REQUEST_INVALID",
            "{host}"
        );
    }
    assert!(
        invoke_with(
            &app,
            "main",
            "ssh_open_terminal",
            json!({ "host": "box", "fix": "rm -rf" })
        )
        .is_err(),
        "a fix is one of three"
    );
    assert!(
        invoke_with(&app, "main", "ssh_hosts", json!({}))
            .unwrap()
            .is_array()
    );
    for (cmd, args) in [
        ("ssh_hosts", json!({})),
        ("ssh_probe", json!({ "host": "box" })),
        ("ssh_trust_host", json!({ "host": "box" })),
        (
            "ssh_open_terminal",
            json!({ "host": "box", "fix": "keygen" }),
        ),
        ("node_install_cancel", json!({})),
    ] {
        let err = invoke_with(&app, "other", cmd, args).expect_err("refused");
        assert!(
            err.as_str().unwrap_or_default().contains("not allowed"),
            "{cmd}: {err}"
        );
    }
}

#[test]
fn tasknshz_a_server_that_does_not_answer_is_said_so() {
    let app = app(kodel("kodel-ok"));
    let probe = invoke_with(
        &app,
        "main",
        "ssh_probe",
        json!({ "host": "nosuchhost.invalid" }),
    )
    .unwrap();
    assert_eq!(probe["auth"], "unreachable", "{probe}");
    assert!(
        probe["fixes"]["copyId"]
            .as_str()
            .unwrap()
            .contains("'nosuchhost.invalid'")
    );
}
