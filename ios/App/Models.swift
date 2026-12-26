import CryptoKit
import Foundation

struct AppFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

extension Dictionary where Key == String, Value == Any {
    func string(_ key: String) -> String { self[key] as? String ?? "" }
    func number(_ key: String) -> Double { (self[key] as? NSNumber)?.doubleValue ?? 0 }
    func flag(_ key: String) -> Bool { (self[key] as? NSNumber)?.boolValue ?? false }
    func object(_ key: String) -> [String: Any] { self[key] as? [String: Any] ?? [:] }
    func objects(_ key: String) -> [[String: Any]] { self[key] as? [[String: Any]] ?? [] }
}

func bytes(_ value: Double) -> String { ByteCountFormatter.string(fromByteCount: Int64(max(0, value)), countStyle: .binary) }
func rateText(_ bps: Double) -> String {
    let clamped = max(0, bps)
    if clamped < 1024 { return "\(Int(clamped.rounded())) B/s" }
    return "\(bytes(clamped))/s"
}
func clock(_ ms: Double) -> String {
    let s = max(0, Int(ms / 1000))
    return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
}
func jsonText(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value), let data = try? JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]), let text = String(data: data, encoding: .utf8) else { return "{}" }
    return text
}

enum Room: String, Codable, CaseIterable, Hashable {
    case home, listen, watch, discover, search

    var label: String {
        switch self {
        case .home: return "Home"
        case .listen: return "Listen"
        case .watch: return "Watch"
        case .discover: return "Discover"
        case .search: return "Search"
        }
    }

    var icon: String {
        switch self {
        case .home: return "house"
        case .listen: return "music.note.list"
        case .watch: return "film"
        case .discover: return "safari"
        case .search: return "magnifyingglass"
        }
    }

    var activeIcon: String {
        switch self {
        case .home: return "house.fill"
        case .listen: return "music.note.list"
        case .watch: return "film.fill"
        case .discover: return "safari.fill"
        case .search: return "magnifyingglass"
        }
    }
}

enum RepeatMode: String, Codable, CaseIterable, Hashable {
    case off, all, one

    var next: RepeatMode {
        switch self {
        case .off: return .all
        case .all: return .one
        case .one: return .off
        }
    }

    var label: String {
        switch self {
        case .off: return "Repeat off"
        case .all: return "Repeat list"
        case .one: return "Repeat track"
        }
    }

    var icon: String {
        switch self {
        case .off, .all: return "repeat"
        case .one: return "repeat.1"
        }
    }
}

struct UIPreferences: Codable {
    var lastRoom: Room = .home
}

struct MusicMeta: Hashable, Codable {
    var title: String?
    var artist: String?

    init(title: String? = nil, artist: String? = nil) {
        self.title = title
        self.artist = artist
    }

    init?(_ json: [String: Any]?) {
        guard let json else { return nil }
        let rawTitle = (json["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rawArtist = (json["artist"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let t = (rawTitle?.isEmpty == false) ? rawTitle : nil
        let a = (rawArtist?.isEmpty == false) ? rawArtist : nil
        guard t != nil || a != nil else { return nil }
        self.title = t
        self.artist = a
    }
}

struct SourceSpec: Codable, Hashable {
    var key: String
    var kind = "channel"
    var alias = ""
    var name: String { alias.isEmpty ? "Channel \(key.prefix(8))" : alias }
    var json: [String: Any] { ["key": key, "kind": "channel", "alias": alias] }
    init(key: String, kind: String = "channel", alias: String = "") { self.key = key; self.kind = "channel"; self.alias = alias }
    init(_ json: [String: Any]) { key = json.string("key"); kind = "channel"; alias = json.string("alias") }
}

struct Settings: Codable {
    var tracker = ""
    var mnemonic = ""
    var sources: [SourceSpec] = []
    var relayThrough: [String] = []
    var bootstrap: [String] = []
    var lanDiscovery = true
    var privateRouting = false
    var cacheMaxGb = 10
    var configured = false
    var hasSources: Bool { !tracker.isEmpty || !mnemonic.isEmpty || !sources.isEmpty }
    mutating func add(_ source: SourceSpec) {
        if tracker == source.key { return }
        sources.removeAll { $0.key == source.key }; sources.append(SourceSpec(key: source.key, kind: "channel", alias: source.alias))
    }
    var json: [String: Any] {
        [
            "tracker": tracker,
            "mnemonic": mnemonic,
            "sources": sources.map(\.json),
            "relayThrough": relayThrough,
            "bootstrap": bootstrap,
            "lanDiscovery": lanDiscovery,
            "privateRouting": privateRouting,
            "cacheMaxGb": cacheMaxGb,
            "configured": configured
        ]
    }
    /// Returns a copy safe to persist to `settings.json`: never writes `mnemonic`, and strips
    /// personal `sources`, `relayThrough`, and `bootstrap` once the encrypted vault is configured
    /// (since `account-store/` is the single source of truth).
    func forDisk(vaultConfigured: Bool) -> Settings {
        var copy = self
        copy.mnemonic = ""
        if vaultConfigured {
            copy.sources = []
            copy.relayThrough = []
            copy.bootstrap = []
        }
        return copy
    }
    init() {}
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tracker = try c.decodeIfPresent(String.self, forKey: .tracker) ?? ""
        mnemonic = try c.decodeIfPresent(String.self, forKey: .mnemonic) ?? ""
        sources = try c.decodeIfPresent([SourceSpec].self, forKey: .sources) ?? []
        relayThrough = try c.decodeIfPresent([String].self, forKey: .relayThrough) ?? []
        bootstrap = try c.decodeIfPresent([String].self, forKey: .bootstrap) ?? []
        lanDiscovery = try c.decodeIfPresent(Bool.self, forKey: .lanDiscovery) ?? true
        privateRouting = try c.decodeIfPresent(Bool.self, forKey: .privateRouting) ?? false
        cacheMaxGb = try c.decodeIfPresent(Int.self, forKey: .cacheMaxGb) ?? 10
        configured = try c.decodeIfPresent(Bool.self, forKey: .configured) ?? false
    }
}

struct MediaEntry: Identifiable, Hashable {
    var key: String; var mediaID: String; var title: String; var size: Double; var sha256: String
    var local: Bool; var cachedBytes: Double; var isPrivate: Bool; var locked: Bool
    var streamURL: String; var downloadURL: String; var magnetURL: String; var source: String
    var seasonNumber: Int?
    var episodeNumber: Int?
    var seriesKey: String
    var baseTitle: String
    var year: String?
    var music: MusicMeta?
    var id: String { key }

    init(
        key: String,
        mediaID: String,
        title: String,
        size: Double = 0,
        sha256: String = "",
        local: Bool = false,
        cachedBytes: Double = 0,
        isPrivate: Bool = false,
        locked: Bool = false,
        streamURL: String = "",
        downloadURL: String = "",
        magnetURL: String = "",
        source: String = "",
        seasonNumber: Int? = nil,
        episodeNumber: Int? = nil,
        seriesKey: String = "",
        baseTitle: String? = nil,
        year: String? = nil,
        music: MusicMeta? = nil
    ) {
        self.key = key
        self.mediaID = mediaID
        self.title = title
        self.size = size
        self.sha256 = sha256
        self.local = local
        self.cachedBytes = cachedBytes
        self.isPrivate = isPrivate
        self.locked = locked
        self.streamURL = streamURL
        self.downloadURL = downloadURL
        self.magnetURL = magnetURL
        self.source = source
        self.seasonNumber = seasonNumber
        self.episodeNumber = episodeNumber
        self.seriesKey = seriesKey
        self.baseTitle = baseTitle.flatMap { $0.isEmpty ? nil : $0 } ?? title
        self.year = year
        self.music = music
    }

    init(_ j: [String: Any]) {
        key = j.string("key"); mediaID = j.string("id"); title = j.string("title"); size = j.number("size"); sha256 = j.string("sha256")
        local = j.flag("local"); cachedBytes = j.number("cachedBytes"); isPrivate = j.flag("private"); locked = j.flag("locked")
        streamURL = j.string("streamUrl"); downloadURL = j.string("downloadUrl"); magnetURL = j.string("magnetUrl"); source = j.string("source")
        seasonNumber = (j["season"] as? NSNumber)?.intValue
        episodeNumber = (j["episode"] as? NSNumber)?.intValue
        seriesKey = j.string("seriesKey")
        baseTitle = j.string("baseTitle").isEmpty ? title : j.string("baseTitle")
        year = j["year"] as? String
        music = MusicMeta(j["music"] as? [String: Any])
    }

    var episode: String? {
        guard let s = seasonNumber, let e = episodeNumber else { return nil }
        return String(format: "S%02dE%02d", s, e)
    }
    var season: String {
        guard let s = seasonNumber else { return "Movie" }
        return String(format: "S%02d", s)
    }
    var episodeOrder: Int { (seasonNumber ?? 0) * 10000 + (episodeNumber ?? 0) }
    var seriesTitle: String { baseTitle }
    var groupKey: String { seasonNumber != nil ? seriesKey : "movie:\(mediaID)" }
    var saved: Bool { local || (size > 0 && cachedBytes >= size) }
    /// An entry of a PearTube channel plays by its key over IPC, so on iOS it has no stream URL.
    var playable: Bool { (!streamURL.isEmpty || isP2PEntry(self)) && !locked }
    var isYouTube: Bool { mediaID.hasPrefix("yt:") }
    var isAlbumTrack: Bool { !mediaID.hasPrefix("imdb:") && seasonNumber != nil }
    var canQueueAsTrack: Bool { playable && isAlbumTrack && episodeNumber != nil }
    var evidence: [String: Any] { ["key": key, "id": mediaID, "title": title, "size": size, "local": local, "cachedBytes": cachedBytes, "source": source] }
}

struct WatchProgress: Codable {
    var positionMs: Double; var durationMs: Double; var updatedAt: Double
    var partial: Bool { positionMs > 0 && (durationMs <= 0 || positionMs < durationMs - 10000) }
    var fraction: Double { durationMs > 0 ? min(1, max(0, positionMs / durationMs)) : 0 }
    var remainingSeconds: Double { max(0, (durationMs - positionMs) / 1000.0) }
}
struct PlayerTrack: Identifiable {
    let stream: Int; let kind: String; let codec: String; let language: String; let title: String
    var id: Int { stream }
    var label: String { [title, language, codec].filter { !$0.isEmpty }.joined(separator: " · ") }
    init(_ j: [String: Any]) { stream = Int(j.number("stream")); kind = j.string("kind"); codec = j.string("codec"); language = j.string("language"); title = j.string("title") }
}
struct PlayerChapter: Equatable, Identifiable {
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

    init(_ j: [String: Any], index: Int = 0) {
        let rawTitle = j.string("title").trimmingCharacters(in: .whitespacesAndNewlines)
        title = rawTitle.isEmpty ? "Chapter \(index + 1)" : rawTitle
        let rawStart = j.number("startMs")
        startMs = rawStart.isFinite ? max(0, rawStart) : 0
        if let endNum = j["endMs"] as? NSNumber {
            let v = endNum.doubleValue
            endMs = (v.isFinite && v > 0) ? v : nil
        } else {
            endMs = nil
        }
    }
}
struct PlaybackState {
    var json: [String: Any]
    var chapters: [PlayerChapter]

    init(json: [String: Any] = [:]) {
        self.json = json
        self.chapters = json.objects("chapters").enumerated().map { idx, obj in
            PlayerChapter(obj, index: idx)
        }
    }

    static func parse(_ json: [String: Any]) -> PlaybackState {
        PlaybackState(json: json)
    }

    var positionMs: Double { json.number("positionMs") }
    var durationMs: Double { json.number("durationMs") }
    var playing: Bool { json.flag("playing") }
    var buffering: Bool { json.flag("buffering") }
    var ended: Bool { json.flag("ended") }
    var error: String { json.string("error") }
    var tracks: [PlayerTrack] { json.objects("tracks").map(PlayerTrack.init) }
}
struct CastReceiver: Identifiable {
    let json: [String: Any]
    var id: String { json.string("id") }; var name: String { json.string("name") }
    var paired: Bool { json.flag("paired") }; var online: Bool { json.flag("online") }
    var current: Bool { json.flag("current") }
    var openAuth: Bool { json.string("auth") == "none" }
}

struct VaultSlotInfo: Identifiable, Hashable {
    var id: String
    var kind: String
    var label: String
    var createdAt: Double
    var kdf: String

    init(_ j: [String: Any]) {
        id = j.string("id")
        kind = j.string("kind")
        label = j.string("label")
        createdAt = j.number("createdAt")
        kdf = j.string("kdf")
    }
}

struct VaultStatus: Equatable {
    var configured = false
    var locked = false
    var channelKey = ""
    var ownerPublicKey = ""
    var sealPublicKey = ""
    var slots: [VaultSlotInfo] = []
    var pendingCount = 0

    init() {}
    init(_ j: [String: Any]) {
        configured = j.flag("configured")
        locked = j.flag("locked")
        channelKey = j.string("channelKey")
        ownerPublicKey = j.string("ownerPublicKey")
        sealPublicKey = j.string("sealPublicKey")
        slots = j.objects("slots").map(VaultSlotInfo.init)
        pendingCount = Int(j.number("pendingCount"))
    }

    /// Whether a failed vault setup may take back its device key. `status` is what the engine says after the failure.
    /// Only a clear "no vault" counts: without its key, a vault that was saved cannot be opened again.
    static func mayDropNewKey(_ status: [String: Any]?) -> Bool { status?["configured"] as? Bool == false }
}

struct AccountSyncStatus: Equatable {
    var open = false
    var writable = false
    var blindMirror = false
    var accountKey = ""
    var peers = 0
    var recordCount = 0
    var lastSyncAt: Double = 0

    init() {}
    init(_ j: [String: Any]) {
        open = j.flag("open")
        writable = j.flag("writable")
        blindMirror = j.flag("blindMirror")
        accountKey = j.string("accountKey")
        if j["authenticatedPeers"] != nil {
            peers = Int(j.number("authenticatedPeers"))
        } else {
            peers = Int(j.number("peers"))
        }
        recordCount = Int(j.number("recordCount"))
        lastSyncAt = j.number("lastSyncAt")
    }
}

/// What the account holds, read before and after local data moves into it.
struct AccountRecords {
    private let raw: [String: Any]
    private let tombstones: [String: Any]

    init(_ state: [String: Any]) {
        raw = state.object("raw")
        tombstones = state.object("tombstones")
    }

    func value(_ key: String) -> [String: Any]? {
        (raw[key] as? [String: Any])?["value"] as? [String: Any]
    }

    /// True if the account has this record at least as new as `updatedAt`, or saw it deleted after that. The engine
    /// keeps whole milliseconds.
    func covers(_ key: String, updatedAt: Double = 0) -> Bool {
        if let value = value(key) {
            return max(value.number("updatedAt"), value.number("visitedAt")) >= updatedAt.rounded(.down)
        }
        guard let deleted = tombstones[key] as? [String: Any] else { return false }
        return deleted.number("ts") >= updatedAt.rounded(.down)
    }

    /// True if the account's network settings name all these relays and bootstrap nodes.
    func namesNetwork(of settings: Settings) -> Bool {
        let value = value("prefs:network") ?? [:]
        return Set(settings.relayThrough.map { $0.lowercased() }).isSubset(of: value["relayThrough"] as? [String] ?? [])
            && Set(settings.bootstrap).isSubset(of: value["bootstrap"] as? [String] ?? [])
    }
}

struct AccountState {
    var sources: [SourceSpec] = []
    var watchHistory: [String: WatchProgress] = [:]
    var musicState: [String: Any]?
    var discoverCreators: [[String: Any]] = []
    var accessKeys: [String: [String: Any]] = [:]
    var soulseek: [String: Any]?
    var visitedShelves: [[String: Any]] = []
    var networkPrefs: [String: Any]?
    var albumArt: [String: [String: Any]] = [:]
    var raw: [String: Any] = [:]

    init() {}
    init(_ j: [String: Any]) {
        sources = j.objects("sources").map(SourceSpec.init).filter { !$0.key.isEmpty }
        var wh: [String: WatchProgress] = [:]
        for (k, rawVal) in j.object("watchHistory") {
            guard let dict = rawVal as? [String: Any] else { continue }
            let entryKey = dict.string("key").isEmpty ? k : dict.string("key")
            guard !entryKey.isEmpty else { continue }
            wh[entryKey] = WatchProgress(
                positionMs: dict.number("positionMs"),
                durationMs: dict.number("durationMs"),
                updatedAt: dict.number("updatedAt")
            )
        }
        watchHistory = wh
        let ms = j.object("musicState")
        musicState = ms.isEmpty ? nil : ms
        discoverCreators = j.objects("discoverCreators")
        var ak: [String: [String: Any]] = [:]
        for (k, rawVal) in j.object("accessKeys") {
            if let dict = rawVal as? [String: Any] { ak[k] = dict }
        }
        accessKeys = ak
        let slsk = j.object("soulseek")
        soulseek = slsk.isEmpty ? nil : slsk
        visitedShelves = j.objects("visitedShelves")
        let np = j.object("networkPrefs")
        networkPrefs = np.isEmpty ? nil : np
        var aa: [String: [String: Any]] = [:]
        for (k, rawVal) in j.object("albumArt") {
            if let dict = rawVal as? [String: Any] { aa[k] = dict }
        }
        albumArt = aa
        raw = j.object("raw")
    }
}

struct OpenURIResult {
    var action = ""
    var channel = ""
    var epoch = 0
    var key = ""
    var source: SourceSpec?
    var entry: MediaEntry?
    var receiverId = ""

    init() {}
    init(_ j: [String: Any]) {
        action = j.string("action")
        channel = j.string("channel")
        epoch = Int(j.number("epoch"))
        key = j.string("key")
        let src = j.object("source")
        source = src.isEmpty ? nil : SourceSpec(src)
        let ent = j.object("entry")
        entry = ent.isEmpty ? nil : MediaEntry(ent)
        receiverId = j.object("receiver").string("id")
    }
}

struct AccountMusicState: Equatable {
    var trackKey = ""
    var queueKeys: [String] = []
    var order: [Int] = []
    var index = 0
    var positionMs: Double = 0
    var sourceLabel = ""
    var shuffle = false
    var repeatMode: RepeatMode = .off
    var pausedForVideo = false
    var finished = false
    var updatedAt: Double = 0

    init() {}
    init(_ j: [String: Any]) {
        trackKey = j.string("trackKey")
        let rawQueue = (j["queueKeys"] as? [Any])?.compactMap { $0 as? String } ?? []
        queueKeys = rawQueue.isEmpty && !trackKey.isEmpty ? [trackKey] : rawQueue
        order = (j["order"] as? [NSNumber])?.map(\.intValue) ?? []
        index = max(0, Int(j.number("index")))
        positionMs = max(0, j.number("positionMs"))
        sourceLabel = j.string("sourceLabel")
        shuffle = j.flag("shuffle")
        repeatMode = RepeatMode(rawValue: j.string("repeatMode")) ?? .off
        pausedForVideo = j.flag("pausedForVideo")
        finished = j.flag("finished")
        updatedAt = j.number("updatedAt")
    }

    func toPersistedMusicState() -> PersistedMusicState {
        let resolvedKeys = queueKeys.isEmpty && !trackKey.isEmpty ? [trackKey] : queueKeys
        return PersistedMusicState(
            queueKeys: resolvedKeys,
            order: order,
            index: index,
            positionMs: positionMs,
            sourceLabel: sourceLabel,
            shuffle: shuffle,
            repeatMode: repeatMode,
            pausedForVideo: pausedForVideo,
            finished: finished,
            updatedAt: updatedAt
        )
    }
}

struct AccountMergePlan {
    struct SourceAliasUpdate: Equatable {
        var key: String
        var alias: String
    }

    struct SourcesPlan: Equatable {
        var add: [SourceSpec] = []
        var updateAlias: [SourceAliasUpdate] = []
        var remove: [String] = []

        init() {}
        init(_ j: [String: Any]) {
            add = j.objects("add").map(SourceSpec.init).filter { !$0.key.isEmpty }
            updateAlias = j.objects("updateAlias").compactMap { item in
                let k = item.string("key")
                guard !k.isEmpty else { return nil }
                return SourceAliasUpdate(key: k, alias: item.string("alias"))
            }
            remove = (j["remove"] as? [Any])?.compactMap { $0 as? String }.filter { !$0.isEmpty } ?? []
        }
    }

    struct WatchHistoryPut {
        var entryKey: String
        var id: String
        var progress: WatchProgress
    }

    struct WatchHistoryPlan {
        var put: [WatchHistoryPut] = []
        var remove: [String] = []

        init() {}
        init(_ j: [String: Any]) {
            put = j.objects("put").compactMap { item in
                let rawEntryKey = item.string("entryKey")
                let fallbackKey = item.string("key")
                let entryKey = rawEntryKey.isEmpty ? fallbackKey : rawEntryKey
                guard !entryKey.isEmpty else { return nil }
                let id = item.string("id")
                return WatchHistoryPut(
                    entryKey: entryKey,
                    id: id.isEmpty ? entryKey : id,
                    progress: WatchProgress(
                        positionMs: max(0, item.number("positionMs")),
                        durationMs: max(0, item.number("durationMs")),
                        updatedAt: item.number("updatedAt")
                    )
                )
            }
            remove = (j["remove"] as? [Any])?.compactMap { $0 as? String }.filter { !$0.isEmpty } ?? []
        }
    }

    struct MusicStatePlan: Equatable {
        var apply: AccountMusicState?
        var deferred = false

        init() {}
        init(_ j: [String: Any]) {
            if let applyObj = j["apply"] as? [String: Any], !applyObj.isEmpty {
                apply = AccountMusicState(applyObj)
            }
            deferred = j.flag("deferred")
        }
    }

    struct DiscoverCreatorFollow: Equatable {
        var source: String
        var id: String
        var name: String
        var url: String
        var handle: String
        var addedAt: Double
    }

    struct DiscoverCreatorRemove: Equatable {
        var key: String
        var source: String
        var id: String
        var url: String
    }

    struct DiscoverCreatorsPlan: Equatable {
        var follow: [DiscoverCreatorFollow] = []
        var remove: [DiscoverCreatorRemove] = []

        init() {}
        init(_ j: [String: Any]) {
            follow = j.objects("follow").map { item in
                DiscoverCreatorFollow(
                    source: item.string("source"),
                    id: item.string("id"),
                    name: item.string("name"),
                    url: item.string("url"),
                    handle: item.string("handle"),
                    addedAt: item.number("addedAt")
                )
            }
            remove = j.objects("remove").map { item in
                DiscoverCreatorRemove(
                    key: item.string("key"),
                    source: item.string("source"),
                    id: item.string("id"),
                    url: item.string("url")
                )
            }
        }
    }

    struct AccessKeyAdd: Equatable {
        var id: String
        var channel: String
        var epoch: Int
        var key: String
        var passUri: String
        var updatedAt: Double
    }

    struct AccessKeysPlan: Equatable {
        var add: [AccessKeyAdd] = []
        var remove: [String] = []

        init() {}
        init(_ j: [String: Any]) {
            add = j.objects("add").compactMap { item in
                let channel = item.string("channel").lowercased()
                let epoch = Int(item.number("epoch"))
                let key = item.string("key").lowercased()
                let passUri = item.string("passUri")
                let rawId = item.string("id")
                let id = rawId.isEmpty ? "\(channel):\(epoch)" : rawId.lowercased()
                guard !channel.isEmpty, epoch >= 1, !key.isEmpty, !passUri.isEmpty else { return nil }
                return AccessKeyAdd(
                    id: id,
                    channel: channel,
                    epoch: epoch,
                    key: key,
                    passUri: passUri,
                    updatedAt: item.number("updatedAt")
                )
            }
            remove = (j["remove"] as? [Any])?.compactMap { ($0 as? String)?.lowercased() }.filter { !$0.isEmpty } ?? []
        }
    }

    struct SoulseekApply: Equatable {
        var username: String
        var password: String?
        var server: String
        var sharePublicMusic: Bool
        var updatedAt: Double
    }

    struct SoulseekPlan: Equatable {
        var apply: SoulseekApply?

        init() {}
        init(_ j: [String: Any]) {
            guard let obj = j["apply"] as? [String: Any], !obj.isEmpty else { return }
            let username = obj.string("username")
            guard !username.isEmpty else { return }
            let rawPass = obj.string("password")
            apply = SoulseekApply(
                username: username,
                password: rawPass.isEmpty ? nil : rawPass,
                server: obj.string("server"),
                sharePublicMusic: obj.flag("sharePublicMusic"),
                updatedAt: obj.number("updatedAt")
            )
        }
    }

    struct VisitedShelvesPlan: Equatable {
        var list: [VisitedShelf] = []
        var changed = false

        init() {}
        init(_ j: [String: Any]) {
            changed = j.flag("changed")
            list = j.objects("list").compactMap { item in
                let peer = item.string("peer").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !peer.isEmpty else { return nil }
                return VisitedShelf(
                    peer: peer,
                    visitedAt: item.number("visitedAt"),
                    trackCount: (item["trackCount"] as? NSNumber)?.intValue,
                    folderCount: (item["folderCount"] as? NSNumber)?.intValue
                )
            }
        }
    }

    struct NetworkPrefsApply: Equatable {
        var privateRouting: Bool
        var relayThrough: [String]
        var bootstrap: [String]
        var updatedAt: Double
    }

    struct NetworkPrefsPlan: Equatable {
        var apply: NetworkPrefsApply?
        var restartNeeded = false

        init() {}
        init(_ j: [String: Any]) {
            restartNeeded = j.flag("restartNeeded")
            guard let obj = j["apply"] as? [String: Any], !obj.isEmpty else { return }
            apply = NetworkPrefsApply(
                privateRouting: obj.flag("privateRouting"),
                relayThrough: (obj["relayThrough"] as? [Any])?.compactMap { $0 as? String } ?? [],
                bootstrap: (obj["bootstrap"] as? [Any])?.compactMap { $0 as? String } ?? [],
                updatedAt: obj.number("updatedAt")
            )
        }
    }

    var sources = SourcesPlan()
    var watchHistory = WatchHistoryPlan()
    var musicState = MusicStatePlan()
    var discoverCreators = DiscoverCreatorsPlan()
    var accessKeys = AccessKeysPlan()
    var soulseek = SoulseekPlan()
    var visitedShelves = VisitedShelvesPlan()
    var networkPrefs = NetworkPrefsPlan()
    var albumArt: [String: [String: Any]] = [:]

    init() {}
    init(_ j: [String: Any]) {
        sources = SourcesPlan(j.object("sources"))
        watchHistory = WatchHistoryPlan(j.object("watchHistory"))
        musicState = MusicStatePlan(j.object("musicState"))
        discoverCreators = DiscoverCreatorsPlan(j.object("discoverCreators"))
        accessKeys = AccessKeysPlan(j.object("accessKeys"))
        soulseek = SoulseekPlan(j.object("soulseek"))
        visitedShelves = VisitedShelvesPlan(j.object("visitedShelves"))
        networkPrefs = NetworkPrefsPlan(j.object("networkPrefs"))
        if let rawArt = j["albumArt"] as? [String: Any] {
            var parsed: [String: [String: Any]] = [:]
            for (k, v) in rawArt {
                if let obj = v as? [String: Any] { parsed[k] = obj }
            }
            albumArt = parsed
        }
    }
}

struct PairPendingRequest: Equatable, Identifiable {
    var requestId: String
    var deviceName: String
    var sasCode: String
    var channelWriterKey: String
    var id: String { requestId }

    init(requestId: String = "", deviceName: String = "", sasCode: String = "", channelWriterKey: String = "") {
        self.requestId = requestId
        self.deviceName = deviceName
        self.sasCode = sasCode
        self.channelWriterKey = channelWriterKey
    }

    init?(_ j: [String: Any]?) {
        guard let j, !j.isEmpty else { return nil }
        let reqId = j.string("requestId")
        guard !reqId.isEmpty else { return nil }
        requestId = reqId
        let name = j.string("deviceName")
        deviceName = name.isEmpty ? "New Device" : name
        sasCode = j.string("sasCode")
        let cwk = j.string("channelWriterKey")
        channelWriterKey = cwk.isEmpty ? j.string("writerKey") : cwk
    }
}

struct PairJoining: Equatable {
    var sasCode: String
    var deviceName: String
    var startedAt: Double

    init(sasCode: String = "", deviceName: String = "", startedAt: Double = 0) {
        self.sasCode = sasCode
        self.deviceName = deviceName
        self.startedAt = startedAt
    }

    init?(_ j: [String: Any]?) {
        guard let j, !j.isEmpty else { return nil }
        let sas = j.string("sasCode")
        guard !sas.isEmpty else { return nil }
        sasCode = sas
        deviceName = j.string("deviceName")
        startedAt = j.number("startedAt")
    }
}

struct PairStatus: Equatable {
    var active = false
    var sessionId = ""
    var uri = ""
    var code = ""
    var expiresAt: Double = 0
    var pendingRequest: PairPendingRequest?
    var joining: PairJoining?

    init() {}
    init(_ j: [String: Any]) {
        active = j.flag("active")
        sessionId = j.string("sessionId")
        uri = j.string("uri")
        code = j.string("code")
        expiresAt = j.number("expiresAt")
        pendingRequest = PairPendingRequest(j["pendingRequest"] as? [String: Any])
        joining = PairJoining(j["joining"] as? [String: Any])
    }
}

struct RecoveryPhraseDraft: Equatable {
    let mnemonic: String
    let channelKey: String
    let accountKey: String

    var words: [String] {
        mnemonic.split(whereSeparator: \.isWhitespace).map(String.init)
    }

    init(mnemonic: String, channelKey: String = "", accountKey: String = "") {
        self.mnemonic = mnemonic
        self.channelKey = channelKey
        self.accountKey = accountKey
    }

    init(_ j: [String: Any]) {
        mnemonic = j.string("mnemonic")
        channelKey = j.string("channelKey")
        accountKey = j.string("accountKey")
    }
}

struct PairJoinResult: Equatable {
    var paired = false
    var sasCode = ""
    var masterSeed = ""
    var mnemonic = ""
    var channelKey = ""
    var accountKey = ""
    var inviterName = ""
    var reopenNeeded = false

    var hasCredential: Bool { !masterSeed.isEmpty || !mnemonic.isEmpty }

    init() {}
    init(_ j: [String: Any]) {
        paired = j.flag("paired")
        sasCode = j.string("sasCode")
        let seed = j.string("masterSeed").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let legacyMnemonic = j.string("mnemonic").trimmingCharacters(in: .whitespacesAndNewlines)
        masterSeed = seed
        mnemonic = seed.isEmpty ? legacyMnemonic : ""
        channelKey = j.string("channelKey")
        accountKey = j.string("accountKey")
        inviterName = j.string("inviterName")
        reopenNeeded = j.flag("reopenNeeded")
    }
}

struct PendingLocalMigration: Identifiable, Equatable {
    let id = UUID()
    let masterSeed: String
    let mnemonic: String
    let channelKey: String
    let accountKey: String
    let inviterName: String
    let localItemCount: Int
    let previousChannelKey: String

    init(
        masterSeed: String = "",
        mnemonic: String = "",
        channelKey: String,
        accountKey: String,
        inviterName: String,
        localItemCount: Int,
        previousChannelKey: String
    ) {
        self.masterSeed = masterSeed
        self.mnemonic = mnemonic
        self.channelKey = channelKey
        self.accountKey = accountKey
        self.inviterName = inviterName
        self.localItemCount = localItemCount
        self.previousChannelKey = previousChannelKey
    }
}

/// What was on this device before it was linked, when the person did not add it to the account.
struct DataBeforeLink: Codable {
    static let filePrefix = "before-link-"
    /// The device had a linked account already, so this came from there.
    var fromLinkedAccount: Bool?
    var sources: [SourceSpec]
    var history: [String: WatchProgress]
    var creators: [DiscoverCreator]
    var shelves: [VisitedShelf]
    var queue: PersistedMusicState

    var summary: String {
        [
            (sources.count + creators.count, "follow", "follows"),
            (history.count, "watched video", "watched videos"),
            (shelves.count, "visited shelf", "visited shelves"),
            (queue.queueKeys.count, "queued song", "queued songs")
        ].filter { $0.0 > 0 }.map { plural($0.0, $0.1, $0.2) }.joined(separator: ", ")
    }
}

/// One kept file and its row in Settings.
struct FileBeforeLink: Identifiable, Equatable {
    let id: String
    let title: String
}

struct AppStorage {
    let root: URL
    let node: URL
    let privateFiles: URL
    init(suffix: String? = nil) throws {
        let fm = FileManager.default
        if let suffix, suffix.isEmpty || suffix.count > 80 || !suffix.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) {
            throw AppFailure("The storage suffix must be a basename containing only letters, numbers, - or _.")
        }
        let folderName = suffix.map { "PearTube-e2e-\($0)" } ?? "PearTube"
        root = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent(folderName, isDirectory: true)
        node = root.appendingPathComponent("node", isDirectory: true)
        privateFiles = root.appendingPathComponent("private", isDirectory: true)
        for folder in [root, node, privateFiles] { try fm.createDirectory(at: folder, withIntermediateDirectories: true) }
        try Self.excludeFromBackup(node)
        excludeOldStoresFromBackup()
        try fm.setAttributes([.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: privateFiles.path)
    }
    private static func excludeFromBackup(_ url: URL) throws {
        var folder = url
        var values = URLResourceValues(); values.isExcludedFromBackup = true
        try folder.setResourceValues(values)
    }
    /// Builds before #769 kept each engine store in `trackers/<folder>`. The worklet can move such a folder to `node`
    /// (worklet/helpers.js), and only a mark on the folder itself moves with it. A folder that cannot be marked does
    /// not stop the start. The log has only the error code: the error text can name the folder, which is a channel key.
    private func excludeOldStoresFromBackup() {
        let fm = FileManager.default
        let trackers = root.appendingPathComponent("trackers", isDirectory: true)
        guard fm.fileExists(atPath: trackers.path) else { return }
        func attempt(_ work: () throws -> Void) {
            do { try work() } catch {
                let error = error as NSError
                print("Could not exclude an old store from backup: \(error.domain) \(error.code)")
            }
        }
        attempt { try Self.excludeFromBackup(trackers) }
        attempt {
            for store in try fm.contentsOfDirectory(at: trackers, includingPropertiesForKeys: [.isDirectoryKey]) {
                attempt {
                    if try store.resourceValues(forKeys: [.isDirectoryKey]).isDirectory == true { try Self.excludeFromBackup(store) }
                }
            }
        }
    }
    var soundfont: URL { privateFiles.appendingPathComponent("soundfont.sf2") }
    func load<T: Decodable>(_ name: String, fallback: T) -> T {
        guard let data = try? Data(contentsOf: privateFiles.appendingPathComponent(name)), let result = try? JSONDecoder().decode(T.self, from: data) else { return fallback }
        return result
    }
    func exists(_ name: String) -> Bool {
        FileManager.default.fileExists(atPath: privateFiles.appendingPathComponent(name).path)
    }
    /// `empty` if there is no file, `nil` if there is one that does not read. Such a file is not empty: keep it.
    func read<T: Decodable>(_ name: String, empty: T) -> T? {
        guard exists(name) else { return empty }
        guard let data = try? Data(contentsOf: privateFiles.appendingPathComponent(name)) else { return nil }
        return try? JSONDecoder().decode(T.self, from: data)
    }
    /// Like `read`, for a file sealed under the vault-derived key.
    func readSealed<T: Decodable>(_ name: String, empty: T, key: SymmetricKey) -> T? {
        guard exists(name) else { return empty }
        guard let data = try? Data(contentsOf: privateFiles.appendingPathComponent(name)) else { return nil }
        return SealedFurthest.open(T.self, data, key: key)
    }
    func writeSealed(_ sealed: Data, name: String) throws {
        try sealed.write(to: privateFiles.appendingPathComponent(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    /// Fails if the file does not read back from disk.
    func writeChecked(_ data: Data, name: String) throws {
        try writeSealed(data, name: name)
        guard try Data(contentsOf: privateFiles.appendingPathComponent(name)) == data else {
            throw AppFailure("The saved copy does not read back.")
        }
    }
    /// The plain file goes only after its sealed replacement reads back from disk.
    func writeSealed(_ sealed: Data, name: String, replacing plain: String) throws {
        try writeChecked(sealed, name: name)
        remove(plain)
    }
    @MainActor
    func filesBeforeLink(key: SymmetricKey?) -> [FileBeforeLink] {
        ((try? FileManager.default.contentsOfDirectory(atPath: privateFiles.path)) ?? [])
            .filter { $0.hasPrefix(DataBeforeLink.filePrefix) && !$0.hasSuffix(".old") }.sorted()
            .map { name in
                let url = privateFiles.appendingPathComponent(name)
                let day = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate?
                    .formatted(date: .abbreviated, time: .omitted) ?? "the link"
                let data = readBeforeLink(name, key: key)
                let from = data?.fromLinkedAccount == true ? "came from the account linked before" : "\(AppModel.thisDevice) had before"
                return FileBeforeLink(id: name, title: "Add what \(from) \(day): \(data?.summary ?? "cannot be read now")")
            }
    }
    /// `nil` if the file does not read, or is sealed and there is no key now.
    func readBeforeLink(_ name: String, key: SymmetricKey?) -> DataBeforeLink? {
        guard let data = try? Data(contentsOf: privateFiles.appendingPathComponent(name)) else { return nil }
        guard name.hasSuffix(".sealed") else { return try? JSONDecoder().decode(DataBeforeLink.self, from: data) }
        return key.flatMap { SealedFurthest.open(DataBeforeLink.self, data, key: $0) }
    }
    /// Keeps a file under another name, out of the way of a new one.
    func setAside(_ name: String) {
        let kept = privateFiles.appendingPathComponent("\(name).\(UUID().uuidString).old")
        try? FileManager.default.moveItem(at: privateFiles.appendingPathComponent(name), to: kept)
    }
    func save<T: Encodable>(_ value: T, name: String) throws {
        let data = try JSONEncoder().encode(value)
        try data.write(to: privateFiles.appendingPathComponent(name), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    func remove(_ name: String) {
        let url = privateFiles.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: url.path) {
            try? FileManager.default.removeItem(at: url)
        }
    }
}
