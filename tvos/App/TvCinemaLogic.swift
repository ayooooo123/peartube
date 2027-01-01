import Foundation

// MARK: - Catalog & Shelf Models

struct TvCatalogItem: Identifiable, Codable, Hashable, CatalogItemLike {
    var id, imdbId, type, title: String
    var year: Int?
    var runtime, rating: String
    var genres: [String]
    var description, poster, backdrop: String
    var inLibrary, savedLocally: Bool
    var libraryCopies: Int

    var isSeries: Bool { type.lowercased() == "series" }

    init(
        id: String, imdbId: String, type: String = "movie", title: String, year: Int? = nil,
        runtime: String = "", rating: String = "", genres: [String] = [], description: String = "",
        poster: String = "", backdrop: String = "", inLibrary: Bool = false, savedLocally: Bool = false, libraryCopies: Int = 0
    ) {
        self.id = id; self.imdbId = imdbId; self.type = type; self.title = title; self.year = year
        self.runtime = runtime; self.rating = rating; self.genres = genres; self.description = description
        self.poster = poster; self.backdrop = backdrop; self.inLibrary = inLibrary
        self.savedLocally = savedLocally; self.libraryCopies = libraryCopies
    }
}

struct TvCatalogEpisode: Identifiable, Codable, Hashable {
    var id: String
    var season, episode: Int
    var title, overview, thumbnail, released: String
    var rating: String = ""
}

struct TvCatalogDetail: Codable, Hashable {
    var id, imdbId, type, title: String
    var year: Int?
    var runtime, rating: String
    var genres: [String]
    var description: String
    var director, cast: [String]
    var poster, backdrop: String
    var episodes: [TvCatalogEpisode]
    var inLibrary, savedLocally: Bool
    var libraryCopies: Int
    var writer: [String] = []
    var awards = "", country = "", status = "", releaseInfo = ""
    var trailers: [String] = []
    var isSeries: Bool { type.lowercased() == "series" }
}

typealias TvShelfSpec = CatalogShelfSpec
typealias TvSeededSplitMix64 = SeededSplitMix64

struct TvCatalogShelf: Identifiable, Hashable, CatalogShelfLike {
    let id, title, type, list, genre: String
    var items: [TvCatalogItem]
    var loadingMore = false
    var hasMore = true
    var nextSkip = 0
}

enum TvShelfLogic: SharedShelfLogicAPI {
    typealias Item = TvCatalogItem
    typealias Shelf = TvCatalogShelf
}

enum TvSimilarTitlesLogic: SharedSimilarTitlesLogicAPI {
    typealias Item = TvCatalogItem

    static func canPinSimilar(engineProvisional: Bool?) -> Bool { engineProvisional == false }
}

// MARK: - Clock, Runtime, Ends-At & Progressive Quick-Seek Math

enum TvClockLogic {
    private static let hoursMinsRegex = SharedMediaUtil.compileRegex(#"(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:s|utes?)?)?)?"#, options: [.caseInsensitive])
    private static let minsRegex = SharedMediaUtil.compileRegex(#"(\d+)\s*m(?:in(?:s|utes?)?)?"#, options: [.caseInsensitive])

    static func parseRuntimeMs(_ raw: String?) -> Int64? {
        guard let text = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else { return nil }
        let full = NSRange(text.startIndex..., in: text)
        if let match = hoursMinsRegex?.firstMatch(in: text, range: full),
           let hRange = Range(match.range(at: 1), in: text),
           let hours = Int64(text[hRange]) {
            let mins: Int64 = (match.range(at: 2).location != NSNotFound)
                ? (Range(match.range(at: 2), in: text).flatMap { Int64(text[$0]) } ?? 0) : 0
            let totalMins = hours * 60 + mins
            return (1...2400).contains(totalMins) ? totalMins * 60_000 : nil
        }
        if let match = minsRegex?.firstMatch(in: text, range: full),
           let mRange = Range(match.range(at: 1), in: text),
           let mins = Int64(text[mRange]) {
            return (1...2400).contains(mins) ? mins * 60_000 : nil
        }
        if text.count <= 4, text.allSatisfy(\.isNumber), let mins = Int64(text) {
            return (1...2400).contains(mins) ? mins * 60_000 : nil
        }
        return nil
    }

    static func formatDurationShort(_ durationMs: Int64) -> String {
        guard durationMs > 0 else { return "" }
        let totalMins = max(1, Int((Double(durationMs) / 60_000.0).rounded()))
        let hours = totalMins / 60, mins = totalMins % 60
        if hours > 0 && mins > 0 { return "\(hours)h \(mins)m" }
        return hours > 0 ? "\(hours)h" : "\(mins)m"
    }

    static func formatClock(_ ms: Int64) -> String { SharedMediaUtil.formatClock(ms) }

    static func formatSeekDelta(_ deltaMs: Int64) -> String {
        let sign = deltaMs >= 0 ? "+" : "-"
        let absSec = Int((Double(abs(deltaMs)) / 1000.0).rounded())
        if absSec < 60 { return "\(sign)\(absSec)s" }
        let mins = absSec / 60, secs = absSec % 60
        return secs == 0 ? "\(sign)\(mins)m" : "\(sign)\(mins)m \(secs)s"
    }

    static func formatWallClock(date: Date, is24Hour: Bool, timeZone: TimeZone = .current, locale: Locale = Locale(identifier: "en_US_POSIX")) -> String {
        let fmt = DateFormatter()
        fmt.locale = locale; fmt.timeZone = timeZone; fmt.dateFormat = is24Hour ? "HH:mm" : "h:mm a"
        return fmt.string(from: date)
    }

    static func formatEndsAt(now: Date, remainingMs: Int64, is24Hour: Bool, timeZone: TimeZone = .current, locale: Locale = Locale(identifier: "en_US_POSIX")) -> String? {
        guard remainingMs > 0 else { return nil }
        return "Ends at \(formatWallClock(date: now.addingTimeInterval(Double(remainingMs) / 1000.0), is24Hour: is24Hour, timeZone: timeZone, locale: locale))"
    }

    static func seekStepMs(repeatCount: Int) -> Int64 {
        switch repeatCount {
        case ..<3: return 10_000
        case ..<7: return 30_000
        case ..<13: return 60_000
        default: return 120_000
        }
    }
}

// MARK: - Extensive Watch History (200 items)

enum TvWatchHistoryFilter: String, CaseIterable, Identifiable {
    case all = "All", inProgress = "In Progress", moviesAndShows = "Movies & Shows", videos = "Videos"
    var id: String { rawValue }
    var label: String { rawValue }
}

struct TvRecentWatchItem: Identifiable, Codable, Hashable, RecentWatchItemLike {
    var id, kind, title, subtitle, imdbId, mediaType, entryKey, externalUrl, source, backdropUrl, thumbnailUrl: String
    var year, season, episode: Int?
    var positionMs, durationMs, watchedAtMs: Int64

    init(
        id: String, kind: String = "catalog", title: String, subtitle: String = "", imdbId: String = "",
        mediaType: String = "movie", entryKey: String = "", externalUrl: String = "", source: String = "",
        backdropUrl: String = "", thumbnailUrl: String = "", year: Int? = nil, season: Int? = nil, episode: Int? = nil,
        positionMs: Int64 = 0, durationMs: Int64 = 0, watchedAtMs: Int64 = 0
    ) {
        self.id = id; self.kind = kind; self.title = title; self.subtitle = subtitle; self.imdbId = imdbId
        self.mediaType = mediaType; self.entryKey = entryKey; self.externalUrl = externalUrl; self.source = source
        self.backdropUrl = backdropUrl; self.thumbnailUrl = thumbnailUrl; self.year = year; self.season = season
        self.episode = episode; self.positionMs = positionMs; self.durationMs = durationMs; self.watchedAtMs = watchedAtMs
    }
}

enum TvRecentWatchLogic: SharedRecentWatchLogicAPI {
    typealias WatchItem = TvRecentWatchItem

    static func resolveResumeEpisode(
        routeSeason: Int?, routeEpisode: Int?, recent: TvRecentWatchItem?, localSeason: Int? = nil, localEpisode: Int? = nil
    ) -> (season: Int?, episode: Int?) {
        if let rs = routeSeason, let re = routeEpisode { return (rs, re) }
        if let rs = recent?.season, let re = recent?.episode { return (rs, re) }
        if let ls = localSeason, let le = localEpisode { return (ls, le) }
        return (routeSeason ?? recent?.season ?? localSeason, routeEpisode ?? recent?.episode ?? localEpisode)
    }

    static func upsert(existing: [TvRecentWatchItem], incoming: TvRecentWatchItem, maxItems: Int = Self.maxItems) -> [TvRecentWatchItem] {
        SharedRecentWatchLogic.upsert(existing: existing, incoming: incoming, maxItems: maxItems)
    }

    static func filter(items: [TvRecentWatchItem], by filter: TvWatchHistoryFilter) -> [TvRecentWatchItem] {
        switch filter {
        case .all: return items
        case .inProgress: return items.filter { $0.remainingMs != nil && $0.progressFraction >= 0.01 && $0.progressFraction <= 0.96 }
        case .moviesAndShows: return items.filter { $0.kind != "external_video" && $0.mediaType != "video" }
        case .videos: return items.filter { $0.kind == "external_video" || $0.mediaType == "video" }
        }
    }

    static func formatWatchedAgo(
        watchedAtMs: Int64, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0),
        timeZone: TimeZone = .current, locale: Locale = Locale(identifier: "en_US_POSIX")
    ) -> String {
        guard watchedAtMs > 0 else { return "" }
        let diffMs = max(0, nowMs - watchedAtMs)
        let mins = diffMs / 60_000, hours = diffMs / 3_600_000, days = diffMs / 86_400_000
        if mins < 2 { return "Just now" }
        if mins < 60 { return "\(mins)m ago" }
        if hours < 24 { return "\(hours)h ago" }
        if days == 1 { return "Yesterday" }
        if days < 7 { return "\(days)d ago" }
        let fmt = DateFormatter(); fmt.locale = locale; fmt.timeZone = timeZone; fmt.dateFormat = "MMM d"
        return fmt.string(from: Date(timeIntervalSince1970: Double(watchedAtMs) / 1000.0))
    }
}

// MARK: - Persistent Search History (40 items)

struct TvSearchHistoryEntry: Identifiable, Codable, Hashable {
    var id: String { query.lowercased() }
    var query: String
    var searchedAtMs: Int64
}

enum TvSearchHistoryLogic {
    static let maxItems = 40

    static func record(existing: [TvSearchHistoryEntry], rawQuery: String, nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0), maxItems: Int = maxItems) -> [TvSearchHistoryEntry] {
        let clean = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count >= 2 else { return existing }
        let rest = existing.filter { $0.query.caseInsensitiveCompare(clean) != .orderedSame }
        return Array(([TvSearchHistoryEntry(query: clean, searchedAtMs: nowMs)] + rest).prefix(max(1, maxItems)))
    }

    static func remove(existing: [TvSearchHistoryEntry], query: String) -> [TvSearchHistoryEntry] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return existing.filter { $0.query.caseInsensitiveCompare(needle) != .orderedSame }
    }

    static func matchingSuggestions(existing: [TvSearchHistoryEntry], prefix: String, limit: Int = 8) -> [TvSearchHistoryEntry] {
        let needle = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return Array(existing.filter { $0.query.localizedCaseInsensitiveContains(needle) && $0.query.caseInsensitiveCompare(needle) != .orderedSame }.prefix(max(1, limit)))
    }

    static func encodeJSON(_ items: [TvSearchHistoryEntry]) -> Data? { SharedShelfLogic.encodeJSON(items) }
    static func decodeJSON(_ data: Data?) -> [TvSearchHistoryEntry] { SharedShelfLogic.decodeJSON(data, fallback: []) }
}

// MARK: - URL & Metahub Artwork Resolution

enum TvArtworkURL {
    static func extractImdbId(_ raw: String?) -> String? { SharedMediaUtil.extractImdbId(raw) }
    static func posterURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        SharedMediaUtil.metahubArtworkURL(rawUrl: rawUrl, imdbOrId: imdbOrId, relayUrl: relayUrl, path: "poster/medium")
    }
    static func backdropURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        SharedMediaUtil.metahubArtworkURL(rawUrl: rawUrl, imdbOrId: imdbOrId, relayUrl: relayUrl, path: "background/large")
    }
    static func resolveLoopbackURL(_ rawUrl: String?, relayUrl: String?) -> String {
        SharedMediaUtil.resolveLoopbackURL(rawUrl, relayUrl: relayUrl)
    }
    static func isLoopbackURL(_ url: String) -> Bool { SharedMediaUtil.isLoopbackURL(url) }
}
