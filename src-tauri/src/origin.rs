use hyper::HeaderMap;
use url::Url;

pub const INTERNAL_ADMIN_ORIGINATOR: &str = "metanet-client.wallet.internal";
pub const LEGACY_ADMIN_ORIGINATOR: &str = "admin.com";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OriginError {
    Required,
    Invalid,
    Reserved,
    TooLong,
}

fn is_reserved_originator(originator: &str) -> bool {
    let normalized = originator.trim().to_ascii_lowercase();
    normalized == INTERNAL_ADMIN_ORIGINATOR || normalized == LEGACY_ADMIN_ORIGINATOR
}

fn canonicalize_url(value: &str) -> Result<String, OriginError> {
    let url = Url::parse(value).map_err(|_| OriginError::Invalid)?;
    let host = url.host_str().ok_or(OriginError::Invalid)?;
    let mut result = host.to_ascii_lowercase();

    if result.contains(':') && !result.starts_with('[') {
        result = format!("[{}]", result);
    }

    if let Some(port) = url.port() {
        let default_port = match url.scheme() {
            "http" => Some(80),
            "https" => Some(443),
            _ => None,
        };

        if Some(port) != default_port {
            result.push(':');
            result.push_str(&port.to_string());
        }
    }

    validate_external_originator(&result)?;
    Ok(result)
}

pub fn validate_external_originator(originator: &str) -> Result<(), OriginError> {
    if originator.trim().is_empty() {
        return Err(OriginError::Required);
    }

    if originator.len() > 250 {
        return Err(OriginError::TooLong);
    }

    if is_reserved_originator(originator) {
        return Err(OriginError::Reserved);
    }

    Ok(())
}

pub fn parse_originator_value(value: &str) -> Result<String, OriginError> {
    let candidate = if value.contains("://") {
        value.to_string()
    } else {
        format!("http://{}", value)
    };
    canonicalize_url(&candidate)
}

pub fn parse_bridge_origin(headers: &HeaderMap) -> Result<String, OriginError> {
    let (authority, browser_origin) = if let Some(origin) = headers.get("origin") {
        let value = origin.to_str().map_err(|_| OriginError::Invalid)?;
        (canonicalize_url(value)?, Some(value))
    } else if let Some(originator) = headers.get("originator") {
        let value = originator.to_str().map_err(|_| OriginError::Invalid)?;
        (parse_originator_value(value)?, None)
    } else {
        return Err(OriginError::Required);
    };

    // The binary frame carries only the authority. Verify the exact browser
    // Origin here before discarding the scheme and header source.
    let hostname = authority.split(':').next().ok_or(OriginError::Invalid)?;
    if matches!(
        hostname,
        "papertrade.metanet.app"
            | "staging-papertrade.metanet.app"
            | "todo.metanet.app"
            | "staging-todo.metanet.app"
            | "staging.socialcert.net"
    ) {
        let expected = format!("https://{}", hostname);
        if browser_origin != Some(expected.as_str())
            || headers.get_all("origin").iter().count() != 1
        {
            return Err(OriginError::Invalid);
        }
    }

    Ok(authority)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(header: &'static str, value: &str) -> Result<String, OriginError> {
        let mut headers = HeaderMap::new();
        headers.insert(header, value.parse().unwrap());
        parse_bridge_origin(&headers)
    }

    #[test]
    fn free_visits_require_exact_https_origin() {
        for host in [
            "papertrade.metanet.app",
            "staging-papertrade.metanet.app",
            "todo.metanet.app",
            "staging-todo.metanet.app",
            "staging.socialcert.net",
        ] {
            let https = format!("https://{}", host);
            assert_eq!(parse("origin", &https), Ok(host.to_string()));
            for value in [
                format!("http://{}", host),
                format!("wss://{}", host),
                format!("{}/path", https),
                format!("https://user@{}", host),
                format!("{}:443", https),
                format!("{}:8443", https),
                format!("http://{}:443", host),
            ] {
                assert_eq!(parse("origin", &value), Err(OriginError::Invalid));
            }
            assert_eq!(parse("originator", host), Err(OriginError::Invalid));
            assert_eq!(parse("originator", &https), Err(OriginError::Invalid));
        }
    }

    #[test]
    fn papertrade_rejects_ambiguous_origins() {
        let mut headers = HeaderMap::new();
        headers.append("origin", "https://papertrade.metanet.app".parse().unwrap());
        headers.append("origin", "https://example.org".parse().unwrap());
        assert_eq!(parse_bridge_origin(&headers), Err(OriginError::Invalid));
    }

    #[test]
    fn other_authorities_keep_existing_normalization() {
        assert_eq!(
            parse("origin", "https://example.org:8443"),
            Ok("example.org:8443".into())
        );
        assert_eq!(
            parse("origin", "http://Example.org"),
            Ok("example.org".into())
        );
        assert_eq!(parse("originator", "Example.org"), Ok("example.org".into()));
    }
}
