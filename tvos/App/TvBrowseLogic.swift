import Foundation

// MARK: - Cards

extension TvPosterRowItem {
    private static func meta(_ parts: String?...) -> String {
        parts.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "  ·  ")
    }

    init(catalog item: TvCatalogItem, watched: Set<String>, relayUrl: String?) {
        let runtime = TvClockLogic.parseRuntimeMs(item.runtime).map(TvClockLogic.formatDurationShort)
        self.init(
            id: item.id,
            title: item.title,
            meta: Self.meta(item.year.map(String.init), runtime),
            posterUrl: TvArtworkURL.posterURL(rawUrl: item.poster, imdbOrId: item.imdbId, relayUrl: relayUrl),
            wideUrl: TvArtworkURL.backdropURL(rawUrl: item.backdrop, imdbOrId: item.imdbId, relayUrl: relayUrl)
        )
        if watched.contains(TvRecentWatchLogic.normalizeImdbId(item.imdbId)) {
            mark = .watched
        } else if item.savedLocally || item.libraryCopies > 0 {
            mark = .saved
        }
    }

    /// `agoNowMs` adds when the title was watched, for the history screens.
    init(recent item: TvRecentWatchItem, relayUrl: String?, agoNowMs: Int64? = nil) {
        let resumable = TvRecentWatchLogic.isResumable(positionMs: item.positionMs, durationMs: item.durationMs)
        let left = resumable ? item.remainingMs.map { "\(TvClockLogic.formatDurationShort($0)) left" } : nil
        let ago = agoNowMs.map { TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: item.watchedAtMs, nowMs: $0) }
        let thumbnail = TvArtworkURL.resolveLoopbackURL(item.thumbnailUrl, relayUrl: relayUrl)
        self.init(
            id: item.id,
            title: TvRecentWatchLogic.stripEpisodeSuffix(item.title),
            meta: Self.meta(item.year.map(String.init), left, ago),
            posterUrl: TvArtworkURL.posterURL(rawUrl: nil, imdbOrId: item.imdbId, relayUrl: relayUrl),
            wideUrl: thumbnail.isEmpty
                ? TvArtworkURL.backdropURL(rawUrl: item.backdropUrl, imdbOrId: item.imdbId, relayUrl: relayUrl)
                : thumbnail,
            badge: TvBrowseLogic.episodeBadge(season: item.season, episode: item.episode),
            mark: TvBrowseLogic.isFinished(item) ? .watched : nil,
            progress: resumable ? item.progressFraction : 0
        )
    }

    init(library card: TvLibraryCard, watched: Set<String>, relayUrl: String?) {
        let item = card.catalogItem
        self.init(
            id: card.id,
            title: item.title,
            posterUrl: TvArtworkURL.posterURL(rawUrl: nil, imdbOrId: item.imdbId, relayUrl: relayUrl),
            wideUrl: TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: item.imdbId, relayUrl: relayUrl)
        )
        switch card {
        case .file:
            meta = item.year.map(String.init) ?? ""
        case let .show(show):
            meta = show.entries.count == 1 ? "1 episode" : "\(show.entries.count) episodes"
        }
        if watched.contains(item.imdbId) { mark = .watched }
    }

    init(album: TvLibraryCollection, relayUrl: String?) {
        self.init(
            id: album.id,
            title: album.title,
            meta: album.artist.isEmpty ? "Various artists" : album.artist,
            posterUrl: TvArtworkURL.resolveLoopbackURL(album.artUrl, relayUrl: relayUrl)
        )
    }
}

// MARK: - Library

/// Library files that belong together: the tracks of an album or the episodes of a show.
struct TvLibraryCollection: Identifiable, Hashable {
    enum Kind: String { case album, show }

    let id: String
    let kind: Kind
    let title: String
    /// Empty when the files do not agree on one artist.
    var artist: String = ""
    var year: String = ""
    var imdbId: String = ""
    var artUrl: String = ""
    var entries: [TvLibraryEntry]
}

/// One card on Watch: a film, a clip or a whole show.
enum TvLibraryCard: Identifiable, Hashable {
    case file(TvLibraryEntry)
    case show(TvLibraryCollection)

    var id: String {
        switch self {
        case let .file(entry): return "file:\(entry.key)"
        case let .show(show): return show.id
        }
    }

    /// What the title screen needs. `imdbId` is empty when no catalogue knows the title.
    var catalogItem: TvCatalogItem {
        switch self {
        case let .file(entry):
            let imdbId = TvArtworkURL.extractImdbId(entry.mediaId) ?? ""
            return TvCatalogItem(id: entry.key, imdbId: imdbId, type: "movie", title: entry.title, year: Int(entry.year))
        case let .show(show):
            return TvCatalogItem(id: show.id, imdbId: show.imdbId, type: "series", title: show.title, year: Int(show.year))
        }
    }
}

enum TvBrowseLogic {
    /// Titles that can resume come first; each title is in one row only.
    static func homeHistory(_ items: [TvRecentWatchItem]) -> (resume: [TvRecentWatchItem], recent: [TvRecentWatchItem]) {
        var resume: [TvRecentWatchItem] = []
        var recent: [TvRecentWatchItem] = []
        for item in items {
            if TvRecentWatchLogic.isResumable(positionMs: item.positionMs, durationMs: item.durationMs) {
                resume.append(item)
            } else {
                recent.append(item)
            }
        }
        return (resume, recent)
    }

    static func movies(_ entries: [TvLibraryEntry]) -> [TvLibraryEntry] {
        entries.filter { !$0.isAudio && !$0.isSeries && TvArtworkURL.extractImdbId($0.mediaId) != nil }
    }

    /// Videos that no catalogue knows, such as home videos and saved web videos.
    static func clips(_ entries: [TvLibraryEntry]) -> [TvLibraryEntry] {
        entries.filter { !$0.isAudio && !$0.isSeries && TvArtworkURL.extractImdbId($0.mediaId) == nil }
    }

    /// Episodes of one show become one collection, in season and episode order.
    static func shows(_ entries: [TvLibraryEntry]) -> [TvLibraryCollection] {
        grouped(entries.filter { !$0.isAudio && $0.isSeries }) { entry in
            let title = TvRecentWatchLogic.stripEpisodeSuffix(entry.title)
            let imdbId = TvArtworkURL.extractImdbId(entry.mediaId) ?? ""
            return TvLibraryCollection(
                id: "show:\(imdbId.isEmpty ? title.lowercased() : imdbId)",
                kind: .show,
                title: title,
                year: entry.year,
                imdbId: imdbId,
                entries: [entry]
            )
        }.map { show in
            var show = show
            show.entries.sort { ($0.season ?? 0, $0.episode ?? 0) < ($1.season ?? 0, $1.episode ?? 0) }
            return show
        }
    }

    /// Tracks of one album become one collection, in the order the relay sends them.
    static func albums(_ entries: [TvLibraryEntry]) -> [TvLibraryCollection] {
        grouped(entries.filter(\.isAudio)) { entry in
            TvLibraryCollection(
                id: "album:\(entry.album.lowercased())|\(entry.year)",
                kind: .album,
                title: entry.album,
                artist: entry.artist,
                year: entry.year,
                artUrl: entry.artUrl,
                entries: [entry]
            )
        }
    }

    /// Everything on Home's library row, in the order the relay sends it.
    static func libraryCards(_ entries: [TvLibraryEntry]) -> [TvLibraryCard] {
        var showByKey: [String: TvLibraryCollection] = [:]
        for show in shows(entries) {
            for entry in show.entries { showByKey[entry.key] = show }
        }
        var seen = Set<String>()
        return entries.filter { !$0.isAudio }.compactMap { entry in
            let card = showByKey[entry.key].map(TvLibraryCard.show) ?? .file(entry)
            return seen.insert(card.id).inserted ? card : nil
        }
    }

    static func collection(id: String, in entries: [TvLibraryEntry]) -> TvLibraryCollection? {
        (id.hasPrefix("album:") ? albums(entries) : shows(entries)).first { $0.id == id }
    }

    /// Films watched to the end. A finished episode does not mark its show.
    static func watchedMovieIds(_ items: [TvRecentWatchItem]) -> Set<String> {
        Set(items.filter { $0.mediaType == "movie" && !$0.imdbId.isEmpty && isFinished($0) }
            .map { TvRecentWatchLogic.normalizeImdbId($0.imdbId) })
    }

    static func isFinished(_ item: TvRecentWatchItem) -> Bool {
        item.durationMs > 0 && item.positionMs > 0
            && !TvRecentWatchLogic.isResumable(positionMs: item.positionMs, durationMs: item.durationMs)
            && item.progressFraction >= 0.9
    }

    static func episodeBadge(season: Int?, episode: Int?) -> String {
        guard let season, let episode else { return "" }
        return "S\(season) E\(episode)"
    }

    private static func grouped(
        _ entries: [TvLibraryEntry],
        by make: (TvLibraryEntry) -> TvLibraryCollection
    ) -> [TvLibraryCollection] {
        var order: [String: Int] = [:]
        var groups: [TvLibraryCollection] = []
        for entry in entries {
            let new = make(entry)
            guard let index = order[new.id] else {
                order[new.id] = groups.count
                groups.append(new)
                continue
            }
            groups[index].entries.append(entry)
            if groups[index].artUrl.isEmpty { groups[index].artUrl = new.artUrl }
            if groups[index].artist.caseInsensitiveCompare(new.artist) != .orderedSame { groups[index].artist = "" }
        }
        return groups
    }
}
