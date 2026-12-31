import Foundation

extension CatalogItem: CatalogItemLike {}

struct CatalogShelf: Identifiable, Hashable {
    let id, title, type, list, genre: String
    var seedImdb = ""
    var items: [CatalogItem]
    var loadingMore = false
    var hasMore = true
    var nextSkip = 0

    init(
        id: String, title: String, type: String, list: String, genre: String, items: [CatalogItem],
        loadingMore: Bool = false, hasMore: Bool = true, nextSkip: Int = 0, seedImdb: String = ""
    ) {
        self.id = id; self.title = title; self.type = type; self.list = list; self.genre = genre
        self.seedImdb = seedImdb; self.items = items; self.loadingMore = loadingMore
        self.hasMore = hasMore; self.nextSkip = nextSkip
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

// MARK: - Recently Watched (Catalog, Library & External Video History)

struct RecentWatchItem: Identifiable, Codable, Hashable {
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
    var progressFraction: Double { durationMs > 0 ? min(1.0, max(0.0, Double(positionMs) / Double(durationMs))) : 0 }
    var remainingMs: Int64? {
        guard durationMs > 0, positionMs > 0, positionMs < durationMs - 30_000 else { return nil }
        return max(60_000, durationMs - positionMs)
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
    static let maxItems = 200
    static func normalizeImdbId(_ raw: String) -> String { SharedShelfLogic.normalizeImdbId(raw) }
    static func stripEpisodeSuffix(_ title: String) -> String { SharedShelfLogic.stripEpisodeSuffix(title) }
    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool { SharedShelfLogic.isResumable(positionMs: positionMs, durationMs: durationMs) }

    static func resumePositionMs(item: RecentWatchItem?) -> Int64 {
        guard let item else { return 0 }
        return isResumable(positionMs: item.positionMs, durationMs: item.durationMs) ? item.positionMs : 0
    }

    static func resumePositionMs(
        items: [RecentWatchItem], id: String = "", imdbId: String = "", season: Int? = nil, episode: Int? = nil,
        entryKey: String = "", externalUrl: String = ""
    ) -> Int64 {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines), cleanImdb = normalizeImdbId(imdbId)
        let cleanEntryKey = entryKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanExtUrl = externalUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let matched = items.first { item in
            let epMatch = (season == nil && episode == nil) || (item.season == season && item.episode == episode)
            if !cleanEntryKey.isEmpty && item.entryKey == cleanEntryKey { return true }
            if !cleanExtUrl.isEmpty && item.externalUrl.caseInsensitiveCompare(cleanExtUrl) == .orderedSame { return true }
            if !cleanId.isEmpty && item.id == cleanId && epMatch { return true }
            if !cleanImdb.isEmpty && normalizeImdbId(item.imdbId) == cleanImdb && epMatch { return true }
            return false
        }
        return resumePositionMs(item: matched)
    }

    static func latestWatchedForImdb(_ items: [RecentWatchItem], imdbId: String) -> RecentWatchItem? {
        let clean = normalizeImdbId(imdbId)
        return clean.isEmpty ? nil : items.first { normalizeImdbId($0.imdbId) == clean }
    }

    static func upsert(existing: [RecentWatchItem], incoming: RecentWatchItem, maxItems: Int = maxItems) -> [RecentWatchItem] {
        let cleanId = incoming.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return existing }
        let merged: RecentWatchItem
        if let prev = existing.first(where: { $0.id == cleanId }) {
            let episodeChanged = (incoming.season != nil || incoming.episode != nil)
                && (prev.season != nil || prev.episode != nil)
                && (incoming.season != prev.season || incoming.episode != prev.episode)
            merged = RecentWatchItem(
                id: cleanId,
                kind: incoming.kind.isEmpty ? prev.kind : incoming.kind,
                title: incoming.title.isEmpty ? prev.title : incoming.title,
                subtitle: (episodeChanged || !incoming.subtitle.isEmpty) ? incoming.subtitle : prev.subtitle,
                imdbId: incoming.imdbId.isEmpty ? prev.imdbId : incoming.imdbId,
                mediaType: incoming.mediaType.isEmpty ? prev.mediaType : incoming.mediaType,
                genres: incoming.genres.isEmpty ? prev.genres : incoming.genres,
                entryKey: incoming.entryKey.isEmpty ? prev.entryKey : incoming.entryKey,
                externalUrl: incoming.externalUrl.isEmpty ? prev.externalUrl : incoming.externalUrl,
                source: incoming.source.isEmpty ? prev.source : incoming.source,
                backdropUrl: incoming.backdropUrl.isEmpty ? prev.backdropUrl : incoming.backdropUrl,
                thumbnailUrl: incoming.thumbnailUrl.isEmpty ? prev.thumbnailUrl : incoming.thumbnailUrl,
                year: incoming.year ?? prev.year,
                season: incoming.season ?? prev.season,
                episode: incoming.episode ?? prev.episode,
                positionMs: (episodeChanged || incoming.positionMs > 0) ? incoming.positionMs : prev.positionMs,
                durationMs: (episodeChanged || incoming.durationMs > 0) ? incoming.durationMs : prev.durationMs,
                watchedAtMs: incoming.watchedAtMs > 0 ? incoming.watchedAtMs : prev.watchedAtMs
            )
        } else {
            var copy = incoming; copy.id = cleanId; merged = copy
        }
        return Array(([merged] + existing.filter { $0.id != cleanId }).prefix(max(1, maxItems)))
    }

    static func remove(existing: [RecentWatchItem], id: String) -> [RecentWatchItem] { existing.filter { $0.id != id } }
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
