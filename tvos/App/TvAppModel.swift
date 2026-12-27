import Foundation
import SwiftUI
import TVPlayerUI

// MARK: - Navigation & Stage Models

enum TvTab: String, CaseIterable, Identifiable, Hashable {
    case home = "Home"
    case watch = "Watch"
    case listen = "Listen"
    case discover = "Discover"
    case search = "Search"
    case account = "Account"
    case providers = "Providers"

    /// Text tabs in the top bar. Account and Providers share the account icon.
    static let bar: [TvTab] = [.home, .watch, .listen, .discover, .search]

    var id: String { rawValue }
    var label: String { rawValue }
}

enum TvLibraryFilter: String, CaseIterable, Identifiable {
    case movies = "Movies"
    case shows = "TV Shows"
    case clips = "Clips"
    case history = "History"

    var id: String { rawValue }
    var label: String { rawValue }
}

enum TvRoute: Hashable {
    case titleDetail(
        imdbId: String,
        type: String,
        fallbackTitle: String,
        year: Int?,
        posterUrl: String,
        backdropUrl: String,
        initialSeason: Int? = nil,
        initialEpisode: Int? = nil
    )
    case shelfBrowse(
        shelfId: String,
        title: String,
        type: String,
        list: String,
        genre: String
    )
    case watchHistory
    /// An album's tracks or a show's saved episodes, by `TvLibraryCollection.id`.
    case collection(id: String)

    /// Screens that keep their scroll position and card while another one covers them.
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
    var logoUrl: String = ""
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
    let kind: String // "library" | "catalog" | "external_video"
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

// MARK: - Live Wall-Clock Ticker

@MainActor
final class TvClockTicker: ObservableObject {
    @Published private(set) var now: Date = Date()
    private var timer: Timer?

    var is24Hour: Bool {
        let fmt = DateFormatter.dateFormat(fromTemplate: "j", options: 0, locale: .current) ?? ""
        return !fmt.contains("a")
    }

    var wallClockText: String {
        TvClockLogic.formatWallClock(date: now, is24Hour: is24Hour)
    }

    func endsAtText(remainingMs: Int64?) -> String? {
        guard let remainingMs, remainingMs > 0 else { return nil }
        return TvClockLogic.formatEndsAt(now: now, remainingMs: remainingMs, is24Hour: is24Hour)
    }

    init() {
        timer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.now = Date()
            }
        }
    }

    deinit {
        timer?.invalidate()
    }
}

// MARK: - Main tvOS App ViewModel

@MainActor
final class TvAppModel: ObservableObject {
    // Navigation
    @Published var activeTab: TvTab = .home
    @Published var routeStack: [TvRoute] = []
    @Published private(set) var activePlayback: TvPlaybackSession?
    let videoPresentation = TVPlayer()
    weak var activeVideoController: TvPlayerController?

    // Dedicated Music Player & LAN Cast Receiver
    let musicPlayer = TvMusicPlayerController()
    let castReceiver = TvCastReceiverServer()

    // Banners & Notices
    @Published var notice: String?
    @Published var noticeIsError: Bool = false
    @Published var playBusy: Bool = false

    // Continuous Video Playback Queue
    @Published var videoQueue: [TvVideoQueueItem] = []
    @Published var videoQueueIndex: Int?

    var hasNextInQueue: Bool { nextQueuedItem != nil }
    var nextQueuedItem: TvVideoQueueItem? {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx + 1) else { return nil }
        return videoQueue[idx + 1]
    }

    // Relay & Library
    @Published var relayUrl: String = ""
    @Published private(set) var detectedLocalRelayUrl: String?
    @Published var relayStatus = TvRelayStatus(connected: false, peers: 0, version: "", debridCount: 0, indexerCount: 0)
    @Published var libraryEntries: [TvLibraryEntry] = []
    @Published var libraryFilter: TvLibraryFilter = .movies
    let relayDiscovery = TvRelayDiscovery()

    // Home 20 Curated Zero-Duplicate Shelves
    @Published var homeShelves: [TvCatalogShelf] = []
    /// True from the first frame: nothing has been asked yet, so an empty Home is not an error.
    @Published private(set) var homeLoading: Bool = true

    // Discover (16 Movie / 14 Series Shelves + 7-Column Infinite Grid)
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

    // Shelf Browse ("See All" 7-Column Infinite Grid)
    @Published var shelfBrowseTitle: String = ""
    @Published var shelfBrowseItems: [TvCatalogItem] = []
    @Published var shelfBrowseBusy: Bool = false
    @Published var shelfBrowseLoadingMore: Bool = false
    @Published var shelfBrowseHasMore: Bool = true
    private var shelfBrowseMeta: (id: String, type: String, list: String, genre: String, nextSkip: Int) = ("", "movie", "top", "", 0)

    // Title Detail & Sources
    @Published var detailLoading: Bool = false
    /// The title's details did not arrive in time. The page offers Try again.
    @Published private(set) var detailUnanswered: Bool = false
    @Published var detailData: TvCatalogDetail?
    @Published var similarItems: [TvCatalogItem] = []
    @Published var similarLoading: Bool = false
    @Published var sourcesCandidates: [TvStreamCandidate] = []
    @Published var sourcesBusy: Bool = false
    @Published private(set) var sourcesUnanswered: Bool = false
    /// Titles left through "More like this". Back returns to that row on them.
    private(set) var titlesLeftForSimilar: Set<String> = []
    @Published var showSourcesSheet: Bool = false

    // Search & Persistent Search History (40 items)
    @Published var searchQuery: String = ""
    @Published var searchResults: [TvCatalogItem] = []
    @Published var searchBusy: Bool = false
    /// The words `searchResults` belong to; `searchQuery` can already hold newer typing.
    @Published private(set) var searchedQuery: String = ""
    @Published private(set) var searchUnanswered: Bool = false
    @Published private(set) var searchHistory: [TvSearchHistoryEntry] = []

    // Extensive Persistent Watch History (200 items)
    @Published private(set) var recentlyWatched: [TvRecentWatchItem] = []
    /// Furthest positions by recent-watch id. Chapter watched marks read them; resume never does.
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
        try? FileManager.default.createDirectory(at: storageDir, withIntermediateDirectories: true)

        self.relayUrl = UserDefaults.standard.string(forKey: "peartube.tv.relayUrl") ?? ""
        self.recentlyWatched = loadRecentlyWatched()
        self.furthestPositions = loadFurthestPositions()
        self.searchHistory = loadSearchHistory()
    }

    /// The app calls this once. Building a model never opens a port or browses the network.
    func start() {
        relayDiscovery.start()
        configureCastReceiver()
        Task {
            await bootstrap()
        }
    }

    private func configureCastReceiver() {
        castReceiver.onLoad = { [weak self] req in
            self?.receiveCastLoad(req)
        }
        castReceiver.onCommand = { [weak self] cmd in
            self?.receiveCastCommand(cmd)
        }
        castReceiver.stateProvider = { [weak self] in
            guard let self else { return ["status": "idle"] }
            return self.remoteStateDictionary()
        }
        castReceiver.start()
    }

    static func resolveRemoteTab(_ raw: String) -> TvTab? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "home": return .home
        // Phones that know the older tab names still send "library".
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
        let tabs = TvTab.allCases.map { $0.rawValue.lowercased() }
        let currentTabName = activeTab.rawValue.lowercased()
        let canBack = activePlayback != nil || musicPlayer.state.expanded || !routeStack.isEmpty || showSourcesSheet
        let caps = ["dpad", "tabs", "search", "media"]

        if let video = activePlayback {
            let ctrl = activeVideoController
            let isPlaying = ctrl?.isPlaying ?? true
            let posMs = ctrl?.positionMs ?? video.startPositionMs
            let durMs = ctrl?.durationMs ?? 0
            return [
                "status": isPlaying ? "playing" : "paused",
                "playing": isPlaying,
                "buffering": ctrl?.isBuffering ?? false,
                "positionMs": max(0, posMs),
                "durationMs": max(0, durMs),
                "mediaKind": "video",
                "playbackKind": video.kind,
                "expanded": false,
                "entry": [
                    "key": video.entryKey,
                    "title": video.title,
                    "subtitle": video.subtitle
                ],
                "currentTab": currentTabName,
                "tabs": tabs,
                "canGoBack": true,
                "hasActiveVideo": true,
                "hasActiveMusic": musicPlayer.state.isActive,
                "capabilities": caps
            ]
        }

        if musicPlayer.state.isActive {
            var dict = musicPlayer.castStateDictionary()
            dict["playbackKind"] = musicPlayer.state.isCastActive ? "cast" : "local"
            dict["hasNextTrack"] = musicPlayer.state.index + 1 < musicPlayer.state.queue.count
            dict["hasPrevTrack"] = musicPlayer.state.index > 0
            dict["currentTab"] = currentTabName
            dict["tabs"] = tabs
            dict["canGoBack"] = canBack
            dict["hasActiveVideo"] = false
            dict["hasActiveMusic"] = true
            dict["capabilities"] = caps
            return dict
        }

        return [
            "status": "idle",
            "playing": false,
            "buffering": false,
            "positionMs": 0,
            "durationMs": 0,
            "mediaKind": "none",
            "expanded": false,
            "currentTab": currentTabName,
            "tabs": tabs,
            "canGoBack": canBack,
            "hasActiveVideo": false,
            "hasActiveMusic": false,
            "capabilities": caps
        ]
    }

    func receiveCastLoad(_ req: TvCastLoadRequest) {
        if TvMusicCastLogic.isMusicCast(
            mediaKind: req.mediaKind,
            entryId: req.entryId,
            entryKey: req.entryKey,
            title: req.title,
            streamUrl: req.streamUrl
        ) {
            stopPlayback()
            musicPlayer.loadCastMusic(
                streamUrl: req.streamUrl,
                title: req.title,
                artist: req.artist,
                album: req.album,
                artUrl: req.artUrl,
                entryKey: req.entryKey,
                startPositionMs: req.startPositionMs,
                mode: "lan"
            )
            let displayTitle = musicPlayer.state.currentTrack?.title ?? req.title
            showToast("Playing on TV · \(displayTitle)")
            return
        }
        musicPlayer.stop()
        clearVideoQueue()
        startPlaybackSession(
            TvPlaybackSession(
                recentWatchId: "cast:\(req.entryKey.isEmpty ? req.streamUrl : req.entryKey)",
                kind: "cast",
                title: req.title,
                subtitle: "Cast from Phone",
                imdbId: "",
                mediaType: "movie",
                entryKey: req.entryKey,
                year: nil,
                season: nil,
                episode: nil,
                provider: "Cast",
                streamUrl: req.streamUrl,
                backdropUrl: req.artUrl,
                startPositionMs: req.startPositionMs
            )
        )
    }

    func receiveCastCommand(_ cmd: TvCastControlRequest) {
        let action = cmd.action.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !action.isEmpty else { return }

        let hasVideo = activePlayback != nil
        let hasMusic = musicPlayer.state.isActive

        switch action {
        case "play":
            if hasVideo {
                activeVideoController?.play()
            } else if hasMusic && !musicPlayer.state.playing {
                musicPlayer.togglePlayPause()
            }
        case "pause":
            if hasVideo {
                activeVideoController?.pause()
            } else if hasMusic && musicPlayer.state.playing {
                musicPlayer.togglePlayPause()
            }
        case "togglePlay":
            if hasVideo {
                activeVideoController?.togglePlayPause()
            } else if hasMusic {
                musicPlayer.togglePlayPause()
            }
        case "seek":
            guard let pos = cmd.positionMs else { return }
            if hasVideo {
                activeVideoController?.seekTo(positionMs: pos)
            } else if hasMusic {
                musicPlayer.seek(toMs: pos)
            }
        case "skip":
            guard let delta = cmd.deltaMs else { return }
            if hasVideo {
                activeVideoController?.seekBy(deltaMs: delta)
            } else if hasMusic {
                musicPlayer.skip(byMs: delta)
            }
        case "stop":
            if hasVideo {
                stopPlayback()
            } else if hasMusic {
                musicPlayer.stop()
            }
        case "nextTrack":
            if hasMusic { musicPlayer.nextTrack() }
        case "prevTrack":
            if hasMusic { musicPlayer.previousTrack() }
        case "expandMusic":
            if hasMusic { musicPlayer.expand() }
        case "minimizeMusic":
            if hasMusic { musicPlayer.minimize() }
        case "tab":
            if let target = Self.resolveRemoteTab(cmd.value) {
                if musicPlayer.state.expanded { musicPlayer.minimize() }
                selectTab(target)
            }
        case "search":
            let q = (cmd.query.isEmpty ? cmd.value : cmd.query).trimmingCharacters(in: .whitespacesAndNewlines)
            if musicPlayer.state.expanded { musicPlayer.minimize() }
            selectTab(.search)
            if !q.isEmpty {
                submitSearch(q)
            }
        case "home":
            if hasVideo && !videoPresentation.minimized { stopPlayback() }
            if musicPlayer.state.expanded { musicPlayer.minimize() }
            selectTab(.home)
        case "back":
            if hasVideo && !videoPresentation.minimized {
                activeVideoController?.onBack?()
            } else if videoPresentation.controlsVisible {
                videoPresentation.dismissControls()
            } else if musicPlayer.state.expanded {
                musicPlayer.minimize()
            } else {
                _ = navigateBack()
            }
        case "left":
            if hasVideo && !videoPresentation.minimized {
                activeVideoController?.seekBy(deltaMs: -10_000)
            } else if musicPlayer.state.expanded {
                musicPlayer.previousTrack()
            } else {
                stepActiveTab(by: -1)
            }
        case "right":
            if hasVideo && !videoPresentation.minimized {
                activeVideoController?.seekBy(deltaMs: 10_000)
            } else if musicPlayer.state.expanded {
                musicPlayer.nextTrack()
            } else {
                stepActiveTab(by: 1)
            }
        case "up":
            if hasMusic && !musicPlayer.state.expanded && !hasVideo {
                musicPlayer.expand()
            } else if (!hasVideo || videoPresentation.minimized) && !routeStack.isEmpty {
                _ = navigateBack()
            }
        case "down":
            if musicPlayer.state.expanded {
                musicPlayer.minimize()
            }
        case "select", "enter", "ok":
            if hasVideo {
                activeVideoController?.togglePlayPause()
            } else if hasMusic {
                musicPlayer.togglePlayPause()
            }
        default:
            _ = musicPlayer.handleCastCommand(action: action, positionMs: cmd.positionMs, deltaMs: cmd.deltaMs)
        }
    }

    private func stepActiveTab(by delta: Int) {
        let all = TvTab.allCases
        guard let idx = all.firstIndex(of: activeTab), !all.isEmpty else { return }
        let nextIdx = (idx + delta + all.count) % all.count
        selectTab(all[nextIdx])
    }

    func bootstrap() async {
        await loadHome(force: false)
    }

    /// Checks the relay, then loads the shelves. Home counts as loading until both end, however they end.
    /// The newest call replaces an older one, and only the newest ends the loading state.
    /// False when a newer load replaced this one.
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

    // MARK: Navigation

    func selectTab(_ tab: TvTab) {
        videoPresentation.dismissControls()
        showSourcesSheet = false
        activeTab = tab
        routeStack.removeAll()
        detailRequest.cancel()
        activeSimilarTask?.cancel()
        activeDetailRouteKey = ""
        if tab == .discover {
            Task { await refreshDiscover(force: false) }
        } else if tab == .watch || tab == .listen {
            Task { await refreshRelayAndLibrary() }
        }
    }

    var canNavigateBack: Bool {
        showSourcesSheet || !routeStack.isEmpty || activeTab != .home
    }

    func showCastHelp() {
        showToast("Open PearTube on your phone, tap Cast and pick “\(castReceiver.deviceName)”.")
    }

    func pushRoute(_ route: TvRoute) {
        routeStack.append(route)
    }

    @discardableResult
    func navigateBack() -> Bool {
        if showSourcesSheet {
            showSourcesSheet = false
            return true
        }
        if !routeStack.isEmpty {
            routeStack.removeLast()
            if case let .titleDetail(imdbId, type, fallbackTitle, year, _, _, _, _) = currentRoute {
                ensureTitleDetailLoaded(
                    imdbId: imdbId,
                    type: type,
                    fallbackTitle: fallbackTitle,
                    year: year
                )
            } else {
                detailRequest.cancel()
                activeSimilarTask?.cancel()
                activeDetailRouteKey = ""
            }
            return true
        }
        if activeTab != .home {
            activeTab = .home
            return true
        }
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

    // MARK: Relay & Library

    func saveRelayUrl(_ raw: String) {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        relayUrl = clean
        UserDefaults.standard.set(clean, forKey: "peartube.tv.relayUrl")
        Task {
            guard await loadHome(force: true) else { return }
            showToast(
                relayStatus.connected ? "Connected to PearTube Relay" : (clean.isEmpty ? "Using public catalog mode" : "Relay unreachable — using public catalog"),
                isError: !relayStatus.connected && !clean.isEmpty
            )
        }
    }

    /// Checks the relay and reads its library. A newer call replaces the check of an older one,
    /// and each call returns when the newest check has ended.
    func refreshRelayAndLibrary() async {
        relayCheck?.cancel()
        relayCheck = Task { await checkRelay() }
        while let newest = relayCheck {
            await newest.value
            if newest == relayCheck { return }
        }
    }

    /// Only [refreshRelayAndLibrary] calls this. A replaced check is cancelled and writes nothing.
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
            if status.connected {
                connectedStatus = status
                activeUrl = url
                break
            }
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

    // MARK: Home 20 Curated Zero-Duplicate Shelves

    private func refreshHomeShelves(force: Bool) async {
        if !force && !homeShelves.isEmpty { return }
        homeRefreshTask?.cancel()
        let relay = effectiveRelayUrl
        let specs = TvShelfLogic.homeShelfSpecs

        homeRefreshTask = Task {
            var collected: [String: [TvCatalogItem]] = [:]
            let batchSize = 4
            for start in stride(from: 0, to: specs.count, by: batchSize) {
                let batch = Array(specs[start..<min(start + batchSize, specs.count)])
                let results = await withTaskGroup(of: (String, [TvCatalogItem]).self) { group in
                    for spec in batch {
                        group.addTask { [client] in
                            let items = await client.browseCatalog(
                                relayUrl: relay,
                                type: spec.type,
                                list: spec.list,
                                genre: spec.genre,
                                skip: 0
                            )
                            return (spec.id, items)
                        }
                    }
                    var batchOut: [(String, [TvCatalogItem])] = []
                    for await pair in group {
                        batchOut.append(pair)
                    }
                    return batchOut
                }
                // A replaced load must not show its last answers over the new ones.
                if Task.isCancelled { return }
                for (id, items) in results {
                    collected[id] = TvShelfLogic.shuffleForSession(
                        items,
                        sessionSeed: catalogSessionSeed,
                        scopeKey: "\(id):p0"
                    )
                }
                let rawShelves = specs.compactMap { spec -> TvCatalogShelf? in
                    guard let items = collected[spec.id], !items.isEmpty else { return nil }
                    return TvCatalogShelf(
                        id: spec.id,
                        title: spec.title,
                        type: spec.type,
                        list: spec.list,
                        genre: spec.genre,
                        items: items,
                        hasMore: items.count >= 20,
                        nextSkip: items.count
                    )
                }
                self.homeShelves = TvShelfLogic.deduplicateShelves(rawShelves).filter { !$0.items.isEmpty }
            }
        }
        await homeRefreshTask?.value
    }

    func loadMoreHomeShelf(_ shelfId: String) {
        guard !loadingHomeShelfIds.contains(shelfId),
              let idx = homeShelves.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = homeShelves[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        loadingHomeShelfIds.insert(shelfId)
        homeShelves[idx].loadingMore = true
        let relay = effectiveRelayUrl

        Task {
            defer { loadingHomeShelfIds.remove(shelfId) }
            let incoming = await client.browseCatalog(
                relayUrl: relay,
                type: shelf.type,
                list: shelf.list,
                genre: shelf.genre,
                skip: shelf.nextSkip
            )
            guard let curIdx = homeShelves.firstIndex(where: { $0.id == shelfId }) else { return }
            let otherIds = Set(
                homeShelves
                    .filter { $0.id != shelfId }
                    .flatMap { $0.items.map(TvShelfLogic.normalizedKey) }
            )
            let shuffledIncoming = TvShelfLogic.shuffleForSession(
                incoming,
                sessionSeed: catalogSessionSeed,
                scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"
            )
            let merged = TvShelfLogic.mergePageItems(
                existing: homeShelves[curIdx].items,
                incoming: shuffledIncoming,
                globalExcludedIds: otherIds
            )
            homeShelves[curIdx].items = merged
            homeShelves[curIdx].loadingMore = false
            homeShelves[curIdx].hasMore = !incoming.isEmpty && merged.count > shelf.items.count
            homeShelves[curIdx].nextSkip = shelf.nextSkip + incoming.count
        }
    }

    // MARK: Discover (16 Movie / 14 Series Shelves + 7-Column Infinite Grid)

    var showDiscoverShelves: Bool {
        discoverGenre.isEmpty && discoverList == "top"
    }

    func setDiscoverFilter(type: String? = nil, list: String? = nil, genre: String? = nil) {
        if let type { discoverType = type }
        if let list { discoverList = list }
        if let genre { discoverGenre = genre }
        Task { await refreshDiscover(force: true) }
    }

    func refreshDiscover(force: Bool) async {
        if showDiscoverShelves {
            await refreshDiscoverShelves(type: discoverType, force: force)
        } else {
            await refreshDiscoverGrid()
        }
    }

    func refreshDiscoverShelves(type: String, force: Bool) async {
        let existing = type == "series" ? discoverSeriesShelves : discoverMovieShelves
        if !force && !existing.isEmpty { return }
        discoverRefreshTask?.cancel()
        let relay = effectiveRelayUrl
        let specs = type == "series" ? TvShelfLogic.discoverSeriesShelfSpecs : TvShelfLogic.discoverMovieShelfSpecs

        discoverRefreshTask = Task {
            var collected: [String: [TvCatalogItem]] = [:]
            for start in stride(from: 0, to: specs.count, by: 4) {
                if Task.isCancelled { return }
                let batch = Array(specs[start..<min(start + 4, specs.count)])
                let results = await withTaskGroup(of: (String, [TvCatalogItem]).self) { group in
                    for spec in batch {
                        group.addTask { [client] in
                            let items = await client.browseCatalog(
                                relayUrl: relay,
                                type: spec.type,
                                list: spec.list,
                                genre: spec.genre,
                                skip: 0
                            )
                            return (spec.id, items)
                        }
                    }
                    var out: [(String, [TvCatalogItem])] = []
                    for await pair in group { out.append(pair) }
                    return out
                }
                for (id, items) in results {
                    collected[id] = TvShelfLogic.shuffleForSession(
                        items,
                        sessionSeed: catalogSessionSeed,
                        scopeKey: "\(id):p0"
                    )
                }
                let raw = specs.compactMap { spec -> TvCatalogShelf? in
                    guard let items = collected[spec.id], !items.isEmpty else { return nil }
                    return TvCatalogShelf(
                        id: spec.id,
                        title: spec.title,
                        type: spec.type,
                        list: spec.list,
                        genre: spec.genre,
                        items: items,
                        hasMore: items.count >= 20,
                        nextSkip: items.count
                    )
                }
                let deduped = TvShelfLogic.deduplicateShelves(raw).filter { !$0.items.isEmpty }
                if type == "series" {
                    self.discoverSeriesShelves = deduped
                } else {
                    self.discoverMovieShelves = deduped
                }
            }
        }
        await discoverRefreshTask?.value
    }

    func loadMoreDiscoverShelf(type: String, shelfId: String) {
        guard !loadingDiscoverShelfIds.contains(shelfId) else { return }
        let shelves = type == "series" ? discoverSeriesShelves : discoverMovieShelves
        guard let idx = shelves.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = shelves[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        loadingDiscoverShelfIds.insert(shelfId)
        if type == "series" {
            discoverSeriesShelves[idx].loadingMore = true
        } else {
            discoverMovieShelves[idx].loadingMore = true
        }
        let relay = effectiveRelayUrl
        Task {
            defer { loadingDiscoverShelfIds.remove(shelfId) }
            let incoming = await client.browseCatalog(
                relayUrl: relay,
                type: shelf.type,
                list: shelf.list,
                genre: shelf.genre,
                skip: shelf.nextSkip
            )
            var current = type == "series" ? discoverSeriesShelves : discoverMovieShelves
            guard let curIdx = current.firstIndex(where: { $0.id == shelfId }) else { return }
            let otherIds = Set(current.filter { $0.id != shelfId }.flatMap { $0.items.map(TvShelfLogic.normalizedKey) })
            let shuffledIncoming = TvShelfLogic.shuffleForSession(
                incoming,
                sessionSeed: catalogSessionSeed,
                scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"
            )
            let merged = TvShelfLogic.mergePageItems(existing: current[curIdx].items, incoming: shuffledIncoming, globalExcludedIds: otherIds)
            current[curIdx].items = merged
            current[curIdx].loadingMore = false
            current[curIdx].hasMore = !incoming.isEmpty && merged.count > shelf.items.count
            current[curIdx].nextSkip = shelf.nextSkip + incoming.count
            if type == "series" {
                discoverSeriesShelves = current
            } else {
                discoverMovieShelves = current
            }
        }
    }

    func refreshDiscoverGrid() async {
        discoverGridBusy = true
        discoverGridSkip = 0
        discoverGridHasMore = true
        let items = await client.browseCatalog(
            relayUrl: effectiveRelayUrl,
            type: discoverType,
            list: discoverList == "popular" ? "top" : discoverList,
            genre: discoverGenre,
            skip: 0
        )
        let shuffled = TvShelfLogic.shuffleForSession(
            items,
            sessionSeed: catalogSessionSeed,
            scopeKey: "discover_grid:\(discoverType):\(discoverList):\(discoverGenre):skip:0"
        )
        discoverGridItems = TvShelfLogic.mergePageItems(existing: [], incoming: shuffled)
        discoverGridSkip = items.count
        discoverGridHasMore = items.count >= 20
        discoverGridBusy = false
    }

    func loadMoreDiscoverGrid() {
        guard !discoverGridBusy, !discoverGridLoadingMore, discoverGridHasMore else { return }
        discoverGridLoadingMore = true
        let skip = discoverGridSkip
        let type = discoverType
        let rawList = discoverList
        let list = rawList == "popular" ? "top" : rawList
        let genre = discoverGenre
        let relay = effectiveRelayUrl
        Task {
            let incoming = await client.browseCatalog(relayUrl: relay, type: type, list: list, genre: genre, skip: skip)
            let shuffledIncoming = TvShelfLogic.shuffleForSession(
                incoming,
                sessionSeed: catalogSessionSeed,
                scopeKey: "discover_grid:\(type):\(rawList):\(genre):skip:\(skip)"
            )
            let merged = TvShelfLogic.mergePageItems(existing: discoverGridItems, incoming: shuffledIncoming)
            discoverGridHasMore = !incoming.isEmpty && merged.count > discoverGridItems.count
            discoverGridItems = merged
            discoverGridSkip = skip + incoming.count
            discoverGridLoadingMore = false
        }
    }

    // MARK: Shelf Browse ("See All")

    func openShelfBrowse(shelf: TvCatalogShelf) {
        shelfBrowseTitle = shelf.title
        shelfBrowseItems = shelf.items
        shelfBrowseBusy = shelf.items.isEmpty
        shelfBrowseLoadingMore = false
        shelfBrowseHasMore = true
        shelfBrowseMeta = (shelf.id, shelf.type, shelf.list, shelf.genre, shelf.nextSkip)
        pushRoute(.shelfBrowse(shelfId: shelf.id, title: shelf.title, type: shelf.type, list: shelf.list, genre: shelf.genre))
        if shelf.items.count < 40 {
            loadMoreShelfBrowse()
        }
    }

    func loadMoreShelfBrowse() {
        guard !shelfBrowseLoadingMore, shelfBrowseHasMore else { return }
        shelfBrowseLoadingMore = true
        let meta = shelfBrowseMeta
        let relay = effectiveRelayUrl
        Task {
            let incoming = await client.browseCatalog(
                relayUrl: relay,
                type: meta.type,
                list: meta.list,
                genre: meta.genre,
                skip: meta.nextSkip
            )
            let shuffledIncoming = TvShelfLogic.shuffleForSession(
                incoming,
                sessionSeed: catalogSessionSeed,
                scopeKey: "browse:\(meta.id):skip:\(meta.nextSkip)"
            )
            let merged = TvShelfLogic.mergePageItems(existing: shelfBrowseItems, incoming: shuffledIncoming)
            shelfBrowseHasMore = !incoming.isEmpty && merged.count > shelfBrowseItems.count
            shelfBrowseItems = merged
            shelfBrowseMeta.nextSkip = meta.nextSkip + incoming.count
            shelfBrowseBusy = false
            shelfBrowseLoadingMore = false
        }
    }

    // MARK: Title Detail & Playback

    private func titleRouteKey(imdbId: String, type: String) -> String {
        let normType = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        let normImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        return "\(normType):\(normImdb.isEmpty ? imdbId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : normImdb)"
    }

    private func isCurrentDetailRoute(key: String) -> Bool {
        guard case let .titleDetail(routeImdb, routeType, _, _, _, _, _, _) = currentRoute else { return false }
        return titleRouteKey(imdbId: routeImdb, type: routeType) == key
    }

    private func storeDetailInCache(_ detail: TvCatalogDetail, forKey key: String) {
        if detailCache[key] == nil {
            detailCacheOrder.append(key)
            while detailCacheOrder.count > Self.titleCacheLimit {
                let evicted = detailCacheOrder.removeFirst()
                detailCache.removeValue(forKey: evicted)
            }
        }
        detailCache[key] = detail
    }

    private func storeSimilarInCache(_ items: [TvCatalogItem], forKey key: String) {
        if similarCache[key] == nil {
            similarCacheOrder.append(key)
            while similarCacheOrder.count > Self.titleCacheLimit {
                let evicted = similarCacheOrder.removeFirst()
                similarCache.removeValue(forKey: evicted)
            }
        }
        similarCache[key] = items
    }

    private func loadSimilarForCurrentTitle(
        routeKey: String,
        imdbId: String,
        type: String,
        title: String,
        genres: [String],
        year: Int?
    ) {
        activeSimilarTask?.cancel()
        similarLoading = true
        let relay = effectiveRelayUrl
        let normType = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
        let specs = TvSimilarTitlesLogic.buildQuerySpecs(mediaType: normType, genres: genres)
        let seed = catalogSessionSeed

        activeSimilarTask = Task { [weak self, client] in
            guard let self else { return }
            let engine = await client.fetchSimilarCatalog(relayUrl: relay, imdbId: imdbId, type: normType, limit: 18)
            // Keep a list only after a final engine answer; a provisional list or a fallback built
            // after a relay failure is shown but asked for again on the next open.
            let pin = TvSimilarTitlesLogic.canPinSimilar(engineProvisional: engine?.provisional)
            if let engineItems = engine?.items, !engineItems.isEmpty {
                guard !Task.isCancelled,
                      self.activeDetailRouteKey == routeKey,
                      self.isCurrentDetailRoute(key: routeKey) else { return }
                if pin {
                    self.storeSimilarInCache(engineItems, forKey: routeKey)
                }
                self.similarItems = engineItems
                self.similarLoading = false
                return
            }
            let batches: [(Int, [TvCatalogItem])] = await withTaskGroup(of: (Int, [TvCatalogItem]).self) { group in
                for (idx, spec) in specs.enumerated() {
                    group.addTask {
                        let items = await client.browseCatalog(
                            relayUrl: relay,
                            type: spec.type,
                            list: spec.list,
                            genre: spec.genre,
                            skip: 0
                        )
                        return (idx, items)
                    }
                }
                var out: [(Int, [TvCatalogItem])] = []
                for await pair in group {
                    out.append(pair)
                }
                return out.sorted { $0.0 < $1.0 }
            }
            guard !Task.isCancelled,
                  self.activeDetailRouteKey == routeKey,
                  self.isCurrentDetailRoute(key: routeKey) else { return }
            let candidates = batches.flatMap(\.1)
            let ranked = TvSimilarTitlesLogic.rankSimilar(
                targetImdbId: imdbId,
                targetTitle: title,
                targetType: normType,
                targetGenres: genres,
                targetYear: year,
                candidates: candidates,
                sessionSeed: seed,
                limit: 18
            )
            if !ranked.isEmpty && pin {
                self.storeSimilarInCache(ranked, forKey: routeKey)
            }
            self.similarItems = ranked
            self.similarLoading = false
        }
    }

    func ensureTitleDetailLoaded(
        imdbId: String,
        type: String,
        fallbackTitle: String = "",
        year: Int? = nil
    ) {
        let routeKey = titleRouteKey(imdbId: imdbId, type: type)
        if activeDetailRouteKey == routeKey,
           (detailData != nil || detailLoading),
           (!similarItems.isEmpty || similarLoading || detailLoading) {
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
                    routeKey: routeKey,
                    imdbId: imdbId,
                    type: cachedDetail.type.isEmpty ? type : cachedDetail.type,
                    title: cachedDetail.title.isEmpty ? fallbackTitle : cachedDetail.title,
                    genres: cachedDetail.genres,
                    year: cachedDetail.year ?? year
                )
            }
            return
        }

        detailData = nil
        detailLoading = true
        if let cachedSimilar = similarCache[routeKey] {
            similarItems = cachedSimilar
            similarLoading = false
        } else {
            similarItems = []
            similarLoading = false
        }

        let relay = effectiveRelayUrl
        detailRequest.start { [client] in
            await client.fetchTitleDetail(relayUrl: relay, imdbId: imdbId, type: type)
        } finish: { [weak self] loaded in
            guard let self,
                  self.activeDetailRouteKey == routeKey,
                  self.isCurrentDetailRoute(key: routeKey) else { return }
            if let loaded {
                self.storeDetailInCache(loaded, forKey: routeKey)
                self.detailData = loaded
            }
            self.detailLoading = false
            self.detailUnanswered = loaded == nil
            if self.similarCache[routeKey] == nil {
                self.loadSimilarForCurrentTitle(
                    routeKey: routeKey,
                    imdbId: imdbId,
                    type: loaded?.type ?? type,
                    title: loaded?.title ?? fallbackTitle,
                    genres: loaded?.genres ?? [],
                    year: loaded?.year ?? year
                )
            }
        }
    }

    func openTitleDetail(
        item: TvCatalogItem,
        initialSeason: Int? = nil,
        initialEpisode: Int? = nil
    ) {
        titlesLeftForSimilar.remove(item.imdbId)
        pushRoute(
            .titleDetail(
                imdbId: item.imdbId,
                type: item.type,
                fallbackTitle: item.title,
                year: item.year,
                posterUrl: item.poster,
                backdropUrl: item.backdrop,
                initialSeason: initialSeason,
                initialEpisode: initialEpisode
            )
        )
        ensureTitleDetailLoaded(
            imdbId: item.imdbId,
            type: item.type,
            fallbackTitle: item.title,
            year: item.year
        )
    }

    func openSimilarTitle(_ item: TvCatalogItem, from imdbId: String) {
        openTitleDetail(item: item)
        titlesLeftForSimilar.insert(imdbId)
    }

    func openSourcesPicker(
        imdbId: String,
        type: String,
        title: String,
        year: Int?,
        season: Int?,
        episode: Int?
    ) {
        showSourcesSheet = true
        sourcesBusy = true
        sourcesUnanswered = false
        sourcesCandidates = []
        let relay = effectiveRelayUrl
        // Indexers are slower than the relay itself, so this keeps the longer limit it always had.
        sourcesRequest.start(deadline: .seconds(20)) { [client] in
            await client.searchSources(
                relayUrl: relay,
                imdbId: imdbId,
                type: type,
                title: title,
                year: year,
                season: season,
                episode: episode
            )
        } finish: { [weak self] found in
            self?.sourcesCandidates = found ?? []
            self?.sourcesUnanswered = found == nil
            self?.sourcesBusy = false
        }
    }

    /// Other sources for the title in the player, or nil when it has no catalog identity to search with.
    func playerSources(for session: TvPlaybackSession) -> (() async -> [TvStreamCandidate]?)? {
        guard session.kind != "external_video", !session.imdbId.isEmpty, let relay = effectiveRelayUrl else { return nil }
        return { [client] in
            await client.searchSources(
                relayUrl: relay,
                imdbId: session.imdbId,
                type: session.mediaType,
                title: TvRecentWatchLogic.stripEpisodeSuffix(session.title),
                year: session.year,
                season: session.season,
                episode: session.episode
            )
        }
    }

    /// The current video keeps playing until the chosen source is ready.
    func switchSource(of session: TvPlaybackSession, to candidate: TvStreamCandidate, positionMs: Int64) {
        playCatalogTitle(
            imdbId: session.imdbId,
            type: session.mediaType,
            title: session.title,
            year: session.year,
            season: session.season,
            episode: session.episode,
            backdropUrl: session.backdropUrl,
            candidateId: candidate.id,
            directStreamUrl: candidate.streamUrl.isEmpty ? nil : candidate.streamUrl,
            providerOverride: candidate.provider,
            explicitStartPositionMs: positionMs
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
            guard !normTitle.isEmpty else { return false }
            return TvRecentWatchLogic.stripEpisodeSuffix(entry.title).lowercased() == normTitle
        }
    }

    private func configureSeriesQueue(
        imdbId: String,
        seriesTitle: String,
        year: Int?,
        fallbackBackdrop: String,
        season: Int,
        episode: Int,
        preferredLocalEntry: TvLibraryEntry? = nil
    ) {
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let localMatches = matchingLocalSeriesEntries(imdbId: cleanImdb, baseTitle: seriesTitle)
        let loadedCatalogEpisodes: [TvCatalogEpisode] = {
            guard let detail = detailData,
                  !cleanImdb.isEmpty,
                  TvRecentWatchLogic.normalizeImdbId(detail.imdbId) == cleanImdb else {
                return []
            }
            return detail.episodes
        }()

        let built = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: cleanImdb,
            seriesTitle: seriesTitle,
            year: year,
            fallbackBackdrop: fallbackBackdrop,
            startingSeason: season,
            startingEpisode: episode,
            catalogEpisodes: loadedCatalogEpisodes,
            localEntries: localMatches,
            preferredCurrentEntry: preferredLocalEntry
        )
        videoQueue = built.items
        videoQueueIndex = built.startIndex

        if !cleanImdb.isEmpty && loadedCatalogEpisodes.isEmpty {
            hydrateTvSeriesQueue(
                imdbId: cleanImdb,
                seriesTitle: seriesTitle,
                year: year,
                fallbackBackdrop: fallbackBackdrop,
                startingSeason: season,
                startingEpisode: episode,
                preferredLocalEntry: preferredLocalEntry
            )
        }
    }

    private func hydrateTvSeriesQueue(
        imdbId: String,
        seriesTitle: String,
        year: Int?,
        fallbackBackdrop: String,
        startingSeason: Int,
        startingEpisode: Int,
        preferredLocalEntry: TvLibraryEntry? = nil
    ) {
        seriesQueueHydrationTask?.cancel()
        let relay = effectiveRelayUrl
        seriesQueueHydrationTask = Task { [weak self] in
            guard let self else { return }
            guard let detail = await self.client.fetchTitleDetail(relayUrl: relay, imdbId: imdbId, type: "series"),
                  !detail.episodes.isEmpty,
                  !Task.isCancelled else { return }
            guard let current = self.activePlayback,
                  TvRecentWatchLogic.normalizeImdbId(current.imdbId) == imdbId,
                  current.season == startingSeason,
                  current.episode == startingEpisode else { return }
            let localMatches = self.matchingLocalSeriesEntries(imdbId: imdbId, baseTitle: detail.title.isEmpty ? seriesTitle : detail.title)
            let built = TvPlaybackContinuity.buildSeriesQueue(
                imdbId: imdbId,
                seriesTitle: detail.title.isEmpty ? seriesTitle : detail.title,
                year: detail.year ?? year,
                fallbackBackdrop: detail.backdrop.isEmpty ? fallbackBackdrop : detail.backdrop,
                startingSeason: startingSeason,
                startingEpisode: startingEpisode,
                catalogEpisodes: detail.episodes,
                localEntries: localMatches,
                preferredCurrentEntry: preferredLocalEntry
            )
            self.videoQueue = built.items
            self.videoQueueIndex = built.startIndex
        }
    }

    /// Plays the open show's episodes in a random order.
    func shuffleSeries(imdbId: String, title: String, year: Int?, backdropUrl: String) {
        let episodes = TvDetailLogic.shuffleable(detailData?.episodes ?? [], now: Date())
        guard let first = episodes.first else { return }
        seriesQueueHydrationTask?.cancel()
        let allowed = Set(episodes.map(\.id))
        videoQueue = TvPlaybackContinuity.buildSeriesQueue(
            imdbId: imdbId,
            seriesTitle: title,
            year: year,
            fallbackBackdrop: backdropUrl,
            startingSeason: first.season,
            startingEpisode: first.episode,
            catalogEpisodes: episodes,
            localEntries: matchingLocalSeriesEntries(imdbId: imdbId, baseTitle: title)
        ).items.filter { allowed.contains($0.id) }.shuffled()
        playQueueItem(at: 0)
    }

    func playNextInQueue() {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx + 1) else { return }
        // Keep this picture, full screen or in the corner, until the next stream is ready.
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
            imdbId: next.imdbId,
            type: next.mediaType,
            title: next.title,
            year: next.year,
            season: next.season,
            episode: next.episode,
            backdropUrl: next.backdropUrl,
            explicitStartPositionMs: 0,
            preserveQueue: true
        )
    }

    func playCatalogTitle(
        imdbId: String,
        type: String,
        title: String,
        year: Int?,
        season: Int?,
        episode: Int?,
        backdropUrl: String,
        candidateId: String? = nil,
        directStreamUrl: String? = nil,
        providerOverride: String? = nil,
        explicitStartPositionMs: Int64? = nil,
        preserveQueue: Bool = false
    ) {
        let baseTitle = TvRecentWatchLogic.stripEpisodeSuffix(title)
        let isSeries = type.lowercased() == "series" || (season != nil && episode != nil)
        let epSuffix = (season != nil && episode != nil)
            ? String(format: "S%02dE%02d", season ?? 1, episode ?? 1)
            : nil
        let displayTitle = epSuffix.map { "\(baseTitle) \($0)" } ?? baseTitle
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        let recentId = "cat:\(cleanImdb.isEmpty ? imdbId : cleanImdb)"
        let resumeMs = explicitStartPositionMs ?? TvRecentWatchLogic.resumePositionMs(
            items: recentlyWatched,
            id: recentId,
            imdbId: cleanImdb,
            season: season,
            episode: episode
        )

        // A movie still playing in the corner owns its queue until a replacement is ready.
        func prepareQueue() {
            guard !preserveQueue else { return }
            if isSeries, let s = season, let e = episode {
                configureSeriesQueue(
                    imdbId: cleanImdb.isEmpty ? imdbId : cleanImdb,
                    seriesTitle: baseTitle,
                    year: year,
                    fallbackBackdrop: backdropUrl,
                    season: s,
                    episode: e
                )
            } else {
                // Standalone Movie clears any stale queue so movies stop when finished.
                clearVideoQueue()
            }
        }

        if let direct = directStreamUrl, !direct.isEmpty {
            prepareQueue()
            startPlaybackSession(
                TvPlaybackSession(
                    recentWatchId: recentId,
                    kind: "catalog",
                    title: displayTitle,
                    subtitle: [epSuffix, providerOverride].compactMap { $0 }.joined(separator: " · "),
                    imdbId: cleanImdb.isEmpty ? imdbId : cleanImdb,
                    mediaType: type,
                    year: year,
                    season: season,
                    episode: episode,
                    provider: providerOverride ?? "Relay",
                    streamUrl: direct,
                    backdropUrl: backdropUrl,
                    startPositionMs: resumeMs
                )
            )
            return
        }

        // Check local library entry match first, unless the viewer picked another source
        if candidateId == nil, let local = libraryEntries.first(where: {
            TvArtworkURL.extractImdbId($0.mediaId) == TvArtworkURL.extractImdbId(imdbId)
                && (season == nil || $0.season == season)
                && (episode == nil || $0.episode == episode)
        }) {
            prepareQueue()
            playLibraryEntry(local, explicitStartPositionMs: resumeMs > 0 ? resumeMs : explicitStartPositionMs, preserveQueue: true)
            return
        }

        streamRequest?.cancel()
        playBusy = true
        let relay = effectiveRelayUrl
        streamRequest = Task {
            let resolved = await client.resolveStreamPlay(
                relayUrl: relay,
                imdbId: cleanImdb.isEmpty ? imdbId : cleanImdb,
                type: type,
                title: baseTitle,
                year: year,
                season: season,
                episode: episode,
                candidateId: candidateId
            )
            guard !Task.isCancelled else { return }
            streamRequest = nil
            playBusy = false
            if let resolved {
                prepareQueue()
                startPlaybackSession(
                    TvPlaybackSession(
                        recentWatchId: recentId,
                        kind: "catalog",
                        title: displayTitle,
                        subtitle: [epSuffix, resolved.provider].compactMap { $0 }.joined(separator: " · "),
                        imdbId: cleanImdb.isEmpty ? imdbId : cleanImdb,
                        mediaType: type,
                        year: year,
                        season: season,
                        episode: episode,
                        provider: resolved.provider,
                        streamUrl: resolved.streamUrl,
                        backdropUrl: backdropUrl,
                        startPositionMs: resumeMs
                    )
                )
            } else {
                // Only the queue preserves itself. Its last video is over, so return to the browser.
                if preserveQueue { finishVideo() }
                showToast("Connect a PearTube Relay in Account or Providers to stream this title.", isError: true)
            }
        }
    }

    func playLibraryEntry(
        _ entry: TvLibraryEntry,
        explicitStartPositionMs: Int64? = nil,
        preserveQueue: Bool = false
    ) {
        if entry.isAudio {
            let album = TvBrowseLogic.albums(libraryEntries).first { $0.entries.contains(entry) }
            let tracks = (album?.entries ?? [entry]).map { e in
                let meta = TvMusicCastLogic.parseMetadata(
                    title: e.trackTitle.isEmpty ? e.title : e.trackTitle,
                    artist: e.artist,
                    album: e.album.isEmpty ? e.title : e.album,
                    artUrl: e.artUrl,
                    entryKey: e.key
                )
                return TvMusicTrack(
                    id: e.key,
                    entryKey: e.key,
                    title: meta.title,
                    artist: meta.artist,
                    album: meta.album,
                    artUrl: meta.artUrl,
                    streamUrl: e.streamUrl,
                    seed: meta.seed,
                    monogram: meta.monogram
                )
            }
            let startIdx = tracks.firstIndex(where: { $0.entryKey == entry.key }) ?? 0
            stopPlayback()
            musicPlayer.playLibraryTracks(tracks, startIndex: startIdx, expanded: false)
            if let cur = musicPlayer.state.currentTrack {
                showToast("Now playing · \(cur.title)")
            }
            return
        }
        let recentId = "lib:\(entry.key)"
        let imdb = TvArtworkURL.extractImdbId(entry.mediaId) ?? ""
        let backdrop = TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: imdb, relayUrl: effectiveRelayUrl)
        let resumeMs = explicitStartPositionMs ?? TvRecentWatchLogic.resumePositionMs(
            items: recentlyWatched,
            id: recentId,
            imdbId: imdb,
            season: entry.season,
            episode: entry.episode,
            entryKey: entry.key
        )
        if !preserveQueue {
            if entry.isSeries, let s = entry.season, let e = entry.episode {
                configureSeriesQueue(
                    imdbId: imdb,
                    seriesTitle: entry.title,
                    year: Int(entry.year),
                    fallbackBackdrop: backdrop,
                    season: s,
                    episode: e,
                    preferredLocalEntry: entry
                )
            } else {
                // Standalone Movie/Clip clears any stale queue so it stops when finished.
                clearVideoQueue()
            }
        }
        startPlaybackSession(
            TvPlaybackSession(
                recentWatchId: recentId,
                kind: "library",
                title: entry.title,
                subtitle: entry.episodeLabel.isEmpty ? entry.year : entry.episodeLabel,
                imdbId: imdb,
                mediaType: entry.isSeries ? "series" : "movie",
                entryKey: entry.key,
                year: Int(entry.year),
                season: entry.season,
                episode: entry.episode,
                provider: "Library",
                streamUrl: entry.streamUrl,
                backdropUrl: backdrop,
                startPositionMs: resumeMs
            )
        )
    }

    func startPlaybackSession(_ session: TvPlaybackSession) {
        guard activePlayback?.id != session.id else { return }
        cancelStreamRequest()
        saveVideoPosition()
        videoPresentation.start(sessionID: session.id)
        musicPlayer.stop()
        showSourcesSheet = false
        recordRecentWatch(
            TvRecentWatchItem(
                id: session.recentWatchId,
                kind: session.kind,
                title: session.title,
                subtitle: session.subtitle,
                imdbId: session.imdbId,
                mediaType: session.mediaType,
                entryKey: session.entryKey,
                backdropUrl: session.backdropUrl,
                year: session.year,
                season: session.season,
                episode: session.episode,
                positionMs: session.startPositionMs,
                durationMs: 0,
                watchedAtMs: Int64(Date().timeIntervalSince1970 * 1000.0)
            )
        )
        activePlayback = session
    }

    func updatePlaybackProgress(session: TvPlaybackSession, positionMs: Int64, durationMs: Int64) {
        let furthest = TvChapterNav.recordFurthest(
            furthestPositions,
            key: session.recentWatchId,
            positionMs: positionMs,
            now: Int64(Date().timeIntervalSince1970 * 1000.0)
        )
        if furthest != furthestPositions {
            furthestPositions = furthest
            saveFurthestPositions(furthest)
        }
        recordRecentWatch(
            TvRecentWatchItem(
                id: session.recentWatchId,
                kind: session.kind,
                title: session.title,
                subtitle: session.subtitle,
                imdbId: session.imdbId,
                mediaType: session.mediaType,
                entryKey: session.entryKey,
                backdropUrl: session.backdropUrl,
                year: session.year,
                season: session.season,
                episode: session.episode,
                positionMs: max(0, positionMs),
                durationMs: max(0, durationMs),
                watchedAtMs: Int64(Date().timeIntervalSince1970 * 1000.0)
            )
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

    // MARK: Search & Search History

    func submitSearch(_ rawQuery: String? = nil) {
        let q = (rawQuery ?? searchQuery).trimmingCharacters(in: .whitespacesAndNewlines)
        searchQuery = q
        guard !q.isEmpty else {
            clearSearchQuery()
            return
        }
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
        if next != searchHistory {
            searchHistory = next
            saveSearchHistory(next)
        }
    }

    func removeSearchHistory(_ query: String) {
        let next = TvSearchHistoryLogic.remove(existing: searchHistory, query: query)
        searchHistory = next
        saveSearchHistory(next)
    }

    func clearSearchHistory() {
        searchHistory = []
        saveSearchHistory([])
        showToast("Search history cleared")
    }

    // MARK: Extensive Watch History (200 items)

    func recordRecentWatch(_ item: TvRecentWatchItem) {
        let next = TvRecentWatchLogic.upsert(existing: recentlyWatched, incoming: item)
        recentlyWatched = next
        saveRecentlyWatched(next)
    }

    func removeRecentWatch(_ id: String) {
        let next = TvRecentWatchLogic.remove(existing: recentlyWatched, id: id)
        recentlyWatched = next
        saveRecentlyWatched(next)
    }

    func clearRecentWatchHistory() {
        recentlyWatched = []
        saveRecentlyWatched([])
        furthestPositions = [:]
        saveFurthestPositions([:])
        showToast("Watch history cleared")
    }

    func openWatchHistory() {
        pushRoute(.watchHistory)
    }

    func openRecentWatch(_ item: TvRecentWatchItem) {
        let resumeMs = TvRecentWatchLogic.resumePositionMs(item: item)
        if item.kind == "library", let matched = libraryEntries.first(where: { $0.key == item.entryKey }) {
            playLibraryEntry(matched, explicitStartPositionMs: resumeMs)
            return
        }
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(item.imdbId)
        if !cleanImdb.isEmpty {
            let isSeries = item.mediaType.lowercased() == "series" || (item.season != nil && item.episode != nil)
            let baseTitle = TvRecentWatchLogic.stripEpisodeSuffix(item.title)
            playCatalogTitle(
                imdbId: cleanImdb,
                type: isSeries ? "series" : "movie",
                title: baseTitle,
                year: item.year,
                season: isSeries ? (item.season ?? 1) : nil,
                episode: isSeries ? (item.episode ?? 1) : nil,
                backdropUrl: item.backdropUrl,
                explicitStartPositionMs: resumeMs
            )
            return
        }
        openRecentWatchDetails(item)
    }

    func openRecentWatchDetails(_ item: TvRecentWatchItem) {
        let cleanImdb = TvRecentWatchLogic.normalizeImdbId(item.imdbId)
        if !cleanImdb.isEmpty {
            let isSeries = item.mediaType.lowercased() == "series" || (item.season != nil && item.episode != nil)
            let synthetic = TvCatalogItem(
                id: "imdb:\(cleanImdb)",
                imdbId: cleanImdb,
                type: isSeries ? "series" : "movie",
                title: TvRecentWatchLogic.stripEpisodeSuffix(item.title),
                year: item.year,
                backdrop: item.backdropUrl
            )
            openTitleDetail(item: synthetic, initialSeason: item.season, initialEpisode: item.episode)
            return
        }
        if item.kind == "library", let matched = libraryEntries.first(where: { $0.key == item.entryKey }) {
            playLibraryEntry(matched)
        }
    }

    // MARK: Disk Persistence

    private var recentWatchFile: URL { storageDir.appendingPathComponent("recently-watched.json") }
    private var searchHistoryFile: URL { storageDir.appendingPathComponent("search-history.json") }

    private func loadRecentlyWatched() -> [TvRecentWatchItem] {
        TvRecentWatchLogic.decodeJSON(try? Data(contentsOf: recentWatchFile))
    }

    private func saveRecentlyWatched(_ items: [TvRecentWatchItem]) {
        guard let data = TvRecentWatchLogic.encodeJSON(items) else { return }
        try? data.write(to: recentWatchFile, options: .atomic)
    }

    private var furthestPositionsFile: URL { storageDir.appendingPathComponent("furthest-positions.json") }

    private func loadFurthestPositions() -> [String: TvFurthestPosition] {
        guard let data = try? Data(contentsOf: furthestPositionsFile) else { return [:] }
        return (try? JSONDecoder().decode([String: TvFurthestPosition].self, from: data)) ?? [:]
    }

    private func saveFurthestPositions(_ store: [String: TvFurthestPosition]) {
        guard let data = try? JSONEncoder().encode(store) else { return }
        try? data.write(to: furthestPositionsFile, options: .atomic)
    }

    private func loadSearchHistory() -> [TvSearchHistoryEntry] {
        TvSearchHistoryLogic.decodeJSON(try? Data(contentsOf: searchHistoryFile))
    }

    private func saveSearchHistory(_ items: [TvSearchHistoryEntry]) {
        guard let data = TvSearchHistoryLogic.encodeJSON(items) else { return }
        try? data.write(to: searchHistoryFile, options: .atomic)
    }
}
