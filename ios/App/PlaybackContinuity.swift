import Foundation

enum SkipPromptKind: Equatable {
    case intro
    case recap
    case creditsNextEpisode
    case upNextVideo
}

struct SkipPrompt: Equatable {
    let kind: SkipPromptKind
    let label: String
    let targetMs: Double?
    let actionIsNext: Bool
    let key: String
}

enum PlaybackContinuity {
    static let noticeAutoDismissNs: UInt64 = 4_500_000_000
    static let errorAutoDismissNs: UInt64 = 6_500_000_000

    private static let minChapterLengthMs: Double = 8_000
    private static let maxChapterLengthMs: Double = 240_000
    private static let introEndMarginMs: Double = 1_500

    static func normalizeChapters(
        containerChapters: [PlayerChapter],
        discoverChapters: [DiscoverVideoChapter] = [],
        durationMs: Double
    ) -> [PlayerChapter] {
        let source: [PlayerChapter]
        if !containerChapters.isEmpty {
            source = containerChapters
        } else {
            source = discoverChapters.enumerated().compactMap { idx, ch in
                guard ch.startSec.isFinite && ch.startSec >= 0 else { return nil }
                let startMs = ch.startSec * 1000.0
                let endMs = ch.endSec.flatMap { ($0.isFinite && $0 > ch.startSec) ? $0 * 1000.0 : nil }
                let trimmed = ch.title.trimmingCharacters(in: .whitespacesAndNewlines)
                let title = trimmed.isEmpty ? "Chapter \(idx + 1)" : trimmed
                return PlayerChapter(title: title, startMs: startMs, endMs: endMs)
            }
        }

        let sorted = source
            .filter { $0.startMs.isFinite && $0.startMs >= 0 }
            .sorted { a, b in
                if a.startMs != b.startMs { return a.startMs < b.startMs }
                return a.title < b.title
            }
        guard !sorted.isEmpty else { return [] }

        let validDuration = (durationMs.isFinite && durationMs > 0) ? durationMs : 0
        var resolved: [PlayerChapter] = []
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
            resolved.append(PlayerChapter(title: current.title, startMs: current.startMs, endMs: endMs))
        }
        return resolved
    }

    static func detectSkipIntroPrompt(
        positionMs: Double,
        durationMs: Double,
        chapters: [PlayerChapter],
        isEpisode: Bool
    ) -> SkipPrompt? {
        guard positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else {
            return nil
        }
        let normalized = normalizeChapters(containerChapters: chapters, durationMs: durationMs)
        let maxIntroStartMs = min(600_000.0, durationMs * 0.35)

        var matchedIntroChapters: [(chapter: PlayerChapter, kind: SkipPromptKind, endMs: Double)] = []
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
                return SkipPrompt(
                    kind: match.kind,
                    label: label,
                    targetMs: match.endMs,
                    actionIsNext: false,
                    key: "chapter:\(kindTag):\(Int64(match.chapter.startMs)):\(Int64(match.endMs))"
                )
            }
        }

        // Only use the timed fallback when the media has no intro/recap chapter markers.
        guard matchedIntroChapters.isEmpty else { return nil }
        guard isEpisode && durationMs >= 12 * 60_000 else { return nil }
        guard positionMs >= 5_000 && positionMs <= 150_000 else { return nil }

        let targetMs = min(positionMs + 85_000, durationMs - 30_000)
        guard targetMs > positionMs + 5_000 else { return nil }
        return SkipPrompt(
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
        chapters: [PlayerChapter],
        isEpisode: Bool,
        isExternalVideo: Bool,
        hasNext: Bool,
        nextTitle: String? = nil
    ) -> SkipPrompt? {
        guard hasNext else { return nil }
        guard positionMs.isFinite, positionMs >= 0, durationMs.isFinite, durationMs > 0 else {
            return nil
        }

        let normalized = normalizeChapters(containerChapters: chapters, durationMs: durationMs)
        let creditsStartFloor = durationMs * 0.65

        var matchedCreditsChapters: [PlayerChapter] = []
        for ch in normalized {
            guard ch.startMs >= creditsStartFloor else { continue }
            guard isCreditsChapter(ch.title) else { continue }
            matchedCreditsChapters.append(ch)
        }

        for ch in matchedCreditsChapters {
            let endMs = ch.endMs ?? durationMs
            if positionMs >= ch.startMs && positionMs < max(endMs, durationMs) {
                if isExternalVideo && !isEpisode {
                    return SkipPrompt(
                        kind: .upNextVideo,
                        label: "Up Next",
                        targetMs: nil,
                        actionIsNext: true,
                        key: "chapter:upNext:\(Int64(ch.startMs))"
                    )
                }
                return SkipPrompt(
                    kind: .creditsNextEpisode,
                    label: "Skip Credits · Next Episode",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "chapter:credits:\(Int64(ch.startMs))"
                )
            }
        }

        // Only fall back to time thresholds when no credits chapter exists in the final 35%.
        guard matchedCreditsChapters.isEmpty else { return nil }
        let remainingMs = durationMs - positionMs
        guard remainingMs > 0 else { return nil }

        if isEpisode {
            if durationMs >= 15 * 60_000 && positionMs >= 60_000 && remainingMs <= 60_000 {
                return SkipPrompt(
                    kind: .creditsNextEpisode,
                    label: "Next Episode",
                    targetMs: nil,
                    actionIsNext: true,
                    key: "fallback:nextEpisode"
                )
            }
            if durationMs >= 4 * 60_000 && durationMs < 15 * 60_000 && positionMs >= 30_000 && remainingMs <= 30_000 {
                return SkipPrompt(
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
                return SkipPrompt(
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

    // MARK: - Series Ordering & Related-Video Loop Prevention

    /// Orders episodes by `(season, episode)` and excludes Season 0 specials unless playback starts in Season 0
    /// (or the series only contains Season 0 items).
    static func orderedSeriesEpisodes<T>(
        _ items: [T],
        startingSeason: Int?,
        seasonOf: (T) -> Int,
        episodeOf: (T) -> Int
    ) -> [T] {
        let includeSpecials = startingSeason == 0 || items.allSatisfy { seasonOf($0) == 0 }
        let filtered = includeSpecials ? items : items.filter { seasonOf($0) > 0 }
        return filtered.sorted { a, b in
            let sa = seasonOf(a)
            let sb = seasonOf(b)
            if sa != sb { return sa < sb }
            return episodeOf(a) < episodeOf(b)
        }
    }

    static func canonicalDiscoverUrl(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let ytId = extractYoutubeVideoId(from: trimmed) {
            return "youtube:\(ytId)"
        }
        guard let comps = URLComponents(string: trimmed) else {
            return trimmed.lowercased()
        }
        let host = (comps.host ?? "").lowercased()
        let path = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        let query = (comps.percentEncodedQuery ?? "").lowercased()
        if query.isEmpty {
            return "\(host)/\(path)"
        }
        return "\(host)/\(path)?\(query)"
    }

    static func filterUnseenRelatedVideos(
        related: [DiscoverRelatedItem],
        watchedUrls: Set<String>,
        existingQueueUrls: [String] = [],
        limit: Int = 20
    ) -> [DiscoverRelatedItem] {
        var blocked = Set(watchedUrls.map(canonicalDiscoverUrl).filter { !$0.isEmpty })
        for url in existingQueueUrls {
            let key = canonicalDiscoverUrl(url)
            if !key.isEmpty { blocked.insert(key) }
        }
        var out: [DiscoverRelatedItem] = []
        out.reserveCapacity(min(limit, related.count))
        for item in related {
            guard !item.isLive else { continue }
            let trimmedUrl = item.url.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmedUrl.isEmpty else { continue }
            let key = canonicalDiscoverUrl(trimmedUrl)
            guard !key.isEmpty, blocked.insert(key).inserted else { continue }
            out.append(item)
            if out.count >= limit { break }
        }
        return out
    }

    // MARK: - Title Normalization Helpers

    private static func normalizedTokens(_ title: String) -> (tokens: [String], phrase: String) {
        let lower = title.lowercased()
        let tokens = lower
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        return (tokens, tokens.joined(separator: " "))
    }

    private static func classifyIntroChapter(_ title: String) -> SkipPromptKind? {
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

    private static func extractYoutubeVideoId(from raw: String) -> String? {
        guard let comps = URLComponents(string: raw) else { return nil }
        let host = (comps.host ?? "").lowercased()
        if host == "youtu.be" || host == "www.youtu.be" {
            let candidate = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return isYoutubeVideoId(candidate) ? candidate : nil
        }
        if host.contains("youtube.com") || host.contains("youtube-nocookie.com") {
            if let v = comps.queryItems?.first(where: { $0.name == "v" })?.value, isYoutubeVideoId(v) {
                return v
            }
            let parts = comps.path.split(separator: "/").map(String.init)
            if parts.count >= 2 && (parts[0] == "shorts" || parts[0] == "embed" || parts[0] == "live") {
                return isYoutubeVideoId(parts[1]) ? parts[1] : nil
            }
        }
        return nil
    }

    private static func isYoutubeVideoId(_ value: String) -> Bool {
        guard value.count == 11 else { return false }
        return value.allSatisfy { ch in
            ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == "_")
        }
    }
}
