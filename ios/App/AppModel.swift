import CryptoKit
import Foundation
import LocalAuthentication
import Network
import SwiftUI
import UIKit

struct RouteSnapshot: Equatable {
    let key: String
    let label: String
    let peers: Int
    let downBps: Double
    let upBps: Double
    let rxBytes: Double
    let txBytes: Double
}

struct NetworkSnapshot: Equatable {
    let lan: RouteSnapshot
    let internet: RouteSnapshot
    let privateRoute: RouteSnapshot
    let downBps: Double
    let upBps: Double
    let rxBytes: Double
    let txBytes: Double
    let cachedBytes: Double
    let cacheMaxBytes: Double
    let reciprocityRatio: Double

    var routes: [RouteSnapshot] { [lan, internet, privateRoute] }
    var totalPeers: Int { lan.peers + internet.peers + privateRoute.peers }
}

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
    /// Discover/external web video metadata (YouTube, Rumble, etc.).
    var discoverUrl: String? = nil
    var discoverSource: String? = nil
    var discoverCreator: String? = nil
    var discoverThumbnail: String? = nil

    var isExternal: Bool { entry == nil }
    var isDiscoverVideo: Bool {
        guard let url = discoverUrl else { return false }
        return !url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var episodeCode: String? {
        guard let season, let episode else { return nil }
        return String(format: "S%02dE%02d", season, episode)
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

@MainActor
final class AppModel: ObservableObject {
    @Published var settings = Settings()
    @Published var status: [String: Any] = [:]
    @Published private(set) var downBpsHistory: [Double] = []
    @Published private(set) var upBpsHistory: [Double] = []
    @Published var identity: [String: Any] = [:]
    @Published var vault = VaultStatus() {
        didSet {
            let wasLocked = oldValue.configured && oldValue.locked
            if vault.configured && vault.locked && !wasLocked { music.onVaultLock() }
        }
    }
    var vaultStatus: VaultStatus { vault }
    @Published var vaultBusy = false
    @Published var vaultError: String?
    @Published var onboardingCompleted = false
    @Published var onboardingPhrase: RecoveryPhraseDraft?
    @Published var onboardingBusy = false
    @Published var accountSyncStatus = AccountSyncStatus()
    @Published var pairStatus = PairStatus()
    @Published var pairBusy = false
    @Published var pairError: String?
    @Published var showAddDevice = false
    @Published var showLinkDevice = false
    @Published var linkDeviceInitialCode = ""
    @Published var pendingLocalMigration: PendingLocalMigration?
    /// Files with what this device had before a link, which the person did not add to the account yet.
    @Published private(set) var filesBeforeLink: [FileBeforeLink] = []
    @Published var entries: [MediaEntry] = [] {
        didSet {
            catalog = LibraryCatalog.build(entries: entries)
            music.restoreIfNeeded(catalog: catalog)
        }
    }
    @Published private(set) var catalog = LibraryCatalog.empty
    @Published var history: [String: WatchProgress] = [:]
    @Published var cast: [String: Any] = [:]
    let lanTvCast = LanTvCastClient()
    /// The TV that opens a title for this phone now; the player here stays until that TV plays.
    @Published private(set) var lanTvStarting: LanTvCastDevice?
    @Published private(set) var lanTvOrigin: LanTvOrigin?
    /// How long a TV may take to find a title on its own node and show it.
    var lanTvStartTimeout: TimeInterval = 45
    @Published var castDismissCounter: Int = 0
    @Published var selectedReceiver: String?
    @Published var pendingCast: MediaEntry?
    @Published var pendingCastPosition: Double = 0
    @Published var query = ""
    /// A search across relays the app does not follow (src/search.js): the query asked, its rows and when.
    @Published var globalQuery = ""
    @Published var globalRows: [[String: Any]] = []
    @Published var globalBusy = false
    @Published var globalError: String?
    private var globalAskedAt = Date.distantPast
    @Published var filter = "All"
    @Published var sourceFilter = ""
    @Published var listenSection: ListenSection = .forYou
    @Published var watchKindFilter: WatchKindFilter = .all
    @Published var room: Room = .home {
        didSet {
            if room != oldValue {
                try? storage?.save(UIPreferences(lastRoom: room), name: "ui-state.json")
            }
        }
    }
    @Published var focusSearchTrigger = 0
    @Published var searchAutoFocus = false
    @Published var showAdd = false
    @Published var pendingAddURL: String?
    @Published var identifyURLString = ""
    @Published var identifyBusy = false
    @Published var identifyResult: IdentifyResult?
    @Published var identifyError: String?
    @Published var jobs: [AcquireJob] = []
    private var previousActiveJobIDs: Set<String> = []
    private var transferBgTask: UIBackgroundTaskIdentifier = .invalid
    private var pathMonitor: NWPathMonitor?
    @Published var enabledSources: Set<MediaSourceKind> = Set(MediaSourceKind.allCases)
    @Published var sourceSearchQuery = ""
    @Published var sourceSearchResponse: SourceSearchResponse?
    @Published var sourceSearchBusy = false
    @Published var sourceSearchError: String?
    @Published var saveStates: [String: InlineSaveState] = [:]
    @Published var visitedShelves: [VisitedShelf] = []
    @Published var syncedAlbumArt: [String: String] = [:]
    @Published var discoverCreators: [DiscoverCreator] = []
    @Published var discoverFeed: DiscoverFeed?
    @Published var discoverBrowse: DiscoverBrowseResult?
    @Published var discoverLoading = false
    @Published var discoverFollowBusy = false
    @Published var discoverError: String?
    @Published var discoverSourceFilter = ""
    @Published var discoverCreatorFilter = ""
    @Published var discoverActiveTopic = ""
    @Published var soulseekSettings = SoulseekSettings()
    @Published var soulseekSettingsBusy = false
    @Published var soulseekSettingsMessage: String?
    @Published var soulseekSettingsError: String?
    // MARK: External Streaming & Catalog State
    @Published var externalConfig = ExternalStreamingConfig()
    @Published var externalConfigBusy = false
    @Published var externalConfigMessage: String?
    @Published var externalConfigError: String?
    @Published var externalSourcesTarget: ExternalSourcesRequest?
    @Published var externalSourcesResult: ExternalSearchResult?
    @Published var externalSourcesBusy = false
    @Published var externalSourcesError: String?
    /// True while the current play request waits for its answer.
    @Published private(set) var externalPlayBusy = false
    @Published var activeExternalPlayback: ActiveExternalPlayback?
    @Published var activeExternalSaveBusy = false
    @Published var activeExternalSaved = false
    @Published var unifiedSearchQuery = ""
    @Published var unifiedSearchResult: ExternalSearchResult?
    @Published var unifiedSearchBusy = false
    @Published var unifiedSearchError: String?
    @Published var catalogMovies: [CatalogItem] = []
    @Published var catalogSeries: [CatalogItem] = []
    @Published var homeCatalogShelves: [CatalogShelf] = []
    @Published var watchMovieShelves: [CatalogShelf] = []
    @Published var watchSeriesShelves: [CatalogShelf] = []
    @Published var becauseYouWatchedShelves: [CatalogShelf] = []
    @Published var recentWatches: [RecentWatchItem] = []
    @Published var watchCatalogGenre = ""
    @Published var watchCatalogGridItems: [CatalogItem] = []
    @Published var watchCatalogGridBusy = false
    @Published var watchCatalogGridLoadingMore = false
    @Published var watchCatalogGridHasMore = true
    @Published var shelfBrowseTitle = ""
    @Published var shelfBrowseItems: [CatalogItem] = []
    @Published var shelfBrowseBusy = false
    @Published var shelfBrowseLoadingMore = false
    @Published var shelfBrowseHasMore = true
    @Published var shelfBrowseSortList = "top"
    @Published var catalogSearchQuery = ""
    @Published var catalogSearchItems: [CatalogItem] = []
    @Published var catalogSearchBusy = false
    @Published var searchCreatorsQuery = ""
    @Published var searchCreators: [DiscoverCreator] = []
    @Published var searchCreatorsBusy = false
    @Published var listenDiscoverGenre = "Featured"
    @Published var listenDiscoverTracks: [SourceCandidate] = []
    @Published var listenDiscoverBusy = false
    @Published var catalogBusy = false
    @Published var catalogError: String?
    // MARK: Liked Songs & Recent Plays
    @Published var likedSongs: [SavedSongRecord] = []
    @Published var recentSongs: [SavedSongRecord] = []
    private var likedSongsStore: SongCollectionStore?
    private var recentSongsStore: SongCollectionStore?
    private var uiSeedMusicEntries: [MediaEntry] = []

    var searchAnyBusy: Bool {
        sourceSearchBusy || catalogSearchBusy || searchCreatorsBusy || unifiedSearchBusy || globalBusy
    }
    // MARK: Unified Video Playback Queue State
    @Published var videoQueue: [VideoQueueItem] = []
    @Published var videoQueueIndex: Int?
    @Published var videoQueueShuffle = false
    @Published var videoQueueLabel = ""
    @Published var pendingAutoAdvanceItem: VideoQueueItem?
    @Published var pendingAutoAdvanceSeconds = 0
    @Published var activeDiscoverChapters: [DiscoverVideoChapter] = []
    @Published var activeDiscoverStoryboard: DiscoverStoryboard?
    /// Furthest positions by entry key (library, ext:, and disc: keys). Chapter watched marks read them;
    /// resume never does. Saved beside watch history and under the same vault rules.
    @Published var furthestPositions: [String: FurthestPosition] = [:]
    private var watchedDiscoverUrls: Set<String> = []
    private var seriesQueueHydrationTask: Task<Void, Never>?
    @Published var showMusicPlayer = false
    @Published var showSettings = false
    @Published var showDiagnostics = false
    @Published var showCast = false
    @Published var showRemote = false
    @Published var showScanner = false
    @Published var shareURI: String?
    @Published var error: String?
    @Published var notice: String?
    @Published var downloads: [String: Double] = [:]
    private var downloadTasks: [String: Task<Void, Never>] = [:]
    /// True while the node is starting; follows `node`.
    @Published private(set) var busy = false
    @Published var soundfontBusy = false
    @Published var soundfontPresent = false
    let player = NativePlayer(keepScreenAwake: true)
    let music = MusicController()
    private(set) var storage: AppStorage?
    private var worker: Worker?
    /// The worklet's one-time `init`; `openWorkerIfClosed` awaits it so it reaches the worklet first.
    private var workerInit: Task<Void, Never>?
    /// How many more times a closed worker may reopen, so a worker that dies on every start does not loop.
    private var workerRestartsLeft = AppModel.workerRestartLimit
    private static let workerRestartLimit = 3
    private var workerOpenedAt = Date.distantPast
    /// The node's lifecycle. A second start while one runs waits for it instead of reopening the node.
    private enum NodePhase { case idle, starting(Task<Void, Never>), running }
    private var node = NodePhase.idle {
        didSet { if case .starting = node { busy = true } else { busy = false } }
    }
    private var running: Bool { if case .running = node { return true } else { return false } }
    private var background = false
    private var workerSuspendedInModel = false
    private var backgroundTimeExpired = false
    private static let vaultAutoLockGraceSeconds: TimeInterval = 600
    private var backgroundedAt: Date?
    private var pendingVaultLock = false
    private var vaultGraceTask: Task<Void, Never>?
    private final class ObserverBag {
        var tokens: [NSObjectProtocol] = []
        deinit {
            for token in tokens {
                NotificationCenter.default.removeObserver(token)
            }
        }
    }
    private let lifecycleObservers = ObserverBag()
    private var refreshInFlight = false
    private var refreshAgain = false
    private var pollTask: Task<Void, Never>?
    private static let onboardingDefaultsKey = "peartube.onboarding.completed"
    private var historySaved = Date.distantPast
    private var furthestSaved = Date.distantPast
    /// Seals furthest positions at rest while a vault is set up; present only between a biometric unlock and a lock.
    private var furthestSealKey: SymmetricKey? {
        // The rows in Settings say what is in the kept files, and those can be sealed.
        didSet { filesBeforeLink = storage?.filesBeforeLink(key: furthestSealKey) ?? [] }
    }
    /// Whether this unlock has merged what the sealed file holds. Until then nothing is written to that file.
    private var sealedFurthestMerged = false
    private var sealedRecentsMerged = false
    private static let sealedRecentsFile = "recent-watches.sealed"
    private var evidenceSaved = Date.distantPast
    private var tickCount = 0
    private var applyingRemoteAccountSync = false
    private var watchSyncTasks: [String: Task<Void, Never>] = [:]
    private var watchSyncLastPush: [String: Date] = [:]
    private var musicSyncTask: Task<Void, Never>?
    private var musicSyncLastPush = Date.distantPast
    private var lastAppliedSoulseekSignature = ""
    private var lastAppliedNetworkSignature = ""
    private var appliedAccessKeyIDs: Set<String> = []
    private var vaultMigrationCompleted = false
    private var vaultMigration: Task<Void, Never>?
    /// Set once the account holds the follows and relays of `settings.json`. Until then that file keeps its own.
    private var followsInAccount = false
    /// True once the account holds network settings that this device had before it, or this device had none.
    private var networkInAccount = false
    /// Exists since a link: the network settings here may come from before it, and only the person may send them.
    private static let linkedFile = "linked.json"
    private var newerEntrySync: Task<Void, Never>?
    /// Changes with each Play of the user or the queue, and when playback closes. The answer of a request counts only
    /// while this is still the identity that `beginPlayRequest` gave it.
    private var playRequest = UUID()
    private var videoQueueLoadTask: Task<Void, Never>?
    private var autoAdvanceTask: Task<Void, Never>?
    private var lastEndedEntryKey: String?
    private var lastPrewarmedSignature: String?
    let catalogSessionSeed: UInt64 = UInt64.random(in: 1...UInt64.max)
    private var similarTitlesCache: [String: [CatalogItem]] = [:]
    private var similarTitlesCacheOrder: [String] = []
    private static let similarTitlesCacheLimit = 64
    private var homeCatalogLoadTask: Task<Void, Never>?
    private var watchMovieShelvesTask: Task<Void, Never>?
    private var watchSeriesShelvesTask: Task<Void, Never>?
    private var becauseYouWatchedTask: Task<Void, Never>?
    private var watchCatalogGridTask: Task<Void, Never>?
    private var shelfBrowseTask: Task<Void, Never>?
    private var loadingHomeCatalogShelfIds: Set<String> = []
    private var loadingWatchCatalogShelfIds: Set<String> = []
    private var loadingBywShelfIds: Set<String> = []
    private var watchCatalogGridSkip = 0
    private var watchCatalogGridType = "movie"
    private var watchCatalogGridGeneration = 0
    private var shelfBrowseGeneration = 0
    private var shelfBrowseMeta: (id: String, type: String, list: String, genre: String, seedImdb: String, nextSkip: Int) = ("", "movie", "top", "", "", 0)
    private var recentWatchesSaved = Date.distantPast
    private var activeRecentWatchContext: RecentWatchItem?
    private var genreEnrichmentInFlight: Set<String> = []
    private var genreEnrichmentAttempted: Set<String> = []

    private static var canUseDeviceAuthentication: Bool {
        let context = LAContext()
        var authError: NSError?
        return context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError)
    }

    private static func deriveMasterSeedHex(from phrase: String) -> String {
        let normalized = phrase
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
        let input = Data("peartube:mnemonic:v1:\(normalized)".utf8)
        let digest = SHA256.hash(data: input)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func saveSettingsToDisk(_ target: Settings? = nil) throws {
        var value = (target ?? settings).forDisk(vaultConfigured: vault.configured)
        if vault.configured, !followsInAccount || !networkInAccount,
           let onDisk = storage?.read("settings.json", empty: Settings()) {
            if !followsInAccount { value.sources = onDisk.sources }
            if !networkInAccount {
                value.relayThrough = onDisk.relayThrough
                value.bootstrap = onDisk.bootstrap
            }
        }
        try storage?.save(value, name: "settings.json")
    }

    private func clearInMemoryPersonalState() {
        history = [:]
        recentWatches = []
        becauseYouWatchedShelves = []
        activeRecentWatchContext = nil
        genreEnrichmentInFlight = []
        genreEnrichmentAttempted = []
        becauseYouWatchedTask?.cancel()
        furthestPositions = [:]
        furthestSealKey = nil
        visitedShelves = []
        discoverCreators = []
        discoverFeed = nil
        discoverBrowse = nil
        sourceSearchResponse = nil
        unifiedSearchQuery = ""
        unifiedSearchResult = nil
        unifiedSearchError = nil
        clearVideoQueueState()
    }

    private func dismissSheetsForVaultLock() {
        showMusicPlayer = false
        showAdd = false
        showSettings = false
        showAddDevice = false
        showLinkDevice = false
        showDiagnostics = false
        showCast = false
        showRemote = false
        showScanner = false
        shareURI = nil
        externalSourcesTarget = nil
    }

    private func applyVaultLockLocally() {
        clearInMemoryPersonalState()
        dismissSheetsForVaultLock()
    }

    init() {
        do {
            let args = ProcessInfo.processInfo.arguments
            let suffixIndex = args.firstIndex(of: "-peartube-storage")
            let suffix = suffixIndex.flatMap { args.indices.contains($0 + 1) ? args[$0 + 1] : nil }
            let storage = try AppStorage(suffix: suffix); self.storage = storage
            settings = storage.load("settings.json", fallback: Settings())
            let savedOnboarding = UserDefaults.standard.bool(forKey: Self.onboardingDefaultsKey)
            let isAutomatedLaunch = args.contains("-peartube-e2e")
            let hasLaunchNodeArgs = ["-peartube-tracker", "-peartube-bootstrap", "-peartube-lan", "-peartube-relays", "-peartube-private"].contains(where: { args.contains($0) })
            if savedOnboarding || settings.configured || settings.hasSources || isAutomatedLaunch || hasLaunchNodeArgs {
                onboardingCompleted = true
                if !savedOnboarding && (settings.configured || settings.hasSources) {
                    UserDefaults.standard.set(true, forKey: Self.onboardingDefaultsKey)
                }
            }
            history = storage.load("watch-history.json", fallback: [String: WatchProgress]())
            furthestPositions = storage.load("furthest-positions.json", fallback: [String: FurthestPosition]())
            recentWatches = storage.load("recent-watches.json", fallback: [RecentWatchItem]())
            let prefs = storage.load("ui-state.json", fallback: UIPreferences())
            room = prefs.lastRoom
            var musicState = storage.load("music-state.json", fallback: PersistedMusicState())
            if musicState.beforeLink == true { musicState.updatedAt = 0 }
            music.loadPersisted(musicState)
            visitedShelves = storage.load("visited-shelves.json", fallback: [VisitedShelf]())
            filesBeforeLink = storage.filesBeforeLink(key: furthestSealKey)
            soundfontPresent = FileManager.default.fileExists(atPath: storage.soundfont.path)

            let likedStore = SongCollectionStore(directory: storage.privateFiles, filename: "liked-songs.json")
            let recentStore = SongCollectionStore(directory: storage.privateFiles, filename: "recent-songs.json")
            self.likedSongsStore = likedStore
            self.recentSongsStore = recentStore
            self.likedSongs = likedStore.load()
            self.recentSongs = recentStore.load()

            music.onBeforeStartMusic = { [weak self] in self?.closePlaybackForMusic() }
            music.onWarmKey = { [weak self] key in
                Task { _ = try? await self?.worker?.request("warm", ["key": key]) }
            }
            music.soundfontPath = { [weak self] in
                guard let self, self.soundfontPresent else { return nil }
                return self.storage?.soundfont.path
            }
            music.onSaveState = { [weak self] state in
                guard let self else { return }
                if !self.vault.configured {
                    try? self.storage?.save(state, name: "music-state.json")
                }
                self.scheduleMusicStateSync(state)
            }
            music.onNotice = { [weak self] message in
                self?.notice = message
            }
            music.onTrackStarted = { [weak self] track in
                self?.recordRecentSong(track)
            }

            if isAutomatedLaunch && args.contains("-peartube-ui-seed-music") {
                let seedAudioUrl = ProcessInfo.processInfo.environment["PEARTUBE_E2E_AUDIO_URL"]
                    .flatMap { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0 }
                    ?? "http://127.0.0.1:1/seed-track-1.flac"
                let seedEntries = [
                    MediaEntry(
                        key: "seed-track-1",
                        mediaID: "album:seed-nocturne:s01e01",
                        title: "Lunar Tides · Nocturne",
                        size: 24_000_000,
                        local: true,
                        streamURL: seedAudioUrl,
                        seasonNumber: 1,
                        episodeNumber: 1,
                        seriesKey: "album:seed-nocturne",
                        music: MusicMeta(title: "Midnight Echo", artist: "Lunar Tides")
                    ),
                    MediaEntry(
                        key: "seed-track-2",
                        mediaID: "album:seed-nocturne:s01e02",
                        title: "Lunar Tides · Nocturne",
                        size: 21_500_000,
                        local: true,
                        streamURL: "http://127.0.0.1:1/seed-track-2.flac",
                        seasonNumber: 1,
                        episodeNumber: 2,
                        seriesKey: "album:seed-nocturne",
                        music: MusicMeta(title: "Quiet Harbor", artist: "Lunar Tides")
                    )
                ]
                self.uiSeedMusicEntries = seedEntries
                self.entries = seedEntries
            }

            let worker = try Worker(); self.worker = worker
            worker.onEvent = { [weak self] event in self?.receive(event) }
            workerOpened(worker)
            if onboardingCompleted {
                Task { await start() }
            }
            registerVaultLifecycleObservers()
            pollTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(250))
                    guard let self else { return }
                    self.music.poll()
                    if self.background { continue }
                    self.player.poll(); self.tickCount += 1
                    self.recordProgress()
                    if self.tickCount % 8 == 0 {
                        await self.refresh()
                        if self.hasActiveJobs || self.showAdd {
                            await self.refreshJobs(silent: true)
                        }
                    }
                    self.writeEvidence()
                }
            }
        } catch { self.error = error.localizedDescription; showSettings = true }
    }

    private func workerOpened(_ worker: Worker) {
        workerOpenedAt = Date()
        // The worklet takes its cast storage once, before any other method reaches it (the Mac and the
        // phone send it the moment their worker exists). `openWorkerIfClosed` waits for this.
        let castStorage = self.castStorage
        workerInit = Task { _ = try? await worker.request("init", ["castStorage": castStorage]) }
        if workerSuspendedInModel { worker.suspend() }
    }

    /// Returns once the worker is open and initialized. Reopens it as often as `workerRestartsLeft` allows.
    private func openWorkerIfClosed(_ worker: Worker) async throws {
        if let reason = worker.closeReason {
            guard workerRestartsLeft > 0 else { throw WorkerError(message: reason) }
            workerRestartsLeft -= 1
            try await worker.reopen {
                workerOpened(worker)
                if error == reason { error = nil }
            }
        }
        _ = await workerInit?.value
    }

    func normalizeSettings(_ raw: [String: Any], requireChannel: Bool = false) async throws -> Settings {
        guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
        let res = try await worker.request("normalizeSettings", ["settings": raw, "requireChannel": requireChannel]) as? [String: Any] ?? [:]
        let data = try JSONSerialization.data(withJSONObject: res)
        return try JSONDecoder().decode(Settings.self, from: data)
    }

    // Launch arguments (UI tests, dev runs) apply once per launch, so a later Settings save sticks.
    private var launchArgumentsApplied = false
    private func applyLaunchArguments() async throws {
        guard !launchArgumentsApplied else { return }
        let args = ProcessInfo.processInfo.arguments
        func argument(_ name: String) -> String? { guard let i = args.firstIndex(of: name), args.indices.contains(i + 1) else { return nil }; return args[i + 1] }
        guard ["-peartube-tracker", "-peartube-bootstrap", "-peartube-lan", "-peartube-relays", "-peartube-private"].contains(where: { argument($0) != nil }) else { launchArgumentsApplied = true; return }
        // Start from everything saved (phrase, cache limit, …) and overlay only what the arguments name.
        var raw = settings.json
        if let v = argument("-peartube-tracker") { raw["tracker"] = v }
        if let v = argument("-peartube-relays") { raw["relayThrough"] = v }
        if let v = argument("-peartube-bootstrap") { raw["bootstrap"] = v }
        if let v = argument("-peartube-lan") { raw["lanDiscovery"] = v.lowercased() == "true" }
        if let v = argument("-peartube-private") { raw["privateRouting"] = v.lowercased() == "true" }
        var next = try await normalizeSettings(raw, requireChannel: false)
        next.configured = true
        settings = next
        markOnboardingCompleted()
        try saveSettingsToDisk(settings)
        launchArgumentsApplied = true
    }
    func start(masterSeed: String? = nil, transientMnemonic: String? = nil) async {
        while case .starting(let current) = node {
            await current.value
            if masterSeed == nil && transientMnemonic == nil { return }
        }
        let task = Task { await runStart(masterSeed: masterSeed, transientMnemonic: transientMnemonic) }
        node = .starting(task)
        await task.value
    }
    private func runStart(masterSeed: String? = nil, transientMnemonic: String? = nil) async {
        defer { writeEvidence(force: true) }
        guard let worker, let storage else { node = .idle; return }
        while true {
            do {
                try await openWorkerIfClosed(worker)
                try await applyLaunchArguments()
                var startSettings = settings.json
                if let transientMnemonic, !transientMnemonic.isEmpty {
                    startSettings["mnemonic"] = transientMnemonic
                }
                status = try await worker.start(
                    storageDir: storage.node.path,
                    settings: startSettings,
                    masterSeed: masterSeed
                )
                if let reason = worker.closeReason { throw WorkerError(message: reason) }
                break
            } catch {
                if worker.isClosed && workerRestartsLeft > 0 { continue }
                node = .idle
                self.error = worker.closeReason ?? error.localizedDescription
                return
            }
        }
        recordNetworkSample()
        node = .running
        await refreshCast()
        await refresh()
        await refreshJobs(silent: true)
        await loadSoulseekSettings()
        await loadExternalConfig()
        await refreshPairStatus()
        if vault.configured && vault.locked {
            clearInMemoryPersonalState()
        } else {
            if vault.configured {
                await migrateLocalStateToAccountStoreIfNeeded()
            }
            await pullAccountSync()
        }
    }
    func save(_ next: Settings) async {
        guard !busy else { return }
        let previous = settings
        do {
            var sanitized = next
            sanitized.mnemonic = ""
            try saveSettingsToDisk(sanitized)
            recordProgress(force: true); clearVideoQueueState(); clearActiveExternalPlayback(); player.close()
            let wasPlaying = music.isPlaying
            let queue = music.park()
            if wasPlaying { music.onSaveState?(queue) }
            settings = sanitized; entries = []; status = [:]; downBpsHistory = []; upBpsHistory = []; sourceFilter = ""; showSettings = false
            if sanitized.configured || sanitized.hasSources { markOnboardingCompleted() }
            workerRestartsLeft = Self.workerRestartLimit
            await start()
            if !applyingRemoteAccountSync,
               sanitized.privateRouting != previous.privateRouting ||
                sanitized.relayThrough != previous.relayThrough ||
                sanitized.bootstrap != previous.bootstrap {
                await syncNetworkPrefs(sanitized)
            }
        } catch { self.error = error.localizedDescription }
    }
    private func receive(_ event: [String: Any]) {
        switch event.string("event") {
        case "update": Task {
            await refresh()
            // Later answers to a recent global search arrive as updates: ask the same query again.
            if !globalBusy && Date().timeIntervalSince(globalAskedAt) < 60 { await fetchGlobal() }
        }
        case "cast": cast = event.object("cast"); recordProgress(); reconcileBackground()
        case "vault":
            let nextVault = VaultStatus(event.object("vault"))
            let lockedNow = nextVault.configured && nextVault.locked
            let unlockedNow = vault.locked && !nextVault.locked
            if pendingVaultLock && !nextVault.locked {
                var lockedCopy = nextVault
                lockedCopy.locked = true
                vault = lockedCopy
            } else {
                vault = nextVault
            }
            if nextVault.configured { markOnboardingCompleted() }
            if lockedNow {
                applyVaultLockLocally()
            } else if unlockedNow && !pendingVaultLock {
                Task {
                    await migrateLocalStateToAccountStoreIfNeeded()
                    await pullAccountSync()
                    await refresh()
                }
            }
        case "account":
            Task { await pullAccountSync() }
        case "pair":
            pairStatus = PairStatus(event.object("pair"))
        case "sources":
            settings.sources = event.objects("sources").map(SourceSpec.init)
            do { try saveSettingsToDisk(settings) } catch { self.error = error.localizedDescription }
            Task { await refresh() }
        case "fatal":
            error = event.string("error").isEmpty ? "The embedded P2P worker stopped." : event.string("error")
            if worker?.isClosed == true {
                status = [:]
                // Only a worker that dies soon after it opened uses up the tries.
                if Date().timeIntervalSince(workerOpenedAt) > 60 { workerRestartsLeft = Self.workerRestartLimit }
                // While the node is starting, `runStart` handles the closed worker.
                if running {
                    node = .idle
                    if onboardingCompleted && !background { Task { await start() } }
                }
            }
        default: break
        }
        writeEvidence(force: true)
    }
    func refresh() async {
        guard running, !background || !session.isEmpty else { return }
        if refreshInFlight { refreshAgain = true; return }
        refreshInFlight = true
        defer { refreshInFlight = false }
        repeat {
            refreshAgain = false
            do {
                guard let worker else { return }
                status = try await worker.request("status") as? [String: Any] ?? [:]
                recordNetworkSample()
                let rows = try await worker.request("search", ["id": NSNull()]) as? [[String: Any]] ?? []
                if let ident = try? await worker.request("identity", ["revealMnemonic": false]) as? [String: Any] { identity = ident }
                if let vs = try? await worker.vaultStatus() {
                    var nextVault = VaultStatus(vs)
                    if pendingVaultLock && !nextVault.locked {
                        nextVault.locked = true
                    }
                    vault = nextVault
                    if vault.configured { markOnboardingCompleted() }
                    if vault.configured && vault.locked {
                        clearInMemoryPersonalState()
                    }
                }
                if let acc = try? await worker.accountSyncStatus() {
                    accountSyncStatus = acc
                }
                var seen = Set<String>()
                let liveEntries = rows.map(MediaEntry.init).filter { !$0.key.isEmpty && seen.insert($0.key).inserted }
                let seedExtras = uiSeedMusicEntries.filter { seen.insert($0.key).inserted }
                entries = liveEntries + seedExtras
                if showCast || showRemote || !session.isEmpty { await refreshCast() }
            } catch { self.error = error.localizedDescription; break }
        } while refreshAgain && running
        writeEvidence(force: true)
    }
    var apiBaseURL: URL? {
        let raw = status.string("apiUrl")
        if !raw.isEmpty, let url = URL(string: raw) {
            if url.host?.lowercased() == "peartube.ipc" && WorkerRPCTransport.current == nil {
                return nil
            }
            return url
        }
        if running && WorkerRPCTransport.current != nil {
            return URL(string: "http://peartube.ipc")
        }
        return nil
    }
    var loopback: LoopbackApi? { apiBaseURL.map { LoopbackApi(baseURL: $0) } }
    var activeJobs: [AcquireJob] { jobs.filter(\.isActive) }
    var hasActiveJobs: Bool { jobs.contains(where: \.isActive) }
    func posterURL(imdb: String?) -> URL? {
        guard let imdb, !imdb.isEmpty, let apiBaseURL else { return nil }
        return apiBaseURL.appendingPathComponent("v1/poster/\(imdb)")
    }
    func backdropURL(imdb: String?) -> URL? {
        guard let imdb, !imdb.isEmpty, let apiBaseURL else { return nil }
        return apiBaseURL.appendingPathComponent("v1/backdrop/\(imdb)")
    }
    func logoURL(imdb: String?) -> URL? {
        guard let imdb, !imdb.isEmpty, let apiBaseURL else { return nil }
        return apiBaseURL.appendingPathComponent("v1/logo/\(imdb)")
    }
    func discoverImageURL(_ path: String) -> URL? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.hasPrefix("/") {
            guard let apiBaseURL else { return nil }
            return URL(string: trimmed, relativeTo: apiBaseURL)?.absoluteURL
        }
        return URL(string: trimmed)
    }
    var sources: [[String: Any]] { status.objects("sources") }
    var discovered: [[String: Any]] { status.objects("discoveredSources") }
    var receivers: [CastReceiver] { cast.objects("receivers").map { CastReceiver(json: $0) } }
    var session: [String: Any] { cast.object("session") }
    var remoteState: PlaybackState { PlaybackState(json: session.object("state")) }
    var contextualQuery: Bool {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return (trimmed.count == 64 && trimmed.allSatisfy(\.isHexDigit))
            || trimmed.lowercased().hasPrefix("peartube:")
            || isHTTPURL(trimmed)
    }
    var visibleEntries: [MediaEntry] {
        entries.filter { entry in
            (contextualQuery || query.isEmpty || "\(entry.title) \(entry.mediaID)".localizedCaseInsensitiveContains(query)) &&
            (sourceFilter.isEmpty || entry.source == sourceFilter) &&
            (filter != "Movies" || entry.episode == nil) && (filter != "Series" || entry.episode != nil) && (filter != "On Device" || entry.saved)
        }.sorted { a, b in a.title.localizedStandardCompare(b.title) == .orderedAscending }
    }
    var continueEntries: [MediaEntry] {
        entries.filter { !$0.isAlbumTrack && history[$0.key]?.partial == true }
            .sorted { (history[$0.key]?.updatedAt ?? 0) > (history[$1.key]?.updatedAt ?? 0) }
    }
    var continueVideos: [(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)] {
        var out: [(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)] = []
        for tile in catalog.allVideos {
            for item in tile.items {
                if let p = history[item.entry.key], p.partial {
                    out.append((tile: tile, entry: item.entry, progress: p))
                }
            }
        }
        return out.sorted { $0.progress.updatedAt > $1.progress.updatedAt }
    }
    func seriesNext(_ episodes: [MediaEntry]) -> MediaEntry? {
        let ordered = episodes.sorted { $0.episodeOrder < $1.episodeOrder }
        guard let latest = ordered.filter({ history[$0.key] != nil }).max(by: { (history[$0.key]?.updatedAt ?? 0) < (history[$1.key]?.updatedAt ?? 0) }) else { return ordered.first }
        if history[latest.key]?.partial == true { return latest }
        guard let i = ordered.firstIndex(of: latest), ordered.indices.contains(i + 1) else { return ordered.first }
        return ordered[i + 1]
    }
    func resumePosition(_ entry: MediaEntry) -> Double { history[entry.key].flatMap { $0.partial ? $0.positionMs : nil } ?? 0 }

    var networkSnapshot: NetworkSnapshot {
        let routesDict = status.object("routes")
        func makeRoute(_ key: String, label: String, fallbackPeers: Int = 0) -> RouteSnapshot {
            let r = routesDict.object(key)
            let peers = r["peers"] != nil ? Int(r.number("peers")) : fallbackPeers
            return RouteSnapshot(
                key: key,
                label: label,
                peers: max(0, peers),
                downBps: max(0, r.number("downBps")),
                upBps: max(0, r.number("upBps")),
                rxBytes: max(0, r.number("rxBytes")),
                txBytes: max(0, r.number("txBytes"))
            )
        }
        let lan = makeRoute("lan", label: "Home network", fallbackPeers: Int(status.number("lanPeers")))
        let internet = makeRoute("public", label: "Internet", fallbackPeers: Int(status.number("peers")))
        let priv = makeRoute("private", label: "Private route")
        let rx = max(0, status.number("rxBytes"))
        let tx = max(0, status.number("txBytes"))
        let cached = max(0, status.number("cachedBytes"))
        let rawMax = status.number("cacheMaxBytes")
        let cacheMax = rawMax > 0 ? rawMax : Double(max(1, settings.cacheMaxGb)) * 1024.0 * 1024.0 * 1024.0
        let rec = status.object("reciprocity")
        let ratio = rec["ratio"] != nil ? max(0, rec.number("ratio")) : (rx > 0 ? tx / rx : 0)
        return NetworkSnapshot(
            lan: lan,
            internet: internet,
            privateRoute: priv,
            downBps: max(0, status.number("downBps")),
            upBps: max(0, status.number("upBps")),
            rxBytes: rx,
            txBytes: tx,
            cachedBytes: cached,
            cacheMaxBytes: cacheMax,
            reciprocityRatio: ratio
        )
    }

    private func recordNetworkSample() {
        guard !status.isEmpty else { return }
        downBpsHistory.append(max(0, status.number("downBps")))
        upBpsHistory.append(max(0, status.number("upBps")))
        if downBpsHistory.count > 40 {
            downBpsHistory.removeFirst(downBpsHistory.count - 40)
        }
        if upBpsHistory.count > 40 {
            upBpsHistory.removeFirst(upBpsHistory.count - 40)
        }
    }

    func primaryEntry(for tile: LibraryTile) -> MediaEntry? {
        if tile.kind == .show {
            return seriesNext(tile.items.map(\.entry))
        }
        return tile.firstEntry
    }

    func pickSurpriseVideo(excluding excludedTileKey: String? = nil, from poolSource: [LibraryTile]? = nil) -> LibraryTile? {
        let base = (poolSource ?? catalog.allVideos).filter { tile in
            guard let entry = primaryEntry(for: tile) else { return false }
            return entry.playable
        }
        guard !base.isEmpty else { return nil }
        let candidates = base.filter { $0.key != excludedTileKey }
        let usable = candidates.isEmpty ? base : candidates
        func isUnwatched(_ tile: LibraryTile) -> Bool {
            !tile.items.contains { (history[$0.entry.key]?.positionMs ?? 0) > 0 }
        }
        func isSaved(_ tile: LibraryTile) -> Bool {
            tile.isFullySaved || tile.saved > 0
        }
        let savedUnwatched = usable.filter { isSaved($0) && isUnwatched($0) }
        if let pick = savedUnwatched.randomElement() { return pick }
        let anyUnwatched = usable.filter { isUnwatched($0) }
        if let pick = anyUnwatched.randomElement() { return pick }
        let anySaved = usable.filter { isSaved($0) }
        if let pick = anySaved.randomElement() { return pick }
        return usable.randomElement()
    }

    func playRandomVideo(excluding excludedTileKey: String? = nil, from poolSource: [LibraryTile]? = nil) {
        guard let tile = pickSurpriseVideo(excluding: excludedTileKey, from: poolSource),
              let entry = primaryEntry(for: tile) else { return }
        play(entry)
    }

    func openSearch(query text: String? = nil, askRelays: Bool = false) {
        room = .search
        if let text {
            query = text
            if askRelays {
                Task { await searchAll(text) }
            }
        } else {
            focusSearchTrigger += 1
            searchAutoFocus = true
        }
    }

    func play(_ entry: MediaEntry, at position: Double? = nil, localOnly: Bool = false) {
        playEntryInternal(entry, at: position, localOnly: localOnly, preserveQueue: false)
    }

    private func beginPlayRequest() -> UUID {
        supersedePlayRequest()
        externalPlayBusy = true
        return playRequest
    }

    private func endPlayRequest(_ request: UUID) {
        if playRequest == request { externalPlayBusy = false }
    }

    private func supersedePlayRequest() {
        videoQueueLoadTask?.cancel()
        videoQueueLoadTask = nil
        playRequest = UUID()
        externalPlayBusy = false
    }

    /// `resolved`: the worker already chose this entry for a play request, so do not ask it again.
    private func playEntryInternal(
        _ entry: MediaEntry,
        at position: Double? = nil,
        localOnly: Bool = false,
        resolved: Bool = false,
        preserveQueue: Bool
    ) {
        if !resolved { supersedePlayRequest() }
        if entry.locked {
            error = "Subscriber pass needed: paste this channel's peartube://access/… pass to unlock."
            return
        }
        if entry.canQueueAsTrack {
            if let row = catalog.trackRow(forKey: entry.key) {
                if let album = catalog.tile(forKey: row.albumKey) {
                    let tracks = catalog.tracks(forAlbum: album)
                    let idx = tracks.firstIndex { $0.entry.key == entry.key } ?? 0
                    music.playTrackList(tracks, startIndex: idx, sourceLabel: album.album.isEmpty ? album.title : album.album)
                } else {
                    music.playTrackList([row], startIndex: 0, sourceLabel: row.albumTitle)
                }
                return
            }
        }
        cancelVideoAutoAdvance(resetEndedKey: true)
        let matchedImdb = CatalogText.matchIMDb(entry.mediaID)
        let entrySeason = entry.seasonNumber ?? matchedImdb?.season
        let entryEpisode = entry.episodeNumber ?? matchedImdb?.episode
        let isEpisode = entrySeason != nil && entryEpisode != nil
        var shouldHydrateImdb: String? = nil
        if !preserveQueue {
            if isEpisode, let s = entrySeason, let e = entryEpisode {
                let initial = buildLocalSeriesQueue(for: entry, season: s, episode: e)
                seriesQueueHydrationTask?.cancel()
                seriesQueueHydrationTask = nil
                lastPrewarmedSignature = nil
                videoQueue = initial.items
                videoQueueIndex = initial.startIndex
                videoQueueShuffle = false
                videoQueueLabel = initial.label
                if let imdb = matchedImdb?.imdb, !imdb.isEmpty {
                    shouldHydrateImdb = imdb
                }
            } else {
                // Standalone Movie or Clip play clears any stale queue so it stops when finished.
                clearVideoQueueState()
            }
        }
        let start = position ?? resumePosition(entry)
        if !localOnly, let receiver = session["receiverId"] as? String ?? selectedReceiver {
            Task { await castPlay(receiver: receiver, entry: entry, position: start) }; return
        }
        let heldLocally = entry.local || (entry.size > 0 && entry.cachedBytes >= entry.size)
        if !localOnly && !resolved && !heldLocally {
            let parts = entry.mediaID.split(separator: ":")
            let imdb = parts.count >= 2 && parts[0].lowercased() == "imdb" && parts[1].lowercased().hasPrefix("tt")
                ? String(parts[1]).lowercased()
                : nil
            let isSeries = entry.seasonNumber != nil && entry.episodeNumber != nil
            if imdb != nil || isSeries {
                let title = entry.baseTitle.isEmpty ? entry.title : entry.baseTitle
                let yearInt = entry.year.flatMap { Int($0.prefix(4)) }
                let type = isSeries ? "series" : "movie"
                let request = beginPlayRequest()
                Task {
                    await self.playAnyTitle(
                        id: entry.mediaID,
                        imdbId: imdb,
                        type: type,
                        title: title,
                        year: yearInt,
                        season: entry.seasonNumber,
                        episode: entry.episodeNumber,
                        preserveQueue: preserveQueue,
                        startPosition: position,
                        request: request
                    )
                }
                return
            }
        }
        // Rule 3: Music waits for a video. Pause music, keep its track/position/queue, and mark `Paused for a video`.
        music.pauseForVideo()
        showMusicPlayer = false
        clearActiveExternalPlayback()
        recordProgress(force: true)
        beginRecentWatchForLibraryEntry(entry, startMs: Int64(max(0, start)))
        let warmKey = entry.key
        Task { _ = try? await self.worker?.request("warm", ["key": warmKey]) }
        let sf2 = soundfontPresent ? storage?.soundfont.path : nil
        player.open(entry, at: start, soundfont: sf2)
        showSettings = false
        prewarmNextQueuedVideo()
        if let imdb = shouldHydrateImdb, let s = entrySeason, let e = entryEpisode {
            hydrateSeriesQueueIfNeeded(
                imdbId: imdb,
                title: entry.baseTitle.isEmpty ? entry.title : entry.baseTitle,
                year: entry.year.flatMap { Int($0.prefix(4)) },
                currentSeason: s,
                currentEpisode: e,
                expectedEntryKey: entry.key,
                preferredCurrentEntry: entry
            )
        }
        writeEvidence(force: true)
    }

    func switchFormat(_ entry: MediaEntry) {
        let position = player.state.positionMs
        let paused = !player.state.playing
        clearActiveExternalPlayback()
        recordProgress(force: true)
        let warmKey = entry.key
        Task { _ = try? await self.worker?.request("warm", ["key": warmKey]) }
        player.open(entry, at: position, paused: paused, soundfont: soundfontPresent ? storage?.soundfont.path : nil)
    }

    func closePlayback() {
        supersedePlayRequest()
        cancelVideoAutoAdvance(resetEndedKey: true)
        if videoQueueIndex != nil {
            clearVideoQueueState()
        }
        recordProgress(force: true)
        clearActiveExternalPlayback()
        activeRecentWatchContext = nil
        player.close(deactivateAudioSession: !music.isPlaying)
        writeEvidence(force: true)
    }

    /// Rule 4: Starting music closes an open video while preserving its watch position for Keep playing.
    private func closePlaybackForMusic() {
        guard player.entry != nil else { return }
        cancelVideoAutoAdvance(resetEndedKey: true)
        if videoQueueIndex != nil {
            clearVideoQueueState()
        }
        recordProgress(force: true)
        clearActiveExternalPlayback()
        activeRecentWatchContext = nil
        player.close(deactivateAudioSession: false)
        writeEvidence(force: true)
    }

    private func clearActiveExternalPlayback() {
        activeExternalPlayback = nil
        activeExternalSaveBusy = false
        activeExternalSaved = false
        activeDiscoverChapters = []
        activeDiscoverStoryboard = nil
    }

    // MARK: - Unified Video Playback Queue

    var currentQueuedVideo: VideoQueueItem? {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx) else { return nil }
        return videoQueue[idx]
    }

    var nextQueuedVideo: VideoQueueItem? {
        guard let idx = videoQueueIndex, videoQueue.indices.contains(idx + 1) else { return nil }
        return videoQueue[idx + 1]
    }

    var hasNextQueuedVideo: Bool {
        nextQueuedVideo != nil
    }

    var upcomingQueuedVideos: [(index: Int, item: VideoQueueItem)] {
        if let idx = videoQueueIndex, videoQueue.indices.contains(idx) {
            guard idx + 1 < videoQueue.count else { return [] }
            return ((idx + 1)..<videoQueue.count).map { ($0, videoQueue[$0]) }
        }
        return videoQueue.enumerated().map { ($0.offset, $0.element) }
    }

    var upcomingQueuedVideoCount: Int {
        upcomingQueuedVideos.count
    }

    func clearVideoQueueState() {
        cancelVideoAutoAdvance(resetEndedKey: true)
        supersedePlayRequest()
        seriesQueueHydrationTask?.cancel()
        seriesQueueHydrationTask = nil
        lastPrewarmedSignature = nil
        videoQueue = []
        videoQueueIndex = nil
        videoQueueShuffle = false
        videoQueueLabel = ""
    }

    func showQueueItems(for tile: LibraryTile, preferring selected: MediaEntry? = nil) -> [VideoQueueItem] {
        let playable = tile.items.filter { $0.entry.playable }
        var byEpisode: [String: TileItem] = [:]
        for item in playable {
            let epKey = item.entry.mediaID.isEmpty ? item.entry.key : item.entry.mediaID
            if let sel = selected, item.entry.key == sel.key {
                byEpisode[epKey] = item
            } else if byEpisode[epKey] == nil {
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

    private func buildLocalSeriesQueue(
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
        let matchingEntries = entries.filter { candidate in
            guard candidate.playable else { return false }
            let cs = candidate.seasonNumber ?? CatalogText.matchIMDb(candidate.mediaID)?.season
            let ce = candidate.episodeNumber ?? CatalogText.matchIMDb(candidate.mediaID)?.episode
            guard cs != nil && ce != nil else { return false }
            if let imdb = matchedImdb, !imdb.isEmpty {
                return CatalogText.matchIMDb(candidate.mediaID)?.imdb == imdb
            }
            return candidate.groupKey == entry.groupKey
        }
        var byEp: [String: MediaEntry] = [:]
        for cand in matchingEntries {
            let cs = cand.seasonNumber ?? CatalogText.matchIMDb(cand.mediaID)?.season ?? 0
            let ce = cand.episodeNumber ?? CatalogText.matchIMDb(cand.mediaID)?.episode ?? 0
            let key = "\(cs):\(ce)"
            if cand.key == entry.key || byEp[key] == nil {
                byEp[key] = cand
            }
        }
        byEp["\(season):\(episode)"] = entry
        let ordered = PlaybackContinuity.orderedSeriesEpisodes(
            Array(byEp.values),
            startingSeason: season,
            seasonOf: { $0.seasonNumber ?? CatalogText.matchIMDb($0.mediaID)?.season ?? 0 },
            episodeOf: { $0.episodeNumber ?? CatalogText.matchIMDb($0.mediaID)?.episode ?? 0 }
        )
        let label = entry.baseTitle.isEmpty ? entry.title : entry.baseTitle
        let items = ordered.map { VideoQueueItem.fromEntry($0) }
        let idx = items.firstIndex { $0.entry?.key == entry.key } ?? 0
        return (items, idx, label)
    }

    private func hydrateSeriesQueueIfNeeded(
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

                let includeSpecials = currentSeason == 0
                struct EpKey: Hashable { let season: Int; let episode: Int }

                var localByKey: [EpKey: MediaEntry] = [:]
                for cand in self.entries where cand.playable {
                    guard CatalogText.matchIMDb(cand.mediaID)?.imdb == cleanImdb else { continue }
                    guard let s = cand.seasonNumber ?? CatalogText.matchIMDb(cand.mediaID)?.season,
                          let e = cand.episodeNumber ?? CatalogText.matchIMDb(cand.mediaID)?.episode else { continue }
                    if !includeSpecials && s == 0 { continue }
                    let key = EpKey(season: s, episode: e)
                    if cand.key == preferredCurrentEntry?.key || localByKey[key] == nil {
                        localByKey[key] = cand
                    }
                }
                if let preferredCurrentEntry {
                    localByKey[EpKey(season: currentSeason, episode: currentEpisode)] = preferredCurrentEntry
                }

                var catalogByKey: [EpKey: CatalogEpisode] = [:]
                for ep in detail.episodes {
                    if !includeSpecials && ep.season == 0 { continue }
                    let key = EpKey(season: ep.season, episode: ep.episode)
                    if catalogByKey[key] == nil {
                        catalogByKey[key] = ep
                    }
                }

                var allKeys = Set(localByKey.keys).union(catalogByKey.keys)
                allKeys.insert(EpKey(season: currentSeason, episode: currentEpisode))
                let sortedKeys = allKeys.sorted { a, b in
                    if a.season != b.season { return a.season < b.season }
                    return a.episode < b.episode
                }
                guard sortedKeys.count > 1 else { return }

                let showTitle = detail.title.isEmpty ? title : detail.title
                let poster = detail.poster.isEmpty ? self.posterURL(imdb: cleanImdb)?.absoluteString : detail.poster
                let merged: [VideoQueueItem] = sortedKeys.map { key in
                    if let local = localByKey[key] {
                        let code = String(format: "S%02dE%02d", key.season, key.episode)
                        let epTitle = catalogByKey[key]?.title ?? ""
                        let displayTitle = epTitle.isEmpty ? "\(showTitle) · \(code)" : "\(showTitle) · \(code) — \(epTitle)"
                        return VideoQueueItem.fromEntry(local, title: displayTitle, subtitle: code, posterUrl: poster)
                    }
                    if let cat = catalogByKey[key] {
                        return VideoQueueItem.fromCatalogEpisode(detail: detail, episode: cat)
                    }
                    let code = String(format: "S%02dE%02d", key.season, key.episode)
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
                // Non-fatal: background series queue hydration is opportunistic.
            }
        }
    }

    func startShowQueue(for tile: LibraryTile, startingAt entry: MediaEntry? = nil, shuffle: Bool = false) {
        let items = showQueueItems(for: tile, preferring: entry)
        guard !items.isEmpty else {
            if let entry { play(entry) }
            return
        }
        if shuffle {
            startVideoQueue(items, startIndex: 0, shuffle: true, label: tile.title)
            return
        }
        let target = entry ?? seriesNext(items.compactMap(\.entry))
        let startIdx: Int
        if let target {
            startIdx = items.firstIndex {
                $0.entry?.key == target.key || (!target.mediaID.isEmpty && $0.entry?.mediaID == target.mediaID)
            } ?? 0
        } else {
            startIdx = 0
        }
        startVideoQueue(items, startIndex: startIdx, shuffle: false, label: tile.title)
        if let imdb = tile.imdb, !imdb.isEmpty,
           let active = items[startIdx].entry,
           let s = items[startIdx].season ?? active.seasonNumber,
           let e = items[startIdx].episode ?? active.episodeNumber {
            hydrateSeriesQueueIfNeeded(
                imdbId: imdb,
                title: tile.title,
                year: tile.year.flatMap { Int($0.prefix(4)) },
                currentSeason: s,
                currentEpisode: e,
                expectedEntryKey: active.key,
                preferredCurrentEntry: active
            )
        }
    }

    func startCatalogSeriesQueue(imdbId: String, title: String, year: Int? = nil, shuffle: Bool = false) async {
        let request = beginPlayRequest()
        defer { endPlayRequest(request) }
        do {
            let detail = try await loadCatalogTitleDetail(imdbId: imdbId, type: "series")
            guard playRequest == request else { return }
            let ordered = PlaybackContinuity.orderedSeriesEpisodes(
                detail.episodes,
                startingSeason: nil,
                seasonOf: \.season,
                episodeOf: \.episode
            )
            if ordered.isEmpty {
                await playAnyTitle(
                    id: "imdb:\(imdbId):s01e01",
                    imdbId: imdbId,
                    type: "series",
                    title: title,
                    year: year,
                    season: 1,
                    episode: 1
                )
                return
            }
            let items = ordered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
            startVideoQueue(items, startIndex: 0, shuffle: shuffle, label: detail.title)
        } catch {
            if playRequest == request { self.error = error.localizedDescription }
        }
    }

    func startVideoQueue(
        _ items: [VideoQueueItem],
        startIndex: Int = 0,
        shuffle: Bool = false,
        label: String = ""
    ) {
        guard !items.isEmpty else { return }
        cancelVideoAutoAdvance(resetEndedKey: true)
        lastPrewarmedSignature = nil
        if shuffle {
            let shuffledItems = items.shuffled()
            videoQueue = shuffledItems
            videoQueueIndex = 0
            videoQueueShuffle = true
            videoQueueLabel = label
            playVideoQueueAt(index: 0, startPosition: 0)
        } else {
            let clamped = max(0, min(startIndex, items.count - 1))
            videoQueue = items
            videoQueueIndex = clamped
            videoQueueShuffle = false
            videoQueueLabel = label
            playVideoQueueAt(index: clamped, startPosition: nil)
        }
    }

    func enqueueVideo(_ item: VideoQueueItem, playNext: Bool = false) {
        if let currentEntry = player.entry {
            if let idx = videoQueueIndex, videoQueue.indices.contains(idx) {
                if playNext {
                    videoQueue.insert(item, at: idx + 1)
                } else {
                    videoQueue.append(item)
                }
            } else {
                let currentItem: VideoQueueItem
                if let ext = activeExternalPlayback {
                    currentItem = VideoQueueItem(
                        entry: nil,
                        id: ext.id.isEmpty ? currentEntry.mediaID : ext.id,
                        imdbId: CatalogText.matchIMDb(ext.id)?.imdb,
                        mediaType: currentEntry.seasonNumber != nil ? "series" : "movie",
                        title: ext.title.isEmpty ? currentEntry.title : ext.title,
                        subtitle: "Now playing",
                        year: ext.year,
                        season: currentEntry.seasonNumber,
                        episode: currentEntry.episodeNumber,
                        posterUrl: nil,
                        searchTitle: currentEntry.baseTitle
                    )
                } else {
                    currentItem = VideoQueueItem.fromEntry(currentEntry)
                }
                videoQueue = [currentItem, item]
                videoQueueIndex = 0
                videoQueueShuffle = false
            }
            prewarmNextQueuedVideo()
            notice = playNext ? "Playing next: \(item.title)" : "Added to queue: \(item.title)"
        } else {
            videoQueueIndex = nil
            if playNext {
                videoQueue.insert(item, at: 0)
            } else {
                videoQueue.append(item)
            }
            prewarmVideoQueueItem(videoQueue.first)
            notice = playNext
                ? "Playing next: \(item.title)"
                : "Added to queue: \(item.title) (\(videoQueue.count) queued)"
        }
    }

    func playNextInVideoQueue() {
        cancelVideoAutoAdvance(resetEndedKey: true)
        if let idx = videoQueueIndex {
            guard videoQueue.indices.contains(idx + 1) else { return }
            playVideoQueueAt(index: idx + 1, startPosition: 0)
        } else if !videoQueue.isEmpty {
            playVideoQueueAt(index: 0, startPosition: nil)
        }
    }

    func jumpToVideoQueue(index: Int) {
        guard videoQueue.indices.contains(index) else { return }
        cancelVideoAutoAdvance(resetEndedKey: true)
        playVideoQueueAt(index: index, startPosition: 0)
    }

    func removeFromVideoQueue(index: Int) {
        guard videoQueue.indices.contains(index) else { return }
        if videoQueueIndex == index { return }
        let wasNext = videoQueueIndex.map { $0 + 1 == index } ?? (videoQueueIndex == nil && index == 0)
        videoQueue.remove(at: index)
        if let current = videoQueueIndex, index < current {
            videoQueueIndex = current - 1
        }
        if videoQueue.isEmpty {
            clearVideoQueueState()
            return
        }
        if wasNext {
            cancelVideoAutoAdvance()
            if videoQueueIndex != nil {
                prewarmNextQueuedVideo()
            } else {
                prewarmVideoQueueItem(videoQueue.first)
            }
        }
    }

    func shuffleUpcomingVideoQueue() {
        if let idx = videoQueueIndex, videoQueue.indices.contains(idx) {
            guard videoQueue.count - (idx + 1) >= 2 else { return }
            let head = Array(videoQueue[...idx])
            let tail = Array(videoQueue[(idx + 1)...]).shuffled()
            videoQueue = head + tail
            videoQueueShuffle = true
            prewarmNextQueuedVideo()
            notice = "Shuffled upcoming queue"
        } else if videoQueueIndex == nil && videoQueue.count >= 2 {
            videoQueue.shuffle()
            videoQueueShuffle = true
            prewarmVideoQueueItem(videoQueue.first)
            notice = "Shuffled queue"
        }
    }

    func clearUpcomingVideoQueue() {
        cancelVideoAutoAdvance()
        if let idx = videoQueueIndex, videoQueue.indices.contains(idx) {
            videoQueue = [videoQueue[idx]]
            videoQueueIndex = 0
        } else {
            videoQueue = []
            videoQueueIndex = nil
            videoQueueLabel = ""
        }
        videoQueueShuffle = false
        lastPrewarmedSignature = nil
    }

    func prewarmNextQueuedVideo() {
        guard let next = nextQueuedVideo else { return }
        prewarmVideoQueueItem(next)
    }

    private func prewarmVideoQueueItem(_ item: VideoQueueItem?) {
        guard let item else { return }
        if item.isDiscoverVideo { return }
        let signature: String
        if let entry = item.entry {
            signature = "entry:\(entry.key)"
        } else {
            signature = "ext:\(item.id)|\(item.imdbId ?? "")|\(item.season ?? -1)|\(item.episode ?? -1)"
        }
        guard signature != lastPrewarmedSignature else { return }
        lastPrewarmedSignature = signature

        if let entry = item.entry {
            let warmKey = entry.key
            Task { [weak self] in
                _ = try? await self?.worker?.request("warm", ["key": warmKey])
            }
            return
        }
        let itemId = item.id.isEmpty ? nil : item.id
        let imdbId = item.imdbId
        let mediaType = item.mediaType
        let reqTitle = item.requestTitle
        let year = item.year
        let season = item.season
        let episode = item.episode
        Task { [weak self] in
            guard let self, let api = try? await self.ensureLoopback() else { return }
            await api.prewarmExternal(
                id: itemId,
                imdbId: imdbId,
                type: mediaType,
                title: reqTitle,
                year: year,
                season: season,
                episode: episode
            )
        }
    }

    func handleVideoPlaybackEnded() {
        guard let currentKey = player.entry?.key, !currentKey.isEmpty else { return }
        guard hasNextQueuedVideo, let next = nextQueuedVideo else { return }
        if lastEndedEntryKey == currentKey || autoAdvanceTask != nil { return }
        lastEndedEntryKey = currentKey
        recordProgress(force: true)
        prewarmNextQueuedVideo()
        pendingAutoAdvanceItem = next
        pendingAutoAdvanceSeconds = 5
        let expectedKey = currentKey
        let expectedNextUID = next.queueUID
        autoAdvanceTask = Task { [weak self] in
            for remaining in stride(from: 5, through: 1, by: -1) {
                guard let self, !Task.isCancelled else { return }
                self.pendingAutoAdvanceSeconds = remaining
                do {
                    try await Task.sleep(for: .seconds(1))
                } catch {
                    return
                }
            }
            guard let self, !Task.isCancelled else { return }
            guard self.player.entry?.key == expectedKey,
                  self.player.state.ended,
                  self.nextQueuedVideo?.queueUID == expectedNextUID else {
                self.pendingAutoAdvanceItem = nil
                self.pendingAutoAdvanceSeconds = 0
                self.autoAdvanceTask = nil
                return
            }
            self.pendingAutoAdvanceItem = nil
            self.pendingAutoAdvanceSeconds = 0
            self.autoAdvanceTask = nil
            self.playNextInVideoQueue()
        }
    }

    func cancelVideoAutoAdvance(resetEndedKey: Bool = false) {
        autoAdvanceTask?.cancel()
        autoAdvanceTask = nil
        pendingAutoAdvanceItem = nil
        pendingAutoAdvanceSeconds = 0
        if resetEndedKey {
            lastEndedEntryKey = nil
        }
    }

    private func playVideoQueueAt(index: Int, startPosition: Double?) {
        guard videoQueue.indices.contains(index) else { return }
        cancelVideoAutoAdvance(resetEndedKey: true)
        videoQueueIndex = index
        let item = videoQueue[index]

        if let entry = item.entry {
            playEntryInternal(entry, at: startPosition, localOnly: false, preserveQueue: true)
            return
        }

        if item.isDiscoverVideo, let discoverUrl = item.discoverUrl {
            if player.entry != nil && player.state.playing {
                player.pause()
            }
            let request = beginPlayRequest()
            videoQueueLoadTask = Task { [weak self] in
                guard let self else { return }
                defer { self.endPlayRequest(request) }
                let srcKind: MediaSourceKind = {
                    switch (item.discoverSource ?? "").lowercased() {
                    case "rumble": return .rumble
                    case "soundcloud": return .soundcloud
                    default: return .youtube
                    }
                }()
                await self.playDiscoverVideoInternal(
                    targetURL: discoverUrl,
                    source: srcKind,
                    fallbackId: item.id,
                    fallbackTitle: item.title,
                    fallbackCreator: item.discoverCreator ?? item.subtitle,
                    fallbackThumbnail: item.discoverThumbnail ?? item.posterUrl ?? "",
                    preserveDiscoverQueue: true,
                    startPosition: startPosition,
                    request: request
                )
            }
            return
        }

        if player.entry != nil && player.state.playing {
            player.pause()
        }
        let request = beginPlayRequest()
        videoQueueLoadTask = Task { [weak self] in
            guard let self else { return }
            defer { self.endPlayRequest(request) }
            do {
                let api = try await self.ensureLoopback()
                guard self.playRequest == request else { return }
                let res = try await api.playExternal(
                    id: item.id.isEmpty ? nil : item.id,
                    imdbId: item.imdbId,
                    type: item.mediaType,
                    title: item.requestTitle,
                    year: item.year,
                    season: item.season,
                    episode: item.episode
                )
                guard self.playRequest == request else { return }
                self.openExternalPlayResult(
                    res,
                    canonicalId: self.canonicalMediaId(
                        id: item.id,
                        imdbId: item.imdbId,
                        season: item.season,
                        episode: item.episode
                    ),
                    title: item.requestTitle,
                    year: item.year,
                    season: item.season,
                    episode: item.episode,
                    preserveQueue: true,
                    startPosition: startPosition
                )
            } catch {
                if self.playRequest == request { self.error = error.localizedDescription }
            }
        }
    }

    func recordProgress(force: Bool = false) {
        let key = player.entry?.key ?? session.object("state").object("entry").string("key")
        let mediaID = player.entry?.mediaID ?? session.object("state").object("entry").string("id")
        let playback = player.entry == nil ? remoteState : player.state
        guard !key.isEmpty, playback.positionMs > 0 else { return }
        furthestPositions = ChapterNav.recordFurthest(furthestPositions, key: key, positionMs: playback.positionMs, now: Date().timeIntervalSince1970 * 1000)

        // Keep library watch-history.json strictly for library entry keys (never ext: / disc:).
        if !key.hasPrefix("ext:") && !key.hasPrefix("disc:") {
            let previous = history[key]
            let changed = force || previous?.positionMs != playback.positionMs || previous?.durationMs != playback.durationMs
            if changed {
                let progress = WatchProgress(positionMs: playback.positionMs, durationMs: playback.durationMs, updatedAt: Date().timeIntervalSince1970 * 1000)
                history[key] = progress
                scheduleWatchProgressSync(key: key, mediaID: mediaID.isEmpty ? key : mediaID, progress: progress, immediate: force)
            }
            if !vault.configured && (force || Date().timeIntervalSince(historySaved) > 5) {
                do { try storage?.save(history, name: "watch-history.json"); historySaved = Date() } catch { self.error = error.localizedDescription }
            }
        }
        persistFurthest(force: force)

        // Update unified Recently Watched across library, external catalog, and Discover videos.
        let posMs = Int64(max(0, playback.positionMs))
        let durMs = Int64(max(0, playback.durationMs))
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if var ctx = activeRecentWatchContext, (ctx.entryKey.isEmpty || ctx.entryKey == key) {
            let changed = force || ctx.positionMs != posMs || ctx.durationMs != durMs
            if changed {
                ctx.positionMs = posMs
                if durMs > 0 { ctx.durationMs = durMs }
                ctx.watchedAtMs = nowMs
                activeRecentWatchContext = ctx
                upsertRecentWatch(ctx, forcePersist: force)
            }
        } else if let entry = player.entry {
            let item = makeRecentWatchItem(from: entry, positionMs: posMs, durationMs: durMs, watchedAtMs: nowMs)
            activeRecentWatchContext = item
            upsertRecentWatch(item, forcePersist: force)
            if !item.imdbId.isEmpty && item.genres.isEmpty {
                enrichRecentWatchGenresIfNeeded(imdbId: item.imdbId, mediaType: item.mediaType)
            }
        }
    }

    /// Without a vault, furthest positions go to a plain file like watch history. With one, they go to a file sealed
    /// under a key derived from the vault master key; while that key is absent (locked) nothing is written.
    private func persistFurthest(force: Bool) {
        guard let storage, force || Date().timeIntervalSince(furthestSaved) > 5 else { return }
        if !vault.configured {
            try? storage.save(furthestPositions, name: "furthest-positions.json")
        } else if let key = furthestSealKey, !vault.locked {
            if !sealedFurthestMerged { loadSealedFurthest() }
            if sealedFurthestMerged {
                try? storage.writeSealed(SealedFurthest.seal(furthestPositions, key: key), name: SealedFurthest.fileName)
            }
        } else {
            return
        }
        furthestSaved = Date()
    }

    /// The local half of an unlock. Not private: the tests have no biometric key to unlock with.
    /// A file sealed under an earlier vault never opens with a new key, so a new vault sets it aside.
    func openLocalSeals(vmkHex: String, newVault: Bool = false) {
        furthestSealKey = SealedFurthest.key(vmkHex: vmkHex)
        sealedFurthestMerged = false
        sealedRecentsMerged = false
        loadSealedFurthest()
        loadSealedRecents()
        if newVault {
            if !sealedFurthestMerged { storage?.setAside(SealedFurthest.fileName); loadSealedFurthest() }
            if !sealedRecentsMerged { storage?.setAside(Self.sealedRecentsFile); loadSealedRecents() }
        }
        if !sealedFurthestMerged || !sealedRecentsMerged {
            NSLog("PearTube: a sealed file on this device does not open. It is kept and not written to.")
        }
        sealPlaintextFurthestIfNeeded()
        sealPlaintextRecentsIfNeeded()
    }

    /// Merges the sealed records into memory (the further position wins per key).
    private func loadSealedFurthest() {
        guard let storage, let key = furthestSealKey,
              let sealed = storage.readSealed(SealedFurthest.fileName, empty: [String: FurthestPosition](), key: key)
        else { return }
        furthestPositions = SealedFurthest.merge(furthestPositions, sealed)
        sealedFurthestMerged = true
    }

    private func loadSealedRecents() {
        guard let storage, let key = furthestSealKey,
              let sealed = storage.readSealed(Self.sealedRecentsFile, empty: [RecentWatchItem](), key: key)
        else { return }
        recentWatches = RecentWatchLogic.merge(recentWatches, sealed)
        sealedRecentsMerged = true
    }

    /// Moves a plaintext furthest-positions file under the vault-derived key. With no key yet, with a sealed file
    /// that does not open, or after a failed write, the plaintext file stays for the next unlock.
    private func sealPlaintextFurthestIfNeeded() {
        guard let storage, vault.configured, !vault.locked, storage.exists("furthest-positions.json"),
              let plaintext = storage.read("furthest-positions.json", empty: [String: FurthestPosition]())
        else { return }
        let key = sealedFurthestMerged ? furthestSealKey : nil
        furthestPositions = SealedFurthest.migrate(furthestPositions, plaintext: plaintext, key: key) { data in
            try storage.writeSealed(data, name: SealedFurthest.fileName, replacing: "furthest-positions.json")
        }.store
    }

    /// The same for recent watches, which never sync either.
    private func sealPlaintextRecentsIfNeeded() {
        guard let storage, vault.configured, !vault.locked, storage.exists("recent-watches.json"),
              let plaintext = storage.read("recent-watches.json", empty: [RecentWatchItem]())
        else { return }
        recentWatches = RecentWatchLogic.merge(recentWatches, plaintext)
        guard sealedRecentsMerged, let key = furthestSealKey else { return }
        try? storage.writeSealed(
            SealedFurthest.seal(recentWatches, key: key), name: Self.sealedRecentsFile, replacing: "recent-watches.json"
        )
    }
    func clearHistory() {
        let keys = Array(history.keys)
        history = [:]
        recentWatches = []
        becauseYouWatchedShelves = []
        activeRecentWatchContext = nil
        genreEnrichmentInFlight = []
        genreEnrichmentAttempted = []
        becauseYouWatchedTask?.cancel()
        furthestPositions = [:]
        storage?.remove("furthest-positions.json")
        storage?.remove(SealedFurthest.fileName)
        if vault.configured {
            storage?.remove("watch-history.json")
            storage?.remove("recent-watches.json")
            storage?.remove(Self.sealedRecentsFile)
            Task {
                for key in keys {
                    await syncAccountDelete(key: "watch:\(key)")
                }
            }
        } else {
            do { try storage?.save(history, name: "watch-history.json") } catch { self.error = error.localizedDescription }
            do { try storage?.save(recentWatches, name: "recent-watches.json") } catch { self.error = error.localizedDescription }
        }
    }
    func openURI(_ raw: String) async {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }

        // Handle `peartube://pair/...` links and `PT-...` short invite codes directly in the pairing sheet.
        if isPairInviteInput(trimmed) {
            pairError = nil
            linkDeviceInitialCode = trimmed
            showAdd = false
            showSettings = false
            showLinkDevice = true
            return
        }

        // Handle `peartube://add?url=<encoded>` deep links (from Share Extension or external links).
        if let deepTarget = extractAddDeepLinkTarget(from: trimmed) {
            if isHTTPURL(deepTarget) {
                openAddSheet(with: deepTarget)
                return
            }
            // Fall through to open non-HTTP targets (peartube://channel/... or 64-hex key).
            await openURI(deepTarget)
            return
        }

        // Direct web/media URLs (SoundCloud, YouTube, Rumble, direct files) open Add to Library + ubit identify.
        if isHTTPURL(trimmed) {
            openAddSheet(with: trimmed)
            return
        }

        let input = trimmed
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            if !running { await start() }
            guard running else { throw AppFailure("The P2P worker has not started.") }
            let result = try await worker.openUri(input)
            if let spec = result.source {
                settings.add(spec); settings.configured = true
                markOnboardingCompleted()
                try saveSettingsToDisk(settings); showSettings = false; showAdd = false
                await syncSourcePut(spec)
            }
            if result.action == "access" {
                let channel = result.channel.lowercased()
                let epoch = result.epoch
                let key = result.key.lowercased()
                if channel.count == 64 && epoch >= 1 && key.count == 64 {
                    appliedAccessKeyIDs.insert("\(channel):\(epoch)")
                    await syncAccountPut(key: "access:\(channel):\(epoch)", value: ["channel": channel, "epoch": epoch, "key": key])
                }
            }
            if let entry = result.entry {
                showAdd = false
                play(entry)
            }
            if result.action == "receiver" {
                showAdd = false
                await refreshCast()
                let id = result.receiverId
                guard let receiver = receivers.first(where: { $0.id == id }) else { throw AppFailure("The paired receiver is missing from the saved TV list.") }
                await selectReceiver(receiver)
            }
            query = ""; await refresh()
        } catch { self.error = error.localizedDescription }
    }

    func openAddSheet(with url: String) {
        let target = extractSharedURL(from: url) ?? url.trimmingCharacters(in: .whitespacesAndNewlines)
        pendingAddURL = target
        identifyResult = nil
        identifyError = nil
        showAdd = true
        if isHTTPURL(target) {
            Task { await identifyURL(target) }
        }
        Task { await refreshJobs(silent: true) }
    }

    func resetIdentify() {
        identifyURLString = ""
        identifyResult = nil
        identifyError = nil
        identifyBusy = false
    }

    private func ensureLoopback() async throws -> LoopbackApi {
        if !running { await start() }
        if let api = loopback { return api }
        if running { await refresh() }
        guard let api = loopback else {
            throw AppFailure("The local peer engine is not ready yet.")
        }
        return api
    }

    func identifyURL(_ raw: String) async {
        guard let extracted = extractSharedURL(from: raw), isHTTPURL(extracted) else { return }
        identifyURLString = extracted
        identifyBusy = true
        identifyError = nil
        identifyResult = nil
        defer { if identifyURLString == extracted { identifyBusy = false } }
        do {
            let api = try await ensureLoopback()
            let result = try await api.identify(url: extracted)
            if identifyURLString == extracted {
                identifyResult = result
            }
        } catch {
            if identifyURLString == extracted {
                identifyError = error.localizedDescription
            }
        }
    }

    func acquireURL(
        url: String,
        id: String,
        title: String,
        page: Bool,
        audioOnly: Bool,
        artist: String
    ) async -> Bool {
        let cleanURL = extractSharedURL(from: url) ?? url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isHTTPURL(cleanURL) else {
            identifyError = "Enter an http(s) link."
            return false
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalTitle = cleanTitle.isEmpty ? "Untitled" : cleanTitle
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalId = cleanId.isEmpty
            ? "clip:\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
            : cleanId
        let music: MusicMeta? = (audioOnly || !cleanArtist.isEmpty)
            ? MusicMeta(title: finalTitle, artist: cleanArtist.isEmpty ? nil : cleanArtist)
            : nil
        do {
            let api = try await ensureLoopback()
            let job = try await api.acquire(
                id: finalId,
                title: finalTitle,
                url: cleanURL,
                page: page,
                audio: audioOnly,
                music: music
            )
            upsertJob(job)
            await refreshJobs(silent: true)
            notice = "Added to library queue: \(finalTitle)"
            return true
        } catch {
            identifyError = error.localizedDescription
            return false
        }
    }

    private func upsertJob(_ job: AcquireJob) {
        jobs.removeAll { $0.jobId == job.jobId }
        jobs.insert(job, at: 0)
        reconcileBackground()
    }

    func refreshJobs(silent: Bool = false) async {
        guard running, let api = loopback else { return }
        do {
            let next = try await api.listJobs()
            let nowActive = Set(next.filter(\.isActive).map(\.jobId))
            let completedNow = previousActiveJobIDs.contains { id in
                next.first(where: { $0.jobId == id })?.isDone == true
            }
            previousActiveJobIDs = nowActive
            jobs = next.sorted { lhs, rhs in
                if lhs.isActive != rhs.isActive { return lhs.isActive }
                return lhs.created > rhs.created
            }
            reconcileBackground()
            if completedNow {
                await refresh()
            }
        } catch {
            if !silent { self.error = error.localizedDescription }
        }
    }

    func cancelOrDismissJob(_ jobId: String) async {
        do {
            let api = try await ensureLoopback()
            try await api.cancelJob(jobId: jobId)
            jobs.removeAll { $0.jobId == jobId && !$0.isActive }
            await refreshJobs(silent: true)
        } catch {
            self.error = error.localizedDescription
        }
    }

    func retryJob(_ jobId: String) async {
        do {
            let api = try await ensureLoopback()
            let job = try await api.retryJob(jobId: jobId)
            upsertJob(job)
            await refreshJobs(silent: true)
            if let refusal = job.retryRefusal {
                self.error = refusal
                return
            }
            notice = "Resuming \(job.title)…"
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func startPathMonitorIfNeeded() {
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor [weak self] in
                guard let self, self.running, let api = self.loopback else { return }
                _ = try? await api.resumeJobs()
                await self.refreshJobs(silent: true)
            }
        }
        monitor.start(queue: DispatchQueue(label: "com.peartube.network-monitor"))
        pathMonitor = monitor
    }

    private func endTransferBackgroundTask() {
        guard transferBgTask != .invalid else { return }
        let taskId = transferBgTask
        transferBgTask = .invalid
        UIApplication.shared.endBackgroundTask(taskId)
    }

    func toggleSource(_ source: MediaSourceKind) {
        if enabledSources.contains(source) {
            enabledSources.remove(source)
        } else {
            enabledSources.insert(source)
        }
    }

    func searchAll(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return }
        async let globalTask: Void = searchGlobal(q)
        async let sourceTask: Void = searchSources(q)
        async let catalogTask: Void = searchCatalog(q)
        async let creatorsTask: Void = searchDiscoverCreators(q)
        async let unifiedTask: Void = searchUnifiedStreams(q)
        _ = await (globalTask, sourceTask, catalogTask, creatorsTask, unifiedTask)
    }

    func searchDiscoverCreators(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else {
            searchCreatorsQuery = ""
            searchCreators = []
            searchCreatorsBusy = false
            return
        }
        guard !settings.privateRouting else {
            searchCreatorsQuery = q
            searchCreators = []
            searchCreatorsBusy = false
            return
        }
        searchCreatorsQuery = q
        searchCreatorsBusy = true
        defer { if searchCreatorsQuery == q { searchCreatorsBusy = false } }
        do {
            let api = try await ensureLoopback()
            let res = try await api.browseDiscover(
                query: q,
                sources: ["youtube", "rumble", "odysee", "peertube"],
                limit: 8
            )
            guard searchCreatorsQuery == q else { return }
            let followedSet = Set(discoverCreators.map { $0.url.lowercased() })
            searchCreators = res.creators.sorted { a, b in
                let sa = SearchRanking.relevanceScore(query: q, primary: a.displayName, secondary: a.handle)
                    + SearchRanking.creatorPopularityBonus(creator: a, followed: (a.followed ?? false) || followedSet.contains(a.url.lowercased()), query: q)
                let sb = SearchRanking.relevanceScore(query: q, primary: b.displayName, secondary: b.handle)
                    + SearchRanking.creatorPopularityBonus(creator: b, followed: (b.followed ?? false) || followedSet.contains(b.url.lowercased()), query: q)
                return sa > sb
            }
        } catch {
            if searchCreatorsQuery == q {
                searchCreators = []
            }
        }
    }

    func loadListenDiscover(genre: String? = nil, force: Bool = false) async {
        let targetGenre = (genre ?? listenDiscoverGenre).trimmingCharacters(in: .whitespacesAndNewlines)
        let activeGenre = targetGenre.isEmpty ? "Featured" : targetGenre
        if !force && listenDiscoverGenre == activeGenre && !listenDiscoverTracks.isEmpty {
            return
        }
        listenDiscoverGenre = activeGenre
        guard !settings.privateRouting else {
            listenDiscoverTracks = []
            listenDiscoverBusy = false
            return
        }
        let query: String = {
            switch activeGenre {
            case "Featured": return "top electronic indie music"
            case "Rock": return "alternative rock songs"
            case "Hip-Hop": return "hip hop beats tracks"
            case "Electronic": return "electronic house synthwave"
            case "Jazz": return "classic jazz instrumental"
            case "Lo-Fi": return "lofi hip hop chill beats"
            case "Ambient": return "ambient downtempo music"
            default: return "\(activeGenre) music"
            }
        }()
        listenDiscoverBusy = true
        defer { if listenDiscoverGenre == activeGenre { listenDiscoverBusy = false } }
        do {
            let api = try await ensureLoopback()
            let resp = try await api.searchSources(query: query, sources: [.soundcloud])
            guard listenDiscoverGenre == activeGenre else { return }
            let tracks = resp.results(for: .soundcloud)
                .filter { ($0.length ?? 0) <= 900 }
                .prefix(12)
            listenDiscoverTracks = Array(tracks)
        } catch {
            if listenDiscoverGenre == activeGenre && listenDiscoverTracks.isEmpty {
                listenDiscoverTracks = []
            }
        }
    }

    func searchUnifiedStreams(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else {
            unifiedSearchQuery = ""
            unifiedSearchResult = nil
            unifiedSearchError = nil
            return
        }
        unifiedSearchQuery = q
        unifiedSearchError = nil
        unifiedSearchBusy = true
        defer { if unifiedSearchQuery == q { unifiedSearchBusy = false } }
        do {
            let api = try await ensureLoopback()
            let res = try await api.searchExternalStreams(id: nil, imdbId: nil, type: nil, title: q, query: q)
            if unifiedSearchQuery == q {
                unifiedSearchResult = res
            }
        } catch {
            if unifiedSearchQuery == q {
                unifiedSearchError = error.localizedDescription
            }
        }
    }

    func searchSources(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return }
        let selected = MediaSourceKind.allCases.filter { enabledSources.contains($0) }
        sourceSearchQuery = q
        sourceSearchError = nil
        if selected.isEmpty {
            sourceSearchResponse = SourceSearchResponse(query: q)
            sourceSearchError = "Select at least one source to search."
            return
        }
        sourceSearchBusy = true
        sourceSearchResponse = SourceSearchResponse(query: q, sources: selected.map(\.rawValue))
        defer { if sourceSearchQuery == q { sourceSearchBusy = false } }
        do {
            let api = try await ensureLoopback()
            await withTaskGroup(of: (MediaSourceKind, SourceSearchResponse?, String?).self) { group in
                for source in selected {
                    group.addTask {
                        do {
                            let part = try await api.searchSources(query: q, sources: [source])
                            return (source, part, nil)
                        } catch {
                            return (source, nil, error.localizedDescription)
                        }
                    }
                }
                for await (source, part, errMessage) in group {
                    guard sourceSearchQuery == q else { continue }
                    var merged = sourceSearchResponse ?? SourceSearchResponse(query: q, sources: selected.map(\.rawValue))
                    if let part {
                        let items = part.results(for: source)
                        if !items.isEmpty {
                            merged.grouped[source.rawValue] = items
                        }
                        if let srcErr = part.errors[source.rawValue], !srcErr.isEmpty {
                            merged.errors[source.rawValue] = srcErr
                        }
                    } else if let errMessage, !errMessage.isEmpty {
                        merged.errors[source.rawValue] = errMessage
                    }
                    sourceSearchResponse = merged
                }
            }
        } catch {
            if sourceSearchQuery == q {
                sourceSearchError = error.localizedDescription
            }
        }
    }

    func mirrorSoulseekAlbum(stateKey: String, peer: String, files: [[String: Any]], title: String) async {
        saveStates[stateKey] = .saving
        do {
            let api = try await ensureLoopback()
            let job = try await api.mirrorSoulseek(peer: peer, files: files, title: title)
            upsertJob(job)
            saveStates[stateKey] = .saved("Queued")
            await refreshJobs(silent: true)
            notice = "Saving \(title) from \(peer)"
        } catch {
            saveStates[stateKey] = .failed(error.localizedDescription)
        }
    }

    func mirrorYouTubeTrack(_ candidate: SourceCandidate) async {
        guard let videoId = candidate.videoId, !videoId.isEmpty else {
            saveStates[candidate.id] = .failed("Missing video ID.")
            return
        }
        saveStates[candidate.id] = .saving
        let (artist, trackTitle) = splitArtistAndTitle(candidate.title, fallbackAuthor: candidate.displayAuthor, defaultArtist: "YouTube")
        let album = candidate.album.flatMap { $0.isEmpty ? nil : $0 } ?? trackTitle
        do {
            let api = try await ensureLoopback()
            let job = try await api.mirrorYouTube(
                artist: artist,
                album: album,
                tracks: [["videoId": videoId, "title": trackTitle, "track": 1, "disc": 1]]
            )
            upsertJob(job)
            saveStates[candidate.id] = .saved("Queued")
            await refreshJobs(silent: true)
            notice = "Saving track: \(trackTitle)"
        } catch {
            saveStates[candidate.id] = .failed(error.localizedDescription)
        }
    }

    func mirrorSoundCloudTrack(_ candidate: SourceCandidate) async {
        saveStates[candidate.id] = .saving
        let (artist, trackTitle) = splitArtistAndTitle(candidate.title, fallbackAuthor: candidate.displayAuthor, defaultArtist: "SoundCloud")
        let album = candidate.album.flatMap { $0.isEmpty ? nil : $0 } ?? trackTitle
        var track: [String: Any] = ["title": trackTitle, "track": 1, "disc": 1]
        if let tid = candidate.trackId, !tid.isEmpty { track["trackId"] = tid }
        if let u = candidate.url, !u.isEmpty { track["url"] = u }
        do {
            let api = try await ensureLoopback()
            let job = try await api.mirrorSoundCloud(artist: artist, album: album, tracks: [track])
            upsertJob(job)
            saveStates[candidate.id] = .saved("Queued")
            await refreshJobs(silent: true)
            notice = "Saving track: \(trackTitle)"
        } catch {
            saveStates[candidate.id] = .failed(error.localizedDescription)
        }
    }

    func mirrorRumbleItem(_ candidate: SourceCandidate, audio: Bool) async {
        let stateKey = "\(candidate.id):\(audio ? "audio" : "video")"
        guard let url = candidate.url, !url.isEmpty else {
            saveStates[stateKey] = .failed("Missing Rumble URL.")
            return
        }
        saveStates[stateKey] = .saving
        do {
            let api = try await ensureLoopback()
            let job = try await api.mirrorRumble(title: candidate.title, url: url, rumbleId: candidate.rumbleId, audio: audio)
            upsertJob(job)
            saveStates[stateKey] = .saved(audio ? "Audio queued" : "Video queued")
            await refreshJobs(silent: true)
            notice = "Saving \(audio ? "audio" : "video"): \(candidate.title)"
        } catch {
            saveStates[stateKey] = .failed(error.localizedDescription)
        }
    }

    func loadCreatorChannel(
        url: String,
        source: String? = nil,
        creatorId: String? = nil,
        tab: String? = nil,
        cursor: String? = nil
    ) async throws -> CreatorChannelPage {
        let api = try await ensureLoopback()
        return try await api.creatorChannel(url: url, source: source, creatorId: creatorId, tab: tab, cursor: cursor)
    }

    func playDiscoverItem(_ item: DiscoverItem) async {
        let src: MediaSourceKind = {
            switch item.source.lowercased() {
            case "soundcloud": return .soundcloud
            case "rumble": return .rumble
            default: return .youtube
            }
        }()
        let candidate = SourceCandidate(
            source: item.source,
            title: item.title,
            url: item.url,
            artist: item.creatorName,
            channel: item.creatorName,
            length: item.duration,
            thumbnail: item.thumbnail
        )
        await playSourceCandidate(candidate, source: src, audioOnly: item.audioOnly)
    }

    func playSourceCandidate(_ candidate: SourceCandidate, source: MediaSourceKind, audioOnly: Bool = false) async {
        let targetURL: String = {
            if let direct = candidate.url?.trimmingCharacters(in: .whitespacesAndNewlines), !direct.isEmpty {
                return direct
            }
            if source == .youtube, let vid = candidate.videoId, !vid.isEmpty {
                return "https://www.youtube.com/watch?v=\(vid)"
            }
            return ""
        }()
        guard !targetURL.isEmpty else {
            self.error = "No playable URL available for \(candidate.title)."
            return
        }
        let request = beginPlayRequest()
        defer { endPlayRequest(request) }
        if audioOnly || source == .soundcloud {
            do {
                let api = try await ensureLoopback()
                let resolved = try await api.watchDiscover(url: targetURL, source: source.rawValue, audioOnly: audioOnly)
                guard playRequest == request else { return }
                let displayTitle = resolved.title.isEmpty ? candidate.title : resolved.title
                let entry = MediaEntry(
                    key: "disc:\(source.rawValue):\(candidate.id)",
                    mediaID: "clip:\(candidate.id)",
                    title: displayTitle,
                    size: 0,
                    streamURL: resolved.streamUrl,
                    source: source.label,
                    baseTitle: displayTitle
                )
                let hash = CatalogText.sleeveHash(displayTitle)
                let row = TrackRow(
                    entry: entry,
                    albumKey: "disc:\(source.rawValue)",
                    albumTitle: candidate.album?.isEmpty == false ? (candidate.album ?? source.label) : source.label,
                    artist: candidate.displayAuthor.isEmpty ? source.label : candidate.displayAuthor,
                    title: displayTitle,
                    number: "1",
                    disc: 1,
                    track: 1,
                    hue: Int(hash % 360),
                    seed: hash,
                    monogramText: CatalogText.monogram(displayTitle),
                    copies: 1,
                    alts: [],
                    artURL: candidate.thumbnail ?? "",
                    externalURL: targetURL,
                    externalSource: source.rawValue,
                    externalVideoId: candidate.videoId ?? ""
                )
                music.playTrackList([row], startIndex: 0, sourceLabel: source.label, shuffleOn: false)
                showMusicPlayer = true
            } catch {
                if playRequest == request { self.error = error.localizedDescription }
            }
            return
        }

        await playDiscoverVideoInternal(
            targetURL: targetURL,
            source: source,
            fallbackId: candidate.id,
            fallbackTitle: candidate.title,
            fallbackCreator: candidate.displayAuthor,
            fallbackThumbnail: candidate.thumbnail ?? "",
            preserveDiscoverQueue: false,
            startPosition: nil,
            request: request
        )
    }

    private func playDiscoverVideoInternal(
        targetURL: String,
        source: MediaSourceKind,
        fallbackId: String,
        fallbackTitle: String,
        fallbackCreator: String,
        fallbackThumbnail: String,
        preserveDiscoverQueue: Bool,
        startPosition: Double?,
        request: UUID
    ) async {
        do {
            let api = try await ensureLoopback()
            guard playRequest == request else { return }
            let resolved = try await api.watchDiscover(url: targetURL, source: source.rawValue, audioOnly: false)
            guard playRequest == request else { return }

            let displayTitle = resolved.title.isEmpty ? fallbackTitle : resolved.title
            let creatorName = resolved.creatorName.isEmpty ? fallbackCreator : resolved.creatorName
            let thumb = resolved.thumbnail.isEmpty ? fallbackThumbnail : resolved.thumbnail
            let webpageUrl = resolved.webpageUrl.isEmpty ? targetURL : resolved.webpageUrl
            let sourceName = resolved.source.isEmpty ? source.rawValue : resolved.source
            let canonicalUrl = PlaybackContinuity.canonicalDiscoverUrl(webpageUrl)
            let canonicalReq = PlaybackContinuity.canonicalDiscoverUrl(targetURL)
            if !canonicalUrl.isEmpty { watchedDiscoverUrls.insert(canonicalUrl) }
            if !canonicalReq.isEmpty { watchedDiscoverUrls.insert(canonicalReq) }

            let itemKeySuffix = fallbackId.isEmpty ? canonicalUrl : fallbackId
            let entry = MediaEntry(
                key: "disc:\(sourceName):\(itemKeySuffix)",
                mediaID: "clip:\(itemKeySuffix)",
                title: displayTitle,
                size: 0,
                streamURL: resolved.streamUrl,
                source: source.label,
                baseTitle: displayTitle
            )

            cancelVideoAutoAdvance(resetEndedKey: true)
            let currentQueueItem = VideoQueueItem.fromDiscoverVideo(
                id: itemKeySuffix,
                url: webpageUrl,
                source: sourceName,
                title: displayTitle,
                creator: creatorName,
                thumbnail: thumb
            )

            if preserveDiscoverQueue, let idx = videoQueueIndex, videoQueue.indices.contains(idx) {
                videoQueue[idx] = currentQueueItem
                let existingUrls = videoQueue.compactMap(\.discoverUrl) + [webpageUrl, targetURL]
                let unseen = PlaybackContinuity.filterUnseenRelatedVideos(
                    related: resolved.related,
                    watchedUrls: watchedDiscoverUrls,
                    existingQueueUrls: existingUrls,
                    limit: 12
                )
                let upcomingCount = max(0, videoQueue.count - (idx + 1))
                if !unseen.isEmpty && upcomingCount < 25 {
                    let room = max(0, 25 - upcomingCount)
                    videoQueue.append(contentsOf: unseen.prefix(room).map(VideoQueueItem.fromDiscoverRelated))
                }
            } else {
                clearVideoQueueState()
                let unseen = PlaybackContinuity.filterUnseenRelatedVideos(
                    related: resolved.related,
                    watchedUrls: watchedDiscoverUrls,
                    existingQueueUrls: [webpageUrl, targetURL],
                    limit: 16
                )
                videoQueue = [currentQueueItem] + unseen.map(VideoQueueItem.fromDiscoverRelated)
                videoQueueIndex = 0
                videoQueueShuffle = false
                videoQueueLabel = "Up Next"
            }

            music.pauseForVideo()
            showMusicPlayer = false
            recordProgress(force: true)
            activeExternalPlayback = nil
            activeExternalSaveBusy = false
            activeExternalSaved = false
            activeDiscoverChapters = resolved.chapters
            activeDiscoverStoryboard = resolved.storyboard

            let recentId = "disc:\(sourceName):\(itemKeySuffix)"
            let resumeMs: Int64 = {
                if let startPosition {
                    return Int64(max(0, startPosition))
                }
                return RecentWatchLogic.resumePositionMs(
                    items: recentWatches,
                    id: recentId,
                    entryKey: entry.key,
                    externalUrl: webpageUrl
                )
            }()
            let recentItem = RecentWatchItem(
                id: recentId,
                kind: "external_video",
                title: displayTitle,
                subtitle: creatorName.isEmpty ? source.label : creatorName,
                imdbId: "",
                mediaType: "video",
                genres: [],
                entryKey: entry.key,
                externalUrl: webpageUrl,
                source: sourceName,
                backdropUrl: thumb,
                thumbnailUrl: thumb,
                year: nil,
                season: nil,
                episode: nil,
                positionMs: resumeMs,
                durationMs: Int64((resolved.durationSec ?? 0) * 1000.0),
                watchedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
            )
            activeRecentWatchContext = recentItem
            upsertRecentWatch(recentItem, forcePersist: true)
            let sf2 = soundfontPresent ? storage?.soundfont.path : nil
            player.open(entry, at: Double(resumeMs), soundfont: sf2)
            if resolved.storyboard == nil, sourceName.lowercased() == "youtube", !webpageUrl.isEmpty {
                let key = entry.key
                Task { [weak self] in
                    guard let found = try? await api.discoverStoryboard(url: webpageUrl) else { return }
                    guard let self, self.player.entry?.key == key, self.activeDiscoverStoryboard == nil else { return }
                    self.activeDiscoverStoryboard = found
                }
            }
            showSettings = false
        } catch {
            if playRequest == request { self.error = error.localizedDescription }
        }
    }

    // MARK: - Liked Songs & Recent Plays

    var likedSongIds: Set<String> {
        Set(likedSongs.map(\.id))
    }

    func isLiked(
        title: String,
        artist: String,
        album: String = "",
        entryKey: String = "",
        externalVideoId: String = ""
    ) -> Bool {
        let id = canonicalSongId(
            title: title,
            artist: artist,
            album: album,
            entryKey: entryKey,
            externalVideoId: externalVideoId
        )
        return !id.isEmpty && likedSongs.contains { $0.id == id }
    }

    func isLiked(track: TrackRow) -> Bool {
        isLiked(
            title: track.title,
            artist: track.artist,
            album: track.albumTitle,
            entryKey: track.entry.key,
            externalVideoId: track.externalVideoId
        )
    }

    func isLiked(candidate: SourceCandidate, source: MediaSourceKind) -> Bool {
        isLiked(
            title: candidate.title,
            artist: candidate.displayAuthor,
            album: candidate.album ?? "",
            entryKey: "disc:\(source.rawValue):\(candidate.id)",
            externalVideoId: candidate.videoId ?? ""
        )
    }

    func isLiked(record: SavedSongRecord) -> Bool {
        likedSongs.contains { $0.id == record.id }
    }

    @discardableResult
    func toggleLike(track: TrackRow) -> Bool {
        guard let record = SavedSongRecord.fromTrackRow(track) else { return false }
        return toggleLike(record: record)
    }

    @discardableResult
    func toggleLike(candidate: SourceCandidate, source: MediaSourceKind) -> Bool {
        guard let record = SavedSongRecord.fromCandidate(candidate, source: source) else { return false }
        return toggleLike(record: record)
    }

    @discardableResult
    func toggleLike(record: SavedSongRecord) -> Bool {
        let outcome = SongCollectionReducer.toggleLiked(current: likedSongs, record: record)
        likedSongs = outcome.items
        likedSongsStore?.save(outcome.items)
        return outcome.liked
    }

    func restoreLikedSong(_ record: SavedSongRecord) {
        let updated = SongCollectionReducer.restoreLiked(current: likedSongs, record: record)
        likedSongs = updated
        likedSongsStore?.save(updated)
    }

    func recordRecentSong(_ track: TrackRow) {
        guard let record = SavedSongRecord.fromTrackRow(track) else { return }
        let updated = SongCollectionReducer.recordRecent(current: recentSongs, record: record)
        recentSongs = updated
        recentSongsStore?.save(updated)
    }

    func playSavedSongs(
        _ songs: [SavedSongRecord],
        startIndex: Int? = 0,
        sourceLabel: String = "Liked Songs",
        shuffle: Bool = false
    ) {
        guard !songs.isEmpty else { return }
        let resolvedIndex: Int = {
            if let idx = startIndex, songs.indices.contains(idx) {
                return idx
            }
            if shuffle {
                return Int.random(in: 0..<songs.count)
            }
            return 0
        }()
        let chosen = songs[resolvedIndex]

        // Prefer local/library copies whenever available.
        var localTracks: [TrackRow] = []
        var chosenLocalIdx: Int?
        for (idx, song) in songs.enumerated() {
            if let row = song.resolvePlayableTrack(in: catalog) {
                if idx == resolvedIndex { chosenLocalIdx = localTracks.count }
                localTracks.append(row)
            }
        }

        if let chosenIdx = chosenLocalIdx, !localTracks.isEmpty {
            music.playTrackList(
                localTracks,
                startIndex: shuffle ? nil : chosenIdx,
                sourceLabel: sourceLabel,
                shuffleOn: shuffle
            )
            return
        }

        if let ext = chosen.toSourceCandidate() {
            Task {
                await playSourceCandidate(ext.candidate, source: ext.source, audioOnly: true)
            }
            return
        }

        if !localTracks.isEmpty {
            music.playTrackList(
                localTracks,
                startIndex: shuffle ? nil : 0,
                sourceLabel: sourceLabel,
                shuffleOn: shuffle
            )
            return
        }

        notice = "This song is not available locally right now."
    }

    /// Friendly display name for a followed source key (for Provenance & The Porch).
    func sourceName(forKey key: String) -> String {
        guard !key.isEmpty else { return "Your library" }
        if key == settings.tracker || key == status.string("channel") || key == status.string("tracker") {
            return "Your channel"
        }
        if let found = sources.first(where: { $0.string("key") == key }) {
            let alias = found.string("alias").trimmingCharacters(in: .whitespacesAndNewlines)
            return alias.isEmpty ? "Channel \(key.prefix(8))" : alias
        }
        if let found = settings.sources.first(where: { $0.key == key }) {
            return found.name
        }
        return "Channel \(key.prefix(8))"
    }

    private func splitArtistAndTitle(_ rawTitle: String, fallbackAuthor: String, defaultArtist: String) -> (String, String) {
        let cleanAuthor = fallbackAuthor.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTitle = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanAuthor.isEmpty {
            return (cleanAuthor, cleanTitle.isEmpty ? "Untitled" : cleanTitle)
        }
        for sep in [" - ", " – ", " — "] {
            if let range = cleanTitle.range(of: sep) {
                let left = String(cleanTitle[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let right = String(cleanTitle[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !left.isEmpty && !right.isEmpty { return (left, right) }
            }
        }
        return (defaultArtist, cleanTitle.isEmpty ? "Untitled" : cleanTitle)
    }

    func browseSoulseekShelf(peer: String, refresh: Bool = false) async throws -> SoulseekShelf {
        recordVisitedShelf(peer: peer)
        let api = try await ensureLoopback()
        let shelf = try await api.browseSoulseek(peer: peer, refresh: refresh)
        recordVisitedShelf(peer: shelf.peer.isEmpty ? peer : shelf.peer, trackCount: shelf.tracks, folderCount: shelf.folders.count)
        return shelf
    }

    func recordVisitedShelf(peer: String, trackCount: Int? = nil, folderCount: Int? = nil) {
        let clean = peer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        let existing = visitedShelves.first { $0.peer.caseInsensitiveCompare(clean) == .orderedSame }
        visitedShelves.removeAll { $0.peer.caseInsensitiveCompare(clean) == .orderedSame }
        let entry = VisitedShelf(
            peer: clean,
            visitedAt: Date().timeIntervalSince1970 * 1000,
            trackCount: trackCount ?? existing?.trackCount,
            folderCount: folderCount ?? existing?.folderCount
        )
        visitedShelves.insert(entry, at: 0)
        if visitedShelves.count > 30 {
            visitedShelves = Array(visitedShelves.prefix(30))
        }
        if !vault.configured {
            try? storage?.save(visitedShelves, name: "visited-shelves.json")
        }
        if !applyingRemoteAccountSync {
            Task { await syncVisitedShelfPut(entry) }
        }
    }

    func removeVisitedShelf(peer: String) {
        visitedShelves.removeAll { $0.peer.caseInsensitiveCompare(peer) == .orderedSame }
        if !vault.configured {
            try? storage?.save(visitedShelves, name: "visited-shelves.json")
        }
        if !applyingRemoteAccountSync {
            Task { await syncVisitedShelfDelete(peer) }
        }
    }

    // MARK: - Discover v2

    func discoverStateKey(for item: DiscoverItem, audioOverride: Bool = false) -> String {
        audioOverride ? "discover:\(item.id):audio" : "discover:\(item.id)"
    }

    func isDiscoverItemInLibrary(_ item: DiscoverItem) -> Bool {
        if item.inLibrary { return true }
        if !item.acquireId.isEmpty {
            if entries.contains(where: { $0.mediaID.caseInsensitiveCompare(item.acquireId) == .orderedSame }) {
                return true
            }
            if jobs.contains(where: { $0.isDone && $0.mediaId.caseInsensitiveCompare(item.acquireId) == .orderedSame }) {
                return true
            }
        }
        return false
    }

    func isDiscoverItemAdding(_ item: DiscoverItem, audioOverride: Bool = false) -> Bool {
        let key = discoverStateKey(for: item, audioOverride: audioOverride)
        if saveStates[key] == .saving { return true }
        if !audioOverride, !item.acquireId.isEmpty {
            return jobs.contains(where: { $0.isActive && $0.mediaId.caseInsensitiveCompare(item.acquireId) == .orderedSame })
        }
        return false
    }

    func isDiscoverCreatorFollowed(_ item: DiscoverItem) -> Bool {
        let itemURL = item.creatorUrl.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let itemName = item.creatorName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return discoverCreators.contains { c in
            if !item.creatorId.isEmpty && c.id == item.creatorId { return true }
            if !itemURL.isEmpty && c.url.lowercased() == itemURL { return true }
            if !itemName.isEmpty && c.source.lowercased() == item.source.lowercased() && c.name.lowercased() == itemName {
                return true
            }
            return false
        }
    }

    func loadDiscoverCreators() async {
        do {
            let api = try await ensureLoopback()
            discoverCreators = try await api.listDiscoverCreators()
        } catch {
            discoverError = error.localizedDescription
        }
    }

    func loadDiscoverFeed(refresh: Bool = false) async {
        discoverLoading = true
        discoverError = nil
        defer { discoverLoading = false }
        do {
            let api = try await ensureLoopback()
            let feed = try await api.getDiscoverFeed(
                source: discoverSourceFilter.isEmpty ? nil : discoverSourceFilter,
                creatorId: discoverCreatorFilter.isEmpty ? nil : discoverCreatorFilter,
                refresh: refresh
            )
            discoverFeed = feed
            discoverCreators = feed.creators
        } catch {
            discoverError = error.localizedDescription
        }
    }

    @discardableResult
    func followDiscoverCreator(url: String, name: String? = nil) async -> Bool {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        discoverFollowBusy = true
        discoverError = nil
        defer { discoverFollowBusy = false }
        do {
            let api = try await ensureLoopback()
            let res = try await api.followDiscoverCreator(url: trimmed, name: name)
            discoverCreators = res.creators
            if var browse = discoverBrowse, let followed = res.creator {
                browse.creators = browse.creators.map { c in
                    var copy = c
                    if c.id == followed.id || c.url.caseInsensitiveCompare(followed.url) == .orderedSame {
                        copy.followed = true
                    }
                    return copy
                }
                discoverBrowse = browse
            }
            notice = "Following \(res.creator?.displayName ?? "creator")"
            if !applyingRemoteAccountSync, var followed = res.creator {
                // The engine answers with the first follow time, but this tap is newer than any removal since then.
                followed.followedAt = Date().timeIntervalSince1970 * 1000
                await syncDiscoverCreatorPut(followed)
            }
            await loadDiscoverFeed(refresh: false)
            return true
        } catch {
            discoverError = error.localizedDescription
            return false
        }
    }

    func unfollowDiscoverCreator(id: String) async {
        guard !id.isEmpty else { return }
        let removedCreator = discoverCreators.first { $0.id == id }
        discoverFollowBusy = true
        discoverError = nil
        defer { discoverFollowBusy = false }
        do {
            let api = try await ensureLoopback()
            let res = try await api.unfollowDiscoverCreator(id: id)
            discoverCreators = res.creators
            if discoverCreatorFilter == id {
                discoverCreatorFilter = ""
            }
            if !applyingRemoteAccountSync, let removedCreator {
                await syncDiscoverCreatorDelete(removedCreator)
            }
            await loadDiscoverFeed(refresh: false)
        } catch {
            discoverError = error.localizedDescription
        }
    }

    func browseDiscoverTopic(_ topic: String) async {
        let trimmed = topic.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            clearDiscoverBrowse()
            return
        }
        discoverActiveTopic = trimmed
        discoverLoading = true
        discoverError = nil
        let sources = discoverSourceFilter.isEmpty ? ["youtube", "soundcloud", "rumble"] : [discoverSourceFilter]
        defer {
            if discoverActiveTopic == trimmed {
                discoverLoading = false
            }
        }
        do {
            let api = try await ensureLoopback()
            let res = try await api.browseDiscover(query: trimmed, sources: sources, limit: 12)
            if discoverActiveTopic == trimmed {
                discoverBrowse = res
            }
        } catch {
            if discoverActiveTopic == trimmed {
                discoverError = error.localizedDescription
            }
        }
    }

    func clearDiscoverBrowse() {
        discoverActiveTopic = ""
        discoverBrowse = nil
        discoverError = nil
    }

    func addDiscoverItem(_ item: DiscoverItem, audioOverride: Bool = false) async {
        let stateKey = discoverStateKey(for: item, audioOverride: audioOverride)
        saveStates[stateKey] = .saving
        let finalId = item.acquireId.isEmpty
            ? "clip:\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(16).lowercased())"
            : item.acquireId
        let audio = audioOverride ? true : item.audioOnly
        let music: MusicMeta? = audioOverride
            ? MusicMeta(title: item.title, artist: item.creatorName.isEmpty ? nil : item.creatorName)
            : item.music
        do {
            let api = try await ensureLoopback()
            let job = try await api.acquire(
                id: finalId,
                title: item.title,
                url: item.url,
                page: true,
                audio: audio,
                music: music
            )
            upsertJob(job)
            saveStates[stateKey] = .saved(audioOverride ? "Adding audio…" : "Adding…")
            await refreshJobs(silent: true)
            notice = "Added to PearTube: \(item.title)"
        } catch {
            saveStates[stateKey] = .failed(error.localizedDescription)
        }
    }

    func loadSoulseekSettings() async {
        guard let api = loopback else { return }
        if let loaded = try? await api.getSettings() {
            soulseekSettings = loaded
        }
    }

    func saveSoulseekSettings(user: String, password: String, share: Bool) async {
        soulseekSettingsBusy = true
        soulseekSettingsMessage = nil
        soulseekSettingsError = nil
        defer { soulseekSettingsBusy = false }
        do {
            let api = try await ensureLoopback()
            let updated = try await api.updateSoulseekSettings(
                user: user.trimmingCharacters(in: .whitespacesAndNewlines),
                password: password.isEmpty ? nil : password,
                share: share
            )
            soulseekSettings = updated
            soulseekSettingsMessage = "Soulseek settings saved."
            if !applyingRemoteAccountSync {
                await syncSoulseekPut(user: updated.user, password: password.isEmpty ? nil : password, share: updated.share)
            }
        } catch {
            soulseekSettingsError = error.localizedDescription
        }
    }

    // MARK: - External Streaming & Catalog

    func loadExternalConfig() async {
        guard let api = loopback else { return }
        do {
            externalConfig = try await api.getExternalConfig()
            externalConfigError = nil
        } catch {
            externalConfigError = error.localizedDescription
        }
    }

    @discardableResult
    func updateExternalConfig(_ patch: [String: Any], successMessage: String? = nil) async -> Bool {
        externalConfigBusy = true
        externalConfigMessage = nil
        externalConfigError = nil
        defer { externalConfigBusy = false }
        do {
            let api = try await ensureLoopback()
            let updated = try await api.updateExternalConfig(patch)
            externalConfig = updated
            if let successMessage, !successMessage.isEmpty {
                externalConfigMessage = successMessage
            }
            return true
        } catch {
            externalConfigError = error.localizedDescription
            return false
        }
    }

    func testExternalTarget(kind: String, id: String? = nil, config: [String: Any]? = nil) async -> ExternalTestResult {
        do {
            let api = try await ensureLoopback()
            return try await api.testExternal(kind: kind, id: id, config: config)
        } catch {
            return ExternalTestResult(ok: false, detail: error.localizedDescription)
        }
    }

    private func waveBatches<T>(for specs: [T], firstWave: Int = 4, nextWave: Int = 3) -> [[T]] {
        guard !specs.isEmpty else { return [] }
        var batches: [[T]] = []
        var idx = 0
        let firstEnd = min(firstWave, specs.count)
        batches.append(Array(specs[0..<firstEnd]))
        idx = firstEnd
        let step = max(1, nextWave)
        while idx < specs.count {
            let end = min(idx + step, specs.count)
            batches.append(Array(specs[idx..<end]))
            idx = end
        }
        return batches
    }

    func loadCatalogShelves(force: Bool = false) async {
        if !force && !homeCatalogShelves.isEmpty {
            await refreshBecauseYouWatchedShelves(force: false)
            return
        }
        homeCatalogLoadTask?.cancel()
        catalogBusy = homeCatalogShelves.isEmpty
        catalogError = nil
        let specs = CatalogShelfLogic.homeShelfSpecs
        let waves = waveBatches(for: specs, firstWave: 4, nextWave: 3)

        let task = Task { [weak self] in
            guard let self else { return }
            defer { self.catalogBusy = false }
            do {
                let api = try await self.ensureLoopback()
                var collected: [String: [CatalogItem]] = [:]
                var firstError: String?
                var firstNote: String?

                for wave in waves {
                    if Task.isCancelled { return }
                    let results = await withTaskGroup(of: (String, CatalogBrowseResult?).self) { group in
                        for spec in wave {
                            group.addTask {
                                let res = try? await api.browseCatalog(
                                    type: spec.type,
                                    list: spec.list,
                                    genre: spec.genre.isEmpty ? nil : spec.genre,
                                    skip: 0
                                )
                                return (spec.id, res)
                            }
                        }
                        var batch: [(String, CatalogBrowseResult?)] = []
                        for await pair in group {
                            batch.append(pair)
                        }
                        return batch
                    }
                    if Task.isCancelled { return }
                    for (id, res) in results {
                        if let res {
                            collected[id] = CatalogShelfLogic.shuffleForSession(
                                res.items,
                                sessionSeed: self.catalogSessionSeed,
                                scopeKey: "\(id):p0"
                            )
                            if firstError == nil, let err = res.error, !err.isEmpty {
                                firstError = err
                            }
                            if firstNote == nil, let note = res.note, !note.isEmpty {
                                firstNote = note
                            }
                        }
                    }

                    let rawShelves = specs.compactMap { spec -> CatalogShelf? in
                        guard let items = collected[spec.id], !items.isEmpty else { return nil }
                        return CatalogShelf(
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
                    let deduped = CatalogShelfLogic.deduplicateShelves(rawShelves).filter { !$0.items.isEmpty }
                    self.homeCatalogShelves = deduped
                    if let firstMovies = deduped.first(where: { $0.type == "movie" }) {
                        self.catalogMovies = firstMovies.items
                    }
                    if let firstSeries = deduped.first(where: { $0.type == "series" }) {
                        self.catalogSeries = firstSeries.items
                    }
                    self.catalogBusy = false
                }

                if self.homeCatalogShelves.isEmpty {
                    self.catalogError = firstError ?? firstNote
                }
            } catch {
                if !Task.isCancelled {
                    self.catalogError = error.localizedDescription
                }
            }
        }
        homeCatalogLoadTask = task
        await task.value
        await refreshBecauseYouWatchedShelves(force: force)
    }

    func loadWatchCatalogShelves(type: String, force: Bool = false) async {
        let isSeries = type.lowercased() == "series"
        let existing = isSeries ? watchSeriesShelves : watchMovieShelves
        if !force && !existing.isEmpty { return }

        if isSeries {
            watchSeriesShelvesTask?.cancel()
        } else {
            watchMovieShelvesTask?.cancel()
        }

        let specs = isSeries ? CatalogShelfLogic.discoverSeriesShelfSpecs : CatalogShelfLogic.discoverMovieShelfSpecs
        let waves = waveBatches(for: specs, firstWave: 4, nextWave: 3)

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                var collected: [String: [CatalogItem]] = [:]

                for wave in waves {
                    if Task.isCancelled { return }
                    let results = await withTaskGroup(of: (String, [CatalogItem]).self) { group in
                        for spec in wave {
                            group.addTask {
                                let res = try? await api.browseCatalog(
                                    type: spec.type,
                                    list: spec.list,
                                    genre: spec.genre.isEmpty ? nil : spec.genre,
                                    skip: 0
                                )
                                return (spec.id, res?.items ?? [])
                            }
                        }
                        var batch: [(String, [CatalogItem])] = []
                        for await pair in group {
                            batch.append(pair)
                        }
                        return batch
                    }
                    if Task.isCancelled { return }
                    for (id, items) in results {
                        collected[id] = CatalogShelfLogic.shuffleForSession(
                            items,
                            sessionSeed: self.catalogSessionSeed,
                            scopeKey: "\(id):p0"
                        )
                    }

                    let rawShelves = specs.compactMap { spec -> CatalogShelf? in
                        guard let items = collected[spec.id], !items.isEmpty else { return nil }
                        return CatalogShelf(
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
                    let deduped = CatalogShelfLogic.deduplicateShelves(rawShelves).filter { !$0.items.isEmpty }
                    if isSeries {
                        self.watchSeriesShelves = deduped
                        if self.catalogSeries.isEmpty, let first = deduped.first {
                            self.catalogSeries = first.items
                        }
                    } else {
                        self.watchMovieShelves = deduped
                        if self.catalogMovies.isEmpty, let first = deduped.first {
                            self.catalogMovies = first.items
                        }
                    }
                }
            } catch {
                if !Task.isCancelled && self.catalogError == nil {
                    self.catalogError = error.localizedDescription
                }
            }
        }
        if isSeries {
            watchSeriesShelvesTask = task
        } else {
            watchMovieShelvesTask = task
        }
        await task.value
    }

    private static func fetchShelfPage(
        api: LoopbackApi,
        type: String,
        list: String,
        genre: String,
        seedImdb: String,
        skip: Int
    ) async throws -> CatalogBrowseResult {
        let cleanSeed = seedImdb.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanSeed.isEmpty {
            if let sim = try? await api.similarCatalog(imdbId: cleanSeed, type: type, skip: skip),
               !sim.items.isEmpty || skip > 0 || genre.isEmpty {
                return sim
            }
        }
        return try await api.browseCatalog(
            type: type,
            list: list,
            genre: genre.isEmpty ? nil : genre,
            skip: skip
        )
    }

    func refreshBecauseYouWatchedShelves(force: Bool = false) async {
        let specs = BecauseYouWatchedLogic.buildSpecs(recent: recentWatches, typeFilter: nil, maxShelves: 3)
        guard !specs.isEmpty else {
            becauseYouWatchedTask?.cancel()
            becauseYouWatchedShelves = []
            return
        }
        if !force && !becauseYouWatchedShelves.isEmpty && becauseYouWatchedShelves.map(\.id) == specs.map(\.id) {
            return
        }
        becauseYouWatchedTask?.cancel()
        let watchedIds = BecauseYouWatchedLogic.watchedImdbIds(recent: recentWatches)

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let results = await withTaskGroup(of: (String, [CatalogItem]).self) { group in
                    for spec in specs {
                        group.addTask {
                            let res = try? await Self.fetchShelfPage(
                                api: api,
                                type: spec.type,
                                list: spec.list,
                                genre: spec.genre,
                                seedImdb: spec.seedImdb,
                                skip: 0
                            )
                            return (spec.id, res?.items ?? [])
                        }
                    }
                    var batch: [(String, [CatalogItem])] = []
                    for await pair in group {
                        batch.append(pair)
                    }
                    return batch
                }
                if Task.isCancelled { return }
                let specById = Dictionary(uniqueKeysWithValues: specs.map { ($0.id, $0) })
                let byId: [String: [CatalogItem]] = Dictionary(uniqueKeysWithValues: results.map { id, items in
                    let hasSeed = !(specById[id]?.seedImdb.isEmpty ?? true)
                    let ordered = hasSeed ? items : CatalogShelfLogic.shuffleForSession(
                        items,
                        sessionSeed: self.catalogSessionSeed,
                        scopeKey: "\(id):p0"
                    )
                    return (id, ordered)
                })
                let raw = specs.compactMap { spec -> CatalogShelf? in
                    guard let items = byId[spec.id], !items.isEmpty else { return nil }
                    return CatalogShelf(
                        id: spec.id,
                        title: spec.title,
                        type: spec.type,
                        list: spec.list,
                        genre: spec.genre,
                        items: items,
                        hasMore: items.count >= 20,
                        nextSkip: items.count,
                        seedImdb: spec.seedImdb
                    )
                }
                let deduped = CatalogShelfLogic.deduplicateShelves(raw, excludedIds: watchedIds).filter { !$0.items.isEmpty }
                self.becauseYouWatchedShelves = deduped
            } catch {
                // Non-fatal: personalized shelves stay empty when loopback is unavailable.
            }
        }
        becauseYouWatchedTask = task
        await task.value
    }

    func loadMoreHomeCatalogShelf(_ shelfId: String) {
        guard !loadingHomeCatalogShelfIds.contains(shelfId),
              let idx = homeCatalogShelves.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = homeCatalogShelves[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        loadingHomeCatalogShelfIds.insert(shelfId)
        homeCatalogShelves[idx].loadingMore = true

        Task { [weak self] in
            guard let self else { return }
            defer { self.loadingHomeCatalogShelfIds.remove(shelfId) }
            do {
                let api = try await self.ensureLoopback()
                let res = try await api.browseCatalog(
                    type: shelf.type,
                    list: shelf.list,
                    genre: shelf.genre.isEmpty ? nil : shelf.genre,
                    skip: shelf.nextSkip
                )
                guard let curIdx = self.homeCatalogShelves.firstIndex(where: { $0.id == shelfId }) else { return }
                let otherIds = Set(
                    self.homeCatalogShelves
                        .filter { $0.id != shelfId }
                        .flatMap { $0.items.map(CatalogShelfLogic.normalizedKey) }
                )
                let shuffledIncoming = CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"
                )
                let merged = CatalogShelfLogic.mergePageItems(
                    existing: self.homeCatalogShelves[curIdx].items,
                    incoming: shuffledIncoming,
                    globalExcludedIds: otherIds
                )
                let previousCount = self.homeCatalogShelves[curIdx].items.count
                self.homeCatalogShelves[curIdx].items = merged
                self.homeCatalogShelves[curIdx].loadingMore = false
                self.homeCatalogShelves[curIdx].hasMore = !res.items.isEmpty && merged.count > previousCount
                self.homeCatalogShelves[curIdx].nextSkip = shelf.nextSkip + res.items.count
            } catch {
                if let curIdx = self.homeCatalogShelves.firstIndex(where: { $0.id == shelfId }) {
                    self.homeCatalogShelves[curIdx].loadingMore = false
                }
            }
        }
    }

    func loadMoreWatchCatalogShelf(type: String, shelfId: String) {
        let isSeries = type.lowercased() == "series"
        let lockKey = "\(isSeries ? "series" : "movie"):\(shelfId)"
        guard !loadingWatchCatalogShelfIds.contains(lockKey) else { return }
        let shelves = isSeries ? watchSeriesShelves : watchMovieShelves
        guard let idx = shelves.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = shelves[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        loadingWatchCatalogShelfIds.insert(lockKey)
        if isSeries {
            watchSeriesShelves[idx].loadingMore = true
        } else {
            watchMovieShelves[idx].loadingMore = true
        }

        Task { [weak self] in
            guard let self else { return }
            defer { self.loadingWatchCatalogShelfIds.remove(lockKey) }
            do {
                let api = try await self.ensureLoopback()
                let res = try await api.browseCatalog(
                    type: shelf.type,
                    list: shelf.list,
                    genre: shelf.genre.isEmpty ? nil : shelf.genre,
                    skip: shelf.nextSkip
                )
                var current = isSeries ? self.watchSeriesShelves : self.watchMovieShelves
                guard let curIdx = current.firstIndex(where: { $0.id == shelfId }) else { return }
                let otherIds = Set(
                    current
                        .filter { $0.id != shelfId }
                        .flatMap { $0.items.map(CatalogShelfLogic.normalizedKey) }
                )
                let previousCount = current[curIdx].items.count
                let shuffledIncoming = CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"
                )
                let merged = CatalogShelfLogic.mergePageItems(
                    existing: current[curIdx].items,
                    incoming: shuffledIncoming,
                    globalExcludedIds: otherIds
                )
                current[curIdx].items = merged
                current[curIdx].loadingMore = false
                current[curIdx].hasMore = !res.items.isEmpty && merged.count > previousCount
                current[curIdx].nextSkip = shelf.nextSkip + res.items.count
                if isSeries {
                    self.watchSeriesShelves = current
                } else {
                    self.watchMovieShelves = current
                }
            } catch {
                if isSeries, let curIdx = self.watchSeriesShelves.firstIndex(where: { $0.id == shelfId }) {
                    self.watchSeriesShelves[curIdx].loadingMore = false
                } else if !isSeries, let curIdx = self.watchMovieShelves.firstIndex(where: { $0.id == shelfId }) {
                    self.watchMovieShelves[curIdx].loadingMore = false
                }
            }
        }
    }

    func loadMoreBecauseYouWatchedShelf(_ shelfId: String) {
        guard !loadingBywShelfIds.contains(shelfId),
              let idx = becauseYouWatchedShelves.firstIndex(where: { $0.id == shelfId }) else { return }
        let shelf = becauseYouWatchedShelves[idx]
        guard shelf.hasMore && !shelf.loadingMore else { return }
        loadingBywShelfIds.insert(shelfId)
        becauseYouWatchedShelves[idx].loadingMore = true

        Task { [weak self] in
            guard let self else { return }
            defer { self.loadingBywShelfIds.remove(shelfId) }
            do {
                let api = try await self.ensureLoopback()
                let res = try await Self.fetchShelfPage(
                    api: api,
                    type: shelf.type,
                    list: shelf.list,
                    genre: shelf.genre,
                    seedImdb: shelf.seedImdb,
                    skip: shelf.nextSkip
                )
                guard let curIdx = self.becauseYouWatchedShelves.firstIndex(where: { $0.id == shelfId }) else { return }
                var excluded = BecauseYouWatchedLogic.watchedImdbIds(recent: self.recentWatches)
                for other in self.becauseYouWatchedShelves where other.id != shelfId {
                    for item in other.items {
                        excluded.insert(CatalogShelfLogic.normalizedKey(item))
                    }
                }
                let previousCount = self.becauseYouWatchedShelves[curIdx].items.count
                let incoming = !shelf.seedImdb.isEmpty ? res.items : CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "\(shelfId):skip:\(shelf.nextSkip)"
                )
                let merged = CatalogShelfLogic.mergePageItems(
                    existing: self.becauseYouWatchedShelves[curIdx].items,
                    incoming: incoming,
                    globalExcludedIds: excluded
                )
                self.becauseYouWatchedShelves[curIdx].items = merged
                self.becauseYouWatchedShelves[curIdx].loadingMore = false
                self.becauseYouWatchedShelves[curIdx].hasMore = !res.items.isEmpty && merged.count > previousCount
                self.becauseYouWatchedShelves[curIdx].nextSkip = shelf.nextSkip + res.items.count
            } catch {
                if let curIdx = self.becauseYouWatchedShelves.firstIndex(where: { $0.id == shelfId }) {
                    self.becauseYouWatchedShelves[curIdx].loadingMore = false
                }
            }
        }
    }

    func setWatchCatalogGenre(type: String, genre: String) {
        let cleanType = type.lowercased() == "series" ? "series" : "movie"
        let cleanGenre = genre.trimmingCharacters(in: .whitespacesAndNewlines)
        watchCatalogGenre = cleanGenre
        watchCatalogGridType = cleanType
        watchCatalogGridTask?.cancel()
        watchCatalogGridGeneration += 1
        let gen = watchCatalogGridGeneration

        if cleanGenre.isEmpty {
            watchCatalogGridItems = []
            watchCatalogGridBusy = false
            watchCatalogGridLoadingMore = false
            watchCatalogGridHasMore = true
            watchCatalogGridSkip = 0
            Task { await loadWatchCatalogShelves(type: cleanType, force: false) }
            return
        }

        watchCatalogGridItems = []
        watchCatalogGridBusy = true
        watchCatalogGridLoadingMore = false
        watchCatalogGridHasMore = true
        watchCatalogGridSkip = 0

        watchCatalogGridTask = Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let res = try await api.browseCatalog(type: cleanType, list: "top", genre: cleanGenre, skip: 0)
                guard !Task.isCancelled, self.watchCatalogGridGeneration == gen else { return }
                let shuffledIncoming = CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "grid:\(cleanType):\(cleanGenre):skip:0"
                )
                let merged = CatalogShelfLogic.mergePageItems(existing: [], incoming: shuffledIncoming)
                self.watchCatalogGridItems = merged
                self.watchCatalogGridSkip = res.items.count
                self.watchCatalogGridHasMore = res.items.count >= 20
                self.watchCatalogGridBusy = false
            } catch {
                guard !Task.isCancelled, self.watchCatalogGridGeneration == gen else { return }
                self.watchCatalogGridBusy = false
                self.watchCatalogGridHasMore = false
            }
        }
    }

    func loadMoreWatchCatalogGrid(type: String) {
        let cleanType = type.lowercased() == "series" ? "series" : "movie"
        guard !watchCatalogGenre.isEmpty,
              !watchCatalogGridBusy,
              !watchCatalogGridLoadingMore,
              watchCatalogGridHasMore else { return }
        let genre = watchCatalogGenre
        let skip = watchCatalogGridSkip
        let gen = watchCatalogGridGeneration
        watchCatalogGridLoadingMore = true

        Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let res = try await api.browseCatalog(type: cleanType, list: "top", genre: genre, skip: skip)
                guard self.watchCatalogGridGeneration == gen else { return }
                let previousCount = self.watchCatalogGridItems.count
                let shuffledIncoming = CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "grid:\(cleanType):\(genre):skip:\(skip)"
                )
                let merged = CatalogShelfLogic.mergePageItems(existing: self.watchCatalogGridItems, incoming: shuffledIncoming)
                self.watchCatalogGridItems = merged
                self.watchCatalogGridSkip = skip + res.items.count
                self.watchCatalogGridHasMore = !res.items.isEmpty && merged.count > previousCount
                self.watchCatalogGridLoadingMore = false
            } catch {
                if self.watchCatalogGridGeneration == gen {
                    self.watchCatalogGridLoadingMore = false
                }
            }
        }
    }

    func openCatalogShelfBrowse(_ shelf: CatalogShelf) {
        shelfBrowseTask?.cancel()
        shelfBrowseGeneration += 1
        let sortList = shelf.list.isEmpty ? "top" : shelf.list
        shelfBrowseTitle = shelf.title
        shelfBrowseSortList = sortList
        shelfBrowseItems = shelf.items
        shelfBrowseBusy = shelf.items.isEmpty
        shelfBrowseLoadingMore = false
        shelfBrowseHasMore = true
        shelfBrowseMeta = (shelf.id, shelf.type, sortList, shelf.genre, shelf.seedImdb, shelf.nextSkip)
        if shelf.items.count < 40 {
            loadMoreCatalogShelfBrowse()
        }
    }

    func ensureCatalogShelfBrowseLoaded(id: String, title: String, type: String, list: String, genre: String) {
        if shelfBrowseMeta.id == id && (!shelfBrowseItems.isEmpty || shelfBrowseBusy || shelfBrowseLoadingMore) {
            return
        }
        let existingShelf = (homeCatalogShelves + watchMovieShelves + watchSeriesShelves + becauseYouWatchedShelves)
            .first(where: { $0.id == id })
        if let existingShelf {
            openCatalogShelfBrowse(existingShelf)
        } else {
            openCatalogShelfBrowse(
                CatalogShelf(
                    id: id,
                    title: title,
                    type: type,
                    list: list.isEmpty ? "top" : list,
                    genre: genre,
                    items: [],
                    hasMore: true,
                    nextSkip: 0
                )
            )
        }
    }

    func setCatalogShelfBrowseSort(_ list: String) {
        let normalized = list == "imdbRating" ? "imdbRating" : "top"
        guard normalized != shelfBrowseSortList else { return }
        shelfBrowseTask?.cancel()
        shelfBrowseGeneration += 1
        shelfBrowseSortList = normalized
        shelfBrowseItems = []
        shelfBrowseBusy = true
        shelfBrowseLoadingMore = false
        shelfBrowseHasMore = true
        shelfBrowseMeta.list = normalized
        shelfBrowseMeta.nextSkip = 0
        loadMoreCatalogShelfBrowse()
    }

    func loadMoreCatalogShelfBrowse() {
        guard !shelfBrowseLoadingMore, shelfBrowseHasMore else { return }
        shelfBrowseLoadingMore = true
        let meta = shelfBrowseMeta
        let gen = shelfBrowseGeneration

        shelfBrowseTask = Task { [weak self] in
            guard let self else { return }
            do {
                let api = try await self.ensureLoopback()
                let res = try await Self.fetchShelfPage(
                    api: api,
                    type: meta.type,
                    list: meta.list,
                    genre: meta.genre,
                    seedImdb: meta.seedImdb,
                    skip: meta.nextSkip
                )
                guard !Task.isCancelled, self.shelfBrowseGeneration == gen else { return }
                let previousCount = self.shelfBrowseItems.count
                let incoming = !meta.seedImdb.isEmpty ? res.items : CatalogShelfLogic.shuffleForSession(
                    res.items,
                    sessionSeed: self.catalogSessionSeed,
                    scopeKey: "browse:\(meta.id):\(meta.list):skip:\(meta.nextSkip)"
                )
                let merged = CatalogShelfLogic.mergePageItems(existing: self.shelfBrowseItems, incoming: incoming)
                self.shelfBrowseItems = merged
                self.shelfBrowseMeta.nextSkip = meta.nextSkip + res.items.count
                self.shelfBrowseHasMore = !res.items.isEmpty && merged.count > previousCount
                self.shelfBrowseBusy = false
                self.shelfBrowseLoadingMore = false
            } catch {
                guard !Task.isCancelled, self.shelfBrowseGeneration == gen else { return }
                self.shelfBrowseBusy = false
                self.shelfBrowseLoadingMore = false
            }
        }
    }

    // MARK: - Recently Watched & Genre Enrichment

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
        let allShelves = homeCatalogShelves + watchMovieShelves + watchSeriesShelves + becauseYouWatchedShelves
        for shelf in allShelves {
            if let hit = shelf.items.first(where: { RecentWatchLogic.normalizeImdbId($0.imdbId) == clean }) {
                return hit
            }
        }
        return nil
    }

    private func makeRecentWatchItem(
        from entry: MediaEntry,
        positionMs: Int64,
        durationMs: Int64,
        watchedAtMs: Int64
    ) -> RecentWatchItem {
        let imdbMatch = CatalogText.matchIMDb(entry.mediaID)
        let imdb = imdbMatch?.imdb.lowercased() ?? ""
        let season = entry.seasonNumber ?? imdbMatch?.season
        let episode = entry.episodeNumber ?? imdbMatch?.episode
        let isSeries = (season != nil && episode != nil)
        let isExternal = entry.key.hasPrefix("ext:")
        let isDiscover = entry.key.hasPrefix("disc:")
        let kind = isDiscover ? "external_video" : (isExternal ? "catalog" : "library")
        let mediaType = isDiscover ? "video" : (isSeries ? "series" : (imdb.isEmpty ? "video" : "movie"))
        let cached = cachedCatalogItem(forImdbId: imdb)
        let prev = !imdb.isEmpty ? RecentWatchLogic.latestWatchedForImdb(recentWatches, imdbId: imdb) : nil
        let genres = (cached?.genres.isEmpty == false ? cached?.genres : nil) ?? prev?.genres ?? []
        let cleanTitle = RecentWatchLogic.stripEpisodeSuffix(entry.baseTitle.isEmpty ? entry.title : entry.baseTitle)
        let yearInt = entry.year.flatMap { Int($0.prefix(4)) } ?? cached?.year ?? prev?.year
        let subtitle: String = {
            if let season, let episode {
                return String(format: "S%02dE%02d", season, episode)
            }
            if let yearInt { return String(yearInt) }
            return entry.source
        }()
        let id = !imdb.isEmpty ? "imdb:\(imdb)" : (isDiscover ? entry.key : "lib:\(entry.key)")
        return RecentWatchItem(
            id: id,
            kind: kind,
            title: cleanTitle.isEmpty ? entry.title : cleanTitle,
            subtitle: subtitle,
            imdbId: imdb,
            mediaType: mediaType,
            genres: genres,
            entryKey: entry.key,
            externalUrl: "",
            source: entry.source,
            backdropUrl: cached?.backdrop ?? prev?.backdropUrl ?? "",
            thumbnailUrl: cached?.poster ?? prev?.thumbnailUrl ?? "",
            year: yearInt,
            season: season,
            episode: episode,
            positionMs: positionMs,
            durationMs: durationMs,
            watchedAtMs: watchedAtMs
        )
    }

    private func beginRecentWatchForLibraryEntry(_ entry: MediaEntry, startMs: Int64) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let item = makeRecentWatchItem(from: entry, positionMs: startMs, durationMs: 0, watchedAtMs: nowMs)
        activeRecentWatchContext = item
        upsertRecentWatch(item, forcePersist: true)
        if !item.imdbId.isEmpty && item.genres.isEmpty {
            enrichRecentWatchGenresIfNeeded(imdbId: item.imdbId, mediaType: item.mediaType)
        }
    }

    private func upsertRecentWatch(_ item: RecentWatchItem, forcePersist: Bool) {
        let beforeSpecs = BecauseYouWatchedLogic.buildSpecs(recent: recentWatches, typeFilter: nil, maxShelves: 3).map(\.id)
        recentWatches = RecentWatchLogic.upsert(existing: recentWatches, incoming: item)
        persistRecentWatches(force: forcePersist)
        let afterSpecs = BecauseYouWatchedLogic.buildSpecs(recent: recentWatches, typeFilter: nil, maxShelves: 3).map(\.id)
        if afterSpecs != beforeSpecs {
            Task { await refreshBecauseYouWatchedShelves(force: true) }
        }
    }

    func removeRecentWatch(id: String) {
        recentWatches = RecentWatchLogic.remove(existing: recentWatches, id: id)
        if activeRecentWatchContext?.id == id {
            activeRecentWatchContext = nil
        }
        persistRecentWatches(force: true)
        Task { await refreshBecauseYouWatchedShelves(force: true) }
    }

    private func persistRecentWatches(force: Bool) {
        if force || Date().timeIntervalSince(recentWatchesSaved) > 5 {
            if vault.configured {
                guard let storage, let key = furthestSealKey, !vault.locked else { return }
                if !sealedRecentsMerged { loadSealedRecents() }
                if sealedRecentsMerged {
                    try? storage.writeSealed(SealedFurthest.seal(recentWatches, key: key), name: Self.sealedRecentsFile)
                }
                recentWatchesSaved = Date()
                return
            }
            do {
                try storage?.save(recentWatches, name: "recent-watches.json")
                recentWatchesSaved = Date()
            } catch {
                self.error = error.localizedDescription
            }
        }
    }

    private func enrichRecentWatchGenresIfNeeded(imdbId: String, mediaType: String) {
        let clean = RecentWatchLogic.normalizeImdbId(imdbId)
        guard !clean.isEmpty,
              !genreEnrichmentInFlight.contains(clean),
              !genreEnrichmentAttempted.contains(clean) else { return }
        if recentWatches.contains(where: { RecentWatchLogic.normalizeImdbId($0.imdbId) == clean && !$0.genres.isEmpty }) {
            return
        }
        genreEnrichmentInFlight.insert(clean)
        genreEnrichmentAttempted.insert(clean)

        Task { [weak self] in
            guard let self else { return }
            defer { self.genreEnrichmentInFlight.remove(clean) }
            do {
                let api = try await self.ensureLoopback()
                let detail = try await api.catalogTitleDetail(imdbId: clean, type: mediaType.isEmpty ? nil : mediaType)
                guard !detail.genres.isEmpty else { return }
                var changed = false
                self.recentWatches = self.recentWatches.map { item in
                    guard RecentWatchLogic.normalizeImdbId(item.imdbId) == clean else { return item }
                    var updated = item
                    updated.genres = detail.genres
                    if updated.backdropUrl.isEmpty && !detail.backdrop.isEmpty {
                        updated.backdropUrl = detail.backdrop
                    }
                    if updated.thumbnailUrl.isEmpty && !detail.poster.isEmpty {
                        updated.thumbnailUrl = detail.poster
                    }
                    if updated.year == nil {
                        updated.year = detail.year
                    }
                    changed = true
                    return updated
                }
                if var ctx = self.activeRecentWatchContext, RecentWatchLogic.normalizeImdbId(ctx.imdbId) == clean {
                    ctx.genres = detail.genres
                    if ctx.backdropUrl.isEmpty && !detail.backdrop.isEmpty { ctx.backdropUrl = detail.backdrop }
                    if ctx.thumbnailUrl.isEmpty && !detail.poster.isEmpty { ctx.thumbnailUrl = detail.poster }
                    self.activeRecentWatchContext = ctx
                }
                if changed {
                    self.persistRecentWatches(force: true)
                    await self.refreshBecauseYouWatchedShelves(force: true)
                }
            } catch {
                // Non-fatal: genre enrichment is opportunistic and attempted once per imdbId.
            }
        }
    }

    func playRecentWatch(_ item: RecentWatchItem, onNavigate: ((AppRoute) -> Void)? = nil) {
        if item.kind == "library", let entry = entries.first(where: { $0.key == item.entryKey }) {
            play(entry)
            return
        }
        if item.isExternalVideo && !item.externalUrl.isEmpty {
            let src: MediaSourceKind = {
                switch item.source.lowercased() {
                case "soundcloud": return .soundcloud
                case "rumble": return .rumble
                default: return .youtube
                }
            }()
            let candidate = SourceCandidate(
                source: item.source.isEmpty ? src.rawValue : item.source,
                title: item.title,
                url: item.externalUrl,
                artist: item.subtitle,
                channel: item.subtitle,
                thumbnail: item.thumbnailUrl.isEmpty ? item.backdropUrl : item.thumbnailUrl
            )
            Task { await playSourceCandidate(candidate, source: src, audioOnly: false) }
            return
        }
        let cleanImdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
        if !cleanImdb.isEmpty {
            if item.isSeries, let season = item.season, let episode = item.episode {
                let canonical = String(format: "imdb:%@:s%02de%02d", cleanImdb, season, episode)
                Task {
                    await playAnyTitle(
                        id: canonical,
                        imdbId: cleanImdb,
                        type: "series",
                        title: item.title,
                        year: item.year,
                        season: season,
                        episode: episode
                    )
                }
            } else if !item.isSeries {
                Task {
                    await playAnyTitle(
                        id: "imdb:\(cleanImdb)",
                        imdbId: cleanImdb,
                        type: "movie",
                        title: item.title,
                        year: item.year
                    )
                }
            } else {
                onNavigate?(.catalogTitle(cleanImdb, item.mediaType))
            }
        }
    }

    func searchCatalog(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else {
            catalogSearchQuery = ""
            catalogSearchItems = []
            catalogSearchBusy = false
            return
        }
        catalogSearchQuery = q
        catalogSearchBusy = true
        defer { if catalogSearchQuery == q { catalogSearchBusy = false } }
        do {
            let api = try await ensureLoopback()
            async let moviesRes = api.browseCatalog(type: "movie", list: "top", query: q)
            async let seriesRes = api.browseCatalog(type: "series", list: "top", query: q)
            let (m, s) = try await (moviesRes, seriesRes)
            guard catalogSearchQuery == q else { return }
            var seen = Set<String>()
            var combined: [CatalogItem] = []
            for item in m.items + s.items {
                if seen.insert(item.imdbId).inserted {
                    combined.append(item)
                }
            }
            catalogSearchItems = Array(SearchRanking.rankCatalogItems(query: q, items: combined).prefix(24))
        } catch {
            if catalogSearchQuery == q {
                catalogSearchItems = []
            }
        }
    }

    func loadCatalogTitleDetail(imdbId: String, type: String) async throws -> CatalogTitleDetail {
        let api = try await ensureLoopback()
        return try await api.catalogTitleDetail(imdbId: imdbId, type: type.isEmpty ? nil : type)
    }

    func loadSimilarTitles(
        imdbId: String,
        mediaType: String,
        title: String,
        genres: [String],
        year: Int?,
        limit: Int = 18
    ) async -> [CatalogItem] {
        guard !settings.privateRouting else { return [] }
        let normType = mediaType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series"
            ? "series"
            : "movie"
        let normImdb = RecentWatchLogic.normalizeImdbId(imdbId)
        let cacheKey = "\(normType):\(normImdb)"
        if !normImdb.isEmpty, let cached = similarTitlesCache[cacheKey] {
            return Array(cached.prefix(max(0, limit)))
        }
        guard let api = try? await ensureLoopback() else { return [] }
        // Keep a list only after a final engine answer (nil: engine not reached). A provisional
        // list or a fallback built after a relay failure is shown but asked for again next open.
        var engineProvisional: Bool?
        if !normImdb.isEmpty,
           let sim = try? await api.similarCatalog(imdbId: normImdb, type: normType, limit: max(limit, 18)) {
            engineProvisional = sim.provisional
            if !sim.items.isEmpty {
                if SimilarTitlesLogic.canPinSimilar(hasImdb: true, engineProvisional: sim.provisional) {
                    storeSimilarTitles(sim.items, forKey: cacheKey)
                }
                return Array(sim.items.prefix(max(0, limit)))
            }
        }
        let specs = SimilarTitlesLogic.buildQuerySpecs(mediaType: normType, genres: genres)
        let batches: [(Int, [CatalogItem])] = await withTaskGroup(of: (Int, [CatalogItem]).self) { group in
            for (idx, spec) in specs.enumerated() {
                group.addTask {
                    let res = try? await api.browseCatalog(
                        type: spec.type,
                        list: spec.list,
                        genre: spec.genre.isEmpty ? nil : spec.genre,
                        skip: 0
                    )
                    return (idx, res?.items ?? [])
                }
            }
            var out: [(Int, [CatalogItem])] = []
            for await pair in group {
                out.append(pair)
            }
            return out.sorted { $0.0 < $1.0 }
        }
        let candidates = batches.flatMap(\.1)
        let ranked = SimilarTitlesLogic.rankSimilar(
            targetImdbId: normImdb,
            targetTitle: title,
            targetType: normType,
            targetGenres: genres,
            targetYear: year,
            candidates: candidates,
            sessionSeed: catalogSessionSeed,
            limit: max(limit, 18)
        )
        if !normImdb.isEmpty && !ranked.isEmpty &&
            SimilarTitlesLogic.canPinSimilar(hasImdb: true, engineProvisional: engineProvisional) {
            storeSimilarTitles(ranked, forKey: cacheKey)
        }
        return Array(ranked.prefix(max(0, limit)))
    }

    private func storeSimilarTitles(_ items: [CatalogItem], forKey cacheKey: String) {
        if similarTitlesCache[cacheKey] == nil {
            similarTitlesCacheOrder.append(cacheKey)
            while similarTitlesCacheOrder.count > Self.similarTitlesCacheLimit {
                let evicted = similarTitlesCacheOrder.removeFirst()
                similarTitlesCache.removeValue(forKey: evicted)
            }
        }
        similarTitlesCache[cacheKey] = items
    }

    func playAnyTitle(
        id: String? = nil,
        imdbId: String? = nil,
        type: String = "movie",
        title: String,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        query: String? = nil,
        preferExternal: Bool = false,
        preserveQueue: Bool = false,
        startPosition: Double? = nil,
        request: UUID? = nil
    ) async {
        let request = request ?? beginPlayRequest()
        defer { endPlayRequest(request) }
        do {
            let api = try await ensureLoopback()
            guard playRequest == request else { return }
            let res = try await api.playExternal(
                id: id,
                imdbId: imdbId,
                type: type,
                title: title,
                year: year,
                season: season,
                episode: episode,
                query: query,
                preferExternal: preferExternal
            )
            guard playRequest == request else { return }
            openExternalPlayResult(
                res,
                canonicalId: canonicalMediaId(id: id, imdbId: imdbId, season: season, episode: episode),
                title: title,
                year: year,
                season: season,
                episode: episode,
                preserveQueue: preserveQueue,
                startPosition: startPosition
            )
        } catch {
            if playRequest == request { self.error = error.localizedDescription }
        }
    }

    func openSourcesForEntry(_ entry: MediaEntry, tile: LibraryTile? = nil) {
        let parts = entry.mediaID.split(separator: ":")
        let entryImdb = parts.count >= 2 && parts[0].lowercased() == "imdb" && parts[1].lowercased().hasPrefix("tt")
            ? String(parts[1]).lowercased()
            : nil
        let imdb = (tile?.imdb?.isEmpty == false ? tile?.imdb : nil) ?? entryImdb
        let isSeries = tile?.kind == .show || (entry.seasonNumber != nil && entry.episodeNumber != nil)
        let title = (tile?.title.isEmpty == false ? tile?.title : nil) ?? (entry.baseTitle.isEmpty ? entry.title : entry.baseTitle)
        let yearInt = (tile?.year ?? entry.year).flatMap { Int($0.prefix(4)) }
        let s = entry.seasonNumber ?? (isSeries ? 1 : nil)
        let e = entry.episodeNumber ?? (isSeries ? 1 : nil)
        let canonicalId: String? = {
            if let imdb {
                if let s, let e { return String(format: "imdb:%@:s%02de%02d", imdb, s, e) }
                return "imdb:\(imdb)"
            }
            return entry.mediaID.isEmpty ? nil : entry.mediaID
        }()
        openExternalSources(
            id: canonicalId,
            imdbId: imdb,
            type: isSeries ? "series" : "movie",
            title: title,
            year: yearInt,
            season: s,
            episode: e
        )
    }

    func openExternalSources(
        id: String? = nil,
        imdbId: String? = nil,
        type: String = "movie",
        title: String,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        query: String? = nil
    ) {
        let request = ExternalSourcesRequest(
            mediaId: id,
            imdbId: imdbId,
            type: type,
            title: title,
            year: year,
            season: season,
            episode: episode,
            query: query
        )
        externalSourcesTarget = request
        externalSourcesResult = nil
        externalSourcesError = nil
        Task { await refreshExternalSources() }
    }

    func refreshExternalSources() async {
        guard let target = externalSourcesTarget else { return }
        let targetId = target.id
        externalSourcesBusy = true
        externalSourcesError = nil
        defer {
            if externalSourcesTarget?.id == targetId {
                externalSourcesBusy = false
            }
        }
        do {
            let api = try await ensureLoopback()
            let res = try await api.searchExternalStreams(
                id: target.mediaId,
                imdbId: target.imdbId,
                type: target.type,
                title: target.title,
                year: target.year,
                season: target.season,
                episode: target.episode,
                query: target.query
            )
            if externalSourcesTarget?.id == targetId {
                externalSourcesResult = res
            }
        } catch {
            if externalSourcesTarget?.id == targetId {
                externalSourcesError = error.localizedDescription
            }
        }
    }

    func playExternalCandidate(_ candidate: ExternalStreamCandidate, meta: ExternalSourcesRequest) async {
        let request = beginPlayRequest()
        defer { endPlayRequest(request) }
        do {
            let api = try await ensureLoopback()
            let res = try await api.resolveExternalCandidate(candidateId: candidate.id)
            guard playRequest == request else { return }
            openExternalPlayResult(
                res,
                canonicalId: canonicalMediaId(id: meta.mediaId, imdbId: meta.imdbId, season: meta.season, episode: meta.episode),
                title: meta.title,
                year: meta.year,
                season: meta.season,
                episode: meta.episode
            )
        } catch {
            if playRequest == request { self.error = error.localizedDescription }
        }
    }

    func saveActiveExternalStream(target: String? = nil) async {
        guard let active = activeExternalPlayback, active.canSaveToPearTube, !activeExternalSaveBusy else { return }
        activeExternalSaveBusy = true
        defer { activeExternalSaveBusy = false }
        let effectiveTarget = (target == nil && active.isLocalTorrent) ? "local" : target
        do {
            let api = try await ensureLoopback()
            let res = try await api.saveExternalStream(
                token: active.token,
                id: active.id.isEmpty ? nil : active.id,
                title: active.title,
                year: active.year,
                target: effectiveTarget
            )
            activeExternalSaved = true
            if res.target == "relay" {
                notice = "Queued on home relay: \(res.title.isEmpty ? active.title : res.title)"
            } else {
                if let job = res.job { upsertJob(job) }
                await refreshJobs(silent: true)
                notice = "Saving to PearTube: \(res.title.isEmpty ? active.title : res.title)"
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func saveExternalCandidate(_ candidate: ExternalStreamCandidate, meta: ExternalSourcesRequest, target: String? = nil) async {
        let stateKey = "ext:\(candidate.id)"
        saveStates[stateKey] = .saving
        let canonical = canonicalMediaId(id: meta.mediaId, imdbId: meta.imdbId, season: meta.season, episode: meta.episode)
        do {
            let api = try await ensureLoopback()
            let res = try await api.saveExternalStream(
                candidateId: candidate.id,
                id: canonical.isEmpty ? nil : canonical,
                title: meta.title,
                year: meta.year,
                target: target
            )
            if res.target == "relay" {
                saveStates[stateKey] = .saved("On relay")
                notice = "Queued on home relay: \(res.title.isEmpty ? meta.title : res.title)"
            } else {
                if let job = res.job { upsertJob(job) }
                await refreshJobs(silent: true)
                saveStates[stateKey] = .saved("Saving")
                notice = "Saving to PearTube: \(res.title.isEmpty ? meta.title : res.title)"
            }
        } catch {
            saveStates[stateKey] = .failed(error.localizedDescription)
        }
    }

    private func canonicalMediaId(id: String?, imdbId: String?, season: Int?, episode: Int?) -> String {
        if let id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return id.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard let tt = imdbId?.trimmingCharacters(in: .whitespacesAndNewlines), !tt.isEmpty else { return "" }
        let cleanTT = tt.hasPrefix("imdb:") ? String(tt.dropFirst(5)) : tt
        if let season, let episode {
            return String(format: "imdb:%@:s%02de%02d", cleanTT, season, episode)
        }
        return "imdb:\(cleanTT)"
    }

    private func openExternalPlayResult(
        _ result: ExternalPlayResult,
        canonicalId: String,
        title: String,
        year: Int?,
        season: Int?,
        episode: Int?,
        preserveQueue: Bool = false,
        startPosition: Double? = nil
    ) {
        externalSourcesTarget = nil
        if result.isPearTube, var entry = result.entry {
            if entry.streamURL.isEmpty { entry.streamURL = result.streamUrl }
            guard entry.playable || entry.locked else {
                self.error = "PearTube entry has no playable stream URL"
                return
            }
            playEntryInternal(entry, at: startPosition, resolved: true, preserveQueue: preserveQueue)
            return
        }
        guard !result.streamUrl.isEmpty else {
            self.error = "No playable stream URL was returned."
            return
        }
        let effectiveToken = result.effectiveToken
        let isLocalTorrent = result.provider.lowercased() == "bittorrent"
            || (result.candidate?.providerType.lowercased() == "torrent" && !result.cached)
        let displayTitle: String = {
            if let season, let episode {
                let tag = String(format: "S%02dE%02d", season, episode)
                return title.localizedCaseInsensitiveContains(tag) ? title : "\(title) \(tag)"
            }
            return title.isEmpty ? (result.filename.isEmpty ? "Stream" : result.filename) : title
        }()
        let entry = MediaEntry(
            key: "ext:\(effectiveToken.isEmpty ? UUID().uuidString : effectiveToken)",
            mediaID: canonicalId,
            title: displayTitle,
            size: result.sizeBytes,
            streamURL: result.streamUrl,
            source: result.provider.isEmpty ? "External" : result.provider,
            seasonNumber: season,
            episodeNumber: episode,
            baseTitle: title,
            year: year.map(String.init)
        )
        cancelVideoAutoAdvance(resetEndedKey: true)
        activeDiscoverChapters = []
        activeDiscoverStoryboard = nil
        let rawImdbForQueue = CatalogText.matchIMDb(canonicalId)?.imdb ?? RecentWatchLogic.normalizeImdbId(canonicalId)
        let queueImdb = rawImdbForQueue.hasPrefix("tt") ? rawImdbForQueue : ""
        let isSeriesEpisode = season != nil && episode != nil
        var shouldHydrateSeriesQueue = false
        if !preserveQueue {
            if isSeriesEpisode, let s = season, let e = episode {
                seriesQueueHydrationTask?.cancel()
                seriesQueueHydrationTask = nil
                lastPrewarmedSignature = nil
                let currentItem = VideoQueueItem(
                    entry: nil,
                    id: canonicalId,
                    imdbId: queueImdb.isEmpty ? nil : queueImdb,
                    mediaType: "series",
                    title: displayTitle,
                    subtitle: String(format: "S%02dE%02d", s, e),
                    year: year,
                    season: s,
                    episode: e,
                    posterUrl: nil,
                    searchTitle: title
                )
                videoQueue = [currentItem]
                videoQueueIndex = 0
                videoQueueShuffle = false
                videoQueueLabel = RecentWatchLogic.stripEpisodeSuffix(title.isEmpty ? displayTitle : title)
                shouldHydrateSeriesQueue = !queueImdb.isEmpty
            } else {
                // Standalone Movie clears any stale queue so it stops when finished.
                clearVideoQueueState()
            }
        }
        music.pauseForVideo()
        showMusicPlayer = false
        recordProgress(force: true)
        activeExternalSaved = false
        activeExternalSaveBusy = false
        activeExternalPlayback = ActiveExternalPlayback(
            token: effectiveToken,
            id: canonicalId,
            title: displayTitle,
            year: year,
            provider: result.provider,
            canSaveToPearTube: result.effectiveCanSave,
            homeRelayConfigured: result.homeRelayConfigured,
            isLocalTorrent: isLocalTorrent
        )

        let rawImdb = CatalogText.matchIMDb(canonicalId)?.imdb ?? RecentWatchLogic.normalizeImdbId(canonicalId)
        let imdb = rawImdb.hasPrefix("tt") ? rawImdb : ""
        let mediaType = (season != nil && episode != nil) ? "series" : "movie"
        let recentId = !imdb.isEmpty ? "imdb:\(imdb)" : "ext:\(canonicalId.isEmpty ? entry.key : canonicalId)"
        let resumeMs: Int64 = {
            if let startPosition, startPosition > 0 {
                return Int64(startPosition)
            }
            return RecentWatchLogic.resumePositionMs(
                items: recentWatches,
                id: recentId,
                imdbId: imdb,
                season: season,
                episode: episode
            )
        }()
        let cached = cachedCatalogItem(forImdbId: imdb)
        let prev = !imdb.isEmpty ? RecentWatchLogic.latestWatchedForImdb(recentWatches, imdbId: imdb) : nil
        let genres = (cached?.genres.isEmpty == false ? cached?.genres : nil) ?? prev?.genres ?? []
        let cleanTitle = RecentWatchLogic.stripEpisodeSuffix(title.isEmpty ? displayTitle : title)
        let subtitle: String = {
            if let season, let episode {
                return String(format: "S%02dE%02d", season, episode)
            }
            if let year { return String(year) }
            return result.provider
        }()
        let recentItem = RecentWatchItem(
            id: recentId,
            kind: "catalog",
            title: cleanTitle.isEmpty ? displayTitle : cleanTitle,
            subtitle: subtitle,
            imdbId: imdb,
            mediaType: mediaType,
            genres: genres,
            entryKey: entry.key,
            externalUrl: "",
            source: result.provider,
            backdropUrl: cached?.backdrop ?? prev?.backdropUrl ?? "",
            thumbnailUrl: cached?.poster ?? prev?.thumbnailUrl ?? "",
            year: year ?? cached?.year ?? prev?.year,
            season: season,
            episode: episode,
            positionMs: resumeMs,
            durationMs: 0,
            watchedAtMs: Int64(Date().timeIntervalSince1970 * 1000)
        )
        activeRecentWatchContext = recentItem
        upsertRecentWatch(recentItem, forcePersist: true)
        if !imdb.isEmpty && genres.isEmpty {
            enrichRecentWatchGenresIfNeeded(imdbId: imdb, mediaType: mediaType)
        }

        let sf2 = soundfontPresent ? storage?.soundfont.path : nil
        player.open(entry, at: Double(resumeMs), soundfont: sf2)
        showSettings = false
        prewarmNextQueuedVideo()
        if shouldHydrateSeriesQueue, let s = season, let e = episode, !queueImdb.isEmpty {
            hydrateSeriesQueueIfNeeded(
                imdbId: queueImdb,
                title: cleanTitle.isEmpty ? displayTitle : cleanTitle,
                year: year ?? cached?.year ?? prev?.year,
                currentSeason: s,
                currentEpisode: e,
                expectedEntryKey: entry.key
            )
        }
        writeEvidence(force: true)
    }
    /// Asks relays the app does not follow for `raw`. Later answers come back with the next minute's updates.
    func searchGlobal(_ raw: String) async {
        let q = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return }
        if globalQuery != q { globalRows = [] }
        globalQuery = q; globalError = nil; globalAskedAt = Date()
        await fetchGlobal()
    }
    private func fetchGlobal() async {
        let q = globalQuery
        globalBusy = true
        defer { if globalQuery == q { globalBusy = false } }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            let rows = try await worker.request("searchGlobal", ["query": q]) as? [[String: Any]] ?? []
            if globalQuery == q { globalRows = rows }
        } catch { if globalQuery == q { globalError = error.localizedDescription } }
    }
    func addSource(_ spec: SourceSpec) async {
        do {
            guard let worker else { return }
            if !running { await start() }
            _ = try await worker.request("addSource", spec.json)
            settings.add(spec); settings.configured = true
            markOnboardingCompleted()
            try saveSettingsToDisk(settings); await refresh()
            if !applyingRemoteAccountSync {
                await syncSourcePut(spec)
            }
        } catch { self.error = error.localizedDescription }
    }
    func removeSource(_ key: String) async {
        if settings.tracker == key {
            var next = settings; next.tracker = ""; await save(next); return
        }
        do {
            _ = try await worker?.request("removeSource", ["key": key])
            settings.sources.removeAll { $0.key == key }; try saveSettingsToDisk(settings); await refresh()
            if !applyingRemoteAccountSync {
                await syncSourceDelete(key)
            }
        } catch { self.error = error.localizedDescription }
    }
    func clearCache(_ key: String? = nil) async {
        do {
            let result = try await worker?.request("clearCache", ["key": key as Any? ?? NSNull()]) as? [String: Any] ?? [:]
            notice = "Cache compacted · \(bytes(result.number("clearedBytes"))) freed"; await refresh()
        } catch { self.error = error.localizedDescription }
    }
    func removeChannelEntry(_ key: String) async {
        do {
            _ = try await worker?.request("remove", ["key": key])
            notice = "Removed from channel"; await refresh()
        } catch { self.error = error.localizedDescription }
    }
    func canDelete(_ entry: MediaEntry) -> Bool {
        status.flag("writable") && !status.string("channel").isEmpty && status.string("channel") == entry.source
    }
    func rotateSubscriberPass() async {
        do {
            let res = try await worker?.request("rotateEpoch", [:]) as? [String: Any] ?? [:]
            notice = "Rotated to epoch \(Int(res.number("epoch")))"; await refresh()
        } catch { self.error = error.localizedDescription }
    }
    func revokeLinkedWriter(_ writerKey: String) async {
        do {
            _ = try await worker?.request("revokeWriter", ["writer": writerKey, "purgeEntries": false])
            notice = "Removed. If someone else has this device, they may still get back in."
            await refresh()
        } catch { self.error = error.localizedDescription }
    }
    func renameLinkedWriter(_ writerKey: String, name: String) async {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        do {
            _ = try await worker?.request("renameWriter", ["writer": writerKey, "name": clean])
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    func refreshVaultStatus() async {
        guard running, let worker else { return }
        if let res = try? await worker.vaultStatus() {
            let nextVault = VaultStatus(res)
            vault = nextVault
            if nextVault.configured && nextVault.locked {
                clearInMemoryPersonalState()
            }
        }
    }

    func enableBiometricVault() async {
        guard !vaultBusy else { return }
        vaultBusy = true
        vaultError = nil
        defer { vaultBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            if !running { await start() }
            guard running else { throw AppFailure("The P2P worker has not started.") }
            // Saving a key replaces the stored one, which a vault that is already there still needs.
            let current = try await worker.vaultStatus()
            guard VaultStatus.mayDropNewKey(current) else {
                vault = VaultStatus(current)
                throw AppFailure("This device already has a vault. Unlock it instead.")
            }
            var vmkData = try VaultKeychain.generateVmkHexData()
            defer { VaultKeychain.zeroize(&vmkData) }
            guard let vmkHex = String(data: vmkData, encoding: .utf8), vmkHex.count == 64 else {
                throw AppFailure("Could not encode generated vault key.")
            }
            try VaultKeychain.saveKey(vmkData)
            do {
                let res = try await worker.vaultSetup([
                    "vmkHex": vmkHex,
                    "slotKind": "keychain",
                    "slotLabel": "\(UIDevice.current.name) (\(VaultKeychain.biometryLabel))"
                ])
                vault = VaultStatus(res.object("status"))
                openLocalSeals(vmkHex: vmkHex, newVault: true)
            } catch {
                let after = try? await worker.vaultStatus()
                if VaultStatus.mayDropNewKey(after) { VaultKeychain.deleteKey() }
                throw error
            }
            settings.mnemonic = ""
            await migrateLocalStateToAccountStoreIfNeeded(newAccount: true)
            notice = "Vault encrypted and protected with \(VaultKeychain.biometryLabel)"
            await refresh()
        } catch {
            vaultError = error.localizedDescription
        }
    }

    func unlockVaultWithBiometrics() async {
        guard !vaultBusy else { return }
        vaultBusy = true
        vaultError = nil
        defer { vaultBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            if !running { await start() }
            guard running else { throw AppFailure("The P2P worker has not started.") }
            var vmkData = try await VaultKeychain.loadKey(prompt: "Unlock your PearTube recovery vault")
            defer { VaultKeychain.zeroize(&vmkData) }
            guard let rawHex = String(data: vmkData, encoding: .utf8) else {
                throw AppFailure("Stored vault key could not be decoded.")
            }
            let vmkHex = rawHex.trimmingCharacters(in: .whitespacesAndNewlines)
            guard vmkHex.count == 64 else {
                throw AppFailure("Stored vault key has an invalid length.")
            }
            let res = try await worker.vaultUnlock(["vmkHex": vmkHex])
            pendingVaultLock = false
            vault = VaultStatus(res.object("status"))
            openLocalSeals(vmkHex: vmkHex)
            let pendingCount = res.objects("pending").count
            await migrateLocalStateToAccountStoreIfNeeded()
            await pullAccountSync()
            if discoverCreators.isEmpty {
                await loadDiscoverCreators()
            }
            await refresh()
            notice = pendingCount > 0 ? "Vault unlocked (\(pendingCount) sealed updates applied)" : "Vault unlocked"
        } catch {
            vaultError = error.localizedDescription
        }
    }

    func lockVaultNow() async {
        guard !vaultBusy else { return }
        vaultBusy = true
        vaultError = nil
        vaultGraceTask?.cancel()
        vaultGraceTask = nil
        pendingVaultLock = false
        defer { vaultBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            guard running else { return }
            recordProgress(force: true)
            let st = try await worker.vaultLock()
            vault = VaultStatus(st)
            if vault.configured && vault.locked {
                applyVaultLockLocally()
            }
            notice = "Vault locked — keys cleared from memory"
            await refresh()
        } catch {
            vaultError = error.localizedDescription
        }
    }

    /// Migrates local plaintext personal state into encrypted `account-store/` once the vault is configured and
    /// unlocked. One run at a time; what a run could not finish, the next start or unlock does.
    private func migrateLocalStateToAccountStoreIfNeeded(newAccount: Bool = false) async {
        while let current = vaultMigration { await current.value }
        if newAccount {
            vaultMigrationCompleted = false
            followsInAccount = false
            networkInAccount = false
        }
        guard running, vault.configured, !vault.locked, !vaultMigrationCompleted else { return }
        let task = Task {
            await migrateLocalStateToAccountStore()
            vaultMigration = nil
        }
        vaultMigration = task
        await task.value
    }

    /// Writes what the account lacks, reads the account back, and only then removes each legacy plaintext file
    /// (`watch-history.json`, `visited-shelves.json`, `music-state.json`) and the lists in `settings.json`, if the
    /// account holds all of it.
    private func migrateLocalStateToAccountStore() async {
        guard let storage, let worker,
              let before = try? await accountRecords(worker), vault.configured, !vault.locked else { return }
        var missing: [(key: String, value: [String: Any])] = []

        let ownChannel = status.string("channel").lowercased()
        let trackerKey = settings.tracker.lowercased()
        let diskSettings = storage.read("settings.json", empty: Settings())
        var follows: [String: SourceSpec] = [:]
        for spec in settings.sources + (diskSettings?.sources ?? []) {
            let key = spec.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard key.count == 64, key != ownChannel, key != trackerKey, follows[key] == nil else { continue }
            follows[key] = spec
        }
        for (key, spec) in follows where !before.covers("source:\(key)") {
            missing.append(("source:\(key)", sourcePayload(key: key, spec, addedAt: Self.unknownTime)))
        }

        var mergedHistory = history
        let diskHistory = storage.read("watch-history.json", empty: [String: WatchProgress]())
        for (k, v) in diskHistory ?? [:] {
            if let existing = mergedHistory[k] {
                if v.updatedAt > existing.updatedAt { mergedHistory[k] = v }
            } else {
                mergedHistory[k] = v
            }
        }
        history = mergedHistory
        func watchKey(_ entryKey: String) -> String {
            "watch:\(entryKey.trimmingCharacters(in: .whitespacesAndNewlines))"
        }
        for (entryKey, progress) in mergedHistory
        where progress.positionMs > 0 && progress.updatedAt > 0
            && !before.covers(watchKey(entryKey), updatedAt: progress.updatedAt) {
            let payload: [String: Any] = [
                "key": entryKey,
                "id": entryKey,
                "positionMs": progress.positionMs,
                "durationMs": progress.durationMs,
                "updatedAt": progress.updatedAt
            ]
            missing.append((watchKey(entryKey), payload))
        }

        var mergedShelves = visitedShelves
        let diskShelves = storage.read("visited-shelves.json", empty: [VisitedShelf]())
        for shelf in diskShelves ?? [] {
            if !mergedShelves.contains(where: { $0.peer.caseInsensitiveCompare(shelf.peer) == .orderedSame }) {
                mergedShelves.append(shelf)
            }
        }
        visitedShelves = mergedShelves
        for shelf in mergedShelves {
            guard shelf.visitedAt > 0, let (key, value) = shelfRecord(shelf),
                  !before.covers(key, updatedAt: shelf.visitedAt) else { continue }
            missing.append((key, value))
        }

        let diskMusic = storage.read("music-state.json", empty: PersistedMusicState())
        // A queue from before a link only fills a gap: any queue that the account has stays.
        let diskMusicTime = diskMusic.map { $0.beforeLink == true ? 0 : $0.updatedAt } ?? 0
        if let diskMusic, !diskMusic.queueKeys.isEmpty, diskMusic.updatedAt > 0,
           !before.covers("music:state", updatedAt: diskMusicTime) {
            missing.append(("music:state", musicPayload(diskMusic)))
        }

        let creators = discoverCreators.compactMap(discoverRecord)
        missing += creators.filter { !before.covers($0.key) }

        // The account's own network settings stay; relays and nodes that only this device knows are added to them.
        let accountNetwork = before.value("prefs:network")
        let local = diskSettings ?? Settings()
        let linked = storage.exists(Self.linkedFile)
        if !linked, !before.namesNetwork(of: local) || (accountNetwork == nil && settings.privateRouting) {
            var network = Settings()
            network.privateRouting = accountNetwork?.flag("privateRouting") ?? settings.privateRouting
            network.relayThrough = accountNetwork?["relayThrough"] as? [String] ?? []
            network.relayThrough += local.relayThrough.filter { !network.relayThrough.contains($0.lowercased()) }
            network.bootstrap = accountNetwork?["bootstrap"] as? [String] ?? []
            network.bootstrap += local.bootstrap.filter { !network.bootstrap.contains($0) }
            missing.append(("prefs:network", networkPayload(network)))
        }

        for record in missing {
            guard running, !vault.locked else { return }
            if let res = try? await worker.accountPut(key: record.key, value: record.value), res.flag("queued") {
                vault.pendingCount = Int(res.number("pendingCount"))
            }
        }
        var after = before
        if !missing.isEmpty {
            guard let readBack = try? await accountRecords(worker) else { return }
            after = readBack
        }

        let historyMoved = diskHistory?.allSatisfy {
            $0.value.positionMs <= 0 || after.covers(watchKey($0.key), updatedAt: $0.value.updatedAt)
        } ?? false
        if historyMoved { storage.remove("watch-history.json") }

        let shelvesMoved = diskShelves?.allSatisfy { shelf in
            shelfRecord(shelf).map { after.covers($0.key, updatedAt: shelf.visitedAt) } ?? true
        } ?? false
        if shelvesMoved { storage.remove("visited-shelves.json") }

        // Not `covers`: a deletion mark in the account is no copy of the queue.
        let accountMusicTime = after.value("music:state")?.number("updatedAt") ?? 0
        let musicMoved = diskMusic.map {
            $0.queueKeys.isEmpty || (accountMusicTime > 0 && accountMusicTime >= $0.updatedAt.rounded(.down))
        } ?? false
        if musicMoved { storage.remove("music-state.json") }

        followsInAccount = diskSettings != nil && follows.keys.allSatisfy { after.covers("source:\($0)") }
        networkInAccount = diskSettings != nil
            && (after.namesNetwork(of: local) || (linked && after.value("prefs:network") != nil))
        settings.mnemonic = ""
        try? saveSettingsToDisk(settings)

        // Furthest positions and recent watches never sync, so the account store has no record for them; they stay
        // on this device, sealed under the vault-derived key.
        sealPlaintextFurthestIfNeeded()
        sealPlaintextRecentsIfNeeded()

        vaultMigrationCompleted = historyMoved && shelvesMoved && musicMoved && followsInAccount && networkInAccount
            && creators.allSatisfy { after.covers($0.key) }
        if !vaultMigrationCompleted {
            NSLog("PearTube: some saved data is not in the account yet. It stays on this device.")
        }
    }

    private func accountRecords(_ worker: Worker) async throws -> AccountRecords {
        guard let state = try await worker.request("accountState") as? [String: Any], state["raw"] is [String: Any] else {
            throw AppFailure("The account did not answer.")
        }
        return AccountRecords(state)
    }

    func vaultSealPending(_ record: [String: Any]) async {
        guard running, let worker else { return }
        if let res = try? await worker.vaultSealPending(record) {
            vault.pendingCount = Int(res.number("pendingCount"))
        }
    }

    // MARK: - Onboarding, Live Account Sync & Device Pairing

    func markOnboardingCompleted() {
        if !onboardingCompleted {
            onboardingCompleted = true
        }
        UserDefaults.standard.set(true, forKey: Self.onboardingDefaultsKey)
    }

    func beginNewChannelOnboarding() async {
        guard !onboardingBusy, !busy else { return }
        onboardingBusy = true
        error = nil
        defer { onboardingBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            try await openWorkerIfClosed(worker)
            onboardingPhrase = try await worker.generateRecoveryPhrase(wordCount: 12)
        } catch {
            self.error = error.localizedDescription
        }
    }

    func cancelNewChannelPhrase() {
        onboardingPhrase = nil
    }

    func confirmNewChannelPhraseAndStart() async {
        guard let draft = onboardingPhrase, !onboardingBusy, !busy else { return }
        onboardingBusy = true
        error = nil
        let masterSeed = Self.deriveMasterSeedHex(from: draft.mnemonic)
        // Show-once guarantee: discard the 12 English words immediately and never persist them.
        onboardingPhrase = nil
        defer { onboardingBusy = false }
        do {
            settings.tracker = ""
            settings.mnemonic = ""
            settings.configured = true
            try saveSettingsToDisk(settings)
            markOnboardingCompleted()
            await start(masterSeed: masterSeed)
            if let worker, running {
                let currentChannel = status.string("channel").lowercased()
                if !draft.channelKey.isEmpty && currentChannel != draft.channelKey.lowercased() {
                    _ = try? await worker.claimDevice(masterSeed: masterSeed, alias: UIDevice.current.name)
                }
            }
            if running && !vault.configured && Self.canUseDeviceAuthentication && !ProcessInfo.processInfo.arguments.contains("-peartube-e2e") {
                await enableBiometricVault()
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func isPairInviteInput(_ raw: String) -> Bool {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = trimmed.lowercased()
        if lower.hasPrefix("peartube://pair/") { return true }
        if lower.hasPrefix("pt-") && trimmed.count >= 16 { return true }
        return false
    }

    func refreshAccountSyncStatus() async {
        guard running, let worker else { return }
        if let st = try? await worker.accountSyncStatus() {
            accountSyncStatus = st
        }
    }

    private func syncAccountPut(key: String, value: Any) async {
        guard running, let worker, !applyingRemoteAccountSync,
              let res = try? await worker.accountPut(key: key, value: value) else { return }
        if res.flag("queued") {
            vault.pendingCount = Int(res.number("pendingCount"))
        }
        // The account holds a newer entry: one sync shows it, also for several answers in a row.
        if res.flag("skipped"), res.string("reason") == "newer", newerEntrySync == nil {
            newerEntrySync = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(200))
                self?.newerEntrySync = nil
                await self?.pullAccountSync()
            }
        }
    }

    private func syncAccountDelete(key: String) async {
        guard running, let worker, !applyingRemoteAccountSync else { return }
        if let res = try? await worker.accountDelete(key: key), res.flag("queued") {
            vault.pendingCount = Int(res.number("pendingCount"))
        }
    }

    private func scheduleWatchProgressSync(key: String, mediaID: String, progress: WatchProgress, immediate: Bool) {
        guard !applyingRemoteAccountSync, !key.isEmpty else { return }
        let payload: [String: Any] = [
            "key": key,
            "id": mediaID,
            "positionMs": progress.positionMs,
            "durationMs": progress.durationMs,
            "updatedAt": progress.updatedAt
        ]
        if immediate {
            watchSyncTasks.removeValue(forKey: key)?.cancel()
            watchSyncLastPush[key] = Date()
            Task { [weak self] in
                await self?.syncAccountPut(key: "watch:\(key)", value: payload)
            }
            return
        }
        let now = Date()
        let elapsed = now.timeIntervalSince(watchSyncLastPush[key] ?? .distantPast)
        if elapsed >= 10 {
            watchSyncTasks.removeValue(forKey: key)?.cancel()
            watchSyncLastPush[key] = now
            Task { [weak self] in
                await self?.syncAccountPut(key: "watch:\(key)", value: payload)
            }
            return
        }
        let remaining = max(0.5, 10 - elapsed)
        watchSyncTasks[key]?.cancel()
        watchSyncTasks[key] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(remaining))
            guard !Task.isCancelled, let self else { return }
            self.watchSyncLastPush[key] = Date()
            self.watchSyncTasks.removeValue(forKey: key)
            await self.syncAccountPut(key: "watch:\(key)", value: payload)
        }
    }

    private func musicPayload(_ state: PersistedMusicState) -> [String: Any] {
        let currentKey: String
        if state.order.indices.contains(state.index) {
            let qi = state.order[state.index]
            currentKey = state.queueKeys.indices.contains(qi) ? state.queueKeys[qi] : ""
        } else {
            currentKey = state.queueKeys.indices.contains(state.index) ? state.queueKeys[state.index] : ""
        }
        return [
            "trackKey": currentKey,
            "queueKeys": state.queueKeys,
            "order": state.order,
            "index": state.index,
            "positionMs": state.positionMs,
            "sourceLabel": state.sourceLabel,
            "shuffle": state.shuffle,
            "repeatMode": state.repeatMode.rawValue,
            "pausedForVideo": state.pausedForVideo,
            "finished": state.finished,
            "updatedAt": state.updatedAt
        ]
    }

    private func scheduleMusicStateSync(_ state: PersistedMusicState) {
        guard !applyingRemoteAccountSync, state.updatedAt > 0 else { return }
        let payload = musicPayload(state)
        let immediate = !music.isPlaying
        let now = Date()
        let elapsed = now.timeIntervalSince(musicSyncLastPush)
        if immediate || elapsed >= 10 {
            musicSyncTask?.cancel()
            musicSyncTask = nil
            musicSyncLastPush = now
            Task { [weak self] in
                await self?.syncAccountPut(key: "music:state", value: payload)
            }
            return
        }
        let remaining = max(0.5, 10 - elapsed)
        musicSyncTask?.cancel()
        musicSyncTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(remaining))
            guard !Task.isCancelled, let self else { return }
            self.musicSyncLastPush = Date()
            self.musicSyncTask = nil
            await self.syncAccountPut(key: "music:state", value: payload)
        }
    }

    private func syncSourcePut(_ spec: SourceSpec) async {
        let key = spec.key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard key.count == 64 else { return }
        await syncAccountPut(key: "source:\(key)", value: sourcePayload(key: key, spec, addedAt: Date().timeIntervalSince1970 * 1000))
    }

    /// The device does not store when a channel was followed. This time fills a gap in the account and loses to any
    /// other entry. The engine reads 0 as "now".
    private static let unknownTime = 1.0

    private func sourcePayload(key: String, _ spec: SourceSpec, addedAt: Double) -> [String: Any] {
        ["key": key, "kind": "channel", "alias": spec.alias, "addedAt": addedAt]
    }

    private func syncSourceDelete(_ key: String) async {
        let clean = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard clean.count == 64 else { return }
        await syncAccountDelete(key: "source:\(clean)")
    }

    private func syncDiscoverCreatorPut(_ creator: DiscoverCreator) async {
        guard let record = discoverRecord(creator) else { return }
        await syncAccountPut(key: record.key, value: record.value)
    }

    private func discoverRecord(_ creator: DiscoverCreator) -> (key: String, value: [String: Any])? {
        let src = creator.source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !src.isEmpty, !creator.id.isEmpty, creator.followedAt > 0 else { return nil }
        let payload: [String: Any] = [
            "source": src,
            "id": creator.id,
            "name": creator.name,
            "url": creator.url,
            "handle": creator.handle,
            "addedAt": creator.followedAt
        ]
        return ("discover:\(src):\(creator.id)", payload)
    }

    private func syncDiscoverCreatorDelete(_ creator: DiscoverCreator) async {
        let src = creator.source.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !src.isEmpty, !creator.id.isEmpty else { return }
        await syncAccountDelete(key: "discover:\(src):\(creator.id)")
    }

    private func syncSoulseekPut(user: String, password: String?, share: Bool) async {
        var payload: [String: Any] = [
            "username": user,
            "sharePublicMusic": share
        ]
        if let password, !password.isEmpty {
            payload["password"] = password
        }
        await syncAccountPut(key: "soulseek:config", value: payload)
    }

    private func syncVisitedShelfPut(_ shelf: VisitedShelf) async {
        guard let record = shelfRecord(shelf) else { return }
        await syncAccountPut(key: record.key, value: record.value)
    }

    private func shelfRecord(_ shelf: VisitedShelf) -> (key: String, value: [String: Any])? {
        let peer = shelf.peer.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !peer.isEmpty else { return nil }
        var payload: [String: Any] = [
            "peer": peer,
            "label": peer,
            "visitedAt": shelf.visitedAt
        ]
        if let tracks = shelf.trackCount { payload["trackCount"] = tracks }
        if let folders = shelf.folderCount { payload["folderCount"] = folders }
        return ("shelf:\(peer.lowercased())", payload)
    }

    private func syncVisitedShelfDelete(_ peer: String) async {
        let clean = peer.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !clean.isEmpty else { return }
        await syncAccountDelete(key: "shelf:\(clean)")
    }

    private func syncNetworkPrefs(_ target: Settings) async {
        await syncAccountPut(key: "prefs:network", value: networkPayload(target))
    }

    private func networkPayload(_ target: Settings) -> [String: Any] {
        ["privateRouting": target.privateRouting, "relayThrough": target.relayThrough, "bootstrap": target.bootstrap]
    }

    private func buildAccountLocalSnapshot() -> [String: Any] {
        var watchDict: [String: [String: Any]] = [:]
        for (entryKey, prog) in history {
            watchDict[entryKey] = [
                "entryKey": entryKey,
                "key": entryKey,
                "positionMs": prog.positionMs,
                "durationMs": prog.durationMs,
                "updatedAt": prog.updatedAt
            ]
        }
        let creatorsArray: [[String: Any]] = discoverCreators.map { creator in
            [
                "source": creator.source,
                "id": creator.id,
                "url": creator.url,
                "name": creator.name,
                "handle": creator.handle
            ]
        }
        let shelvesArray: [[String: Any]] = visitedShelves.map { shelf in
            var dict: [String: Any] = [
                "peer": shelf.peer,
                "label": shelf.peer,
                "visitedAt": shelf.visitedAt
            ]
            if let tracks = shelf.trackCount { dict["trackCount"] = tracks }
            if let folders = shelf.folderCount { dict["folderCount"] = folders }
            return dict
        }
        return [
            "ownChannel": status.string("channel").lowercased(),
            "trackerKey": settings.tracker.lowercased(),
            "sources": settings.sources.map(\.json),
            "watchHistory": watchDict,
            "musicState": ["updatedAt": music.updatedAt],
            "musicUpdatedAt": music.updatedAt,
            "musicPlaying": music.isPlaying,
            "discoverCreators": creatorsArray,
            "appliedAccessKeyIds": Array(appliedAccessKeyIDs),
            "soulseek": [
                "username": soulseekSettings.user,
                "passwordSet": soulseekSettings.passwordSet,
                "sharePublicMusic": soulseekSettings.share
            ],
            "visitedShelves": shelvesArray,
            "networkPrefs": [
                "privateRouting": settings.privateRouting,
                "relayThrough": settings.relayThrough,
                "bootstrap": settings.bootstrap
            ]
        ]
    }

    func pullAccountSync() async {
        guard running, let worker else { return }
        if let st = try? await worker.accountSyncStatus() {
            accountSyncStatus = st
        }
        guard !(vault.configured && vault.locked) else { return }
        if discoverCreators.isEmpty, let api = loopback, let loaded = try? await api.listDiscoverCreators() {
            discoverCreators = loaded
        }
        let snapshot = buildAccountLocalSnapshot()
        guard let rawPlan = try? await worker.accountMergePlan(localSnapshot: snapshot) else { return }
        let plan = AccountMergePlan(rawPlan)

        applyingRemoteAccountSync = true
        defer { applyingRemoteAccountSync = false }

        // 1. Followed channels (sources)
        var settingsChanged = false
        for spec in plan.sources.add {
            settings.add(spec)
            settings.configured = true
            settingsChanged = true
            _ = try? await worker.request("addSource", spec.json)
        }
        for upd in plan.sources.updateAlias {
            if let idx = settings.sources.firstIndex(where: { $0.key.lowercased() == upd.key.lowercased() }),
               settings.sources[idx].alias != upd.alias {
                settings.sources[idx].alias = upd.alias
                settingsChanged = true
            }
        }
        for key in plan.sources.remove {
            let clean = key.lowercased()
            if settings.sources.contains(where: { $0.key.lowercased() == clean }) {
                settings.sources.removeAll { $0.key.lowercased() == clean }
                settingsChanged = true
                _ = try? await worker.request("removeSource", ["key": clean])
            }
        }
        if settingsChanged {
            markOnboardingCompleted()
            try? saveSettingsToDisk(settings)
        }

        // 2. Watch history (keyed by entryKey, ms timestamps)
        var historyChanged = false
        for item in plan.watchHistory.put {
            history[item.entryKey] = item.progress
            historyChanged = true
        }
        for entryKey in plan.watchHistory.remove {
            if history.removeValue(forKey: entryKey) != nil {
                historyChanged = true
            }
        }
        if historyChanged && !vault.configured {
            try? storage?.save(history, name: "watch-history.json")
        }

        // 3. Music state (all 11 canonical fields when non-null)
        if let ms = plan.musicState.apply {
            let persisted = ms.toPersistedMusicState()
            if !vault.configured {
                try? storage?.save(persisted, name: "music-state.json")
            }
            music.applySyncedState(ms, catalog: catalog)
        }

        // 4. Visited Soulseek shelves
        if plan.visitedShelves.changed {
            visitedShelves = plan.visitedShelves.list
            if !vault.configured {
                try? storage?.save(visitedShelves, name: "visited-shelves.json")
            }
        }

        // 4b. Merge synced album cover URLs
        if !plan.albumArt.isEmpty {
            for (rawKey, rawArt) in plan.albumArt {
                let url = rawArt.string("url").trimmingCharacters(in: .whitespacesAndNewlines)
                guard url.lowercased().hasPrefix("https://") else { continue }
                syncedAlbumArt[rawKey] = url
            }
        }

        // 5. Discover creators via loopback API
        if (!plan.discoverCreators.follow.isEmpty || !plan.discoverCreators.remove.isEmpty), let api = loopback {
            var creatorsChanged = false
            for item in plan.discoverCreators.follow {
                guard !item.url.isEmpty else { continue }
                if let res = try? await api.followDiscoverCreator(url: item.url, name: item.name.isEmpty ? nil : item.name) {
                    discoverCreators = res.creators
                    creatorsChanged = true
                }
            }
            for item in plan.discoverCreators.remove {
                guard !item.id.isEmpty else { continue }
                if let res = try? await api.unfollowDiscoverCreator(id: item.id) {
                    discoverCreators = res.creators
                    if discoverCreatorFilter == item.id {
                        discoverCreatorFilter = ""
                    }
                    creatorsChanged = true
                }
            }
            if creatorsChanged || discoverCreators.isEmpty {
                await loadDiscoverCreators()
            }
        }

        // 6. Soulseek config
        if let slsk = plan.soulseek.apply, let api = loopback {
            let user = slsk.username.trimmingCharacters(in: .whitespacesAndNewlines)
            let pass = slsk.password?.isEmpty == false ? slsk.password : nil
            let sig = "\(user)|\(pass != nil ? "1" : "0")|\(slsk.sharePublicMusic)|\(Int64(slsk.updatedAt))"
            if !user.isEmpty && sig != lastAppliedSoulseekSignature {
                if let updated = try? await api.updateSoulseekSettings(user: user, password: pass, share: slsk.sharePublicMusic) {
                    lastAppliedSoulseekSignature = sig
                    soulseekSettings = updated
                }
            }
        }

        // 7. Subscriber access passes (use canonical passUri from Core)
        for item in plan.accessKeys.add {
            guard !item.id.isEmpty, !item.passUri.isEmpty else { continue }
            guard !appliedAccessKeyIDs.contains(item.id) else { continue }
            do {
                _ = try await worker.openUri(item.passUri)
                appliedAccessKeyIDs.insert(item.id)
            } catch {
                // Retry on a later sync if opening the access pass failed.
            }
        }
        for id in plan.accessKeys.remove {
            appliedAccessKeyIDs.remove(id)
        }

        // 8. Network preferences (keep lanDiscovery and cacheMaxGb strictly hardware-local)
        if let np = plan.networkPrefs.apply {
            let sig = "\(np.privateRouting)|\(np.relayThrough.joined(separator: ","))|\(np.bootstrap.joined(separator: ","))"
            if sig != lastAppliedNetworkSignature {
                lastAppliedNetworkSignature = sig
                settings.privateRouting = np.privateRouting
                settings.relayThrough = np.relayThrough
                settings.bootstrap = np.bootstrap
                try? saveSettingsToDisk(settings)
            }
        }
    }

    func refreshPairStatus() async {
        guard running, let worker else { return }
        if let st = try? await worker.pairStatus() {
            pairStatus = st
        }
    }

    func startAddDevice() async {
        guard !pairBusy else { return }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            if !running { await start() }
            guard running else { throw AppFailure("The P2P worker has not started.") }
            if vault.configured && vault.locked {
                await unlockVaultWithBiometrics()
                if vault.locked {
                    throw AppFailure("Unlock your vault before adding a device.")
                }
            }
            pairStatus = try await worker.pairStart(deviceName: UIDevice.current.name, ttlMs: 300_000)
        } catch {
            pairError = error.localizedDescription
        }
    }

    func cancelAddDevice() async {
        guard running, let worker else {
            pairStatus = PairStatus()
            return
        }
        if let st = try? await worker.pairCancel() {
            pairStatus = st
        } else {
            pairStatus = PairStatus()
        }
    }

    @discardableResult
    func approvePairing(requestId: String) async -> Bool {
        guard !pairBusy else { return false }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            let res = try await worker.pairApprove(requestId: requestId)
            let device = res.string("deviceName").isEmpty ? "Device" : res.string("deviceName")
            await refreshPairStatus()
            await refresh()
            notice = "\(device) approved and linked"
            return true
        } catch {
            pairError = error.localizedDescription
            return false
        }
    }

    func denyPairing(requestId: String) async {
        guard !pairBusy else { return }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            _ = try await worker.pairDeny(requestId: requestId)
            await refreshPairStatus()
            notice = "Pairing request denied"
        } catch {
            pairError = error.localizedDescription
        }
    }

    private func localPublishedEntries() -> [MediaEntry] {
        let localChannel = status.string("channel")
        guard !localChannel.isEmpty, status.flag("writable") else { return [] }
        return entries.filter { $0.source == localChannel }
    }

    @discardableResult
    func joinDeviceWithInvite(_ uriOrCode: String) async -> Bool {
        let trimmed = uriOrCode.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            pairError = "Enter a pairing code or scan a QR code."
            return false
        }
        guard !pairBusy else { return false }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
            if !running { await start() }
            guard running else { throw AppFailure("The P2P worker has not started.") }
            if vault.configured && vault.locked { throw Self.unlockBeforeLink }
            let localPublished = localPublishedEntries()
            let currentChannel = status.string("channel")
            let ask = await hasDataBeforeLink()
            let result = try await worker.pairJoin(
                uriOrCode: trimmed,
                deviceName: UIDevice.current.name,
                applyNow: !ask
            )
            guard result.paired, result.hasCredential else {
                throw AppFailure("Pairing did not return an account recovery payload.")
            }
            if ask && (result.channelKey.isEmpty || result.channelKey != currentChannel) {
                pendingLocalMigration = PendingLocalMigration(
                    masterSeed: result.masterSeed,
                    mnemonic: result.mnemonic,
                    channelKey: result.channelKey,
                    accountKey: result.accountKey,
                    inviterName: result.inviterName,
                    localItemCount: localPublished.count,
                    previousChannelKey: currentChannel
                )
                return true
            }
            try await applyLinkedAccount(
                masterSeed: result.masterSeed,
                mnemonic: result.mnemonic,
                channelKey: result.channelKey,
                accountKey: result.accountKey,
                inviterName: result.inviterName,
                importLocal: true,
                previousChannelKey: ""
            )
            return true
        } catch {
            pairError = error.localizedDescription
            return false
        }
    }

    @discardableResult
    func linkWithRecoveryPhrase(_ rawPhrase: String) async -> Bool {
        let phrase = rawPhrase.trimmingCharacters(in: .whitespacesAndNewlines)
        let wordCount = phrase.split(whereSeparator: \.isWhitespace).count
        guard wordCount == 12 || wordCount == 24 else {
            pairError = "Enter a valid 12- or 24-word recovery phrase."
            return false
        }
        guard !pairBusy else { return false }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            if let worker { try await openWorkerIfClosed(worker) }
            var raw = settings.json
            raw["mnemonic"] = phrase
            let normalized = try await normalizeSettings(raw, requireChannel: false)
            let derivedSeed = Self.deriveMasterSeedHex(from: normalized.mnemonic)
            // Only the running engine knows which creators this device follows.
            if !running, onboardingCompleted { await start() }
            if vault.configured && vault.locked { throw Self.unlockBeforeLink }
            let localPublished = running ? localPublishedEntries() : []
            let currentChannel = status.string("channel")
            if await hasDataBeforeLink() {
                pendingLocalMigration = PendingLocalMigration(
                    masterSeed: derivedSeed,
                    mnemonic: normalized.mnemonic,
                    channelKey: "",
                    accountKey: "",
                    inviterName: "Recovery Phrase",
                    localItemCount: localPublished.count,
                    previousChannelKey: currentChannel
                )
                return true
            }
            try await applyLinkedAccount(
                masterSeed: derivedSeed,
                mnemonic: normalized.mnemonic,
                channelKey: "",
                accountKey: "",
                inviterName: "Recovery Phrase",
                importLocal: true,
                previousChannelKey: ""
            )
            return true
        } catch {
            pairError = error.localizedDescription
            return false
        }
    }

    private static let unlockBeforeLink = AppFailure("Unlock PearTube first, then link again.")
    static var thisDevice: String { UIDevice.current.userInterfaceIdiom == .pad ? "this device" : "this iPhone" }

    /// The channels this device follows, without its own.
    private func followsBeforeLink() -> [SourceSpec] {
        let own = [status.string("channel").lowercased(), settings.tracker.lowercased()]
        let onDisk = storage?.read("settings.json", empty: Settings())?.sources ?? []
        var follows: [SourceSpec] = []
        for spec in settings.sources + onDisk
        where !own.contains(spec.key.lowercased()) && !follows.contains(where: { $0.key == spec.key }) {
            follows.append(spec)
        }
        return follows
    }

    /// True if a link has to ask the person first. What does not read counts as data.
    private func hasDataBeforeLink() async -> Bool {
        guard let storage else { return true }
        if !localPublishedEntries().isEmpty || !followsBeforeLink().isEmpty { return true }
        if !history.isEmpty || storage.read("watch-history.json", empty: [String: WatchProgress]())?.isEmpty != true { return true }
        if !visitedShelves.isEmpty || storage.read("visited-shelves.json", empty: [VisitedShelf]())?.isEmpty != true { return true }
        if !music.savedState.queueKeys.isEmpty
            || storage.read("music-state.json", empty: PersistedMusicState())?.queueKeys.isEmpty != true { return true }
        if !discoverCreators.isEmpty { return true }
        guard running, let api = loopback else { return onboardingCompleted }
        return (try? await api.listDiscoverCreators())?.isEmpty != true
    }

    /// The person did not want to add this data to the linked account. It leaves the app's lists, so that no later
    /// pass can send it, but only after a copy of it reads back from disk.
    private func setAsideDataBeforeLink(queue: PersistedMusicState) async throws {
        guard let storage, running, let api = loopback else {
            throw AppFailure("The app cannot read all data on this device now. Restart PearTube and try again.")
        }
        var creators = discoverCreators
        for creator in try await api.listDiscoverCreators() where !creators.contains(where: { $0.id == creator.id }) {
            creators.append(creator)
        }
        let kept = DataBeforeLink(
            fromLinkedAccount: storage.exists(Self.linkedFile), sources: followsBeforeLink(), history: history,
            creators: creators, shelves: visitedShelves, queue: queue
        )
        let name = "\(DataBeforeLink.filePrefix)\(UUID().uuidString)"
        if kept.summary.isEmpty {
            // Only published items, and those stay in the library of the old channel.
        } else if vault.configured {
            guard let key = furthestSealKey else { throw Self.unlockBeforeLink }
            try storage.writeChecked(SealedFurthest.seal(kept, key: key), name: "\(name).sealed")
        } else {
            try storage.writeChecked(JSONEncoder().encode(kept), name: "\(name).json")
        }
        filesBeforeLink = storage.filesBeforeLink(key: furthestSealKey)
        for creator in creators { _ = try await api.unfollowDiscoverCreator(id: creator.id) }
        for file in ["watch-history.json", "visited-shelves.json", "music-state.json"] where storage.exists(file) {
            storage.setAside(file)
            guard !storage.exists(file) else { throw AppFailure("A file on this device could not be kept apart.") }
        }
        history = [:]
        visitedShelves = []
        discoverCreators = []
        followsInAccount = true
    }

    /// The person now adds what stayed on this device at a link. A file goes only once the account holds all of it.
    func addDataBeforeLink(_ file: FileBeforeLink) async {
        guard !pairBusy, let storage else { return }
        pairBusy = true
        defer { pairBusy = false }
        guard let data = storage.readBeforeLink(file.id, key: furthestSealKey),
              let left = await addToAccount(data, linkedChannelKey: status.string("channel")) else {
            await pullAccountSync()
            notice = "Not all of it is in your account yet. It also stays on \(Self.thisDevice). Try again later."
            return
        }
        if left.summary.isEmpty, !data.summary.isEmpty {
            storage.remove(file.id)
            notice = "Added to your account"
        } else {
            storage.setAside(file.id)
            let result = left.summary == data.summary ? "Nothing to add" : "Added, except: \(left.summary)"
            notice = "\(result). The old copy stays in a file on \(Self.thisDevice)."
        }
        filesBeforeLink = storage.filesBeforeLink(key: furthestSealKey)
        await pullAccountSync()
    }

    func resolveLocalMigration(importLocal: Bool) async {
        guard let migration = pendingLocalMigration else { return }
        pendingLocalMigration = nil
        // It can lock while the question is open.
        if vault.configured, vault.locked || (!importLocal && furthestSealKey == nil) {
            error = Self.unlockBeforeLink.localizedDescription
            return
        }
        pairBusy = true
        pairError = nil
        defer { pairBusy = false }
        do {
            try await applyLinkedAccount(
                masterSeed: migration.masterSeed,
                mnemonic: migration.mnemonic,
                channelKey: migration.channelKey,
                accountKey: migration.accountKey,
                inviterName: migration.inviterName,
                importLocal: importLocal,
                previousChannelKey: migration.previousChannelKey
            )
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func applyLinkedAccount(
        masterSeed: String,
        mnemonic: String = "",
        channelKey: String,
        accountKey: String,
        inviterName: String,
        importLocal: Bool,
        previousChannelKey: String
    ) async throws {
        let cleanSeed = masterSeed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let resolvedSeed = !cleanSeed.isEmpty ? cleanSeed : (mnemonic.isEmpty ? "" : Self.deriveMasterSeedHex(from: mnemonic))
        guard resolvedSeed.count == 64 else {
            throw AppFailure("Account linking requires a valid recovery seed.")
        }

        // What plays now is part of the data from before the link. No write that still waits may reach the new account.
        let wasApplying = applyingRemoteAccountSync
        applyingRemoteAccountSync = true
        recordProgress(force: true)
        clearVideoQueueState()
        clearActiveExternalPlayback()
        player.close()
        applyingRemoteAccountSync = wasApplying
        watchSyncTasks.values.forEach { $0.cancel() }
        watchSyncTasks = [:]
        musicSyncTask?.cancel()
        musicSyncTask = nil
        let savedMusic = music.park()
        if !importLocal { try await setAsideDataBeforeLink(queue: savedMusic) }

        // Snapshot local state before switching channels so we can migrate it into Account Sync if requested.
        let saved = DataBeforeLink(
            sources: settings.sources, history: history, creators: discoverCreators, shelves: visitedShelves, queue: savedMusic
        )

        var next = settings
        next.tracker = channelKey
        next.mnemonic = ""
        next.configured = true
        if !importLocal { next.sources = [] }
        networkInAccount = false
        try storage?.save(true, name: Self.linkedFile)
        if importLocal, var queue = storage?.read("music-state.json", empty: PersistedMusicState()), !queue.queueKeys.isEmpty {
            queue.beforeLink = true
            try storage?.save(queue, name: "music-state.json")
        }
        try saveSettingsToDisk(next)
        // Without a time, any queue of the linked account is newer than this one.
        var queue = importLocal ? savedMusic : PersistedMusicState()
        queue.updatedAt = 0
        music.loadPersisted(queue)
        settings = next
        entries = []
        status = [:]
        downBpsHistory = []
        upBpsHistory = []
        sourceFilter = ""
        markOnboardingCompleted()

        var resolvedChannelKey = channelKey
        if !resolvedChannelKey.isEmpty {
            await start(masterSeed: resolvedSeed)
        } else if !mnemonic.isEmpty {
            // Disaster recovery from 12/24-word phrase: open transiently with join semantics
            // (never persisting `mnemonic` to `settings.json`) to resolve the deterministic channel key,
            // then reopen cleanly in the canonical `node/` store with `masterSeed` only.
            await start(masterSeed: resolvedSeed, transientMnemonic: mnemonic)
            resolvedChannelKey = status.string("channel")
            if !resolvedChannelKey.isEmpty {
                settings.tracker = resolvedChannelKey
                settings.mnemonic = ""
                try saveSettingsToDisk(settings)
                await start(masterSeed: resolvedSeed)
            }
        } else {
            await start(masterSeed: resolvedSeed)
            resolvedChannelKey = status.string("channel")
        }

        if let worker, running {
            _ = try? await worker.claimDevice(masterSeed: resolvedSeed, alias: UIDevice.current.name)
            if importLocal {
                _ = try? await worker.migrateLocalLibrary()
            }
        }

        // If hardware Keychain protection was already active on this device and the reopened
        // storage directory does not already hold an unlocked vault, seal the linked seed now.
        if let worker, running, let liveVault = try? await worker.vaultStatus() {
            vault = VaultStatus(liveVault)
        }
        if vault.configured && vault.locked {
            // Leave locked so the user unlocks with biometrics before changing vault.enc.
        } else if !vault.configured && Self.canUseDeviceAuthentication && !ProcessInfo.processInfo.arguments.contains("-peartube-e2e") {
            await enableBiometricVault()
        }

        await pullAccountSync()

        if importLocal {
            await addToAccount(saved, previousChannelKey: previousChannelKey, linkedChannelKey: resolvedChannelKey)
        }

        if vault.configured && !vault.locked {
            await migrateLocalStateToAccountStoreIfNeeded(newAccount: true)
        }

        await refresh()
        await refreshAccountSyncStatus()
        let label = inviterName.isEmpty ? "your account" : inviterName
        notice = "Linked with \(label)"
    }

    /// Sends what this device had before a link, each entry with its own time: a newer entry of the account wins, also
    /// when it arrives later. Entries without a time stay here, and so do Soulseek and network settings.
    /// Returns what the account does not hold: entries it removed, or that cannot be sent. Nil while it can still get more.
    @discardableResult
    private func addToAccount(
        _ data: DataBeforeLink, previousChannelKey: String = "", linkedChannelKey: String
    ) async -> DataBeforeLink? {
        guard running, let worker else { return nil }
        let readable = !(vault.configured && vault.locked)
        let before = readable ? try? await accountRecords(worker) : nil
        var entries: [(key: String, value: [String: Any], time: Double)] = []
        func clean(_ key: String) -> String { key.trimmingCharacters(in: .whitespacesAndNewlines) }
        for spec in data.sources {
            let key = clean(spec.key).lowercased()
            guard key.count == 64, key != linkedChannelKey.lowercased(), key != previousChannelKey.lowercased() else { continue }
            entries.append(("source:\(key)", sourcePayload(key: key, spec, addedAt: Self.unknownTime), 0))
        }
        for (entryKey, progress) in data.history where progress.positionMs > 0 && progress.updatedAt > 0 {
            let payload: [String: Any] = [
                "key": entryKey,
                "id": entryKey,
                "positionMs": progress.positionMs,
                "durationMs": progress.durationMs,
                "updatedAt": progress.updatedAt
            ]
            entries.append(("watch:\(clean(entryKey))", payload, progress.updatedAt))
        }
        // Only an account that is open and has no queue gets this one.
        if before != nil, !data.queue.queueKeys.isEmpty, data.queue.updatedAt > 0 {
            entries.append(("music:state", musicPayload(data.queue), 0))
        }
        let creators = data.creators.compactMap(discoverRecord)
        for creator in creators { entries.append((creator.key, creator.value, 0)) }
        for shelf in data.shelves where shelf.visitedAt > 0 {
            guard let record = shelfRecord(shelf) else { continue }
            entries.append((record.key, record.value, shelf.visitedAt))
        }
        for entry in entries where before?.covers(entry.key, updatedAt: entry.time) != true {
            await syncAccountPut(key: entry.key, value: entry.value)
        }
        guard before != nil, let after = try? await accountRecords(worker),
              entries.allSatisfy({ after.covers($0.key, updatedAt: $0.time) }) else { return nil }
        // Not `covers` alone: a deletion mark in the account is no copy.
        func holds(_ key: String, since time: Double) -> Bool {
            time > 0 && after.value(key) != nil && after.covers(key, updatedAt: time)
        }
        var left = data
        left.sources.removeAll { after.value("source:\(clean($0.key).lowercased())") != nil }
        left.history = left.history.filter { !holds("watch:\(clean($0.key))", since: $0.value.updatedAt) }
        left.creators.removeAll { discoverRecord($0).map { after.value($0.key) != nil } ?? false }
        left.shelves.removeAll { shelf in
            shelfRecord(shelf).map { holds($0.key, since: shelf.visitedAt) } ?? false
        }
        if holds("music:state", since: left.queue.updatedAt) { left.queue = PersistedMusicState() }
        return left
    }

    private var castStorage: String { storage?.privateFiles.appendingPathComponent("cast", isDirectory: true).path ?? "" }
    private func castRequest(_ method: String, _ params: [String: Any] = [:]) async throws -> [String: Any] {
        guard let worker else { throw AppFailure("The embedded worker is unavailable.") }
        let result = try await worker.request(method, params) as? [String: Any] ?? [:]
        cast = result; reconcileBackground(); writeEvidence(force: true)
        return result
    }
    func refreshCast() async {
        do { _ = try await castRequest("castStatus") } catch { self.error = error.localizedDescription }
    }
    private static let musicCastPrefixes = ["music:", "audio:", "album:", "mb:", "discogs:", "track:", "ytmusic:", "soundcloud:"]

    private static func isAudioCastEntry(_ entry: MediaEntry) -> Bool {
        if entry.music != nil { return true }
        let idLower = entry.mediaID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if musicCastPrefixes.contains(where: { idLower.hasPrefix($0) }) { return true }
        let path = (entry.title + " " + entry.streamURL).lowercased()
        return [".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".alac", ".aiff"].contains { path.contains($0) }
    }

    private static func musicCastId(rawId: String, key: String) -> String {
        let clean = rawId.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = clean.lowercased()
        if !clean.isEmpty && musicCastPrefixes.contains(where: { lower.hasPrefix($0) }) {
            return String(clean.prefix(128))
        }
        let fallback = clean.isEmpty ? (key.isEmpty ? "track" : key) : clean
        return String("music:\(fallback)".prefix(128))
    }

    private static func musicCastTitle(title: String, artist: String) -> String {
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = cleanTitle.isEmpty ? "Music" : cleanTitle
        let cleanArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanArtist.isEmpty || base.localizedCaseInsensitiveContains(cleanArtist) {
            return String(base.prefix(80))
        }
        return String("\(base) — \(cleanArtist)".prefix(80))
    }

    func chooseCast(_ entry: MediaEntry? = nil) {
        worker?.refreshDiscovery()
        if let entry {
            pendingCast = entry
            pendingCastPosition = player.entry?.key == entry.key ? player.state.positionMs : resumePosition(entry)
        } else if let videoEntry = player.entry {
            pendingCast = videoEntry
            pendingCastPosition = player.state.positionMs
        } else if music.isPlaying, let track = music.currentTrack {
            pendingCast = musicCastEntry(for: track)
            pendingCastPosition = music.positionMs
        } else {
            pendingCast = nil
            pendingCastPosition = 0
        }
        showCast = true
        lanTvCast.startDiscovery()
        Task { await refreshCast() }
    }

    func chooseCastMusic(_ track: TrackRow? = nil, presentFromRoot: Bool = true) {
        worker?.refreshDiscovery()
        let activeTrack = track ?? music.currentTrack
        if let activeTrack {
            pendingCast = musicCastEntry(for: activeTrack)
            pendingCastPosition = (track == nil || track?.entry.key == music.currentTrack?.entry.key) ? music.positionMs : 0
        } else {
            pendingCast = nil
            pendingCastPosition = 0
        }
        if presentFromRoot {
            showCast = true
        }
        lanTvCast.startDiscovery()
        Task { await refreshCast() }
    }

    private func musicCastEntry(for track: TrackRow) -> MediaEntry {
        var entry = track.entry
        entry.mediaID = Self.musicCastId(rawId: entry.mediaID, key: entry.key)
        entry.title = Self.musicCastTitle(title: track.title, artist: track.artist)
        if entry.music == nil {
            entry.music = MusicMeta(title: track.title, artist: track.artist)
        }
        return entry
    }

    func castToLanTv(_ device: LanTvCastDevice) async {
        let target: MediaEntry? = pendingCast
            ?? player.entry
            ?? (music.currentTrack.map { musicCastEntry(for: $0) })
        guard let target, lanTvStarting == nil else { return }
        let isAudio = Self.isAudioCastEntry(target)
        let posMs = pendingCast != nil ? pendingCastPosition : (isAudio ? music.positionMs : player.state.positionMs)
        lanTvStarting = device
        defer { lanTvStarting = nil }
        if let problem = await startOnLanTv(device, target, isAudio: isAudio, position: posMs) { self.error = problem }
    }

    /// Sends `target` to `device` and waits until it really plays there; only then does the player on this phone
    /// close. Returns what went wrong, in words for the user, or nil.
    private func startOnLanTv(_ device: LanTvCastDevice, _ target: MediaEntry, isAudio: Bool, position: Double) async -> String? {
        // Read now, not from the last poll: the TV app may have been updated or replaced since.
        guard let before = await lanTvCast.readState(device) else { return "Can’t reach \(device.name)." }
        let title = lanTvTitle(target, isAudio: isAudio, position: position)
        if let problem = LanTvLoad.problem(before, title, isPrivate: LanTvLoad.isPrivate(target)) { return problem }
        if !title.watchLink.isEmpty, target.local || target.cachedBytes > 0, let worker {
            // This phone holds the title: with its file open here, the TV can fetch it from this phone.
            Task {
                do { _ = try await worker.request("warm", ["key": target.key]) } catch {
                    print("Cast could not open the title here: \(error.localizedDescription)")
                }
            }
        }
        let (queue, queueIndex) = lanTvQueue(around: title, isAudio: isAudio)
        let loadId = UUID().uuidString
        do {
            try await lanTvCast.load(device: device, title: title, loadId: loadId, queue: queue, queueIndex: queueIndex)
        } catch { return error.localizedDescription }
        var watch = LanTvStartWatch(loadId: loadId)
        let deadline = Date().addingTimeInterval(lanTvStartTimeout)
        while Date() < deadline {
            // A cancelled wait returns at once, so it must end here too.
            do { try await Task.sleep(nanoseconds: 700_000_000) } catch { break }
            guard let state = await lanTvCast.readState(device) else { continue }
            switch watch.read(state) {
            case .waiting: continue
            case .failed(let reason):
                let detail = reason.trimmingCharacters(in: CharacterSet(charactersIn: ". "))
                return "\(device.name) can’t play this." + (detail.isEmpty ? "" : " \(detail).") + LanTvLoad.pairHint(device, title)
            case .playing:
                lanTvPlays(LanTvOrigin(deviceId: device.id, loadId: loadId, entry: target, isAudio: isAudio), state)
                return nil
            }
        }
        // Still open there: it must not start later, with nobody waiting for it.
        await lanTvCast.stop(device)
        return "\(device.name) did not start playing in time." + LanTvLoad.pairHint(device, title)
    }

    private func lanTvPlays(_ origin: LanTvOrigin, _ state: LanTvCastSession) {
        // This phone may have played on while the TV opened the title; the TV takes over from where it is now.
        var here: Double?
        if origin.isAudio {
            if music.isPlaying, music.currentTrack?.entry.key == origin.entry.key { here = music.positionMs }
            music.pause()
        } else if player.entry != nil {
            if player.entry?.key == origin.entry.key { here = player.state.positionMs }
            recordProgress(force: true)
            player.close(deactivateAudioSession: !music.isPlaying)
        }
        lanTvCast.show(state)
        lanTvOrigin = origin
        pendingCast = nil
        showCast = false
        castDismissCounter += 1
        notice = "Playing on \(state.device.name)"
        if let here, here - state.positionMs > 3_000 {
            Task { await controlLanTv("seek", positionMs: here) }
        }
    }

    private func lanTvTitle(_ target: MediaEntry, isAudio: Bool, position: Double) -> LanTvTitle {
        let link = LanTvLoad.watchLink(target)
        let stream = target.streamURL.trimmingCharacters(in: .whitespacesAndNewlines)
        let track = music.currentTrack.flatMap { $0.entry.key == target.key ? $0 : nil }
        return LanTvTitle(
            title: target.music?.title ?? target.title,
            streamUrl: link.isEmpty && LanTvLoad.isReachable(stream) ? stream : "",
            watchLink: link,
            artist: target.music?.artist ?? "",
            album: track?.albumTitle ?? "",
            artUrl: track?.artURL ?? "",
            entryKey: target.key,
            entryId: isAudio ? Self.musicCastId(rawId: target.mediaID, key: target.key) : target.mediaID,
            mediaKind: isAudio ? "music" : "video",
            startPositionMs: position
        )
    }

    /// The library tracks of this phone's queue around the track that `title` is, and its place among them. Tracks
    /// from the internet stay out: this phone finds their address at play time, and it is not there to do so.
    private func lanTvQueue(around title: LanTvTitle, isAudio: Bool) -> ([LanTvTitle], Int) {
        guard isAudio, !title.watchLink.isEmpty, music.currentTrack?.entry.key == title.entryKey else { return ([], 0) }
        var titles: [LanTvTitle] = []
        var place = 0
        for (i, slot) in music.order.enumerated() where music.queue.indices.contains(slot) {
            if i == music.index {
                place = titles.count
                titles.append(title)
                continue
            }
            let track = music.queue[slot]
            let entry = entries.first { $0.key == track.entry.key } ?? track.entry
            let link = LanTvLoad.watchLink(entry)
            if link.isEmpty || LanTvLoad.isPrivate(entry) { continue }
            titles.append(LanTvTitle(
                title: track.title, watchLink: link, artist: track.artist, album: track.albumTitle, artUrl: track.artURL,
                entryKey: entry.key, entryId: Self.musicCastId(rawId: entry.mediaID, key: entry.key), mediaKind: "music"
            ))
        }
        return (titles, place)
    }

    /// Before a stop: this phone's place in the title, or in the music queue, moves to where the TV is.
    private func keepLanTvPosition() {
        guard let origin = lanTvOrigin, let session = lanTvCast.session, origin.plays(in: session) else { return }
        lanTvOrigin = nil
        guard session.positionMs > 0 else { return }
        if origin.isAudio {
            guard !music.isPlaying else { return }
            let key = session.entryKey.isEmpty ? origin.entry.key : session.entryKey
            if music.currentTrack?.entry.key == key {
                music.seek(session.positionMs)
            } else if let place = music.order.firstIndex(where: { music.queue.indices.contains($0) && music.queue[$0].entry.key == key }) {
                music.place(atOrderIndex: place, ms: session.positionMs)
            }
            return
        }
        let progress = WatchProgress(
            positionMs: session.positionMs, durationMs: session.durationMs, updatedAt: Date().timeIntervalSince1970 * 1000
        )
        history[origin.entry.key] = progress
        scheduleWatchProgressSync(key: origin.entry.key, mediaID: origin.entry.mediaID, progress: progress, immediate: true)
        guard !vault.configured else { return }
        do { try storage?.save(history, name: "watch-history.json") } catch { self.error = error.localizedDescription }
    }

    /// Stops the cast that this phone started on the connected TV and plays on here from the TV's position.
    func returnLanTvToPhone() async {
        guard let origin = lanTvOrigin, let session = lanTvCast.session, origin.plays(in: session) else { return }
        await controlLanTv("stop")
        disconnectLanTv()
        showCast = false
        castDismissCounter += 1
        if origin.isAudio {
            music.resume()
        } else {
            music.pauseForVideo()
            player.open(origin.entry, at: session.positionMs, paused: false, soundfont: soundfontPresent ? storage?.soundfont.path : nil)
        }
    }

    func connectToLanTv(_ device: LanTvCastDevice) async {
        await lanTvCast.connect(to: device)
    }

    func disconnectLanTv() {
        lanTvCast.disconnect()
    }

    func controlLanTv(
        _ action: String,
        positionMs: Double? = nil,
        deltaMs: Double? = nil,
        value: String? = nil,
        query: String? = nil,
        stream: Int? = nil,
        volume: Double? = nil,
        muted: Bool? = nil
    ) async {
        if action == "stop" { keepLanTvPosition() }
        do {
            try await lanTvCast.command(
                action: action,
                positionMs: positionMs,
                deltaMs: deltaMs,
                value: value,
                query: query,
                stream: stream,
                volume: volume,
                muted: muted
            )
        } catch {
            self.error = error.localizedDescription
        }
    }
    func selectReceiver(_ receiver: CastReceiver) async {
        guard receiver.paired || receiver.openAuth else { error = "Enter this TV's six-character code or scan its QR code first."; return }
        selectedReceiver = receiver.id
        if let pendingCast { await castPlay(receiver: receiver.id, entry: pendingCast, position: pendingCastPosition) }
        else {
            if let lanMatch = lanTvCast.matchingDevice(forReceiverId: receiver.id, name: receiver.name) {
                await connectToLanTv(lanMatch)
                _ = try? await castRequest("castAttach", ["receiverId": receiver.id])
                return
            }
            do { _ = try await castRequest("castAttach", ["receiverId": receiver.id]); showCast = false; notice = "Ready on \(receiver.name)" } catch { self.error = error.localizedDescription }
        }
    }
    func pairReceiver(id: String, code: String, address: String = "") async {
        let value = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard value.count == 6, value.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber) }) else { error = "Enter the six-character code shown on the TV."; return }
        let raw = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if id.isEmpty && raw.isEmpty { error = "Choose a TV or enter its link before pairing."; return }
        await pair(id.isEmpty ? ["code": value, "address": raw] : ["id": id, "code": value], unpaired: "Paired. Choose the TV to connect.")
    }
    func pairURI(_ input: String) async {
        let raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.lowercased().hasPrefix("peartube:") { await openURI(raw); return }
        await pair(["address": raw], unpaired: nil)
    }
    /// Pairs through the worklet (which reads a typed address) and connects to the receiver it saved.
    private func pair(_ params: [String: Any], unpaired: String?) async {
        do {
            let pairedID = try await castRequest("castPair", params).string("pairedId")
            if let receiver = receivers.first(where: { $0.paired && $0.id == pairedID }) { await selectReceiver(receiver) }
            else if let unpaired { notice = unpaired }
        } catch { self.error = error.localizedDescription }
    }
    func forgetReceiver(_ id: String) async {
        do { _ = try await castRequest("castRemove", ["id": id]); if selectedReceiver == id { selectedReceiver = nil } } catch { self.error = error.localizedDescription }
    }
    func castPlay(receiver: String, entry: MediaEntry, position: Double) async {
        do {
            let isAudio = Self.isAudioCastEntry(entry)
            var payload: [String: Any] = ["receiverId": receiver, "key": entry.key, "preferMode": "auto", "startPositionMs": position]
            let streamURL = entry.streamURL.trimmingCharacters(in: .whitespacesAndNewlines)
            if !streamURL.isEmpty && !entries.contains(where: { $0.key == entry.key }) {
                payload["streamUrl"] = streamURL
                payload["title"] = isAudio ? Self.musicCastTitle(title: entry.music?.title ?? entry.title, artist: entry.music?.artist ?? "") : entry.title
                payload["id"] = isAudio ? Self.musicCastId(rawId: entry.mediaID, key: entry.key) : entry.mediaID
                if entry.size > 0 { payload["size"] = entry.size }
            }
            _ = try await castRequest("castPlay", payload)
            recordProgress(force: true)
            if isAudio {
                music.pause()
            } else {
                player.close(deactivateAudioSession: !music.isPlaying)
            }
            pendingCast = nil; showCast = false; castDismissCounter += 1; selectedReceiver = receiver
        } catch { self.error = error.localizedDescription }
    }
    func control(_ action: String, _ params: [String: Any] = [:]) async {
        do { var payload = params; payload["action"] = action; _ = try await castRequest("castControl", payload) } catch { self.error = error.localizedDescription }
    }
    func stopCast(stopPlayback: Bool) async {
        recordProgress(force: true)
        do { _ = try await castRequest("castStop", ["stopPlayback": stopPlayback]); selectedReceiver = nil; showRemote = false } catch { self.error = error.localizedDescription }
    }
    func transferBack() async {
        let meta = session.object("state").object("entry")
        let position = remoteState.positionMs; let paused = !remoteState.playing
        let castID = meta.string("id").lowercased()
        let isMusic = Self.musicCastPrefixes.contains(where: { castID.hasPrefix($0) }) ||
            (music.currentTrack?.entry.key == meta.string("key") && !meta.string("key").isEmpty)
        if isMusic, music.currentTrack?.entry.key == meta.string("key") {
            do {
                _ = try await castRequest("castStop", ["stopPlayback": true]); selectedReceiver = nil; showRemote = false
                if paused { music.seek(position) } else { music.resume(at: position) }
            } catch { self.error = error.localizedDescription }
            return
        }
        guard let entry = entries.first(where: { $0.key == meta.string("key") }) else { error = "This cast entry is not available in your current sources."; return }
        do {
            _ = try await castRequest("castStop", ["stopPlayback": true]); selectedReceiver = nil; showRemote = false
            if Self.isAudioCastEntry(entry) {
                let row = TrackRow(
                    entry: entry,
                    albumKey: "album:\(entry.seriesKey.isEmpty ? entry.mediaID : entry.seriesKey)",
                    albumTitle: entry.title,
                    artist: entry.music?.artist ?? "",
                    title: entry.music?.title ?? entry.title,
                    number: "",
                    disc: entry.seasonNumber ?? 1,
                    track: entry.episodeNumber ?? 1,
                    hue: 258,
                    seed: 7,
                    monogramText: String(entry.title.prefix(2)).uppercased(),
                    copies: 1,
                    alts: []
                )
                music.playTrackList([row], startIndex: 0, sourceLabel: entry.title)
                if position > 0 { music.seek(position) }
                if paused { music.pause() }
                return
            }
            music.pauseForVideo()
            player.open(entry, at: position, paused: paused, soundfont: soundfontPresent ? storage?.soundfont.path : nil)
        } catch { self.error = error.localizedDescription }
    }
    private func registerVaultLifecycleObservers() {
        let center = NotificationCenter.default
        let lockToken = center.addObserver(
            forName: UIApplication.protectedDataWillBecomeUnavailableNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleDeviceLockOrTermination()
            }
        }
        let terminateToken = center.addObserver(
            forName: UIApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.handleDeviceLockOrTermination()
            }
        }
        lifecycleObservers.tokens = [lockToken, terminateToken]
    }
    private func handleDeviceLockOrTermination() {
        guard running, vault.configured else { return }
        vault.locked = true
        pendingVaultLock = true
        guard !workerSuspendedInModel, let activeWorker = worker else { return }
        Task { @MainActor [weak self] in
            if let st = try? await activeWorker.vaultLock() {
                self?.vault = VaultStatus(st)
                if self?.vault.locked == true {
                    self?.pendingVaultLock = false
                }
            }
        }
    }
    private func scheduleVaultGraceLockIfNeeded() {
        vaultGraceTask?.cancel()
        vaultGraceTask = nil
        guard background, running, vault.configured, !vault.locked else { return }
        let elapsed = backgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        let remaining = max(0, Self.vaultAutoLockGraceSeconds - elapsed)
        vaultGraceTask = Task { @MainActor [weak self] in
            if remaining > 0 {
                try? await Task.sleep(for: .seconds(remaining))
            }
            guard !Task.isCancelled, let self, self.background, self.running, self.vault.configured else { return }
            self.vault.locked = true
            self.pendingVaultLock = true
            if !self.workerSuspendedInModel, let activeWorker = self.worker {
                if let st = try? await activeWorker.vaultLock() {
                    self.vault = VaultStatus(st)
                    if self.vault.locked {
                        self.pendingVaultLock = false
                    }
                }
            }
        }
    }
    func sceneChanged(_ phase: ScenePhase) {
        startPathMonitorIfNeeded()
        if phase == .background {
            background = true
            if backgroundedAt == nil {
                backgroundedAt = Date()
            }
            scheduleVaultGraceLockIfNeeded()
            recordProgress(force: true); player.suspend(); reconcileBackground(); writeEvidence(force: true)
        } else if phase == .active {
            let bgAt = backgroundedAt
            let shouldLockVault = pendingVaultLock || (bgAt.map { Date().timeIntervalSince($0) >= Self.vaultAutoLockGraceSeconds } ?? false)
            vaultGraceTask?.cancel()
            vaultGraceTask = nil
            backgroundedAt = nil
            background = false
            backgroundTimeExpired = false
            endTransferBackgroundTask()
            if shouldLockVault && running && vault.configured {
                vault.locked = true
                pendingVaultLock = true
            } else {
                pendingVaultLock = false
            }
            workerSuspendedInModel = false
            worker?.resume()
            worker?.refreshDiscovery()
            player.resume()
            Task {
                if worker?.isClosed == true {
                    workerRestartsLeft = Self.workerRestartLimit
                    if onboardingCompleted { await start() }
                }
                if shouldLockVault && running && vault.configured, let activeWorker = worker {
                    if let st = try? await activeWorker.vaultLock() {
                        vault = VaultStatus(st)
                        pendingVaultLock = false
                    }
                }
                await refresh()
                if !(vault.configured && vault.locked) {
                    await pullAccountSync()
                }
                if let api = loopback {
                    _ = try? await api.resumeJobs()
                }
                await refreshJobs(silent: true)
            }
        }
    }
    private func reconcileBackground() {
        let keepAwake = !session.isEmpty || !downloads.isEmpty || hasActiveJobs || music.isPlaying
        if background && !(keepAwake && !backgroundTimeExpired && holdBackgroundTime()) {
            suspendWorkerInBackground()
        } else {
            workerSuspendedInModel = false
            worker?.resume()
            if !background { endTransferBackgroundTask() }
        }
    }
    /// iOS freezes the app once it holds no background task, and a worker frozen without `suspend` comes back
    /// without peers. So in the background the worker is either covered by this task or suspended.
    private func suspendWorkerInBackground() {
        workerSuspendedInModel = true
        worker?.suspend()
        endTransferBackgroundTask()
    }
    /// Music and cast need this too: the app has no background mode that would keep them running. If one ever
    /// does, iOS does not expire the task, so work that is really still running is not suspended.
    private func holdBackgroundTime() -> Bool {
        if transferBgTask == .invalid {
            transferBgTask = UIApplication.shared.beginBackgroundTask(withName: "PearTubeTransfer") { [weak self] in
                // UIKit calls this on the main thread, shortly before it freezes the app.
                MainActor.assumeIsolated {
                    self?.backgroundTimeExpired = true
                    self?.suspendWorkerInBackground()
                }
            }
        }
        return transferBgTask != .invalid
    }
    func download(_ entry: MediaEntry) {
        let useIpc = isP2PEntry(entry) && WorkerRPCTransport.current != nil
        let httpURL = URL(string: entry.downloadURL.isEmpty ? entry.streamURL : entry.downloadURL)
        guard downloadTasks[entry.key] == nil, useIpc || httpURL != nil else { return }
        downloads[entry.key] = 0
        notice = "Downloading \(entry.title) to Files…"
        let key = entry.key
        let rawTitle = entry.episode.map { entry.title.localizedCaseInsensitiveContains($0) ? entry.title : "\(entry.title) \($0)" } ?? entry.title
        let transport = useIpc ? WorkerRPCTransport.current : nil
        downloadTasks[key] = Task { [weak self] in
            guard let self else { return }
            _ = try? await self.worker?.request("warm", ["key": key])
            do {
                let savedName: String
                if let transport {
                    savedName = try await Self.streamIpcToDocuments(
                        transport: transport,
                        entryKey: key,
                        fallbackTitle: rawTitle,
                        expectedSize: Int64(entry.size)
                    ) { written in
                        await MainActor.run { self.downloads[key] = Double(written) }
                    }
                } else if let url = httpURL {
                    savedName = try await Self.streamToDocuments(url: url, fallbackTitle: rawTitle, expectedSize: Int64(entry.size)) { written in
                        await MainActor.run { self.downloads[key] = Double(written) }
                    }
                } else {
                    throw AppFailure("No downloadable stream for \(entry.title)")
                }
                self.notice = "Saved \(savedName) to Files"
            } catch is CancellationError {
                self.notice = nil
            } catch {
                self.error = "Download failed: \(error.localizedDescription)"
            }
            self.downloads.removeValue(forKey: key)
            self.downloadTasks.removeValue(forKey: key)
            self.reconcileBackground()
        }
    }
    func cancelDownload(_ key: String) {
        downloadTasks.removeValue(forKey: key)?.cancel()
        downloads.removeValue(forKey: key)
        reconcileBackground()
    }
    nonisolated private static func filenameFromDisposition(_ disposition: String?) -> String? {
        guard let disposition else { return nil }
        if let match = disposition.range(of: "filename\\*\\s*=\\s*UTF-8''([^;]+)", options: [.regularExpression, .caseInsensitive]) {
            let encoded = String(disposition[match]).replacingOccurrences(of: "filename*=", with: "", options: .caseInsensitive)
                .trimmingCharacters(in: .whitespaces)
                .replacingOccurrences(of: "UTF-8''", with: "", options: .caseInsensitive)
                .trimmingCharacters(in: CharacterSet(charactersIn: "\""))
            if let decoded = encoded.removingPercentEncoding, !decoded.isEmpty {
                return decoded
            }
        }
        if let match = disposition.range(of: "filename\\s*=\\s*\"([^\"]+)\"", options: [.regularExpression, .caseInsensitive]) {
            let raw = String(disposition[match])
            if let firstQuote = raw.firstIndex(of: "\""), let lastQuote = raw.lastIndex(of: "\""), firstQuote < lastQuote {
                let name = String(raw[raw.index(after: firstQuote)..<lastQuote]).trimmingCharacters(in: .whitespaces)
                if !name.isEmpty { return name }
            }
        }
        if let match = disposition.range(of: "filename\\s*=\\s*([^;\\s]+)", options: [.regularExpression, .caseInsensitive]) {
            let raw = String(disposition[match]).replacingOccurrences(of: "filename=", with: "", options: .caseInsensitive).trimmingCharacters(in: .whitespaces)
            if !raw.isEmpty { return raw }
        }
        return nil
    }
    private static let browserUserAgent =
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    nonisolated private static func streamToDocuments(url: URL, fallbackTitle: String, expectedSize: Int64, onProgress: @Sendable @escaping (Int64) async -> Void) async throws -> String {
        // Without an explicit user agent CFNetwork sends the bundle name; send a normal browser one.
        var uaRequest = URLRequest(url: url)
        uaRequest.setValue(Self.browserUserAgent, forHTTPHeaderField: "User-Agent")
        let (bytes, response) = try await URLSession.shared.bytes(for: uaRequest)
        if let http = response as? HTTPURLResponse, http.statusCode != 200 && http.statusCode != 206 {
            throw AppFailure("Stream answered HTTP \(http.statusCode)")
        }
        let clean = fallbackTitle.replacingOccurrences(of: "[/\\\\:*?\"<>|\\x00-\\x1f]+", with: " ", options: .regularExpression)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let fallback = clean.isEmpty ? "PearTube Video.mkv" : (clean.hasSuffix(".mkv") ? clean : "\(clean).mkv")
        let disposition = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let rawName = filenameFromDisposition(disposition) ?? fallback
        let fileName = rawName.replacingOccurrences(of: "[/\\\\:*?\"<>|\\x00-\\x1f]+", with: " ", options: .regularExpression)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard let docDir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
            throw AppFailure("Documents directory unavailable")
        }
        let docs = docDir.appendingPathComponent("Downloads", isDirectory: true)
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        let finalURL = docs.appendingPathComponent(fileName)
        let partURL = docs.appendingPathComponent(".\(fileName).part")
        try? FileManager.default.removeItem(at: partURL)
        FileManager.default.createFile(atPath: partURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: partURL)
        var written: Int64 = 0
        do {
            var buf = Data()
            buf.reserveCapacity(262_144)
            var lastUpdate = Date.distantPast
            for try await b in bytes {
                buf.append(b)
                if buf.count >= 262_144 {
                    try Task.checkCancellation()
                    try handle.write(contentsOf: buf)
                    written += Int64(buf.count)
                    buf.removeAll(keepingCapacity: true)
                    if Date().timeIntervalSince(lastUpdate) >= 0.2 {
                        lastUpdate = Date()
                        await onProgress(written)
                    }
                }
            }
            if !buf.isEmpty {
                try Task.checkCancellation()
                try handle.write(contentsOf: buf)
                written += Int64(buf.count)
            }
            try handle.synchronize()
            try handle.close()
            if expectedSize > 0 && written != expectedSize {
                throw AppFailure("Incomplete download (\(written) of \(expectedSize) bytes)")
            }
            if FileManager.default.fileExists(atPath: finalURL.path) { try FileManager.default.removeItem(at: finalURL) }
            try FileManager.default.moveItem(at: partURL, to: finalURL)
            return fileName
        } catch {
            try? handle.close()
            try? FileManager.default.removeItem(at: partURL)
            throw error
        }
    }
    nonisolated private static func streamIpcToDocuments(
        transport: WorkerRPCTransport,
        entryKey: String,
        fallbackTitle: String,
        expectedSize: Int64,
        onProgress: @Sendable @escaping (Int64) async -> Void
    ) async throws -> String {
        let opened = try await transport.mediaOpen(kind: "p2p", key: entryKey, purpose: "download")
        defer {
            Task.detached(priority: .utility) {
                try? await transport.mediaClose(handle: opened.handle)
            }
        }
        let targetSize = opened.size > 0 ? Int64(opened.size) : expectedSize
        let cleanFallback = fallbackTitle.replacingOccurrences(of: "[/\\\\:*?\"<>|\\x00-\\x1f]+", with: " ", options: .regularExpression)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let ext = opened.ext.isEmpty ? "mkv" : opened.ext
        let fallback = cleanFallback.isEmpty ? "PearTube Video.\(ext)" : (cleanFallback.contains(".") ? cleanFallback : "\(cleanFallback).\(ext)")
        let rawName = opened.suggestedFilename.isEmpty ? fallback : opened.suggestedFilename
        let fileName = rawName.replacingOccurrences(of: "[/\\\\:*?\"<>|\\x00-\\x1f]+", with: " ", options: .regularExpression)
            .split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard let docDir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first else {
            throw AppFailure("Documents directory unavailable")
        }
        let docs = docDir.appendingPathComponent("Downloads", isDirectory: true)
        try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
        let finalURL = docs.appendingPathComponent(fileName)
        let partURL = docs.appendingPathComponent(".\(fileName).part")
        try? FileManager.default.removeItem(at: partURL)
        FileManager.default.createFile(atPath: partURL.path, contents: nil)
        let handle = try FileHandle(forWritingTo: partURL)
        var written: Int64 = 0
        let readLen: UInt = targetSize > 0 ? UInt(targetSize) : UInt.max
        let stream = try await transport.mediaRead(handle: opened.handle, offset: 0, length: readLen)
        do {
            var lastUpdate = Date.distantPast
            for try await chunk in stream {
                if Task.isCancelled {
                    await stream.destroy()
                    throw CancellationError()
                }
                if !chunk.isEmpty {
                    try handle.write(contentsOf: chunk)
                    written += Int64(chunk.count)
                    if Date().timeIntervalSince(lastUpdate) >= 0.2 {
                        lastUpdate = Date()
                        await onProgress(written)
                    }
                }
            }
            try handle.synchronize()
            try handle.close()
            if targetSize > 0 && written != targetSize {
                throw AppFailure("Incomplete download (\(written) of \(targetSize) bytes)")
            }
            if FileManager.default.fileExists(atPath: finalURL.path) { try FileManager.default.removeItem(at: finalURL) }
            try FileManager.default.moveItem(at: partURL, to: finalURL)
            return fileName
        } catch {
            await stream.destroy()
            try? handle.close()
            try? FileManager.default.removeItem(at: partURL)
            throw error
        }
    }
    func importSoundfont(_ url: URL) async {
        guard let storage, !soundfontBusy else { return }
        soundfontBusy = true
        defer { soundfontBusy = false }
        do {
            let destination = storage.soundfont
            try await Task.detached(priority: .userInitiated) { try SoundfontImport.copy(url, to: destination) }.value
            soundfontPresent = true; notice = "SoundFont imported. It will be used when the next media file opens."
        } catch { self.error = error.localizedDescription }
    }
    func removeSoundfont() {
        do { if let storage, FileManager.default.fileExists(atPath: storage.soundfont.path) { try FileManager.default.removeItem(at: storage.soundfont) }; soundfontPresent = false } catch { self.error = error.localizedDescription }
    }
    func writeEvidence(force: Bool = false) {
        guard ProcessInfo.processInfo.arguments.contains("-peartube-e2e") else { return }
        guard force || Date().timeIntervalSince(evidenceSaved) >= 1 else { return }
        evidenceSaved = Date()
        let document = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first
        let playerState = player.state.json
        let evidence: [String: Any] = ["schemaVersion": 1, "timestamp": Date().timeIntervalSince1970, "workerStarted": running,
            "screen": player.entry != nil ? "player" : showSettings ? "settings" : room.rawValue, "background": background,
            "settings": ["tracker": settings.tracker, "sources": settings.sources.map(\.json), "bootstrap": settings.bootstrap, "lanDiscovery": settings.lanDiscovery, "privateRouting": settings.privateRouting],
            "status": status, "entries": entries.map(\.evidence), "visibleEntryKeys": visibleEntries.map(\.key),
            "player": ["entryKey": player.entry?.key as Any? ?? NSNull(), "state": playerState],
            "cast": ["receivers": cast.objects("receivers").map { ["id": $0.string("id"), "name": $0.string("name"), "online": $0.flag("online"), "paired": $0.flag("paired")] }, "session": session],
            "error": error as Any? ?? NSNull()]
        do {
            guard let document else { return }
            let data = try JSONSerialization.data(withJSONObject: redact(evidence), options: [.sortedKeys, .prettyPrinted])
            try data.write(to: document.appendingPathComponent("e2e-state.json"), options: .atomic)
        } catch { /* Evidence failures must not interrupt actual playback. */ }
    }
    private func redact(_ value: Any) -> Any {
        if let dict = value as? [String: Any] {
            return dict.reduce(into: [String: Any]()) { output, pair in
                if !["token", "apitoken", "paircode", "pairinguri", "seed", "masterseed", "secretkey", "privatekey", "vmkhex", "mnemonic", "streamurl", "httpstreamurl", "magneturl", "webreceiverurl"].contains(pair.key.lowercased()) { output[pair.key] = redact(pair.value) }
            }
        }
        if let array = value as? [Any] { return array.map(redact) }
        if let text = value as? String {
            return text.replacingOccurrences(of: "(?i)(token|apiToken|pairCode|seed|secretKey|privateKey)=([^&\\s]+)", with: "$1=[REDACTED]", options: .regularExpression)
        }
        return value
    }
}

enum SoundfontImport {
    static func copy(_ source: URL, to destination: URL) throws {
        let access = source.startAccessingSecurityScopedResource()
        defer { if access { source.stopAccessingSecurityScopedResource() } }
        let fm = FileManager.default
        let temporary = destination.deletingLastPathComponent().appendingPathComponent(".soundfont-\(UUID().uuidString).tmp")
        defer { try? fm.removeItem(at: temporary) }
        guard fm.createFile(atPath: temporary.path, contents: nil) else { throw AppFailure("Cannot create the SoundFont import.") }
        let input = try FileHandle(forReadingFrom: source); defer { try? input.close() }
        let output = try FileHandle(forWritingTo: temporary); defer { try? output.close() }
        var length = 0
        while let chunk = try input.read(upToCount: 65536), !chunk.isEmpty {
            length += chunk.count
            guard length <= 256 * 1024 * 1024 else { throw AppFailure("SoundFont exceeds the 256 MiB import limit.") }
            try output.write(contentsOf: chunk)
        }
        try output.synchronize()
        let validation = try FileHandle(forReadingFrom: temporary); defer { try? validation.close() }
        guard let header = try validation.read(upToCount: 12), header.count == 12,
              String(data: header[0..<4], encoding: .ascii) == "RIFF", String(data: header[8..<12], encoding: .ascii) == "sfbk" else { throw AppFailure("Select a complete SoundFont 2 (.sf2) file.") }
        let declared = (0..<4).reduce(UInt64(0)) { $0 | UInt64(header[4 + $1]) << UInt64(8 * $1) }
        guard UInt64(length) == declared + 8 else { throw AppFailure("The SoundFont is truncated or has an invalid RIFF length.") }
        if fm.fileExists(atPath: destination.path) { _ = try fm.replaceItemAt(destination, withItemAt: temporary) }
        else { try fm.moveItem(at: temporary, to: destination) }
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: destination.path)
    }
}
