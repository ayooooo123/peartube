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
        let typeVal = c.str(.type)
        let rawName = c.str(.name)
        self.id = c.optStr(.id) ?? UUID().uuidString
        self.type = typeVal
        self.name = rawName.isEmpty ? typeVal : rawName
        self.enabled = c.bool(.enabled, true)
        self.priority = c.int(.priority, 0)
        self.baseUrl = c.str(.baseUrl)
        self.autoClearQueue = c.bool(.autoClearQueue)
        self.hasApiKey = c.bool(.hasApiKey)
        self.apiKeyPreview = c.str(.apiKeyPreview)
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
        let typeVal = c.str(.type)
        let rawName = c.str(.name)
        self.id = c.optStr(.id) ?? UUID().uuidString
        self.type = typeVal
        self.preset = c.str(.preset)
        self.name = rawName.isEmpty ? typeVal : rawName
        self.enabled = c.bool(.enabled, true)
        self.priority = c.int(.priority, 0)
        self.url = c.str(.url)
        self.categories = c.str(.categories)
        self.hasApiKey = c.bool(.hasApiKey)
        self.apiKeyPreview = c.str(.apiKeyPreview)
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
        let hostVal = c.str(.host)
        let rawName = c.str(.name)
        let tlsVal = c.bool(.tls, true)
        self.id = c.optStr(.id) ?? UUID().uuidString
        self.name = rawName.isEmpty ? hostVal : rawName
        self.enabled = c.bool(.enabled, true)
        self.host = hostVal
        self.tls = tlsVal
        self.port = c.int(.port, tlsVal ? 563 : 119)
        self.username = c.str(.username)
        self.connections = c.int(.connections, 4)
        self.hasPassword = c.bool(.hasPassword)
    }

    func toPayload(passwordOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "name": name, "enabled": enabled, "host": host, "port": port, "tls": tls, "username": username, "connections": connections]
        appendSecret(&out, key: "password", override: passwordOverride, hasExisting: hasPassword)
        return out
    }
}

struct UsenetBridgeConfig: Decodable, Hashable {
    var enabled = false
    var type = "nzbdav"
    var url = ""
    var hasApiKey = false
    var apiKeyPreview = ""

    enum CodingKeys: String, CodingKey { case enabled, type, url, hasApiKey, apiKeyPreview }

    init(enabled: Bool = false, type: String = "nzbdav", url: String = "", hasApiKey: Bool = false, apiKeyPreview: String = "") {
        self.enabled = enabled; self.type = type; self.url = url; self.hasApiKey = hasApiKey; self.apiKeyPreview = apiKeyPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = c.bool(.enabled)
        self.type = c.str(.type, "nzbdav")
        self.url = c.str(.url)
        self.hasApiKey = c.bool(.hasApiKey)
        self.apiKeyPreview = c.str(.apiKeyPreview)
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "type": type, "url": url]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct UsenetConfig: Decodable, Hashable {
    var servers: [UsenetServerConfig] = []
    var bridge = UsenetBridgeConfig()
    enum CodingKeys: String, CodingKey { case servers, bridge }

    init(servers: [UsenetServerConfig] = [], bridge: UsenetBridgeConfig = UsenetBridgeConfig()) {
        self.servers = servers; self.bridge = bridge
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.servers = c.arr(.servers)
        self.bridge = c.dec(.bridge) ?? UsenetBridgeConfig()
    }
}

struct TorrentEngineConfig: Decodable, Hashable {
    var enabled = true
    var engineUrl = ""
    var cacheMaxMb = 512
    var maxConnections = 64
    var seedingEnabled = false
    var maxUploadKbps = 0
    var seedRatioLimit = 1.0
    var dhtEnabled = true

    enum CodingKeys: String, CodingKey {
        case enabled, engineUrl, cacheMaxMb, maxConnections, seedingEnabled, maxUploadKbps, seedRatioLimit, dhtEnabled
    }

    init(
        enabled: Bool = true, engineUrl: String = "", cacheMaxMb: Int = 512, maxConnections: Int = 64,
        seedingEnabled: Bool = false, maxUploadKbps: Int = 0, seedRatioLimit: Double = 1.0, dhtEnabled: Bool = true
    ) {
        self.enabled = enabled; self.engineUrl = engineUrl; self.cacheMaxMb = cacheMaxMb; self.maxConnections = maxConnections
        self.seedingEnabled = seedingEnabled; self.maxUploadKbps = maxUploadKbps; self.seedRatioLimit = seedRatioLimit; self.dhtEnabled = dhtEnabled
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = c.bool(.enabled, true)
        self.engineUrl = c.str(.engineUrl)
        self.cacheMaxMb = c.int(.cacheMaxMb, 512)
        self.maxConnections = c.int(.maxConnections, 64)
        self.seedingEnabled = c.bool(.seedingEnabled)
        self.maxUploadKbps = c.int(.maxUploadKbps, 0)
        self.seedRatioLimit = c.dbl(.seedRatioLimit, 1.0)
        self.dhtEnabled = c.bool(.dhtEnabled, true)
    }

    func toPayload() -> [String: Any] {
        [
            "enabled": enabled, "engineUrl": engineUrl, "cacheMaxMb": cacheMaxMb,
            "maxConnections": maxConnections, "seedingEnabled": seedingEnabled,
            "maxUploadKbps": maxUploadKbps, "seedRatioLimit": seedRatioLimit, "dhtEnabled": dhtEnabled
        ]
    }
}

struct HomeRelayConfig: Decodable, Hashable {
    var enabled = false
    var url = ""
    var hasApiToken = false
    var apiTokenPreview = ""
    enum CodingKeys: String, CodingKey { case enabled, url, hasApiToken, apiTokenPreview }

    init(enabled: Bool = false, url: String = "", hasApiToken: Bool = false, apiTokenPreview: String = "") {
        self.enabled = enabled; self.url = url; self.hasApiToken = hasApiToken; self.apiTokenPreview = apiTokenPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = c.bool(.enabled)
        self.url = c.str(.url)
        self.hasApiToken = c.bool(.hasApiToken)
        self.apiTokenPreview = c.str(.apiTokenPreview)
    }

    func toPayload(apiTokenOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "url": url]
        appendSecret(&out, key: "apiToken", override: apiTokenOverride, hasExisting: hasApiToken)
        return out
    }
}

struct ExternalRankingConfig: Decodable, Hashable {
    var maxResolution = "2160p"
    var preferCached = true
    var preferHdr = true
    var preferRemux = false
    var maxSizeGb = 0.0
    var minSizeMb = 0.0
    var excludeCam = true
    var exclude3d = true
    var preferredTerms: [String] = []
    var excludedTerms: [String] = []

    enum CodingKeys: String, CodingKey {
        case maxResolution, preferCached, preferHdr, preferRemux
        case maxSizeGb, minSizeMb, excludeCam, exclude3d, preferredTerms, excludedTerms
    }

    init(
        maxResolution: String = "2160p", preferCached: Bool = true, preferHdr: Bool = true, preferRemux: Bool = false,
        maxSizeGb: Double = 0, minSizeMb: Double = 0, excludeCam: Bool = true, exclude3d: Bool = true,
        preferredTerms: [String] = [], excludedTerms: [String] = []
    ) {
        self.maxResolution = maxResolution; self.preferCached = preferCached; self.preferHdr = preferHdr
        self.preferRemux = preferRemux; self.maxSizeGb = maxSizeGb; self.minSizeMb = minSizeMb
        self.excludeCam = excludeCam; self.exclude3d = exclude3d
        self.preferredTerms = preferredTerms; self.excludedTerms = excludedTerms
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.maxResolution = c.str(.maxResolution, "2160p")
        self.preferCached = c.bool(.preferCached, true)
        self.preferHdr = c.bool(.preferHdr, true)
        self.preferRemux = c.bool(.preferRemux)
        self.maxSizeGb = c.dbl(.maxSizeGb, 0)
        self.minSizeMb = c.dbl(.minSizeMb, 0)
        self.excludeCam = c.bool(.excludeCam, true)
        self.exclude3d = c.bool(.exclude3d, true)
        self.preferredTerms = c.arr(.preferredTerms)
        self.excludedTerms = c.arr(.excludedTerms)
    }

    func toPayload() -> [String: Any] {
        [
            "maxResolution": maxResolution, "preferCached": preferCached, "preferHdr": preferHdr,
            "preferRemux": preferRemux, "maxSizeGb": maxSizeGb, "minSizeMb": minSizeMb,
            "excludeCam": excludeCam, "exclude3d": exclude3d,
            "preferredTerms": preferredTerms, "excludedTerms": excludedTerms
        ]
    }
}

struct TorrentCapability: Decodable, Hashable {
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

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let avail = c.bool(.available)
        self.available = avail
        self.mode = c.str(.mode, avail ? "embedded" : "disabled")
        self.enabled = c.bool(.enabled)
        self.engineUrl = c.str(.engineUrl)
        self.activeTorrents = c.int(.activeTorrents, 0)
        self.cacheBytes = c.dbl(.cacheBytes, 0)
        self.cacheMaxBytes = c.dbl(.cacheMaxBytes, 0)
        self.seedingEnabled = c.bool(.seedingEnabled)
    }
}

struct ExternalCapabilities: Decodable, Hashable {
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

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let torrentVal: TorrentCapability = c.dec(.torrent) ?? TorrentCapability()
        self.debridCount = c.int(.debridCount, 0)
        self.indexerCount = c.int(.indexerCount, 0)
        self.usenetReady = c.bool(.usenetReady)
        self.torrent = torrentVal
        self.torrentAvailable = c.bool(.torrentAvailable, torrentVal.available)
        self.torrentMode = c.str(.torrentMode, torrentVal.mode)
        self.p2pMagnetIndex = c.bool(.p2pMagnetIndex)
        self.homeRelayConfigured = c.bool(.homeRelayConfigured)
        self.ready = c.bool(.ready)
    }
}

struct ExternalStreamingConfig: Decodable, Hashable {
    var version = 1
    var allowExternalOverClearnet = false
    var shareMagnetIndex = true
    var hasTmdbApiKey = false
    var tmdbApiKeyPreview = ""
    var debrid: [DebridProviderConfig] = []
    var indexers: [IndexerConfig] = []
    var usenet = UsenetConfig()
    var torrent = TorrentEngineConfig()
    var homeRelay = HomeRelayConfig()
    var ranking = ExternalRankingConfig()
    var updatedAt = 0.0
    var capabilities = ExternalCapabilities()

    enum CodingKeys: String, CodingKey {
        case version, allowExternalOverClearnet, shareMagnetIndex, hasTmdbApiKey, tmdbApiKeyPreview
        case debrid, indexers, usenet, torrent, homeRelay, ranking, updatedAt, capabilities
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.version = c.int(.version, 1)
        self.allowExternalOverClearnet = c.bool(.allowExternalOverClearnet)
        self.shareMagnetIndex = c.bool(.shareMagnetIndex, true)
        self.hasTmdbApiKey = c.bool(.hasTmdbApiKey)
        self.tmdbApiKeyPreview = c.str(.tmdbApiKeyPreview)
        self.debrid = c.arr(.debrid)
        self.indexers = c.arr(.indexers)
        self.usenet = c.dec(.usenet) ?? UsenetConfig()
        self.torrent = c.dec(.torrent) ?? TorrentEngineConfig()
        self.homeRelay = c.dec(.homeRelay) ?? HomeRelayConfig()
        self.ranking = c.dec(.ranking) ?? ExternalRankingConfig()
        self.updatedAt = c.dbl(.updatedAt, 0)
        self.capabilities = c.dec(.capabilities) ?? ExternalCapabilities()
    }
}

// MARK: - Test, Search, Play, Resolve, Save Models

struct ExternalTestResult: Decodable, Hashable {
    var ok: Bool
    var detail: String
    enum CodingKeys: String, CodingKey { case ok, detail, error, message }

    init(ok: Bool, detail: String) { self.ok = ok; self.detail = detail }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = c.bool(.ok)
        self.detail = c.optStr(.detail) ?? c.optStr(.message) ?? c.str(.error)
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
        do {
            let plain = try decoder.singleValueContainer().decode(String.self)
            self.indexer = "Indexer"; self.type = ""; self.message = plain; return
        } catch {}
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.indexer = c.optStr(.indexer) ?? c.optStr(.name) ?? "Indexer"
        self.type = c.str(.type)
        self.message = c.optStr(.error) ?? c.str(.message)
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
        let rawTitle = c.str(.title)
        let rawId = c.flexStr(.id) ?? ""
        let rejectedVal = c.bool(.rejected)
        self.id = rawId.isEmpty ? rawTitle : rawId
        self.title = rawTitle.isEmpty ? "Release" : rawTitle
        self.filename = c.str(.filename)
        self.kind = c.str(.kind, "magnet")
        self.infoHash = c.str(.infoHash)
        self.fileIdx = c.int(.fileIdx)
        self.sizeBytes = c.dbl(.sizeBytes, 0)
        self.seeders = c.int(.seeders, 0)
        self.relays = c.int(.relays, 0)
        self.sourceKind = c.str(.sourceKind)
        self.providerType = c.str(.providerType)
        self.rejected = rejectedVal
        self.playable = c.bool(.playable, !rejectedVal)
        self.indexers = c.arr(.indexers)
        self.trackers = c.arr(.trackers)
        self.cached = c.bool(.cached)
        self.cachedProviders = c.arr(.cachedProviders)
        self.providerHint = c.str(.providerHint)
        self.badges = c.arr(.badges)
        self.resolution = c.str(.resolution)
        self.quality = c.str(.quality)
        self.score = c.dbl(.score, 0)
        self.rejectedReason = c.str(.rejectedReason)
    }
}

struct ExternalMediaEntryPayload: Decodable, Hashable {
    var key, mediaID, title: String
    var size: Double
    var sha256: String
    var local: Bool
    var cachedBytes: Double
    var isPrivate, locked: Bool
    var streamUrl, downloadUrl, magnetUrl, source: String
    var season, episode: Int?
    var seriesKey, baseTitle: String
    var year: String?
    var music: MusicMeta?

    enum CodingKeys: String, CodingKey {
        case key, id, title, size, sha256, local, cachedBytes
        case isPrivate = "private"
        case locked, streamUrl, downloadUrl, magnetUrl, source, season, episode, seriesKey, baseTitle, year, music
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = c.str(.key); self.mediaID = c.str(.id); self.title = c.str(.title)
        self.size = c.dbl(.size, 0); self.sha256 = c.str(.sha256); self.local = c.bool(.local)
        self.cachedBytes = c.dbl(.cachedBytes, 0); self.isPrivate = c.bool(.isPrivate); self.locked = c.bool(.locked)
        self.streamUrl = c.str(.streamUrl); self.downloadUrl = c.str(.downloadUrl)
        self.magnetUrl = c.str(.magnetUrl); self.source = c.str(.source)
        self.season = c.int(.season); self.episode = c.int(.episode)
        self.seriesKey = c.str(.seriesKey); self.baseTitle = c.str(.baseTitle)
        self.year = c.flexStr(.year); self.music = c.dec(.music)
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
    var key, mediaID, title: String
    var size: Double
    var magnetUrl: String
    var relays: Int

    var id: String { !key.isEmpty ? key : (!magnetUrl.isEmpty ? magnetUrl : "\(mediaID):\(title)") }
    enum CodingKeys: String, CodingKey { case key, id, title, size, magnetUrl, relays }

    init(key: String = "", mediaID: String = "", title: String = "", size: Double = 0, magnetUrl: String = "", relays: Int = 0) {
        self.key = key; self.mediaID = mediaID; self.title = title; self.size = size; self.magnetUrl = magnetUrl; self.relays = relays
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = c.str(.key); self.mediaID = c.str(.id); self.title = c.str(.title)
        self.size = c.dbl(.size, 0); self.magnetUrl = c.str(.magnetUrl); self.relays = c.int(.relays, 0)
    }
}

struct ExternalPearTubeHits: Hashable {
    var library: [MediaEntry] = []
    var global: [ExternalGlobalHit] = []
}

struct ExternalSearchCounts: Decodable, Hashable {
    var peartube = 0, p2pMagnets = 0, externalIndexers = 0
    enum CodingKeys: String, CodingKey { case peartube, p2pMagnets, externalIndexers }

    init(peartube: Int = 0, p2pMagnets: Int = 0, externalIndexers: Int = 0) {
        self.peartube = peartube; self.p2pMagnets = p2pMagnets; self.externalIndexers = externalIndexers
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.peartube = c.int(.peartube, 0); self.p2pMagnets = c.int(.p2pMagnets, 0); self.externalIndexers = c.int(.externalIndexers, 0)
    }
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
        let kind = !rawKind.isEmpty ? rawKind : (!c.str(.magnetUrl).isEmpty && c.str(.streamUrl).isEmpty ? "peartube-global" : "peartube-library")
        self.sourceKind = kind
        if kind == "peartube-global" {
            do { self.globalHit = try ExternalGlobalHit(from: decoder) } catch { self.globalHit = nil }
            self.entryPayload = nil
        } else {
            do { self.entryPayload = try ExternalMediaEntryPayload(from: decoder) } catch { self.entryPayload = nil }
            self.globalHit = nil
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
    var library: [ExternalMediaEntryPayload]
    var global: [ExternalGlobalHit]
    enum CodingKeys: String, CodingKey { case library, global }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.library = c.arr(.library); self.global = c.arr(.global)
    }
}

struct ExternalSearchRequest: Hashable {
    var query, id, imdbId, type: String?
    var season, episode: Int?
    var title: String?
    var year: Int?

    init(query: String? = nil, id: String? = nil, imdbId: String? = nil, type: String? = nil, season: Int? = nil, episode: Int? = nil, title: String? = nil, year: Int? = nil) {
        self.query = query; self.id = id; self.imdbId = imdbId; self.type = type
        self.season = season; self.episode = episode; self.title = title; self.year = year
    }

    func toPayload() -> [String: Any] {
        var payload: [String: Any] = [:]
        if let type, !type.isEmpty { payload["type"] = type }
        if let id, !id.isEmpty { payload["id"] = id }
        if let imdbId, !imdbId.isEmpty { payload["imdbId"] = imdbId }
        if let title, !title.isEmpty { payload["title"] = title }
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        if let query, !query.isEmpty { payload["query"] = query }
        return payload
    }
}

struct ExternalSaveRequest: Hashable {
    var token, streamToken, candidateId, id, title: String?
    var year: Int?
    var target: String?

    init(token: String? = nil, streamToken: String? = nil, candidateId: String? = nil, id: String? = nil, title: String? = nil, year: Int? = nil, target: String? = nil) {
        self.token = token; self.streamToken = streamToken; self.candidateId = candidateId
        self.id = id; self.title = title; self.year = year; self.target = target
    }

    func toPayload() -> [String: Any] {
        var payload: [String: Any] = [:]
        if let token, !token.isEmpty { payload["token"] = token }
        if let streamToken, !streamToken.isEmpty { payload["streamToken"] = streamToken }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }
        if let id, !id.isEmpty { payload["id"] = id }
        if let title, !title.isEmpty { payload["title"] = title }
        if let year { payload["year"] = year }
        if let target, !target.isEmpty { payload["target"] = target }
        return payload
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
        let finalLib = !rawLib.isEmpty ? rawLib : decodedHits.compactMap { $0.isGlobal ? nil : $0.entry }
        let finalGlobal = !rawGlobal.isEmpty ? rawGlobal : decodedHits.compactMap { $0.isGlobal ? $0.globalHit : nil }
        let ptHits = ExternalPearTubeHits(library: finalLib, global: finalGlobal)
        let finalHits = !decodedHits.isEmpty ? decodedHits : Self.synthesizeHits(from: ptHits)
        let cands: [ExternalStreamCandidate] = c.arr(.candidates)
        let countsVal: ExternalSearchCounts = c.dec(.counts) ?? Self.synthesizeCounts(peartube: ptHits, hits: finalHits, candidates: cands)
        self.init(
            id: c.str(.id), imdbId: c.str(.imdbId), type: c.str(.type), season: c.int(.season), episode: c.int(.episode),
            query: c.str(.query), peartube: ptHits, peartubeHits: finalHits, candidates: cands, counts: countsVal,
            errors: c.arr(.errors), warnings: c.arr(.warnings), homeRelayConfigured: c.bool(.homeRelayConfigured)
        )
    }

    func resolvingURLs(_ resolveURL: (String) -> String) -> ExternalSearchResult {
        func mapEntry(_ entry: MediaEntry) -> MediaEntry {
            var e = entry; e.streamURL = resolveURL(e.streamURL); e.downloadURL = resolveURL(e.downloadURL); return e
        }
        var out = self
        out.peartube.library = out.peartube.library.map(mapEntry)
        out.peartubeHits = out.peartubeHits.map { hit in
            var h = hit; h.entry = h.entry.map(mapEntry); return h
        }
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
            e.streamURL = resolveURL(e.streamURL)
            e.downloadURL = resolveURL(e.downloadURL)
            out.entry = e
        }
        let cleanDirect = out.directUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDirectHTTP = !out.isPearTube && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        out.streamUrl = hasDirectHTTP ? cleanDirect : resolveURL(out.streamUrl.isEmpty ? (out.entry?.streamURL ?? "") : out.streamUrl)
        out.directUrl = hasDirectHTTP ? cleanDirect : ""
        return out
    }
}

struct ExternalSaveResult: Decodable, Hashable {
    var target: String
    var job: AcquireJob?
    var id, title: String
    enum CodingKeys: String, CodingKey { case target, job, id, title }

    init(target: String = "local", job: AcquireJob? = nil, id: String = "", title: String = "") {
        self.target = target; self.job = job; self.id = id; self.title = title
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.target = c.str(.target, "local"); self.job = c.dec(.job); self.id = c.str(.id); self.title = c.str(.title)
    }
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
        var parts: [String] = []
        if let year { parts.append(String(year)) }
        if !rating.isEmpty { parts.append("★ \(rating)") }
        if !runtime.isEmpty { parts.append(runtime) }
        return parts.joined(separator: " · ")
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
        let tt = c.str(.imdbId), rawId = c.str(.id)
        self.imdbId = tt; self.id = rawId.isEmpty ? "imdb:\(tt)" : rawId
        self.type = c.str(.type, "movie"); self.title = c.str(.title, tt)
        self.year = c.int(.year); self.rating = c.flexStr(.rating) ?? ""
        self.runtime = c.str(.runtime); self.genres = c.arr(.genres)
        self.description = c.str(.description); self.poster = c.str(.poster); self.backdrop = c.str(.backdrop)
        self.inLibrary = c.bool(.inLibrary); self.savedLocally = c.bool(.savedLocally)
        self.libraryCopies = c.int(.libraryCopies, 0)
    }
}

struct CatalogBrowseResult: Decodable, Hashable {
    var items: [CatalogItem]
    var source: String
    var note, error: String?
    /// Similar engine only: the list is not final while series lookup is pending or sources are degraded.
    var provisional: Bool

    enum CodingKeys: String, CodingKey { case items, source, note, error, provisional }

    init(items: [CatalogItem] = [], source: String = "", note: String? = nil, error: String? = nil, provisional: Bool = false) {
        self.items = items; self.source = source; self.note = note; self.error = error; self.provisional = provisional
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.items = c.arr(.items); self.source = c.str(.source)
        self.note = c.optStr(.note); self.error = c.optStr(.error); self.provisional = c.bool(.provisional)
    }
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
        self.id = rawId.isEmpty ? "s\(s)e\(e)" : rawId
        self.season = s; self.episode = e; self.title = c.str(.title, "Episode \(e)")
        self.overview = c.str(.overview); self.released = c.str(.released)
        self.thumbnail = c.str(.thumbnail); self.inLibrary = c.bool(.inLibrary)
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
        self.imdbId = tt; self.id = rawId.isEmpty ? "imdb:\(tt)" : rawId
        self.type = c.str(.type, "movie"); self.title = c.str(.title, tt)
        self.year = c.int(.year); self.rating = c.flexStr(.rating) ?? ""
        self.runtime = c.str(.runtime); self.genres = c.arr(.genres)
        self.description = c.str(.description); self.cast = c.arr(.cast); self.director = c.arr(.director)
        self.poster = c.str(.poster); self.backdrop = c.str(.backdrop); self.source = c.str(.source)
        self.inLibrary = c.bool(.inLibrary); self.savedLocally = c.bool(.savedLocally)
        self.libraryCopies = c.int(.libraryCopies, 0); self.episodes = c.arr(.episodes)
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
        var parts: [String] = []
        if let season, let episode { parts.append(String(format: "S%02dE%02d", season, episode)) }
        else if let year { parts.append(String(year)) }
        if let imdbId, !imdbId.isEmpty { parts.append(imdbId) }
        return parts.joined(separator: " · ")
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
        var payload: [String: Any] = ["kind": kind]
        if let id, !id.isEmpty { payload["id"] = id }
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
