//! Розбір deep link `aerotunnel://open?case=<значення>`.
//!
//! * `case` починається з `ey` і декодується як base64url (без padding, допустимий і з padding)
//!   у JSON-об'єкт -> `{"kind":"inline","case":<JSON>}`.
//! * інакше `case` — id серверного кейсу `[A-Za-z0-9_-]{1,128}` -> `{"kind":"remote","id":...}`.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Serialize;
use serde_json::Value;

/// Deep link, отриманий до того, як фронт підписався (холодний старт).
#[derive(Default)]
pub struct PendingDeepLink(pub std::sync::Mutex<Option<DeepLinkPayload>>);

pub const EVENT_DEEPLINK: &str = "deeplink://open";
const MAX_CASE_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DeepLinkPayload {
    Inline { url: String, case: Value },
    Remote { url: String, id: String },
}

pub fn parse(raw: &str) -> Result<DeepLinkPayload, String> {
    let url = url::Url::parse(raw).map_err(|e| format!("некоректний URL: {e}"))?;
    if url.scheme() != "aerotunnel" {
        return Err(format!("невідома схема: {}", url.scheme()));
    }
    let target = url
        .host_str()
        .map(str::to_owned)
        .or_else(|| url.path_segments().and_then(|mut s| s.next().map(str::to_owned)));
    if target.as_deref() != Some("open") {
        return Err("підтримується лише aerotunnel://open".into());
    }
    let value = url
        .query_pairs()
        .find(|(k, _)| k == "case")
        .map(|(_, v)| v.into_owned())
        .ok_or_else(|| "відсутній параметр case".to_owned())?;
    if value.len() > MAX_CASE_BYTES * 2 {
        return Err("параметр case завеликий".into());
    }
    if value.starts_with("ey") {
        let trimmed = value.trim_end_matches('=');
        if let Ok(bytes) = URL_SAFE_NO_PAD.decode(trimmed)
            && bytes.len() <= MAX_CASE_BYTES
            && let Ok(case @ Value::Object(_)) = serde_json::from_slice::<Value>(&bytes)
        {
            return Ok(DeepLinkPayload::Inline {
                url: raw.to_owned(),
                case,
            });
        }
    }
    let valid_id = !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if valid_id {
        Ok(DeepLinkPayload::Remote {
            url: raw.to_owned(),
            id: value,
        })
    } else {
        Err("case не є ні base64url JSON, ні id кейсу".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_case() {
        let json = r#"{"name":"cyl","nx":64}"#;
        let enc = URL_SAFE_NO_PAD.encode(json);
        let p = parse(&format!("aerotunnel://open?case={enc}")).expect("parse");
        match p {
            DeepLinkPayload::Inline { case, .. } => assert_eq!(case["nx"], 64),
            DeepLinkPayload::Remote { .. } => panic!("очікувався inline"),
        }
    }

    #[test]
    fn remote_id() {
        let p = parse("aerotunnel://open?case=3f2a-77_b").expect("parse");
        assert!(matches!(p, DeepLinkPayload::Remote { ref id, .. } if id == "3f2a-77_b"));
    }

    #[test]
    fn rejects_bad() {
        assert!(parse("https://open?case=1").is_err());
        assert!(parse("aerotunnel://close?case=1").is_err());
        assert!(parse("aerotunnel://open").is_err());
        assert!(parse("aerotunnel://open?case=a%20b").is_err());
    }
}
