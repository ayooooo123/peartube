import Foundation
import SwiftUI

struct LanTvCastDevice: Identifiable, Hashable {
    let id: String
    let name: String
    let host: String
    let port: Int
    let platform: String
}

struct LanTvCastSession: Equatable {
    let device: LanTvCastDevice
    var status: String = "idle"
    var playing: Bool = false
    var buffering: Bool = false
    var positionMs: Double = 0
    var durationMs: Double = 0
    var mediaKind: String = "music"
    var expanded: Bool = false
    var title: String = ""
    var artist: String = ""
    var album: String = ""
    var error: String? = nil

    var isActive: Bool {
        status != "idle" && status != "ended" && (playing || buffering || !title.isEmpty)
    }
}

/// Discovers and controls PearTube Apple TV (`_peartube-tvcast._tcp`) receivers on the local LAN.
@MainActor
final class LanTvCastClient: NSObject, ObservableObject, NetServiceBrowserDelegate, NetServiceDelegate {
    @Published private(set) var devices: [LanTvCastDevice] = []
    @Published private(set) var session: LanTvCastSession? = nil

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
        }
    }

    func load(
        device: LanTvCastDevice,
        streamUrl: String,
        title: String,
        artist: String = "",
        album: String = "",
        artUrl: String = "",
        entryKey: String = "",
        entryId: String = "",
        mediaKind: String = "music",
        startPositionMs: Double = 0
    ) async throws {
        let body: [String: Any] = [
            "streamUrl": streamUrl,
            "title": title,
            "artist": artist,
            "album": album,
            "artUrl": artUrl,
            "entryKey": entryKey,
            "entryId": entryId,
            "mediaKind": mediaKind,
            "startPositionMs": Int64(max(0, startPositionMs))
        ]
        let json = try await post(device: device, path: "/cast/load", body: body)
        self.session = parseSession(device: device, state: json["state"] as? [String: Any])
    }

    func command(action: String, positionMs: Double? = nil, deltaMs: Double? = nil) async throws {
        guard let device = session?.device else { return }
        var body: [String: Any] = ["action": action]
        if let positionMs { body["positionMs"] = Int64(max(0, positionMs)) }
        if let deltaMs { body["deltaMs"] = Int64(deltaMs) }
        let json = try await post(device: device, path: "/cast/command", body: body)
        let parsed = parseSession(device: device, state: json["state"] as? [String: Any])
        if action == "stop" || !parsed.isActive {
            self.session = nil
        } else {
            self.session = parsed
        }
    }

    func refreshState() async {
        guard let device = session?.device,
              let url = URL(string: "http://\(device.host):\(device.port)/cast/state") else { return }
        guard let (data, response) = try? await urlSession.data(from: url),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        let parsed = parseSession(device: device, state: json["state"] as? [String: Any])
        if parsed.isActive {
            self.session = parsed
        } else {
            self.session = nil
        }
    }

    private func post(device: LanTvCastDevice, path: String, body: [String: Any]) async throws -> [String: Any] {
        guard let url = URL(string: "http://\(device.host):\(device.port)\(path)") else {
            throw NSError(domain: "LanTvCastClient", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid Apple TV address."])
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await urlSession.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            throw NSError(domain: "LanTvCastClient", code: 2, userInfo: [NSLocalizedDescriptionKey: "Apple TV did not accept the cast request."])
        }
        return (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func parseSession(device: LanTvCastDevice, state: [String: Any]?) -> LanTvCastSession {
        guard let st = state else { return LanTvCastSession(device: device) }
        let entry = st["entry"] as? [String: Any]
        return LanTvCastSession(
            device: device,
            status: (st["status"] as? String) ?? "idle",
            playing: (st["playing"] as? Bool) ?? false,
            buffering: (st["buffering"] as? Bool) ?? false,
            positionMs: (st["positionMs"] as? NSNumber)?.doubleValue ?? 0,
            durationMs: (st["durationMs"] as? NSNumber)?.doubleValue ?? 0,
            mediaKind: (st["mediaKind"] as? String) ?? "music",
            expanded: (st["expanded"] as? Bool) ?? false,
            title: (entry?["title"] as? String) ?? "",
            artist: (entry?["artist"] as? String) ?? "",
            album: (entry?["album"] as? String) ?? "",
            error: (st["error"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        )
    }
}
