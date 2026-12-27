import Foundation
import SwiftUI
import UIKit

// MARK: - Relay & External Stream Models

struct TvLibraryEntry: Identifiable, Hashable {
    let key: String
    let mediaId: String
    let title: String
    let year: String
    let season: Int?
    let episode: Int?
    let streamUrl: String
    let sizeBytes: Int64
    let isAudio: Bool
    let trackTitle: String
    let artist: String
    let album: String
    let artUrl: String

    init(
        key: String,
        mediaId: String,
        title: String,
        year: String,
        season: Int?,
        episode: Int?,
        streamUrl: String,
        sizeBytes: Int64,
        isAudio: Bool,
        trackTitle: String = "",
        artist: String = "",
        album: String = "",
        artUrl: String = ""
    ) {
        self.key = key
        self.mediaId = mediaId
        self.title = title
        self.year = year
        self.season = season
        self.episode = episode
        self.streamUrl = streamUrl
        self.sizeBytes = sizeBytes
        self.isAudio = isAudio
        self.trackTitle = trackTitle
        self.artist = artist
        self.album = album
        self.artUrl = artUrl
    }

    var id: String { key }
    var isSeries: Bool { season != nil || episode != nil }
    var episodeLabel: String {
        guard let season, let episode else { return "" }
        return String(format: "S%02dE%02d", season, episode)
    }
}

struct TvStreamCandidate: Identifiable, Hashable {
    let id: String
    let title: String
    let provider: String
    let quality: String
    let sizeText: String
    let cached: Bool
    let streamUrl: String
    var language: String = ""
    var availability: String = ""
}

struct TvRelayPeer: Identifiable, Hashable {
    let id: String
    let name: String
    let url: String
}

struct TvRelayStatus: Hashable {
    let connected: Bool
    let peers: Int
    let version: String
    let debridCount: Int
    let indexerCount: Int
}

// MARK: - Async Artwork Cache (NSCache + Request Deduplication)

@MainActor
final class TvArtworkCache {
    static let shared = TvArtworkCache()

    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 220
        c.totalCostLimit = 96 * 1024 * 1024
        return c
    }()
    private var inFlight: [String: Task<UIImage?, Never>] = [:]

    func cached(_ urlString: String) -> UIImage? {
        guard !urlString.isEmpty else { return nil }
        return cache.object(forKey: urlString as NSString)
    }

    func load(_ urlString: String) async -> UIImage? {
        let clean = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let url = URL(string: clean) else { return nil }
        if let hit = cache.object(forKey: clean as NSString) {
            return hit
        }
        if let existing = inFlight[clean] {
            return await existing.value
        }
        let task = Task<UIImage?, Never> {
            var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 12)
            req.assumesHTTP3Capable = false
            req.setValue(tvBrowserUserAgent, forHTTPHeaderField: "User-Agent")
            guard let (data, response) = try? await URLSession.shared.data(for: req),
                  let http = response as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode),
                  let img = UIImage(data: data) else {
                return nil
            }
            return img
        }
        inFlight[clean] = task
        let result = await task.value
        inFlight.removeValue(forKey: clean)
        if let result {
            let cost = Int(result.size.width * result.size.height * 4)
            cache.setObject(result, forKey: clean as NSString, cost: max(1, cost))
        }
        return result
    }
}

// MARK: - Bonjour LAN Relay Discovery

@MainActor
final class TvRelayDiscovery: NSObject, ObservableObject, NetServiceBrowserDelegate, NetServiceDelegate {
    @Published private(set) var discoveredRelays: [TvRelayPeer] = []

    private var browsers: [NetServiceBrowser] = []
    private var services: [String: NetService] = [:]

    func start() {
        stop()
        for serviceType in ["_peartube-cast._tcp.", "_peartube._tcp."] {
            let browser = NetServiceBrowser()
            browser.delegate = self
            browser.searchForServices(ofType: serviceType, inDomain: "local.")
            browsers.append(browser)
        }
    }

    func stop() {
        for browser in browsers {
            browser.delegate = nil
            browser.stop()
        }
        browsers.removeAll()
        for svc in services.values {
            svc.delegate = nil
            svc.stop()
        }
        services.removeAll()
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            let key = "\(service.name)|\(service.type)"
            self.services[key] = service
            service.delegate = self
            service.resolve(withTimeout: 8)
        }
    }

    nonisolated func netServiceDidResolveAddress(_ sender: NetService) {
        let host = sender.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ".")) ?? ""
        let port = sender.port > 0 ? sender.port : 8174
        let name = sender.name
        guard !host.isEmpty else { return }
        let url = "http://\(host):\(port)"
        Task { @MainActor in
            let peer = TvRelayPeer(id: url, name: name, url: url)
            if !self.discoveredRelays.contains(where: { $0.id == peer.id }) {
                self.discoveredRelays.append(peer)
            }
        }
    }
}

// MARK: - Unified Relay + Cinemeta Media Client

let tvBrowserUserAgent =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

actor TvMediaClient {
    private let session: URLSession
    private let cinemetaBase = "https://v3-cinemeta.strem.io"

    init(configuration config: URLSessionConfiguration = .default) {
        config.timeoutIntervalForRequest = 14
        config.timeoutIntervalForResource = 25
        config.waitsForConnectivity = false
        // Without an explicit user agent CFNetwork sends the bundle name; send a normal browser one.
        config.httpAdditionalHeaders = [
            "User-Agent": tvBrowserUserAgent
        ]
        self.session = URLSession(configuration: config)
    }

    // MARK: Catalog Browse (Relay first, Cinemeta direct fallback)

    func browseCatalog(
        relayUrl: String?,
        type: String,
        list: String = "top",
        genre: String = "",
        query: String = "",
        skip: Int = 0
    ) async -> [TvCatalogItem] {
        await catalogAnswer(relayUrl: relayUrl, type: type, list: list, genre: genre, query: query, skip: skip) ?? []
    }

    /// Movies and shows for a search, or nil when neither the relay nor the public catalog answered.
    func searchCatalog(relayUrl: String?, query: String) async -> [TvCatalogItem]? {
        async let movies = catalogAnswer(relayUrl: relayUrl, type: "movie", list: "top", genre: "", query: query, skip: 0)
        async let series = catalogAnswer(relayUrl: relayUrl, type: "series", list: "top", genre: "", query: query, skip: 0)
        let answers = await [movies, series].compactMap { $0 }
        return answers.isEmpty ? nil : answers.flatMap { $0 }
    }

    private func catalogAnswer(
        relayUrl: String?,
        type: String,
        list: String,
        genre: String,
        query: String,
        skip: Int
    ) async -> [TvCatalogItem]? {
        var relayItems: [TvCatalogItem]?
        if let relay = cleanBase(relayUrl) {
            relayItems = await fetchRelayCatalog(relay: relay, type: type, list: list, genre: genre, query: query, skip: skip)
            if let relayItems, !relayItems.isEmpty { return relayItems }
        }
        return await fetchCinemetaCatalog(type: type, list: list, genre: genre, query: query, skip: skip) ?? relayItems
    }

    func fetchTitleDetail(relayUrl: String?, imdbId: String, type: String) async -> TvCatalogDetail? {
        let cleanImdb = TvArtworkURL.extractImdbId(imdbId) ?? imdbId
        if let relay = cleanBase(relayUrl),
           let detail = await fetchRelayDetail(relay: relay, imdbId: cleanImdb, type: type) {
            return detail
        }
        return await fetchCinemetaDetail(imdbId: cleanImdb, type: type)
    }

    /// Relay Similar list. `provisional` is true when the engine's list is not final (film-series
    /// lookup pending, sources degraded); nil means the relay was not reached.
    func fetchSimilarCatalog(
        relayUrl: String?,
        imdbId: String,
        type: String,
        limit: Int = 18
    ) async -> (items: [TvCatalogItem], provisional: Bool)? {
        let cleanImdb = TvArtworkURL.extractImdbId(imdbId) ?? imdbId
        guard !cleanImdb.isEmpty, let relay = cleanBase(relayUrl) else { return nil }
        return await fetchRelaySimilar(relay: relay, imdbId: cleanImdb, type: type, limit: limit)
    }

    // MARK: Relay Endpoints

    func fetchRelayStatus(relayUrl: String?) async -> TvRelayStatus {
        guard let relay = cleanBase(relayUrl),
              let url = URL(string: "\(relay)/v1/status") else {
            return TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
        }
        guard let json = await getJSONDict(url: url, timeout: 6) else {
            return TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
        }
        let peers = (json["peers"] as? NSNumber)?.intValue ?? 0
        let version = (json["version"] as? String) ?? ""
        var debridCount = 0
        var indexerCount = 0
        if let extUrl = URL(string: "\(relay)/v1/external/config"),
           let extJson = await getJSONDict(url: extUrl, timeout: 6),
           let caps = extJson["capabilities"] as? [String: Any] {
            debridCount = (caps["debridCount"] as? NSNumber)?.intValue ?? 0
            indexerCount = (caps["indexerCount"] as? NSNumber)?.intValue ?? 0
        }
        return TvRelayStatus(
            connected: true,
            peers: peers,
            version: version,
            debridCount: debridCount,
            indexerCount: indexerCount
        )
    }

    func fetchLibraryEntries(relayUrl: String?) async -> [TvLibraryEntry] {
        guard let relay = cleanBase(relayUrl),
              let url = URL(string: "\(relay)/v1/entries") else {
            return []
        }
        guard let data = await getData(url: url, timeout: 10),
              let raw = try? JSONSerialization.jsonObject(with: data) else {
            return []
        }
        let array: [[String: Any]]
        if let list = raw as? [[String: Any]] {
            array = list
        } else if let dict = raw as? [String: Any], let list = dict["entries"] as? [[String: Any]] {
            array = list
        } else {
            return []
        }
        return array.compactMap { row in
            let key = (row["key"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let title = (row["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !key.isEmpty, !title.isEmpty else { return nil }
            let mediaId = (row["id"] as? String) ?? key
            let year = (row["year"] as? String) ?? ((row["year"] as? NSNumber)?.stringValue ?? "")
            let season = (row["season"] as? NSNumber)?.intValue
            let episode = (row["episode"] as? NSNumber)?.intValue
            let rawStream = (row["streamUrl"] as? String) ?? "/v1/blob?key=\(key)"
            let resolvedStream = TvArtworkURL.resolveLoopbackURL(rawStream, relayUrl: relay)
            let size = (row["size"] as? NSNumber)?.int64Value ?? 0
            let musicObj = row["music"] as? [String: Any]
            let music = musicObj != nil
            let trackTitle = (musicObj?["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let artist = (musicObj?["artist"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let artUrl = (musicObj?["artUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return TvLibraryEntry(
                key: key,
                mediaId: mediaId,
                title: title,
                year: year,
                season: season,
                episode: episode,
                streamUrl: resolvedStream,
                sizeBytes: size,
                isAudio: music,
                trackTitle: trackTitle,
                artist: artist,
                album: music ? title : "",
                artUrl: artUrl
            )
        }
    }

    /// Sources for a title. Empty without a relay; nil when the relay did not answer.
    func searchSources(
        relayUrl: String?,
        imdbId: String,
        type: String,
        title: String,
        year: Int?,
        season: Int?,
        episode: Int?
    ) async -> [TvStreamCandidate]? {
        guard let relay = cleanBase(relayUrl),
              let url = URL(string: "\(relay)/v1/external/search") else {
            return []
        }
        var payload: [String: Any] = [
            "imdbId": imdbId,
            "type": type,
            "title": title
        ]
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        guard let json = await postJSONDict(url: url, body: payload, timeout: 20) else { return nil }
        let rows = (json["candidates"] as? [[String: Any]]) ?? (json["streams"] as? [[String: Any]]) ?? []
        return rows.enumerated().map { idx, row in
            let cid = (row["id"] as? String) ?? "cand_\(idx)"
            let rawTitle = (row["title"] as? String) ?? (row["name"] as? String) ?? title
            let provider = (row["provider"] as? String) ?? (row["source"] as? String) ?? "External"
            let sizeBytes = (row["sizeBytes"] as? NSNumber)?.int64Value ?? (row["size"] as? NSNumber)?.int64Value ?? 0
            let sizeText = sizeBytes > 0
                ? ByteCountFormatter.string(fromByteCount: sizeBytes, countStyle: .binary)
                : ""
            let cached = (row["cached"] as? Bool) ?? false
            let rawStream = (row["streamUrl"] as? String) ?? (row["url"] as? String) ?? ""
            let streamUrl = TvArtworkURL.resolveLoopbackURL(rawStream, relayUrl: relay)
            return TvStreamCandidate(
                id: cid,
                title: rawTitle,
                provider: provider,
                quality: TvSourceLogic.quality(
                    resolution: TvFacts.text(row["resolution"]),
                    quality: TvFacts.text(row["quality"])
                ),
                sizeText: sizeText,
                cached: cached,
                streamUrl: streamUrl,
                language: TvSourceLogic.language(inRelease: rawTitle),
                availability: TvSourceLogic.availability(
                    kind: TvFacts.text(row["kind"]),
                    cached: cached,
                    rejected: (row["rejected"] as? Bool) ?? false,
                    relays: (row["relays"] as? NSNumber)?.intValue ?? 0,
                    seeders: (row["seeders"] as? NSNumber)?.intValue ?? 0
                )
            )
        }
    }

    func resolveStreamPlay(
        relayUrl: String?,
        imdbId: String,
        type: String,
        title: String,
        year: Int?,
        season: Int?,
        episode: Int?,
        candidateId: String? = nil
    ) async -> (streamUrl: String, provider: String)? {
        guard let relay = cleanBase(relayUrl),
              let url = URL(string: "\(relay)/v1/external/play") else {
            return nil
        }
        var payload: [String: Any] = [
            "imdbId": imdbId,
            "type": type,
            "title": title
        ]
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }
        guard let json = await postJSONDict(url: url, body: payload, timeout: 30) else { return nil }
        let rawUrl = (json["streamUrl"] as? String) ?? (json["url"] as? String) ?? ""
        let resolved = TvArtworkURL.resolveLoopbackURL(rawUrl, relayUrl: relay)
        guard !resolved.isEmpty else { return nil }
        let provider = (json["provider"] as? String) ?? "Relay"
        return (resolved, provider)
    }

    // MARK: Private Relay Parsers

    private func fetchRelayCatalog(
        relay: String,
        type: String,
        list: String,
        genre: String,
        query: String,
        skip: Int
    ) async -> [TvCatalogItem]? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/browse") else { return nil }
        var items = [
            URLQueryItem(name: "type", value: type),
            URLQueryItem(name: "list", value: list)
        ]
        if !genre.isEmpty { items.append(URLQueryItem(name: "genre", value: genre)) }
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        if skip > 0 { items.append(URLQueryItem(name: "skip", value: String(skip))) }
        comps.queryItems = items
        guard let url = comps.url,
              let json = await getJSONDict(url: url, timeout: 10),
              let rows = (json["items"] as? [[String: Any]]) ?? (json["metas"] as? [[String: Any]]) else {
            return nil
        }
        return rows.compactMap { Self.parseCatalogItem($0, fallbackType: type, relayUrl: relay) }
    }

    private func fetchRelaySimilar(
        relay: String,
        imdbId: String,
        type: String,
        limit: Int
    ) async -> (items: [TvCatalogItem], provisional: Bool)? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/similar/\(imdbId)") else { return nil }
        var items = [URLQueryItem(name: "type", value: type)]
        if limit > 0 { items.append(URLQueryItem(name: "limit", value: String(limit))) }
        comps.queryItems = items
        guard let url = comps.url,
              let json = await getJSONDict(url: url, timeout: 15),
              let rows = json["items"] as? [[String: Any]] else {
            return nil
        }
        let parsed = rows.compactMap { Self.parseCatalogItem($0, fallbackType: type, relayUrl: relay) }
        return (parsed, (json["provisional"] as? Bool) ?? false)
    }

    private func fetchRelayDetail(relay: String, imdbId: String, type: String) async -> TvCatalogDetail? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/title/\(imdbId)") else { return nil }
        comps.queryItems = [URLQueryItem(name: "type", value: type)]
        guard let url = comps.url,
              let json = await getJSONDict(url: url, timeout: 10) else {
            return nil
        }
        return Self.parseCatalogDetail(json, fallbackImdb: imdbId, fallbackType: type, relayUrl: relay)
    }

    // MARK: Private Cinemeta Direct Fallbacks

    private func fetchCinemetaCatalog(
        type: String,
        list: String,
        genre: String,
        query: String,
        skip: Int
    ) async -> [TvCatalogItem]? {
        let catalogType = type.lowercased() == "series" ? "series" : "movie"
        let catalogList = list.isEmpty ? "top" : list
        var extraParts: [String] = []
        if !query.isEmpty {
            let encoded = encodePathParam(query)
            extraParts.append("search=\(encoded)")
        } else {
            if !genre.isEmpty {
                extraParts.append("genre=\(encodePathParam(genre))")
            }
            if skip > 0 {
                extraParts.append("skip=\(skip)")
            }
        }
        let path: String
        if extraParts.isEmpty {
            path = "\(cinemetaBase)/catalog/\(catalogType)/\(catalogList).json"
        } else {
            path = "\(cinemetaBase)/catalog/\(catalogType)/\(catalogList)/\(extraParts.joined(separator: "&")).json"
        }
        guard let url = URL(string: path),
              let json = await getJSONDict(url: url, timeout: 14),
              let metas = json["metas"] as? [[String: Any]] else {
            return nil
        }
        return metas.compactMap { Self.parseCatalogItem($0, fallbackType: catalogType, relayUrl: nil) }
    }

    private func fetchCinemetaDetail(imdbId: String, type: String) async -> TvCatalogDetail? {
        let catalogType = type.lowercased() == "series" ? "series" : "movie"
        guard let url = URL(string: "\(cinemetaBase)/meta/\(catalogType)/\(imdbId).json"),
              let json = await getJSONDict(url: url, timeout: 14),
              let meta = json["meta"] as? [String: Any] else {
            return nil
        }
        return Self.parseCatalogDetail(meta, fallbackImdb: imdbId, fallbackType: catalogType, relayUrl: nil)
    }

    // MARK: Shared JSON Parsing

    private static func parseCatalogItem(_ row: [String: Any], fallbackType: String, relayUrl: String?) -> TvCatalogItem? {
        let rawId = (row["imdb_id"] as? String) ?? (row["imdbId"] as? String) ?? (row["id"] as? String) ?? ""
        let imdb = TvArtworkURL.extractImdbId(rawId) ?? rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = ((row["title"] as? String) ?? (row["name"] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !imdb.isEmpty, !title.isEmpty else { return nil }
        let type = ((row["type"] as? String) ?? fallbackType).lowercased()
        let year = parseYear(row["year"] ?? row["releaseInfo"])
        let runtime = (row["runtime"] as? String) ?? ""
        let rating = parseRating(row["rating"] ?? row["imdbRating"])
        let genres = (row["genres"] as? [String]) ?? (row["genre"] as? [String]) ?? []
        let description = (row["description"] as? String) ?? ""
        let rawPoster = (row["poster"] as? String) ?? ""
        let rawBackdrop = (row["backdrop"] as? String) ?? (row["background"] as? String) ?? ""
        let poster = TvArtworkURL.posterURL(rawUrl: rawPoster, imdbOrId: imdb, relayUrl: relayUrl)
        let backdrop = TvArtworkURL.backdropURL(rawUrl: rawBackdrop, imdbOrId: imdb, relayUrl: relayUrl)
        let inLibrary = (row["inLibrary"] as? Bool) ?? false
        let savedLocally = (row["savedLocally"] as? Bool) ?? false
        let copies = (row["libraryCopies"] as? NSNumber)?.intValue ?? 0
        return TvCatalogItem(
            id: (row["id"] as? String) ?? "imdb:\(imdb)",
            imdbId: imdb,
            type: type,
            title: title,
            year: year,
            runtime: runtime,
            rating: rating,
            genres: genres,
            description: description,
            poster: poster,
            backdrop: backdrop,
            inLibrary: inLibrary,
            savedLocally: savedLocally,
            libraryCopies: copies
        )
    }

    static func parseCatalogDetail(
        _ row: [String: Any],
        fallbackImdb: String,
        fallbackType: String,
        relayUrl: String?
    ) -> TvCatalogDetail? {
        guard let base = parseCatalogItem(row, fallbackType: fallbackType, relayUrl: relayUrl) else { return nil }
        let director = TvFacts.list(row["director"])
        let cast = TvFacts.list(row["cast"])
        let rawVideos = (row["episodes"] as? [[String: Any]]) ?? (row["videos"] as? [[String: Any]]) ?? []
        let episodes: [TvCatalogEpisode] = rawVideos.compactMap { ep in
            guard let season = (ep["season"] as? NSNumber)?.intValue,
                  let episode = (ep["episode"] as? NSNumber)?.intValue ?? (ep["number"] as? NSNumber)?.intValue else {
                return nil
            }
            let epId = (ep["id"] as? String) ?? "\(base.imdbId):\(season):\(episode)"
            let epTitle = ((ep["title"] as? String) ?? (ep["name"] as? String) ?? "Episode \(episode)")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let overview = (ep["overview"] as? String) ?? (ep["description"] as? String) ?? ""
            let thumb = (ep["thumbnail"] as? String) ?? ""
            let released = (ep["released"] as? String) ?? ""
            return TvCatalogEpisode(
                id: epId,
                season: season,
                episode: episode,
                title: epTitle.isEmpty ? "Episode \(episode)" : epTitle,
                overview: overview,
                thumbnail: thumb,
                released: released,
                rating: TvFacts.score(ep["rating"])
            )
        }.sorted { lhs, rhs in
            if lhs.season != rhs.season {
                if lhs.season == 0 { return false }
                if rhs.season == 0 { return true }
                return lhs.season < rhs.season
            }
            return lhs.episode < rhs.episode
        }

        return TvCatalogDetail(
            id: base.id,
            imdbId: base.imdbId.isEmpty ? fallbackImdb : base.imdbId,
            type: base.type,
            title: base.title,
            year: base.year,
            runtime: base.runtime,
            rating: base.rating,
            genres: base.genres,
            description: base.description,
            director: director,
            cast: cast,
            poster: base.poster,
            backdrop: base.backdrop,
            episodes: episodes,
            inLibrary: base.inLibrary,
            savedLocally: base.savedLocally,
            libraryCopies: base.libraryCopies,
            writer: TvFacts.list(row["writer"]),
            awards: TvFacts.text(row["awards"]),
            country: TvFacts.text(row["country"]),
            status: TvFacts.text(row["status"]),
            releaseInfo: TvFacts.text(row["releaseInfo"]),
            trailers: TvFacts.list(row["trailers"])
        )
    }

    private static func parseYear(_ raw: Any?) -> Int? {
        if let n = raw as? NSNumber {
            let v = n.intValue
            return (1880...2100).contains(v) ? v : nil
        }
        if let s = raw as? String,
           let range = s.range(of: #"(19|20)\d{2}"#, options: .regularExpression) {
            return Int(s[range])
        }
        return nil
    }

    private static func parseRating(_ raw: Any?) -> String {
        if let s = raw as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.lowercased() == "n/a" ? "" : trimmed
        }
        if let n = raw as? NSNumber {
            return String(format: "%.1f", n.doubleValue)
        }
        return ""
    }

    private func cleanBase(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") else {
            return nil
        }
        return trimmed
    }

    private func encodePathParam(_ value: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    private func getData(url: URL, timeout: TimeInterval) async -> Data? {
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.assumesHTTP3Capable = false
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(tvBrowserUserAgent, forHTTPHeaderField: "User-Agent")
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        return data
    }

    private func getJSONDict(url: URL, timeout: TimeInterval) async -> [String: Any]? {
        guard let data = await getData(url: url, timeout: timeout) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private func postJSONDict(url: URL, body: [String: Any], timeout: TimeInterval) async -> [String: Any]? {
        guard let bodyData = try? JSONSerialization.data(withJSONObject: body) else { return nil }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.assumesHTTP3Capable = false
        req.httpMethod = "POST"
        req.httpBody = bodyData
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }
}
