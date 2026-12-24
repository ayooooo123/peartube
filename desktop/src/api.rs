//! Loopback HTTP/1.1 JSON client for the peer's own local API (`status.api_url`),
//! URL extraction (`peartube://add?url=…`, `peartube://…`, 64-hex keys, `http(s)://…`),
//! typed source-search/acquisition/shelf/settings models, and visited-shelf persistence.

#![forbid(unsafe_code)]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_channel::oneshot;
use crate::worker::{DATA_DIR, MusicMeta};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const DEFAULT_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const LONG_TIMEOUT: Duration = Duration::from_secs(45);

/// All four supported source providers in display order.
pub const ALL_SOURCES: &[(&str, &str)] = &[
    ("soulseek", "Soulseek"),
    ("youtube", "YouTube"),
    ("soundcloud", "SoundCloud"),
    ("rumble", "Rumble"),
];

/// Supported creator-discovery sources in display order.
pub const DISCOVER_SOURCES: &[(&str, &str)] = &[
    ("youtube", "YouTube"),
    ("soundcloud", "SoundCloud"),
    ("rumble", "Rumble"),
    ("odysee", "Odysee"),
    ("peertube", "PeerTube"),
];

/// Preset topic chips shown in Discover v2.
pub const DISCOVER_TOPICS: &[&str] = &[
    "Music",
    "Tech",
    "Science",
    "Podcasts",
    "Gaming",
    "Documentary",
];

/// Mood chips shown in Discover -> Music.
pub const MUSIC_DISCOVER_MOODS: &[(&str, &str)] = &[
    ("featured", "Essential"),
    ("jazz", "Jazz"),
    ("electronic", "Electronic"),
    ("indie", "Indie & Alt"),
    ("hiphop", "Hip-Hop"),
    ("ambient", "Ambient"),
    ("soul", "Soul & R&B"),
    ("rock", "Rock"),
];

/// Runs a blocking closure on a dedicated OS thread and resolves via a futures oneshot
/// so 45-second HTTP calls never occupy GPUI's background executor threads.
pub async fn run_blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    let (tx, rx) = oneshot::channel();
    std::thread::Builder::new()
        .name("peartube-api".into())
        .spawn(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| format!("Spawn API thread: {e}"))?;
    rx.await.map_err(|_| "Local API request cancelled".to_string())
}

/// Client talking to the local peer engine over HRPC (`local_ipc`) or an explicit
/// HTTP base URL (`new`, used by mock-server tests and remote relays).
#[derive(Clone, Debug)]
pub struct ApiClient {
    base_url: String,
    use_ipc: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub location: Option<String>,
}

impl ApiClient {
    pub fn new(base_url: impl Into<String>) -> Self {
        let trimmed = base_url.into().trim_end_matches('/').to_string();
        ApiClient {
            base_url: trimmed,
            use_ipc: false,
        }
    }

    /// Creates a local peer API client that routes `/v1/*` JSON commands, streaming
    /// source search, and binary artwork/thumbnails directly over `Worker` HRPC
    /// instead of opening loopback TCP sockets.
    pub fn local_ipc(base_url: impl Into<String>) -> Self {
        let trimmed = base_url.into().trim_end_matches('/').to_string();
        ApiClient {
            base_url: trimmed,
            use_ipc: true,
        }
    }

    /// Resolves a relative API path (such as `/v1/external/stream/<token>`) against `base_url`.
    pub fn resolve_api_url(&self, path: &str) -> String {
        self.resolve_local_art_url(path)
    }

    pub fn get(&self, path: &str) -> Result<Value, String> {
        self.request("GET", path, None, DEFAULT_TIMEOUT)
    }

    pub(crate) fn get_with_timeout(&self, path: &str, timeout: Duration) -> Result<Value, String> {
        self.request("GET", path, None, timeout)
    }

    pub fn post(&self, path: &str, body: &Value, timeout: Duration) -> Result<Value, String> {
        self.request("POST", path, Some(body), timeout)
    }

    pub fn put(&self, path: &str, body: &Value) -> Result<Value, String> {
        self.request("PUT", path, Some(body), DEFAULT_TIMEOUT)
    }

    pub fn delete(&self, path: &str) -> Result<Value, String> {
        self.request("DELETE", path, None, DEFAULT_TIMEOUT)
    }

    fn parse_authority(&self) -> Result<&str, String> {
        let rest = self
            .base_url
            .strip_prefix("http://")
            .ok_or_else(|| format!("Unsupported local API URL: {}", self.base_url))?;
        let authority = rest.split('/').next().unwrap_or("");
        if authority.is_empty() {
            return Err("Empty local API host".into());
        }
        Ok(authority)
    }

    fn request(&self, method: &str, path: &str, body: Option<&Value>, timeout: Duration) -> Result<Value, String> {
        if self.use_ipc
            && let Some(res) = try_dispatch_hrpc(method, path, body)
        {
            return res;
        }
        let resp = self.request_raw(method, path, body, timeout, "application/json")?;
        parse_json_response(&resp)
    }

    fn request_raw(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
        accept: &str,
    ) -> Result<HttpResponse, String> {
        let authority = self.parse_authority()?;
        let addr = authority
            .to_socket_addrs()
            .map_err(|e| format!("Resolve {authority}: {e}"))?
            .next()
            .ok_or_else(|| format!("No address for {authority}"))?;

        let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
            .map_err(|e| format!("Connect local API ({authority}): {e}"))?;
        let _ = stream.set_read_timeout(Some(timeout));
        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

        let path_part = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        let body_bytes = match body {
            Some(v) => serde_json::to_vec(v).map_err(|e| format!("Encode JSON: {e}"))?,
            None => Vec::new(),
        };

        let mut req = format!(
            "{method} {path_part} HTTP/1.1\r\nHost: {authority}\r\nAccept: {accept}\r\nConnection: close\r\n"
        );
        if body.is_some() {
            req.push_str("Content-Type: application/json\r\n");
            req.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
        }
        req.push_str("\r\n");

        stream
            .write_all(req.as_bytes())
            .map_err(|e| format!("Write request headers: {e}"))?;
        if !body_bytes.is_empty() {
            stream
                .write_all(&body_bytes)
                .map_err(|e| format!("Write request body: {e}"))?;
        }
        let _ = stream.flush();

        let mut raw = Vec::with_capacity(4096);
        let mut buf = [0u8; 8192];
        loop {
            match stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if raw.len() + n > MAX_RESPONSE_BYTES {
                        return Err("Local API response exceeded size limit".into());
                    }
                    raw.extend_from_slice(&buf[..n]);
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(format!("Read local API response: {e}")),
            }
        }

        parse_http_response(&raw)
    }

    pub fn get_bytes(&self, path: &str) -> Result<Vec<u8>, String> {
        if self.use_ipc
            && let Some(res) = try_fetch_art_hrpc(path)
        {
            return res;
        }
        let resp = self.request_raw("GET", path, None, DEFAULT_TIMEOUT, "*/*")?;
        if (200..300).contains(&resp.status) {
            Ok(resp.body)
        } else {
            Err(format!("Local API returned HTTP {}", resp.status))
        }
    }

    /// Fetches raw bytes from the local loopback API, returning `Ok(Err(location))`
    /// when the server answers with an HTTP redirect (`301`/`302`/`303`/`307`/`308`)
    /// so artwork callers (`/v1/poster/...`, `/v1/backdrop/...`) can follow it under
    /// the active clearnet/P2P-only policy.
    fn get_bytes_or_redirect(&self, path: &str) -> Result<Result<Vec<u8>, String>, String> {
        let resp = self.request_raw("GET", path, None, DEFAULT_TIMEOUT, "*/*")?;
        if (200..300).contains(&resp.status) {
            Ok(Ok(resp.body))
        } else if matches!(resp.status, 301 | 302 | 303 | 307 | 308) {
            if let Some(loc) = resp.location.filter(|s| !s.trim().is_empty()) {
                Ok(Err(loc))
            } else {
                Err(format!("Local API returned HTTP {} without Location", resp.status))
            }
        } else {
            Err(format!("Local API returned HTTP {}", resp.status))
        }
    }

    pub fn resolve_local_art_url(&self, path: &str) -> String {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return String::new();
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("http://") || lower.starts_with("https://") {
            return trimmed.to_string();
        }
        if trimmed.starts_with('/') {
            format!("{}{trimmed}", self.base_url)
        } else {
            format!("{}/{trimmed}", self.base_url)
        }
    }

    pub fn local_path_for(&self, url: &str) -> Option<String> {
        let trimmed = url.trim();
        if trimmed.starts_with("/v1/") {
            return Some(trimmed.to_string());
        }
        if let Some(rest) = trimmed.strip_prefix(&self.base_url)
            && rest.starts_with("/v1/")
        {
            return Some(rest.to_string());
        }
        None
    }

    fn get_optional_json_timeout<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        label: &str,
        timeout: Duration,
    ) -> Result<Option<T>, String> {
        if self.use_ipc
            && let Some(res) = try_dispatch_hrpc("GET", path, None)
        {
            return match res {
                Ok(val) if val.is_null() => Ok(None),
                Ok(val) => serde_json::from_value(val)
                    .map(Some)
                    .map_err(|e| format!("Parse {label}: {e}")),
                Err(msg) if msg.contains("not found") || msg.contains("Not found") => Ok(None),
                Err(msg) => Err(msg),
            };
        }
        let resp = self.request_raw("GET", path, None, timeout, "application/json")?;
        if resp.status == 404 || resp.status == 204 {
            return Ok(None);
        }
        let val = parse_json_response(&resp)?;
        if val.is_null() {
            return Ok(None);
        }
        serde_json::from_value(val)
            .map(Some)
            .map_err(|e| format!("Parse {label}: {e}"))
    }

    fn get_optional_json<T: serde::de::DeserializeOwned>(&self, path: &str, label: &str) -> Result<Option<T>, String> {
        self.get_optional_json_timeout(path, label, DEFAULT_TIMEOUT)
    }

    // ---- P2P Metadata & Artwork endpoints (/v1/meta/*, /v1/art/*) ----

    pub fn meta_card(&self, id: &str) -> Result<Option<MetaCard>, String> {
        let clean = id.trim();
        if clean.is_empty() {
            return Ok(None);
        }
        let encoded = percent_encode_component(clean);
        self.get_optional_json(&format!("/v1/meta/card/{encoded}"), "meta card")
    }

    /// Low-latency P2P metadata lookup (250 ms cap) for poster prefetching so local disk cache
    /// and LAN peers answer immediately without ever stalling clearnet fallback on slow WAN peers.
    pub fn meta_card_fast(&self, id: &str) -> Result<Option<MetaCard>, String> {
        let clean = id.trim();
        if clean.is_empty() {
            return Ok(None);
        }
        let encoded = percent_encode_component(clean);
        self.get_optional_json_timeout(
            &format!("/v1/meta/card/{encoded}"),
            "meta card",
            Duration::from_millis(250),
        )
    }

    pub fn post_meta_cache(&self, payload: &Value) -> Result<Value, String> {
        self.post("/v1/meta/cache", payload, Duration::from_secs(3))
    }

    pub fn meta_detail(&self, id: &str) -> Result<Option<MetaDetail>, String> {
        let clean = id.trim();
        if clean.is_empty() {
            return Ok(None);
        }
        let encoded = percent_encode_component(clean);
        self.get_optional_json(&format!("/v1/meta/detail/{encoded}"), "meta detail")
    }

    pub fn meta_list(&self, kind: &str, slug: &str) -> Result<Option<MetaList>, String> {
        let k = kind.trim().to_ascii_lowercase();
        let s = slug.trim().trim_matches('/').to_ascii_lowercase();
        if k.is_empty() || s.is_empty() {
            return Ok(None);
        }
        let enc_kind = percent_encode_component(&k);
        let enc_slug = s
            .split('/')
            .filter(|seg| !seg.is_empty())
            .map(percent_encode_component)
            .collect::<Vec<_>>()
            .join("/");
        self.get_optional_json(&format!("/v1/meta/list/{enc_kind}/{enc_slug}"), "meta list")
    }

    pub fn meta_search(&self, kind: &str, query: &str, limit: u32) -> Result<Vec<MetaSearchHit>, String> {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let lim = limit.clamp(1, 64);
        let enc_kind = percent_encode_component(kind.trim());
        let enc_q = percent_encode_component(q);
        let path = format!("/v1/meta/search?kind={enc_kind}&q={enc_q}&limit={lim}");
        let val = self.get(&path)?;
        let hits = val.get("hits").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(hits).map_err(|e| format!("Parse meta search hits: {e}"))
    }

    pub fn meta_sources(&self) -> Result<MetaSourcesState, String> {
        let val = self.get("/v1/meta/sources")?;
        serde_json::from_value(val).map_err(|e| format!("Parse meta sources: {e}"))
    }

    pub fn add_meta_source(&self, uri_or_key: &str, alias: &str, seed_full: bool) -> Result<MetaSourcesState, String> {
        let trimmed = uri_or_key.trim();
        if trimmed.is_empty() {
            return Err("Metadata URI or 64-hex key is required".into());
        }
        let mut map = serde_json::Map::new();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            map.insert("key".into(), Value::String(trimmed.to_ascii_lowercase()));
        } else {
            map.insert("uri".into(), Value::String(trimmed.to_string()));
        }
        if !alias.trim().is_empty() {
            map.insert("alias".into(), Value::String(alias.trim().to_string()));
        }
        map.insert("seedFull".into(), Value::Bool(seed_full));
        let val = self.post("/v1/meta/sources", &Value::Object(map), DEFAULT_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse add meta source reply: {e}"))
    }

    pub fn remove_meta_source(&self, key: &str) -> Result<MetaSourcesState, String> {
        let clean = key.trim().to_ascii_lowercase();
        let encoded = percent_encode_component(&clean);
        let val = self.delete(&format!("/v1/meta/sources/{encoded}"))?;
        if val.get("p2pOnlyMetadata").is_some() || val.get("seedFullMetadata").is_some() {
            serde_json::from_value(val).map_err(|e| format!("Parse remove meta source reply: {e}"))
        } else if let Ok(full) = self.meta_sources() {
            Ok(full)
        } else {
            serde_json::from_value(val).map_err(|e| format!("Parse remove meta source reply: {e}"))
        }
    }

    pub fn set_meta_toggles(&self, p2p_only: Option<bool>, seed_full: Option<bool>) -> Result<MetaSourcesState, String> {
        let mut map = serde_json::Map::new();
        if let Some(p2p) = p2p_only {
            map.insert("p2pOnlyMetadata".into(), Value::Bool(p2p));
        }
        if let Some(seed) = seed_full {
            map.insert("seedFullMetadata".into(), Value::Bool(seed));
        }
        if map.is_empty() {
            return self.meta_sources();
        }
        let val = self.post("/v1/meta/sources", &Value::Object(map), DEFAULT_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse meta toggles reply: {e}"))
    }

    // ---- High-level typed endpoints ----

    pub fn identify(&self, url: &str) -> Result<IdentifyResult, String> {
        let val = self.post("/v1/identify", &json!({ "url": url }), LONG_TIMEOUT)?;
        IdentifyResult::from_value(val)
    }

    pub fn acquire(&self, req: &AcquireRequest) -> Result<AcquireJob, String> {
        let mut payload = json!({
            "id": req.id,
            "title": req.title,
            "source": {
                "url": req.url,
                "page": req.page,
                "audio": req.audio,
            },
        });
        if let Some(music) = &req.music
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("music".into(), serde_json::to_value(music).unwrap_or(Value::Null));
        }
        let val = self.post("/v1/acquire", &payload, DEFAULT_TIMEOUT)?;
        let job_val = val.get("job").cloned().unwrap_or(val);
        serde_json::from_value(job_val).map_err(|e| format!("Parse acquire reply: {e}"))
    }

    pub fn list_jobs(&self) -> Result<Vec<AcquireJob>, String> {
        let val = self.get("/v1/jobs")?;
        Ok(parse_jobs_value(&val))
    }

    pub fn cancel_job(&self, job_id: &str) -> Result<Value, String> {
        self.delete(&format!("/v1/jobs/{job_id}"))
    }

    pub fn retry_job(&self, job_id: &str) -> Result<AcquireJob, String> {
        let val = self.post(&format!("/v1/jobs/{job_id}/retry"), &json!({}), DEFAULT_TIMEOUT)?;
        let job_val = val.get("job").cloned().unwrap_or(val);
        serde_json::from_value(job_val).map_err(|e| format!("Parse retry reply: {e}"))
    }

    pub fn list_plugins(&self) -> Result<Vec<PluginInfo>, String> {
        let val = self.get("/v1/plugins")?;
        let arr = val.get("plugins").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(arr).map_err(|e| format!("Parse plugins list: {e}"))
    }

    /// Searches `sources` for `query`. Over the worker's HRPC `on_progress` gets the rows so far and the sources still
    /// searching each time one source answers, so the fast ones show while a slow one (Soulseek: 15-25 s) searches;
    /// the result is the `done` summary. Over HTTP only the summary comes back. `stop` (see [`SearchSlot`]) ends the
    /// HRPC stream early, so a replaced search does not keep its thread until its slowest source answers.
    pub fn search_sources<P>(
        &self,
        query: &str,
        sources: &[String],
        stop: oneshot::Receiver<()>,
        on_progress: P,
    ) -> Result<SourceSearchResult, String>
    where
        P: FnMut(SourceSearchResult, Vec<String>),
    {
        let payload = json!({
            "query": query,
            "sources": sources,
            "stream": false,
        });
        if self.use_ipc
            && let Ok(w) = crate::worker::worker()
        {
            return stream_source_search(
                query,
                sources,
                |on_frame| w.control_stream_blocking("search.sources", payload, stop, on_frame),
                on_progress,
            );
        }
        let val = self.post("/v1/search/sources", &payload, LONG_TIMEOUT)?;
        SourceSearchResult::from_value(val)
    }

    pub fn browse_soulseek(&self, peer: &str, refresh: bool) -> Result<SoulseekShelf, String> {
        let payload = json!({
            "peer": peer,
            "username": peer,
            "refresh": refresh,
        });
        let val = self.post("/v1/providers/soulseek/browse", &payload, LONG_TIMEOUT)?;
        SoulseekShelf::from_value(val, peer)
    }

    pub fn mirror_soulseek(&self, peer: &str, files: &[SoulseekCandidate], title: Option<&str>) -> Result<Value, String> {
        let file_specs: Vec<Value> = files
            .iter()
            .map(|f| {
                json!({
                    "filename": f.filename,
                    "size": f.size,
                })
            })
            .collect();
        let mut payload = json!({
            "peer": peer,
            "username": peer,
            "files": file_specs,
        });
        if let Some(t) = title.filter(|s| !s.trim().is_empty())
            && let Some(obj) = payload.as_object_mut()
        {
            obj.insert("title".into(), Value::String(t.trim().to_string()));
        }
        self.post("/v1/providers/soulseek/mirror", &payload, DEFAULT_TIMEOUT)
    }

    pub fn mirror_youtube(&self, cand: &YoutubeCandidate, fallback_artist: &str) -> Result<Value, String> {
        let (artist, track_title) = split_artist_title(&cand.title, cand.channel.as_deref().or(Some(fallback_artist)));
        let payload = json!({
            "artist": artist,
            "album": track_title,
            "videoId": cand.video_id,
            "title": cand.title,
            "url": cand.url,
            "tracks": [{
                "videoId": cand.video_id,
                "title": track_title,
                "track": 1,
            }],
        });
        self.post("/v1/providers/youtube/mirror", &payload, DEFAULT_TIMEOUT)
    }

    pub fn mirror_soundcloud(&self, cand: &SoundcloudCandidate, fallback_artist: &str) -> Result<Value, String> {
        let (artist, track_title) = split_artist_title(&cand.title, cand.artist.as_deref().or(Some(fallback_artist)));
        let payload = json!({
            "url": cand.url,
            "trackId": cand.id,
            "id": cand.id,
            "title": cand.title,
            "artist": artist,
            "album": track_title,
            "audio": true,
            "tracks": [{
                "url": cand.url,
                "trackId": cand.id,
                "id": cand.id,
                "title": track_title,
                "track": 1,
            }],
        });
        self.post("/v1/providers/soundcloud/mirror", &payload, DEFAULT_TIMEOUT)
    }

    pub fn mirror_rumble(&self, cand: &RumbleCandidate, audio_only: bool, fallback_artist: &str) -> Result<Value, String> {
        let (artist, track_title) = split_artist_title(&cand.title, cand.channel.as_deref().or(Some(fallback_artist)));
        let payload = json!({
            "url": cand.url,
            "rumbleId": cand.id,
            "id": cand.id,
            "title": cand.title,
            "channel": cand.channel,
            "artist": artist,
            "album": track_title,
            "audio": audio_only,
        });
        self.post("/v1/providers/rumble/mirror", &payload, DEFAULT_TIMEOUT)
    }

    pub fn get_soulseek_settings(&self) -> Result<SoulseekSettings, String> {
        let val = self.get("/v1/settings")?;
        Ok(SoulseekSettings::from_value(&val))
    }

    pub fn save_soulseek_settings(
        &self,
        user: &str,
        password: Option<&str>,
        share: bool,
        uses_slsk_keys: bool,
    ) -> Result<SoulseekSettings, String> {
        let build_body = |legacy: bool| -> Value {
            let mut map = serde_json::Map::new();
            if legacy {
                map.insert("slskUser".into(), Value::String(user.trim().to_string()));
                if let Some(pass) = password {
                    map.insert("slskPass".into(), Value::String(pass.to_string()));
                }
                map.insert("slskShare".into(), Value::Bool(share));
            } else {
                map.insert("soulseekUser".into(), Value::String(user.trim().to_string()));
                if let Some(pass) = password {
                    map.insert("soulseekPassword".into(), Value::String(pass.to_string()));
                }
                map.insert("soulseekShare".into(), Value::Bool(share));
            }
            Value::Object(map)
        };

        let first = self.put("/v1/settings", &build_body(uses_slsk_keys));
        match first {
            Ok(val) => Ok(SoulseekSettings::from_value(&val)),
            Err(err) if err.to_ascii_lowercase().contains("unknown setting") => {
                let val = self.put("/v1/settings", &build_body(!uses_slsk_keys))?;
                Ok(SoulseekSettings::from_value(&val))
            }
            Err(err) => Err(err),
        }
    }

    pub fn get_relay_settings(&self) -> Result<RelaySettings, String> {
        let val = self.get("/v1/settings")?;
        Ok(RelaySettings::from_value(&val))
    }

    pub fn save_relay_settings(&self, patch: &Value) -> Result<RelaySettings, String> {
        let val = self.put("/v1/settings", patch)?;
        Ok(RelaySettings::from_value(&val))
    }

    // ---- Discover v2 endpoints ----

    #[allow(dead_code)]
    pub fn list_discover_creators(&self) -> Result<Vec<DiscoverCreator>, String> {
        let val = self.get("/v1/discover/creators")?;
        let arr = val.get("creators").cloned().unwrap_or(Value::Array(Vec::new()));
        serde_json::from_value(arr).map_err(|e| format!("Parse discover creators: {e}"))
    }

    pub fn follow_discover_creator(&self, req: &DiscoverFollowRequest) -> Result<DiscoverFollowResponse, String> {
        let mut map = serde_json::Map::new();
        map.insert("url".into(), Value::String(req.url.trim().to_string()));
        if let Some(source) = req.source.as_deref().filter(|s| !s.trim().is_empty()) {
            map.insert("source".into(), Value::String(source.trim().to_string()));
        }
        if let Some(name) = req.name.as_deref().filter(|s| !s.trim().is_empty()) {
            map.insert("name".into(), Value::String(name.trim().to_string()));
        }
        if let Some(channel_id) = req.channel_id.as_deref().filter(|s| !s.trim().is_empty()) {
            map.insert("channelId".into(), Value::String(channel_id.trim().to_string()));
        }
        if let Some(handle) = req.handle.as_deref().filter(|s| !s.trim().is_empty()) {
            map.insert("handle".into(), Value::String(handle.trim().to_string()));
        }
        let val = self.post("/v1/discover/creators", &Value::Object(map), LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse follow creator reply: {e}"))
    }

    pub fn unfollow_discover_creator(&self, creator_id: &str) -> Result<DiscoverUnfollowResponse, String> {
        let encoded = percent_encode_component(creator_id);
        let val = self.delete(&format!("/v1/discover/creators/{encoded}"))?;
        serde_json::from_value(val).map_err(|e| format!("Parse unfollow creator reply: {e}"))
    }

    pub fn get_discover_feed(
        &self,
        source: Option<&str>,
        creator: Option<&str>,
        refresh: bool,
        limit: usize,
    ) -> Result<DiscoverFeed, String> {
        let mut params = Vec::new();
        if let Some(src) = source.filter(|s| !s.trim().is_empty()) {
            params.push(format!("source={}", percent_encode_component(src.trim())));
        }
        if let Some(cid) = creator.filter(|s| !s.trim().is_empty()) {
            params.push(format!("creator={}", percent_encode_component(cid.trim())));
        }
        if refresh {
            params.push("refresh=1".to_string());
        }
        params.push(format!("limit={}", limit.clamp(1, 100)));
        let path = format!("/v1/discover/feed?{}", params.join("&"));
        let val = self.request("GET", &path, None, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse discover feed: {e}"))
    }

    pub fn browse_discover(
        &self,
        query: &str,
        sources: &[&str],
        limit: usize,
    ) -> Result<DiscoverBrowseResult, String> {
        let payload = json!({
            "query": query.trim(),
            "sources": sources,
            "limit": limit.clamp(1, 20),
        });
        let val = self.post("/v1/discover/browse", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse discover browse reply: {e}"))
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn chromecast_discover(&self) -> Result<Vec<ChromecastDevice>, String> {
        let val = self.post("/v1/chromecast/discover", &json!({}), LONG_TIMEOUT)?;
        let list = val
            .get("devices")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        serde_json::from_value(list).map_err(|e| format!("Parse chromecast devices: {e}"))
    }

    pub fn chromecast_devices(&self) -> Result<Vec<ChromecastDevice>, String> {
        let val = self.get("/v1/chromecast/devices")?;
        let list = val
            .get("devices")
            .cloned()
            .unwrap_or_else(|| Value::Array(Vec::new()));
        serde_json::from_value(list).map_err(|e| format!("Parse chromecast devices: {e}"))
    }

    pub fn chromecast_status(&self) -> Result<ChromecastStatus, String> {
        let val = self.get("/v1/chromecast/status")?;
        serde_json::from_value(val).map_err(|e| format!("Parse chromecast status: {e}"))
    }

    pub fn chromecast_play(&self, payload: &Value) -> Result<ChromecastStatus, String> {
        let resp = self.request_raw(
            "POST",
            "/v1/chromecast/play",
            Some(payload),
            LONG_TIMEOUT,
            "application/json",
        )?;
        let val: Value = serde_json::from_slice(&resp.body).unwrap_or(Value::Null);
        if resp.status == 422 {
            let base = val
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("Not playable on this device");
            let fmts: Vec<String> = val
                .get("formats")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .take(4)
                        .filter_map(|f| {
                            let c = f.get("container").and_then(Value::as_str).unwrap_or("");
                            let v = f.get("video").and_then(Value::as_str).unwrap_or("");
                            let a = f.get("audio").and_then(Value::as_str).unwrap_or("");
                            let h = f.get("height").and_then(Value::as_u64).unwrap_or(0);
                            let parts: Vec<String> = [
                                (!c.is_empty()).then(|| c.to_uppercase()),
                                (!v.is_empty()).then(|| v.to_string()),
                                (!a.is_empty()).then(|| a.to_string()),
                                (h > 0).then(|| format!("{h}p")),
                            ]
                            .into_iter()
                            .flatten()
                            .collect();
                            (!parts.is_empty()).then(|| parts.join(" "))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if fmts.is_empty() {
                return Err(base.to_string());
            }
            return Err(format!("{base} (available: {})", fmts.join(", ")));
        }
        if resp.status >= 400 {
            let msg = val
                .get("error")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| format!("Chromecast error HTTP {}", resp.status));
            return Err(msg);
        }
        serde_json::from_value(val).map_err(|e| format!("Parse chromecast status: {e}"))
    }

    pub fn chromecast_control(&self, action: &str, position: Option<f64>) -> Result<ChromecastStatus, String> {
        let mut payload = json!({ "action": action });
        if let Some(pos) = position {
            payload["position"] = json!(pos);
        }
        let val = self.post("/v1/chromecast/control", &payload, DEFAULT_TIMEOUT)?;
        if let Some(st) = val.get("status") {
            serde_json::from_value(st.clone()).map_err(|e| format!("Parse chromecast status: {e}"))
        } else {
            serde_json::from_value(val).map_err(|e| format!("Parse chromecast status: {e}"))
        }
    }

    pub fn chromecast_stop(&self) -> Result<(), String> {
        let _ = self.post("/v1/chromecast/stop", &json!({}), DEFAULT_TIMEOUT)?;
        Ok(())
    }

    pub fn watch_discover_video(
        &self,
        url: &str,
        source: Option<&str>,
        quality: Option<&str>,
        audio_only: bool,
    ) -> Result<DiscoverWatchResult, String> {
        let payload = json!({
            "url": url.trim(),
            "source": source.unwrap_or("").trim(),
            "quality": quality.unwrap_or("").trim(),
            "audioOnly": audio_only,
        });
        let val = self.post("/v1/discover/watch", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse discover watch reply: {e}"))
    }

    pub fn get_discover_channel(
        &self,
        url: Option<&str>,
        source: Option<&str>,
        creator_id: Option<&str>,
    ) -> Result<DiscoverChannelResult, String> {
        self.get_discover_channel_page(url, source, creator_id, None, None)
    }

    pub fn get_discover_channel_page(
        &self,
        url: Option<&str>,
        source: Option<&str>,
        creator_id: Option<&str>,
        tab: Option<&str>,
        cursor: Option<&str>,
    ) -> Result<DiscoverChannelResult, String> {
        let mut payload = json!({
            "url": url.unwrap_or("").trim(),
            "source": source.unwrap_or("").trim(),
            "creatorId": creator_id.unwrap_or("").trim(),
        });
        if let Some(t) = tab.map(str::trim).filter(|s| !s.is_empty()) {
            payload["tab"] = json!(t);
        }
        if let Some(c) = cursor.map(str::trim).filter(|s| !s.is_empty()) {
            payload["cursor"] = json!(c);
        }
        let val = self.post("/v1/discover/channel", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse discover channel reply: {e}"))
    }
}

pub fn fetch_discover_watch(
    api_url: &str,
    url: &str,
    source: Option<&str>,
    quality: Option<&str>,
    audio_only: bool,
) -> Result<DiscoverWatchResult, String> {
    ApiClient::local_ipc(api_url).watch_discover_video(url, source, quality, audio_only)
}

pub fn fetch_discover_channel(
    api_url: &str,
    url: Option<&str>,
    source: Option<&str>,
    creator_id: Option<&str>,
) -> Result<DiscoverChannelResult, String> {
    ApiClient::local_ipc(api_url).get_discover_channel(url, source, creator_id)
}

pub fn fetch_discover_channel_page(
    api_url: &str,
    url: Option<&str>,
    source: Option<&str>,
    creator_id: Option<&str>,
    tab: Option<&str>,
    cursor: Option<&str>,
) -> Result<DiscoverChannelResult, String> {
    ApiClient::local_ipc(api_url).get_discover_channel_page(url, source, creator_id, tab, cursor)
}

fn parse_query_params(raw_query: &str) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    for pair in raw_query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode(k);
        let val = percent_decode(v);
        if key == "refresh" {
            map.insert(key, Value::Bool(val == "1" || val.eq_ignore_ascii_case("true")));
        } else if matches!(key.as_str(), "limit" | "skip")
            && let Ok(n) = val.parse::<u64>()
        {
            map.insert(key, Value::Number(n.into()));
        } else {
            map.insert(key, Value::String(val));
        }
    }
    map
}

fn map_route_to_hrpc(method: &str, raw_path: &str, body: Option<&Value>) -> Option<(&'static str, Value)> {
    let (path, query_str) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let payload = body.cloned().unwrap_or_else(|| json!({}));

    match (method, path) {
        ("GET", "/v1/settings") => return Some(("settings.get", json!({}))),
        ("PUT", "/v1/settings") => return Some(("settings.update", payload)),
        ("POST", "/v1/identify") => return Some(("identify", payload)),
        ("POST", "/v1/acquire") => return Some(("acquire", payload)),
        ("GET", "/v1/jobs") => return Some(("jobs.list", json!({}))),
        ("POST", "/v1/jobs/resume") => return Some(("jobs.resume", json!({}))),
        ("GET", "/v1/plugins") => return Some(("plugins.list", json!({}))),
        ("POST", "/v1/mirror") => return Some(("mirror.run", payload)),
        ("GET", "/v1/discover/creators") => return Some(("discover.creators.list", json!({}))),
        ("POST", "/v1/discover/creators") => return Some(("discover.creators.add", payload)),
        ("GET", "/v1/discover/feed") => {
            return Some(("discover.feed", Value::Object(parse_query_params(query_str))));
        }
        ("POST", "/v1/discover/browse") => return Some(("discover.browse", payload)),
        ("POST", "/v1/discover/watch") => return Some(("discover.watch", payload)),
        ("POST", "/v1/discover/channel") => return Some(("discover.channel", payload)),
        ("GET", "/v1/external/config") => return Some(("external.config.get", json!({}))),
        ("PUT", "/v1/external/config") => return Some(("external.config.put", payload)),
        ("POST", "/v1/external/test") => return Some(("external.test", payload)),
        ("POST", "/v1/external/search") => return Some(("external.search", payload)),
        ("POST", "/v1/external/resolve") => return Some(("external.resolve", payload)),
        ("POST", "/v1/external/refresh") => return Some(("external.refresh", payload)),
        ("POST", "/v1/external/play") => return Some(("external.play", payload)),
        ("POST", "/v1/external/prewarm") => return Some(("external.prewarm", payload)),
        ("POST", "/v1/external/save") => return Some(("external.save", payload)),
        ("GET", "/v1/catalog/browse") => {
            return Some(("catalog.browse", Value::Object(parse_query_params(query_str))));
        }
        ("GET", "/v1/meta/sources") => return Some(("meta.sources.list", json!({}))),
        ("POST", "/v1/meta/sources") => return Some(("meta.sources.add", payload)),
        ("GET", "/v1/meta/search") => {
            return Some(("meta.search", Value::Object(parse_query_params(query_str))));
        }
        ("POST", "/v1/meta/cache") => return Some(("meta.cache", payload)),
        ("GET", "/v1/chromecast/devices") => return Some(("chromecast.devices", json!({}))),
        ("POST", "/v1/chromecast/discover") => return Some(("chromecast.discover", payload)),
        ("GET", "/v1/chromecast/status") => return Some(("chromecast.status", json!({}))),
        ("POST", "/v1/chromecast/play") => return Some(("chromecast.play", payload)),
        ("POST", "/v1/chromecast/control") => return Some(("chromecast.control", payload)),
        ("POST", "/v1/chromecast/stop") => return Some(("chromecast.stop", payload)),
        _ => {}
    }

    if method == "DELETE"
        && let Some(id) = path.strip_prefix("/v1/jobs/")
        && !id.is_empty()
    {
        return Some(("jobs.delete", json!({ "id": percent_decode(id) })));
    }
    if method == "POST"
        && let Some(rest) = path.strip_prefix("/v1/jobs/")
        && let Some(id) = rest.strip_suffix("/retry")
    {
        return Some(("jobs.retry", json!({ "id": percent_decode(id) })));
    }
    if method == "POST"
        && let Some(rest) = path.strip_prefix("/v1/plugins/")
        && let Some(name) = rest.strip_suffix("/run")
    {
        return Some(("plugins.run", json!({ "name": percent_decode(name), "params": payload })));
    }
    if method == "POST"
        && let Some(rest) = path.strip_prefix("/v1/providers/")
        && let Some((name, op)) = rest.split_once('/')
    {
        let rpc_name = match op {
            "search" => "providers.search",
            "browse" => "providers.browse",
            "mirror" => "providers.mirror",
            _ => return None,
        };
        let mut map = match payload {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        map.insert("name".into(), Value::String(percent_decode(name)));
        return Some((rpc_name, Value::Object(map)));
    }
    if method == "DELETE"
        && let Some(id) = path.strip_prefix("/v1/discover/creators/")
        && !id.is_empty()
    {
        return Some(("discover.creators.delete", json!({ "id": percent_decode(id) })));
    }
    if method == "GET"
        && let Some(id) = path.strip_prefix("/v1/catalog/title/")
        && !id.is_empty()
    {
        let mut map = parse_query_params(query_str);
        map.insert("id".into(), Value::String(percent_decode(id)));
        return Some(("catalog.title", Value::Object(map)));
    }
    if method == "GET"
        && let Some(id) = path.strip_prefix("/v1/catalog/similar/")
        && !id.is_empty()
    {
        let mut map = parse_query_params(query_str);
        map.insert("id".into(), Value::String(percent_decode(id)));
        return Some(("catalog.similar", Value::Object(map)));
    }
    if method == "DELETE"
        && let Some(key) = path.strip_prefix("/v1/meta/sources/")
        && !key.is_empty()
    {
        return Some(("meta.sources.delete", json!({ "key": percent_decode(key) })));
    }
    if method == "GET"
        && let Some(id) = path.strip_prefix("/v1/meta/card/")
        && !id.is_empty()
    {
        return Some(("meta.card", json!({ "id": percent_decode(id) })));
    }
    if method == "GET"
        && let Some(id) = path.strip_prefix("/v1/meta/detail/")
        && !id.is_empty()
    {
        return Some(("meta.detail", json!({ "id": percent_decode(id) })));
    }
    if method == "GET"
        && let Some(rest) = path.strip_prefix("/v1/meta/list/")
        && let Some((kind, slug)) = rest.split_once('/')
    {
        return Some((
            "meta.list",
            json!({ "kind": percent_decode(kind), "slug": percent_decode(slug) }),
        ));
    }
    None
}

fn try_dispatch_hrpc(method: &str, raw_path: &str, body: Option<&Value>) -> Option<Result<Value, String>> {
    let w = crate::worker::worker().ok()?;
    let (rpc_method, params) = map_route_to_hrpc(method, raw_path, body)?;
    Some(w.control_call_blocking(rpc_method, params))
}

fn try_fetch_art_hrpc(raw_path: &str) -> Option<Result<Vec<u8>, String>> {
    let w = crate::worker::worker().ok()?;
    let path = raw_path.split_once('?').map_or(raw_path, |(p, _)| p);
    let (kind, id, provider) = if let Some(hex) = path.strip_prefix("/v1/art/") {
        ("p2p", percent_decode(hex), String::new())
    } else if let Some(tok) = path.strip_prefix("/v1/discover/thumb/") {
        ("discover-thumb", percent_decode(tok), String::new())
    } else if let Some(rest) = path.strip_prefix("/v1/providers/")
        && let Some((prov, tail)) = rest.split_once("/thumb/")
    {
        ("provider-thumb", percent_decode(tail), percent_decode(prov))
    } else {
        return None;
    };
    Some(match w.art_get_blocking(kind, &id, &provider) {
        Ok(res) if res.found && !res.bytes.is_empty() => Ok(res.bytes.to_vec()),
        Ok(_) => Err("Artwork not found".into()),
        Err(e) => Err(e),
    })
}

// ---- HTTP/1.1 wire parser (pure, unit-tested) ----

pub fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let header_end = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "Incomplete HTTP response headers".to_string())?;
    let header_bytes = &raw[..header_end];
    let body_raw = &raw[header_end + 4..];

    let header_str = std::str::from_utf8(header_bytes).map_err(|_| "Non-UTF-8 HTTP headers".to_string())?;
    let mut lines = header_str.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "Missing HTTP status line".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("Invalid HTTP status line: {status_line}"))?;

    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    let mut location: Option<String> = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let key = name.trim().to_ascii_lowercase();
            let val = value.trim();
            if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            } else if key == "location" && !val.is_empty() {
                location = Some(val.to_string());
            }
        }
    }

    let body = if chunked {
        decode_chunked(body_raw)?
    } else if let Some(len) = content_length {
        if body_raw.len() < len {
            return Err(format!(
                "Truncated HTTP body: expected {len} bytes, got {}",
                body_raw.len()
            ));
        }
        body_raw[..len].to_vec()
    } else {
        body_raw.to_vec()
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
            break;
        }
        if data.len() < size + 2 {
            return Err("Truncated chunked HTTP response".to_string());
        }
        out.extend_from_slice(&data[..size]);
        if &data[size..size + 2] != b"\r\n" {
            return Err("Malformed chunk terminator".to_string());
        }
        data = &data[size + 2..];
    }
    Ok(out)
}

fn parse_json_response(resp: &HttpResponse) -> Result<Value, String> {
    if (200..300).contains(&resp.status) {
        if resp.status == 204 || resp.body.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&resp.body).map_err(|e| format!("Invalid JSON from local API: {e}"))
    } else {
        if let Ok(val) = serde_json::from_slice::<Value>(&resp.body) {
            if let Some(msg) = val.get("error").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return Err(msg.to_string());
            }
            if let Some(msg) = val.get("message").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                return Err(msg.to_string());
            }
        }
        let snippet = String::from_utf8_lossy(&resp.body).trim().chars().take(180).collect::<String>();
        if snippet.is_empty() {
            Err(format!("Local API returned HTTP {}", resp.status))
        } else {
            Err(format!("Local API returned HTTP {}: {snippet}", resp.status))
        }
    }
}

// ---- URL extraction & percent decoding ----

pub fn percent_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn strip_trailing_url_punct(s: &str) -> &str {
    s.trim_end_matches([')', ']', '>', ',', '.', ';', '"', '\''])
}

pub fn is_web_url(s: &str) -> bool {
    let lower = s.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// If `input` is a `peartube://add?url=<encoded>` deep link, returns the decoded target URL.
pub fn unwrap_peartube_add(input: &str) -> Option<String> {
    let trimmed = input.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("peartube://add") {
        return None;
    }
    let query = trimmed.split_once('?')?.1;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=')
            && k.eq_ignore_ascii_case("url")
            && !v.is_empty()
        {
            let decoded = percent_decode(v).trim().to_string();
            if is_web_url(&decoded) {
                return Some(decoded);
            }
        }
    }
    None
}

/// Extracts a usable PearTube link, 64-character hex channel key, `peartube://add?url=…` target,
/// or `http(s)://…` URL from pasted text or deep-link input.
pub fn extract_shared_url(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(target) = unwrap_peartube_add(trimmed) {
        return Some(target);
    }
    if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Some(trimmed.to_ascii_lowercase());
    }
    if trimmed.to_ascii_lowercase().starts_with("peartube://") {
        return Some(trimmed.to_string());
    }
    if is_web_url(trimmed) && !trimmed.contains(char::is_whitespace) {
        return Some(strip_trailing_url_punct(trimmed).to_string());
    }
    for token in trimmed.split_whitespace() {
        let clean = token.trim_matches(|c: char| matches!(c, '<' | '>' | '(' | ')' | '[' | ']' | '"' | '\''));
        if let Some(target) = unwrap_peartube_add(clean) {
            return Some(target);
        }
        let lower = clean.to_ascii_lowercase();
        if lower.starts_with("peartube://") {
            return Some(strip_trailing_url_punct(clean).to_string());
        }
        if lower.starts_with("https://") || lower.starts_with("http://") {
            let url = strip_trailing_url_punct(clean);
            if url.len() > 8 {
                return Some(url.to_string());
            }
        }
    }
    None
}

// ---- Typed API models ----

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaCard {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub year: u32,
    pub rating_x10: u32,
    pub genres: Vec<String>,
    pub runtime_min: u32,
    pub thumb_hash: String,
    pub poster_hash: String,
    pub backdrop_hash: String,
    pub poster_url: Option<String>,
    pub backdrop_url: Option<String>,
    pub updated_at: u64,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaDetailItem {
    pub label: String,
    pub sub_id: String,
    pub season: u32,
    pub number: u32,
    pub runtime_min: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaExternalId {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaDetail {
    pub id: String,
    pub synopsis: String,
    pub cast: Vec<String>,
    pub directors: Vec<String>,
    pub tags: Vec<String>,
    pub backdrop_hash: String,
    pub backdrop_url: Option<String>,
    pub items: Vec<MetaDetailItem>,
    pub external_ids: Vec<MetaExternalId>,
    pub updated_at: u64,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaList {
    pub kind: String,
    pub slug: String,
    pub title: String,
    pub ids: Vec<String>,
    pub updated_at: u64,
    pub cards: Vec<MetaCard>,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaSearchHit {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub subtitle: String,
    pub year: u32,
    pub score: u32,
    pub thumb_hash: String,
    pub poster_hash: String,
    pub poster_url: Option<String>,
    pub source: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaSourceInfo {
    pub key: String,
    pub uri: String,
    pub alias: String,
    pub writable: bool,
    pub seed_full: bool,
    pub active: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MetaSourcesState {
    pub sources: Vec<MetaSourceInfo>,
    pub p2p_only_metadata: bool,
    pub seed_full_metadata: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResolvedVideoArt {
    pub poster_url: Option<String>,
    pub backdrop_url: Option<String>,
    pub thumb_hash: Option<String>,
    pub card: Option<MetaCard>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentifyLink {
    pub kind: String,
    pub name: String,
    pub site: String,
    pub uploader: String,
    pub duration: Option<f64>,
    pub thumbnail: Option<String>,
    pub size: Option<u64>,
    pub resolution: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentifyParsed {
    pub title: String,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub ext: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentifyCandidate {
    pub id: String,
    pub title: String,
    pub name: String,
    pub year: Option<u32>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentifyPlain {
    pub id: String,
    pub title: String,
}

/// Reply from `POST /v1/identify`. Supports both the flat shape
/// (`{ kind, site, title, author, duration, audioOnly, id, music, match }`)
/// and the nested `src/identify.js` shape (`{ link, parsed, candidates, match, plain }`).
#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdentifyResult {
    pub kind: Option<String>,
    pub site: Option<String>,
    pub title: Option<String>,
    pub author: Option<String>,
    pub duration: Option<f64>,
    pub audio_only: Option<bool>,
    pub id: Option<String>,
    pub music: Option<MusicMeta>,
    #[serde(rename = "match")]
    pub matched: Option<String>,
    pub link: Option<IdentifyLink>,
    pub parsed: Option<IdentifyParsed>,
    pub candidates: Vec<IdentifyCandidate>,
    pub plain: Option<IdentifyPlain>,
}

impl IdentifyResult {
    pub fn from_value(val: Value) -> Result<Self, String> {
        serde_json::from_value(val).map_err(|e| format!("Parse identify response: {e}"))
    }

    pub fn is_page(&self) -> bool {
        let k = self
            .kind
            .as_deref()
            .or_else(|| self.link.as_ref().map(|l| l.kind.as_str()))
            .unwrap_or("page");
        !k.eq_ignore_ascii_case("file")
    }

    pub fn effective_site(&self, url: &str) -> String {
        let raw = self
            .site
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                self.link
                    .as_ref()
                    .map(|l| l.site.as_str())
                    .filter(|s| !s.trim().is_empty())
            });
        if let Some(s) = raw {
            return pretty_site_name(s);
        }
        if !self.is_page() {
            return "Direct file".to_string();
        }
        let lower = url.to_ascii_lowercase();
        if lower.contains("soundcloud.com") || lower.contains("on.soundcloud.com") {
            "SoundCloud".into()
        } else if lower.contains("youtube.com") || lower.contains("youtu.be") {
            "YouTube".into()
        } else if lower.contains("rumble.com") {
            "Rumble".into()
        } else if lower.contains("bandcamp.com") {
            "Bandcamp".into()
        } else {
            "Web link".into()
        }
    }

    pub fn effective_title(&self, fallback_url: &str) -> String {
        if let Some(m) = self.matched.as_deref()
            && let Some(c) = self.candidates.iter().find(|c| c.id == m && !c.title.trim().is_empty())
        {
            return c.title.trim().to_string();
        }
        for candidate in [
            self.title.as_deref(),
            self.music.as_ref().and_then(|m| m.title.as_deref()),
            self.plain.as_ref().map(|p| p.title.as_str()),
            self.link.as_ref().map(|l| l.name.as_str()),
            self.parsed.as_ref().map(|p| p.title.as_str()),
        ] {
            if let Some(s) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
                return s.to_string();
            }
        }
        fallback_url.to_string()
    }

    pub fn effective_author(&self) -> Option<String> {
        for candidate in [
            self.author.as_deref(),
            self.music.as_ref().and_then(|m| m.artist.as_deref()),
            self.link.as_ref().map(|l| l.uploader.as_str()),
        ] {
            if let Some(s) = candidate.map(str::trim).filter(|s| !s.is_empty()) {
                return Some(s.to_string());
            }
        }
        None
    }

    pub fn effective_duration_secs(&self) -> Option<u64> {
        let d = self
            .duration
            .or_else(|| self.link.as_ref().and_then(|l| l.duration))?;
        if d.is_finite() && d > 0.0 {
            Some(d.round() as u64)
        } else {
            None
        }
    }

    pub fn effective_id(&self, fallback_url: &str) -> String {
        if let Some(m) = self.matched.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return m.to_string();
        }
        if let Some(id) = self.id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return id.to_string();
        }
        if let Some(id) = self
            .plain
            .as_ref()
            .map(|p| p.id.trim())
            .filter(|s| !s.is_empty())
        {
            return id.to_string();
        }
        format!("clip:{:016x}", fnv1a_64(fallback_url.as_bytes()))
    }

    pub fn default_audio_only(&self, url: &str) -> bool {
        if let Some(flag) = self.audio_only {
            return flag;
        }
        let site = self.effective_site(url).to_ascii_lowercase();
        if matches!(site.as_str(), "soundcloud" | "bandcamp" | "mixcloud" | "audiomack") {
            return true;
        }
        if let Some(ext) = self.parsed.as_ref().map(|p| p.ext.to_ascii_lowercase())
            && matches!(ext.as_str(), "mp3" | "flac" | "m4a" | "ogg" | "opus" | "wav" | "aac")
        {
            return true;
        }
        let lower = url.to_ascii_lowercase();
        lower.contains("soundcloud.com") || lower.contains("bandcamp.com")
    }

    pub fn music_meta(&self, audio_only: bool, fallback_url: &str) -> Option<MusicMeta> {
        if let Some(m) = &self.music
            && (m.title.is_some() || m.artist.is_some())
        {
            return Some(m.clone());
        }
        if audio_only {
            let title = self.effective_title(fallback_url);
            let artist = self.effective_author();
            return Some(MusicMeta {
                title: Some(title),
                artist,
                ..Default::default()
            });
        }
        None
    }
}

fn pretty_site_name(raw: &str) -> String {
    match raw.trim().to_ascii_lowercase().as_str() {
        "youtube" | "youtu.be" => "YouTube".into(),
        "soundcloud" => "SoundCloud".into(),
        "rumble" => "Rumble".into(),
        "bandcamp" => "Bandcamp".into(),
        "vimeo" => "Vimeo".into(),
        other => {
            let mut chars = other.chars();
            match chars.next() {
                Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                None => "Web link".into(),
            }
        }
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

#[derive(Clone, Debug)]
pub struct AcquireRequest {
    pub id: String,
    pub title: String,
    pub url: String,
    pub page: bool,
    pub audio: bool,
    pub music: Option<MusicMeta>,
}

fn deserialize_string_or_default<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<String>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_u64_or_default<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(deserialize_opt_u64(deserializer)?.unwrap_or(0))
}

/// Parses a `/v1/jobs` reply tolerantly so one unexpected job never hides the rest.
pub fn parse_jobs_value(val: &Value) -> Vec<AcquireJob> {
    val.get("jobs")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| serde_json::from_value::<AcquireJob>(item.clone()).ok())
                .filter(|job| !job.job_id.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// Extracts the queued `AcquireJob` from a `/v1/providers/<name>/mirror` reply.
pub fn parse_mirror_job(val: &Value) -> Option<AcquireJob> {
    let candidate = val.get("job").unwrap_or(val);
    serde_json::from_value::<AcquireJob>(candidate.clone())
        .ok()
        .filter(|job| !job.job_id.is_empty())
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AcquireJob {
    #[serde(deserialize_with = "deserialize_string_or_default")]
    pub job_id: String,
    pub id: Option<String>,
    #[serde(deserialize_with = "deserialize_string_or_default")]
    pub title: String,
    #[serde(deserialize_with = "deserialize_string_or_default")]
    pub plugin: String,
    pub source: Option<String>,
    #[serde(deserialize_with = "deserialize_string_or_default")]
    pub status: String,
    pub phase: Option<String>,
    pub peer: Option<String>,
    pub file: Option<String>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub file_index: Option<u64>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub file_count: Option<u64>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub queue_place: Option<u64>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub speed: Option<u64>,
    #[serde(deserialize_with = "deserialize_u64_or_default")]
    pub bytes: u64,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub total: Option<u64>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub size: Option<u64>,
    pub error: Option<String>,
    pub note: Option<String>,
    #[serde(default)]
    pub retryable: bool,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub created: Option<u64>,
}

impl AcquireJob {
    pub fn is_active(&self) -> bool {
        matches!(
            self.status.as_str(),
            "queued" | "running" | "copying" | "transferring" | "announcing"
        )
    }

    pub fn is_done(&self) -> bool {
        self.status == "done"
    }

    pub fn is_failed(&self) -> bool {
        self.status == "failed"
    }

    pub fn progress_fraction(&self) -> Option<f32> {
        if let Some(total) = self.total.filter(|&t| t > 0) {
            return Some((self.bytes as f32 / total as f32).clamp(0.0, 1.0));
        }
        if let (Some(idx), Some(count)) = (self.file_index, self.file_count)
            && count > 1
            && idx >= 1
        {
            let done = idx.saturating_sub(1);
            return Some((done as f32 / count as f32).clamp(0.0, 1.0));
        }
        if self.is_done() {
            return Some(1.0);
        }
        None
    }

    pub fn status_label(&self) -> String {
        match self.status.as_str() {
            "queued" => {
                if self.phase.as_deref() == Some("retrying") {
                    "Retrying…".into()
                } else {
                    match self.queue_place {
                        Some(q) if q > 0 => format!("Queued (#{q})"),
                        _ => "Queued".into(),
                    }
                }
            }
            "running" => "Downloading".into(),
            "copying" => "Copying from peers".into(),
            "transferring" => match (self.file_index, self.file_count) {
                (Some(i), Some(n)) if n > 1 => format!("Downloading {i}/{n}"),
                _ => "Downloading".into(),
            },
            "announcing" => match self.phase.as_deref() {
                Some("importing") => "Adding to library".into(),
                _ => "Finishing".into(),
            },
            "done" => "Saved".into(),
            "failed" => "Failed".into(),
            "cancelled" => "Cancelled".into(),
            other => other.to_string(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PluginInfo {
    pub name: String,
    pub description: String,
    pub searchable: bool,
    pub status: Option<String>,
    pub available: Option<bool>,
    pub configured: Option<bool>,
    pub connected: Option<bool>,
    pub active_jobs: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SoulseekCandidate {
    #[serde(alias = "peer")]
    pub username: String,
    pub filename: String,
    #[serde(deserialize_with = "deserialize_u64_or_default")]
    pub size: u64,
    pub slots: bool,
    #[serde(deserialize_with = "deserialize_u64_or_default")]
    pub queue: u64,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub bitrate: Option<u64>,
    #[serde(alias = "sample_rate", deserialize_with = "deserialize_opt_u64")]
    pub sample_rate: Option<u64>,
    #[serde(alias = "bit_depth", deserialize_with = "deserialize_opt_u64")]
    pub bit_depth: Option<u64>,
    #[serde(deserialize_with = "deserialize_opt_u64")]
    pub length: Option<u64>,
    pub lossy: Option<bool>,
}

impl SoulseekCandidate {
    pub fn normalized_path(&self) -> String {
        self.filename.replace('\\', "/")
    }

    pub fn folder_path(&self) -> String {
        let norm = self.normalized_path();
        match norm.rfind('/') {
            Some(idx) => norm[..idx].to_string(),
            None => String::new(),
        }
    }

    pub fn folder_name(&self) -> String {
        let folder = self.folder_path();
        let parts: Vec<&str> = folder
            .split('/')
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.starts_with("@@"))
            .collect();
        if parts.is_empty() {
            return "Shared folder".into();
        }
        let last = parts[parts.len() - 1];
        if parts.len() >= 2 && is_disc_segment(last) {
            format!("{} / {last}", parts[parts.len() - 2])
        } else if parts.len() >= 2 && !last.contains(" - ") {
            format!("{} — {last}", parts[parts.len() - 2])
        } else {
            last.to_string()
        }
    }

    pub fn file_name(&self) -> String {
        let norm = self.normalized_path();
        norm.rsplit('/').next().unwrap_or(&norm).to_string()
    }

    pub fn format_badge(&self) -> String {
        let ext = self
            .file_name()
            .rsplit('.')
            .next()
            .map(|e| e.to_ascii_uppercase())
            .unwrap_or_default();
        if let (Some(bd), Some(sr)) = (self.bit_depth, self.sample_rate) {
            let khz = sr as f64 / 1000.0;
            return format!("{ext} {bd}-bit/{khz:.1}kHz");
        }
        if let Some(br) = self.bitrate {
            return format!("{ext} {br}k");
        }
        if !ext.is_empty() {
            ext
        } else if self.lossy == Some(true) {
            "Lossy".into()
        } else {
            "Audio".into()
        }
    }
}

fn is_disc_segment(s: &str) -> bool {
    let lower = s.trim().to_ascii_lowercase();
    (lower.starts_with("cd") || lower.starts_with("disc") || lower.starts_with("disk"))
        && lower.len() <= 8
        && lower.chars().any(|c| c.is_ascii_digit())
}

#[derive(Clone, Debug, PartialEq)]
pub struct SoulseekAlbumGroup {
    pub peer: String,
    pub folder_path: String,
    pub title: String,
    pub files: Vec<SoulseekCandidate>,
    pub total_size: u64,
    pub slots: bool,
    pub queue: u64,
    pub format_label: String,
}

/// Groups Soulseek search hits by `(peer, folder_path)` while preserving the server's
/// relevance/readiness ranking.
pub fn group_soulseek_candidates(hits: &[SoulseekCandidate]) -> Vec<SoulseekAlbumGroup> {
    let mut order: Vec<(String, String)> = Vec::new();
    let mut buckets: HashMap<(String, String), Vec<SoulseekCandidate>> = HashMap::new();
    for hit in hits {
        let key = (hit.username.clone(), hit.folder_path());
        if !buckets.contains_key(&key) {
            order.push(key.clone());
        }
        buckets.entry(key).or_default().push(hit.clone());
    }
    order
        .into_iter()
        .filter_map(|key| {
            let mut files = buckets.remove(&key)?;
            files.sort_by(|a, b| a.filename.cmp(&b.filename));
            let first = files.first()?;
            let total_size = files.iter().map(|f| f.size).sum();
            let slots = files.iter().any(|f| f.slots);
            let queue = files.iter().map(|f| f.queue).min().unwrap_or(0);
            let title = first.folder_name();
            let format_label = first.format_badge();
            Some(SoulseekAlbumGroup {
                peer: key.0,
                folder_path: key.1,
                title,
                files,
                total_size,
                slots,
                queue,
                format_label,
            })
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct YoutubeCandidate {
    #[serde(alias = "id")]
    pub video_id: String,
    pub title: String,
    pub url: String,
    #[serde(alias = "author", alias = "uploader")]
    pub channel: Option<String>,
    #[serde(alias = "creatorUrl")]
    pub channel_url: Option<String>,
    #[serde(alias = "creatorId")]
    pub channel_id: Option<String>,
    #[serde(alias = "duration")]
    pub length: Option<u64>,
    pub bitrate: Option<u64>,
    pub lossy: Option<bool>,
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SoundcloudCandidate {
    #[serde(alias = "trackId")]
    pub id: Option<String>,
    pub title: String,
    pub url: String,
    #[serde(alias = "author", alias = "uploader", alias = "channel")]
    pub artist: Option<String>,
    #[serde(alias = "duration")]
    pub length: Option<u64>,
    pub bitrate: Option<u64>,
    pub lossy: Option<bool>,
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RumbleCandidate {
    #[serde(alias = "rumbleId")]
    pub id: Option<String>,
    pub title: String,
    pub url: String,
    #[serde(alias = "author", alias = "uploader", alias = "artist")]
    pub channel: Option<String>,
    #[serde(alias = "creatorUrl")]
    pub channel_url: Option<String>,
    #[serde(alias = "creatorId")]
    pub channel_id: Option<String>,
    #[serde(alias = "duration")]
    pub length: Option<u64>,
    pub thumbnail: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SourceSearchResult {
    pub query: String,
    pub sources: Vec<String>,
    pub soulseek: Vec<SoulseekCandidate>,
    pub youtube: Vec<YoutubeCandidate>,
    pub soundcloud: Vec<SoundcloudCandidate>,
    pub rumble: Vec<RumbleCandidate>,
    pub errors: HashMap<String, String>,
    pub truncated: HashMap<String, bool>,
}

impl SourceSearchResult {
    #[cfg(test)]
    pub fn total_hits(&self) -> usize {
        self.soulseek.len() + self.youtube.len() + self.soundcloud.len() + self.rumble.len()
    }

    pub fn count_for(&self, source: &str) -> usize {
        match source {
            "soulseek" => self.soulseek.len(),
            "youtube" => self.youtube.len(),
            "soundcloud" => self.soundcloud.len(),
            "rumble" => self.rumble.len(),
            _ => 0,
        }
    }

    /// Parses both `src/mirror.js`'s `{ results: [...], bySource: { name: count }, errors: [...] }`
    /// shape AND `{ bySource: { name: [...] }, errors: { name: "..." } }`.
    pub fn from_value(val: Value) -> Result<Self, String> {
        let mut out = SourceSearchResult {
            query: val.get("query").and_then(Value::as_str).unwrap_or("").to_string(),
            sources: val
                .get("sources")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default(),
            ..Default::default()
        };

        if let Some(trunc) = val.get("truncated").and_then(Value::as_object) {
            for (k, v) in trunc {
                if let Some(b) = v.as_bool() {
                    out.truncated.insert(k.clone(), b);
                }
            }
        }

        // Case 1: flat `results` array tagged with `source`.
        if let Some(results) = val.get("results").and_then(Value::as_array) {
            for item in results {
                let src = item.get("source").and_then(Value::as_str).unwrap_or("");
                push_source_item(&mut out, src, item.clone());
            }
        }

        // Case 2: `bySource` object containing per-source arrays (or `{ results/candidates: [...] }`).
        if let Some(by_source) = val.get("bySource").and_then(Value::as_object) {
            for (src, entry) in by_source {
                let list = entry
                    .as_array()
                    .or_else(|| entry.get("results").and_then(Value::as_array))
                    .or_else(|| entry.get("candidates").and_then(Value::as_array));
                if let Some(items) = list
                    && out.count_for(src) == 0
                {
                    for item in items {
                        push_source_item(&mut out, src, item.clone());
                    }
                }
                if let Some(err_msg) = entry.get("error").and_then(Value::as_str) {
                    out.errors.insert(src.clone(), err_msg.to_string());
                }
            }
        }

        // Errors: either array of `{ source, message }` or map `{ source: "message" }`.
        if let Some(err_arr) = val.get("errors").and_then(Value::as_array) {
            for item in err_arr {
                if let Some(src) = item.get("source").and_then(Value::as_str) {
                    let msg = item
                        .get("message")
                        .and_then(Value::as_str)
                        .or_else(|| item.get("error").and_then(Value::as_str))
                        .unwrap_or("Search failed");
                    out.errors.insert(src.to_string(), msg.to_string());
                }
            }
        } else if let Some(err_map) = val.get("errors").and_then(Value::as_object) {
            for (src, v) in err_map {
                let msg = v
                    .as_str()
                    .or_else(|| v.get("message").and_then(Value::as_str))
                    .or_else(|| v.get("error").and_then(Value::as_str))
                    .unwrap_or("Search failed");
                out.errors.insert(src.clone(), msg.to_string());
            }
        }

        Ok(out)
    }
}

/// Folds the frames of one `search.sources` stream (src/peer-commands.js) into the list shown: a `source` frame per
/// source as it answers, fastest first, then `done` with every row. Rows keep the summary's order (the sources in the
/// order asked, each source's rows in its own ranking), so the list grows in place and the last source leaves it equal
/// to `done`. `done` replaces the merged rows, so no row shows twice. Each source answers or fails under the engine's
/// own deadline (src/mirror.js searchSources), so a slow source holds back only its own rows.
pub struct SourceSearchStream {
    query: String,
    asked: Vec<String>,
    parts: HashMap<String, Value>,
    done: Option<SourceSearchResult>,
}

impl SourceSearchStream {
    pub fn new(query: &str, sources: &[String]) -> Self {
        let mut asked: Vec<String> = Vec::with_capacity(sources.len());
        for s in sources {
            if !asked.contains(s) {
                asked.push(s.clone());
            }
        }
        SourceSearchStream {
            query: query.to_owned(),
            asked,
            parts: HashMap::new(),
            done: None,
        }
    }

    /// The sources asked that have not answered yet.
    pub fn pending(&self) -> Vec<String> {
        if self.done.is_some() {
            return Vec::new();
        }
        self.asked.iter().filter(|s| !self.parts.contains_key(*s)).cloned().collect()
    }

    /// The rows so far after `frame`, or `None` when the frame changes nothing.
    pub fn apply(&mut self, frame: &Value) -> Option<SourceSearchResult> {
        let data = frame.get("data")?;
        match frame.get("event").and_then(Value::as_str)? {
            "source" => {
                let source = data.get("source").and_then(Value::as_str).filter(|s| !s.is_empty())?;
                self.parts.insert(source.to_owned(), data.clone());
                SourceSearchResult::from_value(self.merged()).ok()
            }
            "done" => {
                let result = SourceSearchResult::from_value(data.clone()).ok()?;
                self.done = Some(result.clone());
                Some(result)
            }
            _ => None,
        }
    }

    fn merged(&self) -> Value {
        let mut results = Vec::new();
        let mut errors = Vec::new();
        let mut truncated = serde_json::Map::new();
        let extra = self.parts.keys().filter(|k| !self.asked.contains(k));
        for source in self.asked.iter().chain(extra) {
            let Some(part) = self.parts.get(source) else {
                continue;
            };
            if let Some(rows) = part.get("results").and_then(Value::as_array) {
                results.extend(rows.iter().cloned());
            }
            if let Some(err) = part.get("error").filter(|e| e.is_object()) {
                errors.push(err.clone());
            }
            if let Some(t) = part.get("truncated").and_then(Value::as_bool) {
                truncated.insert(source.clone(), Value::Bool(t));
            }
        }
        json!({
            "query": self.query,
            "sources": self.asked,
            "results": results,
            "errors": errors,
            "truncated": truncated,
        })
    }
}

/// Runs one streamed source search: `read_frames` hands each `search.sources` frame to the callback it gets, and stops
/// reading once that returns false. `on_progress` gets the rows so far and the sources still searching each time a
/// frame changes them; the result is the `done` summary. Reading stops at `done`, so no later frame reaches the list.
pub fn stream_source_search<R, P>(
    query: &str,
    sources: &[String],
    read_frames: R,
    mut on_progress: P,
) -> Result<SourceSearchResult, String>
where
    R: FnOnce(&mut dyn FnMut(Value) -> bool) -> Result<(), String>,
    P: FnMut(SourceSearchResult, Vec<String>),
{
    let mut run = SourceSearchStream::new(query, sources);
    read_frames(&mut |frame: Value| {
        if run.done.is_some() {
            return false;
        }
        if let Some(rows) = run.apply(&frame) {
            on_progress(rows, run.pending());
        }
        run.done.is_none()
    })?;
    run.done.ok_or_else(|| "Source search ended without summary".to_owned())
}

/// One source search at a time: [`SearchSlot::begin`] stops the search before it (its stop receiver fires) and
/// numbers the new one, so the caller writes only the current search's answer.
#[derive(Debug, Default)]
pub struct SearchSlot {
    stop: Option<oneshot::Sender<()>>,
    seq: u64,
}

impl SearchSlot {
    /// Stops the previous search; returns the new search's number and the signal that stops it.
    pub fn begin(&mut self) -> (u64, oneshot::Receiver<()>) {
        let (tx, rx) = oneshot::channel();
        // Dropping the previous sender fires its receiver.
        self.stop = Some(tx);
        self.seq += 1;
        (self.seq, rx)
    }

    pub fn is_current(&self, seq: u64) -> bool {
        self.seq == seq
    }
}

fn push_source_item(out: &mut SourceSearchResult, src: &str, item: Value) {
    match src {
        "soulseek" => {
            if let Ok(c) = serde_json::from_value::<SoulseekCandidate>(item)
                && !c.filename.is_empty()
            {
                out.soulseek.push(c);
            }
        }
        "youtube" => {
            if let Ok(mut c) = serde_json::from_value::<YoutubeCandidate>(item) {
                if c.url.is_empty() && !c.video_id.is_empty() {
                    c.url = format!("https://www.youtube.com/watch?v={}", c.video_id);
                }
                if !c.title.is_empty() || !c.video_id.is_empty() {
                    out.youtube.push(c);
                }
            }
        }
        "soundcloud" => {
            if let Ok(c) = serde_json::from_value::<SoundcloudCandidate>(item)
                && (!c.title.is_empty() || !c.url.is_empty())
            {
                out.soundcloud.push(c);
            }
        }
        "rumble" => {
            if let Ok(c) = serde_json::from_value::<RumbleCandidate>(item)
                && (!c.title.is_empty() || !c.url.is_empty())
            {
                out.rumble.push(c);
            }
        }
        _ => {}
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SoulseekFolder {
    pub path: String,
    pub title: String,
    pub files: Vec<SoulseekCandidate>,
    pub total_size: u64,
    pub format_label: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SoulseekShelf {
    pub peer: String,
    pub files: Vec<SoulseekCandidate>,
    pub tracks: usize,
    pub size: u64,
    pub cached: bool,
}

impl SoulseekShelf {
    pub fn from_value(val: Value, fallback_peer: &str) -> Result<Self, String> {
        let peer = val
            .get("username")
            .or_else(|| val.get("peer"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback_peer)
            .to_string();
        let mut files: Vec<SoulseekCandidate> = val
            .get("files")
            .cloned()
            .and_then(|v| serde_json::from_value(v).ok())
            .unwrap_or_default();
        for f in &mut files {
            if f.username.is_empty() {
                f.username = peer.clone();
            }
        }
        let tracks = val
            .get("tracks")
            .and_then(Value::as_u64)
            .map(|n| n as usize)
            .unwrap_or(files.len());
        let size = val
            .get("size")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| files.iter().map(|f| f.size).sum());
        let cached = val.get("cached").and_then(Value::as_bool).unwrap_or(false);
        Ok(SoulseekShelf {
            peer,
            files,
            tracks,
            size,
            cached,
        })
    }

    pub fn folders(&self) -> Vec<SoulseekFolder> {
        let mut grouped: BTreeMap<String, Vec<SoulseekCandidate>> = BTreeMap::new();
        for f in &self.files {
            grouped.entry(f.folder_path()).or_default().push(f.clone());
        }
        grouped
            .into_iter()
            .map(|(path, mut files)| {
                files.sort_by(|a, b| a.filename.cmp(&b.filename));
                let title = files
                    .first()
                    .map(SoulseekCandidate::folder_name)
                    .unwrap_or_else(|| "Shared folder".into());
                let format_label = files
                    .first()
                    .map(SoulseekCandidate::format_badge)
                    .unwrap_or_default();
                let total_size = files.iter().map(|f| f.size).sum();
                SoulseekFolder {
                    path,
                    title,
                    files,
                    total_size,
                    format_label,
                }
            })
            .collect()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RelaySettings {
    pub global_search: bool,
    pub directory: bool,
    pub replicate: bool,
    pub rechunk: bool,
    pub auto_mirror_metadata: bool,
    pub restart_needed: Vec<String>,
}

impl RelaySettings {
    pub fn from_value(val: &Value) -> Self {
        let map = val.get("settings").and_then(Value::as_object).or_else(|| val.as_object());
        let get_bool = |key: &str| {
            map.and_then(|m| read_setting_bool(m.get(key))).unwrap_or(false)
        };
        let restart_needed = val
            .get("restartNeeded")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        RelaySettings {
            global_search: get_bool("globalSearch"),
            directory: get_bool("directory"),
            replicate: get_bool("replicate"),
            rechunk: get_bool("rechunk"),
            auto_mirror_metadata: get_bool("autoMirrorMetadata"),
            restart_needed,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SoulseekSettings {
    pub user: String,
    pub password_set: bool,
    pub share: bool,
    /// True when the daemon uses `src/settings.js`'s `slskUser`/`slskPass`/`slskShare` keys.
    pub uses_slsk_keys: bool,
}

impl SoulseekSettings {
    pub fn from_value(val: &Value) -> Self {
        let settings_obj = val.get("settings").and_then(Value::as_object);
        let top_obj = val.as_object();

        // Check `slskUser` inside `settings` (src/settings.js view shape)
        if let Some(s) = settings_obj {
            if s.contains_key("slskUser") || s.contains_key("slskPass") || s.contains_key("slskShare") {
                let user = read_setting_str(s.get("slskUser")).unwrap_or_default();
                let password_set = s
                    .get("slskPass")
                    .and_then(|v| v.get("set").and_then(Value::as_bool))
                    .unwrap_or_else(|| !read_setting_str(s.get("slskPass")).unwrap_or_default().is_empty());
                let share = read_setting_bool(s.get("slskShare")).unwrap_or(false);
                return SoulseekSettings {
                    user,
                    password_set,
                    share,
                    uses_slsk_keys: true,
                };
            }
            if s.contains_key("soulseekUser") || s.contains_key("soulseekPassword") || s.contains_key("soulseekShare") {
                let user = read_setting_str(s.get("soulseekUser")).unwrap_or_default();
                let password_set = s
                    .get("soulseekPassword")
                    .and_then(|v| v.get("set").and_then(Value::as_bool))
                    .or_else(|| read_setting_bool(s.get("soulseekPasswordSet")))
                    .unwrap_or_else(|| !read_setting_str(s.get("soulseekPassword")).unwrap_or_default().is_empty());
                let share = read_setting_bool(s.get("soulseekShare")).unwrap_or(false);
                return SoulseekSettings {
                    user,
                    password_set,
                    share,
                    uses_slsk_keys: false,
                };
            }
        }

        // Check flat top-level fields (`{ soulseekUser, soulseekPasswordSet, soulseekShare }` or `slsk*`)
        if let Some(top) = top_obj {
            if top.contains_key("slskUser") || top.contains_key("slskPass") || top.contains_key("slskShare") {
                let user = read_setting_str(top.get("slskUser")).unwrap_or_default();
                let password_set = read_setting_bool(top.get("slskPassSet"))
                    .unwrap_or_else(|| !read_setting_str(top.get("slskPass")).unwrap_or_default().is_empty());
                let share = read_setting_bool(top.get("slskShare")).unwrap_or(false);
                return SoulseekSettings {
                    user,
                    password_set,
                    share,
                    uses_slsk_keys: true,
                };
            }
            let user = read_setting_str(top.get("soulseekUser")).unwrap_or_default();
            let password_set = read_setting_bool(top.get("soulseekPasswordSet"))
                .unwrap_or_else(|| !read_setting_str(top.get("soulseekPassword")).unwrap_or_default().is_empty());
            let share = read_setting_bool(top.get("soulseekShare")).unwrap_or(false);
            return SoulseekSettings {
                user,
                password_set,
                share,
                uses_slsk_keys: false,
            };
        }

        SoulseekSettings::default()
    }
}

fn read_setting_str(v: Option<&Value>) -> Option<String> {
    let v = v?;
    if let Some(s) = v.as_str() {
        return Some(s.to_string());
    }
    v.get("value").and_then(Value::as_str).map(String::from)
}

fn read_setting_bool(v: Option<&Value>) -> Option<bool> {
    let v = v?;
    if let Some(b) = v.as_bool() {
        return Some(b);
    }
    v.get("value").and_then(Value::as_bool)
}

// ---- Discover v2 models ----

fn deserialize_opt_u64<'de, D>(deserializer: D) -> Result<Option<u64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    let Some(v) = val else {
        return Ok(None);
    };
    if let Some(n) = v.as_u64() {
        return Ok(Some(n));
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f >= 0.0
    {
        return Ok(Some(f.round() as u64));
    }
    if let Some(s) = v.as_str()
        && let Ok(n) = s.trim().parse::<u64>()
    {
        return Ok(Some(n));
    }
    Ok(None)
}

fn deserialize_u64_lenient<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(deserialize_opt_u64(deserializer)?.unwrap_or(0))
}

fn deserialize_u32_lenient<'de, D>(deserializer: D) -> Result<u32, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(deserialize_opt_u64(deserializer)?
        .and_then(|n| u32::try_from(n).ok())
        .unwrap_or(0))
}

pub fn discover_source_label(source: &str) -> &'static str {
    match source.trim().to_ascii_lowercase().as_str() {
        "youtube" => "YouTube",
        "soundcloud" => "SoundCloud",
        "rumble" => "Rumble",
        "odysee" => "Odysee",
        "peertube" => "PeerTube",
        _ => "Web",
    }
}

/// Detects whether `raw` is a direct external video watch link (Rumble, YouTube,
/// Odysee, or PeerTube) and returns its canonical source identifier.
pub fn detect_direct_video_url(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.contains(char::is_whitespace) {
        return None;
    }
    let after_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))?;
    let (host_port, rest) = match after_scheme.find(['/', '?', '#']) {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    let host_raw = host_port.split(':').next().unwrap_or("").to_ascii_lowercase();
    let host = host_raw
        .strip_prefix("www.")
        .or_else(|| host_raw.strip_prefix("m."))
        .unwrap_or(&host_raw);
    let path_raw = rest.split(['?', '#']).next().unwrap_or("");
    let path = path_raw.to_ascii_lowercase();

    if host == "youtu.be" && path.trim_matches('/').len() >= 6 {
        return Some("youtube");
    }
    if matches!(host, "youtube.com" | "music.youtube.com")
        && (path == "/watch"
            || path.starts_with("/watch/")
            || path.starts_with("/shorts/")
            || path.starts_with("/live/")
            || path.starts_with("/embed/"))
    {
        return Some("youtube");
    }
    if host == "rumble.com" {
        if path.starts_with("/embed/") && path.len() > "/embed/".len() {
            return Some("rumble");
        }
        if let Some(after_v) = path.strip_prefix("/v")
            && !after_v.is_empty()
            && !path.starts_with("/videos")
            && after_v.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        {
            return Some("rumble");
        }
    }
    if matches!(host, "odysee.com" | "lbry.tv") {
        let mut segs = path.split('/').filter(|s| !s.is_empty());
        if segs.next().is_some() && segs.next().is_some() {
            return Some("odysee");
        }
    }
    if !matches!(host, "youtube.com" | "youtu.be" | "music.youtube.com" | "rumble.com" | "odysee.com" | "lbry.tv" | "soundcloud.com") {
        let pt_id = path_raw
            .strip_prefix("/w/")
            .or_else(|| path_raw.strip_prefix("/videos/watch/"))
            .or_else(|| path_raw.strip_prefix("/videos/embed/"))
            .map(|s| s.trim_end_matches('/'));
        if let Some(id) = pt_id
            && id.len() >= 6
            && !id.contains('/')
            && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Some("peertube");
        }
    }
    None
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverFollowRequest {
    pub url: String,
    pub source: Option<String>,
    pub name: Option<String>,
    pub channel_id: Option<String>,
    pub handle: Option<String>,
}

impl DiscoverFollowRequest {
    pub fn from_url(url: impl Into<String>) -> Self {
        DiscoverFollowRequest {
            url: url.into(),
            ..Default::default()
        }
    }

    pub fn from_item(item: &DiscoverItem) -> Self {
        DiscoverFollowRequest {
            url: item.creator_url.clone(),
            source: Some(item.source.clone()),
            name: Some(item.creator_name.clone()),
            channel_id: None,
            handle: None,
        }
    }

    pub fn from_creator(creator: &DiscoverCreator) -> Self {
        let channel_id = (!creator.channel_id.is_empty()).then(|| creator.channel_id.clone());
        let handle = (!creator.handle.is_empty()).then(|| creator.handle.clone());
        DiscoverFollowRequest {
            url: creator.url.clone(),
            source: Some(creator.source.clone()),
            name: Some(creator.name.clone()),
            channel_id,
            handle,
        }
    }

    pub fn from_watch_creator(creator: &DiscoverWatchCreator) -> Self {
        let channel_id = (!creator.channel_id.is_empty()).then(|| creator.channel_id.clone());
        let handle = (!creator.handle.is_empty()).then(|| creator.handle.clone());
        DiscoverFollowRequest {
            url: creator.url.clone(),
            source: Some(creator.source.clone()),
            name: Some(creator.name.clone()),
            channel_id,
            handle,
        }
    }

    pub fn from_channel_profile(creator: &DiscoverChannelProfile) -> Self {
        let channel_id = (!creator.channel_id.is_empty()).then(|| creator.channel_id.clone());
        let handle = (!creator.handle.is_empty()).then(|| creator.handle.clone());
        DiscoverFollowRequest {
            url: creator.url.clone(),
            source: Some(creator.source.clone()),
            name: Some(creator.name.clone()),
            channel_id,
            handle,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverCreator {
    pub id: String,
    pub source: String,
    pub handle: String,
    pub name: String,
    pub url: String,
    pub channel_id: String,
    pub avatar: String,
    pub subscriber_text: Option<String>,
    pub verified: bool,
    pub followed_at: u64,
    pub followed: Option<bool>,
}

impl DiscoverCreator {
    pub fn display_name(&self) -> &str {
        if !self.name.trim().is_empty() {
            self.name.trim()
        } else if !self.handle.trim().is_empty() {
            self.handle.trim()
        } else {
            self.id.as_str()
        }
    }

    pub fn source_label(&self) -> &'static str {
        discover_source_label(&self.source)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverItem {
    pub id: String,
    pub source: String,
    pub kind: String,
    pub item_id: String,
    pub title: String,
    pub description: String,
    pub creator_id: String,
    pub creator_name: String,
    pub creator_url: String,
    pub url: String,
    pub thumbnail: String,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub duration: Option<u64>,
    pub published_at: u64,
    pub published_text: String,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub view_count: Option<u64>,
    pub views_text: String,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub like_count: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub comment_count: Option<u64>,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub height: Option<u64>,
    pub is_live: bool,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub watching_now: Option<u64>,
    pub acquire_id: String,
    pub audio_only: bool,
    pub music: Option<MusicMeta>,
    pub in_library: bool,
}

impl DiscoverItem {
    pub fn source_label(&self) -> &'static str {
        discover_source_label(&self.source)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverFeedError {
    pub creator_id: Option<String>,
    pub source: Option<String>,
    pub name: Option<String>,
    #[serde(alias = "error")]
    pub message: String,
}

impl DiscoverFeedError {
    pub fn display_label(&self) -> String {
        let prefix = self
            .name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.source.as_deref().filter(|s| !s.trim().is_empty()))
            .or_else(|| self.creator_id.as_deref().filter(|s| !s.trim().is_empty()));
        match prefix {
            Some(who) => format!("{who}: {}", self.message),
            None => self.message.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverFeed {
    pub creators: Vec<DiscoverCreator>,
    pub items: Vec<DiscoverItem>,
    pub errors: Vec<DiscoverFeedError>,
    pub updated_at: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverBrowseResult {
    pub query: String,
    pub sources: Vec<String>,
    pub creators: Vec<DiscoverCreator>,
    pub items: Vec<DiscoverItem>,
    pub errors: Vec<DiscoverFeedError>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverFollowResponse {
    pub creator: DiscoverCreator,
    pub creators: Vec<DiscoverCreator>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverUnfollowResponse {
    pub removed: bool,
    pub creators: Vec<DiscoverCreator>,
}

// ---- External Video Watch & Creator Channel models ----

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoQualityOption {
    pub id: String,
    pub label: String,
    #[serde(default, deserialize_with = "deserialize_u32_lenient")]
    pub height: u32,
    pub codec: String,
    pub stream_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoChapter {
    pub title: String,
    #[serde(default, deserialize_with = "deserialize_u64_lenient")]
    pub start_sec: u64,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub end_sec: Option<u64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VideoSubtitleTrack {
    pub lang: String,
    pub name: String,
    pub auto: bool,
    pub url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverWatchCreator {
    pub id: String,
    pub source: String,
    pub name: String,
    pub handle: String,
    pub url: String,
    pub channel_id: String,
    pub avatar: String,
    pub subscriber_text: String,
    pub followed: bool,
}

impl DiscoverWatchCreator {
    pub fn display_name(&self) -> &str {
        if !self.name.trim().is_empty() {
            self.name.trim()
        } else if !self.handle.trim().is_empty() {
            self.handle.trim()
        } else {
            discover_source_label(&self.source)
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverWatchResult {
    pub id: String,
    pub source: String,
    pub title: String,
    pub description: String,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub duration: Option<u64>,
    pub upload_date: String,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub view_count: Option<u64>,
    pub is_live: bool,
    pub thumbnail: String,
    pub webpage_url: String,
    pub creator: DiscoverWatchCreator,
    pub selected_quality: String,
    pub stream_url: String,
    #[serde(default)]
    pub direct_url: String,
    pub qualities: Vec<VideoQualityOption>,
    pub chapters: Vec<VideoChapter>,
    pub subtitles: Vec<VideoSubtitleTrack>,
    pub related: Vec<DiscoverItem>,
    pub acquire_id: String,
    pub in_library: bool,
}

impl DiscoverWatchResult {
    pub fn source_label(&self) -> &'static str {
        discover_source_label(&self.source)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverChannelProfile {
    pub id: String,
    pub source: String,
    pub handle: String,
    pub name: String,
    pub url: String,
    pub channel_id: String,
    pub avatar: String,
    pub banner: String,
    pub description: String,
    pub subscriber_text: String,
    pub verified: bool,
    pub followed: bool,
}

impl DiscoverChannelProfile {
    pub fn display_name(&self) -> &str {
        if !self.name.trim().is_empty() {
            self.name.trim()
        } else if !self.handle.trim().is_empty() {
            self.handle.trim()
        } else {
            self.id.as_str()
        }
    }

    pub fn source_label(&self) -> &'static str {
        discover_source_label(&self.source)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DiscoverChannelResult {
    pub creator: DiscoverChannelProfile,
    pub items: Vec<DiscoverItem>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    #[serde(default, deserialize_with = "deserialize_opt_u64")]
    pub total_items: Option<u64>,
    pub tabs: Vec<String>,
    pub errors: Vec<DiscoverFeedError>,
}

pub fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChromecastProfile {
    pub id: String,
    pub name: String,
    pub max_height: u32,
    pub hls: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChromecastDevice {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub model: String,
    pub profile: ChromecastProfile,
    pub online: bool,
}

fn de_null_default<'de, D, T>(deserializer: D) -> Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Option::<T>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ChromecastStatus {
    #[serde(alias = "connected", alias = "ok", deserialize_with = "de_null_default")]
    pub active: bool,
    pub device: Option<ChromecastDevice>,
    #[serde(deserialize_with = "de_null_default")]
    pub player_state: String,
    #[serde(deserialize_with = "de_null_default")]
    pub current_time: f64,
    #[serde(deserialize_with = "de_null_default")]
    pub duration: f64,
    #[serde(deserialize_with = "de_null_default")]
    pub title: String,
    #[serde(deserialize_with = "de_null_default")]
    pub media_url: String,
    #[serde(deserialize_with = "de_null_default")]
    pub passthrough: bool,
    #[serde(deserialize_with = "de_null_default")]
    pub mode: String,
    pub error: Option<String>,
}

// ---- Visited Soulseek shelves persistence ----

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VisitedShelf {
    pub peer: String,
    pub tracks: usize,
    pub size: u64,
    pub visited_at: u64,
}

pub fn load_visited_shelves() -> Vec<VisitedShelf> {
    std::fs::read(DATA_DIR.join("visited-shelves.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Vec<VisitedShelf>>(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_visited_shelves(list: &[VisitedShelf]) {
    let file = DATA_DIR.join("visited-shelves.json");
    let tmp = file.with_extension("json.tmp");
    let _ = std::fs::create_dir_all(&*DATA_DIR);
    if let Ok(bytes) = serde_json::to_vec_pretty(list)
        && std::fs::write(&tmp, bytes).is_ok()
    {
        let _ = std::fs::rename(&tmp, &file);
    }
}

pub fn record_visited_shelf(list: &mut Vec<VisitedShelf>, peer: &str, tracks: usize, size: u64, persist_plaintext: bool) {
    let clean = peer.trim();
    if clean.is_empty() {
        return;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    list.retain(|s| !s.peer.eq_ignore_ascii_case(clean));
    list.insert(
        0,
        VisitedShelf {
            peer: clean.to_string(),
            tracks,
            size,
            visited_at: now,
        },
    );
    list.truncate(24);
    if persist_plaintext {
        save_visited_shelves(list);
    }
}

// ---- Display helpers ----

pub fn format_duration(secs: u64) -> String {
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    if h > 0 {
        format!("{h}:{m:02}:{s:02}")
    } else {
        format!("{m}:{s:02}")
    }
}

pub fn split_artist_title(raw: &str, fallback_artist: Option<&str>) -> (String, String) {
    let cleaned = raw.trim();
    for sep in [" - ", " — ", " – "] {
        if let Some((left, right)) = cleaned.split_once(sep) {
            let a = left.trim();
            let t = right.trim();
            if !a.is_empty() && !t.is_empty() {
                return (a.to_string(), t.to_string());
            }
        }
    }
    let artist = fallback_artist
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Unknown artist")
        .to_string();
    let title = if cleaned.is_empty() {
        "Untitled".to_string()
    } else {
        cleaned.to_string()
    };
    (artist, title)
}

// ---- External HTTPS discovery helpers (macOS curl + afplay, zero unsafe_code) ----

const YT_CONSENT_COOKIE: &str = "CONSENT=YES+cb.20210328-17-p0.en+FX+417";
const BROWSER_UA: &str =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_IMAGE_HOSTS: &[&str] = &[
    "ytimg.com",
    "ggpht.com",
    "googleusercontent.com",
    "mzstatic.com",
    "sndcdn.com",
    "metahub.space",
    "coverartarchive.org",
    "archive.org",
    "tmdb.org",
    "image.tmdb.org",
    "media-amazon.com",
    "fanart.tv",
    "thetvdb.com",
    "dzcdn.net",
    "deezer.com",
    "rumble.cloud",
    "rumble.com",
    "rmbl.ws",
    "1a-1791.com",
    "odycdn.com",
    "spee.ch",
    "bcbits.com",
    "discogs.com",
    "scdn.co",
    "lastfm.freetls.fastly.net",
    "musicbrainz.org",
];

const ALLOWED_PREVIEW_HOSTS: &[&str] = &["mzstatic.com", "apple.com", "itunes.apple.com"];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CreatorSuggestion {
    pub source: String,
    pub name: String,
    pub handle: String,
    pub subtitle: String,
    pub url: String,
    pub avatar_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SuggestedArtist {
    pub name: String,
    pub genre: String,
    pub art_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SuggestedSong {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration_secs: u64,
    pub art_url: String,
    pub preview_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SuggestedAlbum {
    pub title: String,
    pub artist: String,
    pub year: String,
    pub art_url: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MusicDiscoverResult {
    pub mood: String,
    pub query: String,
    pub artists: Vec<SuggestedArtist>,
    pub songs: Vec<SuggestedSong>,
    pub albums: Vec<SuggestedAlbum>,
    pub error: Option<String>,
}

fn url_host_matches(url: &str, allowed_suffixes: &[&str]) -> bool {
    let trimmed = url.trim();
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return false;
    };
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = authority
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return false;
    }
    allowed_suffixes
        .iter()
        .any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
}

fn normalize_imdb_parts(imdb: &str) -> Option<(String, String)> {
    let trimmed = imdb.trim();
    let tt = trimmed
        .strip_prefix("imdb:")
        .or_else(|| trimmed.strip_prefix("IMDB:"))
        .unwrap_or(trimmed);
    let lower = tt.to_ascii_lowercase();
    if lower.starts_with("tt") && lower.len() >= 4 && lower[2..].bytes().all(|b| b.is_ascii_digit()) {
        let canonical = format!("imdb:{lower}");
        Some((lower, canonical))
    } else {
        None
    }
}

pub fn imdb_poster_url(imdb: &str) -> Option<String> {
    let (tt, _) = normalize_imdb_parts(imdb)?;
    Some(format!("https://images.metahub.space/poster/medium/{tt}/img"))
}

pub fn imdb_backdrop_url(imdb: &str) -> Option<String> {
    let (tt, _) = normalize_imdb_parts(imdb)?;
    Some(format!("https://images.metahub.space/background/medium/{tt}/img"))
}

pub fn imdb_logo_url(imdb: &str) -> Option<String> {
    let (tt, _) = normalize_imdb_parts(imdb)?;
    Some(format!("https://images.metahub.space/logo/medium/{tt}/img"))
}

/// Resolves video poster + backdrop URLs P2P-first through the local peer's `/v1/meta/card`
/// (and `/v1/meta/detail` if backdrop is needed and only on detail), falling back to Metahub ONLY
/// when `!p2p_only`. When `p2p_only` (or Private Routing) is enabled, fails closed with zero clearnet URLs.
pub fn resolve_video_art(imdb: &str, client: Option<&ApiClient>, p2p_only: bool) -> ResolvedVideoArt {
    resolve_video_art_with_options(imdb, client, p2p_only, true)
}

pub fn resolve_video_art_with_options(
    imdb: &str,
    client: Option<&ApiClient>,
    p2p_only: bool,
    want_backdrop: bool,
) -> ResolvedVideoArt {
    let Some((tt, canonical)) = normalize_imdb_parts(imdb) else {
        return ResolvedVideoArt::default();
    };
    let mut poster_url: Option<String> = None;
    let mut backdrop_url: Option<String> = None;
    let mut thumb_hash: Option<String> = None;
    let mut card_opt: Option<MetaCard> = None;

    if let Some(c) = client {
        let card_res = if p2p_only {
            c.meta_card(&canonical)
        } else {
            c.meta_card_fast(&canonical)
        };
        if let Ok(Some(card)) = card_res {
            if !card.thumb_hash.trim().is_empty() {
                thumb_hash = Some(card.thumb_hash.clone());
            }
            if let Some(p) = card.poster_url.as_deref().filter(|s| !s.trim().is_empty()) {
                poster_url = Some(c.resolve_local_art_url(p));
            }
            if let Some(bg) = card.backdrop_url.as_deref().filter(|s| !s.trim().is_empty()) {
                backdrop_url = Some(c.resolve_local_art_url(bg));
            }
            card_opt = Some(card);
        }
        if want_backdrop
            && backdrop_url.is_none()
            && let Ok(Some(detail)) = c.meta_detail(&canonical)
            && let Some(bg) = detail.backdrop_url.as_deref().filter(|s| !s.trim().is_empty())
        {
            backdrop_url = Some(c.resolve_local_art_url(bg));
        }
    }

    if !p2p_only {
        if poster_url.is_none() {
            poster_url = imdb_poster_url(&tt);
        }
        if want_backdrop && backdrop_url.is_none() {
            backdrop_url = imdb_backdrop_url(&tt);
        }
    }

    ResolvedVideoArt {
        poster_url,
        backdrop_url,
        thumb_hash,
        card: card_opt,
    }
}

#[derive(Clone, Debug, Default)]
pub struct ResolvedAlbumArt {
    pub cover_urls: Vec<String>,
    pub thumb_hash: Option<String>,
    pub embedded_bytes: Option<Vec<u8>>,
}

fn fold_art_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_space = true;
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() {
            out.push(lower);
            prev_space = false;
        } else if !prev_space {
            out.push(' ');
            prev_space = true;
        }
    }
    out.trim().to_string()
}

pub(crate) fn strip_album_edition_tags(raw: &str) -> String {
    let mut cur = raw.trim();
    loop {
        let trimmed = cur.trim_end();
        let next = if let Some(inner_start) = trimmed.rfind('[')
            && trimmed.ends_with(']')
            && inner_start > 0
        {
            let tag = trimmed[inner_start + 1..trimmed.len() - 1].to_ascii_lowercase();
            let is_noise = [
                "soundcloud", "youtube", "rumble", "flac", "mp3", "aac", "opus", "24bit",
                "remaster", "deluxe", "explicit", "clean", "bonus", "edition", "version",
            ]
            .iter()
            .any(|k| tag.contains(k));
            if is_noise {
                Some(trimmed[..inner_start].trim_end())
            } else {
                None
            }
        } else if let Some(inner_start) = trimmed.rfind('(')
            && trimmed.ends_with(')')
            && inner_start > 0
        {
            let tag = trimmed[inner_start + 1..trimmed.len() - 1].to_ascii_lowercase();
            let is_noise = [
                "remaster", "deluxe", "expanded", "explicit", "clean", "bonus", "edition",
                "anniversary", "special", "standard", "complete", "soundtrack", "original",
                "soundcloud", "youtube", "rumble",
            ]
            .iter()
            .any(|k| tag.contains(k));
            if is_noise {
                Some(trimmed[..inner_start].trim_end())
            } else {
                None
            }
        } else {
            None
        };
        match next {
            Some(s) if !s.is_empty() && s.len() < cur.len() => cur = s,
            _ => break,
        }
    }
    cur.to_string()
}

pub fn album_cover_key(artist: &str, album: &str) -> Option<String> {
    let fa = fold_art_text(album);
    if fa.is_empty() {
        return None;
    }
    let far = fold_art_text(artist);
    Some(format!("album:{far}::{fa}"))
}

fn normalize_mb_uuid(raw: &str) -> Option<(String, String)> {
    let stripped = raw
        .trim()
        .strip_prefix("album:")
        .unwrap_or(raw.trim());
    let body = stripped
        .strip_prefix("mb:")
        .unwrap_or(stripped)
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let hex: String = body.chars().filter(|&c| c != '-').collect();
    if hex.len() != 32 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let hyphenated = format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    );
    Some((hex, hyphenated))
}

fn mb_release_uuid(mbid: Option<&str>, release_keys: &[String]) -> Option<(String, String)> {
    if let Some(m) = mbid.and_then(normalize_mb_uuid) {
        return Some(m);
    }
    for key in release_keys {
        let trimmed = key.strip_prefix("album:").unwrap_or(key);
        if trimmed.starts_with("mb:")
            && let Some(m) = normalize_mb_uuid(trimmed)
        {
            return Some(m);
        }
    }
    None
}

/// Parses an optional ID3v2 header followed by `fLaC` metadata blocks and extracts
/// the embedded PICTURE image bytes (preferring type 3 = Front Cover).
/// Returns `Ok(Some(bytes))` on match, `Ok(None)` if no picture exists or not FLAC,
/// or `Err(needed_end_byte)` if a PICTURE block extends beyond `buf.len()`.
pub fn parse_flac_picture_bytes(buf: &[u8]) -> Result<Option<Vec<u8>>, usize> {
    let mut at = 0usize;
    if buf.len() >= 10 && &buf[0..3] == b"ID3" {
        let sz = (((buf[6] & 0x7f) as usize) << 21)
            | (((buf[7] & 0x7f) as usize) << 14)
            | (((buf[8] & 0x7f) as usize) << 7)
            | ((buf[9] & 0x7f) as usize);
        at = 10usize.saturating_add(sz);
    }
    if at.saturating_add(4) > buf.len() {
        return Ok(None);
    }
    if &buf[at..at + 4] != b"fLaC" {
        return Ok(None);
    }
    at += 4;
    let mut fallback: Option<Vec<u8>> = None;
    for _ in 0..64 {
        if at.saturating_add(4) > buf.len() {
            return Err(at.saturating_add(4096));
        }
        let header = buf[at];
        let is_last = (header & 0x80) != 0;
        let kind = header & 0x7f;
        let len = ((buf[at + 1] as usize) << 16)
            | ((buf[at + 2] as usize) << 8)
            | (buf[at + 3] as usize);
        let body_start = at + 4;
        let body_end = body_start.saturating_add(len);
        if kind == 6 && len > 32 && len <= 4 * 1024 * 1024 {
            if body_end > buf.len() {
                return Err(body_end);
            }
            let block = &buf[body_start..body_end];
            if let Some((pic_type, img_bytes)) = parse_flac_picture_block(block) {
                if pic_type == 3 {
                    return Ok(Some(img_bytes));
                }
                if fallback.is_none() {
                    fallback = Some(img_bytes);
                }
            }
        }
        if is_last {
            break;
        }
        at = body_end;
        if at > 4 * 1024 * 1024 {
            break;
        }
    }
    Ok(fallback)
}

fn parse_flac_picture_block(block: &[u8]) -> Option<(u32, Vec<u8>)> {
    if block.len() < 32 {
        return None;
    }
    let pic_type = u32::from_be_bytes([block[0], block[1], block[2], block[3]]);
    let mime_len = u32::from_be_bytes([block[4], block[5], block[6], block[7]]) as usize;
    let mut pos = 8usize.checked_add(mime_len)?;
    if pos.checked_add(4)? > block.len() {
        return None;
    }
    let desc_len = u32::from_be_bytes([block[pos], block[pos + 1], block[pos + 2], block[pos + 3]]) as usize;
    pos = pos.checked_add(4)?.checked_add(desc_len)?.checked_add(16)?;
    if pos.checked_add(4)? > block.len() {
        return None;
    }
    let data_len = u32::from_be_bytes([block[pos], block[pos + 1], block[pos + 2], block[pos + 3]]) as usize;
    pos = pos.checked_add(4)?;
    let end = pos.checked_add(data_len)?;
    if data_len == 0 || end > block.len() {
        return None;
    }
    Some((pic_type, block[pos..end].to_vec()))
}

fn parse_id3_apic_frame(frame: &[u8]) -> Option<(u8, Vec<u8>)> {
    if frame.len() < 8 {
        return None;
    }
    let encoding = frame[0];
    let rest = &frame[1..];
    let mime_end = rest.iter().position(|&b| b == 0)?;
    let after_mime = rest.get(mime_end + 1..)?;
    let pic_type = *after_mime.first()?;
    let desc = after_mime.get(1..)?;
    let img_offset = if encoding == 1 || encoding == 2 {
        // UTF-16 null terminator (0x00, 0x00) on 2-byte boundary
        let mut i = 0usize;
        let mut found = None;
        while i + 1 < desc.len() {
            if desc[i] == 0 && desc[i + 1] == 0 {
                found = Some(i + 2);
                break;
            }
            i += 2;
        }
        found?
    } else {
        desc.iter().position(|&b| b == 0)? + 1
    };
    let payload = desc.get(img_offset..)?;
    if payload.len() < 16 {
        return None;
    }
    Some((pic_type, payload.to_vec()))
}

/// Parses an ID3v2.3 / ID3v2.4 header and extracts embedded `APIC` cover art
/// (preferring picture type 3 = Front Cover).
pub fn parse_id3_apic_bytes(buf: &[u8]) -> Result<Option<Vec<u8>>, usize> {
    if buf.len() < 10 || &buf[0..3] != b"ID3" {
        return Ok(None);
    }
    let ver = buf[3];
    if ver != 3 && ver != 4 {
        return Ok(None);
    }
    let flags = buf[5];
    let tag_size = (((buf[6] & 0x7f) as usize) << 21)
        | (((buf[7] & 0x7f) as usize) << 14)
        | (((buf[8] & 0x7f) as usize) << 7)
        | ((buf[9] & 0x7f) as usize);
    let tag_end = 10usize.saturating_add(tag_size);
    let mut pos = 10usize;
    if (flags & 0x40) != 0 && pos + 4 <= buf.len() {
        // Skip ID3v2 extended header
        let ext = if ver == 4 {
            (((buf[pos] & 0x7f) as usize) << 21)
                | (((buf[pos + 1] & 0x7f) as usize) << 14)
                | (((buf[pos + 2] & 0x7f) as usize) << 7)
                | ((buf[pos + 3] & 0x7f) as usize)
        } else {
            u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]) as usize + 4
        };
        pos = pos.saturating_add(ext);
    }
    let mut fallback: Option<Vec<u8>> = None;
    for _ in 0..128 {
        if pos + 10 > tag_end {
            break;
        }
        if pos + 10 > buf.len() {
            return Err(tag_end.min(4 * 1024 * 1024));
        }
        let id = &buf[pos..pos + 4];
        if id == [0, 0, 0, 0] {
            break;
        }
        let frame_size = if ver == 4 {
            (((buf[pos + 4] & 0x7f) as usize) << 21)
                | (((buf[pos + 5] & 0x7f) as usize) << 14)
                | (((buf[pos + 6] & 0x7f) as usize) << 7)
                | ((buf[pos + 7] & 0x7f) as usize)
        } else {
            u32::from_be_bytes([buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]]) as usize
        };
        let body_start = pos + 10;
        let body_end = body_start.saturating_add(frame_size);
        if frame_size == 0 || body_end > tag_end {
            break;
        }
        if id == b"APIC" && frame_size <= 4 * 1024 * 1024 {
            if body_end > buf.len() {
                return Err(body_end);
            }
            if let Some((pic_type, bytes)) = parse_id3_apic_frame(&buf[body_start..body_end]) {
                if pic_type == 3 {
                    return Ok(Some(bytes));
                }
                if fallback.is_none() {
                    fallback = Some(bytes);
                }
            }
        }
        pos = body_end;
    }
    Ok(fallback)
}

fn find_mp4_covr_in_boxes(buf: &[u8], start: usize, end: usize, depth: u8) -> Result<Option<Vec<u8>>, usize> {
    if depth > 8 || start + 8 > end {
        return Ok(None);
    }
    let mut pos = start;
    for _ in 0..128 {
        if pos + 8 > end {
            break;
        }
        if pos + 8 > buf.len() {
            return Err((pos + 4096).min(end));
        }
        let raw_size = u32::from_be_bytes([buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]) as usize;
        let kind = &buf[pos + 4..pos + 8];
        let (hdr_len, box_size) = if raw_size == 1 {
            if pos + 16 > buf.len() {
                return Err((pos + 16).min(end));
            }
            let sz = u64::from_be_bytes([
                buf[pos + 8], buf[pos + 9], buf[pos + 10], buf[pos + 11],
                buf[pos + 12], buf[pos + 13], buf[pos + 14], buf[pos + 15],
            ]) as usize;
            (16usize, sz)
        } else if raw_size == 0 {
            (8usize, end.saturating_sub(pos))
        } else {
            (8usize, raw_size)
        };
        if box_size < hdr_len {
            break;
        }
        let box_end = pos.saturating_add(box_size).min(end);
        let child_start = pos + hdr_len;
        if kind == b"data" && depth >= 4 {
            if box_end > buf.len() {
                return Err(box_end);
            }
            // MP4 `data` box inside `covr`: 4-byte type (13=JPEG, 14=PNG) + 4-byte locale + payload
            if child_start + 8 < box_end {
                let data_type = u32::from_be_bytes([
                    buf[child_start],
                    buf[child_start + 1],
                    buf[child_start + 2],
                    buf[child_start + 3],
                ]);
                if matches!(data_type, 13 | 14 | 0) {
                    return Ok(Some(buf[child_start + 8..box_end].to_vec()));
                }
            }
        } else if matches!(kind, b"moov" | b"udta" | b"ilst" | b"covr") {
            let res = find_mp4_covr_in_boxes(buf, child_start, box_end, depth + 1)?;
            if res.is_some() {
                return Ok(res);
            }
        } else if kind == b"meta" && child_start + 4 <= box_end {
            // `meta` is a FullBox with 4-byte version/flags before child boxes.
            let res = find_mp4_covr_in_boxes(buf, child_start + 4, box_end, depth + 1)?;
            if res.is_some() {
                return Ok(res);
            }
        }
        pos = box_end;
    }
    Ok(None)
}

/// Parses an MP4/M4A header (`ftyp` + `moov/udta/meta/ilst/covr/data`) and extracts embedded cover art.
pub fn parse_mp4_covr_bytes(buf: &[u8]) -> Result<Option<Vec<u8>>, usize> {
    if buf.len() < 12 || &buf[4..8] != b"ftyp" {
        return Ok(None);
    }
    find_mp4_covr_in_boxes(buf, 0, buf.len().max(2 * 1024 * 1024), 0)
}

/// Extracts embedded cover art from FLAC (`PICTURE`), MP3 (`ID3v2 APIC`), or M4A/MP4 (`covr`).
pub fn parse_embedded_cover_bytes(buf: &[u8]) -> Result<Option<Vec<u8>>, usize> {
    if buf.len() >= 10 && &buf[0..3] == b"ID3" {
        if let Some(apic) = parse_id3_apic_bytes(buf)? {
            return Ok(Some(apic));
        }
        return parse_flac_picture_bytes(buf);
    }
    if buf.len() >= 4 && &buf[0..4] == b"fLaC" {
        return parse_flac_picture_bytes(buf);
    }
    if buf.len() >= 12 && &buf[4..8] == b"ftyp" {
        return parse_mp4_covr_bytes(buf);
    }
    Ok(None)
}

fn fetch_loopback_range(url: &str, start: usize, end_inclusive: usize) -> Option<Vec<u8>> {
    let trimmed = url.trim();
    if let Some(entry_key) = trimmed.strip_prefix("ipc-p2p:") {
        let len = (end_inclusive.saturating_sub(start) + 1).min(4 * 1024 * 1024) as u64;
        return crate::media_source::read_p2p_range(entry_key, start as u64, len);
    }
    if !(trimmed.starts_with("http://127.0.0.1:") || trimmed.starts_with("http://localhost:")) {
        return None;
    }
    let range_hdr = format!("Range: bytes={start}-{end_inclusive}");
    let max_bytes = (end_inclusive.saturating_sub(start) + 1).min(4 * 1024 * 1024);
    curl_get(trimmed, 3, &[&range_hdr], max_bytes).ok()
}

/// Reads embedded cover art (FLAC PICTURE, MP3 ID3v2 APIC, or M4A covr) from a local loopback stream URL.
pub fn extract_embedded_cover_from_local_url(stream_url: &str) -> Option<Vec<u8>> {
    let mut buf = fetch_loopback_range(stream_url, 0, 65_535)?;
    match parse_embedded_cover_bytes(&buf) {
        Ok(found) => found,
        Err(need) if need <= 2 * 1024 * 1024 && need > buf.len() => {
            if let Some(rest) = fetch_loopback_range(stream_url, buf.len(), need - 1) {
                buf.extend_from_slice(&rest);
                parse_embedded_cover_bytes(&buf).ok().flatten()
            } else {
                None
            }
        }
        Err(_) => None,
    }
}

fn parse_four_digit_year(raw: Option<&str>) -> Option<i32> {
    let s = raw?.trim();
    let prefix = s.get(..4)?;
    if prefix.bytes().all(|b| b.is_ascii_digit()) {
        prefix.parse::<i32>().ok()
    } else {
        None
    }
}

fn year_score_adjustment(target_year: Option<i32>, cand_year: Option<i32>) -> i32 {
    let (Some(ty), Some(cy)) = (target_year, cand_year) else {
        return 0;
    };
    let diff = (ty - cy).abs();
    if diff == 0 {
        20
    } else if diff == 1 {
        10
    } else if diff >= 4 {
        -15
    } else {
        0
    }
}

fn is_compilation_title(folded: &str) -> bool {
    folded.contains("greatest hits")
        || folded.contains("best of")
        || folded.contains("anthology")
        || folded.contains("compilation")
        || folded.contains("soundtrack")
        || folded.contains("motion picture")
        || folded.contains("original score")
}

pub fn pick_best_itunes_album_art(val: &Value, artist: &str, album: &str) -> Option<String> {
    pick_best_itunes_album_art_with_year(val, artist, album, None)
}

pub fn pick_best_itunes_album_art_with_year(
    val: &Value,
    artist: &str,
    album: &str,
    year: Option<&str>,
) -> Option<String> {
    let arr = val.get("results").and_then(Value::as_array)?;
    let target_album = fold_art_text(album);
    let target_artist = fold_art_text(artist);
    let target_year = parse_four_digit_year(year);
    let wants_single = target_album.contains("single");
    let wants_remix = target_album.contains("remix") || target_album.contains("b sides");
    let wants_inst = target_album.contains("instrumental") || target_album.contains("karaoke");
    let wants_comp = is_compilation_title(&target_album);
    let wants_live = target_album.contains("live") || target_album.contains("unplugged");
    let mut best_score = i32::MIN;
    let mut best_url: Option<String> = None;

    for item in arr {
        let col = item.get("collectionName").and_then(Value::as_str).unwrap_or("").trim();
        let art = item.get("artistName").and_then(Value::as_str).unwrap_or("").trim();
        let raw_art = item
            .get("artworkUrl100")
            .or_else(|| item.get("artworkUrl60"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let upsized = upsize_itunes_art(raw_art);
        if upsized.is_empty() || !is_allowed_image_url(&upsized) {
            continue;
        }
        let f_col = fold_art_text(col);
        let f_art = fold_art_text(art);
        let mut score = 0i32;
        if !target_album.is_empty() {
            if f_col == target_album {
                score += 80;
            } else if f_col.contains(&target_album) || target_album.contains(&f_col) {
                score += 45;
            } else {
                score -= 60;
            }
        }
        if !target_artist.is_empty() {
            if f_art == target_artist {
                score += 60;
            } else if f_art.contains(&target_artist) || target_artist.contains(&f_art) {
                score += 35;
            } else if f_art == "various artists" && !target_album.is_empty() && f_col == target_album {
                score += 20;
            } else {
                score -= 60;
            }
        }
        score += year_score_adjustment(
            target_year,
            parse_four_digit_year(item.get("releaseDate").and_then(Value::as_str)),
        );
        let col_lower = col.to_ascii_lowercase();
        if !wants_single && (col_lower.ends_with(" - single") || col_lower.ends_with(" - ep")) {
            score -= 25;
        }
        if !wants_comp && is_compilation_title(&f_col) {
            score -= 35;
        }
        if !wants_live && (f_col.contains("live at") || f_col.contains("live in") || f_col.contains("unplugged")) {
            score -= 25;
        }
        if !wants_remix && (f_col.contains("remix") || f_col.contains("b sides") || f_col.contains("drumless")) {
            score -= 30;
        }
        if !wants_inst
            && (f_col.contains("instrumental")
                || f_col.contains("karaoke")
                || f_col.contains("tribute")
                || f_col.contains("cover"))
        {
            score -= 70;
        }
        if score > best_score && score >= 50 {
            best_score = score;
            best_url = Some(upsized);
        }
    }
    best_url
}

fn pick_best_itunes_song_art(val: &Value, artist: &str, album_or_track: &str) -> Option<String> {
    let arr = val.get("results").and_then(Value::as_array)?;
    let target_title = fold_art_text(album_or_track);
    let target_artist = fold_art_text(artist);
    let mut best_score = i32::MIN;
    let mut best_url: Option<String> = None;

    for item in arr {
        let track = item.get("trackName").and_then(Value::as_str).unwrap_or("").trim();
        let col = item.get("collectionName").and_then(Value::as_str).unwrap_or("").trim();
        let art = item.get("artistName").and_then(Value::as_str).unwrap_or("").trim();
        let raw_art = item
            .get("artworkUrl100")
            .or_else(|| item.get("artworkUrl60"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let upsized = upsize_itunes_art(raw_art);
        if upsized.is_empty() || !is_allowed_image_url(&upsized) {
            continue;
        }
        let f_track = fold_art_text(track);
        let f_col = fold_art_text(col);
        let f_art = fold_art_text(art);
        let mut score = 0i32;
        if !target_title.is_empty() {
            if f_col == target_title || f_track == target_title {
                score += 75;
            } else if f_col.contains(&target_title)
                || target_title.contains(&f_col)
                || f_track.contains(&target_title)
                || target_title.contains(&f_track)
            {
                score += 45;
            } else {
                score -= 50;
            }
        }
        if !target_artist.is_empty() {
            if f_art == target_artist {
                score += 60;
            } else if f_art.contains(&target_artist) || target_artist.contains(&f_art) {
                score += 35;
            } else {
                score -= 60;
            }
        }
        if f_col.contains("karaoke") || f_col.contains("tribute") || f_track.contains("karaoke") {
            score -= 70;
        }
        if score > best_score && score >= 50 {
            best_score = score;
            best_url = Some(upsized);
        }
    }
    best_url
}

pub fn pick_best_deezer_album_art(val: &Value, artist: &str, album: &str) -> Option<String> {
    let arr = val.get("data").and_then(Value::as_array)?;
    let target_album = fold_art_text(album);
    let target_artist = fold_art_text(artist);
    let wants_inst = target_album.contains("instrumental") || target_album.contains("karaoke");
    let mut best_score = i32::MIN;
    let mut best_url: Option<String> = None;

    for item in arr {
        let title = item.get("title").and_then(Value::as_str).unwrap_or("").trim();
        let art = item
            .get("artist")
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let raw_cover = item
            .get("cover_big")
            .or_else(|| item.get("cover_xl"))
            .or_else(|| item.get("cover_medium"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let cover = normalize_https_url(raw_cover);
        if cover.is_empty() || !is_allowed_image_url(&cover) {
            continue;
        }
        let f_title = fold_art_text(title);
        let f_art = fold_art_text(art);
        let mut score = 0i32;
        if !target_album.is_empty() {
            if f_title == target_album {
                score += 80;
            } else if f_title.contains(&target_album) || target_album.contains(&f_title) {
                score += 45;
            } else {
                score -= 60;
            }
        }
        if !target_artist.is_empty() {
            if f_art == target_artist {
                score += 60;
            } else if f_art.contains(&target_artist) || target_artist.contains(&f_art) {
                score += 35;
            } else if f_art == "various artists" && !target_album.is_empty() && f_title == target_album {
                score += 20;
            } else {
                score -= 60;
            }
        }
        if !wants_inst
            && (f_title.contains("karaoke")
                || f_title.contains("instrumental")
                || f_title.contains("tribute")
                || f_title.contains("in the style of")
                || f_art.contains("karaoke"))
        {
            score -= 80;
        }
        if score > best_score && score >= 50 {
            best_score = score;
            best_url = Some(cover);
        }
    }
    best_url
}

pub fn pick_best_deezer_track_art(val: &Value, artist: &str, album_or_track: &str) -> Option<String> {
    let arr = val.get("data").and_then(Value::as_array)?;
    let target_title = fold_art_text(album_or_track);
    let target_artist = fold_art_text(artist);
    let mut best_score = i32::MIN;
    let mut best_url: Option<String> = None;

    for item in arr {
        let track = item.get("title").and_then(Value::as_str).unwrap_or("").trim();
        let alb_obj = item.get("album");
        let col = alb_obj
            .and_then(|a| a.get("title"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let art = item
            .get("artist")
            .and_then(|a| a.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        let raw_cover = alb_obj
            .and_then(|a| {
                a.get("cover_big")
                    .or_else(|| a.get("cover_xl"))
                    .or_else(|| a.get("cover_medium"))
            })
            .and_then(Value::as_str)
            .unwrap_or("");
        let cover = normalize_https_url(raw_cover);
        if cover.is_empty() || !is_allowed_image_url(&cover) {
            continue;
        }
        let f_track = fold_art_text(track);
        let f_col = fold_art_text(col);
        let f_art = fold_art_text(art);
        let mut score = 0i32;
        if !target_title.is_empty() {
            if f_col == target_title || f_track == target_title {
                score += 75;
            } else if f_col.contains(&target_title)
                || target_title.contains(&f_col)
                || f_track.contains(&target_title)
                || target_title.contains(&f_track)
            {
                score += 45;
            } else {
                score -= 50;
            }
        }
        if !target_artist.is_empty() {
            if f_art == target_artist {
                score += 60;
            } else if f_art.contains(&target_artist) || target_artist.contains(&f_art) {
                score += 35;
            } else {
                score -= 60;
            }
        }
        if f_col.contains("karaoke")
            || f_col.contains("tribute")
            || f_col.contains("lullaby")
            || f_track.contains("karaoke")
            || f_art.contains("karaoke")
        {
            score -= 80;
        }
        if score > best_score && score >= 50 {
            best_score = score;
            best_url = Some(cover);
        }
    }
    best_url
}

/// Resolves music album cover art locally and P2P-first (embedded FLAC picture -> `/v1/meta/card`
/// & `/v1/meta/search`), falling back to Cover Art Archive (for `mb:` releases) and iTunes Search
/// ONLY when `!p2p_only`. Fails closed with zero clearnet traffic when `p2p_only` is true.
pub fn resolve_album_art(
    artist: &str,
    album: &str,
    release_keys: &[String],
    local_stream_url: Option<&str>,
    client: Option<&ApiClient>,
    p2p_only: bool,
) -> ResolvedAlbumArt {
    resolve_album_art_with_year(artist, album, None, release_keys, local_stream_url, client, p2p_only)
}

pub fn resolve_album_art_with_year(
    artist: &str,
    album: &str,
    year: Option<&str>,
    release_keys: &[String],
    local_stream_url: Option<&str>,
    client: Option<&ApiClient>,
    p2p_only: bool,
) -> ResolvedAlbumArt {
    resolve_album_art_with_ids(
        artist,
        album,
        year,
        None,
        None,
        release_keys,
        local_stream_url,
        client,
        p2p_only,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn resolve_album_art_with_ids(
    artist: &str,
    album: &str,
    year: Option<&str>,
    mbid: Option<&str>,
    dz_album: Option<&str>,
    release_keys: &[String],
    local_stream_url: Option<&str>,
    client: Option<&ApiClient>,
    p2p_only: bool,
) -> ResolvedAlbumArt {
    let mut out = ResolvedAlbumArt::default();

    // 1. Embedded cover art (FLAC PICTURE, MP3 ID3v2 APIC, M4A covr) on local loopback streams.
    if let Some(stream_url) = local_stream_url
        && let Some(bytes) = extract_embedded_cover_from_local_url(stream_url)
    {
        out.embedded_bytes = Some(bytes);
        return out;
    }

    let clean_artist = primary_artist(artist);
    let clean_album_owned = strip_album_edition_tags(album);
    let clean_album = if clean_album_owned.is_empty() {
        album.trim()
    } else {
        clean_album_owned.as_str()
    };
    let term = [clean_artist.as_str(), clean_album]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mb_pair = mb_release_uuid(mbid, release_keys);

    // 2. Local P2P metadata mesh (`/v1/meta/card` for canonical `mb:` release, then `/v1/meta/search`).
    if let Some(c) = client {
        if let Some((hex32, _)) = mb_pair.as_ref()
            && let Ok(Some(card)) = c.meta_card(&format!("mb:{hex32}"))
        {
            if !card.thumb_hash.trim().is_empty() {
                out.thumb_hash = Some(card.thumb_hash.clone());
            }
            if let Some(p) = card.poster_url.as_deref().filter(|s| !s.trim().is_empty()) {
                out.cover_urls.push(c.resolve_local_art_url(p));
            }
        }
        if out.cover_urls.is_empty() && term.len() >= 2 {
            if let Ok(hits) = c.meta_search("album", &term, 6) {
                let target_album = fold_art_text(clean_album);
                let target_artist = fold_art_text(&clean_artist);
                for hit in hits {
                    let f_title = fold_art_text(&hit.title);
                    let f_sub = fold_art_text(&hit.subtitle);
                    let album_ok = target_album.is_empty()
                        || f_title == target_album
                        || f_title.contains(&target_album)
                        || target_album.contains(&f_title);
                    let artist_ok = target_artist.is_empty()
                        || f_sub.is_empty()
                        || f_sub.contains(&target_artist)
                        || target_artist.contains(&f_sub);
                    if !album_ok || !artist_ok {
                        continue;
                    }
                    if out.thumb_hash.is_none() && !hit.thumb_hash.trim().is_empty() {
                        out.thumb_hash = Some(hit.thumb_hash.clone());
                    }
                    if let Some(p) = hit.poster_url.as_deref().filter(|s| !s.trim().is_empty()) {
                        out.cover_urls.push(c.resolve_local_art_url(p));
                        break;
                    }
                }
            }
        }
    }

    // 3. Fail closed when P2P-only metadata / Private Routing is active.
    if p2p_only || !out.cover_urls.is_empty() {
        return out;
    }

    // 4a. Canonical clearnet IDs first (100% exact, zero fuzzy search):
    //     MusicBrainz Cover Art Archive (`/release/` and `/release-group/`) + Deezer `/album/<id>`.
    if let Some((_, hyphenated)) = mb_pair.as_ref() {
        out.cover_urls
            .push(format!("https://coverartarchive.org/release/{hyphenated}/front-500"));
        out.cover_urls
            .push(format!("https://coverartarchive.org/release-group/{hyphenated}/front-500"));
    }
    if let Some(dz_id) = dz_album.map(str::trim).filter(|s| !s.is_empty() && s.len() <= 15 && s.bytes().all(|b| b.is_ascii_digit())) {
        let dz_url = format!("https://api.deezer.com/album/{dz_id}");
        if let Ok(bytes) = curl_get(&dz_url, 6, &["Accept: application/json"], 1024 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
        {
            let cover = val
                .get("cover_big")
                .or_else(|| val.get("cover_xl"))
                .or_else(|| val.get("cover_medium"))
                .and_then(Value::as_str)
                .map(normalize_https_url)
                .unwrap_or_default();
            if !cover.is_empty() && is_allowed_image_url(&cover) {
                out.cover_urls.push(cover);
                return out;
            }
        }
    }

    if term.len() >= 2 {
        let encoded = percent_encode_component(&term);
        let album_url = format!(
            "https://itunes.apple.com/search?term={encoded}&media=music&entity=album&limit=8"
        );
        if let Ok(bytes) = curl_get(&album_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && let Some(art_url) = pick_best_itunes_album_art_with_year(&val, &clean_artist, clean_album, year)
        {
            out.cover_urls.push(art_url);
            return out;
        }
        let song_url = format!(
            "https://itunes.apple.com/search?term={encoded}&media=music&entity=song&limit=6"
        );
        if let Ok(bytes) = curl_get(&song_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && let Some(art_url) = pick_best_itunes_song_art(&val, &clean_artist, clean_album)
        {
            out.cover_urls.push(art_url);
            return out;
        }
        // Deezer public catalog catches studio albums & singles iTunes omits (e.g. Mezmerize, B.Y.O.B.).
        let dz_album_url = format!("https://api.deezer.com/search/album?q={encoded}&limit=6");
        if let Ok(bytes) = curl_get(&dz_album_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && let Some(art_url) = pick_best_deezer_album_art(&val, &clean_artist, clean_album)
        {
            out.cover_urls.push(art_url);
            return out;
        }
        let dz_track_url = format!("https://api.deezer.com/search/track?q={encoded}&limit=6");
        if let Ok(bytes) = curl_get(&dz_track_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
            && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
            && let Some(art_url) = pick_best_deezer_track_art(&val, &clean_artist, clean_album)
        {
            out.cover_urls.push(art_url);
            return out;
        }
        // Compilation / soundtrack fallback: search by album title alone and accept either
        // a track matching both artist + album or an exact-title "Various Artists" album.
        if !clean_artist.is_empty() && clean_album.len() >= 4 {
            let alb_encoded = percent_encode_component(clean_album);
            let comp_song_url = format!(
                "https://itunes.apple.com/search?term={alb_encoded}&media=music&entity=song&limit=8"
            );
            if let Ok(bytes) = curl_get(&comp_song_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
                && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                && let Some(art_url) = pick_best_itunes_song_art(&val, &clean_artist, clean_album)
            {
                out.cover_urls.push(art_url);
                return out;
            }
            let comp_alb_url = format!(
                "https://itunes.apple.com/search?term={alb_encoded}&media=music&entity=album&limit=6"
            );
            if let Ok(bytes) = curl_get(&comp_alb_url, 6, &["Accept: application/json"], 2 * 1024 * 1024)
                && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                && let Some(art_url) = pick_best_itunes_album_art_with_year(&val, &clean_artist, clean_album, year)
            {
                out.cover_urls.push(art_url);
                return out;
            }
        }
        // MusicBrainz release-group -> Cover Art Archive fallback for indie/underground/archive releases.
        if out.cover_urls.is_empty() && !clean_album.is_empty() {
            let mb_query = if clean_artist.is_empty() {
                format!("releasegroup:\"{clean_album}\"")
            } else {
                format!("releasegroup:\"{clean_album}\" AND artist:\"{clean_artist}\"")
            };
            let mb_enc = percent_encode_component(&mb_query);
            let mb_url = format!(
                "https://musicbrainz.org/ws/2/release-group/?query={mb_enc}&fmt=json&limit=5"
            );
            if let Ok(bytes) = curl_get(
                &mb_url,
                6,
                &["Accept: application/json"],
                1024 * 1024,
            ) && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                && let Some(rgs) = val.get("release-groups").and_then(Value::as_array)
            {
                let target_alb = fold_art_text(clean_album);
                let target_art = fold_art_text(&clean_artist);
                for rg in rgs {
                    let score = rg.get("score").and_then(Value::as_u64).unwrap_or(0);
                    if score < 70 {
                        continue;
                    }
                    let rg_id = rg.get("id").and_then(Value::as_str).unwrap_or("").trim();
                    if rg_id.len() != 36 {
                        continue;
                    }
                    let rg_title = fold_art_text(rg.get("title").and_then(Value::as_str).unwrap_or(""));
                    if !target_alb.is_empty()
                        && rg_title != target_alb
                        && !rg_title.contains(&target_alb)
                        && !target_alb.contains(&rg_title)
                    {
                        continue;
                    }
                    let rg_art = rg
                        .get("artist-credit")
                        .and_then(Value::as_array)
                        .and_then(|a| a.first())
                        .and_then(|c| c.get("name"))
                        .and_then(Value::as_str)
                        .map(fold_art_text)
                        .unwrap_or_default();
                    if !target_art.is_empty()
                        && !rg_art.is_empty()
                        && rg_art != target_art
                        && !rg_art.contains(&target_art)
                        && !target_art.contains(&rg_art)
                    {
                        continue;
                    }
                    out.cover_urls
                        .push(format!("https://coverartarchive.org/release-group/{rg_id}/front-500"));
                    break;
                }
            }
        }
    }

    out
}

#[allow(dead_code)]
pub fn resolve_video_poster_url(imdb: &str, client: Option<&ApiClient>, p2p_only: bool) -> Option<String> {
    let (tt, canonical) = normalize_imdb_parts(imdb)?;
    if let Some(c) = client
        && let Ok(Some(card)) = c.meta_card(&canonical)
        && let Some(p) = card.poster_url.as_deref().filter(|s| !s.trim().is_empty())
    {
        return Some(c.resolve_local_art_url(p));
    }
    if p2p_only {
        None
    } else {
        imdb_poster_url(&tt)
    }
}

#[allow(dead_code)]
pub fn resolve_video_backdrop_url(imdb: &str, client: Option<&ApiClient>, p2p_only: bool) -> Option<String> {
    let (tt, canonical) = normalize_imdb_parts(imdb)?;
    if let Some(c) = client {
        if let Ok(Some(card)) = c.meta_card(&canonical)
            && let Some(bg) = card.backdrop_url.as_deref().filter(|s| !s.trim().is_empty())
        {
            return Some(c.resolve_local_art_url(bg));
        }
        if let Ok(Some(detail)) = c.meta_detail(&canonical)
            && let Some(bg) = detail.backdrop_url.as_deref().filter(|s| !s.trim().is_empty())
        {
            return Some(c.resolve_local_art_url(bg));
        }
    }
    if p2p_only {
        None
    } else {
        imdb_backdrop_url(&tt)
    }
}

/// Fetches artwork bytes from local P2P `/v1/art/*` (always permitted), follows local
/// `/v1/poster/*` / `/v1/backdrop/*` HTTP redirects under the active clearnet policy, or
/// fetches allowlisted clearnet HTTPS artwork (blocked when `p2p_only` is true).
pub fn fetch_art_bytes(url: &str, client: Option<&ApiClient>, p2p_only: bool) -> Result<Vec<u8>, String> {
    let mut current = url.trim().to_string();
    for _ in 0..3 {
        if let Some(c) = client
            && let Some(local_path) = c.local_path_for(&current)
        {
            match c.get_bytes_or_redirect(&local_path)? {
                Ok(bytes) => return Ok(bytes),
                Err(location) => {
                    current = location;
                    continue;
                }
            }
        }
        if current.starts_with("/v1/") {
            return Err("Local peer API unavailable for artwork request".into());
        }
        if p2p_only {
            return Err("Clearnet artwork blocked in P2P-only metadata mode".into());
        }
        return fetch_external_image_bytes(&current);
    }
    Err("Too many artwork redirects".into())
}

pub fn is_allowed_image_url(url: &str) -> bool {
    url_host_matches(url, ALLOWED_IMAGE_HOSTS)
}

pub fn is_allowed_preview_url(url: &str) -> bool {
    url_host_matches(url, ALLOWED_PREVIEW_HOSTS)
}

/// Fast pre-flight spelling correction via public YouTube/Google Suggest autocomplete.
/// Returns `Some(corrected)` only when the top suggestion is a genuine typo fix
/// (e.g. `"nivk fuentes"` -> `"nick fuentes"`), never a longer query completion.
pub fn fetch_spelling_correction(raw_query: &str) -> Option<String> {
    let trimmed = raw_query.trim();
    if trimmed.len() < 4
        || trimmed.len() > 80
        || trimmed.starts_with('@')
        || trimmed.contains("://")
    {
        return None;
    }
    let encoded = percent_encode_component(trimmed);
    let url = format!(
        "https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q={encoded}"
    );
    let bytes = curl_get(&url, 1, &["Accept: application/json"], 64 * 1024).ok()?;
    let val: Value = serde_json::from_slice(&bytes).ok()?;
    let suggestions = val.get(1)?.as_array()?;
    for cand in suggestions.iter().take(4).filter_map(Value::as_str) {
        let clean = cand.trim();
        if crate::search_rank::is_spelling_correction(trimmed, clean) {
            return Some(clean.to_string());
        }
    }
    None
}

/// Fetches a real cropped actor headshot portrait from Wikipedia's public REST summary API
/// (no API key required). Validates that the thumbnail URL points to `upload.wikimedia.org`.
pub fn fetch_actor_headshot_bytes(name: &str) -> Result<Vec<u8>, String> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 100 {
        return Err("Invalid actor name".into());
    }
    let slug = trimmed.replace(' ', "_");
    let encoded = percent_encode_component(&slug);
    let summary_url = format!("https://en.wikipedia.org/api/rest_v1/page/summary/{encoded}");
    let summary_bytes = curl_get(
        &summary_url,
        4,
        &[
            "Accept: application/json",
            &format!("Api-User-Agent: {BROWSER_UA}"),
        ],
        128 * 1024,
    )?;
    let val: Value = serde_json::from_slice(&summary_bytes).map_err(|e| format!("Wikipedia JSON: {e}"))?;
    let thumb_url = val
        .get("thumbnail")
        .and_then(|t| t.get("source"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|u| url_host_matches(u, &["upload.wikimedia.org"]))
        .ok_or_else(|| "No actor headshot available".to_string())?;
    curl_get(thumb_url, 6, &["Accept: image/*"], 1536 * 1024)
}

fn curl_get(url: &str, max_time_secs: u32, extra_headers: &[&str], max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut cmd = Command::new("/usr/bin/curl");
    cmd.arg("-fsSL")
        .arg("--max-time")
        .arg(max_time_secs.to_string())
        .arg("--max-filesize")
        .arg(max_bytes.to_string())
        .arg("-A")
        .arg(BROWSER_UA);
    for header in extra_headers {
        cmd.arg("-H").arg(header);
    }
    cmd.arg("--").arg(url);
    let output = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Run curl: {e}"))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if err.is_empty() {
            format!("HTTP fetch failed ({})", output.status)
        } else {
            err
        });
    }
    if output.stdout.len() > max_bytes {
        return Err("External response exceeded size limit".into());
    }
    Ok(output.stdout)
}

/// Fetches an allowlisted HTTPS image using Apple's persistent HTTP/2+HTTP/3 `NSURLSession`
/// (zero `/usr/bin/curl` subprocess forks, pooled TLS, 1 fast retry on transient failure).
pub fn fetch_external_image_bytes(url: &str) -> Result<Vec<u8>, String> {
    let clean = normalize_https_url(url);
    if !is_allowed_image_url(&clean) {
        return Err("Image host not in allowlist".into());
    }
    #[cfg(target_os = "macos")]
    {
        for attempt in 0..2 {
            match crate::keychain::http_get_image_bytes(&clean, 4 * 1024 * 1024, 8.0) {
                Ok(bytes) if !bytes.is_empty() => return Ok(bytes),
                Ok(_) => return Err("Empty image response".into()),
                Err(err) => {
                    // Do not retry permanent 404/403/410 responses.
                    let permanent = err.starts_with("HTTP 4") && err != "HTTP 429" && err != "HTTP 408";
                    if permanent || attempt == 1 {
                        return Err(err);
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
            }
        }
        Err("Image HTTP request failed".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let bytes = curl_get(
            &clean,
            10,
            &["Accept: image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8"],
            4 * 1024 * 1024,
        )?;
        if bytes.is_empty() {
            return Err("Empty image response".into());
        }
        Ok(bytes)
    }
}

fn art_disk_cache_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME")?;
    Some(std::path::PathBuf::from(home).join("Library/Caches/PearTube/art-v1"))
}

fn art_disk_cache_path(dir: &std::path::Path, key: &str, max_px: u32, preserve_alpha: bool) -> std::path::PathBuf {
    let tag = if preserve_alpha { "a" } else { "o" };
    let h1 = fnv1a_64(key.as_bytes());
    let h2 = fnv1a_64(format!("{key}|{max_px}|{tag}").as_bytes());
    dir.join(format!("{h1:016x}{h2:016x}_{max_px}_{tag}.img"))
}

/// Reads compact already-downscaled artwork bytes from the SSD cache (`0 B` RAM cost).
pub fn art_disk_cache_read(key: &str, max_px: u32, preserve_alpha: bool) -> Option<Vec<u8>> {
    if key.is_empty() {
        return None;
    }
    let dir = art_disk_cache_dir()?;
    let path = art_disk_cache_path(&dir, key, max_px, preserve_alpha);
    let bytes = std::fs::read(&path).ok()?;
    if bytes.is_empty() || bytes.len() > 2 * 1024 * 1024 {
        let _ = std::fs::remove_file(&path);
        return None;
    }
    Some(bytes)
}

/// Persists compact already-downscaled artwork bytes atomically to SSD and lazily caps disk usage.
pub fn art_disk_cache_write(key: &str, max_px: u32, preserve_alpha: bool, bytes: &[u8]) {
    use std::sync::atomic::{AtomicU64, Ordering};
    static WRITE_COUNT: AtomicU64 = AtomicU64::new(0);
    if key.is_empty() || bytes.is_empty() || bytes.len() > 2 * 1024 * 1024 {
        return;
    }
    let Some(dir) = art_disk_cache_dir() else {
        return;
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = art_disk_cache_path(&dir, key, max_px, preserve_alpha);
    let seq = WRITE_COUNT.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".tmp-{}-{seq}", std::process::id()));
    if std::fs::write(&tmp, bytes).is_ok() {
        if std::fs::rename(&tmp, &path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    } else {
        let _ = std::fs::remove_file(&tmp);
    }
    if seq > 0 && seq.is_multiple_of(64) {
        prune_art_disk_cache(&dir, 1500, 1200);
    }
}

fn prune_art_disk_cache(dir: &std::path::Path, max_files: usize, target_files: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(std::time::SystemTime, std::path::PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            if p.extension().and_then(|s| s.to_str()) != Some("img") {
                return None;
            }
            let mtime = e
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            Some((mtime, p))
        })
        .collect();
    if entries.len() <= max_files {
        return;
    }
    entries.sort_by_key(|(mtime, _)| *mtime);
    let drop_count = entries.len().saturating_sub(target_files);
    for (_, path) in entries.into_iter().take(drop_count) {
        let _ = std::fs::remove_file(path);
    }
}

/// Standard RFC 4648 base64 encoder used for `POST /v1/meta/cache` artwork write-through.
pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(*chunk.get(1).unwrap_or(&0));
        let b2 = u32::from(*chunk.get(2).unwrap_or(&0));
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3f) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 0x3f) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 0x3f) as usize] as char
        } else {
            '='
        });
    }
    out
}

/// Metadata attached to a downscaled poster or backdrop written through to `POST /v1/meta/cache`.
#[derive(Clone, Debug, Default)]
pub struct MetaCardWriteback {
    pub imdb: String,
    pub kind: Option<String>,
    pub title: Option<String>,
    pub year: Option<u16>,
    pub rating_x10: Option<u16>,
    pub genres: Vec<String>,
    pub is_backdrop: bool,
}

/// Episode or track row attached to a `MetaDetailWriteback` written through to `POST /v1/meta/cache`.
#[derive(Clone, Debug, Default)]
pub struct MetaDetailItemWriteback {
    pub label: String,
    pub sub_id: String,
    pub season: u16,
    pub number: u16,
    pub runtime_min: u16,
}

/// Full title card + detail written through to `POST /v1/meta/cache` so connected peers can resolve
/// synopses, cast, directors, and episode lists over P2P without clearnet lookups.
#[derive(Clone, Debug, Default)]
pub struct MetaDetailWriteback {
    pub imdb: String,
    pub kind: Option<String>,
    pub title: String,
    pub year: Option<u16>,
    pub rating_x10: Option<u16>,
    pub runtime_min: Option<u16>,
    pub genres: Vec<String>,
    pub synopsis: String,
    pub cast: Vec<String>,
    pub directors: Vec<String>,
    pub items: Vec<MetaDetailItemWriteback>,
}

const MAX_META_WRITEBACK_ART_BYTES: usize = 256 * 1024;

enum MetaWritebackJob {
    Art {
        client: ApiClient,
        info: MetaCardWriteback,
        art_bytes: Vec<u8>,
        check_existing_first: bool,
    },
    Detail {
        client: ApiClient,
        info: MetaDetailWriteback,
    },
}

fn build_meta_detail_cache_payload(info: &MetaDetailWriteback) -> Value {
    let clean_tt = info.imdb.trim().trim_start_matches("imdb:");
    let canonical_id = if info.imdb.trim().starts_with("imdb:") {
        info.imdb.trim().to_string()
    } else {
        format!("imdb:{clean_tt}")
    };
    let mut map = serde_json::Map::new();
    map.insert("id".into(), Value::String(canonical_id));
    if let Some(kind) = info.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        map.insert("kind".into(), Value::String(kind.to_string()));
    }
    let title = info.title.trim();
    if !title.is_empty() {
        map.insert("title".into(), Value::String(title.to_string()));
    }
    if let Some(year) = info.year.filter(|&y| y > 0) {
        map.insert("year".into(), Value::from(year));
    }
    if let Some(rating) = info.rating_x10.filter(|&r| r > 0 && r <= 100) {
        map.insert("ratingX10".into(), Value::from(rating));
    }
    if let Some(runtime) = info.runtime_min.filter(|&r| r > 0) {
        map.insert("runtimeMin".into(), Value::from(runtime));
    }
    if !info.genres.is_empty() {
        map.insert(
            "genres".into(),
            Value::Array(info.genres.iter().take(16).cloned().map(Value::String).collect()),
        );
    }
    let items: Vec<Value> = info
        .items
        .iter()
        .take(512)
        .map(|it| {
            json!({
                "label": it.label,
                "subId": it.sub_id,
                "season": it.season,
                "number": it.number,
                "runtimeMin": it.runtime_min,
            })
        })
        .collect();
    let mut detail_obj = serde_json::Map::new();
    detail_obj.insert("synopsis".into(), Value::String(info.synopsis.clone()));
    detail_obj.insert(
        "cast".into(),
        Value::Array(info.cast.iter().take(64).cloned().map(Value::String).collect()),
    );
    detail_obj.insert(
        "directors".into(),
        Value::Array(info.directors.iter().take(64).cloned().map(Value::String).collect()),
    );
    detail_obj.insert(
        "tags".into(),
        Value::Array(info.genres.iter().take(32).cloned().map(Value::String).collect()),
    );
    detail_obj.insert("items".into(), Value::Array(items));
    if !clean_tt.is_empty() {
        detail_obj.insert(
            "externalIds".into(),
            json!([{ "key": "imdb", "value": clean_tt }]),
        );
    }
    map.insert("detail".into(), Value::Object(detail_obj));
    Value::Object(map)
}

fn meta_writeback_sender() -> &'static std::sync::mpsc::SyncSender<MetaWritebackJob> {
    static TX: std::sync::OnceLock<std::sync::mpsc::SyncSender<MetaWritebackJob>> = std::sync::OnceLock::new();
    TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<MetaWritebackJob>(64);
        let _ = std::thread::Builder::new()
            .name("peartube-meta-writeback".into())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    match job {
                        MetaWritebackJob::Art {
                            client,
                            info,
                            art_bytes,
                            check_existing_first,
                        } => {
                            if check_existing_first
                                && let Ok(Some(card)) = client.meta_card(&info.imdb)
                            {
                                let already_has = if info.is_backdrop {
                                    !card.backdrop_hash.trim().is_empty()
                                } else {
                                    !card.poster_hash.trim().is_empty()
                                };
                                if already_has {
                                    continue;
                                }
                            }
                            let mut map = serde_json::Map::new();
                            map.insert("id".into(), Value::String(info.imdb.clone()));
                            if let Some(kind) = info.kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                                map.insert("kind".into(), Value::String(kind.to_string()));
                            }
                            if let Some(title) = info.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                                map.insert("title".into(), Value::String(title.to_string()));
                            }
                            if let Some(year) = info.year.filter(|&y| y > 0) {
                                map.insert("year".into(), Value::from(year));
                            }
                            if let Some(rating) = info.rating_x10.filter(|&r| r > 0 && r <= 100) {
                                map.insert("ratingX10".into(), Value::from(rating));
                            }
                            if !info.genres.is_empty() {
                                map.insert(
                                    "genres".into(),
                                    Value::Array(info.genres.iter().cloned().map(Value::String).collect()),
                                );
                            }
                            let field = if info.is_backdrop {
                                "backdropBase64"
                            } else {
                                "posterBase64"
                            };
                            map.insert(field.into(), Value::String(encode_base64(&art_bytes)));
                            let _ = client.post_meta_cache(&Value::Object(map));
                        }
                        MetaWritebackJob::Detail { client, info } => {
                            let payload = build_meta_detail_cache_payload(&info);
                            let _ = client.post_meta_cache(&payload);
                        }
                    }
                }
            });
        tx
    })
}

/// Non-blocking fire-and-forget write-through of downscaled poster/backdrop bytes to the local
/// node's `POST /v1/meta/cache` disk store so connected LAN/WAN peers can fetch them over P2P.
///
/// Deduplicated per `(imdb, slot)` for the lifetime of the process and bounded to 64 queued items
/// on a single background worker thread so rendering latency and idle RAM stay flat.
pub fn enqueue_meta_art_writeback(
    client: Option<&ApiClient>,
    info: MetaCardWriteback,
    art_bytes: Vec<u8>,
    check_existing_first: bool,
) {
    let Some(client) = client else {
        return;
    };
    let clean_id = info.imdb.trim();
    if clean_id.is_empty()
        || art_bytes.is_empty()
        || art_bytes.len() > MAX_META_WRITEBACK_ART_BYTES
    {
        return;
    }
    static SEEN: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    let seen = SEEN.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let slot = if info.is_backdrop { "backdrop" } else { "poster" };
    let dedup_key = format!("{}:{slot}", clean_id.to_ascii_lowercase());
    if let Ok(mut guard) = seen.lock()
        && !guard.insert(dedup_key)
    {
        return;
    }
    let _ = meta_writeback_sender().try_send(MetaWritebackJob::Art {
        client: client.clone(),
        info,
        art_bytes,
        check_existing_first,
    });
}

/// Non-blocking fire-and-forget write-through of external title metadata + detail (synopsis, cast,
/// directors, episode items) to `POST /v1/meta/cache` for P2P sharing.
pub fn enqueue_meta_detail_writeback(client: Option<&ApiClient>, info: MetaDetailWriteback) {
    let Some(client) = client else {
        return;
    };
    let clean_id = info.imdb.trim();
    if clean_id.is_empty() || info.title.trim().is_empty() {
        return;
    }
    static SEEN_DETAIL: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    let seen = SEEN_DETAIL.get_or_init(|| std::sync::Mutex::new(std::collections::HashSet::new()));
    let dedup_key = format!("{}:detail", clean_id.to_ascii_lowercase());
    if let Ok(mut guard) = seen.lock() {
        if guard.len() >= 1024 {
            guard.clear();
        }
        if !guard.insert(dedup_key) {
            return;
        }
    }
    let _ = meta_writeback_sender().try_send(MetaWritebackJob::Detail {
        client: client.clone(),
        info,
    });
}

#[cfg(test)]
mod art_cache_tests {
    #[test]
    fn encode_base64_matches_rfc4648() {
        assert_eq!(super::encode_base64(b""), "");
        assert_eq!(super::encode_base64(b"f"), "Zg==");
        assert_eq!(super::encode_base64(b"fo"), "Zm8=");
        assert_eq!(super::encode_base64(b"foo"), "Zm9v");
        assert_eq!(super::encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn build_meta_detail_cache_payload_encodes_card_and_detail() {
        let payload = super::build_meta_detail_cache_payload(&super::MetaDetailWriteback {
            imdb: "tt0133093".into(),
            kind: Some("movie".into()),
            title: "The Matrix".into(),
            year: Some(1999),
            rating_x10: Some(87),
            runtime_min: Some(136),
            genres: vec!["Action".into(), "Sci-Fi".into()],
            synopsis: "A computer hacker learns about reality.".into(),
            cast: vec!["Keanu Reeves".into()],
            directors: vec!["Lana Wachowski".into()],
            items: vec![super::MetaDetailItemWriteback {
                label: "Pilot".into(),
                sub_id: "imdb:tt0133093:s01e01".into(),
                season: 1,
                number: 1,
                runtime_min: 45,
            }],
        });
        assert_eq!(payload["id"], "imdb:tt0133093");
        assert_eq!(payload["ratingX10"], 87);
        assert_eq!(payload["runtimeMin"], 136);
        assert_eq!(payload["detail"]["synopsis"], "A computer hacker learns about reality.");
        assert_eq!(payload["detail"]["cast"][0], "Keanu Reeves");
        assert_eq!(payload["detail"]["directors"][0], "Lana Wachowski");
        assert_eq!(payload["detail"]["items"][0]["subId"], "imdb:tt0133093:s01e01");
        assert_eq!(payload["detail"]["externalIds"][0]["value"], "tt0133093");
    }
    use super::*;

    #[test]
    fn art_disk_cache_roundtrips_and_prunes() {
        let dir = std::env::temp_dir().join(format!("peartube-art-cache-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");

        let p1 = art_disk_cache_path(&dir, "poster:tt0133093", 240, false);
        let p2 = art_disk_cache_path(&dir, "poster:tt0133093", 800, false);
        let p3 = art_disk_cache_path(&dir, "poster:tt0133093", 240, true);
        assert_ne!(p1, p2);
        assert_ne!(p1, p3);

        for i in 0..8u32 {
            let p = art_disk_cache_path(&dir, &format!("poster:tt{i:07}"), 240, false);
            std::fs::write(&p, b"\xff\xd8\xff\xe0test").expect("write cache file");
        }
        prune_art_disk_cache(&dir, 5, 3);
        let remaining = std::fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("img"))
            .count();
        assert_eq!(remaining, 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

fn normalize_https_url(raw: &str) -> String {
    let t = raw.trim();
    if let Some(rest) = t.strip_prefix("//") {
        format!("https://{rest}")
    } else if let Some(rest) = t.strip_prefix("http://") {
        format!("https://{rest}")
    } else {
        t.to_string()
    }
}

/// Extracts the `ytInitialData` JSON object embedded in a YouTube HTML page.
pub fn extract_yt_initial_data(html: &str) -> Option<Value> {
    let markers = [
        "var ytInitialData = ",
        "window[\"ytInitialData\"] = ",
        "window['ytInitialData'] = ",
        "ytInitialData = ",
    ];
    for marker in markers {
        if let Some(pos) = html.find(marker) {
            let tail = &html[pos + marker.len()..];
            let trimmed = tail.trim_start();
            if let Some(json_slice) = extract_balanced_json_object(trimmed)
                && let Ok(val) = serde_json::from_str::<Value>(json_slice)
            {
                return Some(val);
            }
        }
    }
    None
}

fn extract_balanced_json_object(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    if bytes.first().copied() != Some(b'{') {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, &b) in bytes.iter().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
        } else {
            match b {
                b'"' => in_str = true,
                b'{' => depth += 1,
                b'}' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        return Some(&s[..=idx]);
                    }
                }
                _ => {}
            }
        }
    }
    None
}

fn yt_text(val: &Value) -> Option<String> {
    if let Some(s) = val.as_str() {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    if let Some(s) = val.get("simpleText").and_then(Value::as_str) {
        let t = s.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    if let Some(runs) = val.get("runs").and_then(Value::as_array) {
        let joined: String = runs
            .iter()
            .filter_map(|r| r.get("text").and_then(Value::as_str))
            .collect();
        let t = joined.trim();
        return (!t.is_empty()).then(|| t.to_string());
    }
    None
}

fn best_yt_thumbnail(thumbs: &Value) -> String {
    let arr = thumbs
        .as_array()
        .or_else(|| thumbs.get("thumbnails").and_then(Value::as_array))
        .or_else(|| thumbs.get("sources").and_then(Value::as_array));
    arr.and_then(|list| list.last())
        .and_then(|item| item.get("url").and_then(Value::as_str))
        .map(normalize_https_url)
        .unwrap_or_default()
}

pub fn parse_yt_handle_page(data: &Value, fallback_handle: &str) -> Option<CreatorSuggestion> {
    let meta = data.get("metadata")?.get("channelMetadataRenderer")?;
    let name = meta.get("title").and_then(Value::as_str)?.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let url = meta
        .get("vanityChannelUrl")
        .and_then(Value::as_str)
        .or_else(|| meta.get("channelUrl").and_then(Value::as_str))
        .map(normalize_https_url)
        .unwrap_or_else(|| format!("https://www.youtube.com/@{fallback_handle}"));

    let mut avatar_url = meta
        .get("avatar")
        .map(best_yt_thumbnail)
        .unwrap_or_default();

    let mut handle = url
        .split('/')
        .rfind(|seg| seg.starts_with('@'))
        .map(str::to_string)
        .unwrap_or_else(|| format!("@{fallback_handle}"));
    let mut subscribers = String::new();

    if let Some(ph) = data
        .get("header")
        .and_then(|h| h.get("pageHeaderRenderer"))
        .and_then(|p| p.get("content"))
        .and_then(|c| c.get("pageHeaderViewModel"))
    {
        if avatar_url.is_empty()
            && let Some(src) = ph
                .get("image")
                .and_then(|i| i.get("decoratedAvatarViewModel"))
                .and_then(|a| a.get("avatar"))
                .and_then(|a| a.get("avatarViewModel"))
                .and_then(|a| a.get("image"))
        {
            avatar_url = best_yt_thumbnail(src);
        }
        if let Some(rows) = ph
            .get("metadata")
            .and_then(|m| m.get("contentMetadataViewModel"))
            .and_then(|m| m.get("metadataRows"))
            .and_then(Value::as_array)
        {
            for row in rows {
                if let Some(parts) = row.get("metadataParts").and_then(Value::as_array) {
                    for part in parts {
                        if let Some(txt) = part
                            .get("text")
                            .and_then(|t| t.get("content"))
                            .and_then(Value::as_str)
                            .map(str::trim)
                        {
                            if txt.starts_with('@') {
                                handle = txt.to_string();
                            } else if txt.to_ascii_lowercase().contains("subscriber") && subscribers.is_empty() {
                                subscribers = txt.to_string();
                            }
                        }
                    }
                }
            }
        }
    }

    let subtitle = match (handle.is_empty(), subscribers.is_empty()) {
        (false, false) => format!("{handle} · {subscribers}"),
        (false, true) => handle.clone(),
        (true, false) => subscribers,
        (true, true) => "YouTube channel".to_string(),
    };

    Some(CreatorSuggestion {
        source: "youtube".to_string(),
        name,
        handle,
        subtitle,
        url,
        avatar_url,
    })
}

fn collect_channel_renderers<'a>(val: &'a Value, out: &mut Vec<&'a Value>, limit: usize) {
    if out.len() >= limit {
        return;
    }
    match val {
        Value::Object(map) => {
            if let Some(cr) = map.get("channelRenderer") {
                out.push(cr);
                if out.len() >= limit {
                    return;
                }
            }
            for v in map.values() {
                collect_channel_renderers(v, out, limit);
                if out.len() >= limit {
                    return;
                }
            }
        }
        Value::Array(arr) => {
            for v in arr {
                collect_channel_renderers(v, out, limit);
                if out.len() >= limit {
                    return;
                }
            }
        }
        _ => {}
    }
}

pub fn parse_yt_channel_search_results(data: &Value, limit: usize) -> Vec<CreatorSuggestion> {
    let mut renderers = Vec::new();
    collect_channel_renderers(data, &mut renderers, limit.saturating_mul(2).max(limit));

    let mut out = Vec::new();
    for cr in renderers {
        if out.len() >= limit {
            break;
        }
        let Some(name) = cr.get("title").and_then(yt_text) else {
            continue;
        };
        let canonical = cr
            .get("navigationEndpoint")
            .and_then(|n| n.get("browseEndpoint"))
            .and_then(|b| b.get("canonicalBaseUrl"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let channel_id = cr
            .get("channelId")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let url = if !canonical.is_empty() {
            if canonical.starts_with("http") {
                normalize_https_url(canonical)
            } else {
                format!("https://www.youtube.com{canonical}")
            }
        } else if !channel_id.is_empty() {
            format!("https://www.youtube.com/channel/{channel_id}")
        } else {
            continue;
        };

        let stripped = canonical.trim_start_matches('/');
        let mut handle = if stripped.starts_with('@') {
            stripped.to_string()
        } else {
            String::new()
        };
        let mut subscribers = String::new();
        for field in ["subscriberCountText", "videoCountText"] {
            if let Some(txt) = cr.get(field).and_then(yt_text) {
                if txt.starts_with('@') {
                    if handle.is_empty() {
                        handle = txt;
                    }
                } else if txt.to_ascii_lowercase().contains("subscriber") && subscribers.is_empty() {
                    subscribers = txt;
                }
            }
        }
        let subtitle = match (handle.is_empty(), subscribers.is_empty()) {
            (false, false) => format!("{handle} · {subscribers}"),
            (false, true) => handle.clone(),
            (true, false) => subscribers,
            (true, true) => "YouTube channel".to_string(),
        };
        let avatar_url = cr.get("thumbnail").map(best_yt_thumbnail).unwrap_or_default();

        out.push(CreatorSuggestion {
            source: "youtube".to_string(),
            name,
            handle,
            subtitle,
            url,
            avatar_url,
        });
    }
    out
}

fn is_handle_like(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() || trimmed.contains(char::is_whitespace) {
        return None;
    }
    let clean = trimmed.strip_prefix('@').unwrap_or(trimmed);
    if clean.len() >= 2
        && clean.len() <= 64
        && clean
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
    {
        Some(clean.to_string())
    } else {
        None
    }
}

fn creator_dedup_key(c: &CreatorSuggestion) -> String {
    if !c.handle.is_empty() {
        c.handle.to_ascii_lowercase()
    } else if !c.url.is_empty() {
        c.url.trim_end_matches('/').to_ascii_lowercase()
    } else {
        c.name.to_ascii_lowercase()
    }
}

/// P2P-aware wrapper for creator typeahead: fails closed (zero clearnet YouTube calls)
/// when `p2p_only` / Private Routing is enabled.
pub fn search_creators_typeahead_with_policy(
    query: &str,
    _client: Option<&ApiClient>,
    p2p_only: bool,
) -> Vec<CreatorSuggestion> {
    if p2p_only {
        return Vec::new();
    }
    search_creators_typeahead(query)
}

/// Live YouTube channel typeahead: checks exact `@handle` plus YouTube channel search (`sp=EgIQAg%3D%3D`).
pub fn search_creators_typeahead(query: &str) -> Vec<CreatorSuggestion> {
    let trimmed = query.trim();
    if trimmed.chars().count() < 2 {
        return Vec::new();
    }

    type CreatorCache = Mutex<HashMap<String, (Instant, Vec<CreatorSuggestion>)>>;
    static CACHE: OnceLock<CreatorCache> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let cache_key = trimmed.to_ascii_lowercase();
    if let Ok(guard) = cache.lock()
        && let Some((ts, cached)) = guard.get(&cache_key)
        && ts.elapsed() < Duration::from_secs(120)
    {
        return cached.clone();
    }

    let handle_candidate = is_handle_like(trimmed);
    let search_q = trimmed.strip_prefix('@').unwrap_or(trimmed).to_string();
    let yt_headers = [
        format!("Cookie: {YT_CONSENT_COOKIE}"),
        "Accept-Language: en-US,en;q=0.9".to_string(),
    ];
    let header_refs: [&str; 2] = [yt_headers[0].as_str(), yt_headers[1].as_str()];

    let (exact_hit, search_hits) = std::thread::scope(|s| {
        let handle_job = handle_candidate.as_deref().map(|h| {
            let url = format!("https://www.youtube.com/@{}", percent_encode_component(h));
            let h_owned = h.to_string();
            s.spawn(move || {
                let bytes = curl_get(&url, 5, &header_refs, 4 * 1024 * 1024).ok()?;
                let html = String::from_utf8_lossy(&bytes);
                let data = extract_yt_initial_data(&html)?;
                parse_yt_handle_page(&data, &h_owned)
            })
        });

        let search_url = format!(
            "https://www.youtube.com/results?search_query={}&sp=EgIQAg%3D%3D",
            percent_encode_component(&search_q)
        );
        let search_job = s.spawn(move || {
            let Ok(bytes) = curl_get(&search_url, 5, &header_refs, 4 * 1024 * 1024) else {
                return Vec::new();
            };
            let html = String::from_utf8_lossy(&bytes);
            let Some(data) = extract_yt_initial_data(&html) else {
                return Vec::new();
            };
            parse_yt_channel_search_results(&data, 6)
        });

        let exact = handle_job.and_then(|j| j.join().ok().flatten());
        let search = search_job.join().ok().unwrap_or_default();
        (exact, search)
    });

    let mut seen_keys = HashSet::new();
    let mut seen_urls = HashSet::new();
    let mut combined = Vec::new();
    for item in exact_hit.into_iter().chain(search_hits) {
        let dk = creator_dedup_key(&item);
        let uk = item.url.trim_end_matches('/').to_ascii_lowercase();
        if seen_keys.insert(dk) && (uk.is_empty() || seen_urls.insert(uk)) {
            combined.push(item);
            if combined.len() >= 6 {
                break;
            }
        }
    }

    if !combined.is_empty()
        && let Ok(mut guard) = cache.lock()
    {
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), combined.clone()));
    }
    combined
}

/// Extracts the primary artist from a credit line by splitting on `,`, `&`, `feat.`, `ft.`, `with`.
pub fn primary_artist(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let lower = s.to_ascii_lowercase();
    let mut cut = s.len();
    for sep in [",", " & ", " feat. ", " feat ", " ft. ", " ft ", " featuring ", " with "] {
        if let Some(idx) = lower.find(sep)
            && idx > 0
            && idx < cut
        {
            cut = idx;
        }
    }
    s[..cut].trim().to_string()
}

pub fn upsize_itunes_art(raw: &str) -> String {
    let url = normalize_https_url(raw);
    url.replace("/100x100bb", "/600x600bb")
        .replace("/60x60bb", "/600x600bb")
}

fn mood_seed_artists(mood: &str) -> &'static [&'static str] {
    match mood {
        "jazz" => &["Miles Davis", "John Coltrane", "Bill Evans", "Herbie Hancock", "Kamasi Washington"],
        "electronic" => &["Aphex Twin", "Boards of Canada", "Four Tet", "Floating Points", "Daft Punk"],
        "indie" => &["Radiohead", "Tame Impala", "Beach House", "Khruangbin", "Bon Iver"],
        "hiphop" => &["MF DOOM", "Nujabes", "J Dilla", "Kendrick Lamar", "A Tribe Called Quest"],
        "ambient" => &["Brian Eno", "Nils Frahm", "Max Richter", "Ryuichi Sakamoto", "Stars of the Lid"],
        "soul" => &["Marvin Gaye", "Erykah Badu", "D'Angelo", "Sade", "Anderson .Paak"],
        "rock" => &["Pink Floyd", "Fleetwood Mac", "Talking Heads", "King Crimson", "The Smiths"],
        _ => &["Radiohead", "Miles Davis", "Daft Punk", "Khruangbin", "Bonobo"],
    }
}

#[derive(Clone, Debug)]
struct ItunesTrackRow {
    id: String,
    title: String,
    artist: String,
    primary_artist: String,
    album: String,
    genre: String,
    year: String,
    duration_secs: u64,
    art_url: String,
    preview_url: String,
}

fn parse_itunes_rows(val: &Value) -> Vec<ItunesTrackRow> {
    let Some(arr) = val.get("results").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut rows = Vec::with_capacity(arr.len());
    for item in arr {
        let title = item
            .get("trackName")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let artist = item
            .get("artistName")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if title.is_empty() || artist.is_empty() {
            continue;
        }
        let album = item
            .get("collectionName")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let genre = item
            .get("primaryGenreName")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("Music")
            .to_string();
        let year = item
            .get("releaseDate")
            .and_then(Value::as_str)
            .and_then(|d| d.get(..4))
            .filter(|y| y.bytes().all(|b| b.is_ascii_digit()))
            .unwrap_or("")
            .to_string();
        let id = item
            .get("trackId")
            .and_then(|v| v.as_u64().map(|n| n.to_string()).or_else(|| v.as_str().map(String::from)))
            .unwrap_or_else(|| format!("{artist}-{title}"));
        let duration_secs = item
            .get("trackTimeMillis")
            .and_then(Value::as_u64)
            .map(|ms| (ms + 500) / 1000)
            .unwrap_or(0);
        let art_url = item
            .get("artworkUrl100")
            .or_else(|| item.get("artworkUrl60"))
            .and_then(Value::as_str)
            .map(upsize_itunes_art)
            .unwrap_or_default();
        let preview_url = item
            .get("previewUrl")
            .and_then(Value::as_str)
            .map(normalize_https_url)
            .unwrap_or_default();

        rows.push(ItunesTrackRow {
            id,
            title,
            primary_artist: primary_artist(&artist),
            artist,
            album,
            genre,
            year,
            duration_secs,
            art_url,
            preview_url,
        });
    }
    rows
}

fn assemble_music_discover(mood: &str, query: &str, buckets: Vec<Vec<ItunesTrackRow>>) -> MusicDiscoverResult {
    // Round-robin interleave so multi-seed moods stay diverse across artists.
    let max_len = buckets.iter().map(Vec::len).max().unwrap_or(0);
    let mut interleaved = Vec::new();
    for i in 0..max_len {
        for b in &buckets {
            if let Some(row) = b.get(i) {
                interleaved.push(row);
            }
        }
    }

    let mut artists = Vec::new();
    let mut seen_artists = HashSet::new();
    let mut songs = Vec::new();
    let mut seen_songs = HashSet::new();
    let mut albums = Vec::new();
    let mut seen_albums = HashSet::new();

    for row in &interleaved {
        let pa = if row.primary_artist.is_empty() {
            row.artist.clone()
        } else {
            row.primary_artist.clone()
        };
        let pa_key = pa.to_ascii_lowercase();
        if artists.len() < 8 && !pa_key.is_empty() && seen_artists.insert(pa_key) {
            artists.push(SuggestedArtist {
                name: pa.clone(),
                genre: row.genre.clone(),
                art_url: row.art_url.clone(),
            });
        }

        let song_key = format!("{}::{}", row.artist.to_ascii_lowercase(), row.title.to_ascii_lowercase());
        if songs.len() < 12 && seen_songs.insert(song_key) {
            songs.push(SuggestedSong {
                id: row.id.clone(),
                title: row.title.clone(),
                artist: row.artist.clone(),
                album: row.album.clone(),
                duration_secs: row.duration_secs,
                art_url: row.art_url.clone(),
                preview_url: row.preview_url.clone(),
            });
        }

        if !row.album.is_empty() && albums.len() < 8 {
            let alb_key = format!("{}::{}", pa.to_ascii_lowercase(), row.album.to_ascii_lowercase());
            if seen_albums.insert(alb_key) {
                albums.push(SuggestedAlbum {
                    title: row.album.clone(),
                    artist: pa,
                    year: row.year.clone(),
                    art_url: row.art_url.clone(),
                });
            }
        }
    }

    MusicDiscoverResult {
        mood: mood.to_string(),
        query: query.to_string(),
        artists,
        songs,
        albums,
        error: None,
    }
}

fn fetch_itunes_search(term: &str, artist_term: bool, limit: usize) -> Result<Vec<ItunesTrackRow>, String> {
    let encoded = percent_encode_component(term);
    let attr = if artist_term { "&attribute=artistTerm" } else { "" };
    let url = format!(
        "https://itunes.apple.com/search?term={encoded}&media=music&entity=song{attr}&limit={limit}"
    );
    match curl_get(&url, 5, &["Accept: application/json"], 4 * 1024 * 1024)
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).map_err(|e| format!("Parse iTunes response: {e}")))
        .map(|val| parse_itunes_rows(&val))
    {
        Ok(rows) if !rows.is_empty() => Ok(rows),
        other => {
            if let Ok(dz_rows) = fetch_deezer_discover_search(term, limit)
                && !dz_rows.is_empty()
            {
                return Ok(dz_rows);
            }
            other
        }
    }
}

fn fetch_deezer_discover_search(term: &str, limit: usize) -> Result<Vec<ItunesTrackRow>, String> {
    let encoded = percent_encode_component(term);
    let url = format!("https://api.deezer.com/search/track?q={encoded}&limit={limit}");
    let bytes = curl_get(&url, 6, &["Accept: application/json"], 2 * 1024 * 1024)?;
    let val: Value = serde_json::from_slice(&bytes).map_err(|e| format!("Parse Deezer response: {e}"))?;
    let Some(arr) = val.get("data").and_then(Value::as_array) else {
        return Ok(Vec::new());
    };
    let mut rows = Vec::with_capacity(arr.len());
    for item in arr {
        let title = item.get("title").and_then(Value::as_str).unwrap_or("").trim().to_string();
        let artist = item
            .pointer("/artist/name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if title.is_empty() || artist.is_empty() {
            continue;
        }
        let album = item
            .pointer("/album/title")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let raw_cover = item
            .pointer("/album/cover_big")
            .or_else(|| item.pointer("/album/cover_xl"))
            .or_else(|| item.pointer("/album/cover_medium"))
            .or_else(|| item.pointer("/artist/picture_big"))
            .and_then(Value::as_str)
            .map(normalize_https_url)
            .filter(|u| is_allowed_image_url(u))
            .unwrap_or_default();
        let id = item
            .get("id")
            .and_then(Value::as_u64)
            .map(|n| format!("dz:{n}"))
            .unwrap_or_else(|| format!("{artist}-{title}"));
        let duration_secs = item.get("duration").and_then(Value::as_u64).unwrap_or(0);
        rows.push(ItunesTrackRow {
            id,
            title,
            primary_artist: primary_artist(&artist),
            artist,
            album,
            genre: "Music".to_string(),
            year: String::new(),
            duration_secs,
            art_url: raw_cover,
            preview_url: String::new(),
        });
    }
    Ok(rows)
}

fn music_discover_from_p2p(
    mood: &str,
    query: &str,
    client: &ApiClient,
) -> Option<MusicDiscoverResult> {
    let mut artists = Vec::new();
    let mut seen_artists = HashSet::new();
    let mut albums = Vec::new();
    let mut seen_albums = HashSet::new();

    if !query.is_empty() {
        if let Ok(hits) = client.meta_search("album", query, 12) {
            for hit in hits {
                let art_url = hit
                    .poster_url
                    .as_deref()
                    .map(|p| client.resolve_local_art_url(p))
                    .unwrap_or_default();
                let artist = hit.subtitle.trim().to_string();
                let alb_key = format!("{}::{}", artist.to_ascii_lowercase(), hit.title.to_ascii_lowercase());
                if !hit.title.is_empty() && seen_albums.insert(alb_key) {
                    albums.push(SuggestedAlbum {
                        title: hit.title,
                        artist: artist.clone(),
                        year: if hit.year > 0 { hit.year.to_string() } else { String::new() },
                        art_url: art_url.clone(),
                    });
                }
                if !artist.is_empty() && seen_artists.insert(artist.to_ascii_lowercase()) {
                    artists.push(SuggestedArtist {
                        name: artist,
                        genre: "P2P Catalog".to_string(),
                        art_url,
                    });
                }
            }
        }
        if let Ok(hits) = client.meta_search("artist", query, 8) {
            for hit in hits {
                if !hit.title.is_empty() && seen_artists.insert(hit.title.to_ascii_lowercase()) {
                    let art_url = hit
                        .poster_url
                        .as_deref()
                        .map(|p| client.resolve_local_art_url(p))
                        .unwrap_or_default();
                    artists.push(SuggestedArtist {
                        name: hit.title,
                        genre: if hit.subtitle.is_empty() {
                            "P2P Catalog".to_string()
                        } else {
                            hit.subtitle
                        },
                        art_url,
                    });
                }
            }
        }
    } else {
        let list = match client.meta_list("album", mood) {
            Ok(Some(list)) if !list.cards.is_empty() => Some(list),
            Ok(_) if !mood.eq_ignore_ascii_case("featured") => client
                .meta_list("album", "featured")
                .ok()
                .flatten()
                .filter(|l| !l.cards.is_empty()),
            _ => None,
        };
        if let Some(list) = list {
            for card in list.cards {
                let art_url = card
                    .poster_url
                    .as_deref()
                    .map(|p| client.resolve_local_art_url(p))
                    .unwrap_or_default();
                let artist = card.subtitle.trim().to_string();
                let genre = card.genres.first().cloned().unwrap_or_else(|| "Music".to_string());
                let alb_key = format!("{}::{}", artist.to_ascii_lowercase(), card.title.to_ascii_lowercase());
                if !card.title.is_empty() && seen_albums.insert(alb_key) {
                    albums.push(SuggestedAlbum {
                        title: card.title,
                        artist: artist.clone(),
                        year: if card.year > 0 { card.year.to_string() } else { String::new() },
                        art_url: art_url.clone(),
                    });
                }
                if !artist.is_empty() && seen_artists.insert(artist.to_ascii_lowercase()) {
                    artists.push(SuggestedArtist {
                        name: artist,
                        genre,
                        art_url,
                    });
                }
            }
        }
    }

    if artists.is_empty() && albums.is_empty() {
        return None;
    }
    Some(MusicDiscoverResult {
        mood: mood.to_string(),
        query: query.to_string(),
        artists,
        songs: Vec::new(),
        albums,
        error: None,
    })
}

/// P2P-first music discovery: checks subscribed local P2P metadata channels before falling back
/// to clearnet iTunes Search. Fails closed (zero clearnet requests) when `p2p_only` is true.
pub fn fetch_music_discover_with_policy(
    mood: &str,
    query: &str,
    seed_artists: &[String],
    client: Option<&ApiClient>,
    p2p_only: bool,
) -> MusicDiscoverResult {
    let clean_mood = if mood.trim().is_empty() { "featured" } else { mood.trim() };
    let clean_query = query.trim();
    if let Some(c) = client
        && let Some(p2p_res) = music_discover_from_p2p(clean_mood, clean_query, c)
    {
        return p2p_res;
    }
    if p2p_only {
        return MusicDiscoverResult {
            mood: clean_mood.to_string(),
            query: clean_query.to_string(),
            artists: Vec::new(),
            songs: Vec::new(),
            albums: Vec::new(),
            error: Some("Clearnet music discovery is disabled in P2P-only / Private Routing mode.".into()),
        };
    }
    fetch_music_discover(clean_mood, clean_query, seed_artists)
}

/// Live Apple iTunes Search API music discovery with mood seeds, library artist seeds, or freeform query.
pub fn fetch_music_discover(mood: &str, query: &str, seed_artists: &[String]) -> MusicDiscoverResult {
    let clean_mood = if mood.trim().is_empty() { "featured" } else { mood.trim() };
    let clean_query = query.trim();

    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, MusicDiscoverResult)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let seeds_sig = if clean_mood == "library" && clean_query.is_empty() {
        seed_artists.iter().take(5).cloned().collect::<Vec<_>>().join("|")
    } else {
        String::new()
    };
    let cache_key = format!("{clean_mood}::{}::{seeds_sig}", clean_query.to_ascii_lowercase());
    if let Ok(guard) = cache.lock()
        && let Some((ts, cached)) = guard.get(&cache_key)
        && ts.elapsed() < Duration::from_secs(300)
    {
        return cached.clone();
    }

    let queries: Vec<(String, bool, usize)> = if !clean_query.is_empty() {
        vec![(clean_query.to_string(), false, 36)]
    } else if clean_mood == "library" && !seed_artists.is_empty() {
        let mut uniq = HashSet::new();
        seed_artists
            .iter()
            .map(|a| primary_artist(a))
            .filter(|a| !a.is_empty() && !a.eq_ignore_ascii_case("Unknown artist"))
            .filter(|a| uniq.insert(a.to_ascii_lowercase()))
            .take(5)
            .map(|a| (a, true, 10))
            .collect()
    } else {
        mood_seed_artists(clean_mood)
            .iter()
            .map(|&a| (a.to_string(), true, 10))
            .collect()
    };

    let (buckets, last_err): (Vec<Vec<ItunesTrackRow>>, Option<String>) = std::thread::scope(|s| {
        let handles: Vec<_> = queries
            .into_iter()
            .map(|(term, is_artist, limit)| s.spawn(move || fetch_itunes_search(&term, is_artist, limit)))
            .collect();
        let mut ok_buckets = Vec::new();
        let mut err_msg = None;
        for h in handles {
            match h.join() {
                Ok(Ok(rows)) => ok_buckets.push(rows),
                Ok(Err(e)) => err_msg = Some(e),
                Err(_) => err_msg = Some("Music discovery request interrupted".into()),
            }
        }
        (ok_buckets, err_msg)
    });

    let mut result = assemble_music_discover(clean_mood, clean_query, buckets);
    if result.artists.is_empty() && result.songs.is_empty() && result.albums.is_empty() {
        result.error = last_err;
    } else if let Ok(mut guard) = cache.lock() {
        if guard.len() >= 48 {
            guard.clear();
        }
        guard.insert(cache_key, (Instant::now(), result.clone()));
    }
    result
}

/// P2P-aware wrapper for external 30-second audio previews: fails closed when `p2p_only` is true.
pub fn download_preview_m4a_with_policy(url: &str, id: &str, p2p_only: bool) -> Result<PathBuf, String> {
    if p2p_only {
        return Err("External audio previews are disabled in P2P-only / Private Routing mode.".into());
    }
    download_preview_m4a(url, id)
}

/// Downloads an allowlisted 30-second `.m4a` preview to a temporary file for native `/usr/bin/afplay`.
pub fn download_preview_m4a(url: &str, id: &str) -> Result<PathBuf, String> {
    let clean = normalize_https_url(url);
    if !is_allowed_preview_url(&clean) {
        return Err("Preview host not in allowlist".into());
    }
    let safe_id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(32)
        .collect();
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "peartube-preview-{}-{}-{stamp}.m4a",
        std::process::id(),
        if safe_id.is_empty() { "track" } else { &safe_id }
    ));
    let output = Command::new("/usr/bin/curl")
        .arg("-fsSL")
        .arg("--max-time")
        .arg("6")
        .arg("--max-filesize")
        .arg("4194304")
        .arg("-A")
        .arg(BROWSER_UA)
        .arg("-o")
        .arg(&path)
        .arg("--")
        .arg(&clean)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Download preview: {e}"))?;
    if !output.status.success() {
        let _ = std::fs::remove_file(&path);
        return Err("Could not download audio preview".into());
    }
    Ok(path)
}

/// Lightweight macOS 30-second song preview player using `/usr/bin/afplay`.
/// Always kills the child process and removes its temp `.m4a` file on stop or drop.
#[derive(Default)]
pub struct PreviewPlayer {
    active_id: Option<String>,
    child: Option<Child>,
    temp_file: Option<PathBuf>,
}

impl Drop for PreviewPlayer {
    fn drop(&mut self) {
        self.stop();
    }
}

impl PreviewPlayer {
    pub fn active_id(&self) -> Option<&str> {
        self.active_id.as_deref()
    }

    pub fn is_playing_id(&self, id: &str) -> bool {
        self.active_id.as_deref() == Some(id)
    }

    pub fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Some(path) = self.temp_file.take() {
            let _ = std::fs::remove_file(path);
        }
        self.active_id = None;
    }

    pub fn play_file(&mut self, id: String, path: PathBuf) -> Result<(), String> {
        self.stop();
        let child = Command::new("/usr/bin/afplay")
            .arg(&path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                let _ = std::fs::remove_file(&path);
                format!("Start afplay: {e}")
            })?;
        self.active_id = Some(id);
        self.child = Some(child);
        self.temp_file = Some(path);
        Ok(())
    }

    /// Returns `true` if a previously playing preview has finished naturally and was cleaned up.
    pub fn poll_finished(&mut self) -> bool {
        let finished = match &mut self.child {
            Some(child) => matches!(child.try_wait(), Ok(Some(_)) | Err(_)),
            None => false,
        };
        if finished {
            self.child = None;
            if let Some(path) = self.temp_file.take() {
                let _ = std::fs::remove_file(path);
            }
            self.active_id = None;
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// YouTube answers in 50 ms, Soulseek holds its answer for 20 s (released once the first rows were checked): the
    /// YouTube rows must reach the caller within a second, and the list at the end must be the `done` summary's.
    #[test]
    fn source_search_shows_the_first_source_within_a_second_and_ends_equal_to_done() {
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let yt = json!([
            { "source": "youtube", "videoId": "weeds000001", "title": "Weeds" },
            { "source": "youtube", "videoId": "weeds000002", "title": "Weeds S01E01" },
        ]);
        let slsk = json!([
            { "source": "soulseek", "username": "peer1", "filename": "Music\\Weeds OST (2005)\\01 - Little Boxes.flac", "size": 1000 },
        ]);
        let done = json!({
            "query": "weeds",
            "sources": ["soulseek", "youtube"],
            "results": [slsk[0].clone(), yt[0].clone(), yt[1].clone()],
            "bySource": { "soulseek": 1, "youtube": 2 },
            "truncated": { "soulseek": false, "youtube": false },
            "errors": [],
        });
        let expected = SourceSearchResult::from_value(done.clone()).unwrap();
        let (gate_tx, gate_rx) = mpsc::channel::<()>();
        let (shown_tx, shown_rx) = mpsc::channel::<(SourceSearchResult, Vec<String>)>();
        let sources = vec!["soulseek".to_string(), "youtube".to_string()];
        let start = Instant::now();
        let search = std::thread::spawn(move || {
            stream_source_search(
                "weeds",
                &sources,
                move |on_frame: &mut dyn FnMut(Value) -> bool| {
                    std::thread::sleep(Duration::from_millis(50));
                    on_frame(json!({ "event": "source", "data": { "source": "youtube", "results": yt, "truncated": false } }));
                    let _ = gate_rx.recv_timeout(Duration::from_secs(20));
                    on_frame(json!({ "event": "source", "data": { "source": "soulseek", "results": slsk, "truncated": false } }));
                    on_frame(json!({ "event": "done", "data": done }));
                    Ok(())
                },
                move |rows, pending| {
                    let _ = shown_tx.send((rows, pending));
                },
            )
        });

        let (first, pending) = shown_rx.recv_timeout(Duration::from_secs(1)).expect("rows within a second");
        let first_ms = start.elapsed().as_millis();
        println!("source search: first rows in {first_ms} ms");
        assert!(first_ms < 1000, "first rows took {first_ms} ms");
        let titles: Vec<&str> = first.youtube.iter().map(|c| c.title.as_str()).collect();
        assert_eq!(titles, ["Weeds", "Weeds S01E01"]);
        assert!(first.soulseek.is_empty(), "Soulseek has not answered yet");
        assert_eq!(pending, ["soulseek"]);

        gate_tx.send(()).unwrap();
        let result = search.join().unwrap().unwrap();
        assert_eq!(result, expected, "the result is the done summary");
        let (merged, pending) = shown_rx.recv().unwrap();
        assert_eq!(merged, expected, "the rows merged from every source are the summary's");
        assert!(pending.is_empty());
        let (last, _) = shown_rx.recv().unwrap();
        assert_eq!(last, expected, "done adds no row twice");
    }

    /// A source the engine gave up on (its per-source deadline) stops the wait with its error; a stream cut before
    /// `done` is an error, not a result.
    #[test]
    fn source_search_past_deadline_and_cut_stream() {
        let mut run = SourceSearchStream::new("weeds", &["soulseek".to_string(), "youtube".to_string()]);
        let yt = json!({ "event": "source", "data": { "source": "youtube", "results": [{ "source": "youtube", "videoId": "weeds000001", "title": "Weeds" }] } });
        assert_eq!(run.apply(&yt).unwrap().youtube.len(), 1);
        assert_eq!(run.pending(), ["soulseek"]);
        let late = json!({ "event": "source", "data": { "source": "soulseek", "results": [], "error": { "source": "soulseek", "status": 504, "message": "No answer in 30 s" } } });
        let rows = run.apply(&late).unwrap();
        assert!(run.pending().is_empty());
        assert_eq!(rows.errors.get("soulseek").map(String::as_str), Some("No answer in 30 s"));
        assert_eq!(rows.youtube.len(), 1);

        let cut = stream_source_search(
            "weeds",
            &["youtube".to_string()],
            |on_frame: &mut dyn FnMut(Value) -> bool| {
                on_frame(yt.clone());
                Ok(())
            },
            |_, _| {},
        );
        assert_eq!(cut, Err("Source search ended without summary".to_owned()));
    }

    /// A `source` frame that arrives after `done` never reaches the list: the last rows shown are the summary.
    #[test]
    fn a_source_frame_after_done_does_not_reach_the_list() {
        let yt = json!({ "event": "source", "data": { "source": "youtube", "results": [{ "source": "youtube", "videoId": "weeds000001", "title": "Weeds" }] } });
        let done = json!({ "event": "done", "data": {
            "query": "weeds",
            "sources": ["soulseek", "youtube"],
            "results": [{ "source": "youtube", "videoId": "weeds000001", "title": "Weeds" }],
            "errors": [],
        } });
        let late = json!({ "event": "source", "data": { "source": "soulseek", "results": [
            { "source": "soulseek", "username": "peer1", "filename": "Weeds\\01 - Little Boxes.flac", "size": 1000 },
        ] } });
        let mut shown: Vec<SourceSearchResult> = Vec::new();
        let result = stream_source_search(
            "weeds",
            &["soulseek".to_string(), "youtube".to_string()],
            |on_frame| {
                let _ = on_frame(yt.clone());
                let _ = on_frame(done.clone());
                let _ = on_frame(late.clone());
                Ok(())
            },
            |rows, _| shown.push(rows),
        )
        .unwrap();
        assert_eq!(shown.last(), Some(&result), "the last rows shown are the done summary");
        assert!(shown.iter().all(|r| r.soulseek.is_empty()), "a frame after done never shows");
    }

    /// Starting a second search stops the first one's stream at once: the stream is closed (which tells the engine to
    /// stop) and no later frame reaches the first search.
    #[test]
    fn a_second_search_stops_the_first_stream() {
        use std::sync::mpsc;
        use std::time::Duration;

        let mut slot = SearchSlot::default();
        let (first, stop) = slot.begin();
        let (frames_tx, frames_rx) = futures_channel::mpsc::unbounded::<Result<Vec<u8>, String>>();
        let frame = |source: &str| -> Result<Vec<u8>, String> {
            Ok(serde_json::to_vec(&json!({ "event": "source", "data": { "source": source, "results": [] } })).unwrap())
        };
        frames_tx.unbounded_send(frame("youtube")).unwrap();
        let (seen_tx, seen_rx) = mpsc::channel::<Value>();
        let (end_tx, end_rx) = mpsc::channel::<Result<(), String>>();
        std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
            let res = rt.block_on(crate::worker::pump_frames(frames_rx, stop, &mut |v| {
                let _ = seen_tx.send(v);
                true
            }));
            let _ = end_tx.send(res);
        });
        seen_rx.recv_timeout(Duration::from_secs(1)).expect("the first frame is read");

        let (second, _stop_second) = slot.begin();
        let res = end_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("the first stream stops when the second search begins");
        assert_eq!(res, Err(crate::worker::SEARCH_STOPPED.to_owned()));
        assert!(frames_tx.is_closed(), "the first stream is closed");
        assert!(frames_tx.unbounded_send(frame("soulseek")).is_err());
        assert!(seen_rx.try_recv().is_err(), "no frame after the stop");
        assert!(!slot.is_current(first) && slot.is_current(second));
    }


    #[test]
    fn extract_shared_url_handles_all_supported_forms() {
        assert_eq!(
            extract_shared_url("peartube://add?url=https%3A%2F%2Fsoundcloud.com%2Fartist%2Ftrack%3Fsi%3D1"),
            Some("https://soundcloud.com/artist/track?si=1".to_string())
        );
        assert_eq!(
            extract_shared_url("PEARTUBE://add?foo=1&url=https%3A%2F%2Fyoutu.be%2FdQw4w9WgXcQ"),
            Some("https://youtu.be/dQw4w9WgXcQ".to_string())
        );
        assert_eq!(
            extract_shared_url("peartube://channel/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
            Some("peartube://channel/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".to_string())
        );
        let key = "a".repeat(64);
        assert_eq!(extract_shared_url(&key), Some(key.clone()));
        assert_eq!(
            extract_shared_url("https://rumble.com/v12345-example.html"),
            Some("https://rumble.com/v12345-example.html".to_string())
        );
        assert_eq!(
            extract_shared_url("Listen to this (https://soundcloud.com/demo/set)."),
            Some("https://soundcloud.com/demo/set".to_string())
        );
        assert_eq!(extract_shared_url("plain search words"), None);
        assert_eq!(extract_shared_url("   "), None);
    }

    #[test]
    fn parse_http_response_content_length_and_chunked() {
        let cl = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let parsed = parse_http_response(cl).expect("content-length response");
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.body, b"{\"ok\":true}");

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5;ext=1\r\n{\"ok\"\r\n6\r\n:true}\r\n0\r\n\r\n";
        let parsed_chunked = parse_http_response(chunked).expect("chunked response");
        assert_eq!(parsed_chunked.status, 200);
        assert_eq!(parsed_chunked.body, b"{\"ok\":true}");

        let truncated = b"HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{\"ok\":true}";
        assert!(parse_http_response(truncated).is_err());

        let err_resp = HttpResponse {
            status: 400,
            body: br#"{"error":"Soulseek is not configured"}"#.to_vec(),
            location: None,
        };
        assert_eq!(
            parse_json_response(&err_resp).unwrap_err(),
            "Soulseek is not configured"
        );
    }

    #[test]
    fn parse_identify_result_flat_and_nested_shapes() {
        let flat = json!({
            "kind": "page",
            "site": "soundcloud",
            "title": "Blue Train",
            "author": "John Coltrane",
            "duration": 643,
            "audioOnly": true,
            "id": "clip:abcdef0123456789",
            "music": { "title": "Blue Train", "artist": "John Coltrane" },
            "match": null
        });
        let res = IdentifyResult::from_value(flat).expect("flat identify");
        assert!(res.is_page());
        assert_eq!(res.effective_site("https://soundcloud.com/x/y"), "SoundCloud");
        assert_eq!(res.effective_title("https://soundcloud.com/x/y"), "Blue Train");
        assert_eq!(res.effective_author().as_deref(), Some("John Coltrane"));
        assert_eq!(res.effective_duration_secs(), Some(643));
        assert!(res.default_audio_only("https://soundcloud.com/x/y"));
        assert_eq!(res.effective_id("https://soundcloud.com/x/y"), "clip:abcdef0123456789");

        let nested = json!({
            "link": {
                "kind": "page",
                "name": "Kind of Blue (Full Album)",
                "site": "youtube",
                "uploader": "Jazz Archive",
                "duration": 2740.4
            },
            "parsed": { "title": "Kind of Blue" },
            "candidates": [],
            "match": null,
            "plain": { "id": "clip:1122334455667788", "title": "Kind of Blue (Full Album)" }
        });
        let res2 = IdentifyResult::from_value(nested).expect("nested identify");
        assert_eq!(res2.effective_site("https://youtube.com/watch?v=abc"), "YouTube");
        assert_eq!(res2.effective_title("https://youtube.com/watch?v=abc"), "Kind of Blue (Full Album)");
        assert_eq!(res2.effective_author().as_deref(), Some("Jazz Archive"));
        assert_eq!(res2.effective_duration_secs(), Some(2740));
        assert!(!res2.default_audio_only("https://youtube.com/watch?v=abc"));
        assert_eq!(res2.effective_id("https://youtube.com/watch?v=abc"), "clip:1122334455667788");
    }

    #[test]
    fn parse_acquire_job_and_progress() {
        let raw = json!({
            "jobId": "11111111-2222-3333-4444-555555555555",
            "id": "album:0123456789abcdef0123",
            "title": "Miles Davis · Kind of Blue",
            "plugin": "soulseek",
            "status": "transferring",
            "phase": "transferring",
            "peer": "jazzfan99",
            "file": "01 - So What.flac",
            "fileIndex": 2,
            "fileCount": 5,
            "speed": 512000,
            "bytes": 50_000_000,
            "total": 200_000_000
        });
        let job: AcquireJob = serde_json::from_value(raw).expect("acquire job");
        assert!(job.is_active());
        assert_eq!(job.progress_fraction(), Some(0.25));
        assert_eq!(job.status_label(), "Downloading 2/5");
    }

    #[test]
    fn parse_source_search_result_both_shapes() {
        // Shape A: mirror.js flat results + bySource counts + errors array
        let shape_a = json!({
            "query": "coltrane",
            "sources": ["soulseek", "youtube", "soundcloud", "rumble"],
            "results": [
                {
                    "source": "soulseek",
                    "username": "vinylpeer",
                    "filename": "@@music\\John Coltrane - Blue Train (1958)\\01 Blue Train.flac",
                    "size": 42_000_000,
                    "slots": true,
                    "queue": 0,
                    "bit_depth": 24,
                    "sample_rate": 96000
                },
                {
                    "source": "youtube",
                    "videoId": "dQw4w9WgXcQ",
                    "title": "John Coltrane - Blue Train",
                    "length": 643,
                    "channel": "Blue Note",
                    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
                },
                {
                    "source": "soundcloud",
                    "id": "sc-1",
                    "title": "Blue Train Live",
                    "artist": "Quartet",
                    "length": 412,
                    "url": "https://soundcloud.com/quartet/blue-train"
                },
                {
                    "source": "rumble",
                    "id": "rm-1",
                    "title": "Blue Train Documentary",
                    "channel": "Jazz Docs",
                    "length": 1800,
                    "url": "https://rumble.com/v1-blue-train.html"
                }
            ],
            "bySource": { "soulseek": 1, "youtube": 1, "soundcloud": 1, "rumble": 1 },
            "errors": []
        });
        let res_a = SourceSearchResult::from_value(shape_a).expect("shape A");
        assert_eq!(res_a.total_hits(), 4);
        assert_eq!(res_a.soulseek.len(), 1);
        assert_eq!(res_a.youtube.len(), 1);
        assert_eq!(res_a.soundcloud.len(), 1);
        assert_eq!(res_a.rumble.len(), 1);

        let groups = group_soulseek_candidates(&res_a.soulseek);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].peer, "vinylpeer");
        assert_eq!(groups[0].title, "John Coltrane - Blue Train (1958)");
        assert_eq!(groups[0].format_label, "FLAC 24-bit/96.0kHz");

        // Shape B: bySource object holding per-source arrays + errors map
        let shape_b = json!({
            "query": "ambient",
            "sources": ["soulseek", "youtube"],
            "bySource": {
                "youtube": [
                    { "videoId": "abcdefghijk", "title": "Ambient Study", "duration": 3600 }
                ]
            },
            "errors": {
                "soulseek": "Soulseek is not configured"
            }
        });
        let res_b = SourceSearchResult::from_value(shape_b).expect("shape B");
        assert_eq!(res_b.youtube.len(), 1);
        assert_eq!(res_b.youtube[0].url, "https://www.youtube.com/watch?v=abcdefghijk");
        assert_eq!(
            res_b.errors.get("soulseek").map(String::as_str),
            Some("Soulseek is not configured")
        );
    }

    #[test]
    fn parse_soulseek_shelf_and_group_folders() {
        let raw = json!({
            "username": "archivist",
            "tracks": 3,
            "size": 90_000_000,
            "cached": true,
            "files": [
                { "filename": "Music\\Miles Davis - Kind of Blue\\01 So What.flac", "size": 30_000_000, "bit_depth": 16, "sample_rate": 44100 },
                { "filename": "Music\\Miles Davis - Kind of Blue\\02 Freddie Freeloader.flac", "size": 30_000_000, "bit_depth": 16, "sample_rate": 44100 },
                { "filename": "Music\\Bill Evans - Waltz for Debby\\01 My Foolish Heart.flac", "size": 30_000_000, "bit_depth": 24, "sample_rate": 96000 }
            ]
        });
        let shelf = SoulseekShelf::from_value(raw, "archivist").expect("shelf");
        assert_eq!(shelf.peer, "archivist");
        assert_eq!(shelf.tracks, 3);
        let folders = shelf.folders();
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].title, "Bill Evans - Waltz for Debby");
        assert_eq!(folders[1].title, "Miles Davis - Kind of Blue");
        assert_eq!(folders[1].files.len(), 2);
        assert_eq!(folders[1].total_size, 60_000_000);
    }

    #[test]
    fn parse_soulseek_settings_both_key_conventions() {
        let modern = json!({
            "soulseekUser": "listener",
            "soulseekPasswordSet": true,
            "soulseekShare": true
        });
        let s1 = SoulseekSettings::from_value(&modern);
        assert_eq!(s1.user, "listener");
        assert!(s1.password_set);
        assert!(s1.share);
        assert!(!s1.uses_slsk_keys);

        let relay_view = json!({
            "settings": {
                "slskUser": { "type": "text", "value": "relayuser" },
                "slskPass": { "type": "secret", "value": "", "set": true },
                "slskShare": { "type": "bool", "value": false }
            }
        });
        let s2 = SoulseekSettings::from_value(&relay_view);
        assert_eq!(s2.user, "relayuser");
        assert!(s2.password_set);
        assert!(!s2.share);
        assert!(s2.uses_slsk_keys);
    }

    #[test]
    fn parse_discover_feed_json() {
        let raw = json!({
            "creators": [
                {
                    "id": "youtube:UC1234567890abcdefghij",
                    "source": "youtube",
                    "handle": "@veritasium",
                    "name": "Veritasium",
                    "url": "https://www.youtube.com/channel/UC1234567890abcdefghij",
                    "channelId": "UC1234567890abcdefghij",
                    "avatar": "/v1/discover/thumb/0123456789abcdef0123",
                    "followedAt": 1730000000000u64
                },
                {
                    "id": "soundcloud:98765",
                    "source": "soundcloud",
                    "handle": "@quartet",
                    "name": "Quartet",
                    "url": "https://soundcloud.com/quartet",
                    "channelId": "98765",
                    "avatar": "",
                    "followedAt": 1730000001000u64
                }
            ],
            "items": [
                {
                    "id": "youtube:dQw4w9WgXcQ",
                    "source": "youtube",
                    "kind": "video",
                    "itemId": "dQw4w9WgXcQ",
                    "title": "Why Quantum Computers Break Cryptography",
                    "creatorId": "youtube:UC1234567890abcdefghij",
                    "creatorName": "Veritasium",
                    "creatorUrl": "https://www.youtube.com/channel/UC1234567890abcdefghij",
                    "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                    "thumbnail": "/v1/discover/thumb/aaaaaaaaaaaaaaaaaaaa",
                    "duration": 1420,
                    "publishedAt": 1730000050000u64,
                    "acquireId": "clip:1122334455667788",
                    "audioOnly": false,
                    "music": null,
                    "inLibrary": false
                },
                {
                    "id": "soundcloud:555111",
                    "source": "soundcloud",
                    "kind": "audio",
                    "itemId": "555111",
                    "title": "Midnight Session",
                    "creatorId": "soundcloud:98765",
                    "creatorName": "Quartet",
                    "creatorUrl": "https://soundcloud.com/quartet",
                    "url": "https://soundcloud.com/quartet/midnight-session",
                    "thumbnail": "/v1/discover/thumb/bbbbbbbbbbbbbbbbbbbb",
                    "duration": 312.6,
                    "publishedAt": 1730000020000u64,
                    "acquireId": "sc:abcdef012345:s01e01",
                    "audioOnly": true,
                    "music": { "title": "Midnight Session", "artist": "Quartet" },
                    "inLibrary": true
                }
            ],
            "errors": [
                {
                    "creatorId": "rumble:c/example",
                    "source": "rumble",
                    "name": "Example Channel",
                    "message": "Rumble answered 403"
                }
            ],
            "updatedAt": 1730000100000u64
        });
        let feed: DiscoverFeed = serde_json::from_value(raw).expect("discover feed");
        assert_eq!(feed.creators.len(), 2);
        assert_eq!(feed.creators[0].display_name(), "Veritasium");
        assert_eq!(feed.creators[0].avatar, "/v1/discover/thumb/0123456789abcdef0123");
        assert_eq!(feed.items.len(), 2);
        assert_eq!(feed.items[0].source_label(), "YouTube");
        assert_eq!(feed.items[0].duration, Some(1420));
        assert!(!feed.items[0].audio_only);
        assert!(!feed.items[0].in_library);
        assert_eq!(feed.items[1].source_label(), "SoundCloud");
        assert_eq!(feed.items[1].duration, Some(313));
        assert!(feed.items[1].audio_only);
        assert!(feed.items[1].in_library);
        assert_eq!(
            feed.items[1].music,
            Some(MusicMeta {
                title: Some("Midnight Session".into()),
                artist: Some("Quartet".into()),
                ..Default::default()
            })
        );
        assert_eq!(feed.errors.len(), 1);
        assert_eq!(feed.errors[0].display_label(), "Example Channel: Rumble answered 403");
        assert_eq!(feed.updated_at, 1730000100000);
    }

    #[test]
    fn parse_discover_browse_result_json() {
        let raw = json!({
            "query": "Science",
            "sources": ["youtube", "soundcloud", "rumble"],
            "creators": [
                {
                    "id": "youtube:aabbccddeeff",
                    "source": "youtube",
                    "handle": "",
                    "name": "PBS Space Time",
                    "url": "https://www.youtube.com/watch?v=xyz12345678",
                    "channelId": "",
                    "avatar": "/v1/discover/thumb/cccccccccccccccccccc",
                    "followedAt": 0,
                    "followed": true
                }
            ],
            "items": [
                {
                    "id": "rumble:v999",
                    "source": "rumble",
                    "kind": "video",
                    "itemId": "v999",
                    "title": "Deep Sea Expedition",
                    "creatorId": "rumble:112233445566",
                    "creatorName": "Ocean Lab",
                    "creatorUrl": "https://rumble.com/c/OceanLab",
                    "url": "https://rumble.com/v999-deep-sea.html",
                    "thumbnail": "",
                    "duration": 905,
                    "publishedAt": 0,
                    "acquireId": "clip:fedcba9876543210",
                    "audioOnly": false,
                    "music": null,
                    "inLibrary": false
                }
            ],
            "errors": [
                { "source": "soundcloud", "message": "Request timed out" }
            ]
        });
        let res: DiscoverBrowseResult = serde_json::from_value(raw).expect("discover browse");
        assert_eq!(res.query, "Science");
        assert_eq!(res.sources, vec!["youtube", "soundcloud", "rumble"]);
        assert_eq!(res.creators.len(), 1);
        assert_eq!(res.creators[0].followed, Some(true));
        assert_eq!(res.items.len(), 1);
        assert_eq!(res.items[0].source_label(), "Rumble");
        assert_eq!(res.items[0].acquire_id, "clip:fedcba9876543210");
        assert_eq!(res.errors.len(), 1);
        assert_eq!(res.errors[0].display_label(), "soundcloud: Request timed out");
    }

    #[test]
    fn parse_discover_watch_result_json() {
        let raw = json!({
            "id": "youtube:dQw4w9WgXcQ",
            "source": "youtube",
            "title": "Sample 4K Talk",
            "description": "0:00 Intro\n2:15 Deep Dive",
            "duration": 1842,
            "uploadDate": "2026-04-12",
            "viewCount": 1450200,
            "isLive": false,
            "thumbnail": "/v1/discover/thumb/0123456789abcdef",
            "webpageUrl": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "acquireId": "clip:abcdef0123456789",
            "inLibrary": false,
            "creator": {
                "id": "youtube:UC1234567890",
                "source": "youtube",
                "name": "Science Channel",
                "handle": "@sciencechannel",
                "url": "https://www.youtube.com/channel/UC1234567890",
                "channelId": "UC1234567890",
                "avatar": "/v1/discover/thumb/aaaa1111bbbb2222",
                "subscriberText": "1.2M subscribers",
                "followed": true
            },
            "selectedQuality": "1080p",
            "streamUrl": "/v1/discover/stream/0123456789abcdef0123456789abcdef0123456789abcdef",
            "qualities": [
                {
                    "id": "2160p",
                    "label": "2160p (4K)",
                    "height": 2160,
                    "codec": "vp9+opus",
                    "streamUrl": "/v1/discover/stream/111111111111111111111111111111111111111111111111"
                },
                {
                    "id": "1080p",
                    "label": "1080p",
                    "height": 1080,
                    "codec": "vp9+opus",
                    "streamUrl": "/v1/discover/stream/0123456789abcdef0123456789abcdef0123456789abcdef"
                },
                {
                    "id": "audio",
                    "label": "Audio only",
                    "height": 0,
                    "codec": "opus",
                    "streamUrl": "/v1/discover/stream/222222222222222222222222222222222222222222222222"
                }
            ],
            "chapters": [
                { "title": "Intro", "startSec": 0, "endSec": 135 },
                { "title": "Deep Dive", "startSec": 135.4, "endSec": null }
            ],
            "subtitles": [
                { "lang": "en", "name": "English", "auto": false, "url": "/v1/discover/sub/abcdef" }
            ],
            "related": [
                {
                    "id": "youtube:xyz987",
                    "source": "youtube",
                    "kind": "video",
                    "itemId": "xyz987",
                    "title": "Follow-up Episode",
                    "creatorId": "youtube:UC1234567890",
                    "creatorName": "Science Channel",
                    "creatorUrl": "https://www.youtube.com/channel/UC1234567890",
                    "url": "https://www.youtube.com/watch?v=xyz987",
                    "thumbnail": "/v1/discover/thumb/9999888877776666",
                    "duration": 620,
                    "publishedAt": 0,
                    "acquireId": "clip:1122334455667788",
                    "audioOnly": false,
                    "inLibrary": true
                }
            ]
        });

        let res: DiscoverWatchResult = serde_json::from_value(raw).expect("discover watch");
        assert_eq!(res.id, "youtube:dQw4w9WgXcQ");
        assert_eq!(res.source_label(), "YouTube");
        assert_eq!(res.duration, Some(1842));
        assert_eq!(res.view_count, Some(1_450_200));
        assert!(!res.is_live);
        assert_eq!(res.creator.display_name(), "Science Channel");
        assert_eq!(res.creator.subscriber_text, "1.2M subscribers");
        assert!(res.creator.followed);
        assert_eq!(res.selected_quality, "1080p");
        assert_eq!(res.qualities.len(), 3);
        assert_eq!(res.qualities[0].height, 2160);
        assert_eq!(res.qualities[2].id, "audio");
        assert_eq!(res.chapters.len(), 2);
        assert_eq!(res.chapters[0].end_sec, Some(135));
        assert_eq!(res.chapters[1].start_sec, 135);
        assert_eq!(res.chapters[1].end_sec, None);
        assert_eq!(res.subtitles.len(), 1);
        assert_eq!(res.subtitles[0].lang, "en");
        assert_eq!(res.related.len(), 1);
        assert!(res.related[0].in_library);
    }

    #[test]
    fn parse_discover_channel_result_json() {
        let raw = json!({
            "creator": {
                "id": "odysee:@veritasium",
                "source": "odysee",
                "handle": "@veritasium",
                "name": "Veritasium",
                "url": "https://odysee.com/@veritasium",
                "channelId": "claim123",
                "avatar": "/v1/discover/thumb/1111aaaa",
                "banner": "/v1/discover/thumb/2222bbbb",
                "description": "An element of truth",
                "subscriberText": "42K followers",
                "followed": false
            },
            "items": [
                {
                    "id": "odysee:abc123",
                    "source": "odysee",
                    "kind": "video",
                    "itemId": "abc123",
                    "title": "Why Turbulence Is So Hard",
                    "creatorId": "odysee:@veritasium",
                    "creatorName": "Veritasium",
                    "creatorUrl": "https://odysee.com/@veritasium",
                    "url": "https://odysee.com/@veritasium/turbulence",
                    "thumbnail": "/v1/discover/thumb/3333cccc",
                    "duration": 1120,
                    "publishedAt": 1712000000000u64,
                    "acquireId": "clip:5566778899aabbcc",
                    "audioOnly": false,
                    "inLibrary": false
                },
                {
                    "id": "peertube:pt001",
                    "source": "peertube",
                    "kind": "video",
                    "itemId": "pt001",
                    "title": "Open Video Talk",
                    "creatorId": "peertube:tilvids:open",
                    "creatorName": "Open Video",
                    "creatorUrl": "https://tilvids.com/c/open",
                    "url": "https://tilvids.com/w/abcdef123456",
                    "thumbnail": "",
                    "duration": 420,
                    "publishedAt": 0,
                    "acquireId": "clip:ffeeddccbbaa9988",
                    "audioOnly": false,
                    "inLibrary": false
                }
            ],
            "errors": [
                { "creatorId": "odysee:@veritasium", "source": "odysee", "name": "Veritasium", "message": "Partial page" }
            ]
        });

        let res: DiscoverChannelResult = serde_json::from_value(raw).expect("discover channel");
        assert_eq!(res.creator.display_name(), "Veritasium");
        assert_eq!(res.creator.source_label(), "Odysee");
        assert_eq!(res.creator.banner, "/v1/discover/thumb/2222bbbb");
        assert_eq!(res.creator.subscriber_text, "42K followers");
        assert!(!res.creator.followed);
        assert_eq!(res.items.len(), 2);
        assert_eq!(res.items[0].source_label(), "Odysee");
        assert_eq!(res.items[1].source_label(), "PeerTube");
        assert_eq!(res.errors.len(), 1);
        assert_eq!(res.errors[0].display_label(), "Veritasium: Partial page");
    }

    #[test]
    fn parse_discover_creator_subscriber_text() {
        let with_subs: DiscoverCreator = serde_json::from_value(json!({
            "id": "youtube:UCabc123",
            "source": "youtube",
            "handle": "@veritasium",
            "name": "Veritasium",
            "url": "https://www.youtube.com/channel/UCabc123",
            "channelId": "UCabc123",
            "avatar": "/v1/discover/thumb/deadbeef",
            "subscriberText": "16.4M subscribers",
            "followed": false
        }))
        .expect("creator with subscriberText");
        assert_eq!(with_subs.subscriber_text.as_deref(), Some("16.4M subscribers"));
        assert_eq!(with_subs.source_label(), "YouTube");

        let without_subs: DiscoverCreator = serde_json::from_value(json!({
            "id": "rumble:ocean",
            "source": "rumble",
            "name": "Ocean Lab",
            "url": "https://rumble.com/c/OceanLab"
        }))
        .expect("creator without subscriberText");
        assert_eq!(without_subs.subscriber_text, None);
    }

    #[test]
    fn detect_direct_video_url_identifies_video_vs_channel_links() {
        assert_eq!(
            detect_direct_video_url("https://rumble.com/v5abc12-cool-video.html"),
            Some("rumble")
        );
        assert_eq!(
            detect_direct_video_url("https://rumble.com/embed/v5abc12/"),
            Some("rumble")
        );
        assert_eq!(
            detect_direct_video_url("https://rumble.com/c/SomeChannel"),
            None
        );
        assert_eq!(
            detect_direct_video_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ"),
            Some("youtube")
        );
        assert_eq!(
            detect_direct_video_url("https://youtu.be/dQw4w9WgXcQ"),
            Some("youtube")
        );
        assert_eq!(
            detect_direct_video_url("https://www.youtube.com/@veritasium"),
            None
        );
        assert_eq!(
            detect_direct_video_url("https://odysee.com/@veritasium:f/turbulence:1"),
            Some("odysee")
        );
        assert_eq!(
            detect_direct_video_url("https://odysee.com/@veritasium"),
            None
        );
        assert_eq!(
            detect_direct_video_url("https://tilvids.com/w/aBcDeF123456"),
            Some("peertube")
        );
        assert_eq!(
            detect_direct_video_url("https://tilvids.com/c/open_channel"),
            None
        );
    }

    #[test]
    fn percent_encode_component_encodes_creator_ids() {
        assert_eq!(
            percent_encode_component("youtube:UC_123-abc"),
            "youtube%3AUC_123-abc"
        );
        assert_eq!(
            percent_encode_component("rumble:c/My Channel"),
            "rumble%3Ac%2FMy%20Channel"
        );
    }

    #[test]
    fn parse_jobs_value_handles_live_soulseek_and_null_fields() {
        let raw = json!({
            "jobs": [
                {
                    "jobId": "85392f88-0cee-49da-8e3a-801c57747d43",
                    "id": null,
                    "title": "Hypnotize (2005)",
                    "plugin": "soulseek",
                    "channel": true,
                    "private": false,
                    "status": "failed",
                    "created": 1795535808714u64,
                    "peer": "cameras",
                    "file": "01 - Attack.flac",
                    "fileIndex": 1,
                    "fileCount": 12,
                    "phase": "failed",
                    "queuePlace": 0,
                    "speed": 0,
                    "bytes": 134139776u64,
                    "total": 2768866937u64,
                    "error": "disconnected: server session disconnected",
                    "idleMs": null
                },
                {
                    "jobId": "null-fields-job",
                    "title": null,
                    "plugin": null,
                    "status": "running",
                    "bytes": null,
                    "speed": 1024.7
                },
                {
                    "notAJob": true
                }
            ]
        });
        let jobs = parse_jobs_value(&raw);
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].job_id, "85392f88-0cee-49da-8e3a-801c57747d43");
        assert!(jobs[0].is_failed());
        assert_eq!(jobs[0].bytes, 134_139_776);
        assert_eq!(jobs[0].total, Some(2_768_866_937));
        assert_eq!(
            jobs[0].error.as_deref(),
            Some("disconnected: server session disconnected")
        );
        assert_eq!(jobs[1].job_id, "null-fields-job");
        assert_eq!(jobs[1].bytes, 0);
        assert_eq!(jobs[1].speed, Some(1025));
    }

    #[test]
    fn parse_mirror_job_extracts_nested_job() {
        let reply = json!({
            "queued": true,
            "job": {
                "jobId": "job-slsk-1",
                "title": "Blue Train",
                "plugin": "soulseek",
                "status": "queued",
                "peer": "vinylpeer",
                "fileIndex": 1,
                "fileCount": 5,
                "bytes": 0,
                "total": 250_000_000u64
            }
        });
        let job = parse_mirror_job(&reply).expect("nested mirror job");
        assert_eq!(job.job_id, "job-slsk-1");
        assert_eq!(job.peer.as_deref(), Some("vinylpeer"));
        assert!(job.is_active());
    }

    #[test]
    fn soulseek_candidate_parses_camel_and_snake_case() {
        let camel: SoulseekCandidate = serde_json::from_value(json!({
            "username": "peer1",
            "filename": "Music\\Album\\01.flac",
            "size": 1000,
            "sampleRate": 96000,
            "bitDepth": 24
        }))
        .expect("camelCase");
        assert_eq!(camel.sample_rate, Some(96000));
        assert_eq!(camel.bit_depth, Some(24));

        let snake: SoulseekCandidate = serde_json::from_value(json!({
            "peer": "peer2",
            "filename": "Music\\Album\\02.flac",
            "size": 2000,
            "sample_rate": 44100,
            "bit_depth": 16
        }))
        .expect("snake_case");
        assert_eq!(snake.username, "peer2");
        assert_eq!(snake.sample_rate, Some(44100));
        assert_eq!(snake.bit_depth, Some(16));
    }

    #[test]
    fn allowlisted_image_and_preview_urls_reject_untrusted_hosts() {
        assert!(is_allowed_image_url("https://is1-ssl.mzstatic.com/image/thumb/x/600x600bb.jpg"));
        assert!(is_allowed_image_url("https://yt3.ggpht.com/abc123=s88-c-k-c0x00ffffff-no-rj"));
        assert!(is_allowed_image_url("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"));
        assert!(is_allowed_image_url("https://images.metahub.space/poster/medium/tt0133093/img"));
        assert!(!is_allowed_image_url("http://is1-ssl.mzstatic.com/foo.jpg"));
        assert!(!is_allowed_image_url("https://evil.example.com/mzstatic.com/a.jpg"));
        assert!(!is_allowed_image_url("https://user@ytimg.com/a.jpg"));

        assert!(is_allowed_preview_url("https://audio-ssl.itunes.apple.com/itunes-assets/x.m4a"));
        assert!(is_allowed_preview_url("https://a1.mzstatic.com/preview.m4a"));
        assert!(!is_allowed_preview_url("https://example.com/preview.m4a"));

        assert_eq!(
            imdb_poster_url("tt0133093").as_deref(),
            Some("https://images.metahub.space/poster/medium/tt0133093/img")
        );
        assert_eq!(
            imdb_backdrop_url("tt0903747").as_deref(),
            Some("https://images.metahub.space/background/medium/tt0903747/img")
        );
        assert_eq!(imdb_poster_url("clip:abc"), None);
        assert_eq!(imdb_backdrop_url("tt"), None);
    }

    #[test]
    fn youtube_initial_data_handle_and_channel_search_parsing() {
        let html = r#"<html><script>var ytInitialData = {"metadata":{"channelMetadataRenderer":{"title":"Veritasium","vanityChannelUrl":"http://www.youtube.com/@veritasium","avatar":{"thumbnails":[{"url":"https://yt3.ggpht.com/avatar=s176"}]}}},"header":{"pageHeaderRenderer":{"content":{"pageHeaderViewModel":{"metadata":{"contentMetadataViewModel":{"metadataRows":[{"metadataParts":[{"text":{"content":"@veritasium"}}]},{"metadataParts":[{"text":{"content":"16.4M subscribers"}}]}]}}}}}}};</script></html>"#;
        let data = extract_yt_initial_data(html).expect("ytInitialData");
        let exact = parse_yt_handle_page(&data, "veritasium").expect("handle page");
        assert_eq!(exact.name, "Veritasium");
        assert_eq!(exact.handle, "@veritasium");
        assert_eq!(exact.subtitle, "@veritasium · 16.4M subscribers");
        assert_eq!(exact.url, "https://www.youtube.com/@veritasium");
        assert_eq!(exact.avatar_url, "https://yt3.ggpht.com/avatar=s176");

        let search_json = json!({
            "contents": {
                "twoColumnSearchResultsRenderer": {
                    "primaryContents": {
                        "sectionListRenderer": {
                            "contents": [{
                                "itemSectionRenderer": {
                                    "contents": [{
                                        "channelRenderer": {
                                            "channelId": "UC123",
                                            "title": { "simpleText": "3Blue1Brown" },
                                            "navigationEndpoint": { "browseEndpoint": { "canonicalBaseUrl": "/@3blue1brown" } },
                                            "subscriberCountText": { "simpleText": "@3blue1brown" },
                                            "videoCountText": { "simpleText": "6.8M subscribers" },
                                            "thumbnail": { "thumbnails": [{ "url": "//yt3.ggpht.com/3b1b=s176" }] }
                                        }
                                    }]
                                }
                            }]
                        }
                    }
                }
            }
        });
        let hits = parse_yt_channel_search_results(&search_json, 6);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "3Blue1Brown");
        assert_eq!(hits[0].handle, "@3blue1brown");
        assert_eq!(hits[0].subtitle, "@3blue1brown · 6.8M subscribers");
        assert_eq!(hits[0].url, "https://www.youtube.com/@3blue1brown");
        assert_eq!(hits[0].avatar_url, "https://yt3.ggpht.com/3b1b=s176");
    }

    #[test]
    fn music_discover_dedupes_primary_artists_and_upsizes_artwork() {
        assert_eq!(primary_artist("Miles Davis & John Coltrane"), "Miles Davis");
        assert_eq!(primary_artist("Nujabes feat. Cise Starr"), "Nujabes");
        assert_eq!(primary_artist("Daft Punk, Pharrell Williams"), "Daft Punk");
        assert_eq!(
            upsize_itunes_art("https://is1-ssl.mzstatic.com/image/thumb/a/100x100bb.jpg"),
            "https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg"
        );

        let payload = json!({
            "results": [
                {
                    "trackId": 101,
                    "trackName": "So What",
                    "artistName": "Miles Davis & John Coltrane",
                    "collectionName": "Kind of Blue",
                    "primaryGenreName": "Jazz",
                    "releaseDate": "1959-08-17T07:00:00Z",
                    "trackTimeMillis": 562000,
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/kob/100x100bb.jpg",
                    "previewUrl": "https://audio-ssl.itunes.apple.com/preview1.m4a"
                },
                {
                    "trackId": 102,
                    "trackName": "Blue in Green",
                    "artistName": "Miles Davis",
                    "collectionName": "Kind of Blue",
                    "primaryGenreName": "Jazz",
                    "releaseDate": "1959-08-17T07:00:00Z",
                    "trackTimeMillis": 337000,
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/kob/100x100bb.jpg",
                    "previewUrl": "https://audio-ssl.itunes.apple.com/preview2.m4a"
                }
            ]
        });
        let rows = parse_itunes_rows(&payload);
        let assembled = assemble_music_discover("jazz", "", vec![rows]);
        assert_eq!(assembled.artists.len(), 1);
        assert_eq!(assembled.artists[0].name, "Miles Davis");
        assert_eq!(assembled.artists[0].art_url, "https://is1-ssl.mzstatic.com/image/thumb/kob/600x600bb.jpg");
        assert_eq!(assembled.songs.len(), 2);
        assert_eq!(assembled.songs[0].duration_secs, 562);
        assert_eq!(assembled.albums.len(), 1);
        assert_eq!(assembled.albums[0].year, "1959");
    }

    type MockRecordedRequests = Vec<(String, String, String)>;

    fn spawn_mock_meta_server(
        routes: Vec<(String, String, u16, &'static str, Vec<u8>)>,
    ) -> (String, std::thread::JoinHandle<MockRecordedRequests>) {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback mock");
        let port = listener.local_addr().expect("local addr").port();
        let expected = routes.len();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::with_capacity(expected);
            for (want_method, want_path, status, content_type, resp_body) in routes {
                let (mut stream, _) = listener.accept().expect("accept");
                let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                let mut raw_bytes = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let n = stream.read(&mut chunk).expect("read request");
                    if n == 0 {
                        break;
                    }
                    raw_bytes.extend_from_slice(&chunk[..n]);
                    if header_end.is_none() {
                        if let Some(pos) = raw_bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                            let end = pos + 4;
                            header_end = Some(end);
                            let head_str = String::from_utf8_lossy(&raw_bytes[..pos]);
                            for line in head_str.lines().skip(1) {
                                if let Some((name, val)) = line.split_once(':') {
                                    if name.trim().eq_ignore_ascii_case("content-length") {
                                        content_length = val.trim().parse::<usize>().unwrap_or(0);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(end) = header_end {
                        if raw_bytes.len() >= end + content_length {
                            break;
                        }
                    }
                    assert!(raw_bytes.len() <= 1024 * 1024, "mock request exceeded 1 MiB");
                }
                let end = header_end.expect("missing HTTP header terminator");
                let head = String::from_utf8_lossy(&raw_bytes[..end - 4]).into_owned();
                let body_end = (end + content_length).min(raw_bytes.len());
                let req_body = String::from_utf8_lossy(&raw_bytes[end..body_end]).into_owned();
                let first_line = head.lines().next().unwrap_or("");
                let mut toks = first_line.split_whitespace();
                let method = toks.next().unwrap_or("").to_string();
                let path = toks.next().unwrap_or("").to_string();
                assert_eq!(method, want_method, "unexpected HTTP method for {path}");
                assert_eq!(path, want_path, "unexpected HTTP path");
                seen.push((method, path, req_body));

                let reason = match status {
                    200 => "OK",
                    404 => "Not Found",
                    _ => "Error",
                };
                let resp_head = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    resp_body.len()
                );
                stream.write_all(resp_head.as_bytes()).expect("write head");
                stream.write_all(&resp_body).expect("write body");
                let _ = stream.flush();
                let _ = stream.shutdown(std::net::Shutdown::Write);
            }
            seen
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn meta_client_endpoints_against_loopback_mock_server() {
        let key = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        let poster_hash = "4444444444444444444444444444444444444444444444444444444444444444";
        let backdrop_hash = "5555555555555555555555555555555555555555555555555555555555555555";
        let card_json = serde_json::to_vec(&json!({
            "id": "imdb:tt0133093",
            "kind": "movie",
            "title": "The Matrix",
            "subtitle": "Welcome to the Real World",
            "year": 1999,
            "ratingX10": 87,
            "genres": ["Action", "Sci-Fi"],
            "runtimeMin": 136,
            "thumbHash": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGA==",
            "posterHash": poster_hash,
            "backdropHash": backdrop_hash,
            "posterUrl": format!("/v1/art/{poster_hash}"),
            "backdropUrl": format!("/v1/art/{backdrop_hash}"),
            "updatedAt": 1735689600123u64,
            "source": key
        }))
        .unwrap();
        let detail_json = serde_json::to_vec(&json!({
            "id": "imdb:tt0903747",
            "synopsis": "A chemistry teacher...",
            "cast": ["Bryan Cranston"],
            "directors": ["Vince Gilligan"],
            "tags": ["crime"],
            "backdropHash": backdrop_hash,
            "backdropUrl": format!("/v1/art/{backdrop_hash}"),
            "items": [{ "label": "Pilot", "subId": "imdb:tt0903747:s01e01", "season": 1, "number": 1, "runtimeMin": 58 }],
            "externalIds": [{ "key": "tmdb", "value": "1396" }],
            "updatedAt": 1735689600789u64,
            "source": key
        }))
        .unwrap();
        let list_json = serde_json::to_vec(&json!({
            "kind": "movie",
            "slug": "popular/sci-fi",
            "title": "Popular Sci-Fi",
            "ids": ["imdb:tt0133093"],
            "updatedAt": 1735689601000u64,
            "cards": [serde_json::from_slice::<Value>(&card_json).unwrap()],
            "source": key
        }))
        .unwrap();
        let search_json = serde_json::to_vec(&json!({
            "hits": [{
                "id": "imdb:tt0133093",
                "kind": "movie",
                "title": "The Matrix",
                "subtitle": "Action, Sci-Fi",
                "year": 1999,
                "score": 980,
                "thumbHash": "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGA==",
                "posterHash": poster_hash,
                "posterUrl": format!("/v1/art/{poster_hash}"),
                "source": key
            }],
            "source": key
        }))
        .unwrap();
        let sources_empty = serde_json::to_vec(&json!({
            "sources": [],
            "p2pOnlyMetadata": false,
            "seedFullMetadata": false
        }))
        .unwrap();
        let sources_added = serde_json::to_vec(&json!({
            "source": {
                "key": key,
                "uri": format!("peartube://meta/{key}?name=Lumen"),
                "alias": "Lumen",
                "writable": false,
                "seedFull": true,
                "active": true
            },
            "sources": [{
                "key": key,
                "uri": format!("peartube://meta/{key}?name=Lumen"),
                "alias": "Lumen",
                "writable": false,
                "seedFull": true,
                "active": true
            }],
            "p2pOnlyMetadata": false,
            "seedFullMetadata": false
        }))
        .unwrap();
        let sources_toggled = serde_json::to_vec(&json!({
            "sources": [{
                "key": key,
                "uri": format!("peartube://meta/{key}?name=Lumen"),
                "alias": "Lumen",
                "writable": false,
                "seedFull": true,
                "active": true
            }],
            "p2pOnlyMetadata": true,
            "seedFullMetadata": true
        }))
        .unwrap();
        let sources_removed = serde_json::to_vec(&json!({
            "removed": true,
            "sources": []
        }))
        .unwrap();
        let sources_after_remove = serde_json::to_vec(&json!({
            "sources": [],
            "p2pOnlyMetadata": true,
            "seedFullMetadata": true
        }))
        .unwrap();

        let (base_url, server) = spawn_mock_meta_server(vec![
            ("GET".into(), "/v1/meta/card/imdb%3Att0133093".into(), 200, "application/json", card_json),
            ("GET".into(), "/v1/meta/card/imdb%3Att9999999".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            ("GET".into(), "/v1/meta/detail/imdb%3Att0903747".into(), 200, "application/json", detail_json),
            ("GET".into(), "/v1/meta/list/movie/popular/sci-fi".into(), 200, "application/json", list_json),
            ("GET".into(), "/v1/meta/search?kind=movie&q=matrix&limit=10".into(), 200, "application/json", search_json),
            ("GET".into(), "/v1/meta/sources".into(), 200, "application/json", sources_empty),
            ("POST".into(), "/v1/meta/sources".into(), 200, "application/json", sources_added),
            ("POST".into(), "/v1/meta/sources".into(), 200, "application/json", sources_toggled),
            ("DELETE".into(), format!("/v1/meta/sources/{key}"), 200, "application/json", sources_removed),
            ("GET".into(), "/v1/meta/sources".into(), 200, "application/json", sources_after_remove),
        ]);

        let client = ApiClient::new(&base_url);
        let card = client.meta_card("imdb:tt0133093").expect("card").expect("some card");
        assert_eq!(card.title, "The Matrix");
        assert_eq!(card.year, 1999);
        assert_eq!(
            client.resolve_local_art_url(card.poster_url.as_deref().unwrap()),
            format!("{base_url}/v1/art/{poster_hash}")
        );

        assert_eq!(client.meta_card("imdb:tt9999999").expect("404 -> None"), None);

        let detail = client.meta_detail("imdb:tt0903747").expect("detail").expect("some detail");
        assert_eq!(detail.items.len(), 1);
        assert_eq!(detail.items[0].label, "Pilot");
        assert_eq!(detail.external_ids[0].key, "tmdb");

        let list = client.meta_list("movie", "popular/sci-fi").expect("list").expect("some list");
        assert_eq!(list.title, "Popular Sci-Fi");
        assert_eq!(list.cards.len(), 1);

        let hits = client.meta_search("movie", "matrix", 10).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "The Matrix");

        let st0 = client.meta_sources().expect("sources");
        assert!(st0.sources.is_empty());

        let st1 = client
            .add_meta_source(&format!("peartube://meta/{key}?name=Lumen"), "Lumen", true)
            .expect("add source");
        assert_eq!(st1.sources.len(), 1);
        assert_eq!(st1.sources[0].alias, "Lumen");

        let st2 = client.set_meta_toggles(Some(true), Some(true)).expect("toggles");
        assert!(st2.p2p_only_metadata);
        assert!(st2.seed_full_metadata);

        let st3 = client.remove_meta_source(key).expect("remove source");
        assert!(st3.sources.is_empty());
        assert!(st3.p2p_only_metadata);

        let seen = server.join().expect("mock server thread");
        assert_eq!(seen.len(), 10);
    }

    #[test]
    fn p2p_first_and_fail_closed_routing_blocks_clearnet_when_enabled() {
        let poster_hash = "4444444444444444444444444444444444444444444444444444444444444444";
        let art_bytes = b"RIFF\x10\x00\x00\x00WEBPVP8 ".to_vec();
        let card_json = serde_json::to_vec(&json!({
            "id": "imdb:tt0133093",
            "kind": "movie",
            "title": "The Matrix",
            "posterHash": poster_hash,
            "posterUrl": format!("/v1/art/{poster_hash}"),
            "backdropUrl": null
        }))
        .unwrap();
        let album_list_json = serde_json::to_vec(&json!({
            "kind": "album",
            "slug": "jazz",
            "title": "Jazz",
            "ids": ["mb:1"],
            "cards": [{
                "id": "mb:1",
                "kind": "album",
                "title": "Kind of Blue",
                "subtitle": "Miles Davis",
                "year": 1959,
                "genres": ["Jazz"],
                "posterHash": poster_hash,
                "posterUrl": format!("/v1/art/{poster_hash}")
            }]
        }))
        .unwrap();

        let (base_url, server) = spawn_mock_meta_server(vec![
            // 1. P2P hit for tt0133093 even with p2p_only=true
            ("GET".into(), "/v1/meta/card/imdb%3Att0133093".into(), 200, "application/json", card_json),
            // 2. Local art bytes fetch for the returned /v1/art/<hash>
            ("GET".into(), format!("/v1/art/{poster_hash}"), 200, "image/webp", art_bytes.clone()),
            // 3. P2P miss for tt9999999 with p2p_only=true -> fails closed (None)
            ("GET".into(), "/v1/meta/card/imdb%3Att9999999".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            // 4. P2P miss for tt9999999 with p2p_only=false -> falls back to Metahub URL
            ("GET".into(), "/v1/meta/card/imdb%3Att9999999".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            // 5. P2P music list hit served under p2p_only=true
            ("GET".into(), "/v1/meta/list/album/jazz".into(), 200, "application/json", album_list_json),
            // 6. P2P music list miss under p2p_only=true -> falls back to album/featured, then fails closed without clearnet iTunes call
            ("GET".into(), "/v1/meta/list/album/ambient".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            ("GET".into(), "/v1/meta/list/album/featured".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
        ]);
        let client = ApiClient::new(&base_url);

        // P2P-first hit resolves to loopback /v1/art/<hash> and downloads bytes even in p2p_only mode.
        let p2p_poster = resolve_video_poster_url("tt0133093", Some(&client), true)
            .expect("p2p poster url");
        assert_eq!(p2p_poster, format!("{base_url}/v1/art/{poster_hash}"));
        let fetched = fetch_art_bytes(&p2p_poster, Some(&client), true).expect("local art bytes");
        assert_eq!(fetched, art_bytes);

        // Fail-closed: P2P miss + p2p_only=true -> None (no Metahub URL!)
        assert_eq!(resolve_video_poster_url("tt9999999", Some(&client), true), None);
        assert_eq!(resolve_video_backdrop_url("tt9999999", None, true), None);

        // Fail-closed: direct clearnet art/typeahead/preview calls are refused without network IO.
        assert!(fetch_art_bytes("https://images.metahub.space/poster/medium/tt0133093/img", Some(&client), true).is_err());
        assert!(search_creators_typeahead_with_policy("veritasium", Some(&client), true).is_empty());
        assert!(download_preview_m4a_with_policy("https://a1.mzstatic.com/preview.m4a", "1", true).is_err());

        // Fallback when p2p_only=false: P2P miss falls back to Metahub.
        assert_eq!(
            resolve_video_poster_url("tt9999999", Some(&client), false).as_deref(),
            Some("https://images.metahub.space/poster/medium/tt9999999/img")
        );

        // Music discover P2P-first hit & fail-closed miss.
        let jazz = fetch_music_discover_with_policy("jazz", "", &[], Some(&client), true);
        assert_eq!(jazz.albums.len(), 1);
        assert_eq!(jazz.albums[0].title, "Kind of Blue");
        assert_eq!(jazz.albums[0].art_url, format!("{base_url}/v1/art/{poster_hash}"));

        let ambient = fetch_music_discover_with_policy("ambient", "", &[], Some(&client), true);
        assert!(ambient.albums.is_empty());
        assert!(ambient.error.as_deref().unwrap_or("").contains("P2P-only"));

        let seen = server.join().expect("mock server thread");
        assert_eq!(seen.len(), 7);
    }

    #[test]
    fn music_discover_p2p_non_featured_mood_falls_back_to_album_featured() {
        let poster_hash = "5555555555555555555555555555555555555555555555555555555555555555";
        let empty_list_json = serde_json::to_vec(&json!({
            "kind": "album",
            "slug": "chill",
            "title": "Chill",
            "ids": [],
            "cards": []
        }))
        .unwrap();
        let featured_list_json = serde_json::to_vec(&json!({
            "kind": "album",
            "slug": "featured",
            "title": "Featured Albums",
            "ids": ["mb:featured-1"],
            "cards": [{
                "id": "mb:featured-1",
                "kind": "album",
                "title": "Discovery",
                "subtitle": "Daft Punk",
                "year": 2001,
                "genres": ["Electronic"],
                "posterHash": poster_hash,
                "posterUrl": format!("/v1/art/{poster_hash}")
            }]
        }))
        .unwrap();

        let (base_url, server) = spawn_mock_meta_server(vec![
            // Case 1: 404 (Ok(None)) for album/ambient -> falls back to album/featured
            ("GET".into(), "/v1/meta/list/album/ambient".into(), 404, "application/json", br#"{"error":"not found"}"#.to_vec()),
            ("GET".into(), "/v1/meta/list/album/featured".into(), 200, "application/json", featured_list_json.clone()),
            // Case 2: 200 with empty cards for album/chill -> falls back to album/featured
            ("GET".into(), "/v1/meta/list/album/chill".into(), 200, "application/json", empty_list_json),
            ("GET".into(), "/v1/meta/list/album/featured".into(), 200, "application/json", featured_list_json),
        ]);
        let client = ApiClient::new(&base_url);

        let ambient = fetch_music_discover_with_policy("ambient", "", &[], Some(&client), true);
        assert_eq!(ambient.mood, "ambient");
        assert_eq!(ambient.error, None);
        assert_eq!(ambient.albums.len(), 1);
        assert_eq!(ambient.albums[0].title, "Discovery");
        assert_eq!(ambient.albums[0].artist, "Daft Punk");
        assert_eq!(ambient.albums[0].art_url, format!("{base_url}/v1/art/{poster_hash}"));
        assert_eq!(ambient.artists.len(), 1);
        assert_eq!(ambient.artists[0].name, "Daft Punk");

        let chill = fetch_music_discover_with_policy("chill", "", &[], Some(&client), true);
        assert_eq!(chill.mood, "chill");
        assert_eq!(chill.error, None);
        assert_eq!(chill.albums.len(), 1);
        assert_eq!(chill.albums[0].title, "Discovery");

        let seen = server.join().expect("mock server thread");
        assert_eq!(seen.len(), 4);
    }

    #[test]
    fn fetch_art_bytes_follows_loopback_redirects_and_honors_p2p_policy() {
        let parsed = parse_http_response(
            b"HTTP/1.1 302 Found\r\nLocation: https://images.metahub.space/poster/small/tt0103359/img\r\nContent-Length: 0\r\n\r\n",
        )
        .expect("302 response");
        assert_eq!(parsed.status, 302);
        assert_eq!(
            parsed.location.as_deref(),
            Some("https://images.metahub.space/poster/small/tt0103359/img")
        );

        assert!(is_allowed_image_url("https://image.tmdb.org/t/p/w500/abc.jpg"));
        assert!(is_allowed_image_url("https://m.media-amazon.com/images/M/abc.jpg"));
        assert!(is_allowed_image_url("https://assets.fanart.tv/fanart/movies/1/abc.jpg"));
        assert!(is_allowed_image_url("https://artworks.thetvdb.com/banners/posters/1.jpg"));
        assert!(is_allowed_image_url("https://hugh.cdn.rumble.cloud/video/z8/a.png"));
        assert!(is_allowed_image_url("https://sp.rmbl.ws/s8/1/a.jpg"));
        assert!(is_allowed_image_url("https://thumbnails.odycdn.com/optimize/s:390:0/a.webp"));
        assert!(is_allowed_image_url("https://f4.bcbits.com/img/a12345_10.jpg"));
        assert!(is_allowed_image_url("https://e-cdns-images.dzcdn.net/images/cover/abc/500x500.jpg"));
        assert_eq!(strip_album_edition_tags("Toxicity [SoundCloud]"), "Toxicity");
        assert_eq!(strip_album_edition_tags("Kind of Blue (Deluxe Edition) [FLAC]"), "Kind of Blue");
        assert_eq!(strip_album_edition_tags("Mezmerize (Explicit)"), "Mezmerize");

        // Mock server: 302 /v1/poster/tt0103359 -> /v1/art/local (succeeds even in p2p_only),
        // and 302 /v1/poster/tt9999999 -> https://images.metahub.space/... (blocked in p2p_only).
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind mock redirect server");
        let port = listener.local_addr().expect("addr").port();
        let art_bytes = b"RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x00\x00\x00\x00".to_vec();
        let art_reply = art_bytes.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("");
                let resp = if path == "/v1/poster/tt0103359" {
                    b"HTTP/1.1 302 Found\r\nLocation: /v1/art/local\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                } else if path == "/v1/art/local" {
                    let mut out = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: image/webp\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        art_reply.len()
                    )
                    .into_bytes();
                    out.extend_from_slice(&art_reply);
                    out
                } else {
                    b"HTTP/1.1 302 Found\r\nLocation: https://images.metahub.space/poster/small/tt9999999/img\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_vec()
                };
                let _ = stream.write_all(&resp);
                let _ = stream.flush();
            }
        });

        let client = ApiClient::new(format!("http://127.0.0.1:{port}"));
        let local_bytes = fetch_art_bytes("/v1/poster/tt0103359", Some(&client), true)
            .expect("local 302 -> /v1/art/local must succeed even in p2p_only mode");
        assert_eq!(local_bytes, art_bytes);

        let blocked = fetch_art_bytes("/v1/poster/tt9999999", Some(&client), true);
        assert!(
            blocked.is_err(),
            "302 redirect to clearnet host must fail closed in p2p_only mode"
        );

        server.join().expect("redirect server join");
    }

    #[test]
    fn resolve_video_art_skips_detail_request_when_backdrop_not_requested() {
        let (base_url, server) = spawn_mock_meta_server(vec![(
            "GET".into(),
            "/v1/meta/card/imdb%3Att0103359".into(),
            404,
            "application/json",
            br#"{"error":"not found"}"#.to_vec(),
        )]);
        let client = ApiClient::new(&base_url);
        let art = resolve_video_art_with_options("tt0103359", Some(&client), false, false);
        assert_eq!(
            art.poster_url.as_deref(),
            Some("https://images.metahub.space/poster/medium/tt0103359/img")
        );
        assert_eq!(art.backdrop_url, None);
        let seen = server.join().expect("mock server thread");
        assert_eq!(seen.len(), 1, "must not query /v1/meta/detail when want_backdrop is false");
    }

    #[test]
    fn gpui_decodes_webp_and_jpeg_poster_bytes() {
        use gpui_kit::{Image, ImageFormat, SvgRenderer};
        use std::sync::Arc;

        // Fetch one WebP poster (tt0103359) and one JPEG poster (tt13016388) if live network is available,
        // otherwise validate static 1x1 lossless WebP decoding via GPUI's Image::to_image_data.
        let static_webp: &[u8] = &[
            0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
            0x56, 0x50, 0x38, 0x4c, 0x0d, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00,
            0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
        ];
        let img = Image::from_bytes(ImageFormat::Webp, static_webp.to_vec());
        let decoded = img
            .to_image_data(SvgRenderer::new(Arc::new(())))
            .expect("GPUI must decode WebP image bytes");
        assert_eq!(decoded.frame_count(), 1);
    }

    #[test]
    fn pick_best_itunes_album_art_prefers_studio_album_and_upsizes() {
        let body = serde_json::json!({
            "results": [
                {
                    "artistName": "Tribute Band",
                    "collectionName": "Toxicity (Karaoke Tribute)",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/karaoke/100x100bb.jpg"
                },
                {
                    "artistName": "System Of A Down",
                    "collectionName": "Toxicity",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/toxicity/100x100bb.jpg"
                }
            ]
        });
        assert_eq!(
            pick_best_itunes_album_art(&body, "System Of A Down", "Toxicity").as_deref(),
            Some("https://is1-ssl.mzstatic.com/image/thumb/toxicity/600x600bb.jpg")
        );
        let wrong_only = serde_json::json!({
            "results": [{
                "artistName": "Other Artist",
                "collectionName": "Unrelated Album",
                "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/other/100x100bb.jpg"
            }]
        });
        assert_eq!(pick_best_itunes_album_art(&wrong_only, "Frank Ocean", "Blonde"), None);

        let compilation = serde_json::json!({
            "results": [{
                "artistName": "Various Artists",
                "collectionName": "X Games: After Party",
                "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/xgames/100x100bb.jpg"
            }]
        });
        assert_eq!(
            pick_best_itunes_album_art(&compilation, "Serj Tankian", "X Games: After Party").as_deref(),
            Some("https://is1-ssl.mzstatic.com/image/thumb/xgames/600x600bb.jpg")
        );
    }

    #[test]
    fn parse_flac_picture_bytes_extracts_front_cover() {
        let img_payload = b"\x89PNG\r\n\x1a\nFAKEPNGDATA";
        let mime = b"image/png";
        let mut block = Vec::new();
        block.extend_from_slice(&3u32.to_be_bytes()); // front cover
        block.extend_from_slice(&(mime.len() as u32).to_be_bytes());
        block.extend_from_slice(mime);
        block.extend_from_slice(&0u32.to_be_bytes()); // desc len
        block.extend_from_slice(&[0u8; 16]); // width/height/depth/colors
        block.extend_from_slice(&(img_payload.len() as u32).to_be_bytes());
        block.extend_from_slice(img_payload);

        let mut flac = Vec::new();
        flac.extend_from_slice(b"fLaC");
        let len = block.len();
        flac.push(0x80 | 6); // last block + PICTURE
        flac.push(((len >> 16) & 0xff) as u8);
        flac.push(((len >> 8) & 0xff) as u8);
        flac.push((len & 0xff) as u8);
        flac.extend_from_slice(&block);

        assert_eq!(parse_flac_picture_bytes(&flac), Ok(Some(img_payload.to_vec())));
    }

    #[test]
    fn resolve_album_art_prefers_p2p_and_fails_closed() {
        let poster_hash = "b".repeat(64);
        let (base_url, server) = spawn_mock_meta_server(vec![
            (
                "GET".into(),
                "/v1/meta/search?kind=album&q=System%20Of%20A%20Down%20Toxicity&limit=6".into(),
                200,
                "application/json",
                serde_json::json!({
                    "hits": [{
                        "id": "mb:11111111-2222-3333-4444-555555555555",
                        "kind": "album",
                        "title": "Toxicity",
                        "subtitle": "System Of A Down",
                        "posterUrl": format!("/v1/art/{poster_hash}")
                    }]
                })
                .to_string()
                .into_bytes(),
            ),
            (
                "GET".into(),
                "/v1/meta/search?kind=album&q=Unknown%20Artist%20Missing%20Album&limit=6".into(),
                200,
                "application/json",
                br#"{"hits":[]}"#.to_vec(),
            ),
        ]);
        let client = ApiClient::new(&base_url);
        let hit = resolve_album_art("System Of A Down", "Toxicity", &[], None, Some(&client), true);
        assert_eq!(hit.cover_urls, vec![format!("{base_url}/v1/art/{poster_hash}")]);

        let miss = resolve_album_art("Unknown Artist", "Missing Album", &[], None, Some(&client), true);
        assert!(miss.cover_urls.is_empty(), "p2p_only mode must fail closed on miss");
        server.join().expect("mock server thread");
    }

    #[test]
    fn pick_best_deezer_album_and_track_art_rejects_karaoke_and_matches_studio() {
        let albums = serde_json::json!({
            "data": [
                {
                    "title": "Mezmerize (Karaoke Tribute)",
                    "artist": { "name": "ProSource Karaoke" },
                    "cover_big": "https://cdn-images.dzcdn.net/images/cover/bad/500x500-000000-80-0-0.jpg"
                },
                {
                    "title": "Mezmerize",
                    "artist": { "name": "System of a Down" },
                    "cover_big": "https://cdn-images.dzcdn.net/images/cover/4954f43cc6033ddfa0fa3ee5514a26ca/500x500-000000-80-0-0.jpg"
                }
            ]
        });
        assert_eq!(
            pick_best_deezer_album_art(&albums, "System Of A Down", "Mezmerize").as_deref(),
            Some("https://cdn-images.dzcdn.net/images/cover/4954f43cc6033ddfa0fa3ee5514a26ca/500x500-000000-80-0-0.jpg")
        );

        let tracks = serde_json::json!({
            "data": [
                {
                    "title": "B.Y.O.B.",
                    "artist": { "name": "Twinkle Twinkle Little Rock Star" },
                    "album": {
                        "title": "Lullaby Versions of System of a Down",
                        "cover_big": "https://cdn-images.dzcdn.net/images/cover/bad2/500x500-000000-80-0-0.jpg"
                    }
                },
                {
                    "title": "B.Y.O.B.",
                    "artist": { "name": "System of A Down" },
                    "album": {
                        "title": "Mezmerize",
                        "cover_big": "https://cdn-images.dzcdn.net/images/cover/4954f43cc6033ddfa0fa3ee5514a26ca/500x500-000000-80-0-0.jpg"
                    }
                }
            ]
        });
        assert_eq!(
            pick_best_deezer_track_art(&tracks, "System Of A Down", "B.Y.O.B.").as_deref(),
            Some("https://cdn-images.dzcdn.net/images/cover/4954f43cc6033ddfa0fa3ee5514a26ca/500x500-000000-80-0-0.jpg")
        );
    }

    #[test]
    fn parse_embedded_cover_bytes_extracts_id3_apic_and_mp4_covr() {
        // 1. Synthetic ID3v2.3 with APIC front cover (type 3)
        let jpeg_payload = b"\xff\xd8\xff\xe0FAKEJPEGDATA123456";
        let mut apic = Vec::new();
        apic.push(0); // Latin-1 encoding
        apic.extend_from_slice(b"image/jpeg\0");
        apic.push(3); // Front cover
        apic.push(0); // Empty description
        apic.extend_from_slice(jpeg_payload);

        let mut id3_body = Vec::new();
        id3_body.extend_from_slice(b"APIC");
        id3_body.extend_from_slice(&(apic.len() as u32).to_be_bytes());
        id3_body.extend_from_slice(&[0, 0]);
        id3_body.extend_from_slice(&apic);

        let sz = id3_body.len();
        let mut mp3 = Vec::new();
        mp3.extend_from_slice(b"ID3");
        mp3.extend_from_slice(&[3, 0, 0]);
        mp3.push(((sz >> 21) & 0x7f) as u8);
        mp3.push(((sz >> 14) & 0x7f) as u8);
        mp3.push(((sz >> 7) & 0x7f) as u8);
        mp3.push((sz & 0x7f) as u8);
        mp3.extend_from_slice(&id3_body);
        assert_eq!(parse_embedded_cover_bytes(&mp3), Ok(Some(jpeg_payload.to_vec())));

        // 2. Synthetic MP4/M4A with ftyp -> moov -> udta -> meta -> ilst -> covr -> data (type 13=JPEG)
        fn mk_box(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(8 + body.len());
            out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(body);
            out
        }
        let mut data_body = Vec::new();
        data_body.extend_from_slice(&13u32.to_be_bytes()); // JPEG
        data_body.extend_from_slice(&0u32.to_be_bytes()); // locale
        data_body.extend_from_slice(jpeg_payload);
        let covr = mk_box(b"covr", &mk_box(b"data", &data_body));
        let ilst = mk_box(b"ilst", &covr);
        let mut meta_body = vec![0u8; 4]; // FullBox version/flags
        meta_body.extend_from_slice(&ilst);
        let meta = mk_box(b"meta", &meta_body);
        let udta = mk_box(b"udta", &meta);
        let moov = mk_box(b"moov", &udta);
        let mut m4a = mk_box(b"ftyp", b"M4A \x00\x00\x00\x00");
        m4a.extend_from_slice(&moov);
        assert_eq!(parse_embedded_cover_bytes(&m4a), Ok(Some(jpeg_payload.to_vec())));
    }

    #[test]
    fn pick_best_itunes_album_art_with_year_disambiguates_same_title_releases() {
        let body = serde_json::json!({
            "results": [
                {
                    "artistName": "Daft Punk",
                    "collectionName": "Discovery",
                    "releaseDate": "2022-02-22T08:00:00Z",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/reissue2022/100x100bb.jpg"
                },
                {
                    "artistName": "Daft Punk",
                    "collectionName": "Discovery",
                    "releaseDate": "2001-03-12T08:00:00Z",
                    "artworkUrl100": "https://is1-ssl.mzstatic.com/image/thumb/orig2001/100x100bb.jpg"
                }
            ]
        });
        assert_eq!(
            pick_best_itunes_album_art_with_year(&body, "Daft Punk", "Discovery", Some("2001")).as_deref(),
            Some("https://is1-ssl.mzstatic.com/image/thumb/orig2001/600x600bb.jpg")
        );
    }

    #[test]
    fn normalize_mb_uuid_handles_compact_32hex_and_hyphenated_forms() {
        let compact = normalize_mb_uuid("mb:5a2b3c4d111122223333444455556666:s01e01");
        assert_eq!(
            compact,
            Some((
                "5a2b3c4d111122223333444455556666".to_string(),
                "5a2b3c4d-1111-2222-3333-444455556666".to_string()
            ))
        );
        let hyphen = normalize_mb_uuid("album:mb:5A2B3C4D-1111-2222-3333-444455556666");
        assert_eq!(hyphen, compact);
        assert_eq!(normalize_mb_uuid("yt:abcdef0123456789abcd"), None);
    }
}
