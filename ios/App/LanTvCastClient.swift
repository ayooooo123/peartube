import Foundation
import SwiftUI

struct LanTvCastDevice: Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let port: Int
    let platform: String

    var isAndroidTv: Bool {
        platform.lowercased() == "androidtv"
    }

    var platformLabel: String {
        isAndroidTv ? "Android TV" : "Apple TV"
    }
}

struct LanTvTrackInfo: Identifiable, Equatable {
    let stream: Int
    let kind: String
    let codec: String
    let language: String
    let title: String

    var id: String { "\(kind)-\(stream)" }

    var displayLabel: String {
        if !title.isEmpty { return title }
        if !language.isEmpty { return language.uppercased() }
        if !codec.isEmpty { return codec.uppercased() }
        return "Track \(stream)"
    }
}

struct LanTvCastSession: Equatable {
    let device: LanTvCastDevice
    var status: String = "idle"
    var playing: Bool = false
    var buffering: Bool = false
    var positionMs: Double = 0
    var durationMs: Double = 0
    var mediaKind: String = "none"
    var playbackKind: String = ""
    var expanded: Bool = false
    var hasNextTrack: Bool = false
    var hasPrevTrack: Bool = false
    var title: String = ""
    var subtitle: String = ""
    var artist: String = ""
    var album: String = ""
    var error: String? = nil
    var currentTab: String = "home"
    var tabs: [String] = []
    var canGoBack: Bool = false
    var hasActiveVideo: Bool = false
    var hasActiveMusic: Bool = false
    var volume: Double = 1.0
    var muted: Bool = false
    var tracks: [LanTvTrackInfo] = []
    var audioTrack: Int = -2
    var subtitleTrack: Int = -2
    var capabilities: [String] = []
    var entryKey: String = ""
    /// The last load a phone sent this TV: `opening`, `loaded`, `failed` or `ended`. Empty on an older TV app.
    var loadId: String = ""
    var loadState: String = ""
    var loadError: String = ""

    var isActive: Bool {
        status != "idle" && status != "ended" && (playing || buffering || !title.isEmpty)
    }

    var hasMedia: Bool { isActive }

    var supportsVolume: Bool {
        capabilities.contains("volume") || device.isAndroidTv
    }
}

/// One title as a TV on this network gets it: an address that the TV can open, or a link for the TV's own node.
struct LanTvTitle: Equatable {
    var title: String
    var streamUrl = ""
    var watchLink = ""
    var artist = ""
    var album = ""
    var artUrl = ""
    var entryKey = ""
    var entryId = ""
    var mediaKind = "video"
    var startPositionMs: Double = 0

    var json: [String: Any] {
        [
            "streamUrl": streamUrl, "watchLink": watchLink, "title": title, "artist": artist, "album": album,
            "artUrl": artUrl, "entryKey": entryKey, "entryId": entryId, "mediaKind": mediaKind,
            "startPositionMs": Int64(max(0, startPositionMs))
        ]
    }
}

/// A cast that this phone started on a TV on its network, so Stop and "Play on phone" can go back to it.
struct LanTvOrigin {
    let deviceId: String
    let loadId: String
    let entry: MediaEntry
    let isAudio: Bool

    /// Whether `session` still plays this cast, and not something started since.
    func plays(in session: LanTvCastSession?) -> Bool {
        guard let session else { return false }
        return session.device.id == deviceId && session.loadId == loadId && session.loadState == "loaded"
    }
}

/// Rules for a load to a TV that is on this network and not paired. The same as LanTvLoad.kt on Android.
enum LanTvLoad {
    /// What a TV that plays library titles names in its state: Android TV opens the link on its own node, Apple TV
    /// looks for the key and the link on the relay that it is connected to.
    private static let libraryCapabilities = ["watchLink", "entryKey"]
    private static let maxQueue = 100
    // The TV reads one request of up to 64 KiB, headers included. The rest is for the request line and headers.
    private static let maxBodyBytes = 65_536 - 1_024

    /// An address that a TV can open: not one inside this phone.
    static func isReachable(_ url: String) -> Bool {
        guard let parsed = URL(string: url), let host = parsed.host?.lowercased(),
              ["http", "https"].contains(parsed.scheme?.lowercased() ?? "") else { return false }
        return !["peartube.ipc", "localhost", "127.0.0.1", "::1"].contains(host)
    }

    static func watchLink(_ entry: MediaEntry) -> String {
        let link = entry.magnetURL.trimmingCharacters(in: .whitespacesAndNewlines)
        return link.hasPrefix("peartube://watch/") ? link : ""
    }

    /// A private title stays out of the plain HTTP that a load travels over; pairing sends it encrypted.
    static func isPrivate(_ entry: MediaEntry) -> Bool { entry.isPrivate || entry.locked }

    /// Why `tv` cannot play `title`, in words for the user, or nil when the load can go out.
    static func problem(_ tv: LanTvCastSession, _ title: LanTvTitle, isPrivate: Bool) -> String? {
        let name = tv.device.name
        let pairs = tv.device.isAndroidTv
        if isPrivate {
            return pairs ? "This title is private. Pair \(name) to play it there."
                : "This title is private, so it can’t play on \(name)."
        }
        if !title.streamUrl.isEmpty { return nil }
        if title.watchLink.isEmpty { return "\(name) can’t open this stream. It plays only on this phone." }
        if libraryCapabilities.contains(where: tv.capabilities.contains) { return nil }
        return "The PearTube app on \(name) is too old to open library titles from this list. "
            + (pairs ? "Pair the TV to play this now, or update its app." : "Update it to play this.")
    }

    /// What to tell after a load of a library title that did not play. The TV gives no reason, so that nobody on the
    /// network can find out what it holds; pairing is the way to a title that only the TV's own account may play.
    static func pairHint(_ tv: LanTvCastDevice, _ title: LanTvTitle) -> String {
        tv.isAndroidTv && !title.watchLink.isEmpty ? " Pair the TV to play titles that this list can’t." : ""
    }

    /// `tracks` around `index` that fit in one request with `body`, and the new place of the track at `index`.
    static func queue(
        _ tracks: [LanTvTitle], around index: Int, besides body: [String: Any] = [:]
    ) -> (items: [[String: Any]], index: Int) {
        func bytes(_ json: [String: Any]) -> Int { (try? JSONSerialization.data(withJSONObject: json).count) ?? maxBodyBytes }
        var first = index
        var last = index
        // With the queue's own names and numbers; each track also takes a comma.
        var size = bytes(body) + 64 + bytes(tracks[index].json)
        func take(_ i: Int) -> Bool {
            guard tracks.indices.contains(i), last - first + 2 <= maxQueue else { return false }
            let more = bytes(tracks[i].json) + 1
            guard size + more <= maxBodyBytes else { return false }
            size += more
            return true
        }
        // The next tracks matter most; what room is left goes to the ones before.
        while take(last + 1) { last += 1 }
        while take(first - 1) { first -= 1 }
        return (tracks[first...last].map(\.json), index - first)
    }
}

/// Decides from the TV's state reads whether a load really plays. "Playing" alone is not enough: a TV says it as soon
/// as its player opens, so the position must also move.
struct LanTvStartWatch {
    enum Outcome: Equatable {
        case waiting
        case playing
        case failed(String)
    }

    let loadId: String
    private var firstPosition: Double?

    init(loadId: String) { self.loadId = loadId }

    mutating func read(_ st: LanTvCastSession) -> Outcome {
        // A TV with an older app names no load; its state is then about whatever it plays.
        if !st.loadId.isEmpty {
            if st.loadId != loadId { return .failed("Something else started on the TV") }
            switch st.loadState {
            case "failed": return .failed(st.loadError)
            case "ended": return .failed("It stopped before it played")
            case "opening": return .waiting
            default: break
            }
        }
        if st.status == "error" || st.error != nil { return .failed(st.error ?? "") }
        guard st.playing, !st.buffering else { return .waiting }
        guard let first = firstPosition else {
            firstPosition = st.positionMs
            return .waiting
        }
        return st.positionMs == first ? .waiting : .playing
    }
}

/// Discovers and controls PearTube TV (`_peartube-tvcast._tcp`, Android TV & Apple TV) receivers on the local LAN.
@MainActor
final class LanTvCastClient: NSObject, ObservableObject, NetServiceBrowserDelegate, NetServiceDelegate {
    @Published private(set) var devices: [LanTvCastDevice] = []
    @Published private(set) var session: LanTvCastSession? = nil
    @Published private(set) var previews: [String: LanTvCastSession] = [:]

    private var browser: NetServiceBrowser?
    private var resolving: [String: NetService] = [:]
    private let urlSession: URLSession = {
        let cfg = URLSessionConfiguration.default
        cfg.timeoutIntervalForRequest = 6
        cfg.timeoutIntervalForResource = 10
        return URLSession(configuration: cfg)
    }()

    func startDiscovery() {
        stopDiscovery()
        let b = NetServiceBrowser()
        b.delegate = self
        b.schedule(in: .main, forMode: .common)
        b.searchForServices(ofType: "_peartube-tvcast._tcp.", inDomain: "local.")
        browser = b
    }

    func stopDiscovery() {
        browser?.delegate = nil
        browser?.stop()
        browser = nil
        for svc in resolving.values {
            svc.delegate = nil
            svc.stop()
        }
        resolving.removeAll()
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            let key = "\(service.name)|\(service.type)"
            self.resolving[key] = service
            service.delegate = self
            service.schedule(in: .main, forMode: .common)
            service.resolve(withTimeout: 8)
        }
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        let name = service.name
        Task { @MainActor in
            self.devices.removeAll { $0.name == name }
        }
    }

    nonisolated func netServiceDidResolveAddress(_ sender: NetService) {
        let host = sender.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ".")) ?? ""
        let port = sender.port
        guard !host.isEmpty, port > 0 else { return }
        let txtDict: [String: String] = {
            guard let data = sender.txtRecordData() else { return [:] }
            let raw = NetService.dictionary(fromTXTRecord: data)
            var out: [String: String] = [:]
            for (k, v) in raw {
                if let s = String(data: v, encoding: .utf8) {
                    out[k] = s
                }
            }
            return out
        }()
        let id = txtDict["id"]?.isEmpty == false ? (txtDict["id"] ?? host) : "tvos-\(host)-\(port)"
        let name = txtDict["name"]?.isEmpty == false ? (txtDict["name"] ?? sender.name) : sender.name
        let platform = txtDict["platform"]?.isEmpty == false ? (txtDict["platform"] ?? "tvos") : "tvos"
        let dev = LanTvCastDevice(id: id, name: name, host: host, port: port, platform: platform)
        Task { @MainActor in
            if let idx = self.devices.firstIndex(where: { $0.id == dev.id }) {
                self.devices[idx] = dev
            } else {
                self.devices.append(dev)
            }
            await self.probeDevice(dev)
        }
    }

    private static func normalizedName(_ raw: String) -> String {
        raw.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(String.init).joined()
    }

    func matchingDevice(forReceiverId id: String, name: String) -> LanTvCastDevice? {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanId.isEmpty, let byId = devices.first(where: { $0.id.caseInsensitiveCompare(cleanId) == .orderedSame }) {
            return byId
        }
        let cleanName = Self.normalizedName(name)
        if !cleanName.isEmpty, let byName = devices.first(where: { Self.normalizedName($0.name) == cleanName }) {
            return byName
        }
        return nil
    }

    func standaloneDevices(excludingReceivers receivers: [(id: String, name: String)]) -> [LanTvCastDevice] {
        guard !receivers.isEmpty else { return devices }
        let matched = Set(receivers.compactMap { matchingDevice(forReceiverId: $0.id, name: $0.name)?.id })
        return devices.filter { !matched.contains($0.id) }
    }

    func isSameTv(receiverId: String, receiverName: String, as tvSession: LanTvCastSession?) -> Bool {
        guard let tvSession else { return false }
        let cleanId = receiverId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanId.isEmpty && tvSession.device.id.caseInsensitiveCompare(cleanId) == .orderedSame {
            return true
        }
        let normRec = Self.normalizedName(receiverName)
        let normDev = Self.normalizedName(tvSession.device.name)
        return !normRec.isEmpty && normRec == normDev
    }

    func connect(to device: LanTvCastDevice) async {
        self.session = previews[device.id] ?? LanTvCastSession(device: device)
        await probeDevice(device)
        if let updated = previews[device.id], self.session?.device.id == device.id {
            self.session = updated
        }
    }

    func disconnect() {
        self.session = nil
    }

    /// What the TV says now, or nil when it does not answer.
    func readState(_ device: LanTvCastDevice) async -> LanTvCastSession? {
        guard let url = URL(string: "http://\(device.host):\(device.port)/cast/state") else { return nil }
        guard let (data, response) = try? await urlSession.data(from: url),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return parseSession(device: device, state: json["state"] as? [String: Any])
    }

    func probeDevice(_ device: LanTvCastDevice) async {
        guard let parsed = await readState(device) else { return }
        self.previews[device.id] = parsed
        if self.session?.device.id == device.id {
            self.session = parsed
        }
    }

    /// Sends `title`; `queue` holds the tracks around it, with `title` at `queueIndex`.
    func load(
        device: LanTvCastDevice,
        title: LanTvTitle,
        loadId: String,
        queue: [LanTvTitle] = [],
        queueIndex: Int = 0
    ) async throws {
        var body = title.json
        body["loadId"] = loadId
        if queue.count > 1 {
            let (items, index) = LanTvLoad.queue(queue, around: queueIndex, besides: body)
            body["queue"] = items
            body["queueIndex"] = index
        }
        _ = try await post(device: device, path: "/cast/load", body: body)
    }

    /// The load of this phone plays on that TV: the remote now controls it.
    func show(_ playing: LanTvCastSession) {
        previews[playing.device.id] = playing
        session = playing
    }

    /// Ends a load that this phone gave up on, on a TV that the remote may not be connected to.
    func stop(_ device: LanTvCastDevice) async {
        do {
            _ = try await post(device: device, path: "/cast/command", body: ["action": "stop"])
        } catch {
            print("LAN TV stop failed: \(error.localizedDescription)")
        }
    }

    func command(
        action: String,
        positionMs: Double? = nil,
        deltaMs: Double? = nil,
        value: String? = nil,
        query: String? = nil,
        stream: Int? = nil,
        volume: Double? = nil,
        muted: Bool? = nil
    ) async throws {
        guard let device = session?.device else { return }
        var body: [String: Any] = ["action": action]
        if let positionMs { body["positionMs"] = Int64(max(0, positionMs)) }
        if let deltaMs { body["deltaMs"] = Int64(deltaMs) }
        if let value, !value.isEmpty { body["value"] = value }
        if let query, !query.isEmpty { body["query"] = query }
        if let stream { body["stream"] = stream }
        if let volume { body["volume"] = min(max(volume, 0), 1) }
        if let muted { body["muted"] = muted }
        let json = try await post(device: device, path: "/cast/command", body: body)
        let parsed = parseSession(device: device, state: json["state"] as? [String: Any])
        self.previews[device.id] = parsed
        if self.session?.device.id == device.id {
            self.session = parsed
        }
    }

    func refreshState() async {
        if let device = session?.device {
            await probeDevice(device)
        }
        for dev in devices where dev.id != session?.device.id {
            await probeDevice(dev)
        }
    }

    private func post(device: LanTvCastDevice, path: String, body: [String: Any]) async throws -> [String: Any] {
        guard let url = URL(string: "http://\(device.host):\(device.port)\(path)") else {
            throw NSError(domain: "LanTvCastClient", code: 1, userInfo: [NSLocalizedDescriptionKey: "\(device.name) has no valid address."])
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await urlSession.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw NSError(domain: "LanTvCastClient", code: 2, userInfo: [NSLocalizedDescriptionKey: "\(device.name) did not accept the request."])
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func parseSession(device: LanTvCastDevice, state: [String: Any]?) -> LanTvCastSession {
        guard let st = state else { return LanTvCastSession(device: device) }
        let entry = st["entry"] as? [String: Any]
        let tabs = (st["tabs"] as? [String]) ?? []
        let caps = (st["capabilities"] as? [String]) ?? []
        let rawTracks = (st["tracks"] as? [[String: Any]]) ?? []
        let tracks: [LanTvTrackInfo] = rawTracks.compactMap { item in
            guard let stream = (item["stream"] as? NSNumber)?.intValue,
                  let kind = item["kind"] as? String, !kind.isEmpty else { return nil }
            return LanTvTrackInfo(
                stream: stream,
                kind: kind,
                codec: (item["codec"] as? String) ?? "",
                language: (item["language"] as? String) ?? "",
                title: (item["title"] as? String) ?? ""
            )
        }
        return LanTvCastSession(
            device: device,
            status: (st["status"] as? String) ?? "idle",
            playing: (st["playing"] as? Bool) ?? false,
            buffering: (st["buffering"] as? Bool) ?? false,
            positionMs: (st["positionMs"] as? NSNumber)?.doubleValue ?? 0,
            durationMs: (st["durationMs"] as? NSNumber)?.doubleValue ?? 0,
            mediaKind: (st["mediaKind"] as? String) ?? "none",
            playbackKind: (st["playbackKind"] as? String) ?? "",
            expanded: (st["expanded"] as? Bool) ?? false,
            hasNextTrack: (st["hasNextTrack"] as? Bool) ?? false,
            hasPrevTrack: (st["hasPrevTrack"] as? Bool) ?? false,
            title: (entry?["title"] as? String) ?? "",
            subtitle: (entry?["subtitle"] as? String) ?? "",
            artist: (entry?["artist"] as? String) ?? "",
            album: (entry?["album"] as? String) ?? "",
            error: (st["error"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            currentTab: ((st["currentTab"] as? String)?.isEmpty == false ? (st["currentTab"] as? String) : nil) ?? "home",
            tabs: tabs,
            canGoBack: (st["canGoBack"] as? Bool) ?? false,
            hasActiveVideo: (st["hasActiveVideo"] as? Bool) ?? false,
            hasActiveMusic: (st["hasActiveMusic"] as? Bool) ?? false,
            volume: (st["volume"] as? NSNumber)?.doubleValue ?? 1.0,
            muted: (st["muted"] as? Bool) ?? false,
            tracks: tracks,
            audioTrack: (st["audio"] as? NSNumber)?.intValue ?? -2,
            subtitleTrack: (st["subtitleTrack"] as? NSNumber)?.intValue ?? -2,
            capabilities: caps,
            entryKey: (entry?["key"] as? String) ?? "",
            loadId: (st["loadId"] as? String) ?? "",
            loadState: (st["loadState"] as? String) ?? "",
            loadError: (st["loadError"] as? String) ?? ""
        )
    }
}
