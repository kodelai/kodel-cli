//! `node_fetch`: one call of the window to a node: this machine's over its unix socket, or a remote one over HTTPS
//! with the app's credential there (`src/node/`). Only a path of the allow-list goes out (`node::routes`; to a
//! remote node not the person's local commands), with only the headers `/v1` reads; the answer comes back as the
//! node gave it (a 401 or a 404 included), status, headers and body, without `Set-Cookie`. A stream is not read
//! here but by `node_stream_open`.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;

use crate::error::{CommandError, NODE_PATH_REFUSED};
use crate::node::routes::{self, Kind, Refusal};
use crate::node::{Node, client};

/// How long a call waits for the node by default.
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
/// The longest wait a caller may ask for.
pub const MAX_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchRequest {
    /// The node: `local` (or none) for this machine's, else the id of a remote node (`nodes_list`).
    pub node: Option<String>,
    pub method: String,
    /// The path with its query: `/v1/projects/etude/runs/r_1/diff?path=a.ts`.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    /// How long to wait for the whole answer, in milliseconds; [`DEFAULT_TIMEOUT`] when absent.
    pub timeout_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct FetchAnswer {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

/// The allow-list's verdict on a request, for the kind of reading the command does and the node it goes to.
pub fn allowed(method: &str, path: &str, kind: Kind, remote: bool) -> Result<(), CommandError> {
    let shown: String = path.chars().take(120).collect();
    let refused = |why: String| CommandError::new(NODE_PATH_REFUSED, why);
    let checked = if remote {
        routes::check_remote(method, path)
    } else {
        routes::check(method, path)
    };
    match checked {
        Ok(route) if route.kind == kind => Ok(()),
        Ok(_) | Err(Refusal::WrongKind(_)) => Err(refused(match kind {
            Kind::Json => format!("{method} {shown:?} is a stream: open it with node_stream_open"),
            Kind::Stream => format!("{method} {shown:?} is not a stream: call it with node_fetch"),
        })),
        Err(Refusal::NotAllowed) => Err(refused(format!(
            "the window may not ask the node for {method} {shown:?}"
        ))),
        Err(Refusal::Malformed(why)) => Err(refused(format!(
            "{shown:?} is not a path the node is asked for: {why}"
        ))),
    }
}

pub fn timeout_of(asked: Option<u64>) -> Duration {
    asked
        .map(Duration::from_millis)
        .unwrap_or(DEFAULT_TIMEOUT)
        .clamp(Duration::from_millis(1), MAX_TIMEOUT)
}

#[tauri::command]
pub async fn node_fetch(
    node: State<'_, Node>,
    request: FetchRequest,
) -> Result<FetchAnswer, CommandError> {
    let target = node.target(request.node.as_deref()).await?;
    allowed(
        &request.method,
        &request.path,
        Kind::Json,
        target.is_remote(),
    )?;
    let within = timeout_of(request.timeout_ms);
    let (head, body) = client::fetch_from(
        &target,
        client::Outgoing {
            method: &request.method,
            target: &request.path,
            headers: &request.headers,
            body: request.body,
        },
        within,
    )
    .await?;
    Ok(FetchAnswer {
        status: head.status,
        headers: head.headers,
        body,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stream_is_not_fetched_and_a_json_path_is_not_streamed() {
        for remote in [false, true] {
            assert!(allowed("GET", "/v1/projects", Kind::Json, remote).is_ok());
            assert!(allowed("GET", "/v1/events", Kind::Stream, remote).is_ok());
            let err = allowed("GET", "/v1/events", Kind::Json, remote).unwrap_err();
            assert_eq!(err.code, NODE_PATH_REFUSED);
            assert!(err.message.contains("node_stream_open"), "{err}");
            let err = allowed("GET", "/v1/projects", Kind::Stream, remote).unwrap_err();
            assert!(err.message.contains("node_fetch"), "{err}");
            let err = allowed("POST", "/mcp", Kind::Json, remote).unwrap_err();
            assert_eq!(err.code, NODE_PATH_REFUSED);
        }
    }

    #[test]
    fn the_wait_is_bounded() {
        assert_eq!(timeout_of(None), DEFAULT_TIMEOUT);
        assert_eq!(timeout_of(Some(0)), Duration::from_millis(1));
        assert_eq!(timeout_of(Some(250)), Duration::from_millis(250));
        assert_eq!(timeout_of(Some(u64::MAX)), MAX_TIMEOUT);
    }
}
