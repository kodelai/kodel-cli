//! `node_config`: which node the window talks to. For now one local node, at the address of
//! `KODEL_DESKTOP_NODE` or `http://127.0.0.1:4317`.
//!
//! `KODEL_DESKTOP_NODE_TOKEN` is a stand-in: how the app signs in to a node (pairing, a token kept in the
//! keychain) is not decided yet, and until it is, a device token can only come from the environment, for
//! development and the end-to-end tests. It is the seam the sign-in replaces (`docs/desktop.md`).

use serde::Serialize;
use tauri::Url;

use crate::error::{BAD_NODE_ADDRESS, CommandError};

pub const NODE_ENV: &str = "KODEL_DESKTOP_NODE";
pub const NODE_TOKEN_ENV: &str = "KODEL_DESKTOP_NODE_TOKEN";
pub const DEFAULT_NODE: &str = "http://127.0.0.1:4317";

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NodeConfig {
    /// The node's origin, `http(s)://host:port`, without a path or a trailing slash.
    pub address: String,
    /// A device token, when the environment gives one; `null` otherwise.
    pub token: Option<String>,
}

#[tauri::command]
pub fn node_config() -> Result<NodeConfig, CommandError> {
    from_lookup(|name| std::env::var(name).ok())
}

/// The config from a lookup of the environment, so the tests need not change the process's own.
pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Result<NodeConfig, CommandError> {
    let given = lookup(NODE_ENV).filter(|v| !v.trim().is_empty());
    let address = match given {
        Some(raw) => origin(raw.trim())?,
        None => DEFAULT_NODE.to_owned(),
    };
    let token = lookup(NODE_TOKEN_ENV).filter(|t| !t.trim().is_empty());
    Ok(NodeConfig { address, token })
}

/// An address is an origin of `http` or `https`: the window may connect only to what the CSP allows, and the
/// node's routes are added to it, so a path or a query in the address is refused rather than dropped.
fn origin(raw: &str) -> Result<String, CommandError> {
    let bad = |why: &str| {
        let shown: String = raw.chars().take(80).collect();
        CommandError::new(
            BAD_NODE_ADDRESS,
            format!("{NODE_ENV} is not a node address ({why}): {shown:?}"),
        )
    };
    let url = Url::parse(raw).map_err(|_| bad("not a URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(bad("not http or https"));
    }
    if url.host_str().is_none() {
        return Err(bad("no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(bad("credentials in the address"));
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(bad("a path, query or fragment"));
    }
    Ok(url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let pairs: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |name| {
            pairs
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.clone())
        }
    }

    #[test]
    fn defaults_to_the_local_node_without_a_token() {
        assert_eq!(
            from_lookup(env(&[])).unwrap(),
            NodeConfig {
                address: DEFAULT_NODE.into(),
                token: None
            }
        );
        assert_eq!(
            from_lookup(env(&[(NODE_ENV, "  "), (NODE_TOKEN_ENV, "")])).unwrap(),
            NodeConfig {
                address: DEFAULT_NODE.into(),
                token: None
            }
        );
    }

    #[test]
    fn takes_the_address_as_an_origin_and_the_token() {
        let config = from_lookup(env(&[
            (NODE_ENV, "http://127.0.0.1:5000/"),
            (NODE_TOKEN_ENV, "kt_abc"),
        ]))
        .unwrap();
        assert_eq!(config.address, "http://127.0.0.1:5000");
        assert_eq!(config.token.as_deref(), Some("kt_abc"));
        assert_eq!(
            from_lookup(env(&[(NODE_ENV, "https://node.example")]))
                .unwrap()
                .address,
            "https://node.example"
        );
    }

    #[test]
    fn refuses_what_is_not_an_origin() {
        for bad in [
            "127.0.0.1:4317",
            "file:///tmp/x",
            "ws://127.0.0.1:4317",
            "http://127.0.0.1:4317/v1",
            "http://127.0.0.1:4317/?a=1",
            "http://user:pw@127.0.0.1:4317",
            "not a url",
        ] {
            let err = from_lookup(env(&[(NODE_ENV, bad)])).unwrap_err();
            assert_eq!(err.code, BAD_NODE_ADDRESS, "{bad:?}");
        }
    }
}
