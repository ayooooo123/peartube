// Generated from spec/ipc-routes.json.
// Do not edit by hand; run `node scripts/gen-ipc-routes.mjs`.
#![forbid(unsafe_code)]

use crate::api::percent_decode;
use serde_json::{Map, Value, json};

#[derive(Clone, Copy)]
enum ExactMode { Empty, Body, Query }

#[derive(Clone, Copy)]
enum PatternMode { Only, WrapBody, MergeBody, MergeQuery, TwoSeg }

const EXACT_ROUTES: &[(&str, &str, &str, ExactMode)] = &[
    ("GET", "/v1/settings", "settings.get", ExactMode::Empty),
    ("PUT", "/v1/settings", "settings.update", ExactMode::Body),
    ("POST", "/v1/identify", "identify", ExactMode::Body),
    ("POST", "/v1/acquire", "acquire", ExactMode::Body),
    ("GET", "/v1/jobs", "jobs.list", ExactMode::Empty),
    ("POST", "/v1/jobs/resume", "jobs.resume", ExactMode::Empty),
    ("GET", "/v1/plugins", "plugins.list", ExactMode::Empty),
    ("POST", "/v1/mirror", "mirror.run", ExactMode::Body),
    ("GET", "/v1/discover/creators", "discover.creators.list", ExactMode::Empty),
    ("GET", "/v1/discover/creators/search", "discover.creators.search", ExactMode::Query),
    ("POST", "/v1/discover/creators", "discover.creators.add", ExactMode::Body),
    ("GET", "/v1/discover/feed", "discover.feed", ExactMode::Query),
    ("POST", "/v1/discover/browse", "discover.browse", ExactMode::Body),
    ("POST", "/v1/discover/watch", "discover.watch", ExactMode::Body),
    ("POST", "/v1/discover/audio", "discover.audio", ExactMode::Body),
    ("POST", "/v1/discover/channel", "discover.channel", ExactMode::Body),
    ("GET", "/v1/discover/album-art", "discover.albumArt", ExactMode::Query),
    ("POST", "/v1/discover/album-art", "discover.albumArt", ExactMode::Body),
    ("GET", "/v1/discover/music", "discover.music", ExactMode::Query),
    ("POST", "/v1/discover/music", "discover.music", ExactMode::Body),
    ("GET", "/v1/discover/music/artist", "discover.music.artist", ExactMode::Query),
    ("GET", "/v1/discover/music/album", "discover.music.album", ExactMode::Query),
    ("POST", "/v1/discover/music/radio", "discover.music.radio", ExactMode::Body),
    ("GET", "/v1/discover/music/track-meta", "discover.music.trackMeta", ExactMode::Query),
    ("GET", "/v1/discover/spelling", "discover.spelling", ExactMode::Query),
    ("GET", "/v1/discover/actor-headshot", "discover.actorHeadshot", ExactMode::Query),
    ("GET", "/v1/external/config", "external.config.get", ExactMode::Empty),
    ("PUT", "/v1/external/config", "external.config.put", ExactMode::Body),
    ("POST", "/v1/external/test", "external.test", ExactMode::Body),
    ("POST", "/v1/external/search", "external.search", ExactMode::Body),
    ("POST", "/v1/external/resolve", "external.resolve", ExactMode::Body),
    ("POST", "/v1/external/refresh", "external.refresh", ExactMode::Body),
    ("POST", "/v1/external/play", "external.play", ExactMode::Body),
    ("POST", "/v1/external/prewarm", "external.prewarm", ExactMode::Body),
    ("POST", "/v1/external/save", "external.save", ExactMode::Body),
    ("GET", "/v1/catalog/browse", "catalog.browse", ExactMode::Query),
    ("GET", "/v1/catalog/shelves", "catalog.shelves", ExactMode::Query),
    ("POST", "/v1/catalog/shelves", "catalog.shelves", ExactMode::Body),
    ("GET", "/v1/meta/sources", "meta.sources.list", ExactMode::Empty),
    ("POST", "/v1/meta/sources", "meta.sources.add", ExactMode::Body),
    ("GET", "/v1/meta/search", "meta.search", ExactMode::Query),
    ("GET", "/v1/meta/segments", "meta.segments", ExactMode::Query),
    ("POST", "/v1/meta/cache", "meta.cache", ExactMode::Body),
    ("GET", "/v1/chromecast/devices", "chromecast.devices", ExactMode::Empty),
    ("POST", "/v1/chromecast/discover", "chromecast.discover", ExactMode::Body),
    ("GET", "/v1/chromecast/status", "chromecast.status", ExactMode::Empty),
    ("POST", "/v1/chromecast/play", "chromecast.play", ExactMode::Body),
    ("POST", "/v1/chromecast/control", "chromecast.control", ExactMode::Body),
    ("POST", "/v1/chromecast/stop", "chromecast.stop", ExactMode::Empty),
    ("GET", "/v1/identity", "identity.get", ExactMode::Empty),
    ("POST", "/v1/identity/ensure-vault", "identity.ensureVault", ExactMode::Empty),
    ("GET", "/v1/pair/status", "pair.status", ExactMode::Empty),
    ("POST", "/v1/pair/start", "pair.start", ExactMode::Body),
    ("POST", "/v1/pair/cancel", "pair.cancel", ExactMode::Body),
    ("POST", "/v1/pair/accept", "pair.accept", ExactMode::Body),
    ("POST", "/v1/pair/approve", "pair.approve", ExactMode::Body),
    ("POST", "/v1/pair/deny", "pair.deny", ExactMode::Body),
    ("POST", "/v1/pair/join", "pair.join", ExactMode::Body),
];

const PATTERN_ROUTES: &[(&str, &str, &str, &str, &str, &str, PatternMode)] = &[
    ("GET", "/v1/jobs/", "", "jobs.get", "id", "", PatternMode::Only),
    ("DELETE", "/v1/jobs/", "", "jobs.delete", "id", "", PatternMode::Only),
    ("POST", "/v1/jobs/", "/retry", "jobs.retry", "id", "", PatternMode::Only),
    ("POST", "/v1/plugins/", "/run", "plugins.run", "name", "", PatternMode::WrapBody),
    ("POST", "/v1/providers/", "/search", "providers.search", "name", "", PatternMode::MergeBody),
    ("POST", "/v1/providers/", "/browse", "providers.browse", "name", "", PatternMode::MergeBody),
    ("POST", "/v1/providers/", "/mirror", "providers.mirror", "name", "", PatternMode::MergeBody),
    ("DELETE", "/v1/discover/creators/", "", "discover.creators.delete", "id", "", PatternMode::Only),
    ("GET", "/v1/catalog/title/", "", "catalog.title", "id", "", PatternMode::MergeQuery),
    ("GET", "/v1/catalog/similar/", "", "catalog.similar", "id", "", PatternMode::MergeQuery),
    ("DELETE", "/v1/meta/sources/", "", "meta.sources.delete", "key", "", PatternMode::Only),
    ("GET", "/v1/meta/card/", "", "meta.card", "id", "", PatternMode::Only),
    ("GET", "/v1/meta/detail/", "", "meta.detail", "id", "", PatternMode::Only),
    ("GET", "/v1/meta/list/", "", "meta.list", "kind", "slug", PatternMode::TwoSeg),
];

pub fn parse_query_params(raw_query: &str) -> Map<String, Value> {
    let mut map = Map::new();
    for pair in raw_query.split('&').filter(|p| !p.is_empty()) {
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        let (key, val) = (percent_decode(k), percent_decode(v));
        if matches!(key.as_str(), "refresh" | "specsOnly" | "skipLocalMeta") {
            map.insert(key, Value::Bool(val == "1" || val.eq_ignore_ascii_case("true")));
        } else if matches!(key.as_str(), "limit" | "skip" | "offset" | "itemLimit") && let Ok(n) = val.parse::<u64>() {
            map.insert(key, Value::Number(n.into()));
        } else {
            map.insert(key, Value::String(val));
        }
    }
    map
}

pub fn map_route_to_hrpc(method: &str, raw_path: &str, body: Option<&Value>) -> Option<(&'static str, Value)> {
    let verb = method.to_ascii_uppercase();
    let (raw_base, query_str) = raw_path.split_once('?').unwrap_or((raw_path, ""));
    let owned_path;
    let path = if raw_base.starts_with('/') { raw_base } else { owned_path = format!("/{raw_base}"); owned_path.as_str() };
    let payload = body.cloned().unwrap_or_else(|| json!({}));

    for &(m, p, rpc, mode) in EXACT_ROUTES {
        if verb == m && path == p {
            return Some((rpc, match mode {
                ExactMode::Empty => json!({}),
                ExactMode::Body => payload,
                ExactMode::Query => Value::Object(parse_query_params(query_str)),
            }));
        }
    }

    for &(m, prefix, suffix, rpc, p1, p2, mode) in PATTERN_ROUTES {
        if verb != m { continue; }
        let Some(rest) = path.strip_prefix(prefix) else { continue; };
        if matches!(mode, PatternMode::TwoSeg) {
            if let Some((a, b)) = rest.split_once('/') && !a.is_empty() && !b.is_empty() {
                return Some((rpc, json!({ p1: percent_decode(a), p2: percent_decode(b) })));
            }
            continue;
        }
        let raw = if suffix.is_empty() {
            rest
        } else if let Some(trimmed) = rest.strip_suffix(suffix) && !trimmed.contains('/') {
            trimmed
        } else {
            continue;
        };
        if raw.is_empty() { continue; }
        let val = percent_decode(raw);
        return Some((rpc, match mode {
            PatternMode::Only => json!({ p1: val }),
            PatternMode::WrapBody => json!({ p1: val, "params": payload }),
            PatternMode::MergeBody => {
                let mut map = match payload { Value::Object(m) => m, _ => Map::new() };
                map.insert(p1.into(), Value::String(val));
                Value::Object(map)
            }
            PatternMode::MergeQuery => {
                let mut map = parse_query_params(query_str);
                map.insert(p1.into(), Value::String(val));
                Value::Object(map)
            }
            PatternMode::TwoSeg => unreachable!(),
        }));
    }
    None
}
