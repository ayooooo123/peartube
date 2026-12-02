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

        let validDuration = (durationMs.isFinite && durationMs > 0) ? durationMs : 0
        var resolved: [TvPlayerChapter] = []
        resolved.reserveCapacity(sorted.count)

        for idx in sorted.indices {
            let current = sorted[idx]
            let nextStart: Double? = (idx + 1 < sorted.count) ? sorted[idx + 1].startMs : nil
            var endMs = current.endMs
            if let existingEnd = endMs, (!existingEnd.isFinite || existingEnd <= current.startMs) {
                endMs = nil
            }
            if endMs == nil {
                if let nextStart, nextStart > current.startMs {
                    endMs = nextStart
                } else if validDuration > current.startMs {
                    endMs = validDuration
                }
            }
            if validDuration > 0, let existingEnd = endMs, existingEnd > validDuration {
                endMs = validDuration
            }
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
