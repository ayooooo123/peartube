use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub location: Option<String>,
}

pub fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Incomplete HTTP response headers".to_string())?;
    let header_str = std::str::from_utf8(&raw[..header_end]).map_err(|_| "Non-UTF-8 HTTP headers".to_string())?;
    let body_raw = &raw[header_end + 4..];
    let mut lines = header_str.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "Missing HTTP status line".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("Invalid HTTP status line: {status_line}"))?;

    let mut content_length = None;
    let mut chunked = false;
    let mut location = None;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else { continue };
        let key = name.trim();
        let val = value.trim();
        if key.eq_ignore_ascii_case("content-length") {
            content_length = val.parse::<usize>().ok();
        } else if key.eq_ignore_ascii_case("transfer-encoding") {
            chunked |= val.as_bytes().windows(7).any(|s| s.eq_ignore_ascii_case(b"chunked"));
        } else if key.eq_ignore_ascii_case("location") && !val.is_empty() {
            location = Some(val.to_string());
        }
    }

    let body = if chunked {
        decode_chunked(body_raw)?
    } else {
        let len = content_length.unwrap_or(body_raw.len());
        body_raw.get(..len).ok_or_else(|| {
            format!("Truncated HTTP body: expected {len} bytes, got {}", body_raw.len())
        })?.to_vec()
    };
    Ok(HttpResponse { status, body, location })
}

pub fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let crlf = data
            .windows(2)
            .position(|w| w == b"\r\n")
            .ok_or_else(|| "Malformed chunked HTTP response: missing chunk size line".to_string())?;
        let size_line = std::str::from_utf8(&data[..crlf])
            .map_err(|_| "Invalid UTF-8 in chunk size".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| format!("Invalid chunk size: {hex_part}"))?;
        data = &data[crlf + 2..];
        if size == 0 {
            return Ok(out);
        }
        if data.len().saturating_sub(2) < size {
            return Err("Truncated chunked HTTP response".to_string());
        }
        let (chunk, rest) = data.split_at(size);
        data = rest.strip_prefix(b"\r\n").ok_or_else(|| "Malformed chunk terminator".to_string())?;
        out.extend_from_slice(chunk);
    }
}

pub(super) fn parse_json_response(resp: &HttpResponse) -> Result<Value, String> {
    if (200..300).contains(&resp.status) {
        if resp.status == 204 || resp.body.is_empty() {
            return Ok(Value::Null);
        }
        return serde_json::from_slice(&resp.body).map_err(|e| format!("Invalid JSON from local API: {e}"));
    }
    if let Ok(val) = serde_json::from_slice::<Value>(&resp.body) {
        for key in ["error", "message"] {
            if let Some(msg) = val.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return Err(msg.to_string());
            }
        }
    }
    let snippet: String = String::from_utf8_lossy(&resp.body).trim().chars().take(180).collect();
    if snippet.is_empty() {
        Err(format!("Local API returned HTTP {}", resp.status))
    } else {
        Err(format!("Local API returned HTTP {}: {snippet}", resp.status))
    }
}
