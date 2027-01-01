// Generated from spec/ipc-routes.json.
// Do not edit by hand; run `node scripts/gen-ipc-routes.mjs`.
import Foundation

private let ipcBoolQueryKeys: Set<String> = ["refresh", "specsOnly", "skipLocalMeta"]
private let ipcIntQueryKeys: Set<String> = ["limit", "skip", "offset", "itemLimit"]

// Mode: 0 = empty, 1 = body, 2 = query
private let ipcExactRoutes: [String: (String, Int)] = [
    "GET /v1/settings": ("settings.get", 0),
    "PUT /v1/settings": ("settings.update", 1),
    "POST /v1/identify": ("identify", 1),
    "POST /v1/acquire": ("acquire", 1),
    "GET /v1/jobs": ("jobs.list", 0),
    "POST /v1/jobs/resume": ("jobs.resume", 0),
    "GET /v1/plugins": ("plugins.list", 0),
    "POST /v1/mirror": ("mirror.run", 1),
    "GET /v1/discover/creators": ("discover.creators.list", 0),
    "GET /v1/discover/creators/search": ("discover.creators.search", 2),
    "POST /v1/discover/creators": ("discover.creators.add", 1),
    "GET /v1/discover/feed": ("discover.feed", 2),
    "POST /v1/discover/browse": ("discover.browse", 1),
    "POST /v1/discover/watch": ("discover.watch", 1),
    "POST /v1/discover/audio": ("discover.audio", 1),
    "POST /v1/discover/channel": ("discover.channel", 1),
    "GET /v1/discover/album-art": ("discover.albumArt", 2),
    "POST /v1/discover/album-art": ("discover.albumArt", 1),
    "GET /v1/discover/music": ("discover.music", 2),
    "POST /v1/discover/music": ("discover.music", 1),
    "GET /v1/discover/music/artist": ("discover.music.artist", 2),
    "GET /v1/discover/music/album": ("discover.music.album", 2),
    "POST /v1/discover/music/radio": ("discover.music.radio", 1),
    "GET /v1/discover/music/track-meta": ("discover.music.trackMeta", 2),
    "GET /v1/discover/spelling": ("discover.spelling", 2),
    "GET /v1/discover/actor-headshot": ("discover.actorHeadshot", 2),
    "GET /v1/external/config": ("external.config.get", 0),
    "PUT /v1/external/config": ("external.config.put", 1),
    "POST /v1/external/test": ("external.test", 1),
    "POST /v1/external/search": ("external.search", 1),
    "POST /v1/external/resolve": ("external.resolve", 1),
    "POST /v1/external/refresh": ("external.refresh", 1),
    "POST /v1/external/play": ("external.play", 1),
    "POST /v1/external/prewarm": ("external.prewarm", 1),
    "POST /v1/external/save": ("external.save", 1),
    "GET /v1/catalog/browse": ("catalog.browse", 2),
    "GET /v1/catalog/shelves": ("catalog.shelves", 2),
    "POST /v1/catalog/shelves": ("catalog.shelves", 1),
    "GET /v1/meta/sources": ("meta.sources.list", 0),
    "POST /v1/meta/sources": ("meta.sources.add", 1),
    "GET /v1/meta/search": ("meta.search", 2),
    "GET /v1/meta/segments": ("meta.segments", 2),
    "POST /v1/meta/cache": ("meta.cache", 1),
    "GET /v1/chromecast/devices": ("chromecast.devices", 0),
    "POST /v1/chromecast/discover": ("chromecast.discover", 1),
    "GET /v1/chromecast/status": ("chromecast.status", 0),
    "POST /v1/chromecast/play": ("chromecast.play", 1),
    "POST /v1/chromecast/control": ("chromecast.control", 1),
    "POST /v1/chromecast/stop": ("chromecast.stop", 0),
    "GET /v1/identity": ("identity.get", 0),
    "POST /v1/identity/ensure-vault": ("identity.ensureVault", 0),
    "GET /v1/pair/status": ("pair.status", 0),
    "POST /v1/pair/start": ("pair.start", 1),
    "POST /v1/pair/cancel": ("pair.cancel", 1),
    "POST /v1/pair/accept": ("pair.accept", 1),
    "POST /v1/pair/approve": ("pair.approve", 1),
    "POST /v1/pair/deny": ("pair.deny", 1),
    "POST /v1/pair/join": ("pair.join", 1),
]

// Mode: 0 = only, 1 = wrapBody, 2 = mergeBody, 3 = mergeQuery, 4 = twoSeg
private let ipcPatternRoutes: [(verb: String, prefix: String, suffix: String, rpc: String, p1: String, p2: String, mode: Int)] = [
    ("GET", "/v1/jobs/", "", "jobs.get", "id", "", 0),
    ("DELETE", "/v1/jobs/", "", "jobs.delete", "id", "", 0),
    ("POST", "/v1/jobs/", "/retry", "jobs.retry", "id", "", 0),
    ("POST", "/v1/plugins/", "/run", "plugins.run", "name", "", 1),
    ("POST", "/v1/providers/", "/search", "providers.search", "name", "", 2),
    ("POST", "/v1/providers/", "/browse", "providers.browse", "name", "", 2),
    ("POST", "/v1/providers/", "/mirror", "providers.mirror", "name", "", 2),
    ("DELETE", "/v1/discover/creators/", "", "discover.creators.delete", "id", "", 0),
    ("GET", "/v1/catalog/title/", "", "catalog.title", "id", "", 3),
    ("GET", "/v1/catalog/similar/", "", "catalog.similar", "id", "", 3),
    ("DELETE", "/v1/meta/sources/", "", "meta.sources.delete", "key", "", 0),
    ("GET", "/v1/meta/card/", "", "meta.card", "id", "", 0),
    ("GET", "/v1/meta/detail/", "", "meta.detail", "id", "", 0),
    ("GET", "/v1/meta/list/", "", "meta.list", "kind", "slug", 4),
]

func normalizeLoopbackPath(_ path: String, percentEncodedTail: String? = nil) -> String {
    var out = path.hasPrefix("/") ? path : "/\(path)"
    if let tail = percentEncodedTail, !tail.isEmpty {
        if !out.hasSuffix("/") { out += "/" }
        out += tail
    }
    return out
}

private func ipcQueryItemsToParams(_ queryItems: [URLQueryItem]) -> [String: Any] {
    var out: [String: Any] = [:]
    for item in queryItems {
        let val = item.value ?? ""
        if ipcBoolQueryKeys.contains(item.name) {
            out[item.name] = (val == "1" || val.lowercased() == "true")
        } else if ipcIntQueryKeys.contains(item.name), let n = Int(val) {
            out[item.name] = n
        } else {
            out[item.name] = val
        }
    }
    return out
}

func mapLoopbackRouteToHRPC(
    method: String,
    path: String,
    queryItems: [URLQueryItem] = [],
    percentEncodedTail: String? = nil,
    body: [String: Any]? = nil
) -> (method: String, params: [String: Any])? {
    let verb = method.uppercased()
    let fullPath = normalizeLoopbackPath(path, percentEncodedTail: percentEncodedTail)
    let payload = body ?? [:]

    if let hit = ipcExactRoutes["\(verb) \(fullPath)"] {
        switch hit.1 {
        case 0: return (hit.0, [:])
        case 1: return (hit.0, payload)
        default: return (hit.0, ipcQueryItemsToParams(queryItems))
        }
    }

    for r in ipcPatternRoutes {
        guard verb == r.verb, fullPath.hasPrefix(r.prefix) else { continue }
        if r.mode == 4 {
            let rest = String(fullPath.dropFirst(r.prefix.count))
            guard let slash = rest.firstIndex(of: "/") else { continue }
            let a = String(rest[..<slash]), b = String(rest[rest.index(after: slash)...])
            if !a.isEmpty, !b.isEmpty {
                return (r.rpc, [r.p1: a.removingPercentEncoding ?? a, r.p2: b.removingPercentEncoding ?? b])
            }
            continue
        }
        guard r.suffix.isEmpty || fullPath.hasSuffix(r.suffix),
              fullPath.count > r.prefix.count + r.suffix.count else { continue }
        let raw = String(fullPath.dropFirst(r.prefix.count).dropLast(r.suffix.count))
        if raw.isEmpty || (!r.suffix.isEmpty && raw.contains("/")) { continue }
        let val = raw.removingPercentEncoding ?? raw
        switch r.mode {
        case 0: return (r.rpc, [r.p1: val])
        case 1: return (r.rpc, [r.p1: val, "params": payload])
        case 2:
            var merged = payload; merged[r.p1] = val
            return (r.rpc, merged)
        default:
            var params = ipcQueryItemsToParams(queryItems); params[r.p1] = val
            return (r.rpc, params)
        }
    }
    return nil
}
