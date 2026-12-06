import CoreGraphics
import Foundation

struct TvPlayerChapter: Equatable, Identifiable, Hashable {
    let title: String
    let startMs: Double
    let endMs: Double?
    var id: String { "\(Int64(startMs)):\(title)" }

    init(title: String, startMs: Double, endMs: Double? = nil) {
        self.title = title
        self.startMs = startMs.isFinite ? max(0, startMs) : 0
        if let endMs, endMs.isFinite && endMs > 0 {
            self.endMs = endMs
        } else {
            self.endMs = nil
        }
    }
}

enum TvSkipPromptKind: Equatable {
    case intro
    case recap
    case creditsNextEpisode
    case upNextVideo
}

struct TvSkipPrompt: Equatable {
    let kind: TvSkipPromptKind
    let label: String
    let targetMs: Double?
    let actionIsNext: Bool
    let key: String
}

struct TvVideoQueueItem: Identifiable, Hashable {
    var id: String
    var imdbId: String
    var mediaType: String // "series" | "movie"
    var title: String
    var episodeTitle: String
    var year: Int?
    var season: Int?
    var episode: Int?
    var backdropUrl: String
    var libraryEntry: TvLibraryEntry?

    var isSeries: Bool {
        mediaType.lowercased() == "series" || (season != nil && episode != nil)
    }

    var episodeCode: String? {
        guard let season, let episode else { return nil }
        return String(format: "S%02dE%02d", season, episode)
    }

    var displayTitle: String {
        if let code = episodeCode {
            if episodeTitle.isEmpty {
                return "\(title) · \(code)"
            }
            return "\(title) · \(code) — \(episodeTitle)"
        }
        return title
    }
}

enum TvPlaybackContinuity {
    static let noticeAutoDismissNs: UInt64 = 4_500_000_000
    static let errorAutoDismissNs: UInt64 = 6_500_000_000

    private static let minChapterLengthMs: Double = 8_000
    private static let maxChapterLengthMs: Double = 240_000
    private static let introEndMarginMs: Double = 1_500

    static func normalizeChapters(
        _ chapters: [TvPlayerChapter],
        durationMs: Double
    ) -> [TvPlayerChapter] {
        let sorted = chapters
            .filter { $0.startMs.isFinite && $0.startMs >= 0 }
            .sorted { a, b in
                if a.startMs != b.startMs { return a.startMs < b.startMs }
                return a.title < b.title
            }
        guard !sorted.isEmpty else { return [] }

        // Bounds rule shared with Android and web: one chapter per start, starts inside the video, a stored
        // end is kept but capped at the next start and the duration, and an empty span is dropped.
        let validDuration = (durationMs.isFinite && durationMs > 0) ? durationMs : 0
        var seen = Set<Double>()
        let starts = sorted.filter { ch in
            guard validDuration == 0 || ch.startMs < validDuration else { return false }
            return seen.insert(ch.startMs).inserted
        }
        var resolved: [TvPlayerChapter] = []
        resolved.reserveCapacity(starts.count)

        for idx in starts.indices {
            let current = starts[idx]
            var limit: Double? = (idx + 1 < starts.count) ? starts[idx + 1].startMs : nil
            if validDuration > 0 { limit = min(limit ?? validDuration, validDuration) }
            var endMs = current.endMs.flatMap { ($0.isFinite && $0 > current.startMs) ? $0 : nil }
            if let stored = endMs, let limit { endMs = min(stored, limit) } else if endMs == nil { endMs = limit }
            if let end = endMs, end <= current.startMs { continue }
            resolved.append(TvPlayerChapter(title: current.title, startMs: current.startMs, endMs: endMs))
        }
        return resolved
    }

    static func detectSkipIntroPrompt(
        positionMs: Double,
        durationMs: Double,
        chapters: [TvPlayerChapter],
        isEpisode: Bool
    ) -> TvSkipPrompt? {
        guard positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else {
            return nil
        }
        let normalized = normalizeChapters(chapters, durationMs: durationMs)
        let maxIntroStartMs = min(600_000.0, durationMs * 0.35)

        var matchedIntroChapters: [(chapter: TvPlayerChapter, kind: TvSkipPromptKind, endMs: Double)] = []
        for ch in normalized {
            guard let kind = classifyIntroChapter(ch.title) else { continue }
            guard ch.startMs <= maxIntroStartMs else { continue }
            guard let endMs = ch.endMs else { continue }
            let length = endMs - ch.startMs
            guard length >= minChapterLengthMs && length <= maxChapterLengthMs else { continue }
            matchedIntroChapters.append((ch, kind, endMs))
        }

        for match in matchedIntroChapters {
            if positionMs >= match.chapter.startMs && positionMs < match.endMs - introEndMarginMs {
                let label = match.kind == .recap ? "Skip Recap" : "Skip Intro"
                let kindTag = match.kind == .recap ? "recap" : "intro"
                return TvSkipPrompt(
                    kind: match.kind,
                    label: label,
                    targetMs: match.endMs,
                    actionIsNext: false,
                    key: "chapter:\(kindTag):\(Int64(match.chapter.startMs)):\(Int64(match.endMs))"
                )
            }
        }

        guard matchedIntroChapters.isEmpty else { return nil }
        guard isEpisode && durationMs >= 12 * 60_000 else { return nil }
        guard positionMs >= 5_000 && positionMs <= 150_000 else { return nil }

        let targetMs = min(positionMs + 85_000, durationMs - 30_000)
        guard targetMs > positionMs + 5_000 else { return nil }
        return TvSkipPrompt(
            kind: .intro,
            label: "Skip Intro",
            targetMs: targetMs,
            actionIsNext: false,
            key: "fallback:intro"
        )
    }

    static func detectSkipCreditsOrNextPrompt(
        positionMs: Double,
        durationMs: Double,
        chapters: [TvPlayerChapter],
        isEpisode: Bool,
        isExternalVideo: Bool,
        hasNext: Bool,
        nextTitle: String? = nil
    ) -> TvSkipPrompt? {
        guard hasNext else { return nil }
        guard positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else {
            return nil
        }

        let normalized = normalizeChapters(chapters, durationMs: durationMs)
        let creditsStartFloor = durationMs * 0.65

        var matchedCreditsChapters: [TvPlayerChapter] = []
        for ch in normalized {
            guard ch.startMs >= creditsStartFloor else { continue }
            guard isCreditsChapter(ch.title) else { continue }
            matchedCreditsChapters.append(ch)
        }

        for ch in matchedCreditsChapters {
            let endMs = ch.endMs ?? durationMs
            if positionMs >= ch.startMs && positionMs < max(endMs, durationMs) {
                if isExternalVideo && !isEpisode {
                    return TvSkipPrompt(
                        kind: .upNextVideo,
                        label: "Up Next",
                        targetMs: nil,
                        actionIsNext: true,
                        key: "chapter:upNext:\(Int64(ch.startMs))"
                    )
                }
                return TvSkipPrompt(
                    kind: .creditsNextEpisode,
                    label: "Skip Credits · Next Episode",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "chapter:credits:\(Int64(ch.startMs))"
                )
            }
        }

        guard matchedCreditsChapters.isEmpty else { return nil }
        let remainingMs = durationMs - positionMs
        guard remainingMs > 0 else { return nil }

        if isEpisode {
            if durationMs >= 15 * 60_000 && positionMs >= 60_000 && remainingMs <= 60_000 {
                return TvSkipPrompt(
                    kind: .creditsNextEpisode,
                    label: "Next Episode",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "fallback:nextEpisode"
                )
            }
            if durationMs >= 4 * 60_000 && durationMs < 15 * 60_000 && positionMs >= 30_000 && remainingMs <= 30_000 {
                return TvSkipPrompt(
                    kind: .creditsNextEpisode,
                    label: "Next Episode",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "fallback:nextEpisode"
                )
            }
        }

        if isExternalVideo && !isEpisode {
            if durationMs >= 30_000 && positionMs >= 10_000 && remainingMs <= 12_000 {
                return TvSkipPrompt(
                    kind: .upNextVideo,
                    label: "Up Next",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "fallback:upNextVideo"
                )
            }
        }

        _ = nextTitle
        return nil
    }

    /// Builds a multi-season series queue merging local library entries and catalog episodes,
    /// sorted by `(season, episode)` and excluding Season 0 specials unless started in Season 0.
    static func buildSeriesQueue(
        imdbId: String,
        seriesTitle: String,
        year: Int?,
        fallbackBackdrop: String,
        startingSeason: Int,
        startingEpisode: Int,
        catalogEpisodes: [TvCatalogEpisode],
        localEntries: [TvLibraryEntry],
        preferredCurrentEntry: TvLibraryEntry? = nil
    ) -> (items: [TvVideoQueueItem], startIndex: Int) {
        let includeSpecials = startingSeason == 0
        let cleanTitle = TvRecentWatchLogic.stripEpisodeSuffix(seriesTitle)
        let baseTitle = cleanTitle.isEmpty ? seriesTitle : cleanTitle
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)

        struct Key: Hashable {
            let season: Int
            let episode: Int
        }

        var localByKey: [Key: TvLibraryEntry] = [:]
        for entry in localEntries {
            guard let s = entry.season, let e = entry.episode else { continue }
            if !includeSpecials && s == 0 { continue }
            let key = Key(season: s, episode: e)
            if let preferredCurrentEntry, entry.key == preferredCurrentEntry.key {
                localByKey[key] = entry
            } else if localByKey[key] == nil {
                localByKey[key] = entry
            }
        }
        if let preferredCurrentEntry, let s = preferredCurrentEntry.season, let e = preferredCurrentEntry.episode {
            localByKey[Key(season: s, episode: e)] = preferredCurrentEntry
        }

        var catalogByKey: [Key: TvCatalogEpisode] = [:]
        for ep in catalogEpisodes {
            if !includeSpecials && ep.season == 0 { continue }
            let key = Key(season: ep.season, episode: ep.episode)
            if catalogByKey[key] == nil {
                catalogByKey[key] = ep
            }
        }

        var allKeys = Set(localByKey.keys).union(catalogByKey.keys)
        allKeys.insert(Key(season: startingSeason, episode: startingEpisode))

        let sortedKeys = allKeys.sorted { a, b in
            if a.season != b.season { return a.season < b.season }
            return a.episode < b.episode
        }

        let items: [TvVideoQueueItem] = sortedKeys.map { key in
            let local = localByKey[key]
            let cat = catalogByKey[key]
            let code = String(format: "S%02dE%02d", key.season, key.episode)
            let id = cat?.id ?? (cleanImdb.isEmpty ? (local?.key ?? "\(baseTitle):\(code)") : "imdb:\(cleanImdb):\(code.lowercased())")
            let epTitle = cat?.title ?? ""
            let backdrop = (cat?.thumbnail.isEmpty == false) ? (cat?.thumbnail ?? fallbackBackdrop) : fallbackBackdrop
            return TvVideoQueueItem(
                id: id,
                imdbId: cleanImdb,
                mediaType: "series",
                title: baseTitle,
                episodeTitle: epTitle,
                year: year ?? local.flatMap { Int($0.year) },
                season: key.season,
                episode: key.episode,
                backdropUrl: backdrop,
                libraryEntry: local
            )
        }

        let startIdx = items.firstIndex {
            $0.season == startingSeason && $0.episode == startingEpisode
        } ?? 0
        return (items, startIdx)
    }

    /// The chapter tag ("Intro", "Recap", "Credits") from the same classifiers as the skip prompts.
    static func chapterTag(_ title: String) -> String? {
        switch classifyIntroChapter(title) {
        case .intro: return "Intro"
        case .recap: return "Recap"
        default: return isCreditsChapter(title) ? "Credits" : nil
        }
    }

    // MARK: - Title Normalization Helpers

    private static func normalizedTokens(_ title: String) -> (tokens: [String], phrase: String) {
        let lower = title.lowercased()
        let tokens = lower
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        return (tokens, tokens.joined(separator: " "))
    }

    private static func classifyIntroChapter(_ title: String) -> TvSkipPromptKind? {
        let (tokens, phrase) = normalizedTokens(title)
        guard !tokens.isEmpty else { return nil }
        if tokens.contains("recap") || phrase.contains("previously on") {
            return .recap
        }
        if tokens.contains("intro")
            || tokens.contains("opening")
            || phrase.contains("opening credits")
            || phrase.contains("opening theme")
            || phrase.contains("theme song")
            || phrase.contains("title sequence")
            || phrase == "op"
            || phrase == "op1"
            || phrase == "op 1"
        {
            return .intro
        }
        return nil
    }

    private static func isCreditsChapter(_ title: String) -> Bool {
        let (tokens, phrase) = normalizedTokens(title)
        guard !tokens.isEmpty else { return false }
        return tokens.contains("credits")
            || phrase.contains("end credits")
            || phrase.contains("closing credits")
            || tokens.contains("outro")
            || tokens.contains("ending")
            || tokens.contains("closing")
            || tokens.contains("epilogue")
            || phrase.contains("next episode")
            || tokens.contains("preview")
            || phrase == "ed"
            || phrase == "ed1"
            || phrase == "ed 1"
    }
}

/// The furthest position reached in one title, kept apart from the resume point.
struct TvFurthestPosition: Codable, Equatable {
    var ms: Int64
    var updatedAt: Int64
}

/// Chapter navigation for the segmented seek bar, the D-pad chapter rail, and the chapter-snap scrub.
/// Chapters come from `TvPlaybackContinuity.normalizeChapters`: sorted, with ends filled where known.
enum TvChapterNav {
    enum NowMode: Equatable { case now, upNext, ended }

    static let snapBackGraceMs: Double = 3_000
    static let maxFurthestPositions = 400

    static func endMs(_ chapter: TvPlayerChapter, durationMs: Double) -> Double {
        if let end = chapter.endMs { return end }
        return durationMs > chapter.startMs ? durationMs : chapter.startMs
    }

    /// Seek bar segments as fractions of the whole, uncovered time included (chapter -1); one chapter needs no gaps.
    static func segments(_ chapters: [TvPlayerChapter], durationMs: Double) -> [(from: Double, to: Double, chapter: Int)] {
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

    /// Index of the chapter with start <= position < end, or -1 in uncovered time. An open end runs to the
    /// next start; the last chapter keeps its final instant.
    static func currentIndex(_ chapters: [TvPlayerChapter], positionMs: Double) -> Int {
        for (i, ch) in chapters.enumerated() {
            if ch.startMs > positionMs { break }
            let isLast = i == chapters.count - 1
            let end = ch.endMs ?? (isLast ? .infinity : chapters[i + 1].startMs)
            if positionMs < end || (isLast && positionMs == end) { return i }
        }
        return -1
    }

    /// The chapter a Now card names: the live one, else the next to start, else the last (ended).
    static func shownIndex(_ chapters: [TvPlayerChapter], positionMs: Double) -> Int {
        let live = currentIndex(chapters, positionMs: positionMs)
        if live >= 0 { return live }
        return chapters.firstIndex(where: { $0.startMs > positionMs }) ?? (chapters.count - 1)
    }

    static func nowMode(_ chapters: [TvPlayerChapter], positionMs: Double) -> NowMode {
        if currentIndex(chapters, positionMs: positionMs) >= 0 { return .now }
        return chapters.contains(where: { $0.startMs > positionMs }) ? .upNext : .ended
    }

    /// Watched means the furthest position ever reached (never the resume point) is at the chapter end.
    static func isWatched(_ chapter: TvPlayerChapter, furthestMs: Double, durationMs: Double) -> Bool {
        let end = endMs(chapter, durationMs: durationMs)
        return end > chapter.startMs && furthestMs >= end
    }

    /// Next and previous chapter starts for a snap scrub. A press just after a start goes back one more.
    static func snapTarget(_ chapters: [TvPlayerChapter], fromMs: Double, forward: Bool) -> Double? {
        guard !chapters.isEmpty else { return nil }
        if forward { return chapters.first(where: { $0.startMs > fromMs })?.startMs }
        guard let idx = chapters.lastIndex(where: { $0.startMs <= fromMs }) else { return nil }
        if fromMs - chapters[idx].startMs > snapBackGraceMs { return chapters[idx].startMs }
        if idx > 0 { return chapters[idx - 1].startMs }
        return chapters[0].startMs < fromMs ? chapters[0].startMs : nil
    }

    /// Raises the furthest position for `key`; it never goes down. The newest `cap` keys stay.
    static func recordFurthest(
        _ store: [String: TvFurthestPosition],
        key: String,
        positionMs: Int64,
        now: Int64,
        cap: Int = maxFurthestPositions
    ) -> [String: TvFurthestPosition] {
        guard !key.isEmpty, positionMs > 0 else { return store }
        if let prev = store[key], prev.ms >= positionMs { return store }
        var next = store
        next[key] = TvFurthestPosition(ms: positionMs, updatedAt: now)
        if next.count > cap {
            let drop = next.sorted { $0.value.updatedAt < $1.value.updatedAt }.prefix(next.count - cap).map(\.key)
            for k in drop { next.removeValue(forKey: k) }
        }
        return next
    }

    enum Move: Equatable { case up, down, left, right }
    enum ScrubBarAction: Equatable { case step(forward: Bool), openRail, focusEngine }

    /// A move on the focused HUD seek bar. The bar sits under the transport buttons, so Up leaves it through
    /// the focus engine and Down, with nothing below, opens the chapter rail its hint advertises.
    static func scrubBarAction(_ move: Move, hasChapters: Bool) -> ScrubBarAction {
        switch move {
        case .left: return .step(forward: false)
        case .right: return .step(forward: true)
        case .down: return hasChapters ? .openRail : .focusEngine
        case .up: return .focusEngine
        }
    }

    /// A scrub press on the HUD seek bar. A single press snaps to the next or previous chapter start (the
    /// start, or 0, when there is none further back); presses in quick succession (a hold) step finely.
    static func scrubTarget(
        _ chapters: [TvPlayerChapter],
        fromMs: Double,
        forward: Bool,
        held: Bool,
        stepMs: Double,
        durationMs: Double
    ) -> Double {
        if held { return min(max(0, fromMs + (forward ? stepMs : -stepMs)), durationMs) }
        return snapTarget(chapters, fromMs: fromMs, forward: forward) ?? (forward ? fromMs : 0)
    }

    /// The chapter a scrub preview shows large, with its neighbours (nil at either end) on each side.
    static func previewIndices(_ chapters: [TvPlayerChapter], targetMs: Double) -> (prev: Int?, current: Int, next: Int?)? {
        let idx = shownIndex(chapters, positionMs: targetMs)
        guard chapters.indices.contains(idx) else { return nil }
        return (prev: idx > 0 ? idx - 1 : nil, current: idx, next: idx + 1 < chapters.count ? idx + 1 : nil)
    }
}

/// One frame for a chapter tile; a tile with no frame shows its fallback (the chapter number on a tint).
struct TvChapterFrame {
    let image: CGImage
}

/// Where chapter tiles get their frames. The rail and the scrub preview read only this seam, so a storyboard
/// or a decoded frame can answer later without view changes.
protocol TvChapterFrameSource {
    func frame(for chapter: TvPlayerChapter, durationMs: Double) -> TvChapterFrame?
}

/// tvOS has no YouTube playback path yet, so every tile falls back.
struct TvFallbackFrameSource: TvChapterFrameSource {
    func frame(for chapter: TvPlayerChapter, durationMs: Double) -> TvChapterFrame? { nil }
}
