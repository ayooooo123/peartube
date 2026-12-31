import Foundation
import os
import SwiftUI

struct LanTvCastDevice: Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let port: Int
    let platform: String

    var isAndroidTv: Bool { platform.lowercased() == "androidtv" }
    var platformLabel: String { isAndroidTv ? "Android TV" : "Apple TV" }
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
    var loadId: String = ""
    var loadState: String = ""
    var loadError: String = ""

    var isActive: Bool { status != "idle" && status != "ended" && (playing || buffering || !title.isEmpty) }
    var hasMedia: Bool { isActive }
    var supportsVolume: Bool { capabilities.contains("volume") || device.isAndroidTv }
}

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

struct LanTvOrigin {
    let deviceId: String
    let loadId: String
    let entry: MediaEntry
    let isAudio: Bool

    func plays(in session: LanTvCastSession?) -> Bool {
        guard let session else { return false }
        return session.device.id == deviceId && session.loadId == loadId && session.loadState == "loaded"
    }
}

enum LanTvLoad {
    private static let log = Logger(subsystem: "com.peartube.app", category: "LanTvLoad")
    static let watchLinkCapability = "watchLink"
    private static let maxQueue = 100
    // TV reads one request up to 64 KiB including headers.
    private static let maxBodyBytes = 65_536 - 1_024

    static func isReachable(_ url: String) -> Bool {
        guard let parsed = URL(string: url), let host = parsed.host?.lowercased(),
              ["http", "https"].contains(parsed.scheme?.lowercased() ?? "") else { return false }
        return !["peartube.ipc", "localhost", "127.0.0.1", "::1"].contains(host)
    }

    static func watchLink(_ entry: MediaEntry) -> String {
        let link = entry.magnetURL.trimmingCharacters(in: .whitespacesAndNewlines)
        return link.hasPrefix("peartube://watch/") ? link : ""
    }

    static func isPrivate(_ entry: MediaEntry) -> Bool { entry.isPrivate || entry.locked }

    static func problem(_ tv: LanTvCastSession, _ title: LanTvTitle, isPrivate: Bool) -> String? {
        let name = tv.device.name, pairs = tv.device.isAndroidTv
        if isPrivate {
            return pairs ? "This title is private. Pair \(name) to play it there." : "This title is private, so it can’t play on \(name)."
        }
        if !title.streamUrl.isEmpty { return nil }
        if title.watchLink.isEmpty { return "\(name) can’t open this stream. It plays only on this phone." }
        if tv.capabilities.contains(watchLinkCapability) { return nil }
        return pairs
            ? "The PearTube app on \(name) is too old to open library titles from this list. Pair the TV to play this now, or update its app."
            : "\(name) can’t play titles from your library. An Apple TV opens only direct streams from a phone."
    }

    static func pairHint(_ tv: LanTvCastDevice, _ title: LanTvTitle) -> String {
        tv.isAndroidTv && !title.watchLink.isEmpty ? " Pair the TV to play titles that this list can’t." : ""
    }

    static func queue(_ tracks: [LanTvTitle], around index: Int, besides body: [String: Any] = [:]) -> (items: [[String: Any]], index: Int) {
        func bytes(_ json: [String: Any]) -> Int {
            do { return try JSONSerialization.data(withJSONObject: json).count }
            catch { log.debug("LanTvLoad.queue json encode failed: \(error.localizedDescription, privacy: .public)"); return maxBodyBytes }
        }
        var first = index, last = index
        var size = bytes(body) + 64 + bytes(tracks[index].json)
        func take(_ i: Int) -> Bool {
            guard tracks.indices.contains(i), last - first + 2 <= maxQueue else { return false }
            let more = bytes(tracks[i].json) + 1
            guard size + more <= maxBodyBytes else { return false }
            size += more; return true
        }
        while take(last + 1) { last += 1 }
        while take(first - 1) { first -= 1 }
        return (tracks[first...last].map(\.json), index - first)
    }
}

struct LanTvStartWatch {
    enum Outcome: Equatable { case waiting, playing, failed(String) }
    let loadId: String
    private var firstPosition: Double?

    init(loadId: String) { self.loadId = loadId }

    mutating func read(_ st: LanTvCastSession) -> Outcome {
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
        guard let first = firstPosition else { firstPosition = st.positionMs; return .waiting }
        return st.positionMs == first ? .waiting : .playing
    }
}

@MainActor
final class LanTvCastClient: NSObject, ObservableObject, NetServiceBrowserDelegate, NetServiceDelegate {
    private static let log = Logger(subsystem: "com.peartube.app", category: "LanTvCastClient")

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
        browser?.delegate = nil; browser?.stop(); browser = nil
        for svc in resolving.values { svc.delegate = nil; svc.stop() }
        resolving.removeAll()
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didFind service: NetService, moreComing: Bool) {
        Task { @MainActor in
            self.resolving["\(service.name)|\(service.type)"] = service
            service.delegate = self
            service.schedule(in: .main, forMode: .common)
            service.resolve(withTimeout: 8)
        }
    }

    nonisolated func netServiceBrowser(_ browser: NetServiceBrowser, didRemove service: NetService, moreComing: Bool) {
        let name = service.name
        Task { @MainActor in self.devices.removeAll { $0.name == name } }
    }

    nonisolated func netServiceDidResolveAddress(_ sender: NetService) {
        let host = sender.hostName?.trimmingCharacters(in: CharacterSet(charactersIn: ".")) ?? ""
        let port = sender.port
        guard !host.isEmpty, port > 0 else { return }
        var txt: [String: String] = [:]
        if let data = sender.txtRecordData() {
            for (k, v) in NetService.dictionary(fromTXTRecord: data) {
                if let s = String(data: v, encoding: .utf8) { txt[k] = s }
            }
        }
        let dev = LanTvCastDevice(
            id: txt["id"]?.isEmpty == false ? (txt["id"] ?? host) : "tvos-\(host)-\(port)",
            name: txt["name"]?.isEmpty == false ? (txt["name"] ?? sender.name) : sender.name,
            host: host, port: port,
            platform: txt["platform"]?.isEmpty == false ? (txt["platform"] ?? "tvos") : "tvos"
        )
        Task { @MainActor in
            if let idx = self.devices.firstIndex(where: { $0.id == dev.id }) { self.devices[idx] = dev }
            else { self.devices.append(dev) }
            await self.probeDevice(dev)
        }
    }

    private static func normalizedName(_ raw: String) -> String {
        raw.lowercased().unicodeScalars.filter { CharacterSet.alphanumerics.contains($0) }.map(String.init).joined()
    }

    func matchingDevice(forReceiverId id: String, name: String) -> LanTvCastDevice? {
        let cleanId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanId.isEmpty, let byId = devices.first(where: { $0.id.caseInsensitiveCompare(cleanId) == .orderedSame }) { return byId }
        let cleanName = Self.normalizedName(name)
        return cleanName.isEmpty ? nil : devices.first { Self.normalizedName($0.name) == cleanName }
    }

    func standaloneDevices(excludingReceivers receivers: [(id: String, name: String)]) -> [LanTvCastDevice] {
        guard !receivers.isEmpty else { return devices }
        let matched = Set(receivers.compactMap { matchingDevice(forReceiverId: $0.id, name: $0.name)?.id })
        return devices.filter { !matched.contains($0.id) }
    }

    func isSameTv(receiverId: String, receiverName: String, as tvSession: LanTvCastSession?) -> Bool {
        guard let tvSession else { return false }
        let cleanId = receiverId.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanId.isEmpty && tvSession.device.id.caseInsensitiveCompare(cleanId) == .orderedSame { return true }
        let normRec = Self.normalizedName(receiverName)
        return !normRec.isEmpty && normRec == Self.normalizedName(tvSession.device.name)
    }

    func connect(to device: LanTvCastDevice) async {
        session = previews[device.id] ?? LanTvCastSession(device: device)
        await probeDevice(device)
        if let updated = previews[device.id], session?.device.id == device.id { session = updated }
    }

    func disconnect() { session = nil }

    func readState(_ device: LanTvCastDevice) async -> LanTvCastSession? {
        guard let url = URL(string: "http://\(device.host):\(device.port)/cast/state") else { return nil }
        do {
            let (data, response) = try await urlSession.data(from: url)
            guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            return parseSession(device: device, state: json["state"] as? [String: Any])
        } catch {
            Self.log.debug("readState(\(device.name, privacy: .public)) failed: \(error.localizedDescription, privacy: .public)")
            return nil
        }
    }

    func probeDevice(_ device: LanTvCastDevice) async {
        guard let parsed = await readState(device) else { return }
        previews[device.id] = parsed
        if session?.device.id == device.id { session = parsed }
    }

    func load(device: LanTvCastDevice, title: LanTvTitle, loadId: String, queue: [LanTvTitle] = [], queueIndex: Int = 0) async throws {
        var body = title.json
        body["loadId"] = loadId
        if queue.count > 1 {
            let (items, index) = LanTvLoad.queue(queue, around: queueIndex, besides: body)
            body["queue"] = items; body["queueIndex"] = index
        }
        _ = try await post(device: device, path: "/cast/load", body: body)
    }

    func show(_ playing: LanTvCastSession) { previews[playing.device.id] = playing; session = playing }

    func stop(_ device: LanTvCastDevice) async {
        do { _ = try await post(device: device, path: "/cast/command", body: ["action": "stop"]) }
        catch { Self.log.debug("LAN TV stop failed: \(error.localizedDescription, privacy: .public)") }
    }

    func command(
        action: String, positionMs: Double? = nil, deltaMs: Double? = nil, value: String? = nil,
        query: String? = nil, stream: Int? = nil, volume: Double? = nil, muted: Bool? = nil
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
        previews[device.id] = parsed
        if session?.device.id == device.id { session = parsed }
    }

    func refreshState() async {
        if let device = session?.device { await probeDevice(device) }
        for dev in devices where dev.id != session?.device.id { await probeDevice(dev) }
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
        guard !data.isEmpty else { return [:] }
        do { return (try JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:] }
        catch { Self.log.debug("post(\(path, privacy: .public)) decode failed: \(error.localizedDescription, privacy: .public)"); return [:] }
    }

    private func parseSession(device: LanTvCastDevice, state: [String: Any]?) -> LanTvCastSession {
        guard let st = state else { return LanTvCastSession(device: device) }
        let entry = st["entry"] as? [String: Any]
        let tracks = ((st["tracks"] as? [[String: Any]]) ?? []).compactMap { item -> LanTvTrackInfo? in
            guard let stream = (item["stream"] as? NSNumber)?.intValue, let kind = item["kind"] as? String, !kind.isEmpty else { return nil }
            return LanTvTrackInfo(stream: stream, kind: kind, codec: (item["codec"] as? String) ?? "",
                                  language: (item["language"] as? String) ?? "", title: (item["title"] as? String) ?? "")
        }
        let rawTab = st["currentTab"] as? String
        return LanTvCastSession(
            device: device, status: (st["status"] as? String) ?? "idle",
            playing: (st["playing"] as? Bool) ?? false, buffering: (st["buffering"] as? Bool) ?? false,
            positionMs: (st["positionMs"] as? NSNumber)?.doubleValue ?? 0, durationMs: (st["durationMs"] as? NSNumber)?.doubleValue ?? 0,
            mediaKind: (st["mediaKind"] as? String) ?? "none", playbackKind: (st["playbackKind"] as? String) ?? "",
            expanded: (st["expanded"] as? Bool) ?? false, hasNextTrack: (st["hasNextTrack"] as? Bool) ?? false,
            hasPrevTrack: (st["hasPrevTrack"] as? Bool) ?? false, title: (entry?["title"] as? String) ?? "",
            subtitle: (entry?["subtitle"] as? String) ?? "", artist: (entry?["artist"] as? String) ?? "",
            album: (entry?["album"] as? String) ?? "", error: (st["error"] as? String).flatMap { $0.isEmpty ? nil : $0 },
            currentTab: (rawTab?.isEmpty == false ? rawTab : nil) ?? "home", tabs: (st["tabs"] as? [String]) ?? [],
            canGoBack: (st["canGoBack"] as? Bool) ?? false, hasActiveVideo: (st["hasActiveVideo"] as? Bool) ?? false,
            hasActiveMusic: (st["hasActiveMusic"] as? Bool) ?? false, volume: (st["volume"] as? NSNumber)?.doubleValue ?? 1.0,
            muted: (st["muted"] as? Bool) ?? false, tracks: tracks,
            audioTrack: (st["audio"] as? NSNumber)?.intValue ?? -2, subtitleTrack: (st["subtitleTrack"] as? NSNumber)?.intValue ?? -2,
            capabilities: (st["capabilities"] as? [String]) ?? [], entryKey: (entry?["key"] as? String) ?? "",
            loadId: (st["loadId"] as? String) ?? "", loadState: (st["loadState"] as? String) ?? "", loadError: (st["loadError"] as? String) ?? ""
        )
    }
}
