import CryptoKit
import Foundation

enum PlaybackContinuity {
    static let noticeAutoDismissNs = SharedPlaybackContinuity.noticeAutoDismissNs
    static let errorAutoDismissNs = SharedPlaybackContinuity.errorAutoDismissNs

    static func normalizeChapters(
        containerChapters: [PlayerChapter],
        discoverChapters: [DiscoverVideoChapter] = [],
        durationMs: Double
    ) -> [PlayerChapter] {
        let source: [PlayerChapter] = !containerChapters.isEmpty ? containerChapters : discoverChapters.enumerated().compactMap { idx, ch in
            guard ch.startSec.isFinite && ch.startSec >= 0 else { return nil }
            let endMs = ch.endSec.flatMap { ($0.isFinite && $0 > ch.startSec) ? $0 * 1000.0 : nil }
            let trimmed = ch.title.trimmingCharacters(in: .whitespacesAndNewlines)
            return PlayerChapter(title: trimmed.isEmpty ? "Chapter \(idx + 1)" : trimmed, startMs: ch.startSec * 1000.0, endMs: endMs)
        }
        return SharedPlaybackContinuity.normalizeChapters(source, durationMs: durationMs)
    }

    static func detectSkipIntroPrompt(positionMs: Double, durationMs: Double, chapters: [PlayerChapter], isEpisode: Bool) -> SkipPrompt? {
        SharedPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: positionMs, durationMs: durationMs, chapters: chapters, isEpisode: isEpisode,
            fallbackMinMs: 0, fallbackMaxMs: 95_000, fallbackMaxInclusive: false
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

    static func orderedSeriesEpisodes<T>(_ items: [T], startingSeason: Int?, seasonOf: (T) -> Int, episodeOf: (T) -> Int) -> [T] {
        let includeSpecials = startingSeason == 0 || items.allSatisfy { seasonOf($0) == 0 }
        let filtered = includeSpecials ? items : items.filter { seasonOf($0) > 0 }
        return filtered.sorted { seasonOf($0) != seasonOf($1) ? seasonOf($0) < seasonOf($1) : episodeOf($0) < episodeOf($1) }
    }

    static func canonicalDiscoverUrl(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if let ytId = extractYoutubeVideoId(from: trimmed) { return "youtube:\(ytId)" }
        guard let comps = URLComponents(string: trimmed) else { return trimmed.lowercased() }
        let host = (comps.host ?? "").lowercased()
        let path = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/")).lowercased()
        let query = (comps.percentEncodedQuery ?? "").lowercased()
        return query.isEmpty ? "\(host)/\(path)" : "\(host)/\(path)?\(query)"
    }

    static func filterUnseenRelatedVideos(
        related: [DiscoverRelatedItem], watchedUrls: Set<String>, existingQueueUrls: [String] = [], limit: Int = 20
    ) -> [DiscoverRelatedItem] {
        var blocked = Set((Array(watchedUrls) + existingQueueUrls).map(canonicalDiscoverUrl).filter { !$0.isEmpty })
        var out: [DiscoverRelatedItem] = []
        out.reserveCapacity(min(limit, related.count))
        for item in related where !item.isLive {
            let trimmedUrl = item.url.trimmingCharacters(in: .whitespacesAndNewlines)
            let key = canonicalDiscoverUrl(trimmedUrl)
            guard !trimmedUrl.isEmpty, !key.isEmpty, blocked.insert(key).inserted else { continue }
            out.append(item)
            if out.count >= limit { break }
        }
        return out
    }

    static func chapterTag(_ title: String) -> String? { SharedPlaybackContinuity.chapterTag(title) }

    private static func extractYoutubeVideoId(from raw: String) -> String? {
        guard let comps = URLComponents(string: raw) else { return nil }
        let host = (comps.host ?? "").lowercased()
        if host == "youtu.be" || host == "www.youtu.be" {
            let candidate = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return isYoutubeVideoId(candidate) ? candidate : nil
        }
        if host.contains("youtube.com") || host.contains("youtube-nocookie.com") {
            if let v = comps.queryItems?.first(where: { $0.name == "v" })?.value, isYoutubeVideoId(v) { return v }
            let parts = comps.path.split(separator: "/").map(String.init)
            if parts.count >= 2 && ["shorts", "embed", "live"].contains(parts[0]) {
                return isYoutubeVideoId(parts[1]) ? parts[1] : nil
            }
        }
        return nil
    }

    private static func isYoutubeVideoId(_ value: String) -> Bool {
        value.count == 11 && value.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }
    }
}

struct ChapterFrame: Equatable {
    let url: String
    let col, row, cols, x, y, width, height: Int
}

protocol ChapterFrameSource {
    func frameFor(_ chapter: PlayerChapter, durationMs: Double) -> ChapterFrame?
}

struct StoryboardFrameSource: ChapterFrameSource {
    let storyboard: DiscoverStoryboard?
    func frameFor(_ chapter: PlayerChapter, durationMs: Double) -> ChapterFrame? {
        ChapterNav.storyboardFrame(storyboard, timeMs: ChapterNav.frameTimeMs(chapter, durationMs: durationMs))
    }
}

struct FurthestPosition: Codable, Equatable {
    var ms: Double
    var updatedAt: Double
}

/// Furthest positions at rest while a vault is set up: sealed locally with ChaCha20-Poly1305 under a key derived via HKDF from the vault master key.
enum SealedFurthest {
    static let fileName = "furthest-positions.sealed"

    static func key(vmkHex: String) -> SymmetricKey? {
        let hex = Array(vmkHex.utf8)
        guard hex.count == 64 else { return nil }
        var bytes = [UInt8]()
        bytes.reserveCapacity(32)
        for i in stride(from: 0, to: 64, by: 2) {
            guard let byte = UInt8(String(decoding: hex[i..<i + 2], as: UTF8.self), radix: 16) else { return nil }
            bytes.append(byte)
        }
        return HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: bytes),
            info: Data("peartube furthest-positions v1".utf8),
            outputByteCount: 32
        )
    }

    static func seal(_ store: [String: FurthestPosition], key: SymmetricKey) throws -> Data {
        try ChaChaPoly.seal(JSONEncoder().encode(store), using: key).combined
    }

    static func open(_ data: Data, key: SymmetricKey) -> [String: FurthestPosition]? {
        do {
            let plain = try ChaChaPoly.open(try ChaChaPoly.SealedBox(combined: data), using: key)
            return try JSONDecoder().decode([String: FurthestPosition].self, from: plain)
        } catch {
            return nil
        }
    }

    static func merge(_ store: [String: FurthestPosition], _ other: [String: FurthestPosition]) -> [String: FurthestPosition] {
        other.reduce(into: store) { out, pair in
            out = ChapterNav.recordFurthest(out, key: pair.key, positionMs: pair.value.ms, now: pair.value.updatedAt)
        }
    }

    /// Plaintext-to-sealed migration step: `sealed` is true only after seal+write succeed, guarding plaintext deletion.
    static func migrate(
        _ memory: [String: FurthestPosition], plaintext: [String: FurthestPosition],
        key: SymmetricKey?, write: (Data) throws -> Void
    ) -> (store: [String: FurthestPosition], sealed: Bool) {
        let store = merge(memory, plaintext)
        guard let key else { return (store, false) }
        do {
            try write(try seal(store, key: key))
            return (store, true)
        } catch {
            return (store, false)
        }
    }
}

enum ChapterNav {
    typealias NowMode = SharedChapterNav.NowMode
    static let maxFurthestPositions = SharedChapterNav.maxFurthestPositions

    static func endMs(_ chapter: PlayerChapter, durationMs: Double) -> Double { SharedChapterNav.endMs(chapter, durationMs: durationMs) }
    static func segments(_ chapters: [PlayerChapter], durationMs: Double) -> [(from: Double, to: Double, chapter: Int)] { SharedChapterNav.segments(chapters, durationMs: durationMs) }
    static func currentIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int { SharedChapterNav.currentIndex(chapters, positionMs: positionMs) }
    static func shownIndex(_ chapters: [PlayerChapter], positionMs: Double) -> Int { SharedChapterNav.shownIndex(chapters, positionMs: positionMs) }
    static func nowMode(_ chapters: [PlayerChapter], positionMs: Double) -> NowMode { SharedChapterNav.nowMode(chapters, positionMs: positionMs) }
    static func isWatched(_ chapter: PlayerChapter, furthestMs: Double, durationMs: Double) -> Bool { SharedChapterNav.isWatched(chapter, furthestMs: furthestMs, durationMs: durationMs) }
    static func snapTarget(_ chapters: [PlayerChapter], fromMs: Double, forward: Bool) -> Double? { SharedChapterNav.snapTarget(chapters, fromMs: fromMs, forward: forward) }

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
        let cell = idx % per, col = cell % sb.cols, row = cell / sb.cols
        return ChapterFrame(url: sb.sheets[sheet], col: col, row: row, cols: sb.cols, x: col * sb.width, y: row * sb.height, width: sb.width, height: sb.height)
    }

    static func recordFurthest(
        _ store: [String: FurthestPosition], key: String, positionMs: Double, now: Double, cap: Int = maxFurthestPositions
    ) -> [String: FurthestPosition] {
        SharedChapterNav.recordFurthest(store, key: key, positionMs: positionMs, zero: 0.0, cap: cap, msOf: \.ms, updatedAtOf: \.updatedAt) {
            FurthestPosition(ms: positionMs, updatedAt: now)
        }
    }
}
