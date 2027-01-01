import CoreGraphics
import Foundation

typealias TvPlayerChapter = PlayerChapter
typealias TvSkipPromptKind = SkipPromptKind
typealias TvSkipPrompt = SkipPrompt

struct TvVideoQueueItem: Identifiable, Hashable {
    var id, imdbId, mediaType, title, episodeTitle: String
    var year, season, episode: Int?
    var backdropUrl: String
    var libraryEntry: TvLibraryEntry?

    var isSeries: Bool { mediaType.lowercased() == "series" || (season != nil && episode != nil) }
    var episodeCode: String? {
        guard let season, let episode else { return nil }
        return String(format: "S%02dE%02d", season, episode)
    }
    var displayTitle: String {
        guard let code = episodeCode else { return title }
        return episodeTitle.isEmpty ? "\(title) · \(code)" : "\(title) · \(code) — \(episodeTitle)"
    }
}

enum TvPlaybackContinuity: SharedPlaybackContinuityAPI {
    static let skipIntroFallback: (minMs: Double, maxMs: Double, maxInclusive: Bool) = (5_000, 150_000, true)

    static func buildSeriesQueue(
        imdbId: String, seriesTitle: String, year: Int?, fallbackBackdrop: String,
        startingSeason: Int, startingEpisode: Int, catalogEpisodes: [TvCatalogEpisode],
        localEntries: [TvLibraryEntry], preferredCurrentEntry: TvLibraryEntry? = nil
    ) -> (items: [TvVideoQueueItem], startIndex: Int) {
        let includeSpecials = startingSeason == 0
        let cleanTitle = TvRecentWatchLogic.stripEpisodeSuffix(seriesTitle)
        let baseTitle = cleanTitle.isEmpty ? seriesTitle : cleanTitle
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)

        struct Key: Hashable { let season: Int; let episode: Int }

        var localByKey: [Key: TvLibraryEntry] = [:]
        for entry in localEntries {
            guard let s = entry.season, let e = entry.episode, includeSpecials || s != 0 else { continue }
            let key = Key(season: s, episode: e)
            if preferredCurrentEntry?.key == entry.key || localByKey[key] == nil { localByKey[key] = entry }
        }
        if let pref = preferredCurrentEntry, let s = pref.season, let e = pref.episode {
            localByKey[Key(season: s, episode: e)] = pref
        }

        var catalogByKey: [Key: TvCatalogEpisode] = [:]
        for ep in catalogEpisodes where includeSpecials || ep.season != 0 {
            let key = Key(season: ep.season, episode: ep.episode)
            if catalogByKey[key] == nil { catalogByKey[key] = ep }
        }

        var allKeys = Set(localByKey.keys).union(catalogByKey.keys)
        allKeys.insert(Key(season: startingSeason, episode: startingEpisode))
        let sortedKeys = allKeys.sorted { $0.season != $1.season ? $0.season < $1.season : $0.episode < $1.episode }

        let items: [TvVideoQueueItem] = sortedKeys.map { key in
            let local = localByKey[key], cat = catalogByKey[key]
            let code = String(format: "S%02dE%02d", key.season, key.episode)
            let id = cat?.id ?? (cleanImdb.isEmpty ? (local?.key ?? "\(baseTitle):\(code)") : "imdb:\(cleanImdb):\(code.lowercased())")
            return TvVideoQueueItem(
                id: id, imdbId: cleanImdb, mediaType: "series", title: baseTitle,
                episodeTitle: cat?.title ?? "", year: year ?? local.flatMap { Int($0.year) },
                season: key.season, episode: key.episode,
                backdropUrl: (cat?.thumbnail.isEmpty == false) ? (cat?.thumbnail ?? fallbackBackdrop) : fallbackBackdrop,
                libraryEntry: local
            )
        }
        let startIdx = items.firstIndex { $0.season == startingSeason && $0.episode == startingEpisode } ?? 0
        return (items, startIdx)
    }
}

struct TvFurthestPosition: Codable, Equatable {
    var ms: Int64
    var updatedAt: Int64
}

enum TvChapterNav: SharedChapterNavAPI {
    static func recordFurthest(
        _ store: [String: TvFurthestPosition], key: String, positionMs: Int64, now: Int64, cap: Int = Self.maxFurthestPositions
    ) -> [String: TvFurthestPosition] {
        SharedChapterNav.recordFurthest(store, key: key, positionMs: positionMs, zero: 0, cap: cap, msOf: \.ms, updatedAtOf: \.updatedAt) {
            TvFurthestPosition(ms: positionMs, updatedAt: now)
        }
    }

    enum Move: Equatable { case up, down, left, right }
    enum ScrubBarAction: Equatable { case step(forward: Bool), openRail, focusEngine }

    static func scrubBarAction(_ move: Move, hasChapters: Bool) -> ScrubBarAction {
        switch move {
        case .left: return .step(forward: false)
        case .right: return .step(forward: true)
        case .down: return hasChapters ? .openRail : .focusEngine
        case .up: return .focusEngine
        }
    }

    static func scrubTarget(
        _ chapters: [TvPlayerChapter], fromMs: Double, forward: Bool, held: Bool, stepMs: Double, durationMs: Double
    ) -> Double {
        if held { return min(max(0, fromMs + (forward ? stepMs : -stepMs)), durationMs) }
        return snapTarget(chapters, fromMs: fromMs, forward: forward) ?? (forward ? fromMs : 0)
    }

    static func previewIndices(_ chapters: [TvPlayerChapter], targetMs: Double) -> (prev: Int?, current: Int, next: Int?)? {
        let idx = shownIndex(chapters, positionMs: targetMs)
        guard chapters.indices.contains(idx) else { return nil }
        return (prev: idx > 0 ? idx - 1 : nil, current: idx, next: idx + 1 < chapters.count ? idx + 1 : nil)
    }
}

struct TvChapterFrame { let image: CGImage }

protocol TvChapterFrameSource {
    func frame(for chapter: TvPlayerChapter, durationMs: Double) -> TvChapterFrame?
}

struct TvFallbackFrameSource: TvChapterFrameSource {
    func frame(for chapter: TvPlayerChapter, durationMs: Double) -> TvChapterFrame? { nil }
}
