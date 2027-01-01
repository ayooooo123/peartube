import Foundation

struct PlayerChapter: Equatable, Identifiable, Hashable {
    let title: String
    let startMs: Double
    let endMs: Double?
    var id: String { "\(Int64(startMs)):\(title)" }

    init(title: String, startMs: Double, endMs: Double? = nil) {
        self.title = title
        self.startMs = startMs.isFinite ? max(0, startMs) : 0
        self.endMs = endMs.flatMap { ($0.isFinite && $0 > 0) ? $0 : nil }
    }
}

enum SkipPromptKind: Equatable {
    case intro, recap, creditsNextEpisode, upNextVideo
}

struct SkipPrompt: Equatable {
    let kind: SkipPromptKind
    let label: String
    let targetMs: Double?
    let actionIsNext: Bool
    let key: String
}

enum SharedPlaybackContinuity {
    static let noticeAutoDismissNs: UInt64 = 4_500_000_000
    static let errorAutoDismissNs: UInt64 = 6_500_000_000
    private static let minChapterLengthMs: Double = 8_000
    private static let maxChapterLengthMs: Double = 240_000
    private static let introEndMarginMs: Double = 1_500

    static func normalizeChapters(_ chapters: [PlayerChapter], durationMs: Double) -> [PlayerChapter] {
        let sorted = chapters.sorted { $0.startMs != $1.startMs ? $0.startMs < $1.startMs : $0.title < $1.title }
        let duration = durationMs.isFinite && durationMs > 0 ? durationMs : nil
        var resolved: [PlayerChapter] = []
        resolved.reserveCapacity(sorted.count)

        // Equal starts use the first title. Neither a stored end nor a missing end can cross the next start.
        var i = 0
        while i < sorted.count {
            let chapter = sorted[i]
            if let duration, chapter.startMs >= duration { break }
            repeat { i += 1 } while i < sorted.count && sorted[i].startMs == chapter.startMs
            var end = chapter.endMs.flatMap { $0 > chapter.startMs ? $0 : nil }
            if i < sorted.count { end = min(end ?? sorted[i].startMs, sorted[i].startMs) }
            if let duration { end = min(end ?? duration, duration) }
            resolved.append(PlayerChapter(title: chapter.title, startMs: chapter.startMs, endMs: end))
        }
        return resolved
    }

    static func detectSkipIntroPrompt(
        positionMs: Double,
        durationMs: Double,
        chapters: [PlayerChapter],
        isEpisode: Bool,
        fallbackMinMs: Double,
        fallbackMaxMs: Double,
        fallbackMaxInclusive: Bool = false
    ) -> SkipPrompt? {
        guard positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else { return nil }
        let normalized = normalizeChapters(chapters, durationMs: durationMs)
        let maxIntroStartMs = min(600_000.0, durationMs * 0.35)

        var hasIntro = false
        for chapter in normalized {
            if chapter.startMs > maxIntroStartMs { break }
            guard let endMs = chapter.endMs else { continue }
            let length = endMs - chapter.startMs
            guard length >= minChapterLengthMs, length <= maxChapterLengthMs,
                  let kind = classifyIntroChapter(chapter.title) else { continue }
            hasIntro = true
            guard positionMs >= chapter.startMs, positionMs < endMs - introEndMarginMs else { continue }
            let isRecap = kind == .recap
            return SkipPrompt(
                kind: kind,
                label: isRecap ? "Skip Recap" : "Skip Intro",
                targetMs: endMs,
                actionIsNext: false,
                key: "chapter:\(isRecap ? "recap" : "intro"):\(Int64(chapter.startMs)):\(Int64(endMs))"
            )
        }

        guard !hasIntro, isEpisode, durationMs >= 12 * 60_000 else { return nil }
        let inWindow = positionMs >= fallbackMinMs && (fallbackMaxInclusive ? positionMs <= fallbackMaxMs : positionMs < fallbackMaxMs)
        guard inWindow else { return nil }
        let targetMs = min(positionMs + 85_000, durationMs - 30_000)
        guard targetMs > positionMs + 5_000 else { return nil }
        return SkipPrompt(kind: .intro, label: "Skip Intro", targetMs: targetMs, actionIsNext: false, key: "fallback:intro")
    }

    static func detectSkipCreditsOrNextPrompt(
        positionMs: Double,
        durationMs: Double,
        chapters: [PlayerChapter],
        isEpisode: Bool,
        isExternalVideo: Bool,
        hasNext: Bool,
        nextTitle: String? = nil
    ) -> SkipPrompt? {
        _ = nextTitle
        guard hasNext, positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else { return nil }
        let normalized = normalizeChapters(chapters, durationMs: durationMs)
        let creditsStartFloor = durationMs * 0.65
        if let ch = normalized.first(where: { $0.startMs >= creditsStartFloor && isCreditsChapter($0.title) }) {
            guard positionMs >= ch.startMs, positionMs < durationMs else { return nil }
            if isExternalVideo && !isEpisode {
                return SkipPrompt(kind: .upNextVideo, label: "Up Next", targetMs: nil, actionIsNext: true, key: "chapter:upNext:\(Int64(ch.startMs))")
            }
            return SkipPrompt(kind: .creditsNextEpisode, label: "Skip Credits · Next Episode", targetMs: nil, actionIsNext: true, key: "chapter:credits:\(Int64(ch.startMs))")
        }

        let remainingMs = durationMs - positionMs
        guard remainingMs > 0 else { return nil }

        if isEpisode {
            let longEp = durationMs >= 15 * 60_000 && positionMs >= 60_000 && remainingMs <= 60_000
            let shortEp = durationMs >= 4 * 60_000 && durationMs < 15 * 60_000 && positionMs >= 30_000 && remainingMs <= 30_000
            if longEp || shortEp {
                return SkipPrompt(kind: .creditsNextEpisode, label: "Next Episode", targetMs: nil, actionIsNext: true, key: "fallback:nextEpisode")
            }
        }
        if isExternalVideo && !isEpisode && durationMs >= 30_000 && positionMs >= 10_000 && remainingMs <= 12_000 {
            return SkipPrompt(kind: .upNextVideo, label: "Up Next", targetMs: nil, actionIsNext: true, key: "fallback:upNextVideo")
        }
        return nil
    }

    static func chapterTag(_ title: String) -> String? {
        switch classifyIntroChapter(title) {
        case .intro: return "Intro"
        case .recap: return "Recap"
        default: return isCreditsChapter(title) ? "Credits" : nil
        }
    }

    private static func normalizedTokens(_ title: String) -> (tokens: [String], phrase: String) {
        let tokens = title.lowercased().components(separatedBy: CharacterSet.alphanumerics.inverted).filter { !$0.isEmpty }
        return (tokens, tokens.joined(separator: " "))
    }

    private static func classifyIntroChapter(_ title: String) -> SkipPromptKind? {
        let (tokens, phrase) = normalizedTokens(title)
        guard !tokens.isEmpty else { return nil }
        if tokens.contains("recap") || phrase.contains("previously on") { return .recap }
        if tokens.contains("intro") || tokens.contains("opening")
            || phrase.contains("opening credits") || phrase.contains("opening theme")
            || phrase.contains("theme song") || phrase.contains("title sequence")
            || phrase == "op" || phrase == "op1" || phrase == "op 1" {
            return .intro
        }
        return nil
    }

    private static func isCreditsChapter(_ title: String) -> Bool {
        let (tokens, phrase) = normalizedTokens(title)
        guard !tokens.isEmpty else { return false }
        return tokens.contains("credits") || phrase.contains("end credits") || phrase.contains("closing credits")
            || tokens.contains("outro") || tokens.contains("ending") || tokens.contains("closing")
            || tokens.contains("epilogue") || phrase.contains("next episode") || tokens.contains("preview")
            || phrase == "ed" || phrase == "ed1" || phrase == "ed 1"
    }
}

enum SharedChapterNav: SharedChapterNavAPI {
    enum NowMode: Equatable { case now, upNext, ended }

    static let snapBackGraceMs: Double = 3_000
    static let maxFurthestPositions = 400

    static func recordFurthest<V, M: Comparable, T: Comparable>(
        _ store: [String: V],
        key: String,
        positionMs: M,
        zero: M,
        cap: Int,
        msOf: (V) -> M,
        updatedAtOf: (V) -> T,
        make: () -> V
    ) -> [String: V] {
        guard !key.isEmpty, positionMs > zero else { return store }
        if let prev = store[key], msOf(prev) >= positionMs { return store }
        var next = store
        next[key] = make()
        if next.count > cap {
            let drop = next.sorted { updatedAtOf($0.value) < updatedAtOf($1.value) }.prefix(next.count - cap).map(\.key)
            for k in drop { next.removeValue(forKey: k) }
        }
        return next
    }
}

struct EpisodeNumber: Hashable, Comparable {
    let season, episode: Int
    var code: String { String(format: "S%02dE%02d", season, episode) }

    static func < (lhs: Self, rhs: Self) -> Bool {
        (lhs.season, lhs.episode) < (rhs.season, rhs.episode)
    }

    static func index<E: NumberedEpisode>(_ episodes: [E], includeSpecials: Bool) -> [Self: E] {
        var result: [Self: E] = [:]
        for episode in episodes where includeSpecials || episode.season != 0 {
            let key = Self(season: episode.season, episode: episode.episode)
            if result[key] == nil { result[key] = episode }
        }
        return result
    }

    func queueKeys<Local, Catalog>(local: [Self: Local], catalog: [Self: Catalog]) -> [Self] {
        var keys = Set(local.keys)
        keys.formUnion(catalog.keys)
        keys.insert(self)
        return keys.sorted()
    }
}

protocol NumberedEpisode {
    var season: Int { get }
    var episode: Int { get }
}

struct CatalogShelfSpec: Identifiable, Hashable {
    let id: String
    let title: String
    let type: String
    let list: String
    let genre: String
    let seedImdb: String

    init(id: String, title: String, type: String, list: String = "top", genre: String = "", seedImdb: String = "") {
        self.id = id; self.title = title; self.type = type; self.list = list; self.genre = genre; self.seedImdb = seedImdb
    }
}

struct SeededSplitMix64: RandomNumberGenerator {
    private var state: UInt64
    init(seed: UInt64) { self.state = seed == 0 ? 0x9e3779b97f4a7c15 : seed }
    mutating func next() -> UInt64 {
        state &+= 0x9e3779b97f4a7c15
        var z = state
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }
}

protocol CatalogItemLike {
    var imdbId: String { get }
    var type: String { get }
    var title: String { get }
    var year: Int? { get }
    var rating: String { get }
    var genres: [String] { get }
}

struct SharedSimilarQuerySpec: Hashable {
    let type: String
    let list: String
    let genre: String
}

enum SharedShelfLogic {
    static func stableHash64(_ text: String) -> UInt64 {
        var hash: UInt64 = 0xcbf29ce484222325
        for byte in text.utf8 {
            hash ^= UInt64(byte)
            hash = hash &* 0x100000001b3
        }
        return hash
    }

    private static func mixSeed(sessionSeed: UInt64, scopeKey: String) -> UInt64 {
        var z = sessionSeed ^ (stableHash64(scopeKey) &+ 0x9e3779b97f4a7c15 &+ (sessionSeed << 6) &+ (sessionSeed >> 2))
        z = (z ^ (z >> 30)) &* 0xbf58476d1ce4e5b9
        z = (z ^ (z >> 27)) &* 0x94d049bb133111eb
        return z ^ (z >> 31)
    }

    static func deterministicUnitDouble(sessionSeed: UInt64, scopeKey: String) -> Double {
        var rng = SeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        return Double(rng.next() >> 11) / Double(UInt64(1) << 53)
    }

    static func shuffleForSession<T>(_ items: [T], sessionSeed: UInt64, scopeKey: String) -> [T] {
        guard items.count > 1 else { return items }
        var rng = SeededSplitMix64(seed: mixSeed(sessionSeed: sessionSeed, scopeKey: scopeKey))
        var result = items
        for i in stride(from: result.count - 1, through: 1, by: -1) {
            let j = Int.random(in: 0...i, using: &rng)
            if i != j { result.swapAt(i, j) }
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

    private static func genreSpecs(
        _ prefix: String, _ type: String, _ topTitle: String, _ ratedTitle: String, _ rows: [(String, String, String)]
    ) -> [CatalogShelfSpec] {
        [
            CatalogShelfSpec(id: "\(prefix)_top", title: topTitle, type: type, list: "top"),
            CatalogShelfSpec(id: "\(prefix)_rated", title: ratedTitle, type: type, list: "imdbRating")
        ] + rows.map { CatalogShelfSpec(id: "\(prefix)_\($0.0)", title: $0.1, type: type, list: "top", genre: $0.2) }
    }

    static let discoverMovieShelfSpecs = genreSpecs("disc_m", "movie", "Trending Movies", "Top Rated Cinema", [
        ("action", "Action", "Action"), ("scifi", "Sci-Fi", "Sci-Fi"), ("thriller", "Thriller", "Thriller"),
        ("drama", "Drama", "Drama"), ("comedy", "Comedy", "Comedy"), ("horror", "Horror", "Horror"),
        ("crime", "Crime & Noir", "Crime"), ("mystery", "Mystery", "Mystery"), ("fantasy", "Fantasy", "Fantasy"),
        ("adventure", "Adventure", "Adventure"), ("bio", "Biography", "Biography"), ("history", "History & War", "History"),
        ("doc", "Documentary", "Documentary"), ("anim", "Animation", "Animation")
    ])

    static let discoverSeriesShelfSpecs = genreSpecs("disc_s", "series", "Trending TV Shows", "Highest Rated Series", [
        ("drama", "Drama", "Drama"), ("scifi", "Sci-Fi & Fantasy", "Sci-Fi"), ("crime", "Crime & Mystery", "Crime"),
        ("mystery", "Mystery", "Mystery"), ("comedy", "Comedy", "Comedy"), ("action", "Action & Adventure", "Action"),
        ("thriller", "Thriller", "Thriller"), ("horror", "Horror", "Horror"), ("fantasy", "Fantasy", "Fantasy"),
        ("adventure", "Adventure", "Adventure"), ("doc", "Docuseries", "Documentary"), ("anim", "Animation", "Animation")
    ])

    static let discoverGenres: [(id: String, label: String)] = [
        ("", "All"), ("Action", "Action"), ("Sci-Fi", "Sci-Fi"), ("Thriller", "Thriller"), ("Drama", "Drama"),
        ("Crime", "Crime"), ("Mystery", "Mystery"), ("Comedy", "Comedy"), ("Horror", "Horror"), ("Fantasy", "Fantasy"),
        ("Adventure", "Adventure"), ("Biography", "Biography"), ("History", "History"), ("Animation", "Animation"), ("Documentary", "Documentary")
    ]

    static func normalizeImdbId(_ raw: String) -> String {
        var clean = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if clean.hasPrefix("imdb:") { clean = String(clean.dropFirst("imdb:".count)) }
        if let colon = clean.firstIndex(of: ":") { clean = String(clean[..<colon]) }
        return clean.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func stripEpisodeSuffix(_ title: String) -> String {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let stripped = trimmed.replacingOccurrences(of: #"\s+S\d{1,2}E\d{1,3}\s*$"#, with: "", options: [.regularExpression, .caseInsensitive])
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped.isEmpty ? trimmed : stripped
    }

    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool {
        guard positionMs >= 5_000 else { return false }
        if durationMs <= 0 { return true }
        return positionMs < durationMs - 30_000 && (Double(positionMs) / Double(durationMs)) < 0.96
    }

    static func normalizedKey<Item: CatalogItemLike>(_ item: Item) -> String {
        let imdb = normalizeImdbId(item.imdbId)
        if !imdb.isEmpty { return imdb }
        return "\(item.type.lowercased()):\(item.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()):\(item.year ?? 0)"
    }

    static func deduplicateItems<Item: CatalogItemLike>(_ items: [Item], seen: inout Set<String>) -> [Item] {
        var unique: [Item] = []
        unique.reserveCapacity(items.count)
        for item in items where seen.insert(normalizedKey(item)).inserted { unique.append(item) }
        return unique
    }

    static func mergePageItems<Item: CatalogItemLike>(existing: [Item], incoming: [Item], globalExcludedIds: Set<String> = []) -> [Item] {
        guard !incoming.isEmpty else { return existing }
        var seen = Set(globalExcludedIds.lazy.map(normalizeImdbId).filter { !$0.isEmpty })
        var out: [Item] = []
        out.reserveCapacity(existing.count + incoming.count)
        for item in existing { seen.insert(normalizedKey(item)); out.append(item) }
        for item in incoming where seen.insert(normalizedKey(item)).inserted { out.append(item) }
        return out
    }

    private static let baseGenres: [String: String] = {
        var map = Dictionary(uniqueKeysWithValues: discoverGenres.filter { !$0.id.isEmpty }.map { ($0.id.lowercased(), $0.id) })
        for (k, v) in [
            ("science fiction", "Sci-Fi"), ("sci-fi & fantasy", "Sci-Fi"), ("action & adventure", "Action"),
            ("war", "History"), ("war & politics", "History"), ("docs", "Documentary"),
            ("docuseries", "Documentary"), ("family", "Animation"), ("noir", "Crime")
        ] { map[k] = v }
        return map
    }()

    private static let extraGenres: [(key: String, canonical: String)] = [
        ("romance", "Romance"), ("romantic", "Romance"), ("western", "Western"), ("music", "Music"), ("musical", "Music"),
        ("sport", "Sport"), ("sports", "Sport"), ("reality-tv", "Reality-TV"), ("reality", "Reality-TV"),
        ("talk-show", "Talk-Show"), ("game-show", "Game-Show"), ("news", "News"),
        ("film-noir", "Crime"), ("scifi", "Sci-Fi"), ("sci fi", "Sci-Fi"), ("kids", "Animation")
    ].sorted { $0.0.count != $1.0.count ? $0.0.count > $1.0.count : $0.0 < $1.0 }

    private static let extraGenreMap = Dictionary(uniqueKeysWithValues: extraGenres)

    static func baseCanonicalGenre(for raw: String) -> String? {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return nil }
        if let mapped = baseGenres[lower] { return mapped }
        return baseGenres.first { lower.contains($0.key) }?.value
    }

    static func extendedCanonicalGenre(for raw: String) -> String? {
        if let base = baseCanonicalGenre(for: raw) { return base }
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return nil }
        if let mapped = extraGenreMap[lower] { return mapped }
        return extraGenres.first { lower.contains($0.key) }?.canonical
    }

    static func buildSimilarQuerySpecs(mediaType: String, genres: [String]) -> [SharedSimilarQuerySpec] {
        let normType = mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        var seen = Set<String>()
        var picked: [String] = []
        for raw in genres {
            guard let canonical = extendedCanonicalGenre(for: raw), seen.insert(canonical.lowercased()).inserted else { continue }
            picked.append(canonical)
            if picked.count == 2 { break }
        }
        if picked.count >= 2 {
            return [
                SharedSimilarQuerySpec(type: normType, list: "top", genre: picked[0]),
                SharedSimilarQuerySpec(type: normType, list: "imdbRating", genre: picked[0]),
                SharedSimilarQuerySpec(type: normType, list: "top", genre: picked[1])
            ]
        }
        let g = picked.first ?? ""
        return [
            SharedSimilarQuerySpec(type: normType, list: "top", genre: g),
            SharedSimilarQuerySpec(type: normType, list: "imdbRating", genre: g)
        ]
    }

    private static func parseRating(_ raw: String) -> Double? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let numPart = trimmed.split(separator: "/").first.map(String.init) ?? trimmed
        guard let value = Double(numPart.trimmingCharacters(in: .whitespacesAndNewlines)), value.isFinite, value > 0 else { return nil }
        return value
    }

    private static func normGenreKey(_ raw: String) -> String {
        (extendedCanonicalGenre(for: raw) ?? raw.trimmingCharacters(in: .whitespacesAndNewlines)).lowercased()
    }

    static func rankSimilar<Item: CatalogItemLike>(
        targetImdbId: String, targetTitle: String, targetType: String, targetGenres: [String],
        targetYear: Int?, candidates: [Item], sessionSeed: UInt64, limit: Int = 18
    ) -> [Item] {
        guard limit > 0 else { return [] }
        let cleanImdb = normalizeImdbId(targetImdbId)
        let cleanTitle = targetTitle.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cleanType = targetType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        let orderedTarget = targetGenres.map(normGenreKey).filter { !$0.isEmpty }
        let targetGenreSet = Set(orderedTarget)
        let primaryGenre = orderedTarget.first
        let jitterAnchor = cleanImdb.isEmpty ? "\(cleanType):\(cleanTitle)" : cleanImdb

        var seenKeys = Set<String>()
        var scored: [(item: Item, key: String, score: Double)] = []
        scored.reserveCapacity(candidates.count)

        for cand in candidates {
            if !cleanImdb.isEmpty && normalizeImdbId(cand.imdbId) == cleanImdb { continue }
            let candType = cand.type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
            if !cleanTitle.isEmpty && candType == cleanType && cand.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == cleanTitle { continue }
            let key = normalizedKey(cand)
            guard seenKeys.insert(key).inserted else { continue }

            let candGenres = Set(cand.genres.map(normGenreKey).filter { !$0.isEmpty })
            let shared = targetGenreSet.intersection(candGenres).count
            let union = targetGenreSet.union(candGenres).count
            var score = (union > 0 ? Double(shared) / Double(union) : 0.0) * 5.0
            if let primaryGenre, candGenres.contains(primaryGenre) { score += 1.5 }
            if shared >= 2 { score += 1.2 }
            if let ty = targetYear, let cy = cand.year {
                let diff = abs(ty - cy)
                score += diff <= 3 ? 1.0 : (diff <= 8 ? 0.6 : (diff <= 15 ? 0.25 : 0))
            }
            if let rating = parseRating(cand.rating) { score += min(4.5, max(0.0, rating - 5.5)) * 0.35 }
            score += deterministicUnitDouble(sessionSeed: sessionSeed, scopeKey: "similar:\(jitterAnchor):\(key)") * 0.45
            scored.append((cand, key, score))
        }
        scored.sort { $0.score != $1.score ? $0.score > $1.score : $0.key < $1.key }
        return Array(scored.prefix(limit).map(\.item))
    }

    static func encodeJSON<T: Encodable>(_ value: T) -> Data? {
        do { return try JSONEncoder().encode(value) } catch { return nil }
    }

    static func decodeJSON<T: Decodable>(_ data: Data?, fallback: T) -> T {
        guard let data, !data.isEmpty else { return fallback }
        do { return try JSONDecoder().decode(T.self, from: data) } catch { return fallback }
    }
}

protocol RecentWatchItemLike {
    var id: String { get set }
    var kind: String { get set }
    var title: String { get set }
    var subtitle: String { get set }
    var imdbId: String { get set }
    var mediaType: String { get set }
    var entryKey: String { get set }
    var externalUrl: String { get set }
    var source: String { get set }
    var backdropUrl: String { get set }
    var thumbnailUrl: String { get set }
    var year: Int? { get set }
    var season: Int? { get set }
    var episode: Int? { get set }
    var positionMs: Int64 { get set }
    var durationMs: Int64 { get set }
    var watchedAtMs: Int64 { get set }
}

extension RecentWatchItemLike {
    var progressFraction: Double { durationMs > 0 ? min(1.0, max(0.0, Double(positionMs) / Double(durationMs))) : 0 }
    var remainingMs: Int64? {
        guard durationMs > 0, positionMs > 0, positionMs < durationMs - 30_000 else { return nil }
        return max(60_000, durationMs - positionMs)
    }
}

enum SharedRecentWatchLogic {
    static let maxItems = 200

    static func resumePositionMs<Item: RecentWatchItemLike>(item: Item?) -> Int64 {
        guard let item else { return 0 }
        return SharedShelfLogic.isResumable(positionMs: item.positionMs, durationMs: item.durationMs) ? item.positionMs : 0
    }

    static func resumePositionMs<Item: RecentWatchItemLike>(
        items: [Item], id: String = "", imdbId: String = "", season: Int? = nil, episode: Int? = nil,
        entryKey: String = "", externalUrl: String = ""
    ) -> Int64 {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines), cleanImdb = SharedShelfLogic.normalizeImdbId(imdbId)
        let cleanKey = entryKey.trimmingCharacters(in: .whitespacesAndNewlines), cleanUrl = externalUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let matched = items.first { item in
            let epMatch = (season == nil && episode == nil) || (item.season == season && item.episode == episode)
            if !cleanKey.isEmpty && item.entryKey == cleanKey { return true }
            if !cleanUrl.isEmpty && item.externalUrl.caseInsensitiveCompare(cleanUrl) == .orderedSame { return true }
            if !cleanId.isEmpty && item.id == cleanId && epMatch { return true }
            return !cleanImdb.isEmpty && SharedShelfLogic.normalizeImdbId(item.imdbId) == cleanImdb && epMatch
        }
        return resumePositionMs(item: matched)
    }

    static func latestWatchedForImdb<Item: RecentWatchItemLike>(_ items: [Item], imdbId: String) -> Item? {
        let clean = SharedShelfLogic.normalizeImdbId(imdbId)
        return clean.isEmpty ? nil : items.first { SharedShelfLogic.normalizeImdbId($0.imdbId) == clean }
    }

    static func upsert<Item: RecentWatchItemLike>(
        existing: [Item], incoming: Item, maxItems: Int = maxItems,
        resetSubtitleOnEpisodeChange: Bool = false, extraMerge: ((inout Item, Item) -> Void)? = nil
    ) -> [Item] {
        let cleanId = incoming.id.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty else { return existing }
        var merged = incoming; merged.id = cleanId
        if let prev = existing.first(where: { $0.id == cleanId }) {
            let epChanged = (incoming.season != nil || incoming.episode != nil)
                && (prev.season != nil || prev.episode != nil)
                && (incoming.season != prev.season || incoming.episode != prev.episode)
            func pick(_ a: String, _ b: String) -> String { a.isEmpty ? b : a }
            merged.kind = pick(merged.kind, prev.kind); merged.title = pick(merged.title, prev.title)
            if !resetSubtitleOnEpisodeChange || !epChanged { merged.subtitle = pick(merged.subtitle, prev.subtitle) }
            merged.imdbId = pick(merged.imdbId, prev.imdbId); merged.mediaType = pick(merged.mediaType, prev.mediaType)
            merged.entryKey = pick(merged.entryKey, prev.entryKey); merged.externalUrl = pick(merged.externalUrl, prev.externalUrl)
            merged.source = pick(merged.source, prev.source); merged.backdropUrl = pick(merged.backdropUrl, prev.backdropUrl)
            merged.thumbnailUrl = pick(merged.thumbnailUrl, prev.thumbnailUrl)
            merged.year = merged.year ?? prev.year; merged.season = merged.season ?? prev.season; merged.episode = merged.episode ?? prev.episode
            if !epChanged && incoming.positionMs <= 0 { merged.positionMs = prev.positionMs }
            if !epChanged && incoming.durationMs <= 0 { merged.durationMs = prev.durationMs }
            if incoming.watchedAtMs <= 0 { merged.watchedAtMs = prev.watchedAtMs }
            extraMerge?(&merged, prev)
        }
        let limit = max(1, maxItems)
        var result = [merged]
        result.reserveCapacity(min(limit, existing.count + 1))
        for item in existing {
            if result.count == limit { break }
            if item.id != cleanId { result.append(item) }
        }
        return result
    }

    static func remove<Item: RecentWatchItemLike>(existing: [Item], id: String) -> [Item] { existing.filter { $0.id != id } }
}

protocol SharedPlaybackContinuityAPI {
    static var skipIntroFallback: (minMs: Double, maxMs: Double, maxInclusive: Bool) { get }
}

extension SharedPlaybackContinuityAPI {
    static var noticeAutoDismissNs: UInt64 { SharedPlaybackContinuity.noticeAutoDismissNs }
    static var errorAutoDismissNs: UInt64 { SharedPlaybackContinuity.errorAutoDismissNs }

    static func normalizeChapters(_ chapters: [PlayerChapter], durationMs: Double) -> [PlayerChapter] {
        SharedPlaybackContinuity.normalizeChapters(chapters, durationMs: durationMs)
    }

    static func detectSkipIntroPrompt(positionMs: Double, durationMs: Double, chapters: [PlayerChapter], isEpisode: Bool) -> SkipPrompt? {
        let fb = skipIntroFallback
        return SharedPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: positionMs, durationMs: durationMs, chapters: chapters, isEpisode: isEpisode,
            fallbackMinMs: fb.minMs, fallbackMaxMs: fb.maxMs, fallbackMaxInclusive: fb.maxInclusive
        )
    }

    static func detectSkipCreditsOrNextPrompt(
        positionMs: Double, durationMs: Double, chapters: [PlayerChapter],
        isEpisode: Bool, isExternalVideo: Bool, hasNext: Bool, nextTitle: String? = nil
    ) -> SkipPrompt? {
        SharedPlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: positionMs, durationMs: durationMs, chapters: chapters,
            isEpisode: isEpisode, isExternalVideo: isExternalVideo, hasNext: hasNext, nextTitle: nextTitle
        )
    }

    static func chapterTag(_ title: String) -> String? { SharedPlaybackContinuity.chapterTag(title) }
}

protocol SharedChapterNavAPI {}

extension SharedChapterNavAPI {
    typealias NowMode = SharedChapterNav.NowMode
    static var snapBackGraceMs: Double { SharedChapterNav.snapBackGraceMs }
    static var maxFurthestPositions: Int { SharedChapterNav.maxFurthestPositions }

    static func endMs(_ chapter: PlayerChapter, durationMs: Double) -> Double {
        chapter.endMs ?? (durationMs > chapter.startMs ? durationMs : chapter.startMs)
    }

    static func segments(_ chapters: [PlayerChapter], durationMs: Double) -> [(from: Double, to: Double, chapter: Int)] {
        guard durationMs > 0, chapters.count >= 2 else { return [] }
        func frac(_ ms: Double) -> Double { min(1, max(0, ms / durationMs)) }
        var out: [(from: Double, to: Double, chapter: Int)] = []
        var at = 0.0
        for (i, ch) in chapters.enumerated() {
            let from = max(at, frac(ch.startMs))
            let to = frac(endMs(ch, durationMs: durationMs))
            if from > at { out.append((from: at, to: from, chapter: -1)) }
            if to > from { out.append((from: from, to: to, chapter: i)) }
            at = max(at, to)
        }
        if at < 1 { out.append((from: at, to: 1, chapter: -1)) }
        return out
    }

    static func currentIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int {
        for (i, ch) in chapters.enumerated() {
            if ch.startMs > positionMs { break }
            let isLast = i == chapters.count - 1
            let end = ch.endMs ?? (isLast ? .infinity : chapters[i + 1].startMs)
            if positionMs < end || (isLast && positionMs == end) { return i }
        }
        return -1
    }

    static func shownIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int {
        let live = currentIndex(chapters, positionMs: positionMs)
        return live >= 0 ? live : (chapters.firstIndex(where: { $0.startMs > positionMs }) ?? (chapters.count - 1))
    }

    static func nowMode(_ chapters: [PlayerChapter], positionMs: Double) -> NowMode {
        if currentIndex(chapters, positionMs: positionMs) >= 0 { return .now }
        return chapters.contains(where: { $0.startMs > positionMs }) ? .upNext : .ended
    }

    static func isWatched(_ chapter: PlayerChapter, furthestMs: Double, durationMs: Double) -> Bool {
        let end = endMs(chapter, durationMs: durationMs)
        return end > chapter.startMs && furthestMs >= end
    }

    static func snapTarget(_ chapters: [PlayerChapter], fromMs: Double, forward: Bool) -> Double? {
        guard !chapters.isEmpty else { return nil }
        if forward { return chapters.first(where: { $0.startMs > fromMs })?.startMs }
        guard let idx = chapters.lastIndex(where: { $0.startMs <= fromMs }) else { return nil }
        if fromMs - chapters[idx].startMs > snapBackGraceMs { return chapters[idx].startMs }
        if idx > 0 { return chapters[idx - 1].startMs }
        return chapters[0].startMs < fromMs ? chapters[0].startMs : nil
    }
}

struct MediaShelf<Item: CatalogItemLike & Hashable>: Identifiable, Hashable {
    let id, title, type, list, genre: String
    var items: [Item]
    var loadingMore = false
    var hasMore = true
    var nextSkip = 0
    var seedImdb = ""

    mutating func appendPage(_ incoming: [Item], excluding: Set<String>, nextSkip: Int, hasMore: Bool, previousCount: Int) {
        items = SharedShelfLogic.mergePageItems(existing: items, incoming: incoming, globalExcludedIds: excluding)
        loadingMore = false
        self.hasMore = hasMore && items.count > previousCount
        self.nextSkip = nextSkip
    }
}

enum MediaShelfLogic<Item: CatalogItemLike & Hashable> {
    typealias Shelf = MediaShelf<Item>

    static func appendWave(_ shelves: [Shelf], to accumulated: inout [Shelf], seen: inout Set<String>) {
        for var shelf in shelves {
            shelf.items = SharedShelfLogic.deduplicateItems(shelf.items, seen: &seen)
            if !shelf.items.isEmpty { accumulated.append(shelf) }
        }
    }

    static func otherItemKeys(in shelves: [Shelf], excluding shelfId: String, plus extra: Set<String> = []) -> Set<String> {
        var keys = extra
        for shelf in shelves where shelf.id != shelfId {
            for item in shelf.items { keys.insert(normalizedKey(item)) }
        }
        return keys
    }

    static var homeShelfSpecs: [CatalogShelfSpec] { SharedShelfLogic.homeShelfSpecs }
    static var discoverMovieShelfSpecs: [CatalogShelfSpec] { SharedShelfLogic.discoverMovieShelfSpecs }
    static var discoverSeriesShelfSpecs: [CatalogShelfSpec] { SharedShelfLogic.discoverSeriesShelfSpecs }
    static var discoverGenres: [(id: String, label: String)] { SharedShelfLogic.discoverGenres }

    static func stableHash64(_ text: String) -> UInt64 { SharedShelfLogic.stableHash64(text) }
    static func deterministicUnitDouble(sessionSeed: UInt64, scopeKey: String) -> Double {
        SharedShelfLogic.deterministicUnitDouble(sessionSeed: sessionSeed, scopeKey: scopeKey)
    }
    static func shuffleForSession<T>(_ items: [T], sessionSeed: UInt64, scopeKey: String) -> [T] {
        SharedShelfLogic.shuffleForSession(items, sessionSeed: sessionSeed, scopeKey: scopeKey)
    }
    static func normalizedKey(_ item: Item) -> String { SharedShelfLogic.normalizedKey(item) }

    static func deduplicateShelves(_ shelves: [Shelf], excludedIds: Set<String> = []) -> [Shelf] {
        var seen = Set(excludedIds.lazy.map(SharedShelfLogic.normalizeImdbId).filter { !$0.isEmpty })
        return shelves.map { shelf in
            var copy = shelf
            copy.items = SharedShelfLogic.deduplicateItems(shelf.items, seen: &seen)
            return copy
        }
    }

    static func mergePageItems(existing: [Item], incoming: [Item], globalExcludedIds: Set<String> = []) -> [Item] {
        SharedShelfLogic.mergePageItems(existing: existing, incoming: incoming, globalExcludedIds: globalExcludedIds)
    }
}

protocol SharedSimilarTitlesLogicAPI {
    associatedtype Item: CatalogItemLike
}

extension SharedSimilarTitlesLogicAPI {
    typealias SimilarQuerySpec = SharedSimilarQuerySpec

    static func canonicalGenre(for raw: String) -> String? { SharedShelfLogic.extendedCanonicalGenre(for: raw) }
    static func buildQuerySpecs(mediaType: String, genres: [String]) -> [SimilarQuerySpec] {
        SharedShelfLogic.buildSimilarQuerySpecs(mediaType: mediaType, genres: genres)
    }
    static func rankSimilar(
        targetImdbId: String, targetTitle: String, targetType: String, targetGenres: [String],
        targetYear: Int?, candidates: [Item], sessionSeed: UInt64, limit: Int = 18
    ) -> [Item] {
        SharedShelfLogic.rankSimilar(
            targetImdbId: targetImdbId, targetTitle: targetTitle, targetType: targetType,
            targetGenres: targetGenres, targetYear: targetYear, candidates: candidates,
            sessionSeed: sessionSeed, limit: limit
        )
    }
}

protocol SharedRecentWatchLogicAPI {
    associatedtype WatchItem: RecentWatchItemLike & Codable
}

extension SharedRecentWatchLogicAPI {
    static var maxItems: Int { SharedRecentWatchLogic.maxItems }
    static func normalizeImdbId(_ raw: String) -> String { SharedShelfLogic.normalizeImdbId(raw) }
    static func stripEpisodeSuffix(_ title: String) -> String { SharedShelfLogic.stripEpisodeSuffix(title) }
    static func isResumable(positionMs: Int64, durationMs: Int64) -> Bool { SharedShelfLogic.isResumable(positionMs: positionMs, durationMs: durationMs) }
    static func resumePositionMs(item: WatchItem?) -> Int64 { SharedRecentWatchLogic.resumePositionMs(item: item) }
    static func resumePositionMs(
        items: [WatchItem], id: String = "", imdbId: String = "", season: Int? = nil, episode: Int? = nil,
        entryKey: String = "", externalUrl: String = ""
    ) -> Int64 {
        SharedRecentWatchLogic.resumePositionMs(items: items, id: id, imdbId: imdbId, season: season, episode: episode, entryKey: entryKey, externalUrl: externalUrl)
    }
    static func latestWatchedForImdb(_ items: [WatchItem], imdbId: String) -> WatchItem? {
        SharedRecentWatchLogic.latestWatchedForImdb(items, imdbId: imdbId)
    }
    static func remove(existing: [WatchItem], id: String) -> [WatchItem] { SharedRecentWatchLogic.remove(existing: existing, id: id) }
    static func encodeJSON(_ items: [WatchItem]) -> Data? { SharedShelfLogic.encodeJSON(items) }
    static func decodeJSON(_ data: Data?) -> [WatchItem] { SharedShelfLogic.decodeJSON(data, fallback: []) }
}

enum SharedMediaUtil {
    // CFNetwork otherwise exposes the bundle name to external media hosts.
    static let browserUserAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    static func compileRegex(_ pattern: String, options: NSRegularExpression.Options = []) -> NSRegularExpression? {
        do { return try NSRegularExpression(pattern: pattern, options: options) } catch { return nil }
    }

    static func formatClock(_ ms: Int64) -> String {
        let s = max(0, Int(ms / 1000))
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, (s / 60) % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }

    static func decodeJSONAny(_ data: Data) -> Any? {
        guard !data.isEmpty else { return nil }
        do { return try JSONSerialization.jsonObject(with: data) } catch { return nil }
    }

    static func decodeJSONObject(_ data: Data) -> [String: Any]? {
        decodeJSONAny(data) as? [String: Any]
    }

    static func encodeJSONObject(_ value: Any, options: JSONSerialization.WritingOptions = []) -> Data? {
        guard JSONSerialization.isValidJSONObject(value) else { return nil }
        do { return try JSONSerialization.data(withJSONObject: value, options: options) } catch { return nil }
    }

    static func isHTTPURL(_ raw: String) -> Bool {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower.hasPrefix("http://") || lower.hasPrefix("https://")
    }

    static func cleanHTTPBase(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")),
              isHTTPURL(trimmed) else { return nil }
        return trimmed
    }

    static func isLoopbackURL(_ url: String) -> Bool {
        guard let schemeEnd = url.range(of: "://")?.upperBound else { return false }
        let remainder = url[schemeEnd...]
        let hostPort = (remainder.firstIndex(of: "/").map { remainder[..<$0] } ?? remainder).lowercased()
        return hostPort.hasPrefix("127.0.0.1:") || hostPort.hasPrefix("localhost:") || hostPort.hasPrefix("[::1]:")
    }

    static func resolveLoopbackURL(_ rawUrl: String?, relayUrl: String?) -> String {
        guard let clean = rawUrl?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty else { return "" }
        let base = relayUrl?.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/")) ?? ""
        if isHTTPURL(clean) {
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

    static func extractImdbId(_ raw: String?) -> String? {
        guard let clean = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !clean.isEmpty,
              let range = clean.range(of: #"tt\d{5,}"#, options: [.regularExpression, .caseInsensitive]) else { return nil }
        return String(clean[range]).lowercased()
    }

    static func metahubArtworkURL(rawUrl: String?, imdbOrId: String?, relayUrl: String?, path: String) -> String {
        let explicit = resolveLoopbackURL(rawUrl, relayUrl: relayUrl)
        if !explicit.isEmpty { return explicit }
        guard let tt = extractImdbId(imdbOrId) else { return "" }
        return "https://images.metahub.space/\(path)/\(tt)/img"
    }

    static func parseYear(_ raw: Any?) -> Int? {
        if let n = raw as? NSNumber { let v = n.intValue; return (1880...2100).contains(v) ? v : nil }
        if let s = raw as? String, let range = s.range(of: #"(19|20)\d{2}"#, options: .regularExpression) { return Int(s[range]) }
        return nil
    }

    static func parseRatingString(_ raw: Any?) -> String {
        if let s = raw as? String {
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.lowercased() == "n/a" ? "" : trimmed
        }
        if let n = raw as? NSNumber { return String(format: "%.1f", n.doubleValue) }
        return ""
    }
}

enum SharedBonjourHelper {
    static func resolvedHost(_ service: NetService) -> String {
        service.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ".")) ?? ""
    }

    static func txtDictionary(_ service: NetService) -> [String: String] {
        guard let data = service.txtRecordData() else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in NetService.dictionary(fromTXTRecord: data) {
            if let s = String(data: v, encoding: .utf8) { out[k] = s }
        }
        return out
    }
}

struct BoundedCache<Key: Hashable, Value> {
    let limit: Int
    private var storage: [Key: Value] = [:]
    private var order: [Key] = []

    init(limit: Int) { self.limit = max(1, limit) }

    subscript(key: Key) -> Value? {
        get { storage[key] }
        set {
            if let value = newValue {
                if storage[key] == nil {
                    order.append(key)
                    while order.count > limit { storage.removeValue(forKey: order.removeFirst()) }
                }
                storage[key] = value
            } else {
                storage.removeValue(forKey: key)
                order.removeAll { $0 == key }
            }
        }
    }
}
