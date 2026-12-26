import Foundation
import Network
import UIKit

/// Incoming cast load request delivered over LAN HTTP to the Apple TV app.
struct TvCastLoadRequest: Equatable {
    let streamUrl: String
    let title: String
    let artist: String
    let album: String
    let artUrl: String
    let entryKey: String
    let entryId: String
    let mediaKind: String
    let startPositionMs: Int64
}

/// Incoming remote playback or navigation command delivered over LAN HTTP to the Apple TV app.
struct TvCastControlRequest: Equatable {
    let action: String
    let positionMs: Int64?
    let deltaMs: Int64?
    var value: String = ""
    var query: String = ""
    var stream: Int? = nil
    var volume: Double? = nil
    var muted: Bool? = nil
}

/// Pure parser for Apple TV LAN cast HTTP requests (unit-testable without sockets).
enum TvCastHttpCodec {
    struct ParsedRequest: Equatable {
        let method: String
        let path: String
        let body: Data
    }

    static func parseRequest(_ raw: Data) -> ParsedRequest? {
        guard let sep = raw.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        guard let head = String(data: raw[..<sep.lowerBound], encoding: .utf8) else { return nil }
        let lines = head.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let method = String(parts[0]).uppercased()
        let path = String(parts[1]).components(separatedBy: "?").first ?? String(parts[1])
        let body = Data(raw[sep.upperBound...])
        return ParsedRequest(method: method, path: path, body: body)
    }

    static func decodeLoad(_ body: Data) -> TvCastLoadRequest? {
        guard let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
        let streamUrl = (obj["streamUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !streamUrl.isEmpty else { return nil }
        let entry = obj["entry"] as? [String: Any]
        let title = (obj["title"] as? String) ?? (entry?["title"] as? String) ?? "PearTube Cast"
        let artist = (obj["artist"] as? String) ?? (entry?["artist"] as? String) ?? ""
        let album = (obj["album"] as? String) ?? (entry?["album"] as? String) ?? ""
        let artUrl = (obj["artUrl"] as? String) ?? (entry?["artUrl"] as? String) ?? ""
        let entryKey = (obj["entryKey"] as? String) ?? (entry?["key"] as? String) ?? ""
        let entryId = (obj["entryId"] as? String) ?? (entry?["id"] as? String) ?? ""
        let mediaKind = (obj["mediaKind"] as? String) ?? (entry?["mediaKind"] as? String) ?? ""
        let startPositionMs = (obj["startPositionMs"] as? NSNumber)?.int64Value ?? 0
        return TvCastLoadRequest(
            streamUrl: streamUrl,
            title: title,
            artist: artist,
            album: album,
            artUrl: artUrl,
            entryKey: entryKey,
            entryId: entryId,
            mediaKind: mediaKind,
            startPositionMs: max(0, startPositionMs)
        )
    }

    static func decodeCommand(_ body: Data) -> TvCastControlRequest? {
        guard let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return nil }
        let action = (obj["action"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !action.isEmpty else { return nil }
        let pos = (obj["positionMs"] as? NSNumber)?.int64Value
        let delta = (obj["deltaMs"] as? NSNumber)?.int64Value
        let value = (obj["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let query = (obj["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let stream = (obj["stream"] as? NSNumber)?.intValue
        let volume = (obj["volume"] as? NSNumber)?.doubleValue
        let muted = obj["muted"] as? Bool
        return TvCastControlRequest(
            action: action,
            positionMs: pos,
            deltaMs: delta,
            value: value,
            query: query,
            stream: stream,
            volume: volume,
            muted: muted
        )
    }

    static func jsonResponse(status: Int = 200, payload: [String: Any]) -> Data {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 400: reason = "Bad Request"
        case 404: reason = "Not Found"
        default: reason = "Error"
        }
        let body = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data("{}".utf8)
        let headers = [
            "HTTP/1.1 \(status) \(reason)",
            "Content-Type: application/json",
            "Content-Length: \(body.count)",
            "Connection: close",
            "Access-Control-Allow-Origin: *",
            "",
            ""
        ].joined(separator: "\r\n")
        var out = Data(headers.utf8)
        out.append(body)
        return out
    }
}

/// Lightweight LAN HTTP cast receiver for Apple TV using Network.framework (`NWListener`)
/// and Bonjour (`_peartube-tvcast._tcp`). Routes cast music loads into the minimized dedicated
/// music player and cast video loads into the video player.
@MainActor
final class TvCastReceiverServer: ObservableObject {
    @Published private(set) var isListening: Bool = false
    @Published private(set) var listeningPort: UInt16 = 0

    let deviceId: String
    let deviceName: String

    private var listener: NWListener?
    private let queue = DispatchQueue(label: "com.peartube.tv.castReceiver", qos: .userInitiated)

    var onLoad: ((TvCastLoadRequest) -> Void)?
    var onCommand: ((TvCastControlRequest) -> Void)?
    var stateProvider: (() -> [String: Any])?

    init() {
        let key = "peartube.tv.castDeviceId"
        if let saved = UserDefaults.standard.string(forKey: key), !saved.isEmpty {
            self.deviceId = saved
        } else {
            let fresh = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
            UserDefaults.standard.set(fresh, forKey: key)
            self.deviceId = fresh
        }
        let rawName = UIDevice.current.name.trimmingCharacters(in: .whitespacesAndNewlines)
        self.deviceName = rawName.isEmpty ? "Apple TV" : rawName
    }

    func start() {
        guard listener == nil else { return }
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            let nwListener: NWListener
            if let rawPort = ProcessInfo.processInfo.environment["PEARTUBE_CAST_PORT"],
               let portNum = UInt16(rawPort), portNum > 0,
               let nwPort = NWEndpoint.Port(rawValue: portNum) {
                nwListener = try NWListener(using: params, on: nwPort)
            } else {
                nwListener = try NWListener(using: params)
            }
            let txt = NWTXTRecord([
                "id": deviceId,
                "name": deviceName,
                "platform": "tvos",
                "v": "2"
            ])
            nwListener.service = NWListener.Service(
                name: deviceName,
                type: "_peartube-tvcast._tcp",
                domain: "local.",
                txtRecord: txt
            )
            nwListener.stateUpdateHandler = { [weak self] newState in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    switch newState {
                    case .ready:
                        self.isListening = true
                        self.listeningPort = nwListener.port?.rawValue ?? 0
                    case .failed, .cancelled:
                        self.isListening = false
                        self.listeningPort = 0
                    default:
                        break
                    }
                }
            }
            nwListener.newConnectionHandler = { [weak self] conn in
                self?.handleConnection(conn)
            }
            nwListener.start(queue: queue)
            self.listener = nwListener
        } catch {
            self.isListening = false
        }
    }

    func stop() {
        listener?.cancel()
        listener = nil
        isListening = false
        listeningPort = 0
    }

    nonisolated private func handleConnection(_ connection: NWConnection) {
        connection.start(queue: queue)
        receiveRequest(on: connection, accumulated: Data())
    }

    nonisolated private func receiveRequest(on connection: NWConnection, accumulated: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 32_768) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if error != nil {
                connection.cancel()
                return
            }
            var buffer = accumulated
            if let data {
                buffer.append(data)
            }
            if buffer.count > 65_536 {
                self.send(TvCastHttpCodec.jsonResponse(status: 400, payload: ["error": "Request too large"]), on: connection)
                return
            }
            if let sep = buffer.range(of: Data("\r\n\r\n".utf8)) {
                let headerStr = String(data: buffer[..<sep.lowerBound], encoding: .utf8) ?? ""
                let expectedBodyLen = self.parseContentLength(headerStr)
                let currentBodyLen = buffer.count - sep.upperBound
                if currentBodyLen >= expectedBodyLen || isComplete {
                    self.dispatchHttp(buffer, on: connection)
                    return
                }
            } else if isComplete {
                connection.cancel()
                return
            }
            self.receiveRequest(on: connection, accumulated: buffer)
        }
    }

    nonisolated private func parseContentLength(_ header: String) -> Int {
        for line in header.components(separatedBy: "\r\n") {
            let parts = line.split(separator: ":", maxSplits: 1)
            if parts.count == 2 && parts[0].trimmingCharacters(in: .whitespaces).lowercased() == "content-length" {
                return Int(parts[1].trimmingCharacters(in: .whitespaces)) ?? 0
            }
        }
        return 0
    }

    nonisolated private func dispatchHttp(_ raw: Data, on connection: NWConnection) {
        guard let req = TvCastHttpCodec.parseRequest(raw) else {
            send(TvCastHttpCodec.jsonResponse(status: 400, payload: ["error": "Malformed HTTP request"]), on: connection)
            return
        }
        Task { @MainActor [weak self] in
            guard let self else {
                connection.cancel()
                return
            }
            let responseData: Data
            switch (req.method, req.path) {
            case ("GET", "/cast/state"):
                let stateDict = self.stateProvider?() ?? ["status": "idle"]
                responseData = TvCastHttpCodec.jsonResponse(payload: [
                    "deviceId": self.deviceId,
                    "name": self.deviceName,
                    "platform": "tvos",
                    "state": stateDict
                ])
            case ("POST", "/cast/load"):
                if let load = TvCastHttpCodec.decodeLoad(req.body) {
                    self.onLoad?(load)
                    let stateDict = self.stateProvider?() ?? ["status": "loading"]
                    responseData = TvCastHttpCodec.jsonResponse(payload: [
                        "ok": true,
                        "state": stateDict
                    ])
                } else {
                    responseData = TvCastHttpCodec.jsonResponse(status: 400, payload: ["error": "streamUrl is required"])
                }
            case ("POST", "/cast/command"):
                if let cmd = TvCastHttpCodec.decodeCommand(req.body) {
                    self.onCommand?(cmd)
                    let stateDict = self.stateProvider?() ?? ["status": "idle"]
                    responseData = TvCastHttpCodec.jsonResponse(payload: [
                        "ok": true,
                        "state": stateDict
                    ])
                } else {
                    responseData = TvCastHttpCodec.jsonResponse(status: 400, payload: ["error": "action is required"])
                }
            default:
                responseData = TvCastHttpCodec.jsonResponse(status: 404, payload: ["error": "Not found"])
            }
            self.send(responseData, on: connection)
        }
    }

    nonisolated private func send(_ data: Data, on connection: NWConnection) {
        connection.send(content: data, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }
}
