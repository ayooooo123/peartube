// Generated from spec/external-dto.json.
// Do not edit by hand; run `node scripts/gen-external-dtos.mjs`.
import Foundation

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

struct DebridProviderConfig: Identifiable, Decodable, Hashable {
    var id: String
    var type: String
    var name: String
    var enabled: Bool
    var priority: Int
    var baseUrl: String
    var autoClearQueue: Bool
    var hasApiKey: Bool
    var apiKeyPreview: String
    var kindLabel: String { DebridProviderKind(rawValue: type.lowercased())?.label ?? type }
    enum CodingKeys: String, CodingKey { case id, type, name, enabled, priority, baseUrl, autoClearQueue, hasApiKey, apiKeyPreview }
    init(id: String = UUID().uuidString, type: String, name: String = "", enabled: Bool = true, priority: Int = 0, baseUrl: String = "", autoClearQueue: Bool = false, hasApiKey: Bool = false, apiKeyPreview: String = "") {
        self.id = id
        self.type = type
        self.name = name.isEmpty ? (DebridProviderKind(rawValue: type)?.label ?? type) : name
        self.enabled = enabled
        self.priority = priority
        self.baseUrl = baseUrl
        self.autoClearQueue = autoClearQueue
        self.hasApiKey = hasApiKey
        self.apiKeyPreview = apiKeyPreview
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _type = c.str(.type)
        self.init(id: c.optStr(.id) ?? UUID().uuidString, type: _type, name: { let v = c.str(.name); return v.isEmpty ? _type : v }(), enabled: c.bool(.enabled, true), priority: c.int(.priority, 0), baseUrl: c.str(.baseUrl), autoClearQueue: c.bool(.autoClearQueue), hasApiKey: c.bool(.hasApiKey), apiKeyPreview: c.str(.apiKeyPreview))
    }
    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "type": type, "name": name, "enabled": enabled, "priority": priority, "baseUrl": baseUrl, "autoClearQueue": autoClearQueue]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct IndexerConfig: Identifiable, Decodable, Hashable {
    var id: String
    var type: String
    var preset: String
    var name: String
    var enabled: Bool
    var priority: Int
    var url: String
    var categories: String
    var hasApiKey: Bool
    var apiKeyPreview: String
    var kindLabel: String { IndexerKind(rawValue: type.lowercased())?.label ?? type }
    enum CodingKeys: String, CodingKey { case id, type, preset, name, enabled, priority, url, categories, hasApiKey, apiKeyPreview }
    init(id: String = UUID().uuidString, type: String, preset: String = "", name: String = "", enabled: Bool = true, priority: Int = 0, url: String = "", categories: String = "", hasApiKey: Bool = false, apiKeyPreview: String = "") {
        self.id = id
        self.type = type
        self.preset = preset
        self.name = name.isEmpty ? (IndexerKind(rawValue: type)?.label ?? type) : name
        self.enabled = enabled
        self.priority = priority
        self.url = url
        self.categories = categories
        self.hasApiKey = hasApiKey
        self.apiKeyPreview = apiKeyPreview
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _type = c.str(.type)
        self.init(id: c.optStr(.id) ?? UUID().uuidString, type: _type, preset: c.str(.preset), name: { let v = c.str(.name); return v.isEmpty ? _type : v }(), enabled: c.bool(.enabled, true), priority: c.int(.priority, 0), url: c.str(.url), categories: c.str(.categories), hasApiKey: c.bool(.hasApiKey), apiKeyPreview: c.str(.apiKeyPreview))
    }
    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "type": type, "preset": preset, "name": name, "enabled": enabled, "priority": priority, "url": url, "categories": categories]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct UsenetServerConfig: Identifiable, Decodable, Hashable {
    var id: String
    var name: String
    var enabled: Bool
    var host: String
    var port: Int
    var tls: Bool
    var username: String
    var connections: Int
    var hasPassword: Bool
    enum CodingKeys: String, CodingKey { case id, name, enabled, host, port, tls, username, connections, hasPassword }
    init(id: String = UUID().uuidString, name: String = "", enabled: Bool = true, host: String = "", port: Int = 563, tls: Bool = true, username: String = "", connections: Int = 4, hasPassword: Bool = false) {
        self.id = id
        self.name = name.isEmpty ? (host) : name
        self.enabled = enabled
        self.host = host
        self.port = port
        self.tls = tls
        self.username = username
        self.connections = connections
        self.hasPassword = hasPassword
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _host = c.str(.host)
        let _tls: Bool = c.bool(.tls, true)
        self.init(id: c.optStr(.id) ?? UUID().uuidString, name: { let v = c.str(.name); return v.isEmpty ? _host : v }(), enabled: c.bool(.enabled, true), host: _host, port: c.int(.port, _tls ? 563 : 119), tls: _tls, username: c.str(.username), connections: c.int(.connections, 4), hasPassword: c.bool(.hasPassword))
    }
    func toPayload(passwordOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["id": id, "name": name, "enabled": enabled, "host": host, "port": port, "tls": tls, "username": username, "connections": connections]
        appendSecret(&out, key: "password", override: passwordOverride, hasExisting: hasPassword)
        return out
    }
}

struct UsenetBridgeConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DFalse> var enabled: Bool = false
    @Flex<DNzbdav> var type: String = "nzbdav"
    @Flex<DStr> var url: String = ""
    @Flex<DFalse> var hasApiKey: Bool = false
    @Flex<DStr> var apiKeyPreview: String = ""
    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "type": type, "url": url]
        appendSecret(&out, key: "apiKey", override: apiKeyOverride, hasExisting: hasApiKey)
        return out
    }
}

struct UsenetConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DArr<UsenetServerConfig>> var servers: [UsenetServerConfig] = []
    @FlexObj var bridge: UsenetBridgeConfig = UsenetBridgeConfig()
}

struct TorrentEngineConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DTrue> var enabled: Bool = true
    @Flex<DStr> var engineUrl: String = ""
    @Flex<D512> var cacheMaxMb: Int = 512
    @Flex<D64> var maxConnections: Int = 64
    @Flex<DFalse> var seedingEnabled: Bool = false
    @Flex<DZero> var maxUploadKbps: Int = 0
    @Flex<DOneD> var seedRatioLimit: Double = 1.0
    @Flex<DTrue> var dhtEnabled: Bool = true
    func toPayload() -> [String: Any] { ["enabled": enabled, "engineUrl": engineUrl, "cacheMaxMb": cacheMaxMb, "maxConnections": maxConnections, "seedingEnabled": seedingEnabled, "maxUploadKbps": maxUploadKbps, "seedRatioLimit": seedRatioLimit, "dhtEnabled": dhtEnabled] }
}

struct HomeRelayConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<DFalse> var enabled: Bool = false
    @Flex<DStr> var url: String = ""
    @Flex<DFalse> var hasApiToken: Bool = false
    @Flex<DStr> var apiTokenPreview: String = ""
    func toPayload(apiTokenOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = ["enabled": enabled, "url": url]
        appendSecret(&out, key: "apiToken", override: apiTokenOverride, hasExisting: hasApiToken)
        return out
    }
}

struct ExternalRankingConfig: Decodable, Hashable, DefaultInitializable {
    @Flex<D2160p> var maxResolution: String = "2160p"
    @Flex<DTrue> var preferCached: Bool = true
    @Flex<DTrue> var preferHdr: Bool = true
    @Flex<DFalse> var preferRemux: Bool = false
    @Flex<DZeroD> var maxSizeGb: Double = 0.0
    @Flex<DZeroD> var minSizeMb: Double = 0.0
    @Flex<DTrue> var excludeCam: Bool = true
    @Flex<DTrue> var exclude3d: Bool = true
    @Flex<DArr<String>> var preferredTerms: [String] = []
    @Flex<DArr<String>> var excludedTerms: [String] = []
    func toPayload() -> [String: Any] { ["maxResolution": maxResolution, "preferCached": preferCached, "preferHdr": preferHdr, "preferRemux": preferRemux, "maxSizeGb": maxSizeGb, "minSizeMb": minSizeMb, "excludeCam": excludeCam, "exclude3d": exclude3d, "preferredTerms": preferredTerms, "excludedTerms": excludedTerms] }
}

struct TorrentCapability: Decodable, Hashable, DefaultInitializable {
    var available: Bool = false
    var mode: String = "disabled"
    var enabled: Bool = false
    var engineUrl: String = ""
    var activeTorrents: Int = 0
    var cacheBytes: Double = 0.0
    var cacheMaxBytes: Double = 0.0
    var seedingEnabled: Bool = false
    enum CodingKeys: String, CodingKey { case available, mode, enabled, engineUrl, activeTorrents, cacheBytes, cacheMaxBytes, seedingEnabled }
    init(available: Bool = false, mode: String = "disabled", enabled: Bool = false, engineUrl: String = "", activeTorrents: Int = 0, cacheBytes: Double = 0.0, cacheMaxBytes: Double = 0.0, seedingEnabled: Bool = false) {
        self.available = available
        self.mode = mode
        self.enabled = enabled
        self.engineUrl = engineUrl
        self.activeTorrents = activeTorrents
        self.cacheBytes = cacheBytes
        self.cacheMaxBytes = cacheMaxBytes
        self.seedingEnabled = seedingEnabled
    }
    init() { self.init(available: false) }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _avail: Bool = c.bool(.available)
        self.init(available: _avail, mode: c.str(.mode, _avail ? "embedded" : "disabled"), enabled: c.bool(.enabled), engineUrl: c.str(.engineUrl), activeTorrents: c.int(.activeTorrents, 0), cacheBytes: c.dbl(.cacheBytes, 0), cacheMaxBytes: c.dbl(.cacheMaxBytes, 0), seedingEnabled: c.bool(.seedingEnabled))
    }
}

struct ExternalCapabilities: Decodable, Hashable, DefaultInitializable {
    var debridCount: Int = 0
    var indexerCount: Int = 0
    var usenetReady: Bool = false
    var torrent: TorrentCapability = TorrentCapability()
    var torrentAvailable: Bool = false
    var torrentMode: String = "disabled"
    var p2pMagnetIndex: Bool = false
    var homeRelayConfigured: Bool = false
    var ready: Bool = false
    enum CodingKeys: String, CodingKey { case debridCount, indexerCount, usenetReady, torrent, torrentAvailable, torrentMode, p2pMagnetIndex, homeRelayConfigured, ready }
    init(debridCount: Int = 0, indexerCount: Int = 0, usenetReady: Bool = false, torrent: TorrentCapability = TorrentCapability(), torrentAvailable: Bool? = nil, torrentMode: String? = nil, p2pMagnetIndex: Bool = false, homeRelayConfigured: Bool = false, ready: Bool = false) {
        self.debridCount = debridCount
        self.indexerCount = indexerCount
        self.usenetReady = usenetReady
        self.torrent = torrent
        self.torrentAvailable = torrentAvailable ?? (torrent.available)
        self.torrentMode = torrentMode ?? (torrent.mode)
        self.p2pMagnetIndex = p2pMagnetIndex
        self.homeRelayConfigured = homeRelayConfigured
        self.ready = ready
    }
    init() { self.init(debridCount: 0) }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _tv: TorrentCapability = c.dec(.torrent) ?? TorrentCapability()
        self.init(debridCount: c.int(.debridCount, 0), indexerCount: c.int(.indexerCount, 0), usenetReady: c.bool(.usenetReady), torrent: _tv, torrentAvailable: c.bool(.torrentAvailable, _tv.available), torrentMode: c.str(.torrentMode, _tv.mode), p2pMagnetIndex: c.bool(.p2pMagnetIndex), homeRelayConfigured: c.bool(.homeRelayConfigured), ready: c.bool(.ready))
    }
}

struct ExternalStreamingConfig: Decodable, Hashable {
    @Flex<DOne> var version: Int = 1
    @Flex<DFalse> var allowExternalOverClearnet: Bool = false
    @Flex<DTrue> var shareMagnetIndex: Bool = true
    @Flex<DFalse> var hasTmdbApiKey: Bool = false
    @Flex<DStr> var tmdbApiKeyPreview: String = ""
    @Flex<DArr<DebridProviderConfig>> var debrid: [DebridProviderConfig] = []
    @Flex<DArr<IndexerConfig>> var indexers: [IndexerConfig] = []
    @FlexObj var usenet: UsenetConfig = UsenetConfig()
    @FlexObj var torrent: TorrentEngineConfig = TorrentEngineConfig()
    @FlexObj var homeRelay: HomeRelayConfig = HomeRelayConfig()
    @FlexObj var ranking: ExternalRankingConfig = ExternalRankingConfig()
    @Flex<DZeroD> var updatedAt: Double = 0.0
    @FlexObj var capabilities: ExternalCapabilities = ExternalCapabilities()
}

struct ExternalTestResult: Decodable, Hashable {
    var ok: Bool
    var detail: String
    enum CodingKeys: String, CodingKey { case ok, detail, error, message }
    init(ok: Bool, detail: String) {
        self.ok = ok
        self.detail = detail
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(ok: c.bool(.ok), detail: c.optStr(.detail) ?? c.optStr(.message) ?? c.str(.error))
    }
}

struct ExternalIndexerError: Identifiable, Decodable, Hashable {
    var indexer: String
    var type: String
    var message: String
    var id: String { "\(indexer)|\(type)|\(message)" }
    enum CodingKeys: String, CodingKey { case indexer, type, message, name, error }
    init(indexer: String = "", type: String = "", message: String = "") {
        self.indexer = indexer
        self.type = type
        self.message = message
    }
    init(from decoder: Decoder) throws {
        if let plain = trySingleDecode(try decoder.singleValueContainer(), String.self) { self.init(indexer: "Indexer", type: "", message: plain); return }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(indexer: c.optStr(.indexer) ?? c.optStr(.name) ?? "Indexer", type: c.str(.type), message: c.optStr(.error) ?? c.str(.message))
    }
}

struct ExternalStreamCandidate: Identifiable, Decodable, Hashable {
    var id: String
    var title: String
    var filename: String
    var kind: String
    var infoHash: String
    var fileIdx: Int?
    var sizeBytes: Double
    var seeders: Int
    var relays: Int
    var sourceKind: String
    var providerType: String
    var playable: Bool
    var cached: Bool
    var cachedProviders: [String]
    var providerHint: String
    var indexers: [String]
    var trackers: [String]
    var badges: [String]
    var score: Double
    var rejected: Bool
    var rejectedReason: String
    var resolution: String
    var quality: String
    enum CodingKeys: String, CodingKey { case id, title, filename, kind, infoHash, fileIdx, sizeBytes, seeders, relays, sourceKind, providerType, playable, cached, cachedProviders, providerHint, indexers, trackers, badges, score, rejected, rejectedReason, resolution, quality }
    init(id: String = "", title: String = "", filename: String = "", kind: String = "magnet", infoHash: String = "", fileIdx: Int? = nil, sizeBytes: Double = 0.0, seeders: Int = 0, relays: Int = 0, sourceKind: String = "", providerType: String = "", playable: Bool? = nil, cached: Bool = false, cachedProviders: [String] = [], providerHint: String = "", indexers: [String] = [], trackers: [String] = [], badges: [String] = [], score: Double = 0.0, rejected: Bool = false, rejectedReason: String = "", resolution: String = "", quality: String = "") {
        self.id = id
        self.title = title
        self.filename = filename
        self.kind = kind
        self.infoHash = infoHash
        self.fileIdx = fileIdx
        self.sizeBytes = sizeBytes
        self.seeders = seeders
        self.relays = relays
        self.sourceKind = sourceKind
        self.providerType = providerType
        self.playable = playable ?? (!rejected)
        self.cached = cached
        self.cachedProviders = cachedProviders
        self.providerHint = providerHint
        self.indexers = indexers
        self.trackers = trackers
        self.badges = badges
        self.score = score
        self.rejected = rejected
        self.rejectedReason = rejectedReason
        self.resolution = resolution
        self.quality = quality
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _rawTitle = c.str(.title)
        let _rawId = c.flexStr(.id) ?? ""
        let _rej = c.bool(.rejected)
        self.init(id: _rawId.isEmpty ? _rawTitle : _rawId, title: _rawTitle.isEmpty ? "Release" : _rawTitle, filename: c.str(.filename), kind: c.str(.kind, "magnet"), infoHash: c.str(.infoHash), fileIdx: c.int(.fileIdx), sizeBytes: c.dbl(.sizeBytes, 0), seeders: c.int(.seeders, 0), relays: c.int(.relays, 0), sourceKind: c.str(.sourceKind), providerType: c.str(.providerType), playable: c.bool(.playable, !_rej), cached: c.bool(.cached), cachedProviders: c.arr(.cachedProviders), providerHint: c.str(.providerHint), indexers: c.arr(.indexers), trackers: c.arr(.trackers), badges: c.arr(.badges), score: c.dbl(.score, 0), rejected: _rej, rejectedReason: c.str(.rejectedReason), resolution: c.str(.resolution), quality: c.str(.quality))
    }
}

struct ExternalGlobalHit: Identifiable, Decodable, Hashable {
    @Flex<DStr> var key: String = ""
    @Flex<DStr> var mediaID: String = ""
    @Flex<DStr> var title: String = ""
    @Flex<DStr> var magnetUrl: String = ""
    @Flex<DZeroD> var size: Double = 0.0
    @Flex<DZero> var relays: Int = 0
    var id: String { !key.isEmpty ? key : (!magnetUrl.isEmpty ? magnetUrl : "\(mediaID):\(title)") }
    enum CodingKeys: String, CodingKey { case key, mediaID = "id", title, magnetUrl, size, relays }
}

struct ExternalSearchCounts: Decodable, Hashable {
    @Flex<DZero> var peartube: Int = 0
    @Flex<DZero> var p2pMagnets: Int = 0
    @Flex<DZero> var externalIndexers: Int = 0
}

struct ExternalMediaEntryPayload: Decodable, Hashable {
    @Flex<DStr> var key: String = ""
    @Flex<DStr> var mediaID: String = ""
    @Flex<DStr> var title: String = ""
    @Flex<DZeroD> var size: Double = 0.0
    @Flex<DStr> var sha256: String = ""
    @Flex<DFalse> var local: Bool = false
    @Flex<DZeroD> var cachedBytes: Double = 0.0
    @Flex<DFalse> var isPrivate: Bool = false
    @Flex<DFalse> var locked: Bool = false
    @Flex<DStr> var streamUrl: String = ""
    @Flex<DStr> var downloadUrl: String = ""
    @Flex<DStr> var magnetUrl: String = ""
    @Flex<DStr> var source: String = ""
    @FlexOpt<Int> var season: Int? = nil
    @FlexOpt<Int> var episode: Int? = nil
    @Flex<DStr> var seriesKey: String = ""
    @Flex<DStr> var baseTitle: String = ""
    @FlexOpt<String> var year: String? = nil
    var music: MusicMeta? = nil
    enum CodingKeys: String, CodingKey { case key, mediaID = "id", title, size, sha256, local, cachedBytes, isPrivate = "private", locked, streamUrl, downloadUrl, magnetUrl, source, season, episode, seriesKey, baseTitle, year, music }
}

struct ExternalPearTubeHits: Hashable {
    var library: [MediaEntry] = []
    var global: [ExternalGlobalHit] = []
}

struct ExternalSearchRequest: Hashable {
    var query: String? = nil
    var id: String? = nil
    var imdbId: String? = nil
    var type: String? = nil
    var season: Int? = nil
    var episode: Int? = nil
    var title: String? = nil
    var year: Int? = nil
    func toPayload() -> [String: Any] { nonEmptyPayload([("type", type), ("id", id), ("imdbId", imdbId), ("title", title), ("year", year), ("season", season), ("episode", episode), ("query", query)]) }
}

struct ExternalSaveRequest: Hashable {
    var token: String? = nil
    var streamToken: String? = nil
    var candidateId: String? = nil
    var id: String? = nil
    var title: String? = nil
    var year: Int? = nil
    var target: String? = nil
    func toPayload() -> [String: Any] { nonEmptyPayload([("token", token), ("streamToken", streamToken), ("candidateId", candidateId), ("id", id), ("title", title), ("year", year), ("target", target)]) }
}

struct ExternalSearchResult: Hashable {
    var id: String
    var imdbId: String
    var type: String
    var season: Int?
    var episode: Int?
    var query: String
    var peartube: ExternalPearTubeHits
    var peartubeHits: [ExternalPearTubeHit]
    var candidates: [ExternalStreamCandidate]
    var counts: ExternalSearchCounts
    var errors: [ExternalIndexerError]
    var warnings: [String]
    var homeRelayConfigured: Bool
    enum CodingKeys: String, CodingKey { case id, imdbId, type, season, episode, query, peartube, peartubeHits, candidates, counts, errors, warnings, homeRelayConfigured }
    init(id: String = "", imdbId: String = "", type: String = "", season: Int? = nil, episode: Int? = nil, query: String = "", peartube: ExternalPearTubeHits = ExternalPearTubeHits(), peartubeHits: [ExternalPearTubeHit]? = nil, candidates: [ExternalStreamCandidate] = [], counts: ExternalSearchCounts? = nil, errors: [ExternalIndexerError] = [], warnings: [String] = [], homeRelayConfigured: Bool = false) {
        self.id = id
        self.imdbId = imdbId
        self.type = type
        self.season = season
        self.episode = episode
        self.query = query
        self.peartube = peartube
        self.peartubeHits = peartubeHits ?? (Self.synthesizeHits(from: peartube))
        self.candidates = candidates
        self.counts = counts ?? (Self.synthesizeCounts(peartube: peartube, hits: self.peartubeHits, candidates: candidates))
        self.errors = errors
        self.warnings = warnings
        self.homeRelayConfigured = homeRelayConfigured
    }
}

struct ExternalPlayResult: Hashable {
    var mode: String
    var kind: String
    var source: String
    var entry: MediaEntry?
    var token: String
    var streamToken: String
    var streamUrl: String
    var directUrl: String
    var filename: String
    var sizeBytes: Double
    var provider: String
    var candidate: ExternalStreamCandidate?
    var candidates: [ExternalStreamCandidate]
    var errors: [ExternalIndexerError]
    var canSaveToPearTube: Bool
    var canSave: Bool
    var cached: Bool
    var homeRelayConfigured: Bool
    var isPearTube: Bool { mode.lowercased() == "peartube" || kind.lowercased() == "peartube" }
    var effectiveToken: String { token.isEmpty ? streamToken : token }
    var effectiveCanSave: Bool { canSaveToPearTube || canSave }
    enum CodingKeys: String, CodingKey { case mode, kind, source, entry, token, streamToken, streamUrl, directUrl, filename, sizeBytes, provider, candidate, candidates, errors, canSaveToPearTube, canSave, cached, homeRelayConfigured }
    init(mode: String, kind: String? = nil, source: String, entry: MediaEntry?, token: String, streamToken: String? = nil, streamUrl: String, directUrl: String = "", filename: String, sizeBytes: Double, provider: String, candidate: ExternalStreamCandidate?, candidates: [ExternalStreamCandidate], errors: [ExternalIndexerError], canSaveToPearTube: Bool, canSave: Bool? = nil, cached: Bool = false, homeRelayConfigured: Bool) {
        self.mode = mode
        self.kind = kind ?? (mode.lowercased() == "peartube" ? "peartube" : "stream")
        self.source = source
        self.entry = entry
        self.token = token
        self.streamToken = streamToken ?? (token)
        self.streamUrl = streamUrl
        self.directUrl = directUrl
        self.filename = filename
        self.sizeBytes = sizeBytes
        self.provider = provider
        self.candidate = candidate
        self.candidates = candidates
        self.errors = errors
        self.canSaveToPearTube = canSaveToPearTube
        self.canSave = canSave ?? (canSaveToPearTube)
        self.cached = cached
        self.homeRelayConfigured = homeRelayConfigured
    }
}

struct ExternalSaveResult: Decodable, Hashable {
    @Flex<DLocal> var target: String = "local"
    @Flex<DStr> var id: String = ""
    @Flex<DStr> var title: String = ""
    var job: AcquireJob? = nil
}

struct CatalogItem: Identifiable, Decodable, Hashable {
    var imdbId: String
    var id: String
    var type: String
    var title: String
    var year: Int?
    var rating: String
    var runtime: String
    var genres: [String]
    var description: String
    var poster: String
    var backdrop: String
    var inLibrary: Bool
    var savedLocally: Bool
    var libraryCopies: Int
    var isSeries: Bool { type.lowercased() == "series" }
    var subtitleText: String { [year.map(String.init), rating.isEmpty ? nil : "★ \(rating)", runtime.isEmpty ? nil : runtime].compactMap { $0 }.joined(separator: " · ") }
    enum CodingKeys: String, CodingKey { case imdbId, id, type, title, year, rating, runtime, genres, description, poster, backdrop, inLibrary, savedLocally, libraryCopies }
    init(imdbId: String, id: String = "", type: String = "movie", title: String, year: Int? = nil, rating: String = "", runtime: String = "", genres: [String] = [], description: String = "", poster: String = "", backdrop: String = "", inLibrary: Bool = false, savedLocally: Bool = false, libraryCopies: Int = 0) {
        self.imdbId = imdbId
        self.id = id.isEmpty ? ("imdb:\(imdbId)") : id
        self.type = type
        self.title = title
        self.year = year
        self.rating = rating
        self.runtime = runtime
        self.genres = genres
        self.description = description
        self.poster = poster
        self.backdrop = backdrop
        self.inLibrary = inLibrary
        self.savedLocally = savedLocally
        self.libraryCopies = libraryCopies
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _tt: String = c.str(.imdbId)
        self.init(imdbId: _tt, id: c.str(.id), type: c.str(.type, "movie"), title: c.str(.title, _tt), year: c.int(.year), rating: c.flexStr(.rating) ?? "", runtime: c.str(.runtime), genres: c.arr(.genres), description: c.str(.description), poster: c.str(.poster), backdrop: c.str(.backdrop), inLibrary: c.bool(.inLibrary), savedLocally: c.bool(.savedLocally), libraryCopies: c.int(.libraryCopies, 0))
    }
}

struct CatalogBrowseResult: Decodable, Hashable {
    @Flex<DArr<CatalogItem>> var items: [CatalogItem] = []
    @Flex<DStr> var source: String = ""
    @FlexOpt<String> var note: String? = nil
    @FlexOpt<String> var error: String? = nil
    @Flex<DFalse> var provisional: Bool = false
}

struct CatalogEpisode: Identifiable, Decodable, Hashable {
    var id: String
    var season: Int
    var episode: Int
    var title: String
    var overview: String
    var released: String
    var thumbnail: String
    var inLibrary: Bool
    var code: String { String(format: "S%02dE%02d", season, episode) }
    enum CodingKeys: String, CodingKey { case id, season, episode, title, overview, released, thumbnail, inLibrary }
    init(id: String, season: Int, episode: Int, title: String, overview: String = "", released: String = "", thumbnail: String = "", inLibrary: Bool = false) {
        self.id = id
        self.season = season
        self.episode = episode
        self.title = title
        self.overview = overview
        self.released = released
        self.thumbnail = thumbnail
        self.inLibrary = inLibrary
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _s: Int = c.int(.season, 0)
        let _e: Int = c.int(.episode, 0)
        self.init(id: c.str(.id).isEmpty ? "s\(_s)e\(_e)" : c.str(.id), season: _s, episode: _e, title: c.str(.title, "Episode \(_e)"), overview: c.str(.overview), released: c.str(.released), thumbnail: c.str(.thumbnail), inLibrary: c.bool(.inLibrary))
    }
}

struct CatalogTitleDetail: Identifiable, Decodable, Hashable {
    var imdbId: String
    var id: String
    var type: String
    var title: String
    var year: Int?
    var rating: String
    var runtime: String
    var genres: [String]
    var description: String
    var cast: [String]
    var director: [String]
    var poster: String
    var backdrop: String
    var source: String
    var inLibrary: Bool
    var savedLocally: Bool
    var libraryCopies: Int
    var episodes: [CatalogEpisode]
    var isSeries: Bool { type.lowercased() == "series" || !episodes.isEmpty }
    enum CodingKeys: String, CodingKey { case imdbId, id, type, title, year, rating, runtime, genres, description, cast, director, poster, backdrop, source, inLibrary, savedLocally, libraryCopies, episodes }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let _tt: String = c.str(.imdbId)
        self.imdbId = _tt
        self.id = c.str(.id).isEmpty ? "imdb:\(_tt)" : c.str(.id)
        self.type = c.str(.type, "movie")
        self.title = c.str(.title, _tt)
        self.year = c.int(.year)
        self.rating = c.flexStr(.rating) ?? ""
        self.runtime = c.str(.runtime)
        self.genres = c.arr(.genres)
        self.description = c.str(.description)
        self.cast = c.arr(.cast)
        self.director = c.arr(.director)
        self.poster = c.str(.poster)
        self.backdrop = c.str(.backdrop)
        self.source = c.str(.source)
        self.inLibrary = c.bool(.inLibrary)
        self.savedLocally = c.bool(.savedLocally)
        self.libraryCopies = c.int(.libraryCopies, 0)
        self.episodes = c.arr(.episodes)
    }
}
