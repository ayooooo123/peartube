import CryptoKit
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

        // Bounds rule shared with Android and web: one chapter per start, starts inside the video, a stored
        // end is kept but capped at the next start and the duration, and an empty span is dropped.
        let validDuration = (durationMs.isFinite && durationMs > 0) ? durationMs : 0
        var seen = Set<Double>()
        let starts = sorted.filter { ch in
            guard validDuration == 0 || ch.startMs < validDuration else { return false }
            return seen.insert(ch.startMs).inserted
        }
        var resolved: [PlayerChapter] = []
        resolved.reserveCapacity(starts.count)

        for idx in starts.indices {
            let current = starts[idx]
            var limit: Double? = (idx + 1 < starts.count) ? starts[idx + 1].startMs : nil
            if validDuration > 0 { limit = min(limit ?? validDuration, validDuration) }
            var endMs = current.endMs.flatMap { ($0.isFinite && $0 > current.startMs) ? $0 : nil }
            if let stored = endMs, let limit { endMs = min(stored, limit) } else if endMs == nil { endMs = limit }
            if let end = endMs, end <= current.startMs { continue }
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
        guard positionMs >= 0 && positionMs < 95_000 else { return nil }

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

/// One storyboard cell: the sheet path, its grid cell, and the pixel crop inside the sheet.
struct ChapterFrame: Equatable {
    let url: String
    let col: Int
    let row: Int
    let cols: Int
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

/// Where a chapter tile gets its picture. Storyboard sprites answer today; a relay chapter sheet or a
/// one-frame decode plugs in here later. Nil means the tile shows its fallback (the chapter number).
protocol ChapterFrameSource {
    func frameFor(_ chapter: PlayerChapter, durationMs: Double) -> ChapterFrame?
}

struct StoryboardFrameSource: ChapterFrameSource {
    let storyboard: DiscoverStoryboard?
    func frameFor(_ chapter: PlayerChapter, durationMs: Double) -> ChapterFrame? {
        ChapterNav.storyboardFrame(storyboard, timeMs: ChapterNav.frameTimeMs(chapter, durationMs: durationMs))
    }
}

/// The furthest position reached in one title, kept apart from the resume point.
struct FurthestPosition: Codable, Equatable {
    var ms: Double
    var updatedAt: Double
}

/// Furthest positions at rest while a vault is set up. The records never sync, so the account store has no place
/// for them; instead they live in one local file sealed with ChaCha20-Poly1305 under a key that HKDF derives from
/// the vault master key. The app holds that key only between a biometric unlock and the next lock.
enum SealedFurthest {
    static let fileName = "furthest-positions.sealed"

    static func key(vmkHex: String) -> SymmetricKey? {
        let hex = Array(vmkHex.utf8)
        guard hex.count == 64 else { return nil }
        var bytes = [UInt8]()
        bytes.reserveCapacity(32)
        var i = 0
        while i < 64 {
            guard let byte = UInt8(String(decoding: hex[i..<i + 2], as: UTF8.self), radix: 16) else { return nil }
            bytes.append(byte)
            i += 2
        }
        return HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: bytes),
            info: Data("peartube furthest-positions v1".utf8),
            outputByteCount: 32
        )
    }

    static func seal<T: Encodable>(_ store: T, key: SymmetricKey) throws -> Data {
        try ChaChaPoly.seal(JSONEncoder().encode(store), using: key).combined
    }

    /// Nil when the file is damaged or was sealed under another vault key.
    static func open(_ data: Data, key: SymmetricKey) -> [String: FurthestPosition]? {
        open([String: FurthestPosition].self, data, key: key)
    }

    static func open<T: Decodable>(_ type: T.Type, _ data: Data, key: SymmetricKey) -> T? {
        guard let box = try? ChaChaPoly.SealedBox(combined: data),
              let plain = try? ChaChaPoly.open(box, using: key) else { return nil }
        return try? JSONDecoder().decode(type, from: plain)
    }

    /// Folds [other] into [store]; per key the further position wins.
    static func merge(_ store: [String: FurthestPosition], _ other: [String: FurthestPosition]) -> [String: FurthestPosition] {
        var out = store
        for (k, record) in other {
            out = ChapterNav.recordFurthest(out, key: k, positionMs: record.ms, now: record.updatedAt)
        }
        return out
    }

    /// The plaintext-to-sealed step of the vault migration. `sealed` is true only when the merged map was sealed and
    /// written; only then may the caller delete the plaintext file. No key yet, or a failed write, keeps it for a retry.
    static func migrate(
        _ memory: [String: FurthestPosition],
        plaintext: [String: FurthestPosition],
        key: SymmetricKey?,
        write: (Data) throws -> Void
    ) -> (store: [String: FurthestPosition], sealed: Bool) {
        let store = merge(memory, plaintext)
        guard let key, let data = try? seal(store, key: key) else { return (store, false) }
        do {
            try write(data)
            return (store, true)
        } catch {
            return (store, false)
        }
    }
}

/// Chapter navigation logic for the seek bar, Now card, filmstrip, and See all sheet.
/// Chapters come from `PlaybackContinuity.normalizeChapters`: sorted, with ends filled where known.
enum ChapterNav {
    enum NowMode: Equatable { case now, upNext, ended }

    static let maxFurthestPositions = 400

    static func endMs(_ chapter: PlayerChapter, durationMs: Double) -> Double {
        if let end = chapter.endMs { return end }
        return durationMs > chapter.startMs ? durationMs : chapter.startMs
    }

    /// Seek bar segments as fractions of the whole, uncovered time included (chapter -1); one chapter needs no gaps.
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

    /// Index of the chapter with start <= position < end, or -1 in uncovered time. An open end runs to the
    /// next start; the last chapter keeps its final instant.
    static func currentIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int {
        for (i, ch) in chapters.enumerated() {
            if ch.startMs > positionMs { break }
            let isLast = i == chapters.count - 1
            let end = ch.endMs ?? (isLast ? .infinity : chapters[i + 1].startMs)
            if positionMs < end || (isLast && positionMs == end) { return i }
        }
        return -1
    }

    /// The chapter a Now card names: the live one, else the next to start, else the last (ended).
    static func shownIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int {
        let live = currentIndex(chapters, positionMs: positionMs)
        if live >= 0 { return live }
        return chapters.firstIndex(where: { $0.startMs > positionMs }) ?? (chapters.count - 1)
    }

    static func nowMode(_ chapters: [PlayerChapter], positionMs: Double) -> NowMode {
        if currentIndex(chapters, positionMs: positionMs) >= 0 { return .now }
        return chapters.contains(where: { $0.startMs > positionMs }) ? .upNext : .ended
    }

    /// Watched means the furthest position ever reached (never the resume point) is at the chapter end.
    static func isWatched(_ chapter: PlayerChapter, furthestMs: Double, durationMs: Double) -> Bool {
        let end = endMs(chapter, durationMs: durationMs)
        return end > chapter.startMs && furthestMs >= end
    }

    /// A frame a little into the chapter skips the fade at its first second.
    static func frameTimeMs(_ chapter: PlayerChapter, durationMs: Double) -> Double {
        let len = max(0, endMs(chapter, durationMs: durationMs) - chapter.startMs)
        return chapter.startMs + min(5_000, len / 4)
    }

    static func storyboardFrame(_ storyboard: DiscoverStoryboard?, timeMs: Double) -> ChapterFrame? {
        guard let sb = storyboard, sb.intervalMs > 0, sb.count > 0, sb.cols > 0, sb.rows > 0 else { return nil }
        let per = sb.cols * sb.rows
        let idx = min(sb.count - 1, max(0, Int((timeMs / sb.intervalMs).rounded(.down))))
        let sheet = idx / per
        guard sheet < sb.sheets.count, !sb.sheets[sheet].isEmpty else { return nil }
        let cell = idx % per
        let col = cell % sb.cols
        let row = cell / sb.cols
        return ChapterFrame(url: sb.sheets[sheet], col: col, row: row, cols: sb.cols, x: col * sb.width, y: row * sb.height, width: sb.width, height: sb.height)
    }

    /// Next and previous chapter starts for a snap scrub. A press just after a start goes back one more.
    static func snapTarget(_ chapters: [PlayerChapter], fromMs: Double, forward: Bool) -> Double? {
        guard !chapters.isEmpty else { return nil }
        if forward { return chapters.first(where: { $0.startMs > fromMs })?.startMs }
        guard let idx = chapters.lastIndex(where: { $0.startMs <= fromMs }) else { return nil }
        if fromMs - chapters[idx].startMs > 3_000 { return chapters[idx].startMs }
        if idx > 0 { return chapters[idx - 1].startMs }
        return chapters[0].startMs < fromMs ? chapters[0].startMs : nil
    }

    /// Raises the furthest position for `key`; it never goes down. The newest `cap` keys stay.
    static func recordFurthest(
        _ store: [String: FurthestPosition],
        key: String,
        positionMs: Double,
        now: Double,
        cap: Int = maxFurthestPositions
    ) -> [String: FurthestPosition] {
        guard !key.isEmpty, positionMs > 0 else { return store }
        if let prev = store[key], prev.ms >= positionMs { return store }
        var next = store
        next[key] = FurthestPosition(ms: positionMs, updatedAt: now)
        if next.count > cap {
            let drop = next.sorted { $0.value.updatedAt < $1.value.updatedAt }.prefix(next.count - cap).map(\.key)
            for k in drop { next.removeValue(forKey: k) }
        }
        return next
    }
}
