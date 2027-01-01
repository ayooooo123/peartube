import Foundation

// MARK: - Provider & Indexer Enums

enum DebridProviderKind: String, CaseIterable, Identifiable, Codable, Hashable {
    case realdebrid, torbox, alldebrid, premiumize, debridlink, torrin
    var id: String { rawValue }
    var label: String {
        switch self {
        case .realdebrid: return "Real-Debrid"
        case .torbox: return "TorBox"
        case .alldebrid: return "AllDebrid"
        case .premiumize: return "Premiumize"
        case .debridlink: return "Debrid-Link"
        case .torrin: return "Torrin"
        }
    }
}

enum IndexerKind: String, CaseIterable, Identifiable, Codable, Hashable {
    case stremio, torznab, newznab, zilean, nyaa
    var id: String { rawValue }
    var label: String {
        switch self {
        case .stremio: return "Stremio Addon"
        case .torznab: return "Torznab"
        case .newznab: return "Newznab"
        case .zilean: return "Zilean"
        case .nyaa: return "Nyaa"
        }
    }
    var urlPlaceholder: String {
        switch self {
        case .stremio: return "https://torrentio.strem.fun/..."
        case .torznab: return "http://prowlarr:9696/1/api"
        case .newznab: return "https://api.nzbgeek.info/api"
        case .zilean: return "https://zilean.example.com"
        case .nyaa: return "https://nyaa.si"
        }
    }
    var needsApiKey: Bool { self == .torznab || self == .newznab }
}

enum UsenetBridgeKind: String, CaseIterable, Identifiable, Codable, Hashable {
    case nzbdav, altmount, sabnzbd
    var id: String { rawValue }
    var label: String {
        switch self {
        case .nzbdav: return "NZBDav"
        case .altmount: return "AltMount"
        case .sabnzbd: return "SABnzbd"
        }
    }
}

enum ExternalResolutionCeiling: String, CaseIterable, Identifiable, Codable, Hashable {
    case r2160p = "2160p", r1080p = "1080p", r720p = "720p", r480p = "480p"
    var id: String { rawValue }
    var label: String { self == .r2160p ? "4K (2160p)" : rawValue }
}

// MARK: - External Streaming Config Models

struct DebridProviderConfig: Identifiable, Decodable, Hashable {
    var id, type, name: String
    var enabled: Bool
    var priority: Int
    var baseUrl: String
    var autoClearQueue, hasApiKey: Bool
    var apiKeyPreview: String

    var kindLabel: String { DebridProviderKind(rawValue: type.lowercased())?.label ?? type }
    enum CodingKeys: String, CodingKey { case id, type, name, enabled, priority, baseUrl, autoClearQueue, hasApiKey, apiKeyPreview }

    init(
        id: String = UUID().uuidString, type: String, name: String = "", enabled: Bool = true,
        priority: Int = 0, baseUrl: String = "", autoClearQueue: Bool = false, hasApiKey: Bool = false, apiKeyPreview: String = ""
    ) {
        self.id = id; self.type = type
        self.name = name.isEmpty ? (DebridProviderKind(rawValue: type)?.label ?? type) : name
        self.enabled = enabled; self.priority = priority; self.baseUrl = baseUrl
        self.autoClearQueue = autoClearQueue; self.hasApiKey = hasApiKey; self.apiKeyPreview = apiKeyPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let t = c.str(.type)
        let rawName = c.str(.name)
        self.init(
            id: c.optStr(.id) ?? UUID().uuidString,
            type: t,
            name: rawName.isEmpty ? t : rawName,
            enabled: c.bool(.enabled, true),
            priority: c.int(.priority, 0),
            baseUrl: c.str(.baseUrl),
            autoClearQueue: c.bool(.autoClearQueue),
            hasApiKey: c.bool(.hasApiKey),
            apiKeyPreview: c.str(.apiKeyPreview)
        )
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "type": type, "name": name, "enabled": enabled, "priority": priority, "baseUrl": baseUrl, "autoClearQueue": autoClearQueue]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct IndexerConfig: Identifiable, Decodable, Hashable {
    var id, type, preset, name: String
    var enabled: Bool
    var priority: Int
    var url, categories: String
    var hasApiKey: Bool
    var apiKeyPreview: String

    var kindLabel: String { IndexerKind(rawValue: type.lowercased())?.label ?? type }
    enum CodingKeys: String, CodingKey { case id, type, preset, name, enabled, priority, url, categories, hasApiKey, apiKeyPreview }

    init(
        id: String = UUID().uuidString, type: String, preset: String = "", name: String = "", enabled: Bool = true,
        priority: Int = 0, url: String = "", categories: String = "", hasApiKey: Bool = false, apiKeyPreview: String = ""
    ) {
        self.id = id; self.type = type; self.preset = preset
        self.name = name.isEmpty ? (IndexerKind(rawValue: type)?.label ?? type) : name
        self.enabled = enabled; self.priority = priority; self.url = url; self.categories = categories
        self.hasApiKey = hasApiKey; self.apiKeyPreview = apiKeyPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let t = c.str(.type)
        let rawName = c.str(.name)
        self.init(
            id: c.optStr(.id) ?? UUID().uuidString,
            type: t,
            preset: c.str(.preset),
            name: rawName.isEmpty ? t : rawName,
            enabled: c.bool(.enabled, true),
            priority: c.int(.priority, 0),
            url: c.str(.url),
            categories: c.str(.categories),
            hasApiKey: c.bool(.hasApiKey),
            apiKeyPreview: c.str(.apiKeyPreview)
        )
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "type": type, "preset": preset, "name": name, "enabled": enabled, "priority": priority, "url": url, "categories": categories]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct UsenetServerConfig: Identifiable, Decodable, Hashable {
    var id, name: String
    var enabled: Bool
    var host: String
    var port: Int
    var tls: Bool
    var username: String
    var connections: Int
    var hasPassword: Bool

    enum CodingKeys: String, CodingKey { case id, name, enabled, host, port, tls, username, connections, hasPassword }

    init(
        id: String = UUID().uuidString, name: String = "", enabled: Bool = true, host: String = "",
        port: Int = 563, tls: Bool = true, username: String = "", connections: Int = 4, hasPassword: Bool = false
    ) {
        self.id = id; self.name = name.isEmpty ? host : name; self.enabled = enabled; self.host = host
        self.port = port; self.tls = tls; self.username = username; self.connections = connections; self.hasPassword = hasPassword
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let h = c.str(.host)
        let rawName = c.str(.name)
        let t = c.bool(.tls, true)
        self.init(
            id: c.optStr(.id) ?? UUID().uuidString,
            name: rawName.isEmpty ? h : rawName,
            enabled: c.bool(.enabled, true),
            host: h,
            port: c.int(.port, t ? 563 : 119),
            tls: t,
            username: c.str(.username),
            connections: c.int(.connections, 4),
            hasPassword: c.bool(.hasPassword)
        )
    }

    func toPayload(passwordOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "name": name, "enabled": enabled, "host": host, "port": port, "tls": tls, "username": username, "connections": connections]
        appendSecret(&out, key: "password", override: passwordOverride, hasExisting: hasPassword)
        return out
    }
}

struct UsenetBridgeConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DFalse> var enabled = false
    @Flex<DNzbdav> var type = "nzbdav"
    @Flex<DStr> var url = ""
    @Flex<DFalse> var hasApiKey = false
    @Flex<DStr> var apiKeyPreview = ""

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "type": type, "url": url]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct UsenetConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DArr<UsenetServerConfig>> var servers: [UsenetServerConfig] = []
    @FlexObj var bridge = UsenetBridgeConfig()
}

struct TorrentEngineConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DTrue> var enabled = true
    @Flex<DStr> var engineUrl = ""
    @Flex<D512> var cacheMaxMb = 512
    @Flex<D64> var maxConnections = 64
    @Flex<DFalse> var seedingEnabled = false
    @Flex<DZero> var maxUploadKbps = 0
    @Flex<DOneD> var seedRatioLimit = 1.0
    @Flex<DTrue> var dhtEnabled = true

    func toPayload() -> [String: Any] {
        [
            "enabled": enabled, "engineUrl": engineUrl, "cacheMaxMb": cacheMaxMb,
            "maxConnections": maxConnections, "seedingEnabled": seedingEnabled,
            "maxUploadKbps": maxUploadKbps, "seedRatioLimit": seedRatioLimit, "dhtEnabled": dhtEnabled
        ]
    }
}

struct HomeRelayConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DFalse> var enabled = false
    @Flex<DStr> var url = ""
    @Flex<DFalse> var hasApiToken = false
    @Flex<DStr> var apiTokenPreview = ""

    func toPayload(apiTokenOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "url": url]
        appendSecret(&out, key: "apiToken", override: apiTokenOverride, hasExisting: hasApiToken)
        return out
    }
}

struct ExternalRankingConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<D2160p> var maxResolution = "2160p"
    @Flex<DTrue> var preferCached = true
    @Flex<DTrue> var preferHdr = true
    @Flex<DFalse> var preferRemux = false
    @Flex<DZeroD> var maxSizeGb = 0.0
    @Flex<DZeroD> var minSizeMb = 0.0
    @Flex<DTrue> var excludeCam = true
    @Flex<DTrue> var exclude3d = true
    @Flex<DArr<String>> var preferredTerms: [String] = []
    @Flex<DArr<String>> var excludedTerms: [String] = []

    func toPayload() -> [String: Any] {
        [
            "maxResolution": maxResolution, "preferCached": preferCached, "preferHdr": preferHdr,
            "preferRemux": preferRemux, "maxSizeGb": maxSizeGb, "minSizeMb": minSizeMb,
            "excludeCam": excludeCam, "exclude3d": exclude3d,
            "preferredTerms": preferredTerms, "excludedTerms": excludedTerms
        ]
    }
}

struct TorrentCapability: Decodable, Hashable, DefaultInitializable {
    var available = false
    var mode = "disabled"
    var enabled = false
    var engineUrl = ""
    var activeTorrents = 0
    var cacheBytes = 0.0
    var cacheMaxBytes = 0.0
    var seedingEnabled = false

    enum CodingKeys: String, CodingKey {
        case available, mode, enabled, engineUrl, activeTorrents, cacheBytes, cacheMaxBytes, seedingEnabled
    }

    init(
        available: Bool = false, mode: String = "disabled", enabled: Bool = false, engineUrl: String = "",
        activeTorrents: Int = 0, cacheBytes: Double = 0, cacheMaxBytes: Double = 0, seedingEnabled: Bool = false
    ) {
        self.available = available; self.mode = mode; self.enabled = enabled; self.engineUrl = engineUrl
        self.activeTorrents = activeTorrents; self.cacheBytes = cacheBytes; self.cacheMaxBytes = cacheMaxBytes
        self.seedingEnabled = seedingEnabled
    }

    init() { self.init(available: false) }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let avail = c.bool(.available)
        self.init(
            available: avail, mode: c.str(.mode, avail ? "embedded" : "disabled"), enabled: c.bool(.enabled),
            engineUrl: c.str(.engineUrl), activeTorrents: c.int(.activeTorrents, 0),
            cacheBytes: c.dbl(.cacheBytes, 0), cacheMaxBytes: c.dbl(.cacheMaxBytes, 0), seedingEnabled: c.bool(.seedingEnabled)
        )
    }
}

struct ExternalCapabilities: Decodable, Hashable, DefaultInitializable {
    var debridCount = 0
    var indexerCount = 0
    var usenetReady = false
    var torrent = TorrentCapability()
    var torrentAvailable = false
    var torrentMode = "disabled"
    var p2pMagnetIndex = false
    var homeRelayConfigured = false
    var ready = false

    enum CodingKeys: String, CodingKey {
        case debridCount, indexerCount, usenetReady, torrent, torrentAvailable, torrentMode, p2pMagnetIndex, homeRelayConfigured, ready
    }

    init(
        debridCount: Int = 0, indexerCount: Int = 0, usenetReady: Bool = false, torrent: TorrentCapability = TorrentCapability(),
        torrentAvailable: Bool? = nil, torrentMode: String? = nil, p2pMagnetIndex: Bool = false,
        homeRelayConfigured: Bool = false, ready: Bool = false
    ) {
        self.debridCount = debridCount; self.indexerCount = indexerCount; self.usenetReady = usenetReady
        self.torrent = torrent; self.torrentAvailable = torrentAvailable ?? torrent.available
        self.torrentMode = torrentMode ?? torrent.mode; self.p2pMagnetIndex = p2pMagnetIndex
        self.homeRelayConfigured = homeRelayConfigured; self.ready = ready
    }

    init() { self.init(debridCount: 0) }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tv: TorrentCapability = c.dec(.torrent) ?? TorrentCapability()
        self.init(
            debridCount: c.int(.debridCount, 0), indexerCount: c.int(.indexerCount, 0), usenetReady: c.bool(.usenetReady),
            torrent: tv, torrentAvailable: c.bool(.torrentAvailable, tv.available), torrentMode: c.str(.torrentMode, tv.mode),
            p2pMagnetIndex: c.bool(.p2pMagnetIndex), homeRelayConfigured: c.bool(.homeRelayConfigured), ready: c.bool(.ready)
        )
    }
}

struct ExternalStreamingConfig: Decodable, Hashable {
    @Flex<DOne> var version = 1
    @Flex<DFalse> var allowExternalOverClearnet = false
    @Flex<DTrue> var shareMagnetIndex = true
    @Flex<DFalse> var hasTmdbApiKey = false
    @Flex<DStr> var tmdbApiKeyPreview = ""
    @Flex<DArr<DebridProviderConfig>> var debrid: [DebridProviderConfig] = []
    @Flex<DArr<IndexerConfig>> var indexers: [IndexerConfig] = []
    @FlexObj var usenet = UsenetConfig()
    @FlexObj var torrent = TorrentEngineConfig()
    @FlexObj var homeRelay = HomeRelayConfig()
    @FlexObj var ranking = ExternalRankingConfig()
    @Flex<DZeroD> var updatedAt = 0.0
    @FlexObj var capabilities = ExternalCapabilities()
}

// MARK: - Test, Search, Play, Resolve, Save Models

struct ExternalTestResult: Decodable, Hashable {
    var ok: Bool
    var detail: String
    enum CodingKeys: String, CodingKey { case ok, detail, error, message }

    init(ok: Bool, detail: String) { self.ok = ok; self.detail = detail }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = c.bool(.ok); detail = c.optStr(.detail) ?? c.optStr(.message) ?? c.str(.error)
    }
}

struct ExternalIndexerError: Identifiable, Decodable, Hashable {
    var indexer, type, message: String
    var id: String { "\(indexer)|\(type)|\(message)" }
    enum CodingKeys: String, CodingKey { case indexer, name, type, error, message }

    init(indexer: String = "", type: String = "", message: String = "") {
        self.indexer = indexer; self.type = type; self.message = message
    }

    init(from decoder: Decoder) throws {
        if let plain = trySingleDecode(try decoder.singleValueContainer(), String.self) {
            indexer = "Indexer"; type = ""; message = plain; return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        indexer = c.optStr(.indexer) ?? c.optStr(.name) ?? "Indexer"
        type = c.str(.type); message = c.optStr(.error) ?? c.str(.message)
    }
}

struct ExternalStreamCandidate: Identifiable, Decodable, Hashable {
    var id, title, filename, kind, infoHash: String
    var fileIdx: Int?
    var sizeBytes: Double
    var seeders, relays: Int
    var sourceKind, providerType: String
    var playable: Bool
    var indexers, trackers: [String]
    var cached: Bool
    var cachedProviders: [String]
    var providerHint: String
    var badges: [String]
    var resolution, quality: String
    var score: Double
    var rejected: Bool
    var rejectedReason: String

    enum CodingKeys: String, CodingKey {
        case id, title, filename, kind, infoHash, fileIdx, sizeBytes, seeders, relays
        case sourceKind, providerType, playable, indexers, trackers, cached, cachedProviders
        case providerHint, badges, resolution, quality, score, rejected, rejectedReason
    }

    init(
        id: String = "", title: String = "", filename: String = "", kind: String = "magnet", infoHash: String = "",
        fileIdx: Int? = nil, sizeBytes: Double = 0, seeders: Int = 0, relays: Int = 0, sourceKind: String = "",
        providerType: String = "", playable: Bool? = nil, indexers: [String] = [], trackers: [String] = [],
        cached: Bool = false, cachedProviders: [String] = [], providerHint: String = "", badges: [String] = [],
        resolution: String = "", quality: String = "", score: Double = 0, rejected: Bool = false, rejectedReason: String = ""
    ) {
        self.id = id; self.title = title; self.filename = filename; self.kind = kind; self.infoHash = infoHash
        self.fileIdx = fileIdx; self.sizeBytes = sizeBytes; self.seeders = seeders; self.relays = relays
        self.sourceKind = sourceKind; self.providerType = providerType; self.playable = playable ?? !rejected
        self.indexers = indexers; self.trackers = trackers; self.cached = cached; self.cachedProviders = cachedProviders
        self.providerHint = providerHint; self.badges = badges; self.resolution = resolution; self.quality = quality
        self.score = score; self.rejected = rejected; self.rejectedReason = rejectedReason
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawTitle = c.str(.title), rawId = c.flexStr(.id) ?? "", rej = c.bool(.rejected)
        self.init(
            id: rawId.isEmpty ? rawTitle : rawId, title: rawTitle.isEmpty ? "Release" : rawTitle,
            filename: c.str(.filename), kind: c.str(.kind, "magnet"), infoHash: c.str(.infoHash),
            fileIdx: c.int(.fileIdx), sizeBytes: c.dbl(.sizeBytes, 0), seeders: c.int(.seeders, 0),
            relays: c.int(.relays, 0), sourceKind: c.str(.sourceKind), providerType: c.str(.providerType),
            playable: c.bool(.playable, !rej), indexers: c.arr(.indexers), trackers: c.arr(.trackers),
            cached: c.bool(.cached), cachedProviders: c.arr(.cachedProviders), providerHint: c.str(.providerHint),
            badges: c.arr(.badges), resolution: c.str(.resolution), quality: c.str(.quality),
            score: c.dbl(.score, 0), rejected: rej, rejectedReason: c.str(.rejectedReason)
        )
    }
}

struct ExternalMediaEntryPayload: Decodable, Hashable {
    @Flex<DStr> var key = ""
    @Flex<DStr> var mediaID = ""
    @Flex<DStr> var title = ""
    @Flex<DZeroD> var size = 0.0
    @Flex<DStr> var sha256 = ""
    @Flex<DFalse> var local = false
    @Flex<DZeroD> var cachedBytes = 0.0
    @Flex<DFalse> var isPrivate = false
    @Flex<DFalse> var locked = false
    @Flex<DStr> var streamUrl = ""
    @Flex<DStr> var downloadUrl = ""
    @Flex<DStr> var magnetUrl = ""
    @Flex<DStr> var source = ""
    @FlexOpt<Int> var season: Int? = nil
    @FlexOpt<Int> var episode: Int? = nil
    @Flex<DStr> var seriesKey = ""
    @Flex<DStr> var baseTitle = ""
    @FlexOpt<String> var year: String? = nil
    var music: MusicMeta? = nil

    enum CodingKeys: String, CodingKey {
        case key, mediaID = "id", title, size, sha256, local, cachedBytes
        case isPrivate = "private", locked, streamUrl, downloadUrl, magnetUrl, source
        case season, episode, seriesKey, baseTitle, year, music
    }

    func toMediaEntry(resolveURL: (String) -> String) -> MediaEntry {
        MediaEntry(
            key: key, mediaID: mediaID, title: title, size: size, sha256: sha256, local: local,
            cachedBytes: cachedBytes, isPrivate: isPrivate, locked: locked,
            streamURL: resolveURL(streamUrl), downloadURL: resolveURL(downloadUrl), magnetURL: magnetUrl,
            source: source, seasonNumber: season, episodeNumber: episode, seriesKey: seriesKey,
            baseTitle: baseTitle.isEmpty ? title : baseTitle, year: year, music: music
        )
    }
}

struct ExternalGlobalHit: Identifiable, Decodable, Hashable {
    @Flex<DStr> var key = ""
    @Flex<DStr> var mediaID = ""
    @Flex<DStr> var title = ""
    @Flex<DZeroD> var size = 0.0
    @Flex<DStr> var magnetUrl = ""
    @Flex<DZero> var relays = 0

    var id: String { !key.isEmpty ? key : (!magnetUrl.isEmpty ? magnetUrl : "\(mediaID):\(title)") }
    enum CodingKeys: String, CodingKey { case key, mediaID = "id", title, size, magnetUrl, relays }
}

struct ExternalPearTubeHits: Hashable {
    var library: [MediaEntry] = []
    var global: [ExternalGlobalHit] = []
}

struct ExternalSearchCounts: Decodable, Hashable {
    @Flex<DZero> var peartube = 0
    @Flex<DZero> var p2pMagnets = 0
    @Flex<DZero> var externalIndexers = 0
}

struct ExternalPearTubeHit: Identifiable, Hashable {
    var sourceKind: String
    var entry: MediaEntry?
    var globalHit: ExternalGlobalHit?

    var id: String {
        if let entry { return "\(sourceKind):\(entry.key.isEmpty ? entry.mediaID : entry.key):\(entry.title)" }
        if let globalHit { return "\(sourceKind):\(globalHit.id)" }
        return sourceKind
    }
    var isGlobal: Bool { sourceKind == "peartube-global" || (entry == nil && globalHit != nil) }
    var title: String { entry?.title ?? globalHit?.title ?? "" }
    var size: Double { entry?.size ?? globalHit?.size ?? 0 }
}

private struct ExternalPearTubeHitPayload: Decodable {
    var sourceKind: String
    var entryPayload: ExternalMediaEntryPayload?
    var globalHit: ExternalGlobalHit?
    enum CodingKeys: String, CodingKey { case sourceKind, magnetUrl, streamUrl }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = c.str(.sourceKind)
        sourceKind = !rawKind.isEmpty ? rawKind : (!c.str(.magnetUrl).isEmpty && c.str(.streamUrl).isEmpty ? "peartube-global" : "peartube-library")
        if sourceKind == "peartube-global" {
            do { globalHit = try ExternalGlobalHit(from: decoder) } catch { globalHit = nil }
            entryPayload = nil
        } else {
            do { entryPayload = try ExternalMediaEntryPayload(from: decoder) } catch { entryPayload = nil }
            globalHit = nil
        }
    }

    func toHit(resolveURL: (String) -> String) -> ExternalPearTubeHit? {
        if sourceKind == "peartube-global", let globalHit {
            return ExternalPearTubeHit(sourceKind: sourceKind, entry: nil, globalHit: globalHit)
        }
        return entryPayload.map {
            ExternalPearTubeHit(sourceKind: sourceKind.isEmpty ? "peartube-library" : sourceKind, entry: $0.toMediaEntry(resolveURL: resolveURL), globalHit: nil)
        }
    }
}

private struct ExternalPearTubeHitsPayload: Decodable {
    @Flex<DArr<ExternalMediaEntryPayload>> var library: [ExternalMediaEntryPayload] = []
    @Flex<DArr<ExternalGlobalHit>> var global: [ExternalGlobalHit] = []
}

struct ExternalSearchRequest: Hashable {
    var query: String? = nil, id: String? = nil, imdbId: String? = nil, type: String? = nil
    var season: Int? = nil, episode: Int? = nil
    var title: String? = nil
    var year: Int? = nil

    func toPayload() -> [String: Any] {
        nonEmptyPayload([("type", type), ("id", id), ("imdbId", imdbId), ("title", title), ("year", year), ("season", season), ("episode", episode), ("query", query)])
    }
}

struct ExternalSaveRequest: Hashable {
    var token: String? = nil, streamToken: String? = nil, candidateId: String? = nil, id: String? = nil, title: String? = nil
    var year: Int? = nil
    var target: String? = nil

    func toPayload() -> [String: Any] {
        nonEmptyPayload([("token", token), ("streamToken", streamToken), ("candidateId", candidateId), ("id", id), ("title", title), ("year", year), ("target", target)])
    }
}

struct ExternalSearchResult: Decodable, Hashable {
    var id = "", imdbId = "", type = ""
    var season, episode: Int?
    var query = ""
    var peartube = ExternalPearTubeHits()
    var peartubeHits: [ExternalPearTubeHit] = []
    var candidates: [ExternalStreamCandidate] = []
    var counts = ExternalSearchCounts()
    var errors: [ExternalIndexerError] = []
    var warnings: [String] = []
    var homeRelayConfigured = false

    enum CodingKeys: String, CodingKey {
        case id, imdbId, type, season, episode, query, peartube, peartubeHits, candidates, counts, errors, warnings, homeRelayConfigured
    }

    init(
        id: String = "", imdbId: String = "", type: String = "", season: Int? = nil, episode: Int? = nil,
        query: String = "", peartube: ExternalPearTubeHits = ExternalPearTubeHits(), peartubeHits: [ExternalPearTubeHit]? = nil,
        candidates: [ExternalStreamCandidate] = [], counts: ExternalSearchCounts? = nil,
        errors: [ExternalIndexerError] = [], warnings: [String] = [], homeRelayConfigured: Bool = false
    ) {
        self.id = id; self.imdbId = imdbId; self.type = type; self.season = season; self.episode = episode; self.query = query
        self.peartube = peartube
        self.peartubeHits = peartubeHits ?? Self.synthesizeHits(from: peartube)
        self.candidates = candidates
        self.counts = counts ?? Self.synthesizeCounts(peartube: peartube, hits: self.peartubeHits, candidates: candidates)
        self.errors = errors; self.warnings = warnings; self.homeRelayConfigured = homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawPT: ExternalPearTubeHitsPayload? = c.dec(.peartube)
        let rawHits: [ExternalPearTubeHitPayload] = c.arr(.peartubeHits)
        let rawLib = (rawPT?.library ?? []).map { $0.toMediaEntry(resolveURL: { $0 }) }
        let rawGlobal = rawPT?.global ?? []
        let decodedHits = rawHits.compactMap { $0.toHit(resolveURL: { $0 }) }
        let ptHits = ExternalPearTubeHits(
            library: !rawLib.isEmpty ? rawLib : decodedHits.compactMap { $0.isGlobal ? nil : $0.entry },
            global: !rawGlobal.isEmpty ? rawGlobal : decodedHits.compactMap { $0.isGlobal ? $0.globalHit : nil }
        )
        let finalHits = !decodedHits.isEmpty ? decodedHits : Self.synthesizeHits(from: ptHits)
        let cands: [ExternalStreamCandidate] = c.arr(.candidates)
        self.init(
            id: c.str(.id), imdbId: c.str(.imdbId), type: c.str(.type), season: c.int(.season), episode: c.int(.episode),
            query: c.str(.query), peartube: ptHits, peartubeHits: finalHits, candidates: cands,
            counts: c.dec(.counts) ?? Self.synthesizeCounts(peartube: ptHits, hits: finalHits, candidates: cands),
            errors: c.arr(.errors), warnings: c.arr(.warnings), homeRelayConfigured: c.bool(.homeRelayConfigured)
        )
    }

    func resolvingURLs(_ resolveURL: (String) -> String) -> ExternalSearchResult {
        func mapEntry(_ entry: MediaEntry) -> MediaEntry {
            var e = entry; e.streamURL = resolveURL(e.streamURL); e.downloadURL = resolveURL(e.downloadURL); return e
        }
        var out = self
        out.peartube.library = out.peartube.library.map(mapEntry)
        out.peartubeHits = out.peartubeHits.map { var h = $0; h.entry = h.entry.map(mapEntry); return h }
        return out
    }

    static func synthesizeHits(from peartube: ExternalPearTubeHits) -> [ExternalPearTubeHit] {
        peartube.library.map { ExternalPearTubeHit(sourceKind: "peartube-library", entry: $0, globalHit: nil) }
            + peartube.global.map { ExternalPearTubeHit(sourceKind: "peartube-global", entry: nil, globalHit: $0) }
    }

    static func synthesizeCounts(peartube: ExternalPearTubeHits, hits: [ExternalPearTubeHit], candidates: [ExternalStreamCandidate]) -> ExternalSearchCounts {
        ExternalSearchCounts(
            peartube: max(peartube.library.count + peartube.global.count, hits.count),
            p2pMagnets: candidates.filter { $0.sourceKind == "p2p-magnet" }.count,
            externalIndexers: candidates.filter { $0.sourceKind != "p2p-magnet" }.count
        )
    }
}

struct ExternalPlayResult: Decodable, Hashable {
    var mode, kind, source: String
    var entry: MediaEntry?
    var token, streamToken, streamUrl, directUrl, filename: String
    var sizeBytes: Double
    var provider: String
    var candidate: ExternalStreamCandidate?
    var candidates: [ExternalStreamCandidate]
    var errors: [ExternalIndexerError]
    var canSaveToPearTube, canSave, cached, homeRelayConfigured: Bool

    var isPearTube: Bool { mode.lowercased() == "peartube" || kind.lowercased() == "peartube" }
    var effectiveToken: String { token.isEmpty ? streamToken : token }
    var effectiveCanSave: Bool { canSaveToPearTube || canSave }

    enum CodingKeys: String, CodingKey {
        case mode, kind, source, entry, token, streamToken, streamUrl, directUrl, filename, sizeBytes
        case provider, candidate, candidates, errors, canSaveToPearTube, canSave, cached, homeRelayConfigured
    }

    init(
        mode: String, kind: String? = nil, source: String, entry: MediaEntry?, token: String,
        streamToken: String? = nil, streamUrl: String, directUrl: String = "", filename: String,
        sizeBytes: Double, provider: String, candidate: ExternalStreamCandidate?,
        candidates: [ExternalStreamCandidate], errors: [ExternalIndexerError],
        canSaveToPearTube: Bool, canSave: Bool? = nil, cached: Bool = false, homeRelayConfigured: Bool
    ) {
        self.mode = mode; self.kind = kind ?? (mode.lowercased() == "peartube" ? "peartube" : "stream")
        self.source = source; self.entry = entry; self.token = token; self.streamToken = streamToken ?? token
        self.streamUrl = streamUrl; self.directUrl = directUrl; self.filename = filename; self.sizeBytes = sizeBytes
        self.provider = provider; self.candidate = candidate; self.candidates = candidates; self.errors = errors
        self.canSaveToPearTube = canSaveToPearTube; self.canSave = canSave ?? canSaveToPearTube
        self.cached = cached; self.homeRelayConfigured = homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = c.str(.kind), rawMode = c.str(.mode)
        let resolvedMode = !rawMode.isEmpty ? rawMode : (rawKind.lowercased() == "peartube" ? "peartube" : "external")
        let resolvedKind = !rawKind.isEmpty ? rawKind : (resolvedMode.lowercased() == "peartube" ? "peartube" : "stream")
        let rawToken = c.str(.token), rawStreamToken = c.str(.streamToken)
        let mappedEntry = (c.dec(.entry) as ExternalMediaEntryPayload?)?.toMediaEntry(resolveURL: { $0 })
        let rawCanSaveToPT = c.optBool(.canSaveToPearTube), rawCanSave = c.optBool(.canSave)
        let effectiveSave = rawCanSaveToPT ?? rawCanSave ?? false
        let cleanDirect = c.str(.directUrl).trimmingCharacters(in: .whitespacesAndNewlines)
        let isPT = resolvedMode.lowercased() == "peartube" || resolvedKind.lowercased() == "peartube"
        let hasDirectHTTP = !isPT && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        let rawStream = c.str(.streamUrl)
        self.init(
            mode: resolvedMode, kind: resolvedKind, source: c.str(.source), entry: mappedEntry,
            token: rawToken.isEmpty ? rawStreamToken : rawToken,
            streamToken: rawStreamToken.isEmpty ? rawToken : rawStreamToken,
            streamUrl: hasDirectHTTP ? cleanDirect : (rawStream.isEmpty ? (mappedEntry?.streamURL ?? "") : rawStream),
            directUrl: hasDirectHTTP ? cleanDirect : "",
            filename: c.str(.filename), sizeBytes: c.dbl(.sizeBytes, 0), provider: c.str(.provider),
            candidate: c.dec(.candidate), candidates: c.arr(.candidates), errors: c.arr(.errors),
            canSaveToPearTube: rawCanSaveToPT ?? effectiveSave, canSave: rawCanSave ?? effectiveSave,
            cached: c.bool(.cached), homeRelayConfigured: c.bool(.homeRelayConfigured)
        )
    }

    func resolvingURLs(_ resolveURL: (String) -> String) -> ExternalPlayResult {
        var out = self
        if var e = out.entry {
            e.streamURL = resolveURL(e.streamURL); e.downloadURL = resolveURL(e.downloadURL); out.entry = e
        }
        let cleanDirect = out.directUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDirectHTTP = !out.isPearTube && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        out.streamUrl = hasDirectHTTP ? cleanDirect : resolveURL(out.streamUrl.isEmpty ? (out.entry?.streamURL ?? "") : out.streamUrl)
        out.directUrl = hasDirectHTTP ? cleanDirect : ""
        return out
    }
}

struct ExternalSaveResult: Decodable, Hashable {
    @Flex<DLocal> var target = "local"
    var job: AcquireJob? = nil
    @Flex<DStr> var id = ""
    @Flex<DStr> var title = ""
}

// MARK: - Catalog Browse & Title Detail Models

struct CatalogItem: Identifiable, Decodable, Hashable {
    var imdbId, id, type, title: String
    var year: Int?
    var rating, runtime: String
    var genres: [String]
    var description, poster, backdrop: String
    var inLibrary, savedLocally: Bool
    var libraryCopies: Int

    var isSeries: Bool { type.lowercased() == "series" }
    var subtitleText: String {
        [year.map(String.init), rating.isEmpty ? nil : "★ \(rating)", runtime.isEmpty ? nil : runtime].compactMap { $0 }.joined(separator: " · ")
    }

    enum CodingKeys: String, CodingKey {
        case imdbId, id, type, title, year, rating, runtime, genres, description, poster, backdrop, inLibrary, savedLocally, libraryCopies
    }

    init(
        imdbId: String, id: String = "", type: String = "movie", title: String, year: Int? = nil,
        rating: String = "", runtime: String = "", genres: [String] = [], description: String = "",
        poster: String = "", backdrop: String = "", inLibrary: Bool = false, savedLocally: Bool = false, libraryCopies: Int = 0
    ) {
        self.imdbId = imdbId; self.id = id.isEmpty ? "imdb:\(imdbId)" : id; self.type = type; self.title = title
        self.year = year; self.rating = rating; self.runtime = runtime; self.genres = genres
        self.description = description; self.poster = poster; self.backdrop = backdrop
        self.inLibrary = inLibrary; self.savedLocally = savedLocally; self.libraryCopies = libraryCopies
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tt = c.str(.imdbId)
        self.init(
            imdbId: tt, id: c.str(.id), type: c.str(.type, "movie"), title: c.str(.title, tt),
            year: c.int(.year), rating: c.flexStr(.rating) ?? "", runtime: c.str(.runtime),
            genres: c.arr(.genres), description: c.str(.description), poster: c.str(.poster), backdrop: c.str(.backdrop),
            inLibrary: c.bool(.inLibrary), savedLocally: c.bool(.savedLocally), libraryCopies: c.int(.libraryCopies, 0)
        )
    }
}

struct CatalogBrowseResult: Decodable, Hashable {
    @Flex<DArr<CatalogItem>> var items: [CatalogItem] = []
    @Flex<DStr> var source = ""
    @FlexOpt<String> var note: String? = nil
    @FlexOpt<String> var error: String? = nil
    /// Similar engine only: the list is not final while series lookup is pending or sources are degraded.
    @Flex<DFalse> var provisional = false
}

struct CatalogEpisode: Identifiable, Decodable, Hashable {
    var id: String
    var season, episode: Int
    var title, overview, released, thumbnail: String
    var inLibrary: Bool

    var code: String { String(format: "S%02dE%02d", season, episode) }
    enum CodingKeys: String, CodingKey { case id, season, episode, title, overview, released, thumbnail, inLibrary }

    init(id: String, season: Int, episode: Int, title: String, overview: String = "", released: String = "", thumbnail: String = "", inLibrary: Bool = false) {
        self.id = id; self.season = season; self.episode = episode; self.title = title
        self.overview = overview; self.released = released; self.thumbnail = thumbnail; self.inLibrary = inLibrary
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let s = c.int(.season, 0), e = c.int(.episode, 0), rawId = c.str(.id)
        self.init(
            id: rawId.isEmpty ? "s\(s)e\(e)" : rawId, season: s, episode: e, title: c.str(.title, "Episode \(e)"),
            overview: c.str(.overview), released: c.str(.released), thumbnail: c.str(.thumbnail), inLibrary: c.bool(.inLibrary)
        )
    }
}

struct CatalogTitleDetail: Identifiable, Decodable, Hashable {
    var imdbId, id, type, title: String
    var year: Int?
    var rating, runtime: String
    var genres: [String]
    var description: String
    var cast, director: [String]
    var poster, backdrop, source: String
    var inLibrary, savedLocally: Bool
    var libraryCopies: Int
    var episodes: [CatalogEpisode]

    var isSeries: Bool { type.lowercased() == "series" || !episodes.isEmpty }
    enum CodingKeys: String, CodingKey {
        case imdbId, id, type, title, year, rating, runtime, genres, description, cast, director
        case poster, backdrop, source, inLibrary, savedLocally, libraryCopies, episodes
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tt = c.str(.imdbId), rawId = c.str(.id)
        imdbId = tt; id = rawId.isEmpty ? "imdb:\(tt)" : rawId
        type = c.str(.type, "movie"); title = c.str(.title, tt)
        year = c.int(.year); rating = c.flexStr(.rating) ?? ""; runtime = c.str(.runtime)
        genres = c.arr(.genres); description = c.str(.description); cast = c.arr(.cast); director = c.arr(.director)
        poster = c.str(.poster); backdrop = c.str(.backdrop); source = c.str(.source)
        inLibrary = c.bool(.inLibrary); savedLocally = c.bool(.savedLocally)
        libraryCopies = c.int(.libraryCopies, 0); episodes = c.arr(.episodes)
    }
}

// MARK: - Active External Playback & Sheet Target State

struct ActiveExternalPlayback: Equatable {
    var token, id, title: String
    var year: Int?
    var provider: String
    var canSaveToPearTube, homeRelayConfigured: Bool
    var isLocalTorrent = false
}

struct ExternalSourcesRequest: Identifiable, Hashable {
    var id = UUID()
    var mediaId, imdbId: String?
    var type, title: String
    var year, season, episode: Int?
    var query: String?

    var subtitle: String {
        let lead = (season != nil && episode != nil) ? String(format: "S%02dE%02d", season ?? 0, episode ?? 0) : year.map(String.init)
        return [lead, (imdbId?.isEmpty == false ? imdbId : nil)].compactMap { $0 }.joined(separator: " · ")
    }
}

// MARK: - LoopbackApi External Streaming & Catalog Bindings

extension LoopbackApi {
    func getExternalConfig() async throws -> ExternalStreamingConfig {
        try await getJSON("v1/external/config", timeout: 15)
    }

    func updateExternalConfig(_ patch: [String: Any]) async throws -> ExternalStreamingConfig {
        try await putJSON("v1/external/config", body: patch, timeout: 20)
    }

    func testExternal(kind: String, id: String? = nil, config: [String: Any]? = nil) async throws -> ExternalTestResult {
        var payload = nonEmptyPayload([("kind", kind), ("id", id)])
        if let config, !config.isEmpty { payload["config"] = config }
        return try await postJSON("v1/external/test", body: payload, timeout: 20)
    }

    func searchExternalStreams(
        id: String? = nil, imdbId: String? = nil, type: String? = nil, title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil, query: String? = nil
    ) async throws -> ExternalSearchResult {
        let req = ExternalSearchRequest(query: query, id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year)
        return (try await postJSON("v1/external/search", body: req.toPayload(), timeout: 25) as ExternalSearchResult).resolvingURLs(resolveStreamURL)
    }

    func playExternal(
        id: String? = nil, imdbId: String? = nil, type: String? = nil, title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil, query: String? = nil,
        preferExternal: Bool = false, candidateId: String? = nil
    ) async throws -> ExternalPlayResult {
        var payload = ExternalSearchRequest(query: query, id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year).toPayload()
        if preferExternal { payload["preferExternal"] = true }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }
        return (try await postJSON("v1/external/play", body: payload, timeout: 45) as ExternalPlayResult).resolvingURLs(resolveStreamURL)
    }

    func prewarmExternal(
        id: String? = nil, imdbId: String? = nil, type: String = "movie", title: String? = nil,
        year: Int? = nil, season: Int? = nil, episode: Int? = nil
    ) async {
        let payload = ExternalSearchRequest(id: id, imdbId: imdbId, type: type, season: season, episode: episode, title: title, year: year).toPayload()
        do { _ = try await requestRaw(method: "POST", path: "v1/external/prewarm", body: payload, timeout: 30) } catch {}
    }

    func resolveExternalCandidate(candidateId: String) async throws -> ExternalPlayResult {
        (try await postJSON("v1/external/resolve", body: ["candidateId": candidateId], timeout: 45) as ExternalPlayResult).resolvingURLs(resolveStreamURL)
    }

    func saveExternalStream(
        token: String? = nil, streamToken: String? = nil, candidateId: String? = nil,
        id: String? = nil, title: String? = nil, year: Int? = nil, target: String? = nil
    ) async throws -> ExternalSaveResult {
        let req = ExternalSaveRequest(token: token, streamToken: streamToken, candidateId: candidateId, id: id, title: title, year: year, target: target)
        return try await postJSON("v1/external/save", body: req.toPayload(), timeout: 30)
    }

    func browseCatalog(type: String = "movie", list: String = "top", genre: String? = nil, query: String? = nil, skip: Int = 0) async throws -> CatalogBrowseResult {
        var queryItems = [URLQueryItem(name: "type", value: type), URLQueryItem(name: "list", value: list)]
        if let g = genre?.trimmingCharacters(in: .whitespacesAndNewlines), !g.isEmpty { queryItems.append(URLQueryItem(name: "genre", value: g)) }
        if let q = query?.trimmingCharacters(in: .whitespacesAndNewlines), !q.isEmpty { queryItems.append(URLQueryItem(name: "q", value: q)) }
        if skip > 0 { queryItems.append(URLQueryItem(name: "skip", value: String(skip))) }
        return try await getJSON("v1/catalog/browse", queryItems: queryItems, timeout: 20)
    }

    func similarCatalog(imdbId: String, type: String? = nil, skip: Int = 0, limit: Int = 24) async throws -> CatalogBrowseResult {
        let clean = imdbId
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "imdb:", with: "", options: [.anchored, .caseInsensitive])
            .split(separator: ":").first.map(String.init) ?? ""
        var queryItems: [URLQueryItem] = []
        if let t = type?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: t.lowercased() == "series" ? "series" : "movie"))
        }
        if skip > 0 { queryItems.append(URLQueryItem(name: "skip", value: String(skip))) }
        if limit > 0 && limit != 24 { queryItems.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await getJSON("v1/catalog/similar", queryItems: queryItems, percentEncodedTail: percentEncodePathSegment(clean), timeout: 20)
    }

    func catalogTitleDetail(imdbId: String, type: String? = nil) async throws -> CatalogTitleDetail {
        var queryItems: [URLQueryItem] = []
        if let type, !type.isEmpty { queryItems.append(URLQueryItem(name: "type", value: type)) }
        return try await getJSON("v1/catalog/title", queryItems: queryItems, percentEncodedTail: percentEncodePathSegment(imdbId), timeout: 20)
    }
}
