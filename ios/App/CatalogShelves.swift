import Foundation
import os

extension CatalogItem: CatalogItemLike {}

typealias CatalogShelf = MediaShelf<CatalogItem>
typealias CatalogShelfLogic = MediaShelfLogic<CatalogItem>

extension MediaShelf: Decodable where Item == CatalogItem {
    enum CodingKeys: String, CodingKey { case id, title, type, list, genre, seedImdb, items, hasMore, nextSkip }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedItems: [CatalogItem] = c.arr(.items)
        self.init(
            id: c.str(.id), title: c.str(.title), type: c.str(.type, "movie"),
            list: c.str(.list, "top"), genre: c.str(.genre), items: decodedItems,
            hasMore: c.bool(.hasMore, decodedItems.count >= 20),
            nextSkip: c.int(.nextSkip, decodedItems.count), seedImdb: c.str(.seedImdb)
        )
    }
}

struct CatalogShelvesResult: Decodable, Hashable {
    let note, error: String?
    let hasMoreShelves: Bool
    let shelves: [CatalogShelf]

    enum CodingKeys: String, CodingKey { case note, error, hasMoreShelves, shelves }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.note = c.optStr(.note); self.error = c.optStr(.error)
        self.hasMoreShelves = c.bool(.hasMoreShelves); self.shelves = c.arr(.shelves)
    }
}

extension LoopbackApi {
    func catalogShelves(
        surface: String = "home", seed: String = "", offset: Int = 0, limit: Int = 5,
        shelfId: String = "", skip: Int = 0, exclude: [String] = [], watched: [[String: Any]] = [],
        type: String = "", list: String = "", genre: String = "", title: String = "", seedImdb: String = ""
    ) async throws -> CatalogShelvesResult {
        var payload: [String: Any] = ["surface": surface, "offset": offset, "limit": limit, "skip": skip]
        for (k, v) in [("seed", seed), ("shelfId", shelfId), ("type", type), ("list", list), ("genre", genre), ("title", title), ("seedImdb", seedImdb)] where !v.isEmpty {
            payload[k] = v
        }
        if !exclude.isEmpty { payload["exclude"] = exclude }
        if !watched.isEmpty { payload["watched"] = watched }
        return try await postJSON("v1/catalog/shelves", body: payload, timeout: 25)
    }

    private static func queryItems(_ pairs: [(String, String?)]) -> [URLQueryItem] {
        pairs.compactMap { k, v in
            let clean = v?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return clean.isEmpty ? nil : URLQueryItem(name: k, value: clean)
        }
    }

    func browseCatalogSeeded(
        type: String = "movie", list: String = "top", genre: String? = nil, query: String? = nil,
        skip: Int = 0, seed: String = "", scope: String = ""
    ) async throws -> CatalogBrowseResult {
        try await getJSON("v1/catalog/browse", queryItems: Self.queryItems([
            ("type", type), ("list", list), ("genre", genre), ("q", query),
            ("skip", skip > 0 ? String(skip) : nil), ("seed", seed), ("scope", scope)
        ]), timeout: 20)
    }

    func similarCatalogRanked(
        imdbId: String, type: String? = nil, skip: Int = 0, limit: Int = 24,
        genres: [String] = [], title: String = "", year: Int? = nil, seed: String = ""
    ) async throws -> CatalogBrowseResult {
        let clean = imdbId == "fallback" ? "fallback" : SharedShelfLogic.normalizeImdbId(imdbId)
        let normType = type?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let items = Self.queryItems([
            ("type", normType.map { $0 == "series" ? "series" : "movie" }),
            ("skip", skip > 0 ? String(skip) : nil),
            ("limit", (limit > 0 && limit != 24) ? String(limit) : nil),
            ("genres", genres.isEmpty ? nil : genres.joined(separator: ",")),
            ("title", title), ("year", year.flatMap { $0 > 0 ? String($0) : nil }), ("seed", seed)
        ])
        return try await getJSON("v1/catalog/similar", queryItems: items, percentEncodedTail: percentEncodePathSegment(clean.isEmpty ? "fallback" : clean), timeout: 20)
    }
}

struct RecentWatchItem: Identifiable, Codable, Hashable, RecentWatchItemLike {
    var id, kind, title, subtitle, imdbId, mediaType: String
    var genres: [String]
    var entryKey, externalUrl, source, backdropUrl, thumbnailUrl: String
    var year, season, episode: Int?
    var positionMs, durationMs, watchedAtMs: Int64

    var isSeries: Bool { mediaType.lowercased() == "series" || (season != nil && episode != nil) }
    var isExternalVideo: Bool { kind == "external_video" || mediaType.lowercased() == "video" }
    var episodeTag: String? {
        guard let season, let episode, season > 0, episode > 0 else { return nil }
        return String(format: "S%02dE%02d", season, episode)
    }

    enum CodingKeys: String, CodingKey {
        case id, kind, title, subtitle, imdbId, mediaType, genres
        case entryKey, externalUrl, source, backdropUrl, thumbnailUrl
        case year, season, episode, positionMs, durationMs, watchedAtMs
    }

    init(
        id: String, kind: String = "catalog", title: String, subtitle: String = "", imdbId: String = "",
        mediaType: String = "movie", genres: [String] = [], entryKey: String = "", externalUrl: String = "",
        source: String = "", backdropUrl: String = "", thumbnailUrl: String = "",
        year: Int? = nil, season: Int? = nil, episode: Int? = nil,
        positionMs: Int64 = 0, durationMs: Int64 = 0, watchedAtMs: Int64 = 0
    ) {
        self.id = id; self.kind = kind; self.title = title; self.subtitle = subtitle; self.imdbId = imdbId
        self.mediaType = mediaType; self.genres = genres; self.entryKey = entryKey; self.externalUrl = externalUrl
        self.source = source; self.backdropUrl = backdropUrl; self.thumbnailUrl = thumbnailUrl
        self.year = year; self.season = season; self.episode = episode
        self.positionMs = positionMs; self.durationMs = durationMs; self.watchedAtMs = watchedAtMs
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = c.str(.id); self.kind = c.str(.kind, "catalog"); self.title = c.str(.title)
        self.subtitle = c.str(.subtitle); self.imdbId = c.str(.imdbId); self.mediaType = c.str(.mediaType, "movie")
        self.genres = c.arr(.genres); self.entryKey = c.str(.entryKey); self.externalUrl = c.str(.externalUrl)
        self.source = c.str(.source); self.backdropUrl = c.str(.backdropUrl); self.thumbnailUrl = c.str(.thumbnailUrl)
        self.year = c.dec(.year); self.season = c.dec(.season); self.episode = c.dec(.episode)
        self.positionMs = c.dec(.positionMs) ?? 0; self.durationMs = c.dec(.durationMs) ?? 0; self.watchedAtMs = c.dec(.watchedAtMs) ?? 0
    }
}

enum RecentWatchLogic: SharedRecentWatchLogicAPI {
    typealias WatchItem = RecentWatchItem

    static func upsert(existing: [RecentWatchItem], incoming: RecentWatchItem, maxItems: Int = Self.maxItems) -> [RecentWatchItem] {
        SharedRecentWatchLogic.upsert(existing: existing, incoming: incoming, maxItems: maxItems, resetSubtitleOnEpisodeChange: true) { merged, prev in
            if merged.genres.isEmpty { merged.genres = prev.genres }
        }
    }
}

enum BecauseYouWatchedLogic {
    static func canonicalGenre(for raw: String) -> String? { SharedShelfLogic.baseCanonicalGenre(for: raw) }

    static func watchedImdbIds(recent: [RecentWatchItem]) -> Set<String> {
        Set(recent.lazy.map { RecentWatchLogic.normalizeImdbId($0.imdbId) }.filter { !$0.isEmpty })
    }

    static func buildSpecs(recent: [RecentWatchItem], typeFilter: String? = nil, maxShelves: Int = 3) -> [CatalogShelfSpec] {
        guard maxShelves > 0 else { return [] }
        let normalizedFilter = typeFilter?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        var seenAnchors = Set<String>(), usedTypeGenres = Set<String>(), specs: [CatalogShelfSpec] = []

        for item in recent {
            guard specs.count < maxShelves else { break }
            guard !item.isExternalVideo else { continue }
            let type = item.mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard (type == "movie" || type == "series"), normalizedFilter.isEmpty || type == normalizedFilter else { continue }
            let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
            let cleanTitle = RecentWatchLogic.stripEpisodeSuffix(item.title)
            guard !imdb.isEmpty, !cleanTitle.isEmpty, seenAnchors.insert(imdb).inserted else { continue }
            guard let genre = item.genres.lazy.compactMap(canonicalGenre(for:)).first(where: { usedTypeGenres.insert("\(type):\($0.lowercased())").inserted }) else { continue }
            let slug = genre.lowercased().replacingOccurrences(of: #"[^a-z0-9]+"#, with: "_", options: .regularExpression).trimmingCharacters(in: CharacterSet(charactersIn: "_"))
            specs.append(CatalogShelfSpec(id: "byw_\(type)_\(imdb)_\(slug)", title: "Because you watched \(cleanTitle)", type: type, list: "top", genre: genre, seedImdb: imdb))
        }
        return specs
    }
}

enum SimilarTitlesLogic: SharedSimilarTitlesLogicAPI {
    typealias Item = CatalogItem

    static func canPinSimilar(hasImdb: Bool, engineProvisional: Bool?) -> Bool { !hasImdb || engineProvisional == false }
}

struct CatalogRequests {
    fileprivate var home: Task<Void, Never>?
    fileprivate var movies: Task<Void, Never>?
    fileprivate var series: Task<Void, Never>?
    var recommendations: Task<Void, Never>?
    fileprivate var grid: Task<Void, Never>?
    fileprivate var browse: Task<Void, Never>?
    fileprivate var loading = Set<String>()
    fileprivate var gridSkip = 0
    fileprivate var gridGeneration = 0
    fileprivate var browseGeneration = 0
    fileprivate var browseMeta: (id: String, type: String, list: String, genre: String, seedImdb: String, nextSkip: Int) = ("", "movie", "top", "", "", 0)
}

extension AppModel {
    private func fetchEngineShelves(
        surface: String,
        waveSize: Int = 4,
        watched: [[String: Any]] = [],
        onWave: ([CatalogShelf]) -> Void
    ) async throws -> (error: String?, note: String?) {
        let api = try await ensureLoopback()
        let seed = String(catalogSessionSeed)
        var accumulated: [CatalogShelf] = []
        var seenKeys = Set<String>()
        var firstError: String?
        var firstNote: String?
        var offset = 0

        while !Task.isCancelled {
            let res = try await api.catalogShelves(
                surface: surface, seed: seed, offset: offset, limit: waveSize,
                exclude: Array(seenKeys), watched: watched
            )
            if Task.isCancelled { return (firstError, firstNote) }
            if firstError == nil, let err = res.error, !err.isEmpty { firstError = err }
            if firstNote == nil, let note = res.note, !note.isEmpty { firstNote = note }
            CatalogShelfLogic.appendWave(res.shelves, to: &accumulated, seen: &seenKeys)
            onWave(accumulated)
            if !res.hasMoreShelves || res.shelves.isEmpty { break }
            offset += max(waveSize, res.shelves.count)
        }
        return (firstError, firstNote)
    }

    func loadCatalogShelves(force: Bool = false) async {
        if !force && !homeCatalogShelves.isEmpty {
            await refreshBecauseYouWatchedShelves(force: false)
            return
        }
        catalogRequests.home?.cancel()
        catalogBusy = homeCatalogShelves.isEmpty
        catalogError = nil
        let task = Task { [weak self] in
            guard let self else { return }
            defer { self.catalogBusy = false }
            do {
                let outcome = try await self.fetchEngineShelves(surface: "home") { deduped in
                    self.homeCatalogShelves = deduped
                    if let firstMovies = deduped.first(where: { $0.type == "movie" }) { self.catalogMovies = firstMovies.items }
                    if let firstSeries = deduped.first(where: { $0.type == "series" }) { self.catalogSeries = firstSeries.items }
                    self.catalogBusy = false
                }
                if self.homeCatalogShelves.isEmpty { self.catalogError = outcome.error ?? outcome.note }
            } catch {
                if !Task.isCancelled { self.catalogError = error.localizedDescription }
            }
        }
        catalogRequests.home = task
        await task.value
        await refreshBecauseYouWatchedShelves(force: force)
    }

    func loadWatchCatalogShelves(type: String, force: Bool = false) async {
        let isSeries = type.lowercased() == "series"
        if !force && !(isSeries ? watchSeriesShelves : watchMovieShelves).isEmpty { return }
        if isSeries { catalogRequests.series?.cancel() } else { catalogRequests.movies?.cancel() }

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.fetchEngineShelves(surface: isSeries ? "series" : "movies") { deduped in
                    if isSeries {
                        self.watchSeriesShelves = deduped
                        if self.catalogSeries.isEmpty, let first = deduped.first { self.catalogSeries = first.items }
                    } else {
                        self.watchMovieShelves = deduped
                        if self.catalogMovies.isEmpty, let first = deduped.first { self.catalogMovies = first.items }
                    }
                }
            } catch {
                if !Task.isCancelled && self.catalogError == nil { self.catalogError = error.localizedDescription }
            }
        }
        if isSeries { catalogRequests.series = task } else { catalogRequests.movies = task }
        await task.value
    }

    func refreshBecauseYouWatchedShelves(force: Bool = false) async {
        let specs = BecauseYouWatchedLogic.buildSpecs(recent: recentWatches, typeFilter: nil, maxShelves: 3)
        guard !specs.isEmpty else {
            catalogRequests.recommendations?.cancel()
            becauseYouWatchedShelves = []
            return
        }
        if !force && !becauseYouWatchedShelves.isEmpty && becauseYouWatchedShelves.elementsEqual(specs, by: { $0.id == $1.id }) { return }
        catalogRequests.recommendations?.cancel()
        let watchedPayload: [[String: Any]] = recentWatches.prefix(24).compactMap { item in
            let imdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
            guard !item.isExternalVideo, !imdb.isEmpty else { return nil }
            var row: [String: Any] = ["imdbId": imdb, "title": item.title, "type": item.mediaType, "genres": item.genres, "updatedAt": item.watchedAtMs]
            if let y = item.year { row["year"] = y }
            return row
        }

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await self.fetchEngineShelves(surface: "recommendations", waveSize: 3, watched: watchedPayload) { deduped in
                    self.becauseYouWatchedShelves = deduped
                }
            } catch {
                if !Task.isCancelled { Self.log.debug("Recommendation shelves unavailable") }
            }
        }
        catalogRequests.recommendations = task
        await task.value
    }

    private func loadMoreInShelf(
        surface: String, shelfId: String, shelves: ReferenceWritableKeyPath<AppModel, [CatalogShelf]>
    ) {
        let lockKey = "\(surface):\(shelfId)"
        guard !catalogRequests.loading.contains(lockKey),
              let index = self[keyPath: shelves].firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = self[keyPath: shelves][index]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        catalogRequests.loading.insert(lockKey)
        self[keyPath: shelves][index].loadingMore = true

        Task {
            defer { catalogRequests.loading.remove(lockKey) }
            do {
                let api = try await ensureLoopback()
                let watched = surface == "recommendations" ? BecauseYouWatchedLogic.watchedImdbIds(recent: recentWatches) : []
                let excluded = CatalogShelfLogic.otherItemKeys(in: self[keyPath: shelves], excluding: shelfId, plus: watched)
                let res = try await api.catalogShelves(
                    surface: surface, seed: String(self.catalogSessionSeed),
                    shelfId: shelf.id, skip: shelf.nextSkip, exclude: Array(excluded),
                    type: shelf.type, list: shelf.list, genre: shelf.genre, title: shelf.title, seedImdb: shelf.seedImdb
                )
                guard let current = self[keyPath: shelves].firstIndex(where: { $0.id == shelfId }) else { return }
                let page = res.shelves.first
                let incoming = page?.items ?? []
                let previousCount = self[keyPath: shelves][current].items.count
                self[keyPath: shelves][current].appendPage(
                    incoming, excluding: excluded, nextSkip: page?.nextSkip ?? (shelf.nextSkip + incoming.count),
                    hasMore: page?.hasMore ?? !incoming.isEmpty, previousCount: previousCount
                )
            } catch {
                if let current = self[keyPath: shelves].firstIndex(where: { $0.id == shelfId }) {
                    self[keyPath: shelves][current].loadingMore = false
                }
            }
        }
    }

    func loadMoreHomeCatalogShelf(_ shelfId: String) {
        loadMoreInShelf(surface: "home", shelfId: shelfId, shelves: \.homeCatalogShelves)
    }

    func loadMoreWatchCatalogShelf(type: String, shelfId: String) {
        let isSeries = type.lowercased() == "series"
        loadMoreInShelf(
            surface: isSeries ? "series" : "movies", shelfId: shelfId,
            shelves: isSeries ? \.watchSeriesShelves : \.watchMovieShelves
        )
    }

    func loadMoreBecauseYouWatchedShelf(_ shelfId: String) {
        loadMoreInShelf(surface: "recommendations", shelfId: shelfId, shelves: \.becauseYouWatchedShelves)
    }

    private func fetchWatchCatalogGridPage(type: String, genre: String, skip: Int, gen: Int, reset: Bool) -> Task<Void, Never> {
        Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let res = try await api.browseCatalogSeeded(
                    type: type, list: "top", genre: genre, skip: skip,
                    seed: String(self.catalogSessionSeed), scope: "grid:\(type):\(genre):skip:\(skip)"
                )
                guard !Task.isCancelled, self.catalogRequests.gridGeneration == gen else { return }
                let prev = reset ? 0 : self.watchCatalogGridItems.count
                let merged = CatalogShelfLogic.mergePageItems(existing: reset ? [] : self.watchCatalogGridItems, incoming: res.items)
                self.watchCatalogGridItems = merged
                self.catalogRequests.gridSkip = skip + res.items.count
                self.watchCatalogGridHasMore = reset ? (res.items.count >= 20) : (!res.items.isEmpty && merged.count > prev)
                if reset { self.watchCatalogGridBusy = false } else { self.watchCatalogGridLoadingMore = false }
            } catch {
                guard !Task.isCancelled, self.catalogRequests.gridGeneration == gen else { return }
                if reset { self.watchCatalogGridBusy = false; self.watchCatalogGridHasMore = false }
                else { self.watchCatalogGridLoadingMore = false }
            }
        }
    }

    func setWatchCatalogGenre(type: String, genre: String) {
        let cleanType = type.lowercased() == "series" ? "series" : "movie"
        let cleanGenre = genre.trimmingCharacters(in: .whitespacesAndNewlines)
        watchCatalogGenre = cleanGenre
        catalogRequests.grid?.cancel(); catalogRequests.gridGeneration += 1
        let gen = catalogRequests.gridGeneration
        watchCatalogGridItems = []; watchCatalogGridLoadingMore = false; watchCatalogGridHasMore = true; catalogRequests.gridSkip = 0
        if cleanGenre.isEmpty {
            watchCatalogGridBusy = false
            Task { await loadWatchCatalogShelves(type: cleanType, force: false) }
            return
        }
        watchCatalogGridBusy = true
        catalogRequests.grid = fetchWatchCatalogGridPage(type: cleanType, genre: cleanGenre, skip: 0, gen: gen, reset: true)
    }

    func loadMoreWatchCatalogGrid(type: String) {
        let cleanType = type.lowercased() == "series" ? "series" : "movie"
        guard !watchCatalogGenre.isEmpty, !watchCatalogGridBusy, !watchCatalogGridLoadingMore, watchCatalogGridHasMore else { return }
        watchCatalogGridLoadingMore = true
        _ = fetchWatchCatalogGridPage(type: cleanType, genre: watchCatalogGenre, skip: catalogRequests.gridSkip, gen: catalogRequests.gridGeneration, reset: false)
    }

    func openCatalogShelfBrowse(_ shelf: CatalogShelf) {
        catalogRequests.browse?.cancel(); catalogRequests.browseGeneration += 1
        let sortList = shelf.list.isEmpty ? "top" : shelf.list
        shelfBrowseTitle = shelf.title; shelfBrowseSortList = sortList; shelfBrowseItems = shelf.items
        shelfBrowseBusy = shelf.items.isEmpty; shelfBrowseLoadingMore = false; shelfBrowseHasMore = true
        catalogRequests.browseMeta = (shelf.id, shelf.type, sortList, shelf.genre, shelf.seedImdb, shelf.nextSkip)
        if shelf.items.count < 40 { loadMoreCatalogShelfBrowse() }
    }

    func ensureCatalogShelfBrowseLoaded(id: String, title: String, type: String, list: String, genre: String) {
        if catalogRequests.browseMeta.id == id && (!shelfBrowseItems.isEmpty || shelfBrowseBusy || shelfBrowseLoadingMore) { return }
        if let existing = allCatalogShelves.first(where: { $0.id == id }) {
            openCatalogShelfBrowse(existing)
        } else {
            openCatalogShelfBrowse(CatalogShelf(id: id, title: title, type: type, list: list.isEmpty ? "top" : list, genre: genre, items: [], hasMore: true, nextSkip: 0))
        }
    }

    func setCatalogShelfBrowseSort(_ list: String) {
        let normalized = list == "imdbRating" ? "imdbRating" : "top"
        guard normalized != shelfBrowseSortList else { return }
        catalogRequests.browse?.cancel(); catalogRequests.browseGeneration += 1
        shelfBrowseSortList = normalized; shelfBrowseItems = []; shelfBrowseBusy = true
        shelfBrowseLoadingMore = false; shelfBrowseHasMore = true
        catalogRequests.browseMeta.list = normalized; catalogRequests.browseMeta.nextSkip = 0
        loadMoreCatalogShelfBrowse()
    }

    func loadMoreCatalogShelfBrowse() {
        guard !shelfBrowseLoadingMore, shelfBrowseHasMore else { return }
        shelfBrowseLoadingMore = true
        let meta = catalogRequests.browseMeta, gen = catalogRequests.browseGeneration
        catalogRequests.browse = Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let seed = String(self.catalogSessionSeed)
                let res: CatalogBrowseResult
                if !meta.seedImdb.isEmpty {
                    res = try await api.similarCatalogRanked(
                        imdbId: meta.seedImdb, type: meta.type, skip: meta.nextSkip,
                        genres: meta.genre.isEmpty ? [] : [meta.genre], seed: seed
                    )
                } else {
                    res = try await api.browseCatalogSeeded(
                        type: meta.type, list: meta.list, genre: meta.genre.isEmpty ? nil : meta.genre,
                        skip: meta.nextSkip, seed: seed, scope: "browse:\(meta.id):\(meta.list):skip:\(meta.nextSkip)"
                    )
                }
                guard !Task.isCancelled, self.catalogRequests.browseGeneration == gen else { return }
                let prev = self.shelfBrowseItems.count
                let merged = CatalogShelfLogic.mergePageItems(existing: self.shelfBrowseItems, incoming: res.items)
                self.shelfBrowseItems = merged; self.catalogRequests.browseMeta.nextSkip = meta.nextSkip + res.items.count
                self.shelfBrowseHasMore = !res.items.isEmpty && merged.count > prev
                self.shelfBrowseBusy = false; self.shelfBrowseLoadingMore = false
            } catch {
                guard !Task.isCancelled, self.catalogRequests.browseGeneration == gen else { return }
                self.shelfBrowseBusy = false; self.shelfBrowseLoadingMore = false
            }
        }
    }

    private var allCatalogShelves: FlattenSequence<[[CatalogShelf]]> {
        [homeCatalogShelves, watchMovieShelves, watchSeriesShelves, becauseYouWatchedShelves].joined()
    }

    func cachedCatalogItem(forImdbId imdbId: String) -> CatalogItem? {
        let clean = RecentWatchLogic.normalizeImdbId(imdbId)
        guard !clean.isEmpty else { return nil }
        let pools: [[CatalogItem]] = [
            catalogMovies,
            catalogSeries,
            catalogSearchItems,
            shelfBrowseItems,
            watchCatalogGridItems
        ]
        for pool in pools {
            if let hit = pool.first(where: { RecentWatchLogic.normalizeImdbId($0.imdbId) == clean }) {
                return hit
            }
        }
        for shelf in allCatalogShelves {
            if let hit = shelf.items.first(where: { RecentWatchLogic.normalizeImdbId($0.imdbId) == clean }) {
                return hit
            }
        }
        return nil
    }
}
