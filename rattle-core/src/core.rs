//! Browser core logic written in the Rust dialect accepted by Rattle.
//!
//! This module deliberately uses only `std` and a small, Rust-2021-compatible
//! subset (no macros beyond `format!`, no external crates) so it can be copied
//! into a Rattle crate as `.rt` files. See `rattle-core/README.md` for the
//! build status and the generated Rattle source under `rattle-core/rattle/`.
//!
//! Sync contract: everything between the `rattle-sync:begin` and
//! `rattle-sync:end` markers is copied verbatim into
//! `rattle-core/rattle/src/lib.rt` by `chrome-clone/scripts/sync-rattle.mjs`.
//! Keep tests, module docs and Cargo-only wiring outside that region.

// <rattle-sync:begin>
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Kind {
    Url,
    Search,
    Internal,
}

impl Kind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Kind::Url => "url",
            Kind::Search => "search",
            Kind::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolution {
    pub kind: Kind,
    pub page: String,
    pub url: String,
    pub display_url: String,
    pub query: String,
}

const INTERNAL_HOSTS: [(&str, &str); 17] = [
    ("newtab", "newtab"),
    ("new-tab-page", "newtab"),
    ("history", "history"),
    ("downloads", "downloads"),
    ("bookmarks", "bookmarks"),
    ("reading-list", "reading-list"),
    ("settings", "settings"),
    ("extensions", "extensions"),
    ("version", "version"),
    ("password-manager", "passwords"),
    ("passwords", "passwords"),
    ("ai-mode", "ai-mode"),
    ("safe-browsing", "safe-browsing"),
    ("task-manager", "task-manager"),
    ("print", "print"),
    ("save-page", "save-page"),
    ("lens", "lens"),
];

fn internal_suffix(suffix: &str) -> String {
    if suffix.is_empty() {
        "/".to_string()
    } else if suffix.starts_with('/') {
        suffix.to_string()
    } else {
        format!("/{}", suffix)
    }
}

fn internal_page(host: &str, suffix: &str) -> Resolution {
    let lower = host.to_ascii_lowercase();
    let ending = internal_suffix(suffix);
    let mut found = "unknown";
    for (key, page) in INTERNAL_HOSTS.iter() {
        if *key == lower {
            found = page;
            break;
        }
    }
    if found == "unknown" {
        Resolution {
            kind: Kind::Internal,
            page: "unknown".to_string(),
            url: format!("rattle://unknown/?host={}", encode_uri_component(&lower)),
            display_url: format!("chrome://{}/", lower),
            query: String::new(),
        }
    } else {
        Resolution {
            kind: Kind::Internal,
            page: found.to_string(),
            url: format!("rattle://{}{}", found, ending),
            display_url: format!("chrome://{}{}", lower, ending),
            query: String::new(),
        }
    }
}

fn search_result(query: &str) -> Resolution {
    Resolution {
        kind: Kind::Search,
        page: String::new(),
        url: format!("https://www.google.com/search?q={}", encode_uri_component(query)),
        display_url: query.to_string(),
        query: query.to_string(),
    }
}

/// Percent-encode like JavaScript's `encodeURIComponent`.
pub fn encode_uri_component(value: &str) -> String {
    let mut out = String::new();
    for byte in value.as_bytes() {
        let b = *byte;
        let unreserved = b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')');
        if unreserved {
            out.push(b as char);
        } else {
            const HEX: &[u8; 16] = b"0123456789ABCDEF";
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn find_first_of(value: &str, needles: &[char]) -> Option<usize> {
    value.char_indices().find(|(_, c)| needles.contains(c)).map(|(i, _)| i)
}

fn starts_with_ignore_case(value: &str, prefix: &str) -> bool {
    value.len() >= prefix.len()
        && value.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn strip_port(host_port: &str) -> &str {
    if let Some(index) = host_port.rfind(':') {
        let suffix = &host_port[index + 1..];
        if !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()) {
            return &host_port[..index];
        }
    }
    host_port
}

fn is_ipv4(host_port: &str) -> bool {
    let host = strip_port(host_port);
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let mut all_ok = true;
    for part in parts {
        if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
            all_ok = false;
            break;
        }
        let number: u32 = part.parse().unwrap_or(999);
        if number > 255 {
            all_ok = false;
            break;
        }
    }
    all_ok
}

fn looks_like_host(host_port: &str) -> bool {
    let mut host = strip_port(host_port);
    if host.ends_with('.') {
        host = &host[..host.len() - 1];
    }
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.starts_with('[') && host.ends_with(']') {
        return true;
    }
    if host.eq_ignore_ascii_case("localhost") {
        return true;
    }
    if is_ipv4(host) {
        return true;
    }
    let labels: Vec<&str> = host.split('.').collect();
    if labels.len() < 2 {
        return false;
    }
    for label in &labels {
        if label.is_empty() || label.len() > 63 {
            return false;
        }
        if !label
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return false;
        }
    }
    let tld = labels[labels.len() - 1];
    if tld.len() >= 2 && tld.len() <= 63 && tld.bytes().all(|b| b.is_ascii_alphabetic()) {
        return true;
    }
    if tld.len() >= 6 && starts_with_ignore_case(tld, "xn--") {
        return tld[4..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-');
    }
    false
}

fn scheme_prefix(value: &str) -> Option<(&str, usize)> {
    let index = value.find("://")?;
    let scheme = &value[..index];
    let bytes = scheme.as_bytes();
    if bytes.is_empty() || !bytes[0].is_ascii_alphabetic() {
        return None;
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'+' || *b == b'-' || *b == b'.')
    {
        return None;
    }
    Some((scheme, index))
}

fn about_internal(input: &str, name: &str) -> bool {
    if !starts_with_ignore_case(input, name) {
        return false;
    }
    let rest = &input[name.len()..];
    rest.is_empty() || rest == "/"
}

/// Resolve arbitrary omnibox text into either a URL, a Google search, or an
/// internal page. Mirrors `resolveInput` in `chrome-clone/src/shared/url.js`.
pub fn resolve_input(raw_input: &str) -> Resolution {
    let input = raw_input.trim();
    if input.is_empty() {
        return internal_page("newtab", "");
    }

    // chrome://host... or rattle://host...
    let chrome_like = starts_with_ignore_case(input, "chrome://")
        || starts_with_ignore_case(input, "rattle://");
    if chrome_like {
        let rest = &input[9..];
        let end = find_first_of(rest, &['/', '?', '#']).unwrap_or(rest.len());
        return internal_page(&rest[..end], &rest[end..]);
    }
    if about_internal(input, "about:newtab") || about_internal(input, "about:blank") {
        return internal_page("newtab", "");
    }

    // Explicit scheme with "://".
    if let Some((scheme, index)) = scheme_prefix(input) {
        let lower = scheme.to_ascii_lowercase();
        if lower == "http" || lower == "https" || lower == "file" || lower == "view-source" {
            return Resolution {
                kind: Kind::Url,
                page: String::new(),
                url: input.to_string(),
                display_url: input.to_string(),
                query: String::new(),
            };
        }
        let _ = index;
        return search_result(input);
    }

    if starts_with_ignore_case(input, "file:") || starts_with_ignore_case(input, "view-source:") {
        return Resolution {
            kind: Kind::Url,
            page: String::new(),
            url: input.to_string(),
            display_url: input.to_string(),
            query: String::new(),
        };
    }

    // Bare host or IP address.
    let has_whitespace = input.chars().any(|c| c.is_whitespace());
    if !has_whitespace {
        let end = find_first_of(input, &['/', '?', '#']).unwrap_or(input.len());
        let authority = &input[..end];
        if !authority.contains('@') && looks_like_host(authority) {
            let lower_authority = authority.to_ascii_lowercase();
            let bare_host = strip_port(&lower_authority);
            let bare_local =
                bare_host == "localhost" || bare_host == "127.0.0.1" || bare_host == "[::1]";
            let scheme = if bare_local || is_ipv4(authority) { "http" } else { "https" };
            return Resolution {
                kind: Kind::Url,
                page: String::new(),
                url: format!("{}://{}", scheme, input),
                display_url: input.to_string(),
                query: String::new(),
            };
        }
    }

    search_result(input)
}

/// Escape a field for the line-based protocol consumed by the Electron app.
pub fn escape_field(value: &str) -> String {
    let mut out = String::new();
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\t' => out.push_str("\\t"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            _ => out.push(c),
        }
    }
    out
}

pub fn unescape_field(value: &str) -> String {
    let mut out = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('t') => out.push('\t'),
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

pub fn format_protocol(r: &Resolution) -> String {
    format!(
        "{}\t{}\t{}\t{}\t{}",
        r.kind.as_str(),
        escape_field(&r.page),
        escape_field(&r.url),
        escape_field(&r.display_url),
        escape_field(&r.query)
    )
}
// <rattle-sync:end>

#[cfg(test)]
mod tests {
    use super::*;

    fn url(target: &str) -> Resolution {
        Resolution {
            kind: Kind::Url,
            page: String::new(),
            url: target.to_string(),
            display_url: target.to_string(),
            query: String::new(),
        }
    }

    fn typed(target: &str, display: &str) -> Resolution {
        Resolution {
            kind: Kind::Url,
            page: String::new(),
            url: target.to_string(),
            display_url: display.to_string(),
            query: String::new(),
        }
    }

    #[test]
    fn empty_input_opens_new_tab() {
        let r = resolve_input("   ");
        assert_eq!(r.kind, Kind::Internal);
        assert_eq!(r.page, "newtab");
        assert_eq!(r.url, "rattle://newtab/");
        assert_eq!(r.display_url, "chrome://newtab/");
    }

    #[test]
    fn internal_pages_are_mapped() {
        assert_eq!(resolve_input("chrome://history").page, "history");
        assert_eq!(resolve_input("chrome://settings/privacy").page, "settings");
        assert_eq!(resolve_input("chrome://settings/privacy").url, "rattle://settings/privacy");
        assert_eq!(resolve_input("chrome://settings/#privacy").url, "rattle://settings/#privacy");
        assert_eq!(resolve_input("chrome://downloads?q=1").url, "rattle://downloads/?q=1");
        assert_eq!(resolve_input("rattle://downloads").page, "downloads");
        assert_eq!(resolve_input("chrome://reading-list").page, "reading-list");
        assert_eq!(resolve_input("chrome://reading-list").url, "rattle://reading-list/");
        assert_eq!(resolve_input("about:newtab").page, "newtab");
        let unknown = resolve_input("chrome://omnibox");
        assert_eq!(unknown.page, "unknown");
        assert_eq!(unknown.url, "rattle://unknown/?host=omnibox");
        assert_eq!(unknown.display_url, "chrome://omnibox/");
    }

    #[test]
    fn explicit_schemes_are_preserved() {
        assert_eq!(resolve_input("https://example.com/a?b=1#c"), url("https://example.com/a?b=1#c"));
        assert_eq!(resolve_input("http://localhost:3000/x"), url("http://localhost:3000/x"));
        assert_eq!(resolve_input("file:///C:/Users/test.html"), url("file:///C:/Users/test.html"));
        assert_eq!(resolve_input("view-source:https://example.com"), url("view-source:https://example.com"));
        assert_eq!(resolve_input("ftp://example.com/file").kind, Kind::Search);
    }

    #[test]
    fn bare_hosts_get_a_scheme() {
        assert_eq!(resolve_input("localhost:8080/test"), typed("http://localhost:8080/test", "localhost:8080/test"));
        assert_eq!(resolve_input("127.0.0.1:5000"), typed("http://127.0.0.1:5000", "127.0.0.1:5000"));
        assert_eq!(resolve_input("example.com"), typed("https://example.com", "example.com"));
        assert_eq!(resolve_input("sub.example.co.uk/path?q=1"), typed("https://sub.example.co.uk/path?q=1", "sub.example.co.uk/path?q=1"));
        assert_eq!(resolve_input("example.com:8080"), typed("https://example.com:8080", "example.com:8080"));
        assert_eq!(resolve_input("[::1]:8080"), typed("http://[::1]:8080", "[::1]:8080"));
    }

    #[test]
    fn ordinary_text_searches_google() {
        let r = resolve_input("hello world");
        assert_eq!(r.kind, Kind::Search);
        assert_eq!(r.page, "");
        assert_eq!(r.url, "https://www.google.com/search?q=hello%20world");
        assert_eq!(r.display_url, "hello world");
        assert_eq!(r.query, "hello world");
    }

    #[test]
    fn ambiguous_inputs_search() {
        assert_eq!(resolve_input("user@example.com").kind, Kind::Search);
        assert_eq!(resolve_input("1.5").kind, Kind::Search);
        assert_eq!(resolve_input("example").kind, Kind::Search);
        assert_eq!(resolve_input("javascript:alert(1)").kind, Kind::Search);
        assert_eq!(resolve_input("cute cats").url, "https://www.google.com/search?q=cute%20cats");
    }

    #[test]
    fn unicode_queries_are_percent_encoded_as_utf8() {
        assert_eq!(resolve_input("caf\u{e9} \u{2615}").url, "https://www.google.com/search?q=caf%C3%A9%20%E2%98%95");
    }

    #[test]
    fn protocol_fields_round_trip() {
        let r = resolve_input("a\tb\nc\\d");
        let encoded = format_protocol(&r);
        let fields: Vec<&str> = encoded.split('\t').collect();
        assert_eq!(fields.len(), 5);
        assert_eq!(unescape_field(fields[3]), "a\tb\nc\\d");
        assert_eq!(unescape_field(fields[4]), "a\tb\nc\\d");
    }
}
