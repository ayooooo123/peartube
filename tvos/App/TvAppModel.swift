import Foundation
import os
import SwiftUI
import TVPlayerUI

enum TvTab: String, CaseIterable, Identifiable, Hashable {
    case home = "Home", watch = "Watch", listen = "Listen", discover = "Discover", search = "Search", account = "Account", providers = "Providers"
    static let bar: [TvTab] = [.home, .watch, .listen, .discover, .search]
    var id: String { rawValue }
    var label: String { rawValue }
}

enum TvLibraryFilter: String, CaseIterable, Identifiable {
    case movies = "Movies", shows = "TV Shows", clips = "Clips", history = "History"
    var id: String { rawValue }
    var label: String { rawValue }
}

enum TvRoute: Hashable {
    case titleDetail(
        imdbId: String, type: String, fallbackTitle: String, year: Int?,
        posterUrl: String, backdropUrl: String, initialSeason: Int? = nil, initialEpisode: Int? = nil
    )
    case shelfBrowse(shelfId: String, title: String, type: String, list: String, genre: String)
    case watchHistory
    case collection(id: String)

    var staysInPlace: Bool {
        if case .titleDetail = self { return false }
        return true
    }
}

struct TvStagePreview: Hashable {
    var key: String
    var title: String
    var eyebrow: String = ""
    var subtitle: String = ""
    var year: Int? = nil
    var runtimeMs: Int64? = nil
    var remainingMs: Int64? = nil
    var rating: String = ""
    var genres: [String] = []
    var description: String = ""
    var backdropUrl: String = ""
    var fallbackPosterUrl: String = ""
    var seed: Int = 7
    var badge: String = ""
}

struct TvQuickAction: Identifiable {
    let id = UUID()
    let label: String
    let primary: Bool
    let action: () -> Void

    init(_ label: String, primary: Bool = false, action: @escaping () -> Void) {
        self.label = label
        self.primary = primary
        self.action = action
    }
}

struct TvPlaybackSession: Identifiable, Hashable {
    let id = UUID()
    let recentWatchId: String
    let kind: String
    let title: String
    let subtitle: String
    let imdbId: String
    let mediaType: String
    var entryKey: String = ""
    let year: Int?
    let season: Int?
    let episode: Int?
    let provider: String
    let streamUrl: String
    let backdropUrl: String
    let startPositionMs: Int64
}

@MainActor
final class TvClockTicker: ObservableObject {
    @Published private(set) var now: Date = Date()
    private var timer: Timer?

    var is24Hour: Bool {
        !(DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current) ?? "").contains("a")
    }

    var wallClockText: String { TvClockLogic.formatWallClock(date: now, is24Hour: is24Hour) }

    func endsAtText(remainingMs: Int64?) -> String? {
        guard let remainingMs, remainingMs > 0 else { return nil }
        return TvClockLogic.formatEndsAt(now: now, remainingMs: remainingMs, is24Hour: is24Hour)
    }

    init() {
        timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.now = Date() }
        }
    }

    deinit { timer?.invalidate() }
}

@MainActor
final class TvAppModel: ObservableObject {
    private static let log = Logger(subsystem: "com.peartube.tv", category: "TvAppModel")

    @Published var activeTab: TvTab = .home
    @Published var routeStack: [TvRoute] = []
    @Published private(set) var activePlayback: TvPlaybackSession?
    let videoPresentation = TVPlayer()
    weak var activeVideoController: TvPlayerController?

    let musicPlayer = TvMusicPlayerController()
    let castReceiver = TvCastReceiverServer()

    @Published var notice: String?
    @Published var noticeIsError: Bool = false
    @Published var playBusy: Bool = false

    @Published var videoQueue: [TvVideoQueueItem] = []
    @Published var videoQueueIndex: Int?

    var nextQueuedItem: TvVideoQueueItem? {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx + 1) else { return nil }
        return videoQueue[idx + 1]
    }

    @Published var relayUrl: String = ""
    @Published private(set) var detectedLocalRelayUrl: String?
    @Published var relayStatus = TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
    @Published var libraryEntries: [TvLibraryEntry] = []
    @Published var libraryFilter: TvLibraryFilter = .movies
    let relayDiscovery = TvRelayDiscovery()

    @Published var homeShelves: [TvCatalogShelf] = []
    @Published private(set) var homeLoading: Bool = true

    @Published var discoverType: String = "movie"
    @Published var discoverList: String = "top"
    @Published var discoverGenre: String = ""
    @Published var discoverMovieShelves: [TvCatalogShelf] = []
    @Published var discoverSeriesShelves: [TvCatalogShelf] = []
    @Published var discoverGridItems: [TvCatalogItem] = []
    @Published var discoverGridBusy: Bool = false
    @Published var discoverGridLoadingMore: Bool = false
    @Published var discoverGridHasMore: Bool = true
    private var discoverGridSkip: Int = 0

    @Published var shelfBrowseTitle: String = ""
    @Published var shelfBrowseItems: [TvCatalogItem] = []
    @Published var shelfBrowseBusy: Bool = false
    @Published var shelfBrowseLoadingMore: Bool = false
    @Published var shelfBrowseHasMore: Bool = true
    private var shelfBrowseMeta: (id: String, type: String, list: String, genre: String, nextSkip: Int) = ("", "movie", "top", "", 0)

    @Published var detailLoading: Bool = false
    @Published private(set) var detailUnanswered: Bool = false
    @Published var detailData: TvCatalogDetail?
    @Published var similarItems: [TvCatalogItem] = []
    @Published var similarLoading: Bool = false
    @Published var sourcesCandidates: [TvStreamCandidate] = []
    @Published var sourcesBusy: Bool = false
    @Published private(set) var sourcesUnanswered: Bool = false
    private(set) var titlesLeftForSimilar: Set<String> = []
    @Published var showSourcesSheet: Bool = false

    @Published var searchQuery: String = ""
    @Published var searchResults: [TvCatalogItem] = []
    @Published var searchBusy: Bool = false
    @Published private(set) var searchedQuery: String = ""
    @Published private(set) var searchUnanswered: Bool = false
    @Published private(set) var searchHistory: [TvSearchHistoryEntry] = []

    @Published private(set) var recentlyWatched: [TvRecentWatchItem] = []
    @Published private(set) var furthestPositions: [String: TvFurthestPosition] = [:]

    let catalogSessionSeed: UInt64 = UInt64.random(in: 1...UInt64.max)

    private let client: TvMediaClient
    private let storageDir: URL
    private var noticeTask: Task<Void, Never>?
    private var noticeToken = UUID()
    private var seriesQueueHydrationTask: Task<Void, Never>?
    private var streamRequest: Task<Void, Never>?
    private let searchRequest = TvLatestRequest()
    private let detailRequest = TvLatestRequest()
    private let sourcesRequest = TvLatestRequest()
    private var homeRefreshTask: Task<Void, Never>?
    private var homeLoadId = 0
    private var relayCheck: Task<Void, Never>?
    private var discoverRefreshTask: Task<Void, Never>?
    private var activeSimilarTask: Task<Void, Never>?
    private var activeDetailRouteKey: String = ""
    private var detailCache: [String: TvCatalogDetail] = [:]
    private var detailCacheOrder: [String] = []
    private var similarCache: [String: [TvCatalogItem]] = [:]
    private var similarCacheOrder: [String] = []
    private static let titleCacheLimit = 32
    private var loadingHomeShelfIds = Set<String>()
    private var loadingDiscoverShelfIds = Set<String>()

    var currentRoute: TvRoute? { routeStack.last }

    init(client: TvMediaClient = TvMediaClient()) {
        self.client = client
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        // UI tests name their own folder, so each one starts without history.
        let folder = ProcessInfo.processInfo.environment["PEARTUBE_STATE_FOLDER"] ?? "PearTubeTV"
        self.storageDir = base.appendingPathComponent(folder, isDirectory: true)
        do { try FileManager.default.createDirectory(at: storageDir, withIntermediateDirectories: true) }
        catch { Self.log.error("createDirectory failed: \(error.localizedDescription, privacy: .public)") }

        self.relayUrl = UserDefaults.standard.string(forKey: "peartube.tv.relayUrl") ?? ""
        self.recentlyWatched = loadRecentlyWatched()
        self.furthestPositions = loadFurthestPositions()
        self.searchHistory = loadSearchHistory()
    }

    func start() {
        relayDiscovery.start()
        castReceiver.onLoad = { [weak self] in self?.receiveCastLoad($0) }
        castReceiver.onCommand = { [weak self] in self?.receiveCastCommand($0) }
        castReceiver.stateProvider = { [weak self] in self?.remoteStateDictionary() ?? ["status": "idle"] }
        castReceiver.start()
        Task { await bootstrap() }
    }

    static func resolveRemoteTab(_ raw: String) -> TvTab? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "home": return .home
        case "watch", "library": return .watch
        case "listen": return .listen
        case "discover": return .discover
        case "search": return .search
        case "providers", "settings": return .providers
        case "account": return .account
        default: return nil
        }
    }

    func remoteStateDictionary() -> [String: Any] {
        let canBack = activePlayback != nil || musicPlayer.state.expanded || !routeStack.isEmpty || showSourcesSheet
        var base: [String: Any] = [
            "currentTab": activeTab.rawValue.lowercased(),
            "tabs": TvTab.allCases.map { $0.rawValue.lowercased() },
            "canGoBack": canBack,
            "hasActiveVideo": activePlayback != nil,
            "hasActiveMusic": musicPlayer.state.isActive,
            "capabilities": ["dpad", "tabs", "search", "media"]
        ]

        if let video = activePlayback {
            let ctrl = activeVideoController
            let isPlaying = ctrl?.isPlaying ?? true
            base.merge([
                "status": isPlaying ? "playing" : "paused",
                "playing": isPlaying,
                "buffering": ctrl?.isBuffering ?? false,
                "positionMs": max(0, ctrl?.positionMs ?? video.startPositionMs),
                "durationMs": max(0, ctrl?.durationMs ?? 0),
                "mediaKind": "video",
                "playbackKind": video.kind,
                "expanded": false,
                "canGoBack": true,
                "entry": ["key": video.entryKey, "title": video.title, "subtitle": video.subtitle]
            ]) { _, new in new }
            return base
        }

        if musicPlayer.state.isActive {
            var dict = musicPlayer.castStateDictionary()
            dict.merge(base) { _, new in new }
            dict["playbackKind"] = musicPlayer.state.isCastActive ? "cast" : "local"
            dict["hasNextTrack"] = musicPlayer.state.index + 1 < musicPlayer.state.queue.count
            dict["hasPrevTrack"] = musicPlayer.state.index > 0
            return dict
        }

        base.merge([
            "status": "idle", "playing": false, "buffering": false,
            "positionMs": 0, "durationMs": 0, "mediaKind": "none", "expanded": false
        ]) { _, new in new }
        return base
    }

    func receiveCastLoad(_ req: TvCastLoadRequest) {
        if TvMusicCastLogic.isMusicCast(
            mediaKind: req.mediaKind, entryId: req.entryId, entryKey: req.entryKey,
            title: req.title, streamUrl: req.streamUrl
        ) {
            stopPlayback()
            musicPlayer.loadCastMusic(
                streamUrl: req.streamUrl, title: req.title, artist: req.artist, album: req.album,
                artUrl: req.artUrl, entryKey: req.entryKey, startPositionMs: req.startPositionMs, mode: "lan"
            )
            showToast("Playing on TV · \(musicPlayer.state.currentTrack?.title ?? req.title)")
            return
        }
        musicPlayer.stop()
        clearVideoQueue()
        startPlaybackSession(TvPlaybackSession(
            recentWatchId: "cast:\(req.entryKey.isEmpty ? req.streamUrl : req.entryKey)",
            kind: "cast", title: req.title, subtitle: "Cast from Phone", imdbId: "", mediaType: "movie",
            entryKey: req.entryKey, year: nil, season: nil, episode: nil, provider: "Cast",
            streamUrl: req.streamUrl, backdropUrl: req.artUrl, startPositionMs: req.startPositionMs
        ))
    }

    func receiveCastCommand(_ cmd: TvCastControlRequest) {
        let action = cmd.action.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !action.isEmpty else { return }
        let hasVideo = activePlayback != nil
        let hasMusic = musicPlayer.state.isActive

        switch action {
        case "play":
            if hasVideo { activeVideoController?.play() }
            else if hasMusic && !musicPlayer.state.playing { musicPlayer.togglePlayPause() }
        case "pause":
            if hasVideo { activeVideoController?.pause() }
            else if hasMusic && musicPlayer.state.playing { musicPlayer.togglePlayPause() }
        case "togglePlay", "select", "enter", "ok":
            if hasVideo { activeVideoController?.togglePlayPause() }
            else if hasMusic { musicPlayer.togglePlayPause() }
        case "seek":
            guard let pos = cmd.positionMs else { return }
            if hasVideo { activeVideoController?.seekTo(positionMs: pos) }
            else if hasMusic { musicPlayer.seek(toMs: pos) }
        case "skip":
            guard let delta = cmd.deltaMs else { return }
            if hasVideo { activeVideoController?.seekBy(deltaMs: delta) }
            else if hasMusic { musicPlayer.skip(byMs: delta) }
        case "stop":
            if hasVideo { stopPlayback() } else if hasMusic { musicPlayer.stop() }
        case "nextTrack": if hasMusic { musicPlayer.nextTrack() }
        case "prevTrack": if hasMusic { musicPlayer.previousTrack() }
        case "expandMusic": if hasMusic { musicPlayer.expand() }
        case "minimizeMusic": if hasMusic { musicPlayer.minimize() }
        case "tab":
            if let target = Self.resolveRemoteTab(cmd.value) {
                if musicPlayer.state.expanded { musicPlayer.minimize() }
                selectTab(target)
            }
        case "search":
            let q = (cmd.query.isEmpty ? cmd.value : cmd.query).trimmingCharacters(in: .whitespacesAndNewlines)
            if musicPlayer.state.expanded { musicPlayer.minimize() }
            selectTab(.search)
            if !q.isEmpty { submitSearch(q) }
        case "home":
            if hasVideo && !videoPresentation.minimized { stopPlayback() }
            if musicPlayer.state.expanded { musicPlayer.minimize() }
            selectTab(.home)
        case "back":
            if hasVideo && !videoPresentation.minimized { activeVideoController?.onBack?() }
            else if videoPresentation.controlsVisible { videoPresentation.dismissControls() }
            else if musicPlayer.state.expanded { musicPlayer.minimize() }
            else { _ = navigateBack() }
        case "left":
            if hasVideo && !videoPresentation.minimized { activeVideoController?.seekBy(deltaMs: -10_000) }
            else if musicPlayer.state.expanded { musicPlayer.previousTrack() }
            else { stepActiveTab(by: -1) }
        case "right":
            if hasVideo && !videoPresentation.minimized { activeVideoController?.seekBy(deltaMs: 10_000) }
            else if musicPlayer.state.expanded { musicPlayer.nextTrack() }
            else { stepActiveTab(by: 1) }
        case "up":
            if hasMusic && !musicPlayer.state.expanded && !hasVideo { musicPlayer.expand() }
            else if (!hasVideo || videoPresentation.minimized) && !routeStack.isEmpty { _ = navigateBack() }
        case "down":
            if musicPlayer.state.expanded { musicPlayer.minimize() }
        default:
            _ = musicPlayer.handleCastCommand(action: action, positionMs: cmd.positionMs, deltaMs: cmd.deltaMs)
        }
    }

    private func stepActiveTab(by delta: Int) {
        let all = TvTab.allCases
        guard let idx = all.firstIndex(of: activeTab), !all.isEmpty else { return }
        selectTab(all[(idx + delta + all.count) % all.count])
    }

    func bootstrap() async { await loadHome(force: false) }

    @discardableResult
    private func loadHome(force: Bool) async -> Bool {
        homeLoadId += 1
        let id = homeLoadId
        homeLoading = true
        defer { if id == homeLoadId { homeLoading = false } }
        await refreshRelayAndLibrary()
        guard id == homeLoadId else { return false }
        await refreshHomeShelves(force: force)
        return id == homeLoadId
    }

    func selectTab(_ tab: TvTab) {
        videoPresentation.dismissControls()
        showSourcesSheet = false
        activeTab = tab
        routeStack.removeAll()
        detailRequest.cancel()
        activeSimilarTask?.cancel()
        activeDetailRouteKey = ""
        if tab == .discover { Task { await refreshDiscover(force: false) } }
        else if tab == .watch || tab == .listen { Task { await refreshRelayAndLibrary() } }
    }

    var canNavigateBack: Bool { showSourcesSheet || !routeStack.isEmpty || activeTab != .home }

    func showCastHelp() {
        showToast("Open PearTube on your phone, tap Cast and pick “\(castReceiver.deviceName)”.")
    }

    func pushRoute(_ route: TvRoute) { routeStack.append(route) }

    @discardableResult
    func navigateBack() -> Bool {
        if showSourcesSheet { showSourcesSheet = false; return true }
        if !routeStack.isEmpty {
            routeStack.removeLast()
            if case let .titleDetail(imdbId, type, fallbackTitle, year, _, _, _, _) = currentRoute {
                ensureTitleDetailLoaded(imdbId: imdbId, type: type, fallbackTitle: fallbackTitle, year: year)
            } else {
                detailRequest.cancel()
                activeSimilarTask?.cancel()
                activeDetailRouteKey = ""
            }
            return true
        }
        if activeTab != .home { activeTab = .home; return true }
        return false
    }

    func showToast(_ text: String, isError: Bool = false) {
        noticeTask?.cancel()
        let token = UUID()
        noticeToken = token
        notice = text
        noticeIsError = isError
        let durationNs = isError ? TvPlaybackContinuity.errorAutoDismissNs : TvPlaybackContinuity.noticeAutoDismissNs
        noticeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: durationNs)
            guard let self, !Task.isCancelled, self.noticeToken == token else { return }
            self.notice = nil
            self.noticeIsError = false
        }
    }

    func dismissNotice() {
        noticeTask?.cancel()
        noticeTask = nil
        noticeToken = UUID()
        notice = nil
        noticeIsError = false
    }

    func saveRelayUrl(_ raw: String) {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        relayUrl = clean
        UserDefaults.standard.set(clean, forKey: "peartube.tv.relayUrl")
        Task {
            guard await loadHome(force: true) else { return }
            showToast(
                relayStatus.connected ? "Connected to PearTube Relay" : (clean.isEmpty ? "Relay cleared" : "Relay unreachable"),
                isError: !relayStatus.connected && !clean.isEmpty
            )
        }
    }

    func refreshRelayAndLibrary() async {
        relayCheck?.cancel()
        relayCheck = Task { await checkRelay() }
        while let newest = relayCheck {
            await newest.value
            if newest == relayCheck { return }
        }
    }

    private func checkRelay() async {
        var candidates: [String] = []
        if !relayUrl.isEmpty { candidates.append(relayUrl) }
        if let bonjourUrl = relayDiscovery.discoveredRelays.first?.url { candidates.append(bonjourUrl) }
        #if targetEnvironment(simulator)
        candidates.append("http://127.0.0.1:8174")
        #endif

        var connectedStatus = TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
        var activeUrl: String?
        for url in candidates {
            let status = await client.fetchRelayStatus(relayUrl: url)
            if Task.isCancelled { return }
            if status.connected { connectedStatus = status; activeUrl = url; break }
        }
        detectedLocalRelayUrl = activeUrl
        relayStatus = connectedStatus
        if connectedStatus.connected, let activeUrl {
            let entries = await client.fetchLibraryEntries(relayUrl: activeUrl)
            if Task.isCancelled { return }
            libraryEntries = entries
        } else {
            libraryEntries = []
        }
    }

    var effectiveRelayUrl: String? {
        if !relayUrl.isEmpty { return relayUrl }
        if let detectedLocalRelayUrl { return detectedLocalRelayUrl }
        return relayDiscovery.discoveredRelays.first?.url
    }

    private func fetchCuratedShelves(surface: String, specs: [TvShelfSpec], apply: @escaping ([TvCatalogShelf]) -> Void) -> Task<Void, Never> {
        let relay = effectiveRelayUrl
        let seed = String(catalogSessionSeed)
        return Task {
            var accumulated: [TvCatalogShelf] = []
            var seenKeys = Set<String>()
            var offset = 0
            var usedEngineShelves = false

            while !Task.isCancelled {
                guard let page = await client.fetchCatalogShelves(
                    relayUrl: relay, surface: surface, seed: seed, offset: offset, limit: 4, exclude: Array(seenKeys)
                ) else { break }
                usedEngineShelves = true
                for var shelf in page.shelves {
                    shelf.items = SharedShelfLogic.deduplicateItems(shelf.items, seen: &seenKeys)
                    if !shelf.items.isEmpty { accumulated.append(shelf) }
                }
                apply(accumulated)
                if !page.hasMoreShelves || page.shelves.isEmpty { return }
                offset += max(4, page.shelves.count)
            }
            if usedEngineShelves || Task.isCancelled { return }

            // Fallback for older LAN relays without /v1/catalog/shelves
            for start in stride(from: 0, to: specs.count, by: 4) {
                if Task.isCancelled { return }
                let batch = Array(specs[start..<min(start + 4, specs.count)])
                let byId = await withTaskGroup(of: (String, [TvCatalogItem]).self) { group in
                    for spec in batch {
                        group.addTask { [client] in (spec.id, await client.browseCatalog(relayUrl: relay, type: spec.type, list: spec.list, genre: spec.genre, skip: 0, seed: seed, scope: "\(spec.id):p0")) }
                    }
                    var out: [String: [TvCatalogItem]] = [:]
                    for await (id, items) in group { out[id] = items }
                    return out
                }
                if Task.isCancelled { return }
                for spec in batch {
                    let raw = TvShelfLogic.shuffleForSession(byId[spec.id] ?? [], sessionSeed: catalogSessionSeed, scopeKey: "\(spec.id):p0")
                    let deduped = SharedShelfLogic.deduplicateItems(raw, seen: &seenKeys)
                    if !deduped.isEmpty {
                        accumulated.append(TvCatalogShelf(id: spec.id, title: spec.title, type: spec.type, list: spec.list, genre: spec.genre, items: deduped, hasMore: raw.count >= 20, nextSkip: raw.count))
                    }
                }
                if !accumulated.isEmpty { apply(accumulated) }
            }
        }
    }

    private func loadMoreInShelves(
        surface: String, shelfId: String, isDiscover: Bool,
        getShelves: @escaping () -> [TvCatalogShelf], setShelves: @escaping ([TvCatalogShelf]) -> Void
    ) {
        let locked = isDiscover ? loadingDiscoverShelfIds.contains(shelfId) : loadingHomeShelfIds.contains(shelfId)
        var current = getShelves()
        guard !locked, let idx = current.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = current[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        if isDiscover { loadingDiscoverShelfIds.insert(shelfId) } else { loadingHomeShelfIds.insert(shelfId) }
        current[idx].loadingMore = true
        setShelves(current)
        let relay = effectiveRelayUrl, seed = String(catalogSessionSeed)

        Task {
            defer { if isDiscover { loadingDiscoverShelfIds.remove(shelfId) } else { loadingHomeShelfIds.remove(shelfId) } }
            let otherIds = Set(getShelves().filter { $0.id != shelfId }.flatMap { $0.items.map(TvShelfLogic.normalizedKey) })
            let page = await client.fetchCatalogShelves(
                relayUrl: relay, surface: surface, seed: seed, shelfId: shelfId, skip: shelf.nextSkip,
                exclude: Array(otherIds), type: shelf.type, list: shelf.list, genre: shelf.genre
            )?.shelves.first
            let (incoming, nextSkip, hasMoreHint): ([TvCatalogItem], Int, Bool)
            if let page {
                (incoming, nextSkip, hasMoreHint) = (page.items, page.nextSkip, page.hasMore)
            } else {
                let raw = await client.browseCatalog(relayUrl: relay, type: shelf.type, list: shelf.list, genre: shelf.genre, skip: shelf.nextSkip)
                (incoming, nextSkip, hasMoreHint) = (TvShelfLogic.shuffleForSession(raw, sessionSeed: catalogSessionSeed, scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"), shelf.nextSkip + raw.count, !raw.isEmpty)
            }
            var latest = getShelves()
            guard let curIdx = latest.firstIndex(where: { $0.id == shelfId }) else { return }
            let merged = TvShelfLogic.mergePageItems(existing: latest[curIdx].items, incoming: incoming, globalExcludedIds: otherIds)
            latest[curIdx].items = merged; latest[curIdx].loadingMore = false
            latest[curIdx].hasMore = hasMoreHint && merged.count > shelf.items.count; latest[curIdx].nextSkip = nextSkip
            setShelves(latest)
        }
    }

    private func refreshHomeShelves(force: Bool) async {
        if !force && !homeShelves.isEmpty { return }
        homeRefreshTask?.cancel()
        homeRefreshTask = fetchCuratedShelves(surface: "home", specs: TvShelfLogic.homeShelfSpecs) { [weak self] in self?.homeShelves = $0 }
        await homeRefreshTask?.value
    }

    func loadMoreHomeShelf(_ shelfId: String) {
        loadMoreInShelves(surface: "home", shelfId: shelfId, isDiscover: false, getShelves: { self.homeShelves }, setShelves: { self.homeShelves = $0 })
    }

    var showDiscoverShelves: Bool { discoverGenre.isEmpty && discoverList == "top" }

    func setDiscoverFilter(type: String? = nil, list: String? = nil, genre: String? = nil) {
        if let type { discoverType = type }
        if let list { discoverList = list }
        if let genre { discoverGenre = genre }
        Task { await refreshDiscover(force: true) }
    }

    func refreshDiscover(force: Bool) async {
        if showDiscoverShelves { await refreshDiscoverShelves(type: discoverType, force: force) }
        else { await refreshDiscoverGrid() }
    }

    func refreshDiscoverShelves(type: String, force: Bool) async {
        let existing = type == "series" ? discoverSeriesShelves : discoverMovieShelves
        if !force && !existing.isEmpty { return }
        discoverRefreshTask?.cancel()
        let isSeries = type == "series"
        let specs = isSeries ? TvShelfLogic.discoverSeriesShelfSpecs : TvShelfLogic.discoverMovieShelfSpecs
        discoverRefreshTask = fetchCuratedShelves(surface: isSeries ? "series" : "movies", specs: specs) { [weak self] deduped in
            if isSeries { self?.discoverSeriesShelves = deduped } else { self?.discoverMovieShelves = deduped }
        }
        await discoverRefreshTask?.value
    }

    func loadMoreDiscoverShelf(type: String, shelfId: String) {
        let isSeries = type == "series"
        loadMoreInShelves(
            surface: isSeries ? "series" : "movies",
            shelfId: shelfId,
            isDiscover: true,
            getShelves: { isSeries ? self.discoverSeriesShelves : self.discoverMovieShelves },
            setShelves: { if isSeries { self.discoverSeriesShelves = $0 } else { self.discoverMovieShelves = $0 } }
        )
    }

    private func fetchMergedPage(
        type: String, list: String, genre: String, skip: Int, scopeKey: String, existing: [TvCatalogItem]
    ) async -> (merged: [TvCatalogItem], incomingCount: Int) {
        let incoming = await client.browseCatalog(
            relayUrl: effectiveRelayUrl, type: type, list: list, genre: genre,
            skip: skip, seed: String(catalogSessionSeed), scope: scopeKey
        )
        return (TvShelfLogic.mergePageItems(existing: existing, incoming: incoming), incoming.count)
    }

    func refreshDiscoverGrid() async {
        discoverGridBusy = true
        discoverGridSkip = 0
        discoverGridHasMore = true
        let page = await fetchMergedPage(
            type: discoverType, list: discoverList == "popular" ? "top" : discoverList, genre: discoverGenre,
            skip: 0, scopeKey: "discover_grid:\(discoverType):\(discoverList):\(discoverGenre):skip:0", existing: []
        )
        discoverGridItems = page.merged
        discoverGridSkip = page.incomingCount
        discoverGridHasMore = page.incomingCount >= 20
        discoverGridBusy = false
    }

    func loadMoreDiscoverGrid() {
        guard !discoverGridBusy, !discoverGridLoadingMore, discoverGridHasMore else { return }
        discoverGridLoadingMore = true
        let (skip, type, rawList, genre) = (discoverGridSkip, discoverType, discoverList, discoverGenre)
        Task {
            let page = await fetchMergedPage(
                type: type, list: rawList == "popular" ? "top" : rawList, genre: genre, skip: skip,
                scopeKey: "discover_grid:\(type):\(rawList):\(genre):skip:\(skip)", existing: discoverGridItems
            )
            discoverGridHasMore = page.incomingCount > 0 && page.merged.count > discoverGridItems.count
            discoverGridItems = page.merged
            discoverGridSkip = skip + page.incomingCount
            discoverGridLoadingMore = false
        }
    }

    func openShelfBrowse(shelf: TvCatalogShelf) {
        shelfBrowseTitle = shelf.title
        shelfBrowseItems = shelf.items
        shelfBrowseBusy = shelf.items.isEmpty
        shelfBrowseLoadingMore = false
        shelfBrowseHasMore = true
        shelfBrowseMeta = (shelf.id, shelf.type, shelf.list, shelf.genre, shelf.nextSkip)
        pushRoute(.shelfBrowse(shelfId: shelf.id, title: shelf.title, type: shelf.type, list: shelf.list, genre: shelf.genre))
        if shelf.items.count < 40 { loadMoreShelfBrowse() }
    }

    func loadMoreShelfBrowse() {
        guard !shelfBrowseLoadingMore, shelfBrowseHasMore else { return }
        shelfBrowseLoadingMore = true
        let meta = shelfBrowseMeta
        Task {
            let page = await fetchMergedPage(
                type: meta.type, list: meta.list, genre: meta.genre, skip: meta.nextSkip,
                scopeKey: "browse:\(meta.id):skip:\(meta.nextSkip)", existing: shelfBrowseItems
            )
            shelfBrowseHasMore = page.incomingCount > 0 && page.merged.count > shelfBrowseItems.count
            shelfBrowseItems = page.merged
            shelfBrowseMeta.nextSkip = meta.nextSkip + page.incomingCount
            shelfBrowseBusy = false
            shelfBrowseLoadingMore = false
        }
    }

    private func titleRouteKey(imdbId: String, type: String) -> String {
        let normType = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        let normImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        return "\(normType):\(normImdb.isEmpty ? imdbId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : normImdb)"
    }

    private func isCurrentDetailRoute(key: String) -> Bool {
        guard case let .titleDetail(routeImdb, routeType, _, _, _, _, _, _) = currentRoute else { return false }
        return titleRouteKey(imdbId: routeImdb, type: routeType) == key
    }

    private func storeInCache<T>(_ value: T, forKey key: String, cache: inout [String: T], order: inout [String]) {
        if cache[key] == nil {
            order.append(key)
            while order.count > Self.titleCacheLimit { cache.removeValue(forKey: order.removeFirst()) }
        }
        cache[key] = value
    }

    private func loadSimilarForCurrentTitle(routeKey: String, imdbId: String, type: String, title: String, genres: [String], year: Int?) {
        activeSimilarTask?.cancel()
        similarLoading = true
        let relay = effectiveRelayUrl
        let normType = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let seed = String(catalogSessionSeed)

        activeSimilarTask = Task { [weak self, client] in
            guard let self else { return }
            let engine = await client.fetchSimilarCatalog(
                relayUrl: relay,
                imdbId: cleanImdb.isEmpty ? "fallback" : cleanImdb,
                type: normType,
                limit: 18,
                genres: genres,
                title: title,
                year: year,
                seed: seed
            )
            guard !Task.isCancelled, self.activeDetailRouteKey == routeKey, self.isCurrentDetailRoute(key: routeKey) else { return }
            let items = engine?.items ?? []
            if !items.isEmpty && TvSimilarTitlesLogic.canPinSimilar(engineProvisional: engine?.provisional) {
                self.storeInCache(items, forKey: routeKey, cache: &self.similarCache, order: &self.similarCacheOrder)
            }
            self.similarItems = items
            self.similarLoading = false
        }
    }

    func ensureTitleDetailLoaded(imdbId: String, type: String, fallbackTitle: String = "", year: Int? = nil) {
        let routeKey = titleRouteKey(imdbId: imdbId, type: type)
        if activeDetailRouteKey == routeKey, (detailData != nil || detailLoading), (!similarItems.isEmpty || similarLoading || detailLoading) {
            return
        }

        detailRequest.cancel()
        activeSimilarTask?.cancel()
        activeDetailRouteKey = routeKey
        detailUnanswered = false
        sourcesCandidates = []

        if let cachedDetail = detailCache[routeKey] {
            detailData = cachedDetail
            detailLoading = false
            if let cachedSimilar = similarCache[routeKey] {
                similarItems = cachedSimilar
                similarLoading = false
            } else {
                similarItems = []
                loadSimilarForCurrentTitle(
                    routeKey: routeKey, imdbId: imdbId,
                    type: cachedDetail.type.isEmpty ? type : cachedDetail.type,
                    title: cachedDetail.title.isEmpty ? fallbackTitle : cachedDetail.title,
                    genres: cachedDetail.genres, year: cachedDetail.year ?? year
                )
            }
            return
        }

        detailData = nil
        detailLoading = true
        similarItems = similarCache[routeKey] ?? []
        similarLoading = false

        let relay = effectiveRelayUrl
        detailRequest.start { [client] in
            await client.fetchTitleDetail(relayUrl: relay, imdbId: imdbId, type: type)
        } finish: { [weak self] loaded in
            guard let self, self.activeDetailRouteKey == routeKey, self.isCurrentDetailRoute(key: routeKey) else { return }
            if let loaded {
                self.storeInCache(loaded, forKey: routeKey, cache: &self.detailCache, order: &self.detailCacheOrder)
                self.detailData = loaded
            }
            self.detailLoading = false
            self.detailUnanswered = loaded == nil
            if self.similarCache[routeKey] == nil {
                self.loadSimilarForCurrentTitle(
                    routeKey: routeKey, imdbId: imdbId, type: loaded?.type ?? type,
                    title: loaded?.title ?? fallbackTitle, genres: loaded?.genres ?? [], year: loaded?.year ?? year
                )
            }
        }
    }

    func openTitleDetail(item: TvCatalogItem, initialSeason: Int? = nil, initialEpisode: Int? = nil) {
        titlesLeftForSimilar.remove(item.imdbId)
        pushRoute(.titleDetail(
            imdbId: item.imdbId, type: item.type, fallbackTitle: item.title, year: item.year,
            posterUrl: item.poster, backdropUrl: item.backdrop, initialSeason: initialSeason, initialEpisode: initialEpisode
        ))
        ensureTitleDetailLoaded(imdbId: item.imdbId, type: item.type, fallbackTitle: item.title, year: item.year)
    }

    func openSimilarTitle(_ item: TvCatalogItem, from imdbId: String) {
        openTitleDetail(item: item)
        titlesLeftForSimilar.insert(imdbId)
    }

    func openSourcesPicker(imdbId: String, type: String, title: String, year: Int?, season: Int?, episode: Int?) {
        showSourcesSheet = true
        sourcesBusy = true
        sourcesUnanswered = false
        sourcesCandidates = []
        let relay = effectiveRelayUrl
        // Indexers are slower than the relay itself, so keep a 20s deadline.
        sourcesRequest.start(deadline: .seconds(20)) { [client] in
            await client.searchSources(relayUrl: relay, imdbId: imdbId, type: type, title: title, year: year, season: season, episode: episode)
        } finish: { [weak self] found in
            self?.sourcesCandidates = found ?? []
            self?.sourcesUnanswered = found == nil
            self?.sourcesBusy = false
        }
    }

    func playerSources(for session: TvPlaybackSession) -> (() async -> [TvStreamCandidate]?)? {
        guard session.kind != "external_video", !session.imdbId.isEmpty, let relay = effectiveRelayUrl else { return nil }
        return { [client] in
            await client.searchSources(
                relayUrl: relay, imdbId: session.imdbId, type: session.mediaType,
                title: TvRecentWatchLogic.stripEpisodeSuffix(session.title),
                year: session.year, season: session.season, episode: session.episode
            )
        }
    }

    func switchSource(of session: TvPlaybackSession, to candidate: TvStreamCandidate, positionMs: Int64) {
        playCatalogTitle(
            imdbId: session.imdbId, type: session.mediaType, title: session.title, year: session.year,
            season: session.season, episode: session.episode, backdropUrl: session.backdropUrl,
            candidateId: candidate.id, directStreamUrl: candidate.streamUrl.isEmpty ? nil : candidate.streamUrl,
            providerOverride: candidate.provider, explicitStartPositionMs: positionMs
        )
    }

    func clearVideoQueue() {
        seriesQueueHydrationTask?.cancel()
        seriesQueueHydrationTask = nil
        videoQueue = []
        videoQueueIndex = nil
    }

    private func matchingLocalSeriesEntries(imdbId: String, baseTitle: String) -> [TvLibraryEntry] {
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let normTitle = TvRecentWatchLogic.stripEpisodeSuffix(baseTitle).lowercased()
        return libraryEntries.filter { entry in
            guard entry.isSeries else { return false }
            if !cleanImdb.isEmpty, let entryImdb = TvArtworkURL.extractImdbId(entry.mediaId) {
                return TvRecentWatchLogic.normalizeImdbId(entryImdb) == cleanImdb
            }
            return !normTitle.isEmpty && TvRecentWatchLogic.stripEpisodeSuffix(entry.title).lowercased() == normTitle
        }
    }

    private func applySeriesQueue(
        imdbId: String, seriesTitle: String, year: Int?, fallbackBackdrop: String,
        season: Int, episode: Int, catalogEpisodes: [TvCatalogEpisode], preferredLocalEntry: TvLibraryEntry?
    ) {
        let built = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: imdbId, seriesTitle: seriesTitle, year: year, fallbackBackdrop: fallbackBackdrop,
            startingSeason: season, startingEpisode: episode, catalogEpisodes: catalogEpisodes,
            localEntries: matchingLocalSeriesEntries(imdbId: imdbId, baseTitle: seriesTitle),
            preferredCurrentEntry: preferredLocalEntry
        )
        videoQueue = built.items
        videoQueueIndex = built.startIndex
    }

    private func configureSeriesQueue(
        imdbId: String, seriesTitle: String, year: Int?, fallbackBackdrop: String,
        season: Int, episode: Int, preferredLocalEntry: TvLibraryEntry? = nil
    ) {
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let loadedCatalogEpisodes: [TvCatalogEpisode] = (detailData != nil && !cleanImdb.isEmpty && TvRecentWatchLogic.normalizeImdbId(detailData?.imdbId ?? "") == cleanImdb)
            ? (detailData?.episodes ?? []) : []
        applySeriesQueue(
            imdbId: cleanImdb, seriesTitle: seriesTitle, year: year, fallbackBackdrop: fallbackBackdrop,
            season: season, episode: episode, catalogEpisodes: loadedCatalogEpisodes, preferredLocalEntry: preferredLocalEntry
        )
        guard !cleanImdb.isEmpty && loadedCatalogEpisodes.isEmpty else { return }
        seriesQueueHydrationTask?.cancel()
        let relay = effectiveRelayUrl
        seriesQueueHydrationTask = Task { [weak self] in
            guard let self,
                  let detail = await self.client.fetchTitleDetail(relayUrl: relay, imdbId: cleanImdb, type: "series"),
                  !detail.episodes.isEmpty, !Task.isCancelled,
                  let current = self.activePlayback,
                  TvRecentWatchLogic.normalizeImdbId(current.imdbId) == cleanImdb,
                  current.season == season, current.episode == episode else { return }
            self.applySeriesQueue(
                imdbId: cleanImdb,
                seriesTitle: detail.title.isEmpty ? seriesTitle : detail.title,
                year: detail.year ?? year,
                fallbackBackdrop: detail.backdrop.isEmpty ? fallbackBackdrop : detail.backdrop,
                season: season, episode: episode, catalogEpisodes: detail.episodes, preferredLocalEntry: preferredLocalEntry
            )
        }
    }

    func shuffleSeries(imdbId: String, title: String, year: Int?, backdropUrl: String) {
        let episodes = TvDetailLogic.shuffleable(detailData?.episodes ?? [], now: Date())
        guard let first = episodes.first else { return }
        seriesQueueHydrationTask?.cancel()
        let allowed = Set(episodes.map(\.id))
        videoQueue = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: imdbId, seriesTitle: title, year: year, fallbackBackdrop: backdropUrl,
            startingSeason: first.season, startingEpisode: first.episode, catalogEpisodes: episodes,
            localEntries: matchingLocalSeriesEntries(imdbId: imdbId, baseTitle: title)
        ).items.filter { allowed.contains($0.id) }.shuffled()
        playQueueItem(at: 0)
    }

    func playNextInQueue() {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx + 1) else { return }
        activeVideoController?.pause()
        playQueueItem(at: idx + 1)
    }

    private func playQueueItem(at index: Int) {
        guard videoQueue.indices.contains(index) else { return }
        videoQueueIndex = index
        let next = videoQueue[index]
        if let local = next.libraryEntry {
            playLibraryEntry(local, explicitStartPositionMs: 0, preserveQueue: true)
            return
        }
        playCatalogTitle(
            imdbId: next.imdbId, type: next.mediaType, title: next.title, year: next.year,
            season: next.season, episode: next.episode, backdropUrl: next.backdropUrl,
            explicitStartPositionMs: 0, preserveQueue: true
        )
    }

    func playCatalogTitle(
        imdbId: String, type: String, title: String, year: Int?, season: Int?, episode: Int?,
        backdropUrl: String, candidateId: String? = nil, directStreamUrl: String? = nil,
        providerOverride: String? = nil, explicitStartPositionMs: Int64? = nil, preserveQueue: Bool = false
    ) {
        let baseTitle = TvRecentWatchLogic.stripEpisodeSuffix(title)
        let isSeries = type.lowercased() == "series" || (season != nil && episode != nil)
        let epSuffix = (season != nil && episode != nil) ? String(format: "S%02dE%02d", season ?? 1, episode ?? 1) : nil
        let displayTitle = epSuffix.map { "\(baseTitle) \($0)" } ?? baseTitle
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let targetImdb = cleanImdb.isEmpty ? imdbId : cleanImdb
        let recentId = "cat:\(targetImdb)"
        let resumeMs = explicitStartPositionMs ?? TvRecentWatchLogic.resumePositionMs(
            items: recentlyWatched, id: recentId, imdbId: cleanImdb, season: season, episode: episode
        )

        func prepareAndStart(provider: String, streamUrl: String) {
            if !preserveQueue {
                if isSeries, let s = season, let e = episode {
                    configureSeriesQueue(imdbId: targetImdb, seriesTitle: baseTitle, year: year, fallbackBackdrop: backdropUrl, season: s, episode: e)
                } else {
                    clearVideoQueue()
                }
            }
            startPlaybackSession(TvPlaybackSession(
                recentWatchId: recentId, kind: "catalog", title: displayTitle,
                subtitle: [epSuffix, provider.isEmpty ? nil : provider].compactMap { $0 }.joined(separator: " · "),
                imdbId: targetImdb, mediaType: type, year: year, season: season, episode: episode,
                provider: provider.isEmpty ? "Relay" : provider, streamUrl: streamUrl,
                backdropUrl: backdropUrl, startPositionMs: resumeMs
            ))
        }

        if let direct = directStreamUrl, !direct.isEmpty {
            prepareAndStart(provider: providerOverride ?? "", streamUrl: direct)
            return
        }

        if candidateId == nil, let local = libraryEntries.first(where: {
            TvArtworkURL.extractImdbId($0.mediaId) == TvArtworkURL.extractImdbId(imdbId)
                && (season == nil || $0.season == season) && (episode == nil || $0.episode == episode)
        }) {
            if !preserveQueue {
                if isSeries, let s = season, let e = episode {
                    configureSeriesQueue(imdbId: targetImdb, seriesTitle: baseTitle, year: year, fallbackBackdrop: backdropUrl, season: s, episode: e)
                } else {
                    clearVideoQueue()
                }
            }
            playLibraryEntry(local, explicitStartPositionMs: resumeMs > 0 ? resumeMs : explicitStartPositionMs, preserveQueue: true)
            return
        }

        streamRequest?.cancel()
        playBusy = true
        let relay = effectiveRelayUrl
        streamRequest = Task {
            let resolved = await client.resolveStreamPlay(
                relayUrl: relay, imdbId: targetImdb, type: type, title: baseTitle,
                year: year, season: season, episode: episode, candidateId: candidateId
            )
            guard !Task.isCancelled else { return }
            streamRequest = nil
            playBusy = false
            if let resolved {
                prepareAndStart(provider: resolved.provider, streamUrl: resolved.streamUrl)
            } else {
                if preserveQueue { finishVideo() }
                showToast("Connect a PearTube Relay in Account or Providers to stream this title.", isError: true)
            }
        }
    }

    func playLibraryEntry(_ entry: TvLibraryEntry, explicitStartPositionMs: Int64? = nil, preserveQueue: Bool = false) {
        if entry.isAudio {
            let album = TvBrowseLogic.albums(libraryEntries).first { $0.entries.contains(entry) }
            let tracks = (album?.entries ?? [entry]).map { e in
                let meta = TvMusicCastLogic.parseMetadata(
                    title: e.trackTitle.isEmpty ? e.title : e.trackTitle, artist: e.artist,
                    album: e.album.isEmpty ? e.title : e.album, artUrl: e.artUrl, entryKey: e.key
                )
                return TvMusicTrack(
                    id: e.key, entryKey: e.key, title: meta.title, artist: meta.artist, album: meta.album,
                    artUrl: meta.artUrl, streamUrl: e.streamUrl, seed: meta.seed, monogram: meta.monogram
                )
            }
            stopPlayback()
            musicPlayer.playLibraryTracks(tracks, startIndex: tracks.firstIndex { $0.entryKey == entry.key } ?? 0, expanded: false)
            if let cur = musicPlayer.state.currentTrack { showToast("Now playing · \(cur.title)") }
            return
        }
        let recentId = "lib:\(entry.key)"
        let imdb = TvArtworkURL.extractImdbId(entry.mediaId) ?? ""
        let backdrop = TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: imdb, relayUrl: effectiveRelayUrl)
        let resumeMs = explicitStartPositionMs ?? TvRecentWatchLogic.resumePositionMs(
            items: recentlyWatched, id: recentId, imdbId: imdb, season: entry.season, episode: entry.episode, entryKey: entry.key
        )
        if !preserveQueue {
            if entry.isSeries, let s = entry.season, let e = entry.episode {
                configureSeriesQueue(
                    imdbId: imdb, seriesTitle: entry.title, year: Int(entry.year), fallbackBackdrop: backdrop,
                    season: s, episode: e, preferredLocalEntry: entry
                )
            } else {
                clearVideoQueue()
            }
        }
        startPlaybackSession(TvPlaybackSession(
            recentWatchId: recentId, kind: "library", title: entry.title,
            subtitle: entry.episodeLabel.isEmpty ? entry.year : entry.episodeLabel,
            imdbId: imdb, mediaType: entry.isSeries ? "series" : "movie", entryKey: entry.key,
            year: Int(entry.year), season: entry.season, episode: entry.episode,
            provider: "Library", streamUrl: entry.streamUrl, backdropUrl: backdrop, startPositionMs: resumeMs
        ))
    }

    func startPlaybackSession(_ session: TvPlaybackSession) {
        guard activePlayback?.id != session.id else { return }
        cancelStreamRequest()
        saveVideoPosition()
        videoPresentation.start(sessionID: session.id)
        musicPlayer.stop()
        showSourcesSheet = false
        recordRecentWatch(makeRecentWatch(session: session, positionMs: session.startPositionMs, durationMs: 0))
        activePlayback = session
    }

    func updatePlaybackProgress(session: TvPlaybackSession, positionMs: Int64, durationMs: Int64) {
        let furthest = TvChapterNav.recordFurthest(
            furthestPositions, key: session.recentWatchId, positionMs: positionMs,
            now: Int64(Date().timeIntervalSince1970 * 1000.0)
        )
        if furthest != furthestPositions {
            furthestPositions = furthest
            saveFurthestPositions(furthest)
        }
        recordRecentWatch(makeRecentWatch(session: session, positionMs: max(0, positionMs), durationMs: max(0, durationMs)))
    }

    private func makeRecentWatch(session: TvPlaybackSession, positionMs: Int64, durationMs: Int64) -> TvRecentWatchItem {
        TvRecentWatchItem(
            id: session.recentWatchId, kind: session.kind, title: session.title, subtitle: session.subtitle,
            imdbId: session.imdbId, mediaType: session.mediaType, entryKey: session.entryKey,
            backdropUrl: session.backdropUrl, year: session.year, season: session.season, episode: session.episode,
            positionMs: positionMs, durationMs: durationMs, watchedAtMs: Int64(Date().timeIntervalSince1970 * 1000.0)
        )
    }

    private func cancelStreamRequest() {
        streamRequest?.cancel()
        streamRequest = nil
        playBusy = false
    }

    private func saveVideoPosition() {
        guard let session = activePlayback, let controller = activeVideoController else { return }
        activeVideoController = nil
        if controller.positionMs > 0 {
            updatePlaybackProgress(session: session, positionMs: controller.positionMs, durationMs: controller.durationMs)
        }
    }

    private func finishVideo() {
        saveVideoPosition()
        activePlayback = nil
        videoPresentation.expand()
    }

    func stopPlayback(cancelPending: Bool = true) {
        if cancelPending { cancelStreamRequest() }
        clearVideoQueue()
        finishVideo()
    }

    func submitSearch(_ rawQuery: String? = nil) {
        let q = (rawQuery ?? searchQuery).trimmingCharacters(in: .whitespacesAndNewlines)
        searchQuery = q
        guard !q.isEmpty else { clearSearchQuery(); return }
        recordSearchHistory(q)
        searchedQuery = q
        searchResults = []
        searchUnanswered = false
        searchBusy = true
        let relay = effectiveRelayUrl
        searchRequest.start { [client] in
            await client.searchCatalog(relayUrl: relay, query: q)
        } finish: { [weak self] found in
            self?.searchResults = TvShelfLogic.mergePageItems(existing: [], incoming: found ?? [])
            self?.searchUnanswered = found == nil
            self?.searchBusy = false
        }
    }

    func clearSearchQuery() {
        searchRequest.cancel()
        searchQuery = ""
        searchedQuery = ""
        searchResults = []
        searchUnanswered = false
        searchBusy = false
    }

    func recordSearchHistory(_ rawQuery: String) {
        let next = TvSearchHistoryLogic.record(existing: searchHistory, rawQuery: rawQuery)
        if next != searchHistory { searchHistory = next; saveSearchHistory(next) }
    }

    func removeSearchHistory(_ query: String) {
        searchHistory = TvSearchHistoryLogic.remove(existing: searchHistory, query: query)
        saveSearchHistory(searchHistory)
    }

    func clearSearchHistory() {
        searchHistory = []
        saveSearchHistory([])
        showToast("Search history cleared")
    }

    func recordRecentWatch(_ item: TvRecentWatchItem) {
        recentlyWatched = TvRecentWatchLogic.upsert(existing: recentlyWatched, incoming: item)
        saveRecentlyWatched(recentlyWatched)
    }

    func removeRecentWatch(_ id: String) {
        recentlyWatched = TvRecentWatchLogic.remove(existing: recentlyWatched, id: id)
        saveRecentlyWatched(recentlyWatched)
    }

    func clearRecentWatchHistory() {
        recentlyWatched = []
        saveRecentlyWatched([])
        furthestPositions = [:]
        saveFurthestPositions([:])
        showToast("Watch history cleared")
    }

    func openWatchHistory() { pushRoute(.watchHistory) }

    func openRecentWatch(_ item: TvRecentWatchItem) {
        let resumeMs = TvRecentWatchLogic.resumePositionMs(item: item)
        if item.kind == "library", let matched = libraryEntries.first(where: { $0.key == item.entryKey }) {
            playLibraryEntry(matched, explicitStartPositionMs: resumeMs)
            return
        }
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(item.imdbId)
        if !cleanImdb.isEmpty {
            let isSeries = item.mediaType.lowercased() == "series" || (item.season != nil && item.episode != nil)
            playCatalogTitle(
                imdbId: cleanImdb, type: isSeries ? "series" : "movie",
                title: TvRecentWatchLogic.stripEpisodeSuffix(item.title), year: item.year,
                season: isSeries ? (item.season ?? 1) : nil, episode: isSeries ? (item.episode ?? 1) : nil,
                backdropUrl: item.backdropUrl, explicitStartPositionMs: resumeMs
            )
            return
        }
        openRecentWatchDetails(item)
    }

    func openRecentWatchDetails(_ item: TvRecentWatchItem) {
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(item.imdbId)
        if !cleanImdb.isEmpty {
            let isSeries = item.mediaType.lowercased() == "series" || (item.season != nil && item.episode != nil)
            openTitleDetail(
                item: TvCatalogItem(
                    id: "imdb:\(cleanImdb)", imdbId: cleanImdb, type: isSeries ? "series" : "movie",
                    title: TvRecentWatchLogic.stripEpisodeSuffix(item.title), year: item.year, backdrop: item.backdropUrl
                ),
                initialSeason: item.season, initialEpisode: item.episode
            )
            return
        }
        if item.kind == "library", let matched = libraryEntries.first(where: { $0.key == item.entryKey }) {
            playLibraryEntry(matched)
        }
    }

    private var recentWatchFile: URL { storageDir.appendingPathComponent("recently-watched.json") }
    private var searchHistoryFile: URL { storageDir.appendingPathComponent("search-history.json") }
    private var furthestPositionsFile: URL { storageDir.appendingPathComponent("furthest-positions.json") }

    private func readFileData(_ url: URL) -> Data? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        do { return try Data(contentsOf: url) }
        catch { Self.log.debug("readFileData(\(url.lastPathComponent, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)"); return nil }
    }

    private func writeFileData(_ data: Data?, to url: URL) {
        guard let data else { return }
        do { try data.write(to: url, options: .atomic) }
        catch { Self.log.error("writeFileData(\(url.lastPathComponent, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)") }
    }

    private func loadRecentlyWatched() -> [TvRecentWatchItem] { TvRecentWatchLogic.decodeJSON(readFileData(recentWatchFile)) }
    private func saveRecentlyWatched(_ items: [TvRecentWatchItem]) { writeFileData(TvRecentWatchLogic.encodeJSON(items), to: recentWatchFile) }
    private func loadSearchHistory() -> [TvSearchHistoryEntry] { TvSearchHistoryLogic.decodeJSON(readFileData(searchHistoryFile)) }
    private func saveSearchHistory(_ items: [TvSearchHistoryEntry]) { writeFileData(TvSearchHistoryLogic.encodeJSON(items), to: searchHistoryFile) }

    private func loadFurthestPositions() -> [String: TvFurthestPosition] {
        guard let data = readFileData(furthestPositionsFile) else { return [:] }
        do { return try JSONDecoder().decode([String: TvFurthestPosition].self, from: data) }
        catch { Self.log.debug("decode furthestPositions failed: \(error.localizedDescription, privacy: .public)"); return [:] }
    }

    private func saveFurthestPositions(_ store: [String: TvFurthestPosition]) {
        do { writeFileData(try JSONEncoder().encode(store), to: furthestPositionsFile) }
        catch { Self.log.error("encode furthestPositions failed: \(error.localizedDescription, privacy: .public)") }
    }
}
