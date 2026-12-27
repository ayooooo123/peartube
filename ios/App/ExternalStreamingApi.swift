import Foundation

// MARK: - Provider & Indexer Enums

enum DebridProviderKind: String, CaseIterable, Identifiable, Codable, Hashable {
    case realdebrid
    case torbox
    case alldebrid
    case premiumize
    case debridlink
    case torrin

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
    case stremio
    case torznab
    case newznab
    case zilean
    case nyaa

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

    var needsApiKey: Bool {
        self == .torznab || self == .newznab
    }
}

enum UsenetBridgeKind: String, CaseIterable, Identifiable, Codable, Hashable {
    case nzbdav
    case altmount
    case sabnzbd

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
    case r2160p = "2160p"
    case r1080p = "1080p"
    case r720p = "720p"
    case r480p = "480p"

    var id: String { rawValue }

    var label: String {
        switch self {
        case .r2160p: return "4K (2160p)"
        case .r1080p: return "1080p"
        case .r720p: return "720p"
        case .r480p: return "480p"
        }
    }
}

// MARK: - External Streaming Config Models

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

    var kindLabel: String {
        DebridProviderKind(rawValue: type.lowercased())?.label ?? type
    }

    enum CodingKeys: String, CodingKey {
        case id, type, name, enabled, priority, baseUrl, autoClearQueue, hasApiKey, apiKeyPreview
    }

    init(
        id: String = UUID().uuidString,
        type: String,
        name: String = "",
        enabled: Bool = true,
        priority: Int = 0,
        baseUrl: String = "",
        autoClearQueue: Bool = false,
        hasApiKey: Bool = false,
        apiKeyPreview: String = ""
    ) {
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
        let typeVal = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? ""
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.type = typeVal
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        self.name = rawName.isEmpty ? typeVal : rawName
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        self.priority = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .priority))?.value ?? 0
        self.baseUrl = (try? c.decodeIfPresent(String.self, forKey: .baseUrl)) ?? ""
        self.autoClearQueue = (try? c.decodeIfPresent(Bool.self, forKey: .autoClearQueue)) ?? false
        self.hasApiKey = (try? c.decodeIfPresent(Bool.self, forKey: .hasApiKey)) ?? false
        self.apiKeyPreview = (try? c.decodeIfPresent(String.self, forKey: .apiKeyPreview)) ?? ""
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "id": id,
            "type": type,
            "name": name,
            "enabled": enabled,
            "priority": priority,
            "baseUrl": baseUrl,
            "autoClearQueue": autoClearQueue
        ]
        if let key = apiKeyOverride {
            out["apiKey"] = key
        } else if hasApiKey {
            out["apiKey"] = "__KEEP__"
        }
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

    var kindLabel: String {
        IndexerKind(rawValue: type.lowercased())?.label ?? type
    }

    enum CodingKeys: String, CodingKey {
        case id, type, preset, name, enabled, priority, url, categories, hasApiKey, apiKeyPreview
    }

    init(
        id: String = UUID().uuidString,
        type: String,
        preset: String = "",
        name: String = "",
        enabled: Bool = true,
        priority: Int = 0,
        url: String = "",
        categories: String = "",
        hasApiKey: Bool = false,
        apiKeyPreview: String = ""
    ) {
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
        let typeVal = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? ""
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.type = typeVal
        self.preset = (try? c.decodeIfPresent(String.self, forKey: .preset)) ?? ""
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        self.name = rawName.isEmpty ? typeVal : rawName
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        self.priority = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .priority))?.value ?? 0
        self.url = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
        self.categories = (try? c.decodeIfPresent(String.self, forKey: .categories)) ?? ""
        self.hasApiKey = (try? c.decodeIfPresent(Bool.self, forKey: .hasApiKey)) ?? false
        self.apiKeyPreview = (try? c.decodeIfPresent(String.self, forKey: .apiKeyPreview)) ?? ""
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "id": id,
            "type": type,
            "preset": preset,
            "name": name,
            "enabled": enabled,
            "priority": priority,
            "url": url,
            "categories": categories
        ]
        if let key = apiKeyOverride {
            out["apiKey"] = key
        } else if hasApiKey {
            out["apiKey"] = "__KEEP__"
        }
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

    enum CodingKeys: String, CodingKey {
        case id, name, enabled, host, port, tls, username, connections, hasPassword
    }

    init(
        id: String = UUID().uuidString,
        name: String = "",
        enabled: Bool = true,
        host: String = "",
        port: Int = 563,
        tls: Bool = true,
        username: String = "",
        connections: Int = 4,
        hasPassword: Bool = false
    ) {
        self.id = id
        self.name = name.isEmpty ? host : name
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
        let hostVal = (try? c.decodeIfPresent(String.self, forKey: .host)) ?? ""
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        let rawName = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? ""
        self.name = rawName.isEmpty ? hostVal : rawName
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        self.host = hostVal
        self.tls = (try? c.decodeIfPresent(Bool.self, forKey: .tls)) ?? true
        self.port = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .port))?.value ?? (self.tls ? 563 : 119)
        self.username = (try? c.decodeIfPresent(String.self, forKey: .username)) ?? ""
        self.connections = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .connections))?.value ?? 4
        self.hasPassword = (try? c.decodeIfPresent(Bool.self, forKey: .hasPassword)) ?? false
    }

    func toPayload(passwordOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "id": id,
            "name": name,
            "enabled": enabled,
            "host": host,
            "port": port,
            "tls": tls,
            "username": username,
            "connections": connections
        ]
        if let pw = passwordOverride {
            out["password"] = pw
        } else if hasPassword {
            out["password"] = "__KEEP__"
        }
        return out
    }
}

struct UsenetBridgeConfig: Decodable, Hashable {
    var enabled: Bool = false
    var type: String = "nzbdav"
    var url: String = ""
    var hasApiKey: Bool = false
    var apiKeyPreview: String = ""

    enum CodingKeys: String, CodingKey {
        case enabled, type, url, hasApiKey, apiKeyPreview
    }

    init(enabled: Bool = false, type: String = "nzbdav", url: String = "", hasApiKey: Bool = false, apiKeyPreview: String = "") {
        self.enabled = enabled
        self.type = type
        self.url = url
        self.hasApiKey = hasApiKey
        self.apiKeyPreview = apiKeyPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? "nzbdav"
        self.url = (try? c.decodeIfPresent(String.self, forKey: .url)) ?? ""
        self.hasApiKey = (try? c.decodeIfPresent(Bool.self, forKey: .hasApiKey)) ?? false
        self.apiKeyPreview = (try? c.decodeIfPresent(String.self, forKey: .apiKeyPreview)) ?? ""
    }

    func toPayload(apiKeyOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "enabled": enabled,
            "type": type,
            "url": url
        ]
        if let key = apiKeyOverride {
            out["apiKey"] = key
        } else if hasApiKey {
            out["apiKey"] = "__KEEP__"
        }
        return out
    }
}

struct UsenetConfig: Decodable, Hashable {
    var servers: [UsenetServerConfig] = []
    var bridge: UsenetBridgeConfig = UsenetBridgeConfig()

    enum CodingKeys: String, CodingKey {
        case servers, bridge
    }

    init(servers: [UsenetServerConfig] = [], bridge: UsenetBridgeConfig = UsenetBridgeConfig()) {
        self.servers = servers
        self.bridge = bridge
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.servers = (try? c.decodeIfPresent([UsenetServerConfig].self, forKey: .servers)) ?? []
        self.bridge = (try? c.decodeIfPresent(UsenetBridgeConfig.self, forKey: .bridge)) ?? UsenetBridgeConfig()
    }
}

struct TorrentEngineConfig: Decodable, Hashable {
    var enabled: Bool = true
    var engineUrl: String = ""
    var cacheMaxMb: Int = 512
    var maxConnections: Int = 64
    var seedingEnabled: Bool = false
    var maxUploadKbps: Int = 0
    var seedRatioLimit: Double = 1.0
    var dhtEnabled: Bool = true

    enum CodingKeys: String, CodingKey {
        case enabled, engineUrl, cacheMaxMb, maxConnections
        case seedingEnabled, maxUploadKbps, seedRatioLimit, dhtEnabled
    }

    init(
        enabled: Bool = true,
        engineUrl: String = "",
        cacheMaxMb: Int = 512,
        maxConnections: Int = 64,
        seedingEnabled: Bool = false,
        maxUploadKbps: Int = 0,
        seedRatioLimit: Double = 1.0,
        dhtEnabled: Bool = true
    ) {
        self.enabled = enabled
        self.engineUrl = engineUrl
        self.cacheMaxMb = cacheMaxMb
        self.maxConnections = maxConnections
        self.seedingEnabled = seedingEnabled
        self.maxUploadKbps = maxUploadKbps
        self.seedRatioLimit = seedRatioLimit
        self.dhtEnabled = dhtEnabled
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? true
        self.engineUrl = (try? c.decodeIfPresent(String.self, forKey: .engineUrl)) ?? ""
        self.cacheMaxMb = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .cacheMaxMb))?.value ?? 512
        self.maxConnections = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .maxConnections))?.value ?? 64
        self.seedingEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .seedingEnabled)) ?? false
        self.maxUploadKbps = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .maxUploadKbps))?.value ?? 0
        self.seedRatioLimit = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .seedRatioLimit))?.value ?? 1.0
        self.dhtEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .dhtEnabled)) ?? true
    }

    func toPayload() -> [String: Any] {
        [
            "enabled": enabled,
            "engineUrl": engineUrl,
            "cacheMaxMb": cacheMaxMb,
            "maxConnections": maxConnections,
            "seedingEnabled": seedingEnabled,
            "maxUploadKbps": maxUploadKbps,
            "seedRatioLimit": seedRatioLimit,
            "dhtEnabled": dhtEnabled
        ]
    }
}

enum AccountCopyState: String, Decodable {
    case off, on, removing
}

struct AccountCopyReply: Decodable {
    let accountCopy: AccountCopyState
}

/// The sentence for a refused account copy. The Rust engine sends the code only inside its message.
func accountCopyErrorText(_ error: Error) -> String {
    let texts = [
        "NO_TOKEN": "Add the relay token first.",
        "INSECURE_URL": "Use a secure (https) address for this relay.",
        "RELAY_UNREACHABLE": "The relay did not answer. Try again.",
        "RELAY_TOO_OLD": "Update the relay first.",
        "WRONG_RELAY": "This is not the relay you set up. Check the address.",
        "OTHER_ACCOUNT": "This relay already keeps another account.",
        "LOCKED": "Unlock PearTube, or link this device again if it was removed."
    ]
    if let code = (error as? AppFailure)?.code, let text = texts[code] { return text }
    let words = error.localizedDescription.split { !($0.isLetter || $0.isNumber || $0 == "_") }
    return words.lazy.compactMap { texts[String($0)] }.first ?? "That did not work. Try again."
}

struct HomeRelayConfig: Decodable, Hashable {
    var enabled: Bool = false
    var url: String = ""
    var hasApiToken: Bool = false
    var apiTokenPreview: String = ""
    /// `nil` when the engine is too old to keep an account copy.
    var accountCopy: AccountCopyState?

    /// A removal stays visible after the relay itself is deleted, because the old relay may not know yet.
    var showsAccountCopy: Bool { accountCopy == .removing || (accountCopy != nil && !url.isEmpty) }
    /// A removal shows as off, because the person chose off.
    var accountCopyIsOn: Bool { accountCopy == .on }
    var accountCopyHelp: String {
        accountCopy == .removing
            ? "The relay may still have a copy of your account."
            : "Your devices can sync while the others are off. The relay cannot read your account."
    }
    /// A pending removal never blocks a new relay: the engine keeps the old removal open by itself. A tap acts on the
    /// saved address, so it has to wait while the address field shows another one.
    func canChangeAccountCopy(draft: String) -> Bool { !url.isEmpty && isSavedAddress(draft) }
    private func isSavedAddress(_ draft: String) -> Bool {
        draft.trimmingCharacters(in: .whitespacesAndNewlines) == url
    }

    enum CodingKeys: String, CodingKey {
        case enabled, url, hasApiToken, apiTokenPreview, accountCopy
    }

    init(enabled: Bool = false, url: String = "", hasApiToken: Bool = false, apiTokenPreview: String = "") {
        self.enabled = enabled
        self.url = url
        self.hasApiToken = hasApiToken
        self.apiTokenPreview = apiTokenPreview
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        // An address of only spaces is no address.
        self.url = ((try? c.decodeIfPresent(String.self, forKey: .url)) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.hasApiToken = (try? c.decodeIfPresent(Bool.self, forKey: .hasApiToken)) ?? false
        self.apiTokenPreview = (try? c.decodeIfPresent(String.self, forKey: .apiTokenPreview)) ?? ""
        self.accountCopy = (try? c.decodeIfPresent(AccountCopyState.self, forKey: .accountCopy)) ?? nil
    }

    func toPayload(apiTokenOverride: String? = nil) -> [String: Any] {
        var out: [String: Any] = [
            "enabled": enabled,
            "url": url
        ]
        if let token = apiTokenOverride {
            out["apiToken"] = token
        } else if hasApiToken {
            out["apiToken"] = "__KEEP__"
        }
        return out
    }
}

struct ExternalRankingConfig: Decodable, Hashable {
    var maxResolution: String = "2160p"
    var preferCached: Bool = true
    var preferHdr: Bool = true
    var preferRemux: Bool = false
    var maxSizeGb: Double = 0
    var minSizeMb: Double = 0
    var excludeCam: Bool = true
    var exclude3d: Bool = true
    var preferredTerms: [String] = []
    var excludedTerms: [String] = []

    enum CodingKeys: String, CodingKey {
        case maxResolution, preferCached, preferHdr, preferRemux
        case maxSizeGb, minSizeMb, excludeCam, exclude3d, preferredTerms, excludedTerms
    }

    init(
        maxResolution: String = "2160p",
        preferCached: Bool = true,
        preferHdr: Bool = true,
        preferRemux: Bool = false,
        maxSizeGb: Double = 0,
        minSizeMb: Double = 0,
        excludeCam: Bool = true,
        exclude3d: Bool = true,
        preferredTerms: [String] = [],
        excludedTerms: [String] = []
    ) {
        self.maxResolution = maxResolution
        self.preferCached = preferCached
        self.preferHdr = preferHdr
        self.preferRemux = preferRemux
        self.maxSizeGb = maxSizeGb
        self.minSizeMb = minSizeMb
        self.excludeCam = excludeCam
        self.exclude3d = exclude3d
        self.preferredTerms = preferredTerms
        self.excludedTerms = excludedTerms
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.maxResolution = (try? c.decodeIfPresent(String.self, forKey: .maxResolution)) ?? "2160p"
        self.preferCached = (try? c.decodeIfPresent(Bool.self, forKey: .preferCached)) ?? true
        self.preferHdr = (try? c.decodeIfPresent(Bool.self, forKey: .preferHdr)) ?? true
        self.preferRemux = (try? c.decodeIfPresent(Bool.self, forKey: .preferRemux)) ?? false
        self.maxSizeGb = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .maxSizeGb))?.value ?? 0
        self.minSizeMb = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .minSizeMb))?.value ?? 0
        self.excludeCam = (try? c.decodeIfPresent(Bool.self, forKey: .excludeCam)) ?? true
        self.exclude3d = (try? c.decodeIfPresent(Bool.self, forKey: .exclude3d)) ?? true
        self.preferredTerms = (try? c.decodeIfPresent([String].self, forKey: .preferredTerms)) ?? []
        self.excludedTerms = (try? c.decodeIfPresent([String].self, forKey: .excludedTerms)) ?? []
    }

    func toPayload() -> [String: Any] {
        [
            "maxResolution": maxResolution,
            "preferCached": preferCached,
            "preferHdr": preferHdr,
            "preferRemux": preferRemux,
            "maxSizeGb": maxSizeGb,
            "minSizeMb": minSizeMb,
            "excludeCam": excludeCam,
            "exclude3d": exclude3d,
            "preferredTerms": preferredTerms,
            "excludedTerms": excludedTerms
        ]
    }
}

struct TorrentCapability: Decodable, Hashable {
    var available: Bool = false
    var mode: String = "disabled"
    var enabled: Bool = false
    var engineUrl: String = ""
    var activeTorrents: Int = 0
    var cacheBytes: Double = 0
    var cacheMaxBytes: Double = 0
    var seedingEnabled: Bool = false

    enum CodingKeys: String, CodingKey {
        case available, mode, enabled, engineUrl
        case activeTorrents, cacheBytes, cacheMaxBytes, seedingEnabled
    }

    init(
        available: Bool = false,
        mode: String = "disabled",
        enabled: Bool = false,
        engineUrl: String = "",
        activeTorrents: Int = 0,
        cacheBytes: Double = 0,
        cacheMaxBytes: Double = 0,
        seedingEnabled: Bool = false
    ) {
        self.available = available
        self.mode = mode
        self.enabled = enabled
        self.engineUrl = engineUrl
        self.activeTorrents = activeTorrents
        self.cacheBytes = cacheBytes
        self.cacheMaxBytes = cacheMaxBytes
        self.seedingEnabled = seedingEnabled
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let availableVal = (try? c.decodeIfPresent(Bool.self, forKey: .available)) ?? false
        self.available = availableVal
        self.mode = (try? c.decodeIfPresent(String.self, forKey: .mode)) ?? (availableVal ? "embedded" : "disabled")
        self.enabled = (try? c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        self.engineUrl = (try? c.decodeIfPresent(String.self, forKey: .engineUrl)) ?? ""
        self.activeTorrents = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .activeTorrents))?.value ?? 0
        self.cacheBytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .cacheBytes))?.value ?? 0
        self.cacheMaxBytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .cacheMaxBytes))?.value ?? 0
        self.seedingEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .seedingEnabled)) ?? false
    }
}

struct ExternalCapabilities: Decodable, Hashable {
    var debridCount: Int = 0
    var indexerCount: Int = 0
    var usenetReady: Bool = false
    var torrent: TorrentCapability = TorrentCapability()
    var torrentAvailable: Bool = false
    var torrentMode: String = "disabled"
    var p2pMagnetIndex: Bool = false
    var homeRelayConfigured: Bool = false
    var ready: Bool = false

    enum CodingKeys: String, CodingKey {
        case debridCount, indexerCount, usenetReady, torrent
        case torrentAvailable, torrentMode, p2pMagnetIndex, homeRelayConfigured, ready
    }

    init(
        debridCount: Int = 0,
        indexerCount: Int = 0,
        usenetReady: Bool = false,
        torrent: TorrentCapability = TorrentCapability(),
        torrentAvailable: Bool? = nil,
        torrentMode: String? = nil,
        p2pMagnetIndex: Bool = false,
        homeRelayConfigured: Bool = false,
        ready: Bool = false
    ) {
        self.debridCount = debridCount
        self.indexerCount = indexerCount
        self.usenetReady = usenetReady
        self.torrent = torrent
        self.torrentAvailable = torrentAvailable ?? torrent.available
        self.torrentMode = torrentMode ?? torrent.mode
        self.p2pMagnetIndex = p2pMagnetIndex
        self.homeRelayConfigured = homeRelayConfigured
        self.ready = ready
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.debridCount = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .debridCount))?.value ?? 0
        self.indexerCount = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .indexerCount))?.value ?? 0
        self.usenetReady = (try? c.decodeIfPresent(Bool.self, forKey: .usenetReady)) ?? false
        let torrentVal = (try? c.decodeIfPresent(TorrentCapability.self, forKey: .torrent)) ?? TorrentCapability()
        self.torrent = torrentVal
        self.torrentAvailable = (try? c.decodeIfPresent(Bool.self, forKey: .torrentAvailable)) ?? torrentVal.available
        self.torrentMode = (try? c.decodeIfPresent(String.self, forKey: .torrentMode)) ?? torrentVal.mode
        self.p2pMagnetIndex = (try? c.decodeIfPresent(Bool.self, forKey: .p2pMagnetIndex)) ?? false
        self.homeRelayConfigured = (try? c.decodeIfPresent(Bool.self, forKey: .homeRelayConfigured)) ?? false
        self.ready = (try? c.decodeIfPresent(Bool.self, forKey: .ready)) ?? false
    }
}

struct ExternalStreamingConfig: Decodable, Hashable {
    var version: Int = 1
    var allowExternalOverClearnet: Bool = false
    var shareMagnetIndex: Bool = true
    var hasTmdbApiKey: Bool = false
    var tmdbApiKeyPreview: String = ""
    var debrid: [DebridProviderConfig] = []
    var indexers: [IndexerConfig] = []
    var usenet: UsenetConfig = UsenetConfig()
    var torrent: TorrentEngineConfig = TorrentEngineConfig()
    var homeRelay: HomeRelayConfig = HomeRelayConfig()
    var ranking: ExternalRankingConfig = ExternalRankingConfig()
    var updatedAt: Double = 0
    var capabilities: ExternalCapabilities = ExternalCapabilities()

    enum CodingKeys: String, CodingKey {
        case version, allowExternalOverClearnet, shareMagnetIndex, hasTmdbApiKey, tmdbApiKeyPreview
        case debrid, indexers, usenet, torrent, homeRelay, ranking, updatedAt, capabilities
    }

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.version = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .version))?.value ?? 1
        self.allowExternalOverClearnet = (try? c.decodeIfPresent(Bool.self, forKey: .allowExternalOverClearnet)) ?? false
        self.shareMagnetIndex = (try? c.decodeIfPresent(Bool.self, forKey: .shareMagnetIndex)) ?? true
        self.hasTmdbApiKey = (try? c.decodeIfPresent(Bool.self, forKey: .hasTmdbApiKey)) ?? false
        self.tmdbApiKeyPreview = (try? c.decodeIfPresent(String.self, forKey: .tmdbApiKeyPreview)) ?? ""
        self.debrid = (try? c.decodeIfPresent([DebridProviderConfig].self, forKey: .debrid)) ?? []
        self.indexers = (try? c.decodeIfPresent([IndexerConfig].self, forKey: .indexers)) ?? []
        self.usenet = (try? c.decodeIfPresent(UsenetConfig.self, forKey: .usenet)) ?? UsenetConfig()
        self.torrent = (try? c.decodeIfPresent(TorrentEngineConfig.self, forKey: .torrent)) ?? TorrentEngineConfig()
        self.homeRelay = (try? c.decodeIfPresent(HomeRelayConfig.self, forKey: .homeRelay)) ?? HomeRelayConfig()
        self.ranking = (try? c.decodeIfPresent(ExternalRankingConfig.self, forKey: .ranking)) ?? ExternalRankingConfig()
        self.updatedAt = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .updatedAt))?.value ?? 0
        self.capabilities = (try? c.decodeIfPresent(ExternalCapabilities.self, forKey: .capabilities)) ?? ExternalCapabilities()
    }
}

// MARK: - Test, Search, Play, Resolve, Save Models

struct ExternalTestResult: Decodable, Hashable {
    var ok: Bool
    var detail: String

    enum CodingKeys: String, CodingKey {
        case ok, detail, error, message
    }

    init(ok: Bool, detail: String) {
        self.ok = ok
        self.detail = detail
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.detail = (try? c.decodeIfPresent(String.self, forKey: .detail))
            ?? (try? c.decodeIfPresent(String.self, forKey: .message))
            ?? (try? c.decodeIfPresent(String.self, forKey: .error))
            ?? ""
    }
}

struct ExternalIndexerError: Identifiable, Decodable, Hashable {
    var indexer: String
    var type: String
    var message: String

    var id: String { "\(indexer)|\(type)|\(message)" }

    enum CodingKeys: String, CodingKey {
        case indexer, name, type, error, message
    }

    init(indexer: String = "", type: String = "", message: String = "") {
        self.indexer = indexer
        self.type = type
        self.message = message
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let plain = try? single.decode(String.self) {
            self.indexer = "Indexer"
            self.type = ""
            self.message = plain
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.indexer = (try? c.decodeIfPresent(String.self, forKey: .indexer))
            ?? (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? "Indexer"
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? ""
        self.message = (try? c.decodeIfPresent(String.self, forKey: .error))
            ?? (try? c.decodeIfPresent(String.self, forKey: .message))
            ?? ""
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
    var indexers: [String]
    var trackers: [String]
    var cached: Bool
    var cachedProviders: [String]
    var providerHint: String
    var badges: [String]
    var resolution: String
    var quality: String
    var score: Double
    var rejected: Bool
    var rejectedReason: String

    enum CodingKeys: String, CodingKey {
        case id, title, filename, kind, infoHash, fileIdx, sizeBytes, seeders, relays
        case sourceKind, providerType, playable, indexers, trackers
        case cached, cachedProviders, providerHint, badges, resolution, quality
        case score, rejected, rejectedReason
    }

    init(
        id: String = "",
        title: String = "",
        filename: String = "",
        kind: String = "magnet",
        infoHash: String = "",
        fileIdx: Int? = nil,
        sizeBytes: Double = 0,
        seeders: Int = 0,
        relays: Int = 0,
        sourceKind: String = "",
        providerType: String = "",
        playable: Bool? = nil,
        indexers: [String] = [],
        trackers: [String] = [],
        cached: Bool = false,
        cachedProviders: [String] = [],
        providerHint: String = "",
        badges: [String] = [],
        resolution: String = "",
        quality: String = "",
        score: Double = 0,
        rejected: Bool = false,
        rejectedReason: String = ""
    ) {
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
        self.playable = playable ?? !rejected
        self.indexers = indexers
        self.trackers = trackers
        self.cached = cached
        self.cachedProviders = cachedProviders
        self.providerHint = providerHint
        self.badges = badges
        self.resolution = resolution
        self.quality = quality
        self.score = score
        self.rejected = rejected
        self.rejectedReason = rejectedReason
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawTitle = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        let rawId = (try? c.decodeIfPresent(FlexibleString.self, forKey: .id))?.value ?? ""
        self.id = rawId.isEmpty ? rawTitle : rawId
        self.title = rawTitle.isEmpty ? "Release" : rawTitle
        self.filename = (try? c.decodeIfPresent(String.self, forKey: .filename)) ?? ""
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "magnet"
        self.infoHash = (try? c.decodeIfPresent(String.self, forKey: .infoHash)) ?? ""
        self.fileIdx = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .fileIdx))?.value
        self.sizeBytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .sizeBytes))?.value ?? 0
        self.seeders = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .seeders))?.value ?? 0
        self.relays = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .relays))?.value ?? 0
        self.sourceKind = (try? c.decodeIfPresent(String.self, forKey: .sourceKind)) ?? ""
        self.providerType = (try? c.decodeIfPresent(String.self, forKey: .providerType)) ?? ""
        let rejectedVal = (try? c.decodeIfPresent(Bool.self, forKey: .rejected)) ?? false
        self.rejected = rejectedVal
        self.playable = (try? c.decodeIfPresent(Bool.self, forKey: .playable)) ?? !rejectedVal
        self.indexers = (try? c.decodeIfPresent([String].self, forKey: .indexers)) ?? []
        self.trackers = (try? c.decodeIfPresent([String].self, forKey: .trackers)) ?? []
        self.cached = (try? c.decodeIfPresent(Bool.self, forKey: .cached)) ?? false
        self.cachedProviders = (try? c.decodeIfPresent([String].self, forKey: .cachedProviders)) ?? []
        self.providerHint = (try? c.decodeIfPresent(String.self, forKey: .providerHint)) ?? ""
        self.badges = (try? c.decodeIfPresent([String].self, forKey: .badges)) ?? []
        self.resolution = (try? c.decodeIfPresent(String.self, forKey: .resolution)) ?? ""
        self.quality = (try? c.decodeIfPresent(String.self, forKey: .quality)) ?? ""
        self.score = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .score))?.value ?? 0
        self.rejectedReason = (try? c.decodeIfPresent(String.self, forKey: .rejectedReason)) ?? ""
    }
}

struct ExternalMediaEntryPayload: Decodable, Hashable {
    var key: String
    var mediaID: String
    var title: String
    var size: Double
    var sha256: String
    var local: Bool
    var cachedBytes: Double
    var isPrivate: Bool
    var locked: Bool
    var streamUrl: String
    var downloadUrl: String
    var magnetUrl: String
    var source: String
    var season: Int?
    var episode: Int?
    var seriesKey: String
    var baseTitle: String
    var year: String?
    var music: MusicMeta?

    enum CodingKeys: String, CodingKey {
        case key, id, title, size, sha256, local, cachedBytes
        case isPrivate = "private"
        case locked, streamUrl, downloadUrl, magnetUrl, source
        case season, episode, seriesKey, baseTitle, year, music
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = (try? c.decodeIfPresent(String.self, forKey: .key)) ?? ""
        self.mediaID = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.size = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value ?? 0
        self.sha256 = (try? c.decodeIfPresent(String.self, forKey: .sha256)) ?? ""
        self.local = (try? c.decodeIfPresent(Bool.self, forKey: .local)) ?? false
        self.cachedBytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .cachedBytes))?.value ?? 0
        self.isPrivate = (try? c.decodeIfPresent(Bool.self, forKey: .isPrivate)) ?? false
        self.locked = (try? c.decodeIfPresent(Bool.self, forKey: .locked)) ?? false
        self.streamUrl = (try? c.decodeIfPresent(String.self, forKey: .streamUrl)) ?? ""
        self.downloadUrl = (try? c.decodeIfPresent(String.self, forKey: .downloadUrl)) ?? ""
        self.magnetUrl = (try? c.decodeIfPresent(String.self, forKey: .magnetUrl)) ?? ""
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.season = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .season))?.value
        self.episode = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .episode))?.value
        self.seriesKey = (try? c.decodeIfPresent(String.self, forKey: .seriesKey)) ?? ""
        self.baseTitle = (try? c.decodeIfPresent(String.self, forKey: .baseTitle)) ?? ""
        self.year = (try? c.decodeIfPresent(FlexibleString.self, forKey: .year))?.value
        self.music = try? c.decodeIfPresent(MusicMeta.self, forKey: .music)
    }

    func toMediaEntry(resolveURL: (String) -> String) -> MediaEntry {
        MediaEntry(
            key: key,
            mediaID: mediaID,
            title: title,
            size: size,
            sha256: sha256,
            local: local,
            cachedBytes: cachedBytes,
            isPrivate: isPrivate,
            locked: locked,
            streamURL: resolveURL(streamUrl),
            downloadURL: resolveURL(downloadUrl),
            magnetURL: magnetUrl,
            source: source,
            seasonNumber: season,
            episodeNumber: episode,
            seriesKey: seriesKey,
            baseTitle: baseTitle.isEmpty ? title : baseTitle,
            year: year,
            music: music
        )
    }
}

struct ExternalGlobalHit: Identifiable, Decodable, Hashable {
    var key: String
    var mediaID: String
    var title: String
    var size: Double
    var magnetUrl: String
    var relays: Int

    var id: String {
        if !key.isEmpty { return key }
        if !magnetUrl.isEmpty { return magnetUrl }
        return "\(mediaID):\(title)"
    }

    enum CodingKeys: String, CodingKey {
        case key, id, title, size, magnetUrl, relays
    }

    init(key: String = "", mediaID: String = "", title: String = "", size: Double = 0, magnetUrl: String = "", relays: Int = 0) {
        self.key = key
        self.mediaID = mediaID
        self.title = title
        self.size = size
        self.magnetUrl = magnetUrl
        self.relays = relays
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.key = (try? c.decodeIfPresent(String.self, forKey: .key)) ?? ""
        self.mediaID = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
        self.size = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .size))?.value ?? 0
        self.magnetUrl = (try? c.decodeIfPresent(String.self, forKey: .magnetUrl)) ?? ""
        self.relays = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .relays))?.value ?? 0
    }
}

struct ExternalPearTubeHits: Hashable {
    var library: [MediaEntry] = []
    var global: [ExternalGlobalHit] = []
}

struct ExternalSearchCounts: Decodable, Hashable {
    var peartube: Int = 0
    var p2pMagnets: Int = 0
    var externalIndexers: Int = 0

    enum CodingKeys: String, CodingKey {
        case peartube, p2pMagnets, externalIndexers
    }

    init(peartube: Int = 0, p2pMagnets: Int = 0, externalIndexers: Int = 0) {
        self.peartube = peartube
        self.p2pMagnets = p2pMagnets
        self.externalIndexers = externalIndexers
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.peartube = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .peartube))?.value ?? 0
        self.p2pMagnets = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .p2pMagnets))?.value ?? 0
        self.externalIndexers = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .externalIndexers))?.value ?? 0
    }
}

struct ExternalPearTubeHit: Identifiable, Hashable {
    var sourceKind: String
    var entry: MediaEntry?
    var globalHit: ExternalGlobalHit?

    var id: String {
        if let entry {
            let keyPart = entry.key.isEmpty ? entry.mediaID : entry.key
            return "\(sourceKind):\(keyPart):\(entry.title)"
        }
        if let globalHit {
            return "\(sourceKind):\(globalHit.id)"
        }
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

    enum CodingKeys: String, CodingKey {
        case sourceKind, magnetUrl, streamUrl
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = (try? c.decodeIfPresent(String.self, forKey: .sourceKind)) ?? ""
        let magnetUrl = (try? c.decodeIfPresent(String.self, forKey: .magnetUrl)) ?? ""
        let streamUrl = (try? c.decodeIfPresent(String.self, forKey: .streamUrl)) ?? ""
        let inferredKind: String
        if !rawKind.isEmpty {
            inferredKind = rawKind
        } else if !magnetUrl.isEmpty && streamUrl.isEmpty {
            inferredKind = "peartube-global"
        } else {
            inferredKind = "peartube-library"
        }
        self.sourceKind = inferredKind
        if inferredKind == "peartube-global" {
            self.globalHit = try? ExternalGlobalHit(from: decoder)
            self.entryPayload = nil
        } else {
            self.entryPayload = try? ExternalMediaEntryPayload(from: decoder)
            self.globalHit = nil
        }
    }

    func toHit(resolveURL: (String) -> String) -> ExternalPearTubeHit? {
        if sourceKind == "peartube-global", let globalHit {
            return ExternalPearTubeHit(sourceKind: sourceKind, entry: nil, globalHit: globalHit)
        }
        if let entryPayload {
            return ExternalPearTubeHit(
                sourceKind: sourceKind.isEmpty ? "peartube-library" : sourceKind,
                entry: entryPayload.toMediaEntry(resolveURL: resolveURL),
                globalHit: nil
            )
        }
        return nil
    }
}

private struct ExternalPearTubeHitsPayload: Decodable {
    var library: [ExternalMediaEntryPayload]
    var global: [ExternalGlobalHit]

    enum CodingKeys: String, CodingKey {
        case library, global
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.library = (try? c.decodeIfPresent([ExternalMediaEntryPayload].self, forKey: .library)) ?? []
        self.global = (try? c.decodeIfPresent([ExternalGlobalHit].self, forKey: .global)) ?? []
    }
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
    var token: String? = nil
    var streamToken: String? = nil
    var candidateId: String? = nil
    var id: String? = nil
    var title: String? = nil
    var year: Int? = nil
    var target: String? = nil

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
    var id: String = ""
    var imdbId: String = ""
    var type: String = ""
    var season: Int? = nil
    var episode: Int? = nil
    var query: String = ""
    var peartube: ExternalPearTubeHits = ExternalPearTubeHits()
    var peartubeHits: [ExternalPearTubeHit] = []
    var candidates: [ExternalStreamCandidate] = []
    var counts: ExternalSearchCounts = ExternalSearchCounts()
    var errors: [ExternalIndexerError] = []
    var warnings: [String] = []
    var homeRelayConfigured: Bool = false

    init(
        id: String = "",
        imdbId: String = "",
        type: String = "",
        season: Int? = nil,
        episode: Int? = nil,
        query: String = "",
        peartube: ExternalPearTubeHits = ExternalPearTubeHits(),
        peartubeHits: [ExternalPearTubeHit]? = nil,
        candidates: [ExternalStreamCandidate] = [],
        counts: ExternalSearchCounts? = nil,
        errors: [ExternalIndexerError] = [],
        warnings: [String] = [],
        homeRelayConfigured: Bool = false
    ) {
        self.id = id
        self.imdbId = imdbId
        self.type = type
        self.season = season
        self.episode = episode
        self.query = query
        self.peartube = peartube
        self.peartubeHits = peartubeHits ?? ExternalSearchResult.synthesizeHits(from: peartube)
        self.candidates = candidates
        self.counts = counts ?? ExternalSearchResult.synthesizeCounts(peartube: peartube, hits: self.peartubeHits, candidates: candidates)
        self.errors = errors
        self.warnings = warnings
        self.homeRelayConfigured = homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let payload = try ExternalSearchResultPayload(from: decoder)
        self = payload.toResult(resolveURL: { $0 })
    }

    static func synthesizeHits(from peartube: ExternalPearTubeHits) -> [ExternalPearTubeHit] {
        let lib = peartube.library.map { ExternalPearTubeHit(sourceKind: "peartube-library", entry: $0, globalHit: nil) }
        let glob = peartube.global.map { ExternalPearTubeHit(sourceKind: "peartube-global", entry: nil, globalHit: $0) }
        return lib + glob
    }

    static func synthesizeCounts(
        peartube: ExternalPearTubeHits,
        hits: [ExternalPearTubeHit],
        candidates: [ExternalStreamCandidate]
    ) -> ExternalSearchCounts {
        let ptCount = max(peartube.library.count + peartube.global.count, hits.count)
        let p2pCount = candidates.filter { $0.sourceKind == "p2p-magnet" }.count
        let extCount = candidates.filter { $0.sourceKind != "p2p-magnet" }.count
        return ExternalSearchCounts(peartube: ptCount, p2pMagnets: p2pCount, externalIndexers: extCount)
    }
}

private struct ExternalSearchResultPayload: Decodable {
    var id: String
    var imdbId: String
    var type: String
    var season: Int?
    var episode: Int?
    var query: String
    var peartube: ExternalPearTubeHitsPayload?
    var peartubeHits: [ExternalPearTubeHitPayload]?
    var candidates: [ExternalStreamCandidate]
    var counts: ExternalSearchCounts?
    var errors: [ExternalIndexerError]
    var warnings: [String]
    var homeRelayConfigured: Bool

    enum CodingKeys: String, CodingKey {
        case id, imdbId, type, season, episode, query
        case peartube, peartubeHits, candidates, counts, errors, warnings, homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.imdbId = (try? c.decodeIfPresent(String.self, forKey: .imdbId)) ?? ""
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? ""
        self.season = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .season))?.value
        self.episode = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .episode))?.value
        self.query = (try? c.decodeIfPresent(String.self, forKey: .query)) ?? ""
        self.peartube = try? c.decodeIfPresent(ExternalPearTubeHitsPayload.self, forKey: .peartube)
        self.peartubeHits = try? c.decodeIfPresent([ExternalPearTubeHitPayload].self, forKey: .peartubeHits)
        self.candidates = (try? c.decodeIfPresent([ExternalStreamCandidate].self, forKey: .candidates)) ?? []
        self.counts = try? c.decodeIfPresent(ExternalSearchCounts.self, forKey: .counts)
        self.errors = (try? c.decodeIfPresent([ExternalIndexerError].self, forKey: .errors)) ?? []
        self.warnings = (try? c.decodeIfPresent([String].self, forKey: .warnings)) ?? []
        self.homeRelayConfigured = (try? c.decodeIfPresent(Bool.self, forKey: .homeRelayConfigured)) ?? false
    }

    func toResult(resolveURL: (String) -> String) -> ExternalSearchResult {
        let rawLib = (peartube?.library ?? []).map { $0.toMediaEntry(resolveURL: resolveURL) }
        let rawGlobal = peartube?.global ?? []
        let decodedHits = (peartubeHits ?? []).compactMap { $0.toHit(resolveURL: resolveURL) }
        let finalLib = !rawLib.isEmpty ? rawLib : decodedHits.compactMap { $0.isGlobal ? nil : $0.entry }
        let finalGlobal = !rawGlobal.isEmpty ? rawGlobal : decodedHits.compactMap { $0.isGlobal ? $0.globalHit : nil }
        let ptHits = ExternalPearTubeHits(library: finalLib, global: finalGlobal)
        let finalHits = !decodedHits.isEmpty ? decodedHits : ExternalSearchResult.synthesizeHits(from: ptHits)
        let finalCounts = counts ?? ExternalSearchResult.synthesizeCounts(peartube: ptHits, hits: finalHits, candidates: candidates)
        return ExternalSearchResult(
            id: id,
            imdbId: imdbId,
            type: type,
            season: season,
            episode: episode,
            query: query,
            peartube: ptHits,
            peartubeHits: finalHits,
            candidates: candidates,
            counts: finalCounts,
            errors: errors,
            warnings: warnings,
            homeRelayConfigured: homeRelayConfigured
        )
    }
}

struct ExternalPlayResult: Decodable, Hashable {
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

    var isPearTube: Bool {
        mode.lowercased() == "peartube" || kind.lowercased() == "peartube"
    }

    var effectiveToken: String {
        !token.isEmpty ? token : streamToken
    }

    var effectiveCanSave: Bool {
        canSaveToPearTube || canSave
    }

    init(
        mode: String,
        kind: String? = nil,
        source: String,
        entry: MediaEntry?,
        token: String,
        streamToken: String? = nil,
        streamUrl: String,
        directUrl: String = "",
        filename: String,
        sizeBytes: Double,
        provider: String,
        candidate: ExternalStreamCandidate?,
        candidates: [ExternalStreamCandidate],
        errors: [ExternalIndexerError],
        canSaveToPearTube: Bool,
        canSave: Bool? = nil,
        cached: Bool = false,
        homeRelayConfigured: Bool
    ) {
        self.mode = mode
        self.kind = kind ?? (mode.lowercased() == "peartube" ? "peartube" : "stream")
        self.source = source
        self.entry = entry
        self.token = token
        self.streamToken = streamToken ?? token
        self.streamUrl = streamUrl
        self.directUrl = directUrl
        self.filename = filename
        self.sizeBytes = sizeBytes
        self.provider = provider
        self.candidate = candidate
        self.candidates = candidates
        self.errors = errors
        self.canSaveToPearTube = canSaveToPearTube
        self.canSave = canSave ?? canSaveToPearTube
        self.cached = cached
        self.homeRelayConfigured = homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let payload = try ExternalPlayResultPayload(from: decoder)
        self = payload.toResult(resolveURL: { $0 })
    }
}

private struct ExternalPlayResultPayload: Decodable {
    var mode: String
    var kind: String
    var source: String
    var entry: ExternalMediaEntryPayload?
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

    enum CodingKeys: String, CodingKey {
        case mode, kind, source, entry, token, streamToken, streamUrl, directUrl, filename, sizeBytes
        case provider, candidate, candidates, errors, canSaveToPearTube, canSave, cached, homeRelayConfigured
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawKind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        let rawMode = (try? c.decodeIfPresent(String.self, forKey: .mode)) ?? ""
        let resolvedMode = !rawMode.isEmpty ? rawMode : (rawKind.lowercased() == "peartube" ? "peartube" : "external")
        let resolvedKind = !rawKind.isEmpty ? rawKind : (resolvedMode.lowercased() == "peartube" ? "peartube" : "stream")
        self.mode = resolvedMode
        self.kind = resolvedKind
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.entry = try? c.decodeIfPresent(ExternalMediaEntryPayload.self, forKey: .entry)
        let rawToken = (try? c.decodeIfPresent(String.self, forKey: .token)) ?? ""
        let rawStreamToken = (try? c.decodeIfPresent(String.self, forKey: .streamToken)) ?? ""
        self.token = !rawToken.isEmpty ? rawToken : rawStreamToken
        self.streamToken = !rawStreamToken.isEmpty ? rawStreamToken : rawToken
        self.streamUrl = (try? c.decodeIfPresent(String.self, forKey: .streamUrl)) ?? ""
        self.directUrl = (try? c.decodeIfPresent(String.self, forKey: .directUrl)) ?? ""
        self.filename = (try? c.decodeIfPresent(String.self, forKey: .filename)) ?? ""
        self.sizeBytes = (try? c.decodeIfPresent(FlexibleDouble.self, forKey: .sizeBytes))?.value ?? 0
        self.provider = (try? c.decodeIfPresent(String.self, forKey: .provider)) ?? ""
        self.candidate = try? c.decodeIfPresent(ExternalStreamCandidate.self, forKey: .candidate)
        self.candidates = (try? c.decodeIfPresent([ExternalStreamCandidate].self, forKey: .candidates)) ?? []
        self.errors = (try? c.decodeIfPresent([ExternalIndexerError].self, forKey: .errors)) ?? []
        let rawCanSaveToPearTube = try? c.decodeIfPresent(Bool.self, forKey: .canSaveToPearTube)
        let rawCanSave = try? c.decodeIfPresent(Bool.self, forKey: .canSave)
        let effectiveSave = rawCanSaveToPearTube ?? rawCanSave ?? false
        self.canSaveToPearTube = rawCanSaveToPearTube ?? effectiveSave
        self.canSave = rawCanSave ?? effectiveSave
        self.cached = (try? c.decodeIfPresent(Bool.self, forKey: .cached)) ?? false
        self.homeRelayConfigured = (try? c.decodeIfPresent(Bool.self, forKey: .homeRelayConfigured)) ?? false
    }

    func toResult(resolveURL: (String) -> String) -> ExternalPlayResult {
        let mappedEntry = entry?.toMediaEntry(resolveURL: resolveURL)
        let isPearTube = mode.lowercased() == "peartube" || kind.lowercased() == "peartube"
        let cleanDirect = directUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasDirectHTTP = !isPearTube && (cleanDirect.hasPrefix("https://") || cleanDirect.hasPrefix("http://"))
        let resolvedURL = hasDirectHTTP ? cleanDirect : resolveURL(streamUrl.isEmpty ? (mappedEntry?.streamURL ?? "") : streamUrl)
        return ExternalPlayResult(
            mode: mode,
            kind: kind,
            source: source,
            entry: mappedEntry,
            token: token,
            streamToken: streamToken,
            streamUrl: resolvedURL,
            directUrl: hasDirectHTTP ? cleanDirect : "",
            filename: filename,
            sizeBytes: sizeBytes,
            provider: provider,
            candidate: candidate,
            candidates: candidates,
            errors: errors,
            canSaveToPearTube: canSaveToPearTube,
            canSave: canSave,
            cached: cached,
            homeRelayConfigured: homeRelayConfigured
        )
    }
}

struct ExternalSaveResult: Decodable, Hashable {
    var target: String
    var job: AcquireJob?
    var id: String
    var title: String

    enum CodingKeys: String, CodingKey {
        case target, job, id, title
    }

    init(target: String = "local", job: AcquireJob? = nil, id: String = "", title: String = "") {
        self.target = target
        self.job = job
        self.id = id
        self.title = title
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.target = (try? c.decodeIfPresent(String.self, forKey: .target)) ?? "local"
        self.job = try? c.decodeIfPresent(AcquireJob.self, forKey: .job)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? ""
    }
}

// MARK: - Catalog Browse & Title Detail Models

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

    var subtitleText: String {
        var parts: [String] = []
        if let year { parts.append(String(year)) }
        if !rating.isEmpty { parts.append("★ \(rating)") }
        if !runtime.isEmpty { parts.append(runtime) }
        return parts.joined(separator: " · ")
    }

    enum CodingKeys: String, CodingKey {
        case imdbId, id, type, title, year, rating, runtime, genres
        case description, poster, backdrop, inLibrary, savedLocally, libraryCopies
    }

    init(
        imdbId: String,
        id: String = "",
        type: String = "movie",
        title: String,
        year: Int? = nil,
        rating: String = "",
        runtime: String = "",
        genres: [String] = [],
        description: String = "",
        poster: String = "",
        backdrop: String = "",
        inLibrary: Bool = false,
        savedLocally: Bool = false,
        libraryCopies: Int = 0
    ) {
        self.imdbId = imdbId
        self.id = id.isEmpty ? "imdb:\(imdbId)" : id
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
        let tt = (try? c.decodeIfPresent(String.self, forKey: .imdbId)) ?? ""
        let rawId = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.imdbId = tt
        self.id = rawId.isEmpty ? "imdb:\(tt)" : rawId
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? "movie"
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? tt
        self.year = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .year))?.value
        self.rating = (try? c.decodeIfPresent(FlexibleString.self, forKey: .rating))?.value ?? ""
        self.runtime = (try? c.decodeIfPresent(String.self, forKey: .runtime)) ?? ""
        self.genres = (try? c.decodeIfPresent([String].self, forKey: .genres)) ?? []
        self.description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        self.poster = (try? c.decodeIfPresent(String.self, forKey: .poster)) ?? ""
        self.backdrop = (try? c.decodeIfPresent(String.self, forKey: .backdrop)) ?? ""
        self.inLibrary = (try? c.decodeIfPresent(Bool.self, forKey: .inLibrary)) ?? false
        self.savedLocally = (try? c.decodeIfPresent(Bool.self, forKey: .savedLocally)) ?? false
        self.libraryCopies = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .libraryCopies))?.value ?? 0
    }
}

struct CatalogBrowseResult: Decodable, Hashable {
    var items: [CatalogItem]
    var source: String
    var note: String?
    var error: String?
    /// Similar engine only: the list is not final (series lookup pending, sources degraded).
    var provisional: Bool

    enum CodingKeys: String, CodingKey {
        case items, source, note, error, provisional
    }

    init(items: [CatalogItem] = [], source: String = "", note: String? = nil, error: String? = nil, provisional: Bool = false) {
        self.items = items
        self.source = source
        self.note = note
        self.error = error
        self.provisional = provisional
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.items = (try? c.decodeIfPresent([CatalogItem].self, forKey: .items)) ?? []
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.note = try? c.decodeIfPresent(String.self, forKey: .note)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
        self.provisional = (try? c.decodeIfPresent(Bool.self, forKey: .provisional)) ?? false
    }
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

    var code: String {
        String(format: "S%02dE%02d", season, episode)
    }

    enum CodingKeys: String, CodingKey {
        case id, season, episode, title, overview, released, thumbnail, inLibrary
    }

    init(
        id: String,
        season: Int,
        episode: Int,
        title: String,
        overview: String = "",
        released: String = "",
        thumbnail: String = "",
        inLibrary: Bool = false
    ) {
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
        let s = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .season))?.value ?? 0
        let e = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .episode))?.value ?? 0
        let rawId = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.id = rawId.isEmpty ? "s\(s)e\(e)" : rawId
        self.season = s
        self.episode = e
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "Episode \(e)"
        self.overview = (try? c.decodeIfPresent(String.self, forKey: .overview)) ?? ""
        self.released = (try? c.decodeIfPresent(String.self, forKey: .released)) ?? ""
        self.thumbnail = (try? c.decodeIfPresent(String.self, forKey: .thumbnail)) ?? ""
        self.inLibrary = (try? c.decodeIfPresent(Bool.self, forKey: .inLibrary)) ?? false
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

    enum CodingKeys: String, CodingKey {
        case imdbId, id, type, title, year, rating, runtime, genres
        case description, cast, director, poster, backdrop, source
        case inLibrary, savedLocally, libraryCopies, episodes
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tt = (try? c.decodeIfPresent(String.self, forKey: .imdbId)) ?? ""
        let rawId = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        self.imdbId = tt
        self.id = rawId.isEmpty ? "imdb:\(tt)" : rawId
        self.type = (try? c.decodeIfPresent(String.self, forKey: .type)) ?? "movie"
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? tt
        self.year = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .year))?.value
        self.rating = (try? c.decodeIfPresent(FlexibleString.self, forKey: .rating))?.value ?? ""
        self.runtime = (try? c.decodeIfPresent(String.self, forKey: .runtime)) ?? ""
        self.genres = (try? c.decodeIfPresent([String].self, forKey: .genres)) ?? []
        self.description = (try? c.decodeIfPresent(String.self, forKey: .description)) ?? ""
        self.cast = (try? c.decodeIfPresent([String].self, forKey: .cast)) ?? []
        self.director = (try? c.decodeIfPresent([String].self, forKey: .director)) ?? []
        self.poster = (try? c.decodeIfPresent(String.self, forKey: .poster)) ?? ""
        self.backdrop = (try? c.decodeIfPresent(String.self, forKey: .backdrop)) ?? ""
        self.source = (try? c.decodeIfPresent(String.self, forKey: .source)) ?? ""
        self.inLibrary = (try? c.decodeIfPresent(Bool.self, forKey: .inLibrary)) ?? false
        self.savedLocally = (try? c.decodeIfPresent(Bool.self, forKey: .savedLocally)) ?? false
        self.libraryCopies = (try? c.decodeIfPresent(FlexibleInt.self, forKey: .libraryCopies))?.value ?? 0
        self.episodes = (try? c.decodeIfPresent([CatalogEpisode].self, forKey: .episodes)) ?? []
    }
}

// MARK: - Active External Playback & Sheet Target State

struct ActiveExternalPlayback: Equatable {
    var token: String
    var id: String
    var title: String
    var year: Int?
    var provider: String
    var canSaveToPearTube: Bool
    var homeRelayConfigured: Bool
    var isLocalTorrent: Bool = false
}

struct ExternalSourcesRequest: Identifiable, Hashable {
    var id = UUID()
    var mediaId: String?
    var imdbId: String?
    var type: String
    var title: String
    var year: Int?
    var season: Int?
    var episode: Int?
    var query: String?

    var subtitle: String {
        var parts: [String] = []
        if let season, let episode {
            parts.append(String(format: "S%02dE%02d", season, episode))
        } else if let year {
            parts.append(String(year))
        }
        if let imdbId, !imdbId.isEmpty {
            parts.append(imdbId)
        }
        return parts.joined(separator: " · ")
    }
}

/// One config reply, with the engine session and the account that gave it.
struct ExternalSettings: Equatable {
    let config: ExternalStreamingConfig
    let owner: UUID
    /// The channel key, or empty when the engine has no channel. It stays the same when the engine restarts.
    let account: String
}

/// The text and switches that wait for a Save button. Each field follows its own saved value until the person edits it.
struct ExternalSettingsForm {
    enum Group { case bridge, torrent, homeRelay }

    struct Fields: Equatable {
        var bridgeEnabled: Bool
        var bridgeType: UsenetBridgeKind
        var bridgeUrl: String
        var bridgeApiKey = ""
        var torrentEnabled: Bool
        var torrentEngineUrl: String
        var torrentCacheMaxMb: String
        var torrentMaxConnections: Int
        var torrentSeedingEnabled: Bool
        var torrentMaxUploadKbps: String
        var torrentSeedRatioLimit: String
        var torrentDhtEnabled: Bool
        var homeRelayEnabled: Bool
        var homeRelayUrl: String
        var homeRelayToken = ""

        init(_ config: ExternalStreamingConfig = ExternalStreamingConfig()) {
            let bridge = config.usenet.bridge
            bridgeEnabled = bridge.enabled
            bridgeType = UsenetBridgeKind(rawValue: bridge.type.lowercased()) ?? .nzbdav
            bridgeUrl = bridge.url
            let torrent = config.torrent
            torrentEnabled = torrent.enabled
            torrentEngineUrl = torrent.engineUrl
            torrentCacheMaxMb = String(max(64, min(32768, torrent.cacheMaxMb)))
            torrentMaxConnections = max(8, min(256, torrent.maxConnections))
            torrentSeedingEnabled = torrent.seedingEnabled
            torrentMaxUploadKbps = String(max(0, min(1_000_000, torrent.maxUploadKbps)))
            torrentSeedRatioLimit = String(format: "%.1f", max(0.0, min(100.0, torrent.seedRatioLimit)))
            torrentDhtEnabled = torrent.dhtEnabled
            homeRelayEnabled = config.homeRelay.enabled
            homeRelayUrl = config.homeRelay.url
        }

        /// Takes the new value for each field that still holds the old one.
        fileprivate mutating func follow(_ group: Group, from old: Fields, to new: Fields) {
            switch group {
            case .bridge:
                Self.follow(&bridgeEnabled, old.bridgeEnabled, new.bridgeEnabled)
                Self.follow(&bridgeType, old.bridgeType, new.bridgeType)
                Self.followText(&bridgeUrl, old.bridgeUrl, new.bridgeUrl)
                Self.follow(&bridgeApiKey, old.bridgeApiKey, new.bridgeApiKey)
            case .torrent:
                Self.follow(&torrentEnabled, old.torrentEnabled, new.torrentEnabled)
                Self.followText(&torrentEngineUrl, old.torrentEngineUrl, new.torrentEngineUrl)
                Self.followText(&torrentCacheMaxMb, old.torrentCacheMaxMb, new.torrentCacheMaxMb)
                Self.follow(&torrentMaxConnections, old.torrentMaxConnections, new.torrentMaxConnections)
                Self.follow(&torrentSeedingEnabled, old.torrentSeedingEnabled, new.torrentSeedingEnabled)
                Self.followText(&torrentMaxUploadKbps, old.torrentMaxUploadKbps, new.torrentMaxUploadKbps)
                Self.followText(&torrentSeedRatioLimit, old.torrentSeedRatioLimit, new.torrentSeedRatioLimit)
                Self.follow(&torrentDhtEnabled, old.torrentDhtEnabled, new.torrentDhtEnabled)
            case .homeRelay:
                Self.follow(&homeRelayEnabled, old.homeRelayEnabled, new.homeRelayEnabled)
                Self.followText(&homeRelayUrl, old.homeRelayUrl, new.homeRelayUrl)
                Self.follow(&homeRelayToken, old.homeRelayToken, new.homeRelayToken)
            }
        }

        private static func follow<T: Equatable>(_ field: inout T, _ old: T, _ new: T) {
            if field == old { field = new }
        }

        private static func followText(_ field: inout String, _ old: String, _ new: String) {
            let space = CharacterSet.whitespacesAndNewlines
            if field.trimmingCharacters(in: space) == old.trimmingCharacters(in: space) { field = new }
        }
    }

    var draft = Fields()
    private var saved = Fields()
    /// The owner of the settings that the form shows.
    private(set) var owner: UUID?
    private var account: String?

    /// Returns true when another account replaced the one in the form; its unsaved text is gone then. Withdrawn
    /// settings change nothing here: only the next reply tells whether the account is still the same.
    @discardableResult
    mutating func follow(_ settings: ExternalSettings?) -> Bool {
        guard let settings else { return false }
        let next = Fields(settings.config)
        let otherAccount = account != nil && account != settings.account
        if account == settings.account {
            for group in [Group.bridge, .torrent, .homeRelay] { draft.follow(group, from: saved, to: next) }
        } else {
            draft = next
        }
        saved = next
        owner = settings.owner
        account = settings.account
        return otherAccount
    }

    /// The engine can store a value in another form, so the fields that were sent take the saved value. Text typed
    /// during the save is a new draft. `settings` is nil when the saved values are not known yet.
    mutating func saveEnded(_ group: Group, sent: Fields, settings: ExternalSettings?) {
        switch group {
        case .bridge: if draft.bridgeApiKey == sent.bridgeApiKey { draft.bridgeApiKey = "" }
        case .homeRelay: if draft.homeRelayToken == sent.homeRelayToken { draft.homeRelayToken = "" }
        case .torrent: break
        }
        guard let settings, settings.account == account else { return }
        follow(settings)
        draft.follow(group, from: sent, to: saved)
    }
}

/// The config on screen. Every reply replaces it whole or not at all, so the relay address and the account copy
/// state always come from the same answer.
struct ExternalConfigSnapshot {
    struct Read {
        fileprivate let number: Int
        fileprivate let owner: UUID
    }

    /// `nil` from a change of the owner until the first good reply of the new one.
    private(set) var settings: ExternalSettings?
    /// Names the opened engine and its account. The relay address alone does not tell two accounts apart.
    private(set) var owner = UUID()
    private var account = ""
    private var lastStarted = 0
    private var lastApplied = 0
    /// Reads up to this number began before a tap or a save started or ended.
    private var lastOvertaken = 0
    private var refusal: (text: String, owner: UUID, url: String)?

    /// The sentence for the last tap, while the screen still shows the owner and the relay of that tap.
    var refusalText: String? {
        guard let refusal, refusal.owner == owner, refusal.url == settings?.config.homeRelay.url else { return nil }
        return refusal.text
    }

    mutating func startRead() -> Read {
        lastStarted += 1
        return Read(number: lastStarted, owner: owner)
    }

    func isOvertaken(_ read: Read) -> Bool { read.owner != owner || read.number <= lastOvertaken }
    func accepts(_ read: Read) -> Bool { !isOvertaken(read) && read.number > lastApplied }

    mutating func apply(_ next: ExternalStreamingConfig, from read: Read) -> Bool {
        guard accepts(read) else { return false }
        lastApplied = read.number
        settings = ExternalSettings(config: next, owner: owner, account: account)
        dropForeignRefusal()
        return true
    }

    /// A tap or a save starts.
    mutating func changeStarted() {
        lastOvertaken = lastStarted
        refusal = nil
    }

    mutating func changeEnded() { lastOvertaken = lastStarted }

    /// Withdraws the settings of the old owner at once, so that nobody can tap or save them into the new account.
    mutating func ownerChanged(account: String = "") {
        owner = UUID()
        self.account = account
        settings = nil
        refusal = nil
    }

    /// Whether a tap or a save on a screen with the settings of `screen` may go to the engine.
    func isShown(to screen: UUID?) -> Bool { settings != nil && screen == owner }
    mutating func refuse(_ text: String, owner: UUID, url: String) {
        refusal = (text, owner, url)
        dropForeignRefusal()
    }

    /// The old sentence must not come back when the old address does.
    private mutating func dropForeignRefusal() {
        if refusalText == nil { refusal = nil }
    }
}

// MARK: - LoopbackApi External Streaming & Catalog Bindings

/// LoopbackApi bindings for `/v1/external/config`, `/v1/external/search`, `/v1/external/resolve`, `/v1/external/play`, and `/v1/external/save`.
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

    func setAccountCopy(_ enabled: Bool) async throws -> AccountCopyState {
        let reply: AccountCopyReply = try await postJSON("v1/external/account-copy", body: ["enabled": enabled], timeout: 30)
        return reply.accountCopy
    }

    func searchExternalStreams(
        id: String? = nil,
        imdbId: String? = nil,
        type: String? = nil,
        title: String? = nil,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        query: String? = nil
    ) async throws -> ExternalSearchResult {
        let req = ExternalSearchRequest(
            query: query,
            id: id,
            imdbId: imdbId,
            type: type,
            season: season,
            episode: episode,
            title: title,
            year: year
        )
        let raw: ExternalSearchResultPayload = try await postJSON("v1/external/search", body: req.toPayload(), timeout: 25)
        return raw.toResult(resolveURL: resolveStreamURL)
    }

    func playExternal(
        id: String? = nil,
        imdbId: String? = nil,
        type: String? = nil,
        title: String? = nil,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil,
        query: String? = nil,
        preferExternal: Bool = false,
        candidateId: String? = nil
    ) async throws -> ExternalPlayResult {
        var payload: [String: Any] = [:]
        if let type, !type.isEmpty { payload["type"] = type }
        if let id, !id.isEmpty { payload["id"] = id }
        if let imdbId, !imdbId.isEmpty { payload["imdbId"] = imdbId }
        if let title, !title.isEmpty { payload["title"] = title }
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        if let query, !query.isEmpty { payload["query"] = query }
        if preferExternal { payload["preferExternal"] = true }
        if let candidateId, !candidateId.isEmpty { payload["candidateId"] = candidateId }

        let raw: ExternalPlayResultPayload = try await postJSON("v1/external/play", body: payload, timeout: 45)
        return raw.toResult(resolveURL: resolveStreamURL)
    }

    func prewarmExternal(
        id: String? = nil,
        imdbId: String? = nil,
        type: String = "movie",
        title: String? = nil,
        year: Int? = nil,
        season: Int? = nil,
        episode: Int? = nil
    ) async {
        var payload: [String: Any] = ["type": type]
        if let id, !id.isEmpty { payload["id"] = id }
        if let imdbId, !imdbId.isEmpty { payload["imdbId"] = imdbId }
        if let title, !title.isEmpty { payload["title"] = title }
        if let year { payload["year"] = year }
        if let season { payload["season"] = season }
        if let episode { payload["episode"] = episode }
        _ = try? await requestRaw(method: "POST", path: "v1/external/prewarm", body: payload, timeout: 30)
    }

    func resolveExternalCandidate(candidateId: String) async throws -> ExternalPlayResult {
        let raw: ExternalPlayResultPayload = try await postJSON("v1/external/resolve", body: ["candidateId": candidateId], timeout: 45)
        return raw.toResult(resolveURL: resolveStreamURL)
    }

    func saveExternalStream(
        token: String? = nil,
        streamToken: String? = nil,
        candidateId: String? = nil,
        id: String? = nil,
        title: String? = nil,
        year: Int? = nil,
        target: String? = nil
    ) async throws -> ExternalSaveResult {
        let req = ExternalSaveRequest(
            token: token,
            streamToken: streamToken,
            candidateId: candidateId,
            id: id,
            title: title,
            year: year,
            target: target
        )
        return try await postJSON("v1/external/save", body: req.toPayload(), timeout: 30)
    }

    func browseCatalog(
        type: String = "movie",
        list: String = "top",
        genre: String? = nil,
        query: String? = nil,
        skip: Int = 0
    ) async throws -> CatalogBrowseResult {
        var queryItems = [
            URLQueryItem(name: "type", value: type),
            URLQueryItem(name: "list", value: list)
        ]
        if let genre, !genre.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append(URLQueryItem(name: "genre", value: genre.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        if let query, !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            queryItems.append(URLQueryItem(name: "q", value: query.trimmingCharacters(in: .whitespacesAndNewlines)))
        }
        if skip > 0 {
            queryItems.append(URLQueryItem(name: "skip", value: String(skip)))
        }
        return try await getJSON("v1/catalog/browse", queryItems: queryItems, timeout: 20)
    }

    func similarCatalog(
        imdbId: String,
        type: String? = nil,
        skip: Int = 0,
        limit: Int = 24
    ) async throws -> CatalogBrowseResult {
        let clean = imdbId
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "imdb:", with: "", options: [.anchored, .caseInsensitive])
            .split(separator: ":")
            .first
            .map(String.init) ?? ""
        let unreserved = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encoded = clean.addingPercentEncoding(withAllowedCharacters: unreserved) ?? clean
        var queryItems: [URLQueryItem] = []
        if let type, !type.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let norm = type.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "series" ? "series" : "movie"
            queryItems.append(URLQueryItem(name: "type", value: norm))
        }
        if skip > 0 {
            queryItems.append(URLQueryItem(name: "skip", value: String(skip)))
        }
        if limit > 0 && limit != 24 {
            queryItems.append(URLQueryItem(name: "limit", value: String(limit)))
        }
        return try await getJSON("v1/catalog/similar", queryItems: queryItems, percentEncodedTail: encoded, timeout: 20)
    }

    func catalogTitleDetail(imdbId: String, type: String? = nil) async throws -> CatalogTitleDetail {
        let unreserved = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encoded = imdbId.addingPercentEncoding(withAllowedCharacters: unreserved) ?? imdbId
        var queryItems: [URLQueryItem] = []
        if let type, !type.isEmpty {
            queryItems.append(URLQueryItem(name: "type", value: type))
        }
        return try await getJSON("v1/catalog/title", queryItems: queryItems, percentEncodedTail: encoded, timeout: 20)
    }
}
