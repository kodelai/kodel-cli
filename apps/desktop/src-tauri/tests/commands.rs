//! The commands through the real IPC path and the real permissions of `tauri.conf.json` and `capabilities/`, on
//! the mock runtime (no window is opened), with fake `kodel` programs from `tests/fixtures`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use kodel_desktop::kodel::Kodel;
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
use tauri::webview::InvokeRequest;
use tauri::{App, WebviewUrl, WebviewWindowBuilder};

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures")
        .join(name)
}

fn app(kodel: Kodel) -> App<MockRuntime> {
    kodel_desktop::configure(mock_builder(), kodel)
        .build(tauri::generate_context!())
        .expect("the app builds")
}

fn kodel(name: &str) -> Kodel {
    Kodel::new(Some(fixture(name)), Duration::from_secs(5))
}

/// Calls `cmd` from a window labelled `label`, as the frontend's `invoke` does.
fn invoke(app: &App<MockRuntime>, label: &str, cmd: &str) -> Result<Value, Value> {
    let window = WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .build()
        .expect("the window builds");
    get_ipc_response(
        &window,
        InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().expect("a url"),
            body: InvokeBody::default(),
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

#[test]
fn node_config_answers_an_address_and_maybe_a_token() {
    let app = app(kodel("kodel-ok"));
    let config = invoke(&app, "main", "node_config").expect("the command answers");
    assert!(
        config["address"]
            .as_str()
            .is_some_and(|a| a.starts_with("http")),
        "{config}"
    );
    assert!(
        config["token"].is_null() || config["token"].is_string(),
        "{config}"
    );
}

#[test]
fn a_window_without_a_capability_cannot_read_the_node_config() {
    let app = app(kodel("kodel-ok"));
    let err = invoke(&app, "other", "node_config").expect_err("refused");
    assert!(
        err.as_str().unwrap_or_default().contains("not allowed"),
        "{err}"
    );
}
