import Foundation

extension CatalogItem: CatalogItemLike {}

struct CatalogShelf: Identifiable, Decodable, Hashable {
    let id, title, type, list, genre: String
    var seedImdb = ""
    var items: [CatalogItem]
    var loadingMore = false
    var hasMore = true
    var nextSkip = 0

    enum CodingKeys: String, CodingKey { case id, title, type, list, genre, seedImdb, items, hasMore, nextSkip }

    init(
        id: String, title: String, type: String, list: String, genre: String, items: [CatalogItem],
        loadingMore: Bool = false, hasMore: Bool = true, nextSkip: Int = 0, seedImdb: String = ""
    ) {
        self.id = id; self.title = title; self.type = type; self.list = list; self.genre = genre
        self.seedImdb = seedImdb; self.items = items; self.loadingMore = loadingMore
        self.hasMore = hasMore; self.nextSkip = nextSkip
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedItems: [CatalogItem] = c.arr(.items)
        self.init(
            id: c.str(.id), title: c.str(.title), type: c.str(.type, "movie"),
            list: c.str(.list, "top"), genre: c.str(.genre), items: decodedItems,
            hasMore: c.bool(.hasMore, decodedItems.count >= 20),
            nextSkip: c.int(.nextSkip, decodedItems.count), seedImdb: c.str(.seedImdb)
        )
    }
}

enum CatalogShelfLogic {
    static let homeShelfSpecs = SharedShelfLogic.homeShelfSpecs
    static let discoverMovieShelfSpecs = SharedShelfLogic.discoverMovieShelfSpecs
    static let discoverSeriesShelfSpecs = SharedShelfLogic.discoverSeriesShelfSpecs
    static let discoverGenres = SharedShelfLogic.discoverGenres

    static func stableHash64(_ text: String) -> UInt64 { SharedShelfLogic.stableHash64(text) }
    static func deterministicUnitDouble(sessionSeed: UInt64, scopeKey: String) -> Double {
        SharedShelfLogic.deterministicUnitDouble(sessionSeed: sessionSeed, scopeKey: scopeKey)
    }
    static func shuffleForSession<T>(_ items: [T], sessionSeed: UInt64, scopeKey: String) -> [T] {
        SharedShelfLogic.shuffleForSession(items, sessionSeed: sessionSeed, scopeKey: scopeKey)
    }
    static func normalizedKey(_ item: CatalogItem) -> String { SharedShelfLogic.normalizedKey(item) }

    static func deduplicateShelves(_ shelves: [CatalogShelf], excludedIds: Set<String> = []) -> [CatalogShelf] {
        var seen = Set(excludedIds.map(SharedShelfLogic.normalizeImdbId).filter { !$0.isEmpty })
        return shelves.map { shelf in
            var copy = shelf
            copy.items = SharedShelfLogic.deduplicateItems(shelf.items, seen: &seen)
            return copy
        }
    }

    static func mergePageItems(existing: [CatalogItem], incoming: [CatalogItem], globalExcludedIds: Set<String> = []) -> [CatalogItem] {
        SharedShelfLogic.mergePageItems(existing: existing, incoming: incoming, globalExcludedIds: globalExcludedIds)
    }
}

// MARK: - Engine Catalog Shelves API DTO & Loopback Bindings

struct CatalogShelvesResult: Decodable, Hashable {
    let note, error: String?
    let hasMoreShelves: Bool
    let shelves: [CatalogShelf]

    enum CodingKeys: String, CodingKey { case note, error, hasMoreShelves, shelves }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.note = c.optStr(.note); self.error = c.optStr(.error)
        self.hasMoreShelves = c.bool(.hasMoreShelves); self.shelves = c.arr(.shelves)
    }
}

extension LoopbackApi {
    func catalogShelves(
        surface: String = "home", seed: String = "", offset: Int = 0, limit: Int = 5,
        shelfId: String = "", skip: Int = 0, exclude: [String] = [], watched: [[String: Any]] = [],
        type: String = "", list: String = "", genre: String = "", title: String = "", seedImdb: String = ""
    ) async throws -> CatalogShelvesResult {
        var payload: [String: Any] = ["surface": surface, "offset": offset, "limit": limit, "skip": skip]
        for (k, v) in [("seed", seed), ("shelfId", shelfId), ("type", type), ("list", list), ("genre", genre), ("title", title), ("seedImdb", seedImdb)] where !v.isEmpty {
            payload[k] = v
        }
        if !exclude.isEmpty { payload["exclude"] = exclude }
        if !watched.isEmpty { payload["watched"] = watched }
        return try await postJSON("v1/catalog/shelves", body: payload, timeout: 25)
    }

    private static func queryItems(_ pairs: [(String, String?)]) -> [URLQueryItem] {
        pairs.compactMap { k, v in
            let clean = v?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return clean.isEmpty ? nil : URLQueryItem(name: k, value: clean)
        }
    }

    func browseCatalogSeeded(
        type: String = "movie", list: String = "top", genre: String? = nil, query: String? = nil,
        skip: Int = 0, seed: String = "", scope: String = ""
    ) async throws -> CatalogBrowseResult {
        try await getJSON("v1/catalog/browse", queryItems: Self.queryItems([
            ("type", type), ("list", list), ("genre", genre), ("q", query),
            ("skip", skip > 0 ? String(skip) : nil), ("seed", seed), ("scope", scope)
        ]), timeout: 20)
    }

    func similarCatalogRanked(
        imdbId: String, type: String? = nil, skip: Int = 0, limit: Int = 24,
        genres: [String] = [], title: String = "", year: Int? = nil, seed: String = ""
    ) async throws -> CatalogBrowseResult {
        let clean = imdbId == "fallback" ? "fallback" : SharedShelfLogic.normalizeImdbId(imdbId)
        let normType = type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let items = Self.queryItems([
            ("type", normType.map { $0 == "series" ? "series" : "movie" }),
            ("skip", skip > 0 ? String(skip) : nil),
            ("limit", (limit > 0 && limit != 24) ? String(limit) : nil),
            ("genres", genres.isEmpty ? nil : genres.joined(separator: ",")),
            ("title", title), ("year", year.flatMap { $0 > 0 ? String($0) : nil }), ("seed", seed)
        ])
        return try await getJSON("v1/catalog/similar", queryItems: items, percentEncodedTail: percentEncodePathSegment(clean.isEmpty ? "fallback" : clean), timeout: 20)
    }
}

// MARK: - Recently Watched (Catalog, Library & External Video History)

struct RecentWatchItem: Identifiable, Codable, Hashable, RecentWatchItemLike {
    var id, kind, title, subtitle, imdbId, mediaType: String
    var genres: [String]
    var entryKey, externalUrl, source, backdropUrl, thumbnailUrl: String
    var year, season, episode: Int?
    var positionMs, durationMs, watchedAtMs: Int64

    var isSeries: Bool { mediaType.lowercased() == "series" || (season != nil && episode != nil) }
    var isExternalVideo: Bool { kind == "external_video" || mediaType.lowercased() == "video" }
    var episodeTag: String? {
        guard let season, let episode, season > 0, episode > 0 else { return nil }
        return String(format: "S%02dE%02d", season, episode)
    }

    enum CodingKeys: String, CodingKey {
        case id, kind, title, subtitle, imdbId, mediaType, genres
        case entryKey, externalUrl, source, backdropUrl, thumbnailUrl
        case year, season, episode, positionMs, durationMs, watchedAtMs
    }

    init(
        id: String, kind: String = "catalog", title: String, subtitle: String = "", imdbId: String = "",
        mediaType: String = "movie", genres: [String] = [], entryKey: String = "", externalUrl: String = "",
        source: String = "", backdropUrl: String = "", thumbnailUrl: String = "",
        year: Int? = nil, season: Int? = nil, episode: Int? = nil,
        positionMs: Int64 = 0, durationMs: Int64 = 0, watchedAtMs: Int64 = 0
    ) {
        self.id = id; self.kind = kind; self.title = title; self.subtitle = subtitle; self.imdbId = imdbId
        self.mediaType = mediaType; self.genres = genres; self.entryKey = entryKey; self.externalUrl = externalUrl
        self.source = source; self.backdropUrl = backdropUrl; self.thumbnailUrl = thumbnailUrl
        self.year = year; self.season = season; self.episode = episode
        self.positionMs = positionMs; self.durationMs = durationMs; self.watchedAtMs = watchedAtMs
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = c.str(.id); self.kind = c.str(.kind, "catalog"); self.title = c.str(.title)
        self.subtitle = c.str(.subtitle); self.imdbId = c.str(.imdbId); self.mediaType = c.str(.mediaType, "movie")
        self.genres = c.arr(.genres); self.entryKey = c.str(.entryKey); self.externalUrl = c.str(.externalUrl)
        self.source = c.str(.source); self.backdropUrl = c.str(.backdropUrl); self.thumbnailUrl = c.str(.thumbnailUrl)
        self.year = c.dec(.year); self.season = c.dec(.season); self.episode = c.dec(.episode)
        self.positionMs = c.dec(.positionMs) ?? 0; self.durationMs = c.dec(.durationMs) ?? 0; self.watchedAtMs = c.dec(.watchedAtMs) ?? 0
    }
}

enum RecentWatchLogic {
    static let maxItems = SharedRecentWatchLogic.maxItems
    static func normalizeImdbId(_ raw: String) -> String { SharedShelfLogic.normalizeImdbId(raw) }
    static func stripEpisodeSuffix(_ title: String) -> String { SharedShelfLogic.stripEpisodeSuffix(title) }
    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool { SharedShelfLogic.isResumable(positionMs: positionMs, durationMs: durationMs) }
    static func resumePositionMs(item: RecentWatchItem?) -> Int64 { SharedRecentWatchLogic.resumePositionMs(item: item) }

    static func resumePositionMs(
        items: [RecentWatchItem], id: String = "", imdbId: String = "", season: Int? = nil, episode: Int? = nil,
        entryKey: String = "", externalUrl: String = ""
    ) -> Int64 {
        SharedRecentWatchLogic.resumePositionMs(items: items, id: id, imdbId: imdbId, season: season, episode: episode, entryKey: entryKey, externalUrl: externalUrl)
    }

    static func latestWatchedForImdb(_ items: [RecentWatchItem], imdbId: String) -> RecentWatchItem? {
        SharedRecentWatchLogic.latestWatchedForImdb(items, imdbId: imdbId)
    }

    static func upsert(existing: [RecentWatchItem], incoming: RecentWatchItem, maxItems: Int = maxItems) -> [RecentWatchItem] {
        SharedRecentWatchLogic.upsert(existing: existing, incoming: incoming, maxItems: maxItems, resetSubtitleOnEpisodeChange: true) { merged, prev in
            if merged.genres.isEmpty { merged.genres = prev.genres }
        }
    }

    static func remove(existing: [RecentWatchItem], id: String) -> [RecentWatchItem] { SharedRecentWatchLogic.remove(existing: existing, id: id) }
    static func encodeJSON(_ items: [RecentWatchItem]) -> Data? { SharedShelfLogic.encodeJSON(items) }
    static func decodeJSON(_ data: Data?) -> [RecentWatchItem] { SharedShelfLogic.decodeJSON(data, fallback: []) }
}

// MARK: - "Because You Watched" Recommendations

enum BecauseYouWatchedLogic {
    static func canonicalGenre(for raw: String) -> String? { SharedShelfLogic.baseCanonicalGenre(for: raw) }

    static func watchedImdbIds(recent: [RecentWatchItem]) -> Set<String> {
        Set(recent.map { RecentWatchLogic.normalizeImdbId($0.imdbId) }.filter { !$0.isEmpty })
    }

    static func buildSpecs(recent: [RecentWatchItem], typeFilter: String? = nil, maxShelves: Int = 3) -> [CatalogShelfSpec] {
        guard maxShelves > 0 else { return [] }
        let normalizedFilter = typeFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        var seenAnchors = Set<String>(), usedTypeGenres = Set<String>(), specs: [CatalogShelfSpec] = []

        for item in recent {
            guard specs.count < maxShelves else { break }
            guard !item.isExternalVideo else { continue }
            let type = item.mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard (type == "movie" || type == "series"), normalizedFilter.isEmpty || type == normalizedFilter else { continue }
            let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
            let cleanTitle = RecentWatchLogic.stripEpisodeSuffix(item.title)
            guard !imdb.isEmpty, !cleanTitle.isEmpty, seenAnchors.insert(imdb).inserted else { continue }
            guard let genre = item.genres.compactMap(canonicalGenre(for:)).first(where: { usedTypeGenres.insert("\(type):\($0.lowercased())").inserted }) else { continue }
            let slug = genre.lowercased().replacingOccurrences(of: #"[^a-z0-9]+"#, with: "_", options: .regularExpression).trimmingCharacters(in: CharacterSet(charactersIn: "_"))
            specs.append(CatalogShelfSpec(id: "byw_\(type)_\(imdb)_\(slug)", title: "Because you watched \(cleanTitle)", type: type, list: "top", genre: genre, seedImdb: imdb))
        }
        return specs
    }
}

// MARK: - Similar Shows / Movies ("More Like This")

enum SimilarTitlesLogic {
    typealias SimilarQuerySpec = SharedSimilarQuerySpec

    static func canPinSimilar(hasImdb: Bool, engineProvisional: Bool?) -> Bool { !hasImdb || engineProvisional == false }
    static func canonicalGenre(for raw: String) -> String? { SharedShelfLogic.extendedCanonicalGenre(for: raw) }
    static func buildQuerySpecs(mediaType: String, genres: [String]) -> [SimilarQuerySpec] {
        SharedShelfLogic.buildSimilarQuerySpecs(mediaType: mediaType, genres: genres)
    }
    static func rankSimilar(
        targetImdbId: String, targetTitle: String, targetType: String, targetGenres: [String],
        targetYear: Int?, candidates: [CatalogItem], sessionSeed: UInt64, limit: Int = 18
    ) -> [CatalogItem] {
        SharedShelfLogic.rankSimilar(
            targetImdbId: targetImdbId, targetTitle: targetTitle, targetType: targetType,
            targetGenres: targetGenres, targetYear: targetYear, candidates: candidates,
            sessionSeed: sessionSeed, limit: limit
        )
    }
}
