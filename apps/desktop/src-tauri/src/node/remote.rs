//! A node on another machine: `kodel daemon run` on a server, reached over HTTPS (or plain HTTP on a local network)
//! at the address the person gave. The way in is the credential of a device the app paired with a code of
//! `kodel web pair` ([`pair`]); Rust keeps it ([`crate::secrets`]) and adds it to every call as
//! `Authorization: Bearer`, so the window never holds it. Everything else is as on the socket: the same allow-list
//! (the person's commands included: a paired device has the socket's rights, TASK-PSBC), the same forwarded headers,
//! the same answer without `Set-Cookie`.

use std::net::IpAddr;
use std::sync::OnceLock;
use std::time::Duration;

use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderValue, ORIGIN};
use serde::Deserialize;

use crate::error::{
    BAD_NODE_ADDRESS, CommandError, NODE_BAD_ANSWER, NODE_PAIR_REFUSED, NODE_REQUEST_INVALID,
    NODE_TIMEOUT, NODE_UNREACHABLE,
};
use crate::node::client::{self, Body, Head, MAX_RESPONSE_BODY, Open, Outgoing, head_of};

/// How long a connection to a remote node may take to open.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

/// The address of a remote node: `https://host[:port]`, or `http://host[:port]` for a host of a local network
/// ([`is_local_network`]). No path, query, fragment or user: the node serves `/v1` at its root.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    origin: String,
}

impl Address {
    pub fn parse(text: &str) -> Result<Self, CommandError> {
        let bad = |why: &str| {
            let shown: String = text.chars().take(120).collect();
            CommandError::new(
                BAD_NODE_ADDRESS,
                format!("{shown:?} is not the address of a node: {why}"),
            )
        };
        let trimmed = text.trim();
        let url = reqwest::Url::parse(trimmed).map_err(|e| bad(&e.to_string()))?;
        if !url.username().is_empty() || url.password().is_some() {
            return Err(bad("an address carries no user or password"));
        }
        if url.query().is_some() || url.fragment().is_some() {
            return Err(bad("an address has no query or fragment"));
        }
        if url.path() != "/" {
            return Err(bad(
                "the node serves its API at its root: give only https://host[:port]",
            ));
        }
        let Some(host) = url.host_str() else {
            return Err(bad("it names no host"));
        };
        match url.scheme() {
            "https" => {}
            "http" if is_local_network(host) => {}
            "http" => {
                return Err(bad(
                    "plain http is taken only for a host of a local network (a private or loopback address, a \
                     name without a dot or under .local, .lan, .home.arpa or .internal): elsewhere the device's \
                     credential would cross the internet in clear. Use https (a TLS proxy, or Tailscale)",
                ));
            }
            _ => return Err(bad("only https:// (or http:// on a local network)")),
        }
        Ok(Self {
            origin: url.origin().ascii_serialization(),
        })
    }

    /// `scheme://host[:port]`, as the node's `Origin` check spells it.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// The host, for a name of the node.
    pub fn host(&self) -> String {
        reqwest::Url::parse(&self.origin)
            .ok()
            .and_then(|u| u.host_str().map(str::to_owned))
            .unwrap_or_default()
    }

    pub fn url(&self, target: &str) -> String {
        format!("{}{target}", self.origin)
    }
}

/// Whether `host` is on a local network, where plain http may carry the credential: a loopback, private,
/// link-local or carrier-grade NAT (Tailscale) address, a name of one label (`nas`), or a name under a suffix kept
/// for local networks.
pub fn is_local_network(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = bare.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                let [a, b, ..] = v4.octets();
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    // 100.64.0.0/10: carrier-grade NAT, where Tailscale gives its addresses.
                    || (a == 100 && (64..128).contains(&b))
            }
            IpAddr::V6(v6) => {
                let first = v6.segments()[0];
                v6.is_loopback()
                    // fc00::/7 unique local, fe80::/10 link-local.
                    || (first & 0xfe00) == 0xfc00
                    || (first & 0xffc0) == 0xfe80
            }
        };
    }
    let name = bare.trim_end_matches('.').to_ascii_lowercase();
    !name.contains('.')
        || [".local", ".lan", ".home.arpa", ".internal", ".localhost"]
            .iter()
            .any(|suffix| name.ends_with(suffix))
}

/// The one HTTP client of the app: rustls with the system's trust store, no redirects (the credential never
/// follows one to another host), no cookies.
pub fn http() -> Result<&'static reqwest::Client, CommandError> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            // rustls is built without a default provider (`Cargo.toml`); an app that installed one already keeps it.
            // ring's provider is deprecated for its lack of a post-quantum key exchange; aws-lc-rs has one, at the
            // price of a C build and OpenSSL's license terms. Revisit when the node's TLS proxies offer it.
            #[allow(deprecated)]
            let provider = rustls::crypto::ring::default_provider();
            let _ = provider.install_default();
            reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(CONNECT_TIMEOUT)
                .user_agent(concat!("kodel-desktop/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| e.to_string())
        })
        .as_ref()
        .map_err(|e| CommandError::new(NODE_UNREACHABLE, format!("no HTTP client: {e}")))
}

/// The words of a failed call, with its causes (a refused connection, a certificate the system does not trust),
/// never the URL's credentials (there are none in it).
pub fn describe(err: &reqwest::Error) -> String {
    let mut text = err.to_string();
    let mut source = std::error::Error::source(err);
    while let Some(cause) = source {
        let more = cause.to_string();
        if !text.contains(&more) {
            text.push_str(": ");
            text.push_str(&more);
        }
        source = cause.source();
    }
    text
}

fn failed(address: &Address, err: &reqwest::Error) -> CommandError {
    let code = if err.is_timeout() {
        NODE_TIMEOUT
    } else if err.is_connect() || err.is_request() {
        NODE_UNREACHABLE
    } else {
        NODE_BAD_ANSWER
    };
    CommandError::new(
        code,
        format!(
            "the node at {} did not answer: {}",
            address.origin(),
            describe(err)
        ),
    )
}

/// Sends the request with the device's credential and waits for the answer's head, at most `within`.
pub async fn send(
    address: &Address,
    credential: &str,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<Open, CommandError> {
    let method = reqwest::Method::from_bytes(request.method.as_bytes())
        .map_err(|_| CommandError::new(NODE_REQUEST_INVALID, "not a method"))?;
    let url = address.url(request.target);
    let (headers, body) = client::checked(request)?;
    let mut bearer = HeaderValue::from_str(&format!("Bearer {credential}")).map_err(|_| {
        CommandError::new(
            NODE_REQUEST_INVALID,
            "the stored credential is not a header value",
        )
    })?;
    bearer.set_sensitive(true);
    let mut builder = http()?.request(method, url).header(AUTHORIZATION, bearer);
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    if !body.is_empty() {
        builder = builder.body(body);
    }
    let response = match tokio::time::timeout(within, builder.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(e)) => return Err(failed(address, &e)),
        Err(_) => {
            return Err(CommandError::new(
                NODE_TIMEOUT,
                format!(
                    "the node at {} did not answer within {} s",
                    address.origin(),
                    within.as_secs_f32()
                ),
            ));
        }
    };
    let head: Head = head_of(response.status().as_u16(), response.headers());
    Ok(Open {
        head,
        body: Body::Remote(response),
    })
}

/// Sends the request and reads the whole answer, all within `within`.
pub async fn fetch(
    address: &Address,
    credential: &str,
    request: Outgoing<'_>,
    within: Duration,
) -> Result<(Head, String), CommandError> {
    let read = async {
        let open = send(address, credential, request, within).await?;
        let body = client::read_all(open.body, MAX_RESPONSE_BODY).await?;
        Ok((open.head, body))
    };
    match tokio::time::timeout(within, read).await {
        Ok(answer) => answer,
        Err(_) => Err(CommandError::new(
            NODE_TIMEOUT,
            format!(
                "the node at {} did not finish its answer within {} s",
                address.origin(),
                within.as_secs_f32()
            ),
        )),
    }
}

/// A device the node paired: its id there (what `kodel web revoke` takes) and the credential that is its way in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Paired {
    pub device: String,
    pub credential: String,
}

/// The longest name of a device the node keeps.
pub const MAX_DEVICE_NAME: usize = 60;

/// Redeems a pairing code of `kodel web pair` at the node (`POST /v1/pair`) under the device name `name`. The node
/// answers with the device and sets its credential as a cookie, which is read here and never reaches the window.
pub async fn pair(
    address: &Address,
    code: &str,
    name: &str,
    within: Duration,
) -> Result<Paired, CommandError> {
    let code = code.trim();
    if code.is_empty() || code.len() > 200 || code.chars().any(char::is_control) {
        return Err(CommandError::new(
            NODE_REQUEST_INVALID,
            "the pairing code is empty, too long or holds a control character",
        ));
    }
    let name: String = name.trim().chars().take(MAX_DEVICE_NAME).collect();
    let body = serde_json::json!({ "code": code, "name": name }).to_string();
    // The pairing is a write, which the node takes only from its own origin.
    let origin = HeaderValue::from_str(address.origin())
        .map_err(|_| CommandError::new(BAD_NODE_ADDRESS, "the address is not a header value"))?;
    let request = http()?
        .post(address.url("/v1/pair"))
        .header(ORIGIN, origin)
        .header(CONTENT_TYPE, "application/json")
        .body(body);
    let response = match tokio::time::timeout(within, request.send()).await {
        Ok(Ok(response)) => response,
        Ok(Err(e)) => return Err(failed(address, &e)),
        Err(_) => {
            return Err(CommandError::new(
                NODE_TIMEOUT,
                format!("the node at {} did not answer in time", address.origin()),
            ));
        }
    };
    let status = response.status();
    let credential = response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .find_map(cookie_credential);
    let text = response.text().await.map_err(|e| failed(address, &e))?;
    #[derive(Deserialize)]
    struct Answer {
        ok: Option<bool>,
        code: Option<String>,
        message: Option<String>,
        device: Option<Device>,
    }
    #[derive(Deserialize)]
    struct Device {
        id: String,
    }
    let answer: Option<Answer> = serde_json::from_str(&text).ok();
    if !status.is_success() {
        let (code, message) = answer.map(|a| (a.code, a.message)).unwrap_or((None, None));
        return Err(CommandError::new(
            NODE_PAIR_REFUSED,
            format!(
                "the node did not pair this app ({}{}): {}",
                status.as_u16(),
                code.map(|c| format!(" {c}")).unwrap_or_default(),
                message.unwrap_or_else(|| "no reason given".into())
            ),
        ));
    }
    match (answer, credential) {
        (
            Some(Answer {
                ok: Some(true),
                device: Some(device),
                ..
            }),
            Some(credential),
        ) => Ok(Paired {
            device: device.id,
            credential,
        }),
        _ => Err(CommandError::new(
            NODE_BAD_ANSWER,
            format!(
                "{} answered the pairing, but not as a Kodel node does (no device, or no credential)",
                address.origin()
            ),
        )),
    }
}

/// The credential in a `Set-Cookie` of the pairing: the value of `kodel_device`.
fn cookie_credential(header: &str) -> Option<String> {
    let first = header.split(';').next()?;
    let (name, value) = first.split_once('=')?;
    let value = value.trim();
    (name.trim() == "kodel_device" && !value.is_empty()).then(|| value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_https_anywhere_and_http_only_on_a_local_network() {
        for (given, origin) in [
            ("https://node.example.com", "https://node.example.com"),
            ("https://node.example.com/", "https://node.example.com"),
            (
                "  https://NODE.example.com:8443 ",
                "https://node.example.com:8443",
            ),
            ("https://box.tail1234.ts.net", "https://box.tail1234.ts.net"),
            ("http://192.168.1.20:4317", "http://192.168.1.20:4317"),
            ("http://10.0.0.5:4317", "http://10.0.0.5:4317"),
            ("http://127.0.0.1:4317", "http://127.0.0.1:4317"),
            ("http://100.101.102.103:4317", "http://100.101.102.103:4317"),
            ("http://[::1]:4317", "http://[::1]:4317"),
            (
                "http://[fd7a:115c:a1e0::1]:4317",
                "http://[fd7a:115c:a1e0::1]:4317",
            ),
            ("http://nas:4317", "http://nas:4317"),
            ("http://mini.local:4317", "http://mini.local:4317"),
            ("http://box.home.arpa", "http://box.home.arpa"),
        ] {
            assert_eq!(Address::parse(given).unwrap().origin(), origin, "{given}");
        }
    }

    #[test]
    fn refuses_what_is_not_the_root_of_a_node_or_clear_text_over_the_internet() {
        for bad in [
            "",
            "node.example.com",
            "ftp://node.example.com",
            "http://node.example.com",
            "http://8.8.8.8:4317",
            "http://100.200.1.1",
            "https://user:pw@node.example.com",
            "https://node.example.com/v1",
            "https://node.example.com/?a=1",
            "https://node.example.com/#x",
            "file:///etc/passwd",
        ] {
            assert_eq!(
                Address::parse(bad).unwrap_err().code,
                BAD_NODE_ADDRESS,
                "{bad:?}"
            );
        }
    }

    #[test]
    fn the_host_names_the_node() {
        assert_eq!(
            Address::parse("https://node.example.com:8443")
                .unwrap()
                .host(),
            "node.example.com"
        );
    }

    #[test]
    fn reads_the_credential_from_the_cookie_of_the_pairing() {
        assert_eq!(
            cookie_credential("kodel_device=ab12.xyz; Path=/; HttpOnly; SameSite=Strict"),
            Some("ab12.xyz".into())
        );
        assert_eq!(cookie_credential("other=1; Path=/"), None);
        assert_eq!(cookie_credential("kodel_device=; Max-Age=0"), None);
    }
}
