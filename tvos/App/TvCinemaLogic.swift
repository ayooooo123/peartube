import Foundation

// MARK: - Catalog & Shelf Models

struct TvCatalogItem: Identifiable, Codable, Hashable {
    var id: String
    var imdbId: String
    var type: String // "movie" | "series"
    var title: String
    var year: Int?
    var runtime: String
    var rating: String
    var genres: [String]
    var description: String
    var poster: String
    var backdrop: String
    var inLibrary: Bool
    var savedLocally: Bool
    var libraryCopies: Int

    var isSeries: Bool { type.lowercased() == "series" }

    init(
        id: String,
        imdbId: String,
        type: String = "movie",
        title: String,
        year: Int? = nil,
        runtime: String = "",
        rating: String = "",
        genres: [String] = [],
        description: String = "",
        poster: String = "",
        backdrop: String = "",
        inLibrary: Bool = false,
        savedLocally: Bool = false,
        libraryCopies: Int = 0
    ) {
        self.id = id
        self.imdbId = imdbId
        self.type = type
        self.title = title
        self.year = year
        self.runtime = runtime
        self.rating = rating
        self.genres = genres
        self.description = description
        self.poster = poster
        self.backdrop = backdrop
        self.inLibrary = inLibrary
        self.savedLocally = savedLocally
        self.libraryCopies = libraryCopies
    }
}

extension TvCatalogItem {
    var posterRowItem: TvPosterRowItem {
        TvPosterRowItem(
            id: id,
            title: title,
            meta: year.map(String.init) ?? "",
            posterUrl: poster,
            wideUrl: backdrop,
            mark: inLibrary || libraryCopies > 0 ? .saved : nil
        )
    }
}

struct TvCatalogEpisode: Identifiable, Codable, Hashable {
    var id: String
    var season: Int
    var episode: Int
    var title: String
    var overview: String
    var thumbnail: String
    var released: String
    var rating: String = ""

    var codeLabel: String {
        String(format: "S%02dE%02d", season, episode)
    }
}

struct TvCatalogDetail: Codable, Hashable {
    var id: String
    var imdbId: String
    var type: String
    var title: String
    var year: Int?
    var runtime: String
    var rating: String
    var genres: [String]
    var description: String
    var director: [String]
    var cast: [String]
    var poster: String
    var backdrop: String
    var episodes: [TvCatalogEpisode]
    var inLibrary: Bool
    var savedLocally: Bool
    var libraryCopies: Int
    var writer: [String] = []
    var awards: String = ""
    var country: String = ""
    var status: String = ""
    var releaseInfo: String = ""
    var trailers: [String] = []

    var isSeries: Bool { type.lowercased() == "series" }
}

struct TvShelfSpec: Hashable {
    let id: String
    let title: String
    let type: String
    let list: String
    let genre: String

    init(id: String, title: String, type: String, list: String = "top", genre: String = "") {
        self.id = id
        self.title = title
        self.type = type
        self.list = list
        self.genre = genre
    }
}

struct TvCatalogShelf: Identifiable, Hashable {
    let id: String
    let title: String
    let type: String
    let list: String
    let genre: String
    var items: [TvCatalogItem]
    var loadingMore: Bool = false
    var hasMore: Bool = true
    var nextSkip: Int = 0
}

// MARK: - Deterministic Session PRNG (FNV-1a 64-bit + SplitMix64)

struct TvSeededSplitMix64: RandomNumberGenerator {
    private var state: UInt64

    init(seed: UInt64) {
        self.state = seed == 0 ? 0x9e3779b97f4a7c15 : seed
    }

    mutating func next() -> UInt64 {
        state &+= 0x9e3779b97f4a7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }
}

// MARK: - Curated Shelf Rules & Zero-Duplicate Pagination (Parity with Android TV)

enum TvShelfLogic {
    static func stableHash64(_ text: String) -> UInt64 {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x100000001b3
        }
        return hash
    }

    private static func mixSeed(sessionSeed: UInt64, scopeKey: String) -> UInt64 {
        let scopeHash = stableHash64(scopeKey)
        var z = sessionSeed ^ (scopeHash &+ 0x9e3779b97f4a7c15 &+ (sessionSeed << 6) &+ (sessionSeed >> 2))
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }

    static func deterministicUnitDouble(sessionSeed: UInt64, scopeKey: String) -> Double {
        var rng = TvSeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        let top53 = rng.next() >> 11
        return Double(top53) / Double(UInt64(1) << 53)
    }

    static func shuffleForSession<T>(_ items: [T], sessionSeed: UInt64, scopeKey: String) -> [T] {
        guard items.count > 1 else { return items }
        var rng = TvSeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        var result = items
        for i in stride(from: result.count - 1, through: 1, by: -1) {
            let j = Int.random(in: 0...i, using: &rng)
            if i != j {
                result.swapAt(i, j)
            }
        }
        return result
    }

    static let homeShelfSpecs: [TvShelfSpec] = [
        TvShelfSpec(id: "home_trending_movies", title: "Trending Movies", type: "movie", list: "top"),
        TvShelfSpec(id: "home_trending_series", title: "Trending TV Shows", type: "series", list: "top"),
        TvShelfSpec(id: "home_scifi_movies", title: "Sci-Fi & Future Cinema", type: "movie", list: "top", genre: "Sci-Fi"),
        TvShelfSpec(id: "home_drama_series", title: "Acclaimed Drama Series", type: "series", list: "imdbRating", genre: "Drama"),
        TvShelfSpec(id: "home_action_movies", title: "Action & Adventure", type: "movie", list: "top", genre: "Action"),
        TvShelfSpec(id: "home_crime_series", title: "Crime & Mystery Series", type: "series", list: "top", genre: "Crime"),
        TvShelfSpec(id: "home_thriller_movies", title: "Edge-of-Your-Seat Thrillers", type: "movie", list: "top", genre: "Thriller"),
        TvShelfSpec(id: "home_comedy_series", title: "Comedy Series", type: "series", list: "top", genre: "Comedy"),
        TvShelfSpec(id: "home_top_rated_movies", title: "Critically Acclaimed Films", type: "movie", list: "imdbRating"),
        TvShelfSpec(id: "home_scifi_series", title: "Sci-Fi & Fantasy Series", type: "series", list: "top", genre: "Sci-Fi"),
        TvShelfSpec(id: "home_mystery_movies", title: "Mystery & Detective Films", type: "movie", list: "top", genre: "Mystery"),
        TvShelfSpec(id: "home_thriller_series", title: "Binge-Worthy Thriller Series", type: "series", list: "top", genre: "Thriller"),
        TvShelfSpec(id: "home_horror_movies", title: "Horror & Midnight Cinema", type: "movie", list: "top", genre: "Horror"),
        TvShelfSpec(id: "home_top_rated_series", title: "Highest Rated TV Series", type: "series", list: "imdbRating"),
        TvShelfSpec(id: "home_docs_movies", title: "Documentaries & True Stories", type: "movie", list: "top", genre: "Documentary"),
        TvShelfSpec(id: "home_fantasy_movies", title: "Epic Fantasy & Adventure", type: "movie", list: "top", genre: "Fantasy"),
        TvShelfSpec(id: "home_action_series", title: "Action & Spy Series", type: "series", list: "top", genre: "Action"),
        TvShelfSpec(id: "home_comedy_movies", title: "Comedy Films", type: "movie", list: "top", genre: "Comedy"),
        TvShelfSpec(id: "home_docs_series", title: "Docuseries & Real World", type: "series", list: "top", genre: "Documentary"),
        TvShelfSpec(id: "home_animation_movies", title: "Animation & Family", type: "movie", list: "top", genre: "Animation")
    ]

    static let discoverMovieShelfSpecs: [TvShelfSpec] = [
        TvShelfSpec(id: "disc_m_top", title: "Trending Movies", type: "movie", list: "top"),
        TvShelfSpec(id: "disc_m_rated", title: "Top Rated Cinema", type: "movie", list: "imdbRating"),
        TvShelfSpec(id: "disc_m_action", title: "Action", type: "movie", list: "top", genre: "Action"),
        TvShelfSpec(id: "disc_m_scifi", title: "Sci-Fi", type: "movie", list: "top", genre: "Sci-Fi"),
        TvShelfSpec(id: "disc_m_thriller", title: "Thriller", type: "movie", list: "top", genre: "Thriller"),
        TvShelfSpec(id: "disc_m_drama", title: "Drama", type: "movie", list: "top", genre: "Drama"),
        TvShelfSpec(id: "disc_m_comedy", title: "Comedy", type: "movie", list: "top", genre: "Comedy"),
        TvShelfSpec(id: "disc_m_horror", title: "Horror", type: "movie", list: "top", genre: "Horror"),
        TvShelfSpec(id: "disc_m_crime", title: "Crime & Noir", type: "movie", list: "top", genre: "Crime"),
        TvShelfSpec(id: "disc_m_mystery", title: "Mystery", type: "movie", list: "top", genre: "Mystery"),
        TvShelfSpec(id: "disc_m_fantasy", title: "Fantasy", type: "movie", list: "top", genre: "Fantasy"),
        TvShelfSpec(id: "disc_m_adventure", title: "Adventure", type: "movie", list: "top", genre: "Adventure"),
        TvShelfSpec(id: "disc_m_bio", title: "Biography", type: "movie", list: "top", genre: "Biography"),
        TvShelfSpec(id: "disc_m_history", title: "History & War", type: "movie", list: "top", genre: "History"),
        TvShelfSpec(id: "disc_m_doc", title: "Documentary", type: "movie", list: "top", genre: "Documentary"),
        TvShelfSpec(id: "disc_m_anim", title: "Animation", type: "movie", list: "top", genre: "Animation")
    ]

    static let discoverSeriesShelfSpecs: [TvShelfSpec] = [
        TvShelfSpec(id: "disc_s_top", title: "Trending TV Shows", type: "series", list: "top"),
        TvShelfSpec(id: "disc_s_rated", title: "Highest Rated Series", type: "series", list: "imdbRating"),
        TvShelfSpec(id: "disc_s_drama", title: "Drama", type: "series", list: "top", genre: "Drama"),
        TvShelfSpec(id: "disc_s_scifi", title: "Sci-Fi & Fantasy", type: "series", list: "top", genre: "Sci-Fi"),
        TvShelfSpec(id: "disc_s_crime", title: "Crime & Mystery", type: "series", list: "top", genre: "Crime"),
        TvShelfSpec(id: "disc_s_mystery", title: "Mystery", type: "series", list: "top", genre: "Mystery"),
        TvShelfSpec(id: "disc_s_comedy", title: "Comedy", type: "series", list: "top", genre: "Comedy"),
        TvShelfSpec(id: "disc_s_action", title: "Action & Adventure", type: "series", list: "top", genre: "Action"),
        TvShelfSpec(id: "disc_s_thriller", title: "Thriller", type: "series", list: "top", genre: "Thriller"),
        TvShelfSpec(id: "disc_s_horror", title: "Horror", type: "series", list: "top", genre: "Horror"),
        TvShelfSpec(id: "disc_s_fantasy", title: "Fantasy", type: "series", list: "top", genre: "Fantasy"),
        TvShelfSpec(id: "disc_s_adventure", title: "Adventure", type: "series", list: "top", genre: "Adventure"),
        TvShelfSpec(id: "disc_s_doc", title: "Docuseries", type: "series", list: "top", genre: "Documentary"),
        TvShelfSpec(id: "disc_s_anim", title: "Animation", type: "series", list: "top", genre: "Animation")
    ]

    static let discoverGenres: [(id: String, label: String)] = [
        ("", "All"),
        ("Action", "Action"),
        ("Sci-Fi", "Sci-Fi"),
        ("Thriller", "Thriller"),
        ("Drama", "Drama"),
        ("Crime", "Crime"),
        ("Mystery", "Mystery"),
        ("Comedy", "Comedy"),
        ("Horror", "Horror"),
        ("Fantasy", "Fantasy"),
        ("Adventure", "Adventure"),
        ("Biography", "Biography"),
        ("History", "History"),
        ("Animation", "Animation"),
        ("Documentary", "Documentary")
    ]

    static func normalizedKey(_ item: TvCatalogItem) -> String {
        let imdb = item.imdbId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !imdb.isEmpty { return imdb }
        return "\(item.type.lowercased()):\(item.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(item.year ?? 0)"
    }

    static func deduplicateShelves(_ shelves: [TvCatalogShelf]) -> [TvCatalogShelf] {
        var seen = Set<String>()
        return shelves.map { shelf in
            var unique: [TvCatalogItem] = []
            unique.reserveCapacity(shelf.items.count)
            for item in shelf.items {
                let key = normalizedKey(item)
                if seen.insert(key).inserted {
                    unique.append(item)
                }
            }
            var copy = shelf
            copy.items = unique
            return copy
        }
    }

    static func mergePageItems(
        existing: [TvCatalogItem],
        incoming: [TvCatalogItem],
        globalExcludedIds: Set<String> = []
    ) -> [TvCatalogItem] {
        var seen = Set(globalExcludedIds.map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() })
        var out: [TvCatalogItem] = []
        out.reserveCapacity(existing.count + incoming.count)
        for item in existing {
            seen.insert(normalizedKey(item))
            out.append(item)
        }
        for item in incoming {
            let key = normalizedKey(item)
            if seen.insert(key).inserted {
                out.append(item)
            }
        }
        return out
    }
}

// MARK: - Similar Shows / Movies ("More Like This")

enum TvSimilarTitlesLogic {
    struct SimilarQuerySpec: Hashable {
        let type: String
        let list: String
        let genre: String
    }

    /// A Similar list may be kept for the session only after a final engine answer.
    /// `engineProvisional` is nil when the relay was not reached, true for a provisional list,
    /// false for a final one.
    static func canPinSimilar(engineProvisional: Bool?) -> Bool {
        engineProvisional == false
    }

    private static let canonicalGenreMap: [String: String] = {
        var map: [String: String] = [:]
        for entry in TvShelfLogic.discoverGenres where !entry.id.isEmpty {
            map[entry.id.lowercased()] = entry.id
        }
        map["science fiction"] = "Sci-Fi"
        map["sci-fi & fantasy"] = "Sci-Fi"
        map["scifi"] = "Sci-Fi"
        map["sci fi"] = "Sci-Fi"
        map["action & adventure"] = "Action"
        map["war"] = "History"
        map["war & politics"] = "History"
        map["docs"] = "Documentary"
        map["docuseries"] = "Documentary"
        map["family"] = "Animation"
        map["kids"] = "Animation"
        map["noir"] = "Crime"
        map["film-noir"] = "Crime"
        map["romance"] = "Romance"
        map["romantic"] = "Romance"
        map["western"] = "Western"
        map["music"] = "Music"
        map["musical"] = "Music"
        map["sport"] = "Sport"
        map["sports"] = "Sport"
        map["reality-tv"] = "Reality-TV"
        map["reality"] = "Reality-TV"
        map["talk-show"] = "Talk-Show"
        map["game-show"] = "Game-Show"
        map["news"] = "News"
        return map
    }()

    private static let sortedGenrePairs: [(key: String, canonical: String)] = canonicalGenreMap
        .map { ($0.key, $0.value) }
        .sorted { lhs, rhs in
            if lhs.key.count != rhs.key.count { return lhs.key.count > rhs.key.count }
            return lhs.key < rhs.key
        }

    static func canonicalGenre(for raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if let mapped = canonicalGenreMap[lower] {
            return mapped
        }
        for pair in sortedGenrePairs where lower.contains(pair.key) {
            return pair.canonical
        }
        return nil
    }

    static func buildQuerySpecs(mediaType: String, genres: [String]) -> [SimilarQuerySpec] {
        let normalizedType = mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series"
            ? "series"
            : "movie"
        var seen = Set<String>()
        var picked: [String] = []
        for raw in genres {
            guard let canonical = canonicalGenre(for: raw) else { continue }
            if seen.insert(canonical.lowercased()).inserted {
                picked.append(canonical)
                if picked.count == 2 { break }
            }
        }
        if picked.count >= 2 {
            return [
                SimilarQuerySpec(type: normalizedType, list: "top", genre: picked[0]),
                SimilarQuerySpec(type: normalizedType, list: "imdbRating", genre: picked[0]),
                SimilarQuerySpec(type: normalizedType, list: "top", genre: picked[1])
            ]
        }
        if let primary = picked.first {
            return [
                SimilarQuerySpec(type: normalizedType, list: "top", genre: primary),
                SimilarQuerySpec(type: normalizedType, list: "imdbRating", genre: primary)
            ]
        }
        return [
            SimilarQuerySpec(type: normalizedType, list: "top", genre: ""),
            SimilarQuerySpec(type: normalizedType, list: "imdbRating", genre: "")
        ]
    }

    private static func parseRating(_ raw: String) -> Double? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let numberPart = trimmed.split(separator: "/").first.map(String.init) ?? trimmed
        guard let value = Double(numberPart.trimmingCharacters(in: .whitespacesAndNewlines)),
              value.isFinite,
              value > 0 else {
            return nil
        }
        return value
    }

    static func rankSimilar(
        targetImdbId: String,
        targetTitle: String,
        targetType: String,
        targetGenres: [String],
        targetYear: Int?,
        candidates: [TvCatalogItem],
        sessionSeed: UInt64,
        limit: Int = 18
    ) -> [TvCatalogItem] {
        guard limit > 0 else { return [] }
        let cleanTargetImdb = TvRecentWatchLogic.normalizeImdbId(targetImdbId)
        let cleanTargetTitle = targetTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanTargetType = targetType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series"
            ? "series"
            : "movie"

        var orderedTargetGenres: [String] = []
        var targetGenreSet = Set<String>()
        for raw in targetGenres {
            let mapped = canonicalGenre(for: raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines)
            let lowered = mapped.lowercased()
            if !lowered.isEmpty && targetGenreSet.insert(lowered).inserted {
                orderedTargetGenres.append(lowered)
            }
        }
        let primaryGenre = orderedTargetGenres.first
        let jitterAnchor = cleanTargetImdb.isEmpty ? "\(cleanTargetType):\(cleanTargetTitle)" : cleanTargetImdb

        var seenKeys = Set<String>()
        var scored: [(item: TvCatalogItem, key: String, score: Double)] = []
        scored.reserveCapacity(candidates.count)

        for candidate in candidates {
            let candImdb = TvRecentWatchLogic.normalizeImdbId(candidate.imdbId)
            if !cleanTargetImdb.isEmpty && candImdb == cleanTargetImdb {
                continue
            }
            let candTitle = candidate.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let candType = candidate.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series"
                ? "series"
                : "movie"
            if !cleanTargetTitle.isEmpty && candType == cleanTargetType && candTitle == cleanTargetTitle {
                continue
            }

            let key = !candImdb.isEmpty ? candImdb : TvShelfLogic.normalizedKey(candidate)
            guard seenKeys.insert(key).inserted else { continue }

            var candGenreSet = Set<String>()
            for raw in candidate.genres {
                let mapped = canonicalGenre(for: raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines)
                let lowered = mapped.lowercased()
                if !lowered.isEmpty {
                    candGenreSet.insert(lowered)
                }
            }

            let sharedCount = targetGenreSet.intersection(candGenreSet).count
            let unionCount = targetGenreSet.union(candGenreSet).count
            let jaccard = unionCount > 0 ? Double(sharedCount) / Double(unionCount) : 0.0
            var score = jaccard * 5.0

            if let primaryGenre, candGenreSet.contains(primaryGenre) {
                score += 1.5
            }
            if sharedCount >= 2 {
                score += 1.2
            }

            if let ty = targetYear, let cy = candidate.year {
                let diff = abs(ty - cy)
                if diff <= 3 {
                    score += 1.0
                } else if diff <= 8 {
                    score += 0.6
                } else if diff <= 15 {
                    score += 0.25
                }
            }

            if let rating = parseRating(candidate.rating) {
                let clamped = min(4.5, max(0.0, rating - 5.5))
                score += clamped * 0.35
            }

            let jitter = TvShelfLogic.deterministicUnitDouble(
                sessionSeed: sessionSeed,
                scopeKey: "similar:\(jitterAnchor):\(key)"
            ) * 0.45
            score += jitter

            scored.append((item: candidate, key: key, score: score))
        }

        scored.sort { lhs, rhs in
            if lhs.score != rhs.score {
                return lhs.score > rhs.score
            }
            return lhs.key < rhs.key
        }
        return Array(scored.prefix(limit).map(\.item))
    }
}

// MARK: - Clock, Runtime, Ends-At & Progressive Quick-Seek Math

enum TvClockLogic {
    static func parseRuntimeMs(_ raw: String?) -> Int64? {
        guard let raw else { return nil }
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return nil }

        if let regex = try? NSRegularExpression(pattern: #"(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:s|utes?)?)?)?"#, options: [.caseInsensitive]),
           let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
           let hRange = Range(match.range(at: 1), in: text),
           let hours = Int64(text[hRange]) {
            var mins: Int64 = 0
            if match.range(at: 2).location != NSNotFound,
               let mRange = Range(match.range(at: 2), in: text) {
                mins = Int64(text[mRange]) ?? 0
            }
            let totalMins = hours * 60 + mins
            return (1...2400).contains(totalMins) ? totalMins * 60_000 : nil
        }

        if let regex = try? NSRegularExpression(pattern: #"(\d+)\s*m(?:in(?:s|utes?)?)?"#, options: [.caseInsensitive]),
           let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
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
        let hours = totalMins / 60
        let mins = totalMins % 60
        if hours > 0 && mins > 0 { return "\(hours)h \(mins)m" }
        if hours > 0 { return "\(hours)h" }
        return "\(mins)m"
    }

    static func formatClock(_ ms: Int64) -> String {
        let s = max(0, Int(ms / 1000))
        if s >= 3600 {
            return String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60)
        }
        return String(format: "%d:%02d", s / 60, s % 60)
    }

    static func formatSeekDelta(_ deltaMs: Int64) -> String {
        let sign = deltaMs >= 0 ? "+" : "-"
        let absSec = Int((Double(abs(deltaMs)) / 1000.0).rounded())
        if absSec < 60 { return "\(sign)\(absSec)s" }
        let mins = absSec / 60
        let secs = absSec % 60
        if secs == 0 { return "\(sign)\(mins)m" }
        return "\(sign)\(mins)m \(secs)s"
    }

    static func formatWallClock(
        date: Date,
        is24Hour: Bool,
        timeZone: TimeZone = .current,
        locale: Locale = Locale(identifier: "en_US_POSIX")
    ) -> String {
        let fmt = DateFormatter()
        fmt.locale = locale
        fmt.timeZone = timeZone
        fmt.dateFormat = is24Hour ? "HH:mm" : "h:mm a"
        return fmt.string(from: date)
    }

    static func formatEndsAt(
        now: Date,
        remainingMs: Int64,
        is24Hour: Bool,
        timeZone: TimeZone = .current,
        locale: Locale = Locale(identifier: "en_US_POSIX")
    ) -> String? {
        guard remainingMs > 0 else { return nil }
        let finish = now.addingTimeInterval(Double(remainingMs) / 1000.0)
        return "Ends at \(formatWallClock(date: finish, is24Hour: is24Hour, timeZone: timeZone, locale: locale))"
    }

    /// Progressive Siri Remote quick-seek step acceleration (10s -> 30s -> 60s -> 120s).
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
    case all = "All"
    case inProgress = "In Progress"
    case moviesAndShows = "Movies & Shows"
    case videos = "Videos"

    var id: String { rawValue }
    var label: String { rawValue }
}

struct TvRecentWatchItem: Identifiable, Codable, Hashable {
    var id: String
    var kind: String // "library" | "catalog" | "external_video"
    var title: String
    var subtitle: String
    var imdbId: String
    var mediaType: String // "movie" | "series" | "video"
    var entryKey: String
    var externalUrl: String
    var source: String
    var backdropUrl: String
    var thumbnailUrl: String
    var year: Int?
    var season: Int?
    var episode: Int?
    var positionMs: Int64
    var durationMs: Int64
    var watchedAtMs: Int64

    var progressFraction: Double {
        guard durationMs > 0 else { return 0 }
        return min(1.0, max(0.0, Double(positionMs) / Double(durationMs)))
    }

    var remainingMs: Int64? {
        guard durationMs > 0, positionMs > 0, positionMs < durationMs - 30_000 else { return nil }
        return max(60_000, durationMs - positionMs)
    }

    init(
        id: String,
        kind: String = "catalog",
        title: String,
        subtitle: String = "",
        imdbId: String = "",
        mediaType: String = "movie",
        entryKey: String = "",
        externalUrl: String = "",
        source: String = "",
        backdropUrl: String = "",
        thumbnailUrl: String = "",
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        positionMs: Int64 = 0,
        durationMs: Int64 = 0,
        watchedAtMs: Int64 = 0
    ) {
        self.id = id
        self.kind = kind
        self.title = title
        self.subtitle = subtitle
        self.imdbId = imdbId
        self.mediaType = mediaType
        self.entryKey = entryKey
        self.externalUrl = externalUrl
        self.source = source
        self.backdropUrl = backdropUrl
        self.thumbnailUrl = thumbnailUrl
        self.year = year
        self.season = season
        self.episode = episode
        self.positionMs = positionMs
        self.durationMs = durationMs
        self.watchedAtMs = watchedAtMs
    }
}

enum TvRecentWatchLogic {
    static let maxItems = 200

    static func normalizeImdbId(_ raw: String) -> String {
        var clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if clean.hasPrefix("imdb:") {
            clean = String(clean.dropFirst("imdb:".count))
        }
        if let colon = clean.firstIndex(of: ":") {
            clean = String(clean[..<colon])
        }
        return clean.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func stripEpisodeSuffix(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let stripped = trimmed.replacingOccurrences(
            of: #"\s+S\d{1,2}E\d{1,3}\s*$"#,
            with: "",
            options: [.regularExpression, .caseInsensitive]
        ).trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped.isEmpty ? trimmed : stripped
    }

    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool {
        guard positionMs >= 5_000 else { return false }
        if durationMs <= 0 { return true }
        return positionMs < durationMs - 30_000 && (Double(positionMs) / Double(durationMs)) < 0.96
    }

    static func resumePositionMs(item: TvRecentWatchItem?) -> Int64 {
        guard let item else { return 0 }
        return isResumable(positionMs: item.positionMs, durationMs: item.durationMs) ? item.positionMs : 0
    }

    static func resumePositionMs(
        items: [TvRecentWatchItem],
        id: String = "",
        imdbId: String = "",
        season: Int? = nil,
        episode: Int? = nil,
        entryKey: String = "",
        externalUrl: String = ""
    ) -> Int64 {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanImdb = normalizeImdbId(imdbId)
        let cleanEntryKey = entryKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanExtUrl = externalUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let matched = items.first { item in
            let episodeMatches = (season == nil && episode == nil) || (item.season == season && item.episode == episode)
            if !cleanEntryKey.isEmpty && item.entryKey == cleanEntryKey { return true }
            if !cleanExtUrl.isEmpty && item.externalUrl.caseInsensitiveCompare(cleanExtUrl) == .orderedSame { return true }
            if !cleanId.isEmpty && item.id == cleanId && episodeMatches { return true }
            if !cleanImdb.isEmpty && normalizeImdbId(item.imdbId) == cleanImdb && episodeMatches { return true }
            return false
        }
        return resumePositionMs(item: matched)
    }

    static func latestWatchedForImdb(_ items: [TvRecentWatchItem], imdbId: String) -> TvRecentWatchItem? {
        let clean = normalizeImdbId(imdbId)
        guard !clean.isEmpty else { return nil }
        return items.first { normalizeImdbId($0.imdbId) == clean }
    }

    static func resolveResumeEpisode(
        routeSeason: Int?,
        routeEpisode: Int?,
        recent: TvRecentWatchItem?,
        localSeason: Int? = nil,
        localEpisode: Int? = nil
    ) -> (season: Int?, episode: Int?) {
        if let rs = routeSeason, let re = routeEpisode { return (rs, re) }
        if let rs = recent?.season, let re = recent?.episode { return (rs, re) }
        if let ls = localSeason, let le = localEpisode { return (ls, le) }
        return (routeSeason ?? recent?.season ?? localSeason, routeEpisode ?? recent?.episode ?? localEpisode)
    }

    static func upsert(
        existing: [TvRecentWatchItem],
        incoming: TvRecentWatchItem,
        maxItems: Int = maxItems
    ) -> [TvRecentWatchItem] {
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
        let filtered = existing.filter { $0.id != cleanId }
        return Array(([merged] + filtered).prefix(max(1, maxItems)))
    }

    static func remove(existing: [TvRecentWatchItem], id: String) -> [TvRecentWatchItem] {
        existing.filter { $0.id != id }
    }

    static func filter(items: [TvRecentWatchItem], by filter: TvWatchHistoryFilter) -> [TvRecentWatchItem] {
        switch filter {
        case .all:
            return items
        case .inProgress:
            return items.filter { $0.remainingMs != nil && $0.progressFraction >= 0.01 && $0.progressFraction <= 0.96 }
        case .moviesAndShows:
            return items.filter { $0.kind != "external_video" && $0.mediaType != "video" }
        case .videos:
            return items.filter { $0.kind == "external_video" || $0.mediaType == "video" }
        }
    }

    static func formatWatchedAgo(
        watchedAtMs: Int64,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0),
        timeZone: TimeZone = .current,
        locale: Locale = Locale(identifier: "en_US_POSIX")
    ) -> String {
        guard watchedAtMs > 0 else { return "" }
        let diffMs = max(0, nowMs - watchedAtMs)
        let mins = diffMs / 60_000
        let hours = diffMs / 3_600_000
        let days = diffMs / 86_400_000
        if mins < 2 { return "Just now" }
        if mins < 60 { return "\(mins)m ago" }
        if hours < 24 { return "\(hours)h ago" }
        if days == 1 { return "Yesterday" }
        if days < 7 { return "\(days)d ago" }
        let fmt = DateFormatter()
        fmt.locale = locale
        fmt.timeZone = timeZone
        fmt.dateFormat = "MMM d"
        return fmt.string(from: Date(timeIntervalSince1970: Double(watchedAtMs) / 1000.0))
    }

    static func encodeJSON(_ items: [TvRecentWatchItem]) -> Data? {
        try? JSONEncoder().encode(items)
    }

    static func decodeJSON(_ data: Data?) -> [TvRecentWatchItem] {
        guard let data, !data.isEmpty else { return [] }
        return (try? JSONDecoder().decode([TvRecentWatchItem].self, from: data)) ?? []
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

    static func record(
        existing: [TvSearchHistoryEntry],
        rawQuery: String,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000.0),
        maxItems: Int = maxItems
    ) -> [TvSearchHistoryEntry] {
        let clean = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard clean.count >= 2 else { return existing }
        let entry = TvSearchHistoryEntry(query: clean, searchedAtMs: nowMs)
        let rest = existing.filter { $0.query.caseInsensitiveCompare(clean) != .orderedSame }
        return Array(([entry] + rest).prefix(max(1, maxItems)))
    }

    static func remove(existing: [TvSearchHistoryEntry], query: String) -> [TvSearchHistoryEntry] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return existing.filter { $0.query.caseInsensitiveCompare(needle) != .orderedSame }
    }

    static func matchingSuggestions(
        existing: [TvSearchHistoryEntry],
        prefix: String,
        limit: Int = 8
    ) -> [TvSearchHistoryEntry] {
        let needle = prefix.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return [] }
        return Array(
            existing
                .filter {
                    $0.query.localizedCaseInsensitiveContains(needle)
                        && $0.query.caseInsensitiveCompare(needle) != .orderedSame
                }
                .prefix(max(1, limit))
        )
    }

    static func encodeJSON(_ items: [TvSearchHistoryEntry]) -> Data? {
        try? JSONEncoder().encode(items)
    }

    static func decodeJSON(_ data: Data?) -> [TvSearchHistoryEntry] {
        guard let data, !data.isEmpty else { return [] }
        return (try? JSONDecoder().decode([TvSearchHistoryEntry].self, from: data)) ?? []
    }
}

// MARK: - URL & Metahub Artwork Resolution (incl. stale loopback port rebasing)

enum TvArtworkURL {
    static func extractImdbId(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        if let range = clean.range(of: #"tt\d{5,}"#, options: [.regularExpression, .caseInsensitive]) {
            return String(clean[range]).lowercased()
        }
        return nil
    }

    static func posterURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        let explicit = resolveLoopbackURL(rawUrl, relayUrl: relayUrl)
        if !explicit.isEmpty { return explicit }
        guard let tt = extractImdbId(imdbOrId) else { return "" }
        return "https://images.metahub.space/poster/medium/\(tt)/img"
    }

    static func backdropURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?) -> String {
        let explicit = resolveLoopbackURL(rawUrl, relayUrl: relayUrl)
        if !explicit.isEmpty { return explicit }
        guard let tt = extractImdbId(imdbOrId) else { return "" }
        return "https://images.metahub.space/background/large/\(tt)/img"
    }

    static func logoURL(imdbOrId: String?) -> String {
        guard let tt = extractImdbId(imdbOrId) else { return "" }
        return "https://images.metahub.space/logo/medium/\(tt)/img"
    }

    static func resolveLoopbackURL(_ rawUrl: String?, relayUrl: String?) -> String {
        guard let rawUrl else { return "" }
        let clean = rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return "" }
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
