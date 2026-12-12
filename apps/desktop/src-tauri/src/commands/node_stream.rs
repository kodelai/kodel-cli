//! `node_stream_open` and `node_stream_close`: a stream of a node (`GET /v1/events`, a run's agent events) over
//! this machine's socket or from a remote node, its body handed to the window through a `tauri::ipc::Channel` as
//! it comes.
//!
//! Rust only carries the bytes. Parsing the events, `Last-Event-ID` and the reconnect stay in the frontend
//! (`fetchEvents` of `@kodel-ai/node-client`), which reads this stream as the body of a `fetch` answer: the
//! window sends `last-event-id` itself when it opens the stream again.
//!
//! `open` answers once the node sent the head of its answer: an id, the status and the headers. The body follows
//! on the channel, `chunk` by `chunk`, then one `end` (the node closed it) or one `error` (it broke off). Messages
//! may reach the window before the answer of `open` does. `close` stops the stream and its connection; the
//! channel then gets nothing more.

use std::time::Duration;

use serde::Serialize;
use tauri::State;
use tauri::ipc::Channel;

use crate::commands::node_fetch::allowed;
use crate::error::{CommandError, NODE_STREAM_BROKEN, NODE_TOO_MANY_STREAMS};
use crate::node::client::{self, Utf8Chunks};
use crate::node::remotes::LOCAL_ID;
use crate::node::routes::Kind;
use crate::node::{MAX_STREAMS, Node, Streams};

/// How long `open` waits for the head of the node's answer.
pub const OPEN_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StreamMessage {
    Chunk { text: String },
    End,
    Error { code: &'static str, message: String },
}

#[derive(Debug, Serialize)]
pub struct StreamAnswer {
    pub id: u32,
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

#[tauri::command]
pub async fn node_stream_open(
    state: State<'_, Node>,
    node: Option<String>,
    path: String,
    headers: Option<Vec<(String, String)>>,
    channel: Channel<StreamMessage>,
) -> Result<StreamAnswer, CommandError> {
    allowed("GET", &path, Kind::Stream)?;
    let streams = state.streams().clone();
    let Some(id) = streams.reserve(node.as_deref().unwrap_or(LOCAL_ID)) else {
        return Err(CommandError::new(
            NODE_TOO_MANY_STREAMS,
            format!("the window holds {MAX_STREAMS} streams of the node already"),
        ));
    };
    // Gives the place back if the stream does not open, the call is dropped included; an open stream keeps it.
    struct Release(Streams, u32);
    impl Drop for Release {
        fn drop(&mut self) {
            self.0.release(self.1);
        }
    }
    let _release = Release(streams.clone(), id);
    // Its place is held before the credential is read, so a forget or a new pairing that ends the node's streams
    // reaches this one too.
    let target = state.target(node.as_deref()).await?;
    let headers = headers.unwrap_or_default();
    let open = client::send_to(
        &target,
        client::Outgoing {
            method: "GET",
            target: &path,
            headers: &headers,
            body: None,
        },
        OPEN_TIMEOUT,
    )
    .await?;
    let head = open.head.clone();
    let (go, ready) = tokio::sync::oneshot::channel::<()>();
    let (cut, cut_off) = tokio::sync::oneshot::channel::<()>();
    let done = streams.clone();
    let task = tokio::spawn(async move {
        // Registered before it reads, so an end that comes at once is not left behind in the table.
        if ready.await.is_err() {
            return;
        }
        pump(open, &channel, cut_off).await;
        done.ended(id);
    });
    if !streams.insert(id, task.abort_handle(), cut) {
        // Closed while it opened (a new page, its node forgotten): nobody reads it.
        task.abort();
        return Err(CommandError::new(
            NODE_STREAM_BROKEN,
            "the stream was closed while it opened",
        ));
    }
    let _ = go.send(());
    Ok(StreamAnswer {
        id,
        status: head.status,
        headers: head.headers,
    })
}

/// Hands the body to the channel until it ends, breaks off, the window is gone, or `cut_off` says the page changed.
async fn pump(
    open: client::Open,
    channel: &Channel<StreamMessage>,
    mut cut_off: tokio::sync::oneshot::Receiver<()>,
) {
    let mut body = open.body;
    let mut text = Utf8Chunks::default();
    loop {
        let frame = tokio::select! {
            biased;
            cut = &mut cut_off => {
                // Dropped unsent: `node_stream_close`, which aborts this task anyway.
                if cut.is_ok() {
                    let _ = channel.send(StreamMessage::Error {
                        code: NODE_STREAM_BROKEN,
                        message: "the stream was closed for a new page of the window".into(),
                    });
                }
                return;
            }
            frame = body.chunk() => frame,
        };
        let message = match frame {
            None => {
                let rest = text.finish();
                if !rest.is_empty() && channel.send(StreamMessage::Chunk { text: rest }).is_err() {
                    return;
                }
                let _ = channel.send(StreamMessage::End);
                return;
            }
            Some(Err(e)) => {
                let _ = channel.send(StreamMessage::Error {
                    code: NODE_STREAM_BROKEN,
                    message: format!("the stream broke off: {e}"),
                });
                return;
            }
            Some(Ok(data)) => StreamMessage::Chunk {
                text: text.push(&data),
            },
        };
        if matches!(&message, StreamMessage::Chunk { text } if text.is_empty()) {
            continue;
        }
        if channel.send(message).is_err() {
            return;
        }
    }
}

/// Stops a stream. An id that is not open (already closed, or ended by the node) is no error.
#[tauri::command]
pub fn node_stream_close(node: State<'_, Node>, id: u32) {
    node.streams().close(id);
}
