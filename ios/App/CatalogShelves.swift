import Foundation

// MARK: - Curated Catalog Shelf Models

struct CatalogShelfSpec: Identifiable, Hashable {
    let id: String
    let title: String
    let type: String
    let list: String
    let genre: String
    let seedImdb: String

    init(id: String, title: String, type: String, list: String = "top", genre: String = "", seedImdb: String = "") {
        self.id = id
        self.title = title
        self.type = type
        self.list = list
        self.genre = genre
        self.seedImdb = seedImdb
    }
}

struct CatalogShelf: Identifiable, Hashable {
    let id: String
    let title: String
    let type: String
    let list: String
    let genre: String
    var seedImdb: String = ""
    var items: [CatalogItem]
    var loadingMore: Bool = false
    var hasMore: Bool = true
    var nextSkip: Int = 0

    init(
        id: String,
        title: String,
        type: String,
        list: String,
        genre: String,
        items: [CatalogItem],
        loadingMore: Bool = false,
        hasMore: Bool = true,
        nextSkip: Int = 0,
        seedImdb: String = ""
    ) {
        self.id = id
        self.title = title
        self.type = type
        self.list = list
        self.genre = genre
        self.seedImdb = seedImdb
        self.items = items
        self.loadingMore = loadingMore
        self.hasMore = hasMore
        self.nextSkip = nextSkip
    }
}

// MARK: - Deterministic Session PRNG (FNV-1a 64-bit + SplitMix64)

struct SeededSplitMix64: RandomNumberGenerator {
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

// MARK: - Curated Shelf Specs & Zero-Duplicate Pagination Logic

enum CatalogShelfLogic {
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
        var rng = SeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        let top53 = rng.next() >> 11
        return Double(top53) / Double(UInt64(1) << 53)
    }

    static func shuffleForSession<T>(_ items: [T], sessionSeed: UInt64, scopeKey: String) -> [T] {
        guard items.count > 1 else { return items }
        var rng = SeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        var result = items
        for i in stride(from: result.count - 1, through: 1, by: -1) {
            let j = Int.random(in: 0...i, using: &rng)
            if i != j {
                result.swapAt(i, j)
            }
        }
        return result
    }

    static let homeShelfSpecs: [CatalogShelfSpec] = [
        CatalogShelfSpec(id: "home_trending_movies", title: "Trending Movies", type: "movie", list: "top"),
        CatalogShelfSpec(id: "home_trending_series", title: "Trending TV Shows", type: "series", list: "top"),
        CatalogShelfSpec(id: "home_scifi_movies", title: "Sci-Fi & Future Cinema", type: "movie", list: "top", genre: "Sci-Fi"),
        CatalogShelfSpec(id: "home_drama_series", title: "Acclaimed Drama Series", type: "series", list: "imdbRating", genre: "Drama"),
        CatalogShelfSpec(id: "home_action_movies", title: "Action & Adventure", type: "movie", list: "top", genre: "Action"),
        CatalogShelfSpec(id: "home_crime_series", title: "Crime & Mystery Series", type: "series", list: "top", genre: "Crime"),
        CatalogShelfSpec(id: "home_thriller_movies", title: "Edge-of-Your-Seat Thrillers", type: "movie", list: "top", genre: "Thriller"),
        CatalogShelfSpec(id: "home_comedy_series", title: "Comedy Series", type: "series", list: "top", genre: "Comedy"),
        CatalogShelfSpec(id: "home_top_rated_movies", title: "Critically Acclaimed Films", type: "movie", list: "imdbRating"),
        CatalogShelfSpec(id: "home_scifi_series", title: "Sci-Fi & Fantasy Series", type: "series", list: "top", genre: "Sci-Fi"),
        CatalogShelfSpec(id: "home_mystery_movies", title: "Mystery & Detective Films", type: "movie", list: "top", genre: "Mystery"),
        CatalogShelfSpec(id: "home_thriller_series", title: "Binge-Worthy Thriller Series", type: "series", list: "top", genre: "Thriller"),
        CatalogShelfSpec(id: "home_horror_movies", title: "Horror & Midnight Cinema", type: "movie", list: "top", genre: "Horror"),
        CatalogShelfSpec(id: "home_top_rated_series", title: "Highest Rated TV Series", type: "series", list: "imdbRating"),
        CatalogShelfSpec(id: "home_docs_movies", title: "Documentaries & True Stories", type: "movie", list: "top", genre: "Documentary"),
        CatalogShelfSpec(id: "home_fantasy_movies", title: "Epic Fantasy & Adventure", type: "movie", list: "top", genre: "Fantasy"),
        CatalogShelfSpec(id: "home_action_series", title: "Action & Spy Series", type: "series", list: "top", genre: "Action"),
        CatalogShelfSpec(id: "home_comedy_movies", title: "Comedy Films", type: "movie", list: "top", genre: "Comedy"),
        CatalogShelfSpec(id: "home_docs_series", title: "Docuseries & Real World", type: "series", list: "top", genre: "Documentary"),
        CatalogShelfSpec(id: "home_animation_movies", title: "Animation & Family", type: "movie", list: "top", genre: "Animation")
    ]

    static let discoverMovieShelfSpecs: [CatalogShelfSpec] = [
        CatalogShelfSpec(id: "disc_m_top", title: "Trending Movies", type: "movie", list: "top"),
        CatalogShelfSpec(id: "disc_m_rated", title: "Top Rated Cinema", type: "movie", list: "imdbRating"),
        CatalogShelfSpec(id: "disc_m_action", title: "Action", type: "movie", list: "top", genre: "Action"),
        CatalogShelfSpec(id: "disc_m_scifi", title: "Sci-Fi", type: "movie", list: "top", genre: "Sci-Fi"),
        CatalogShelfSpec(id: "disc_m_thriller", title: "Thriller", type: "movie", list: "top", genre: "Thriller"),
        CatalogShelfSpec(id: "disc_m_drama", title: "Drama", type: "movie", list: "top", genre: "Drama"),
        CatalogShelfSpec(id: "disc_m_comedy", title: "Comedy", type: "movie", list: "top", genre: "Comedy"),
        CatalogShelfSpec(id: "disc_m_horror", title: "Horror", type: "movie", list: "top", genre: "Horror"),
        CatalogShelfSpec(id: "disc_m_crime", title: "Crime & Noir", type: "movie", list: "top", genre: "Crime"),
        CatalogShelfSpec(id: "disc_m_mystery", title: "Mystery", type: "movie", list: "top", genre: "Mystery"),
        CatalogShelfSpec(id: "disc_m_fantasy", title: "Fantasy", type: "movie", list: "top", genre: "Fantasy"),
        CatalogShelfSpec(id: "disc_m_adventure", title: "Adventure", type: "movie", list: "top", genre: "Adventure"),
        CatalogShelfSpec(id: "disc_m_bio", title: "Biography", type: "movie", list: "top", genre: "Biography"),
        CatalogShelfSpec(id: "disc_m_history", title: "History & War", type: "movie", list: "top", genre: "History"),
        CatalogShelfSpec(id: "disc_m_doc", title: "Documentary", type: "movie", list: "top", genre: "Documentary"),
        CatalogShelfSpec(id: "disc_m_anim", title: "Animation", type: "movie", list: "top", genre: "Animation")
    ]

    static let discoverSeriesShelfSpecs: [CatalogShelfSpec] = [
        CatalogShelfSpec(id: "disc_s_top", title: "Trending TV Shows", type: "series", list: "top"),
        CatalogShelfSpec(id: "disc_s_rated", title: "Highest Rated Series", type: "series", list: "imdbRating"),
        CatalogShelfSpec(id: "disc_s_drama", title: "Drama", type: "series", list: "top", genre: "Drama"),
        CatalogShelfSpec(id: "disc_s_scifi", title: "Sci-Fi & Fantasy", type: "series", list: "top", genre: "Sci-Fi"),
        CatalogShelfSpec(id: "disc_s_crime", title: "Crime & Mystery", type: "series", list: "top", genre: "Crime"),
        CatalogShelfSpec(id: "disc_s_mystery", title: "Mystery", type: "series", list: "top", genre: "Mystery"),
        CatalogShelfSpec(id: "disc_s_comedy", title: "Comedy", type: "series", list: "top", genre: "Comedy"),
        CatalogShelfSpec(id: "disc_s_action", title: "Action & Adventure", type: "series", list: "top", genre: "Action"),
        CatalogShelfSpec(id: "disc_s_thriller", title: "Thriller", type: "series", list: "top", genre: "Thriller"),
        CatalogShelfSpec(id: "disc_s_horror", title: "Horror", type: "series", list: "top", genre: "Horror"),
        CatalogShelfSpec(id: "disc_s_fantasy", title: "Fantasy", type: "series", list: "top", genre: "Fantasy"),
        CatalogShelfSpec(id: "disc_s_adventure", title: "Adventure", type: "series", list: "top", genre: "Adventure"),
        CatalogShelfSpec(id: "disc_s_doc", title: "Docuseries", type: "series", list: "top", genre: "Documentary"),
        CatalogShelfSpec(id: "disc_s_anim", title: "Animation", type: "series", list: "top", genre: "Animation")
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

    private static func normalizeExclusionKey(_ raw: String) -> String {
        var clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if clean.hasPrefix("imdb:") {
            clean = String(clean.dropFirst("imdb:".count))
            if let colon = clean.firstIndex(of: ":") {
                clean = String(clean[..<colon])
            }
        }
        return clean.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func normalizedKey(_ item: CatalogItem) -> String {
        let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
        if !imdb.isEmpty { return imdb }
        return "\(item.type.lowercased()):\(item.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(item.year ?? 0)"
    }

    static func deduplicateShelves(
        _ shelves: [CatalogShelf],
        excludedIds: Set<String> = []
    ) -> [CatalogShelf] {
        var seen = Set(excludedIds.map(normalizeExclusionKey).filter { !$0.isEmpty })
        return shelves.map { shelf in
            var unique: [CatalogItem] = []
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
        existing: [CatalogItem],
        incoming: [CatalogItem],
        globalExcludedIds: Set<String> = []
    ) -> [CatalogItem] {
        var seen = Set(globalExcludedIds.map(normalizeExclusionKey).filter { !$0.isEmpty })
        var out: [CatalogItem] = []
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

// MARK: - Recently Watched (Catalog, Library & External Video History)

struct RecentWatchItem: Identifiable, Codable, Hashable {
    var id: String
    var kind: String // "library" | "catalog" | "external_video"
    var title: String
    var subtitle: String
    var imdbId: String
    var mediaType: String // "movie" | "series" | "video"
    var genres: [String]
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

    var isSeries: Bool {
        mediaType.lowercased() == "series" || (season != nil && episode != nil)
    }

    var isExternalVideo: Bool {
        kind == "external_video" || mediaType.lowercased() == "video"
    }

    var episodeTag: String? {
        guard let season, let episode, season > 0, episode > 0 else { return nil }
        return String(format: "S%02dE%02d", season, episode)
    }

    var progressFraction: Double {
        guard durationMs > 0 else { return 0 }
        return min(1.0, max(0.0, Double(positionMs) / Double(durationMs)))
    }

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
        id: String,
        kind: String = "catalog",
        title: String,
        subtitle: String = "",
        imdbId: String = "",
        mediaType: String = "movie",
        genres: [String] = [],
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
        self.genres = genres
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

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "catalog"
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.subtitle = (try? c.decodeIfPresent(String.self, forKey: .subtitle)) ?? ""
        self.imdbId = (try? c.decodeIfPresent(String.self, forKey: .imdbId)) ?? ""
        self.mediaType = (try? c.decodeIfPresent(String.self, forKey: .mediaType)) ?? "movie"
        self.genres = (try? c.decodeIfPresent([String].self, forKey: .genres)) ?? []
        self.entryKey = (try? c.decodeIfPresent(String.self, forKey: .entryKey)) ?? ""
        self.externalUrl = (try? c.decodeIfPresent(String.self, forKey: .externalUrl)) ?? ""
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.backdropUrl = (try? c.decodeIfPresent(String.self, forKey: .backdropUrl)) ?? ""
        self.thumbnailUrl = (try? c.decodeIfPresent(String.self, forKey: .thumbnailUrl)) ?? ""
        self.year = try? c.decodeIfPresent(Int.self, forKey: .year)
        self.season = try? c.decodeIfPresent(Int.self, forKey: .season)
        self.episode = try? c.decodeIfPresent(Int.self, forKey: .episode)
        self.positionMs = (try? c.decodeIfPresent(Int64.self, forKey: .positionMs)) ?? 0
        self.durationMs = (try? c.decodeIfPresent(Int64.self, forKey: .durationMs)) ?? 0
        self.watchedAtMs = (try? c.decodeIfPresent(Int64.self, forKey: .watchedAtMs)) ?? 0
    }
}

enum RecentWatchLogic {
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

    static func resumePositionMs(item: RecentWatchItem?) -> Int64 {
        guard let item else { return 0 }
        return isResumable(positionMs: item.positionMs, durationMs: item.durationMs) ? item.positionMs : 0
    }

    static func resumePositionMs(
        items: [RecentWatchItem],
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

    static func latestWatchedForImdb(_ items: [RecentWatchItem], imdbId: String) -> RecentWatchItem? {
        let clean = normalizeImdbId(imdbId)
        guard !clean.isEmpty else { return nil }
        return items.first { normalizeImdbId($0.imdbId) == clean }
    }

    static func upsert(
        existing: [RecentWatchItem],
        incoming: RecentWatchItem,
        maxItems: Int = maxItems
    ) -> [RecentWatchItem] {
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
            var copy = incoming
            copy.id = cleanId
            merged = copy
        }
        let filtered = existing.filter { $0.id != cleanId }
        return Array(([merged] + filtered).prefix(max(1, maxItems)))
    }

    /// One list from two copies of it: the newest watch of each title, newest first.
    static func merge(_ a: [RecentWatchItem], _ b: [RecentWatchItem]) -> [RecentWatchItem] {
        var seen = Set<String>()
        let newestFirst = (a + b).sorted { $0.watchedAtMs > $1.watchedAtMs }
        return Array(newestFirst.filter { seen.insert($0.id).inserted }.prefix(maxItems))
    }

    static func remove(existing: [RecentWatchItem], id: String) -> [RecentWatchItem] {
        existing.filter { $0.id != id }
    }

    static func encodeJSON(_ items: [RecentWatchItem]) -> Data? {
        try? JSONEncoder().encode(items)
    }

    static func decodeJSON(_ data: Data?) -> [RecentWatchItem] {
        guard let data, !data.isEmpty else { return [] }
        return (try? JSONDecoder().decode([RecentWatchItem].self, from: data)) ?? []
    }
}

// MARK: - "Because You Watched" Recommendations

enum BecauseYouWatchedLogic {
    private static let canonicalGenres: [String: String] = {
        var map: [String: String] = [:]
        for entry in CatalogShelfLogic.discoverGenres where !entry.id.isEmpty {
            map[entry.id.lowercased()] = entry.id
        }
        map["science fiction"] = "Sci-Fi"
        map["sci-fi & fantasy"] = "Sci-Fi"
        map["action & adventure"] = "Action"
        map["war"] = "History"
        map["war & politics"] = "History"
        map["docs"] = "Documentary"
        map["docuseries"] = "Documentary"
        map["family"] = "Animation"
        map["noir"] = "Crime"
        return map
    }()

    static func canonicalGenre(for raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if let mapped = canonicalGenres[lower] {
            return mapped
        }
        for (key, canonical) in canonicalGenres where lower.contains(key) {
            return canonical
        }
        return nil
    }

    static func watchedImdbIds(recent: [RecentWatchItem]) -> Set<String> {
        var out = Set<String>()
        for item in recent {
            let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
            if !imdb.isEmpty {
                out.insert(imdb)
            }
        }
        return out
    }

    static func buildSpecs(
        recent: [RecentWatchItem],
        typeFilter: String? = nil,
        maxShelves: Int = 3
    ) -> [CatalogShelfSpec] {
        guard maxShelves > 0 else { return [] }
        let normalizedFilter = typeFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""

        var seenAnchors = Set<String>()
        var usedTypeGenres = Set<String>()
        var specs: [CatalogShelfSpec] = []

        for item in recent {
            guard specs.count < maxShelves else { break }
            guard !item.isExternalVideo else { continue }

            let type = item.mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard type == "movie" || type == "series" else { continue }
            if !normalizedFilter.isEmpty && type != normalizedFilter { continue }

            let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
            guard !imdb.isEmpty else { continue }
            guard seenAnchors.insert(imdb).inserted else { continue }

            let cleanTitle = RecentWatchLogic.stripEpisodeSuffix(item.title)
            guard !cleanTitle.isEmpty else { continue }

            let pickedGenre = item.genres
                .compactMap(canonicalGenre(for:))
                .first { genre in
                    usedTypeGenres.insert("\(type):\(genre.lowercased())").inserted
                }
            guard let genre = pickedGenre else { continue }

            let genreSlug = genre
                .lowercased()
                .replacingOccurrences(of: #"[^a-z0-9]+"#, with: "_", options: .regularExpression)
                .trimmingCharacters(in: CharacterSet(charactersIn: "_"))

            specs.append(
                CatalogShelfSpec(
                    id: "byw_\(type)_\(imdb)_\(genreSlug)",
                    title: "Because you watched \(cleanTitle)",
                    type: type,
                    list: "top",
                    genre: genre,
                    seedImdb: imdb
                )
            )
        }
        return specs
    }
}

// MARK: - Similar Shows / Movies ("More Like This")

enum SimilarTitlesLogic {
    struct SimilarQuerySpec: Hashable {
        let type: String
        let list: String
        let genre: String
    }

    /// A Similar list may be kept for the session only after a final engine answer.
    /// `engineProvisional` is nil when the engine was not reached (relay failure), true for a
    /// provisional list, false for a final one. Titles without an IMDb ID never ask the engine.
    static func canPinSimilar(hasImdb: Bool, engineProvisional: Bool?) -> Bool {
        !hasImdb || engineProvisional == false
    }

    private static let extraCinemetaGenres: [String: String] = [
        "romance": "Romance",
        "romantic": "Romance",
        "western": "Western",
        "music": "Music",
        "musical": "Music",
        "sport": "Sport",
        "sports": "Sport",
        "reality-tv": "Reality-TV",
        "reality": "Reality-TV",
        "talk-show": "Talk-Show",
        "game-show": "Game-Show",
        "news": "News",
        "film-noir": "Crime",
        "scifi": "Sci-Fi",
        "sci fi": "Sci-Fi",
        "kids": "Animation"
    ]

    private static let sortedExtraGenrePairs: [(key: String, canonical: String)] = extraCinemetaGenres
        .map { ($0.key, $0.value) }
        .sorted { lhs, rhs in
            if lhs.key.count != rhs.key.count { return lhs.key.count > rhs.key.count }
            return lhs.key < rhs.key
        }

    static func canonicalGenre(for raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let base = BecauseYouWatchedLogic.canonicalGenre(for: trimmed) {
            return base
        }
        let lower = trimmed.lowercased()
        if let mapped = extraCinemetaGenres[lower] {
            return mapped
        }
        for pair in sortedExtraGenrePairs where lower.contains(pair.key) {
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
        candidates: [CatalogItem],
        sessionSeed: UInt64,
        limit: Int = 18
    ) -> [CatalogItem] {
        guard limit > 0 else { return [] }
        let cleanTargetImdb = RecentWatchLogic.normalizeImdbId(targetImdbId)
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
        var scored: [(item: CatalogItem, key: String, score: Double)] = []
        scored.reserveCapacity(candidates.count)

        for candidate in candidates {
            let candImdb = RecentWatchLogic.normalizeImdbId(candidate.imdbId)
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

            let key = CatalogShelfLogic.normalizedKey(candidate)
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

            let jitter = CatalogShelfLogic.deterministicUnitDouble(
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
