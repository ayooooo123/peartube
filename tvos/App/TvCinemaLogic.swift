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

struct TvCatalogShelf: Identifiable, Hashable {
    let id, title, type, list, genre: String
    var items: [TvCatalogItem]
    var loadingMore = false
    var hasMore = true
    var nextSkip = 0
}

enum TvShelfLogic {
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
    static func normalizedKey(_ item: TvCatalogItem) -> String { SharedShelfLogic.normalizedKey(item) }

    static func deduplicateShelves(_ shelves: [TvCatalogShelf]) -> [TvCatalogShelf] {
        var seen = Set<String>()
        return shelves.map { shelf in
            var copy = shelf
            copy.items = SharedShelfLogic.deduplicateItems(shelf.items, seen: &seen)
            return copy
        }
    }

    static func mergePageItems(existing: [TvCatalogItem], incoming: [TvCatalogItem], globalExcludedIds: Set<String> = []) -> [TvCatalogItem] {
        SharedShelfLogic.mergePageItems(existing: existing, incoming: incoming, globalExcludedIds: globalExcludedIds)
    }
}

enum TvSimilarTitlesLogic {
    typealias SimilarQuerySpec = SharedSimilarQuerySpec

    static func canPinSimilar(engineProvisional: Bool?) -> Bool { engineProvisional == false }
    static func canonicalGenre(for raw: String) -> String? { SharedShelfLogic.extendedCanonicalGenre(for: raw) }
    static func buildQuerySpecs(mediaType: String, genres: [String]) -> [SimilarQuerySpec] {
        SharedShelfLogic.buildSimilarQuerySpecs(mediaType: mediaType, genres: genres)
    }
    static func rankSimilar(
        targetImdbId: String, targetTitle: String, targetType: String, targetGenres: [String],
        targetYear: Int?, candidates: [TvCatalogItem], sessionSeed: UInt64, limit: Int = 18
    ) -> [TvCatalogItem] {
        SharedShelfLogic.rankSimilar(
            targetImdbId: targetImdbId, targetTitle: targetTitle, targetType: targetType,
            targetGenres: targetGenres, targetYear: targetYear, candidates: candidates,
            sessionSeed: sessionSeed, limit: limit
        )
    }
}

// MARK: - Clock, Runtime, Ends-At & Progressive Quick-Seek Math

enum TvClockLogic {
    private static func compileRegex(_ pattern: String) -> NSRegularExpression? {
        do { return try NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) } catch { return nil }
    }
    private static let hoursMinsRegex = compileRegex(#"(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:s|utes?)?)?)?"#)
    private static let minsRegex = compileRegex(#"(\d+)\s*m(?:in(?:s|utes?)?)?"#)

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

    static func formatClock(_ ms: Int64) -> String {
        let s = max(0, Int(ms / 1000))
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }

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

struct TvRecentWatchItem: Identifiable, Codable, Hashable {
    var id, kind, title, subtitle, imdbId, mediaType, entryKey, externalUrl, source, backdropUrl, thumbnailUrl: String
    var year, season, episode: Int?
    var positionMs, durationMs, watchedAtMs: Int64

    var progressFraction: Double { durationMs > 0 ? min(1.0, max(0.0, Double(positionMs) / Double(durationMs))) : 0 }
    var remainingMs: Int64? {
        guard durationMs > 0, positionMs > 0, positionMs < durationMs - 30_000 else { return nil }
        return max(60_000, durationMs - positionMs)
    }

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

enum TvRecentWatchLogic {
    static let maxItems = 200
    static func normalizeImdbId(_ raw: String) -> String { SharedShelfLogic.normalizeImdbId(raw) }
    static func stripEpisodeSuffix(_ title: String) -> String { SharedShelfLogic.stripEpisodeSuffix(title) }
    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool { SharedShelfLogic.isResumable(positionMs: positionMs, durationMs: durationMs) }

    static func resumePositionMs(item: TvRecentWatchItem?) -> Int64 {
        guard let item else { return 0 }
        return isResumable(positionMs: item.positionMs, durationMs: item.durationMs) ? item.positionMs : 0
    }

    static func resumePositionMs(
        items: [TvRecentWatchItem], id: String = "", imdbId: String = "", season: Int? = nil, episode: Int? = nil,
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

    static func latestWatchedForImdb(_ items: [TvRecentWatchItem], imdbId: String) -> TvRecentWatchItem? {
        let clean = normalizeImdbId(imdbId)
        return clean.isEmpty ? nil : items.first { normalizeImdbId($0.imdbId) == clean }
    }

    static func resolveResumeEpisode(
        routeSeason: Int?, routeEpisode: Int?, recent: TvRecentWatchItem?, localSeason: Int? = nil, localEpisode: Int? = nil
    ) -> (season: Int?, episode: Int?) {
        if let rs = routeSeason, let re = routeEpisode { return (rs, re) }
        if let rs = recent?.season, let re = recent?.episode { return (rs, re) }
        if let ls = localSeason, let le = localEpisode { return (ls, le) }
        return (routeSeason ?? recent?.season ?? localSeason, routeEpisode ?? recent?.episode ?? localEpisode)
    }

    static func upsert(existing: [TvRecentWatchItem], incoming: TvRecentWatchItem, maxItems: Int = maxItems) -> [TvRecentWatchItem] {
        let cleanId = incoming.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return existing }
        let merged: TvRecentWatchItem
        if let prev = existing.first(where: { $0.id == cleanId }) {
            let episodeChanged = (incoming.season != nil || incoming.episode != nil)
                && (prev.season != nil || prev.episode != nil)
                && (incoming.season != prev.season || incoming.episode != prev.episode)
            merged = TvRecentWatchItem(
                id: cleanId,
                kind: incoming.kind.isEmpty ? prev.kind : incoming.kind,
                title: incoming.title.isEmpty ? prev.title : incoming.title,
                subtitle: incoming.subtitle.isEmpty ? prev.subtitle : incoming.subtitle,
                imdbId: incoming.imdbId.isEmpty ? prev.imdbId : incoming.imdbId,
                mediaType: incoming.mediaType.isEmpty ? prev.mediaType : incoming.mediaType,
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
            merged = incoming
        }
        return Array(([merged] + existing.filter { $0.id != cleanId }).prefix(max(1, maxItems)))
    }

    static func remove(existing: [TvRecentWatchItem], id: String) -> [TvRecentWatchItem] { existing.filter { $0.id != id } }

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

    static func encodeJSON(_ items: [TvRecentWatchItem]) -> Data? { SharedShelfLogic.encodeJSON(items) }
    static func decodeJSON(_ data: Data?) -> [TvRecentWatchItem] { SharedShelfLogic.decodeJSON(data, fallback: []) }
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
    static func extractImdbId(_ raw: String?) -> String? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty,
              let range = clean.range(of: #"tt\d{5,}"#, options: [.regularExpression, .caseInsensitive]) else { return nil }
        return String(clean[range]).lowercased()
    }

    private static func resolveOrMetahub(rawUrl: String?, imdbOrId: String?, relayUrl: String?, path: String) -> String {
        let explicit = resolveLoopbackURL(rawUrl, relayUrl: relayUrl)
        if !explicit.isEmpty { return explicit }
        guard let tt = extractImdbId(imdbOrId) else { return "" }
        return "https://images.metahub.space/\(path)/\(tt)/img"
    }

    static func posterURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        resolveOrMetahub(rawUrl: rawUrl, imdbOrId: imdbOrId, relayUrl: relayUrl, path: "poster/medium")
    }

    static func backdropURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        resolveOrMetahub(rawUrl: rawUrl, imdbOrId: imdbOrId, relayUrl: relayUrl, path: "background/large")
    }

    static func resolveLoopbackURL(_ rawUrl: String?, relayUrl: String?) -> String {
        guard let clean = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else { return "" }
        let base = relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        let lower = clean.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") {
            if !base.isEmpty && isLoopbackURL(clean),
               let schemeEnd = clean.range(of: "://")?.upperBound,
               let pathStart = clean[schemeEnd...].firstIndex(of: "/") {
                return "\(base)\(clean[pathStart...])"
            }
            return clean
        }
        guard !base.isEmpty else { return "" }
        return clean.hasPrefix("/") ? "\(base)\(clean)" : "\(base)/\(clean)"
    }

    static func isLoopbackURL(_ url: String) -> Bool {
        guard let schemeEnd = url.range(of: "://")?.upperBound else { return false }
        let remainder = url[schemeEnd...]
        let hostPort = (remainder.firstIndex(of: "/").map { remainder[..<$0] } ?? remainder).lowercased()
        return hostPort.hasPrefix("127.0.0.1:") || hostPort.hasPrefix("localhost:") || hostPort.hasPrefix("[::1]:")
    }
}
