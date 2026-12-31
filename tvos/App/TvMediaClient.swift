import Foundation
import SwiftUI
import UIKit

// MARK: - Relay & External Stream Models

struct TvLibraryEntry: Identifiable, Hashable {
    let key, mediaId, title, year: String
    let season, episode: Int?
    let streamUrl: String
    let sizeBytes: Int64
    let isAudio: Bool
    let trackTitle, artist, album, artUrl: String

    init(
        key: String, mediaId: String, title: String, year: String, season: Int?, episode: Int?,
        streamUrl: String, sizeBytes: Int64, isAudio: Bool,
        trackTitle: String = "", artist: String = "", album: String = "", artUrl: String = ""
    ) {
        self.key = key; self.mediaId = mediaId; self.title = title; self.year = year; self.season = season
        self.episode = episode; self.streamUrl = streamUrl; self.sizeBytes = sizeBytes; self.isAudio = isAudio
        self.trackTitle = trackTitle; self.artist = artist; self.album = album; self.artUrl = artUrl
    }

    var id: String { key }
    var isSeries: Bool { season != nil || episode != nil }
    var episodeLabel: String {
        guard let season, let episode else { return "" }
        return String(format: "S%02dE%02d", season, episode)
    }
}

struct TvStreamCandidate: Identifiable, Hashable {
    let id, title, provider, quality, sizeText: String
    let cached: Bool
    let streamUrl: String
    var language = ""
    var availability = ""
}

struct TvRelayPeer: Identifiable, Hashable { let id, name, url: String }

struct TvRelayStatus: Hashable {
    let connected: Bool
    let peers: Int
    let version: String
    let debridCount, indexerCount: Int
}

// MARK: - Async Artwork Cache

@MainActor
final class TvArtworkCache {
    static let shared = TvArtworkCache()

    private let cache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>(); c.countLimit = 220; c.totalCostLimit = 96 * 1024 * 1024; return c
    }()
    private var inFlight: [String: Task<UIImage?, Never>] = [:]

    func cached(_ urlString: String) -> UIImage? {
        urlString.isEmpty ? nil : cache.object(forKey: urlString as NSString)
    }

    func load(_ urlString: String) async -> UIImage? {
        let clean = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, let url = URL(string: clean) else { return nil }
        if let hit = cache.object(forKey: clean as NSString) { return hit }
        if let existing = inFlight[clean] { return await existing.value }
        let task = Task<UIImage?, Never> {
            var req = URLRequest(url: url, cachePolicy: .returnCacheDataElseLoad, timeoutInterval: 12)
            req.assumesHTTP3Capable = false
            req.setValue(tvBrowserUserAgent, forHTTPHeaderField: "User-Agent")
            do {
                let (data, response) = try await URLSession.shared.data(for: req)
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return nil }
                return UIImage(data: data)
            } catch {
                return nil
            }
        }
        inFlight[clean] = task
        let result = await task.value
        inFlight.removeValue(forKey: clean)
        if let result {
            cache.setObject(result, forKey: clean as NSString, cost: max(1, Int(result.size.width * result.size.height * 4)))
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
        for browser in browsers { browser.delegate = nil; browser.stop() }
        browsers.removeAll()
        for svc in services.values { svc.delegate = nil; svc.stop() }
        services.removeAll()
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            self.services["\(service.name)|\(service.type)"] = service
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
            if !self.discoveredRelays.contains(where: { $0.id == peer.id }) { self.discoveredRelays.append(peer) }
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
        config.httpAdditionalHeaders = ["User-Agent": tvBrowserUserAgent]
        self.session = URLSession(configuration: config)
    }

    func browseCatalog(relayUrl: String?, type: String, list: String = "top", genre: String = "", query: String = "", skip: Int = 0) async -> [TvCatalogItem] {
        await catalogAnswer(relayUrl: relayUrl, type: type, list: list, genre: genre, query: query, skip: skip) ?? []
    }

    func searchCatalog(relayUrl: String?, query: String) async -> [TvCatalogItem]? {
        async let movies = catalogAnswer(relayUrl: relayUrl, type: "movie", list: "top", genre: "", query: query, skip: 0)
        async let series = catalogAnswer(relayUrl: relayUrl, type: "series", list: "top", genre: "", query: query, skip: 0)
        let answers = await [movies, series].compactMap { $0 }
        return answers.isEmpty ? nil : answers.flatMap { $0 }
    }

    private func catalogAnswer(relayUrl: String?, type: String, list: String, genre: String, query: String, skip: Int) async -> [TvCatalogItem]? {
        var relayItems: [TvCatalogItem]?
        if let relay = cleanBase(relayUrl) {
            relayItems = await fetchRelayCatalog(relay: relay, type: type, list: list, genre: genre, query: query, skip: skip)
            if let relayItems, !relayItems.isEmpty { return relayItems }
        }
        return await fetchCinemetaCatalog(type: type, list: list, genre: genre, query: query, skip: skip) ?? relayItems
    }

    func fetchTitleDetail(relayUrl: String?, imdbId: String, type: String) async -> TvCatalogDetail? {
        let cleanImdb = TvArtworkURL.extractImdbId(imdbId) ?? imdbId
        if let relay = cleanBase(relayUrl), let detail = await fetchRelayDetail(relay: relay, imdbId: cleanImdb, type: type) { return detail }
        return await fetchCinemetaDetail(imdbId: cleanImdb, type: type)
    }

    func fetchSimilarCatalog(relayUrl: String?, imdbId: String, type: String, limit: Int = 18) async -> (items: [TvCatalogItem], provisional: Bool)? {
        let cleanImdb = TvArtworkURL.extractImdbId(imdbId) ?? imdbId
        guard !cleanImdb.isEmpty, let relay = cleanBase(relayUrl) else { return nil }
        return await fetchRelaySimilar(relay: relay, imdbId: cleanImdb, type: type, limit: limit)
    }

    // MARK: Relay Endpoints

    func fetchRelayStatus(relayUrl: String?) async -> TvRelayStatus {
        guard let relay = cleanBase(relayUrl), let url = URL(string: "\(relay)/v1/status"),
              let json = await jsonDict(url: url, timeout: 6) else {
            return TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
        }
        var debridCount = 0, indexerCount = 0
        if let extUrl = URL(string: "\(relay)/v1/external/config"),
           let caps = (await jsonDict(url: extUrl, timeout: 6))?["capabilities"] as? [String: Any] {
            debridCount = (caps["debridCount"] as? NSNumber)?.intValue ?? 0
            indexerCount = (caps["indexerCount"] as? NSNumber)?.intValue ?? 0
        }
        return TvRelayStatus(connected: true, peers: (json["peers"] as? NSNumber)?.intValue ?? 0, version: (json["version"] as? String) ?? "", debridCount: debridCount, indexerCount: indexerCount)
    }

    func fetchLibraryEntries(relayUrl: String?) async -> [TvLibraryEntry] {
        guard let relay = cleanBase(relayUrl), let url = URL(string: "\(relay)/v1/entries"),
              let data = await sendData(url: url, timeout: 10),
              let raw = decodeJSON(data) else { return [] }
        let array = (raw as? [[String: Any]]) ?? ((raw as? [String: Any])?["entries"] as? [[String: Any]]) ?? []
        return array.compactMap { row in
            let key = Self.trim(row["key"]), title = Self.trim(row["title"])
            guard !key.isEmpty, !title.isEmpty else { return nil }
            let musicObj = row["music"] as? [String: Any]
            return TvLibraryEntry(
                key: key, mediaId: (row["id"] as? String) ?? key, title: title,
                year: (row["year"] as? String) ?? (row["year"] as? NSNumber)?.stringValue ?? "",
                season: (row["season"] as? NSNumber)?.intValue, episode: (row["episode"] as? NSNumber)?.intValue,
                streamUrl: TvArtworkURL.resolveLoopbackURL((row["streamUrl"] as? String) ?? "/v1/blob?key=\(key)", relayUrl: relay),
                sizeBytes: (row["size"] as? NSNumber)?.int64Value ?? 0,
                isAudio: musicObj != nil,
                trackTitle: Self.trim(musicObj?["title"]), artist: Self.trim(musicObj?["artist"]),
                album: musicObj != nil ? title : "", artUrl: Self.trim(musicObj?["artUrl"])
            )
        }
    }

    private func externalPayload(imdbId: String, type: String, title: String, year: Int?, season: Int?, episode: Int?, candidateId: String? = nil) -> [String: Any] {
        var payload: [String: Any] = ["imdbId": imdbId, "type": type, "title": title]
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }
        return payload
    }

    func searchSources(relayUrl: String?, imdbId: String, type: String, title: String, year: Int?, season: Int?, episode: Int?) async -> [TvStreamCandidate]? {
        guard let relay = cleanBase(relayUrl), let url = URL(string: "\(relay)/v1/external/search") else { return [] }
        let payload = externalPayload(imdbId: imdbId, type: type, title: title, year: year, season: season, episode: episode)
        guard let json = await jsonDict(url: url, method: "POST", body: payload, timeout: 20) else { return nil }
        let rows = (json["candidates"] as? [[String: Any]]) ?? (json["streams"] as? [[String: Any]]) ?? []
        return rows.enumerated().map { idx, row in
            let rawTitle = (row["title"] as? String) ?? (row["name"] as? String) ?? title
            let sizeBytes = (row["sizeBytes"] as? NSNumber)?.int64Value ?? (row["size"] as? NSNumber)?.int64Value ?? 0
            let cached = (row["cached"] as? Bool) ?? false
            return TvStreamCandidate(
                id: (row["id"] as? String) ?? "cand_\(idx)",
                title: rawTitle,
                provider: (row["provider"] as? String) ?? (row["source"] as? String) ?? "External",
                quality: TvSourceLogic.quality(resolution: TvFacts.text(row["resolution"]), quality: TvFacts.text(row["quality"])),
                sizeText: sizeBytes > 0 ? ByteCountFormatter.string(fromByteCount: sizeBytes, countStyle: .binary) : "",
                cached: cached,
                streamUrl: TvArtworkURL.resolveLoopbackURL((row["streamUrl"] as? String) ?? (row["url"] as? String) ?? "", relayUrl: relay),
                language: TvSourceLogic.language(inRelease: rawTitle),
                availability: TvSourceLogic.availability(
                    kind: TvFacts.text(row["kind"]), cached: cached, rejected: (row["rejected"] as? Bool) ?? false,
                    relays: (row["relays"] as? NSNumber)?.intValue ?? 0, seeders: (row["seeders"] as? NSNumber)?.intValue ?? 0
                )
            )
        }
    }

    func resolveStreamPlay(relayUrl: String?, imdbId: String, type: String, title: String, year: Int?, season: Int?, episode: Int?, candidateId: String? = nil) async -> (streamUrl: String, provider: String)? {
        guard let relay = cleanBase(relayUrl), let url = URL(string: "\(relay)/v1/external/play") else { return nil }
        let payload = externalPayload(imdbId: imdbId, type: type, title: title, year: year, season: season, episode: episode, candidateId: candidateId)
        guard let json = await jsonDict(url: url, method: "POST", body: payload, timeout: 30) else { return nil }
        let resolved = TvArtworkURL.resolveLoopbackURL((json["streamUrl"] as? String) ?? (json["url"] as? String) ?? "", relayUrl: relay)
        guard !resolved.isEmpty else { return nil }
        return (resolved, (json["provider"] as? String) ?? "Relay")
    }

    // MARK: Private Relay & Cinemeta Parsers

    private func fetchRelayCatalog(relay: String, type: String, list: String, genre: String, query: String, skip: Int) async -> [TvCatalogItem]? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/browse") else { return nil }
        var items = [URLQueryItem(name: "type", value: type), URLQueryItem(name: "list", value: list)]
        if !genre.isEmpty { items.append(URLQueryItem(name: "genre", value: genre)) }
        if !query.isEmpty { items.append(URLQueryItem(name: "q", value: query)) }
        if skip > 0 { items.append(URLQueryItem(name: "skip", value: String(skip))) }
        comps.queryItems = items
        guard let url = comps.url, let json = await jsonDict(url: url, timeout: 10),
              let rows = (json["items"] as? [[String: Any]]) ?? (json["metas"] as? [[String: Any]]) else { return nil }
        return rows.compactMap { Self.parseCatalogItem($0, fallbackType: type, relayUrl: relay) }
    }

    private func fetchRelaySimilar(relay: String, imdbId: String, type: String, limit: Int) async -> (items: [TvCatalogItem], provisional: Bool)? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/similar/\(imdbId)") else { return nil }
        comps.queryItems = [URLQueryItem(name: "type", value: type)] + (limit > 0 ? [URLQueryItem(name: "limit", value: String(limit))] : [])
        guard let url = comps.url, let json = await jsonDict(url: url, timeout: 15),
              let rows = json["items"] as? [[String: Any]] else { return nil }
        return (rows.compactMap { Self.parseCatalogItem($0, fallbackType: type, relayUrl: relay) }, (json["provisional"] as? Bool) ?? false)
    }

    private func fetchRelayDetail(relay: String, imdbId: String, type: String) async -> TvCatalogDetail? {
        guard var comps = URLComponents(string: "\(relay)/v1/catalog/title/\(imdbId)") else { return nil }
        comps.queryItems = [URLQueryItem(name: "type", value: type)]
        guard let url = comps.url, let json = await jsonDict(url: url, timeout: 10) else { return nil }
        return Self.parseCatalogDetail(json, fallbackImdb: imdbId, fallbackType: type, relayUrl: relay)
    }

    private func fetchCinemetaCatalog(type: String, list: String, genre: String, query: String, skip: Int) async -> [TvCatalogItem]? {
        let catalogType = type.lowercased() == "series" ? "series" : "movie"
        let catalogList = list.isEmpty ? "top" : list
        var extraParts: [String] = []
        if !query.isEmpty {
            extraParts.append("search=\(encodePathParam(query))")
        } else {
            if !genre.isEmpty { extraParts.append("genre=\(encodePathParam(genre))") }
            if skip > 0 { extraParts.append("skip=\(skip)") }
        }
        let suffix = extraParts.isEmpty ? "" : "/\(extraParts.joined(separator: "&"))"
        guard let url = URL(string: "\(cinemetaBase)/catalog/\(catalogType)/\(catalogList)\(suffix).json"),
              let json = await jsonDict(url: url, timeout: 14),
              let metas = json["metas"] as? [[String: Any]] else { return nil }
        return metas.compactMap { Self.parseCatalogItem($0, fallbackType: catalogType, relayUrl: nil) }
    }

    private func fetchCinemetaDetail(imdbId: String, type: String) async -> TvCatalogDetail? {
        let catalogType = type.lowercased() == "series" ? "series" : "movie"
        guard let url = URL(string: "\(cinemetaBase)/meta/\(catalogType)/\(imdbId).json"),
              let meta = (await jsonDict(url: url, timeout: 14))?["meta"] as? [String: Any] else { return nil }
        return Self.parseCatalogDetail(meta, fallbackImdb: imdbId, fallbackType: catalogType, relayUrl: nil)
    }

    // MARK: Shared JSON Parsing & Transport

    private static func trim(_ raw: Any?) -> String { (raw as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" }

    private static func parseCatalogItem(_ row: [String: Any], fallbackType: String, relayUrl: String?) -> TvCatalogItem? {
        let rawId = (row["imdb_id"] as? String) ?? (row["imdbId"] as? String) ?? (row["id"] as? String) ?? ""
        let imdb = TvArtworkURL.extractImdbId(rawId) ?? rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = trim(row["title"] ?? row["name"])
        guard !imdb.isEmpty, !title.isEmpty else { return nil }
        return TvCatalogItem(
            id: (row["id"] as? String) ?? "imdb:\(imdb)", imdbId: imdb,
            type: ((row["type"] as? String) ?? fallbackType).lowercased(), title: title,
            year: parseYear(row["year"] ?? row["releaseInfo"]), runtime: (row["runtime"] as? String) ?? "",
            rating: parseRating(row["rating"] ?? row["imdbRating"]),
            genres: (row["genres"] as? [String]) ?? (row["genre"] as? [String]) ?? [],
            description: (row["description"] as? String) ?? "",
            poster: TvArtworkURL.posterURL(rawUrl: row["poster"] as? String, imdbOrId: imdb, relayUrl: relayUrl),
            backdrop: TvArtworkURL.backdropURL(rawUrl: (row["backdrop"] as? String) ?? (row["background"] as? String), imdbOrId: imdb, relayUrl: relayUrl),
            inLibrary: (row["inLibrary"] as? Bool) ?? false, savedLocally: (row["savedLocally"] as? Bool) ?? false,
            libraryCopies: (row["libraryCopies"] as? NSNumber)?.intValue ?? 0
        )
    }

    static func parseCatalogDetail(_ row: [String: Any], fallbackImdb: String, fallbackType: String, relayUrl: String?) -> TvCatalogDetail? {
        guard let base = parseCatalogItem(row, fallbackType: fallbackType, relayUrl: relayUrl) else { return nil }
        let rawVideos = (row["episodes"] as? [[String: Any]]) ?? (row["videos"] as? [[String: Any]]) ?? []
        let episodes: [TvCatalogEpisode] = rawVideos.compactMap { ep in
            guard let season = (ep["season"] as? NSNumber)?.intValue,
                  let episode = (ep["episode"] as? NSNumber)?.intValue ?? (ep["number"] as? NSNumber)?.intValue else { return nil }
            let epTitle = trim(ep["title"] ?? ep["name"])
            return TvCatalogEpisode(
                id: (ep["id"] as? String) ?? "\(base.imdbId):\(season):\(episode)",
                season: season, episode: episode, title: epTitle.isEmpty ? "Episode \(episode)" : epTitle,
                overview: (ep["overview"] as? String) ?? (ep["description"] as? String) ?? "",
                thumbnail: (ep["thumbnail"] as? String) ?? "", released: (ep["released"] as? String) ?? "",
                rating: TvFacts.score(ep["rating"])
            )
        }.sorted { lhs, rhs in
            if lhs.season != rhs.season { return lhs.season == 0 ? false : (rhs.season == 0 ? true : lhs.season < rhs.season) }
            return lhs.episode < rhs.episode
        }

        return TvCatalogDetail(
            id: base.id, imdbId: base.imdbId.isEmpty ? fallbackImdb : base.imdbId, type: base.type, title: base.title,
            year: base.year, runtime: base.runtime, rating: base.rating, genres: base.genres, description: base.description,
            director: TvFacts.list(row["director"]), cast: TvFacts.list(row["cast"]),
            poster: base.poster, backdrop: base.backdrop, episodes: episodes,
            inLibrary: base.inLibrary, savedLocally: base.savedLocally, libraryCopies: base.libraryCopies,
            writer: TvFacts.list(row["writer"]), awards: TvFacts.text(row["awards"]), country: TvFacts.text(row["country"]),
            status: TvFacts.text(row["status"]), releaseInfo: TvFacts.text(row["releaseInfo"]), trailers: TvFacts.list(row["trailers"])
        )
    }

    private static func parseYear(_ raw: Any?) -> Int? {
        if let n = raw as? NSNumber { let v = n.intValue; return (1880...2100).contains(v) ? v : nil }
        if let s = raw as? String, let range = s.range(of: #"(19|20)\d{2}"#, options: .regularExpression) { return Int(s[range]) }
        return nil
    }

    private static func parseRating(_ raw: Any?) -> String {
        if let s = raw as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.lowercased() == "n/a" ? "" : trimmed
        }
        if let n = raw as? NSNumber { return String(format: "%.1f", n.doubleValue) }
        return ""
    }

    private func cleanBase(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")),
              trimmed.lowercased().hasPrefix("http://") || trimmed.lowercased().hasPrefix("https://") else { return nil }
        return trimmed
    }

    private func encodePathParam(_ value: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        return value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value
    }

    private func decodeJSON(_ data: Data) -> Any? {
        do { return try JSONSerialization.jsonObject(with: data) } catch { return nil }
    }

    private func sendData(url: URL, method: String = "GET", body: [String: Any]? = nil, timeout: TimeInterval) async -> Data? {
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.assumesHTTP3Capable = false
        req.httpMethod = method
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue(tvBrowserUserAgent, forHTTPHeaderField: "User-Agent")
        if let body {
            do { req.httpBody = try JSONSerialization.data(withJSONObject: body) } catch { return nil }
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        do {
            let (data, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else { return nil }
            return data
        } catch {
            return nil
        }
    }

    private func jsonDict(url: URL, method: String = "GET", body: [String: Any]? = nil, timeout: TimeInterval) async -> [String: Any]? {
        guard let data = await sendData(url: url, method: method, body: body, timeout: timeout) else { return nil }
        return decodeJSON(data) as? [String: Any]
    }
}
