//! One HTTP/1.1 request to the node over its unix socket. A connection per request: the node is on this
//! machine, a connect costs microseconds, and a stream that is closed takes its connection with it. The checks of a
//! request ([`build`]'s headers and size) and the answer's shape ([`Open`], [`Body`]) are shared with a remote node
//! ([`super::remote`]).

use std::path::Path;
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::header::{HOST, HeaderName, HeaderValue};
use hyper::{Request, Response};
use hyper_util::rt::TokioIo;
use serde::Serialize;
use tokio::net::UnixStream;
use tokio::task::AbortHandle;

use crate::error::{
    CommandError, NODE_BAD_ANSWER, NODE_REQUEST_INVALID, NODE_TIMEOUT, NODE_UNREACHABLE,
};

/// The headers the window may send: what `/v1` reads. Anything else is dropped, a cookie and `Authorization`
/// above all: the socket is the way in, and nothing of a device or a token goes to the node from here.
pub const FORWARDED_HEADERS: &[&str] = &["accept", "content-type", "last-event-id"];
/// The largest body the window may send (a comment, a question, a new task).
pub const MAX_REQUEST_BODY: usize = 4 * 1024 * 1024;
/// The largest JSON answer read whole (a diff of a big file).
pub const MAX_RESPONSE_BODY: usize = 32 * 1024 * 1024;

/// A request the commands have checked: a method and a target of the allow-list.
pub struct Outgoing<'a> {
    pub method: &'a str,
    pub target: &'a str,
    pub headers: &'a [(String, String)],
    pub body: Option<String>,
}

/// An answer's status and headers, without `Set-Cookie`: the window keeps nothing of the node's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Head {
    pub status: u16,
    pub headers: Vec<(String, String)>,
}

/// An answer whose body is still to be read, with the connection it comes on. Dropping it closes the connection.
pub struct Open {
    pub head: Head,
    pub body: Body,
}

/// The body of an answer: from the socket, or from a remote node over HTTP(S).
pub enum Body {
    Local {
        body: Incoming,
        _connection: Connection,
    },
    Remote(reqwest::Response),
}

impl Body {
    /// The next bytes of the body; `None` at its end, an error when it broke off.
    pub async fn chunk(&mut self) -> Option<Result<Bytes, String>> {
        match self {
            Body::Local { body, .. } => loop {
                match body.frame().await? {
                    Err(e) => return Some(Err(e.to_string())),
                    Ok(frame) => {
                        if let Ok(data) = frame.into_data() {
                            return Some(Ok(data));
                        }
                    }
                }
            },
            Body::Remote(response) => match response.chunk().await {
                Ok(Some(data)) => Some(Ok(data)),
                Ok(None) => None,
                Err(e) => Some(Err(super::remote::describe(&e))),
            },
        }
    }
}

/// Stops the task that drives a connection when the request is done with it, or given up on.
pub struct Connection(AbortHandle);

impl Drop for Connection {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn unreachable(socket: &Path, why: impl std::fmt::Display) -> CommandError {
    CommandError::new(
        NODE_UNREACHABLE,
        format!("no node answers at {}: {why}", socket.display()),
    )
}

/// Sends the request and waits for the answer's head, at most `within`.
pub async fn send(
    socket: &Path,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<Open, CommandError> {
    let built = build(request)?;
    match tokio::time::timeout(within, exchange(socket, built)).await {
        Ok(answer) => answer,
        Err(_) => Err(CommandError::new(
            NODE_TIMEOUT,
            format!(
                "the node at {} did not answer within {} s",
                socket.display(),
                within.as_secs_f32()
            ),
        )),
    }
}

/// Sends the request and reads the whole answer, all within `within`.
pub async fn fetch(
    socket: &Path,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<(Head, String), CommandError> {
    let read = async {
        let open = send(socket, request, within).await?;
        let body = read_all(open.body, MAX_RESPONSE_BODY).await?;
        Ok((open.head, body))
    };
    match tokio::time::timeout(within, read).await {
        Ok(answer) => answer,
        Err(_) => Err(CommandError::new(
            NODE_TIMEOUT,
            format!(
                "the node at {} did not finish its answer within {} s",
                socket.display(),
                within.as_secs_f32()
            ),
        )),
    }
}

/// The headers of the window that go to the node ([`FORWARDED_HEADERS`] only), checked, and the body, bounded.
pub fn checked(
    request: Outgoing<'_>,
) -> Result<(Vec<(HeaderName, HeaderValue)>, String), CommandError> {
    let invalid = |why: String| CommandError::new(NODE_REQUEST_INVALID, why);
    let body = request.body.unwrap_or_default();
    if body.len() > MAX_REQUEST_BODY {
        return Err(invalid(format!(
            "the body is {} bytes; at most {MAX_REQUEST_BODY} are sent",
            body.len()
        )));
    }
    let mut headers = Vec::new();
    for (name, value) in request.headers {
        let name = name.to_ascii_lowercase();
        if !FORWARDED_HEADERS.contains(&name.as_str()) {
            continue;
        }
        let name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| invalid(format!("not a header name: {name:?}")))?;
        let value = HeaderValue::from_str(value)
            .map_err(|_| invalid(format!("not a value of the header {name}")))?;
        headers.push((name, value));
    }
    Ok((headers, body))
}

/// [`send`] to where `target` says: the socket, or a remote node with its credential.
pub async fn send_to(
    target: &super::Target,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<Open, CommandError> {
    match target {
        super::Target::Local(socket) => send(socket, request, within).await,
        super::Target::Remote {
            address,
            credential,
        } => super::remote::send(address, credential, request, within).await,
    }
}

/// [`fetch`] from where `target` says.
pub async fn fetch_from(
    target: &super::Target,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<(Head, String), CommandError> {
    match target {
        super::Target::Local(socket) => fetch(socket, request, within).await,
        super::Target::Remote {
            address,
            credential,
        } => super::remote::fetch(address, credential, request, within).await,
    }
}

fn build(request: Outgoing<'_>) -> Result<Request<Full<Bytes>>, CommandError> {
    let (method, target) = (request.method, request.target);
    let (headers, body) = checked(request)?;
    let mut builder = Request::builder()
        .method(method)
        .uri(target)
        // HTTP/1.1 wants a host; on the socket there is none to name.
        .header(HOST, "localhost");
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    builder
        .body(Full::new(Bytes::from(body)))
        .map_err(|e| CommandError::new(NODE_REQUEST_INVALID, format!("not a request: {e}")))
}

/// The status and headers of an answer, without `Set-Cookie`: the window keeps nothing of the node's.
pub fn head_of(status: u16, headers: &hyper::HeaderMap) -> Head {
    let headers = headers
        .iter()
        .filter(|(name, _)| *name != hyper::header::SET_COOKIE)
        .map(|(name, value)| {
            (
                name.as_str().to_owned(),
                String::from_utf8_lossy(value.as_bytes()).into_owned(),
            )
        })
        .collect();
    Head { status, headers }
}

async fn exchange(socket: &Path, request: Request<Full<Bytes>>) -> Result<Open, CommandError> {
    let stream = UnixStream::connect(socket)
        .await
        .map_err(|e| unreachable(socket, e))?;
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|e| unreachable(socket, e))?;
    let driver = tokio::spawn(async move {
        let _ = connection.await;
    });
    let connection = Connection(driver.abort_handle());
    let response: Response<Incoming> = sender.send_request(request).await.map_err(|e| {
        CommandError::new(
            NODE_BAD_ANSWER,
            format!("the node at {} broke off: {e}", socket.display()),
        )
    })?;
    let head = head_of(response.status().as_u16(), response.headers());
    Ok(Open {
        head,
        body: Body::Local {
            body: response.into_body(),
            _connection: connection,
        },
    })
}

/// Reads a whole body as text, refusing one larger than `limit`.
pub async fn read_all(mut body: Body, limit: usize) -> Result<String, CommandError> {
    let mut out: Vec<u8> = Vec::new();
    while let Some(data) = body.chunk().await {
        let data = data.map_err(|e| {
            CommandError::new(NODE_BAD_ANSWER, format!("the answer broke off: {e}"))
        })?;
        if out.len() + data.len() > limit {
            return Err(CommandError::new(
                NODE_BAD_ANSWER,
                format!("the answer is larger than {limit} bytes"),
            ));
        }
        out.extend_from_slice(&data);
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Turns the bytes of a stream into text chunk by chunk, keeping a character that a chunk cuts in two for
/// the next one.
#[derive(Default)]
pub struct Utf8Chunks {
    rest: Vec<u8>,
}

impl Utf8Chunks {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.rest.extend_from_slice(bytes);
        let valid = match std::str::from_utf8(&self.rest) {
            Ok(_) => self.rest.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            // Not UTF-8 at all: replaced, as a browser's decoder does.
            Err(_) => {
                let text = String::from_utf8_lossy(&self.rest).into_owned();
                self.rest.clear();
                return text;
            }
        };
        let text = String::from_utf8_lossy(&self.rest[..valid]).into_owned();
        self.rest.drain(..valid);
        text
    }

    /// What is left at the end of the stream.
    pub fn finish(&mut self) -> String {
        let text = String::from_utf8_lossy(&self.rest).into_owned();
        self.rest.clear();
        text
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forwards_only_the_headers_of_v1() {
        let headers = vec![
            ("Content-Type".to_owned(), "application/json".to_owned()),
            ("authorization".to_owned(), "Bearer x".to_owned()),
            ("Cookie".to_owned(), "kodel_device=a.b".to_owned()),
            ("last-event-id".to_owned(), "7".to_owned()),
            ("origin".to_owned(), "tauri://localhost".to_owned()),
        ];
        let request = build(Outgoing {
            method: "POST",
            target: "/v1/projects/a/tasks",
            headers: &headers,
            body: Some("{}".into()),
        })
        .unwrap();
        let names: Vec<&str> = request.headers().keys().map(|k| k.as_str()).collect();
        assert_eq!(names, ["host", "content-type", "last-event-id"]);
    }

    #[test]
    fn refuses_a_body_too_large_and_a_bad_header_value() {
        let err = build(Outgoing {
            method: "POST",
            target: "/v1/projects/a/tasks",
            headers: &[],
            body: Some("x".repeat(MAX_REQUEST_BODY + 1)),
        })
        .unwrap_err();
        assert_eq!(err.code, NODE_REQUEST_INVALID);
        let err = build(Outgoing {
            method: "GET",
            target: "/v1/events",
            headers: &[("last-event-id".into(), "a\nb".into())],
            body: None,
        })
        .unwrap_err();
        assert_eq!(err.code, NODE_REQUEST_INVALID);
    }

    #[test]
    fn keeps_a_character_cut_between_chunks() {
        let mut chunks = Utf8Chunks::default();
        let bytes = "é—x".as_bytes();
        assert_eq!(chunks.push(&bytes[..1]), "");
        assert_eq!(chunks.push(&bytes[1..3]), "é");
        assert_eq!(chunks.push(&bytes[3..]), "—x");
        assert_eq!(chunks.push(&[0xe2]), "");
        assert_eq!(chunks.finish(), "\u{fffd}");
        assert_eq!(chunks.push(&[0xff, b'a']), "\u{fffd}a");
    }
}
