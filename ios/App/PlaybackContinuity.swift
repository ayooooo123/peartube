import os
import CryptoKit
import Foundation

enum PlaybackContinuity: SharedPlaybackContinuityAPI {
    static let skipIntroFallback: (minMs: Double, maxMs: Double, maxInclusive: Bool) = (0, 95_000, false)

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
        var blocked = Set(watchedUrls.lazy.map(canonicalDiscoverUrl))
        blocked.formUnion(existingQueueUrls.lazy.map(canonicalDiscoverUrl))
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

enum ChapterNav: SharedChapterNavAPI {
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

extension CatalogEpisode: NumberedEpisode {}

struct VideoQueueItem: Identifiable, Hashable {
    var queueUID: UUID = UUID()
    var entry: MediaEntry?
    var id: String
    var imdbId: String?
    var mediaType: String
    var title: String
    var subtitle: String
    var year: Int?
    var season: Int?
    var episode: Int?
    var posterUrl: String?
    /// Clean show/movie title sent to external search/prewarm endpoints (without episode suffix).
    var searchTitle: String?
    var discoverUrl: String? = nil
    var discoverSource: String? = nil
    var discoverCreator: String? = nil
    var discoverThumbnail: String? = nil

    var isExternal: Bool { entry == nil }
    var isDiscoverVideo: Bool {
        guard let url = discoverUrl else { return false }
        return !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var requestTitle: String {
        if let searchTitle, !searchTitle.isEmpty { return searchTitle }
        return title
    }

    static func fromEntry(
        _ entry: MediaEntry,
        title: String? = nil,
        subtitle: String? = nil,
        posterUrl: String? = nil
    ) -> VideoQueueItem {
        let canonical = entry.mediaID.isEmpty ? entry.key : entry.mediaID
        let matched = CatalogText.matchIMDb(entry.mediaID)
        let displayTitle: String = {
            if let title, !title.isEmpty { return title }
            if let ep = entry.episode, !entry.baseTitle.isEmpty {
                return entry.baseTitle.localizedCaseInsensitiveContains(ep) ? entry.baseTitle : "\(entry.baseTitle) · \(ep)"
            }
            return entry.title.isEmpty ? canonical : entry.title
        }()
        let displaySubtitle: String = {
            if let subtitle, !subtitle.isEmpty { return subtitle }
            var parts: [String] = []
            if let ep = entry.episode, !displayTitle.localizedCaseInsensitiveContains(ep) {
                parts.append(ep)
            } else if let year = entry.year, !year.isEmpty {
                parts.append(year)
            }
            parts.append(whereLabel(for: entry))
            return parts.joined(separator: " · ")
        }()
        return VideoQueueItem(
            entry: entry,
            id: canonical,
            imdbId: matched?.imdb,
            mediaType: (entry.seasonNumber != nil || matched?.season != nil) ? "series" : "movie",
            title: displayTitle,
            subtitle: displaySubtitle,
            year: entry.year.flatMap(Int.init),
            season: entry.seasonNumber ?? matched?.season,
            episode: entry.episodeNumber ?? matched?.episode,
            posterUrl: posterUrl,
            searchTitle: entry.baseTitle.isEmpty ? entry.title : entry.baseTitle
        )
    }

    static func fromCatalogEpisode(detail: CatalogTitleDetail, episode ep: CatalogEpisode) -> VideoQueueItem {
        let displayTitle = ep.title.isEmpty
            ? "\(detail.title) · \(ep.code)"
            : "\(detail.title) · \(ep.code) — \(ep.title)"
        return VideoQueueItem(
            entry: nil,
            id: ep.id,
            imdbId: detail.imdbId,
            mediaType: "series",
            title: displayTitle,
            subtitle: ep.code,
            year: detail.year,
            season: ep.season,
            episode: ep.episode,
            posterUrl: detail.poster.isEmpty ? nil : detail.poster,
            searchTitle: detail.title
        )
    }

    static func fromCatalogMovie(detail: CatalogTitleDetail) -> VideoQueueItem {
        VideoQueueItem(
            entry: nil,
            id: detail.id,
            imdbId: detail.imdbId,
            mediaType: "movie",
            title: detail.title,
            subtitle: detail.year.map(String.init) ?? "Movie",
            year: detail.year,
            season: nil,
            episode: nil,
            posterUrl: detail.poster.isEmpty ? nil : detail.poster,
            searchTitle: detail.title
        )
    }

    static func fromCatalogItem(_ item: CatalogItem) -> VideoQueueItem {
        VideoQueueItem(
            entry: nil,
            id: item.id,
            imdbId: item.imdbId,
            mediaType: item.type,
            title: item.title,
            subtitle: item.year.map(String.init) ?? (item.isSeries ? "Series" : "Movie"),
            year: item.year,
            season: nil,
            episode: nil,
            posterUrl: item.poster.isEmpty ? nil : item.poster,
            searchTitle: item.title
        )
    }

    static func fromDiscoverVideo(
        id: String,
        url: String,
        source: String,
        title: String,
        creator: String,
        thumbnail: String
    ) -> VideoQueueItem {
        let cleanCreator = creator.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanSource = source.trimmingCharacters(in: .whitespacesAndNewlines)
        let subtitle = cleanCreator.isEmpty ? cleanSource.capitalized : cleanCreator
        return VideoQueueItem(
            entry: nil,
            id: id.isEmpty ? url : id,
            imdbId: nil,
            mediaType: "video",
            title: title.isEmpty ? url : title,
            subtitle: subtitle,
            year: nil,
            season: nil,
            episode: nil,
            posterUrl: thumbnail.isEmpty ? nil : thumbnail,
            searchTitle: title,
            discoverUrl: url,
            discoverSource: cleanSource.isEmpty ? "youtube" : cleanSource,
            discoverCreator: cleanCreator,
            discoverThumbnail: thumbnail.isEmpty ? nil : thumbnail
        )
    }

    static func fromDiscoverRelated(_ item: DiscoverRelatedItem) -> VideoQueueItem {
        fromDiscoverVideo(
            id: item.id,
            url: item.url,
            source: item.source,
            title: item.title,
            creator: item.creatorName,
            thumbnail: item.thumbnail
        )
    }
}

extension AppModel {
    func showQueueItems(for tile: LibraryTile, preferring selected: MediaEntry? = nil) -> [VideoQueueItem] {
        var byEpisode: [String: TileItem] = [:]
        for item in tile.items where item.entry.playable {
            let epKey = item.entry.mediaID.isEmpty ? item.entry.key : item.entry.mediaID
            if item.entry.key == selected?.key || byEpisode[epKey] == nil {
                byEpisode[epKey] = item
            }
        }
        let ordered = PlaybackContinuity.orderedSeriesEpisodes(
            Array(byEpisode.values),
            startingSeason: selected?.seasonNumber,
            seasonOf: { $0.season ?? $0.entry.seasonNumber ?? 0 },
            episodeOf: { $0.episode ?? $0.entry.episodeNumber ?? 0 }
        )
        let poster = posterURL(imdb: tile.imdb)?.absoluteString
        return ordered.map { item in
            let code: String? = item.entry.episode ?? {
                guard let s = item.season, let e = item.episode else { return nil }
                return String(format: "S%02dE%02d", s, e)
            }()
            let displayTitle = code.map { "\(tile.title) · \($0)" } ?? item.entry.title
            let subParts = [
                item.entry.title != displayTitle ? item.entry.title : nil,
                whereLabel(for: item.entry)
            ].compactMap { $0 }
            return VideoQueueItem.fromEntry(
                item.entry,
                title: displayTitle,
                subtitle: subParts.joined(separator: " · "),
                posterUrl: poster
            )
        }
    }

    func buildLocalSeriesQueue(
        for entry: MediaEntry,
        season: Int,
        episode: Int
    ) -> (items: [VideoQueueItem], startIndex: Int, label: String) {
        if let tile = catalog.series.first(where: { $0.items.contains { $0.entry.key == entry.key } })
            ?? catalog.tile(forKey: entry.groupKey) {
            let items = showQueueItems(for: tile, preferring: entry)
            if !items.isEmpty {
                let idx = items.firstIndex {
                    $0.entry?.key == entry.key || (!entry.mediaID.isEmpty && $0.entry?.mediaID == entry.mediaID)
                } ?? 0
                return (items, idx, tile.title)
            }
        }
        let matchedImdb = CatalogText.matchIMDb(entry.mediaID)?.imdb
        let byEpisode = localEpisodes(
            imdb: matchedImdb, startingAt: EpisodeNumber(season: season, episode: episode), preferred: entry
        )
        let ordered = PlaybackContinuity.orderedSeriesEpisodes(
            Array(byEpisode.keys), startingSeason: season, seasonOf: \.season, episodeOf: \.episode
        )
        let label = entry.baseTitle.isEmpty ? entry.title : entry.baseTitle
        let items = ordered.compactMap { key in byEpisode[key].map { VideoQueueItem.fromEntry($0) } }
        let idx = items.firstIndex { $0.entry?.key == entry.key } ?? 0
        return (items, idx, label)
    }

    private func localEpisodes(imdb: String?, startingAt current: EpisodeNumber, preferred: MediaEntry?) -> [EpisodeNumber: MediaEntry] {
        var result: [EpisodeNumber: MediaEntry] = [:]
        for entry in entries where entry.playable {
            let match = CatalogText.matchIMDb(entry.mediaID)
            if let imdb {
                guard match?.imdb == imdb else { continue }
            } else if entry.groupKey != preferred?.groupKey {
                continue
            }
            guard let season = entry.seasonNumber ?? match?.season,
                  let episode = entry.episodeNumber ?? match?.episode,
                  current.season == 0 || season != 0 else { continue }
            let key = EpisodeNumber(season: season, episode: episode)
            if entry.key == preferred?.key || result[key] == nil { result[key] = entry }
        }
        if let preferred { result[current] = preferred }
        return result
    }

    func hydrateSeriesQueueIfNeeded(
        imdbId: String,
        title: String,
        year: Int?,
        currentSeason: Int,
        currentEpisode: Int,
        expectedEntryKey: String,
        preferredCurrentEntry: MediaEntry? = nil
    ) {
        let cleanImdb = RecentWatchLogic.normalizeImdbId(imdbId)
        guard cleanImdb.hasPrefix("tt"), !expectedEntryKey.isEmpty else { return }
        seriesQueueHydrationTask?.cancel()
        seriesQueueHydrationTask = Task { [weak self] in
            guard let self else { return }
            do {
                let detail = try await self.loadCatalogTitleDetail(imdbId: cleanImdb, type: "series")
                guard !Task.isCancelled else { return }
                guard self.player.entry?.key == expectedEntryKey else { return }
                guard !self.videoQueueShuffle else { return }

                let current = EpisodeNumber(season: currentSeason, episode: currentEpisode)
                let localByKey = self.localEpisodes(imdb: cleanImdb, startingAt: current, preferred: preferredCurrentEntry)
                let catalogByKey = EpisodeNumber.index(detail.episodes, includeSpecials: currentSeason == 0)
                let sortedKeys = current.queueKeys(local: localByKey, catalog: catalogByKey)
                guard sortedKeys.count > 1 else { return }

                let showTitle = detail.title.isEmpty ? title : detail.title
                let poster = detail.poster.isEmpty ? self.posterURL(imdb: cleanImdb)?.absoluteString : detail.poster
                let merged: [VideoQueueItem] = sortedKeys.map { key in
                    if let local = localByKey[key] {
                        let code = key.code
                        let epTitle = catalogByKey[key]?.title ?? ""
                        let displayTitle = epTitle.isEmpty ? "\(showTitle) · \(code)" : "\(showTitle) · \(code) — \(epTitle)"
                        return VideoQueueItem.fromEntry(local, title: displayTitle, subtitle: code, posterUrl: poster)
                    }
                    if let cat = catalogByKey[key] {
                        return VideoQueueItem.fromCatalogEpisode(detail: detail, episode: cat)
                    }
                    let code = key.code
                    return VideoQueueItem(
                        entry: nil,
                        id: String(format: "imdb:%@:s%02de%02d", cleanImdb, key.season, key.episode),
                        imdbId: cleanImdb,
                        mediaType: "series",
                        title: "\(showTitle) · \(code)",
                        subtitle: code,
                        year: detail.year ?? year,
                        season: key.season,
                        episode: key.episode,
                        posterUrl: poster,
                        searchTitle: showTitle
                    )
                }

                let newIndex = merged.firstIndex {
                    $0.season == currentSeason && $0.episode == currentEpisode
                } ?? 0
                self.videoQueue = merged
                self.videoQueueIndex = newIndex
                self.videoQueueLabel = showTitle
                self.prewarmNextQueuedVideo()
            } catch {
                if !Task.isCancelled { Self.log.debug("Series queue enrichment unavailable") }
            }
        }
    }
}
