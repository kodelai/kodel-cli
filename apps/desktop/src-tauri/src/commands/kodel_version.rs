//! `kodel_version`: the version of the `kodel` the app runs.

use serde::Serialize;
use tauri::State;

use crate::error::{CommandError, KODEL_BAD_OUTPUT};
use crate::kodel::Kodel;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KodelVersion {
    pub version: String,
}

#[tauri::command]
pub async fn kodel_version(kodel: State<'_, Kodel>) -> Result<KodelVersion, CommandError> {
    let output = kodel.run(&["--version"]).await?;
    parse(&output.stdout)
}

/// `kodel --version` prints one line, a semantic version (`0.1.0`, `1.2.0-beta.3`); anything else is refused.
pub fn parse(stdout: &str) -> Result<KodelVersion, CommandError> {
    let line = stdout.trim();
    if is_version(line) {
        Ok(KodelVersion {
            version: line.to_owned(),
        })
    } else {
        let shown: String = line.chars().take(80).collect();
        Err(CommandError::new(
            KODEL_BAD_OUTPUT,
            format!("kodel --version printed something that is not a version: {shown:?}"),
        ))
    }
}

fn is_version(s: &str) -> bool {
    let (core, pre) = match s.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (s, None),
    };
    let numeric = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    let parts: Vec<&str> = core.split('.').collect();
    parts.len() == 3
        && parts.iter().all(|p| numeric(p))
        && pre.is_none_or(|pre| {
            pre.split('.').all(|id| {
                !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_release_and_a_prerelease() {
        assert_eq!(parse("0.1.0\n").unwrap().version, "0.1.0");
        assert_eq!(parse("  1.2.0-beta.3  ").unwrap().version, "1.2.0-beta.3");
    }

    #[test]
    fn refuses_anything_else() {
        for bad in [
            "",
            "kodel 0.1.0",
            "0.1",
            "0.1.0.1",
            "0.1.x",
            "0.1.0-",
            "0.1.0-a..b",
            "0.1.0\nmore",
        ] {
            let err = parse(bad).unwrap_err();
            assert_eq!(err.code, KODEL_BAD_OUTPUT, "{bad:?}");
        }
    }
}
