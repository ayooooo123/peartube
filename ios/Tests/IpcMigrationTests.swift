import Foundation
import Schema
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

final class IpcMigrationTests: XCTestCase {
    private func hexString(_ data: Data) -> String {
        data.map { String(format: "%02x", $0) }.joined()
    }

    private func dataFromHex(_ hex: String) -> Data {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(hex.count / 2)
        var idx = hex.startIndex
        while idx < hex.endIndex {
            let next = hex.index(idx, offsetBy: 2)
            bytes.append(UInt8(hex[idx..<next], radix: 16) ?? 0)
            idx = next
        }
        return Data(bytes)
    }

    func testSchemaMatchesCrossLanguageWireFixtures() throws {
        // 1. media-open-req
        let openReq = MediaOpenReq(
            kind: "p2p",
            key: "imdb:tt0133093",
            blobs: String(repeating: "a", count: 64),
            blobSpec: Data([0x01, 0x02, 0x03, 0x04]),
            purpose: "play"
        )
        let openReqHex = "037032700e696d64623a7474303133333039334061616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161616161040102030404706c6179"
        XCTAssertEqual(hexString(try encode(mediaOpenReq, openReq)), openReqHex)
        let decodedOpenReq = try decode(mediaOpenReq, dataFromHex(openReqHex))
        XCTAssertEqual(decodedOpenReq.key, "imdb:tt0133093")
        XCTAssertEqual(decodedOpenReq.blobSpec, Data([0x01, 0x02, 0x03, 0x04]))

        // 2. media-open-res (positive size + seekable)
        let openRes = MediaOpenRes(
            handle: 7,
            size: 1_048_576,
            seekable: true,
            mime: "audio/flac",
            ext: "flac",
            suggestedFilename: "01 - X.flac"
        )
        let openResHex = "0107fe000020000a617564696f2f666c616304666c61630b3031202d20582e666c6163"
        XCTAssertEqual(hexString(try encode(mediaOpenRes, openRes)), openResHex)
        let decodedOpenRes = try decode(mediaOpenRes, dataFromHex(openResHex))
        XCTAssertEqual(decodedOpenRes.handle, 7)
        XCTAssertEqual(decodedOpenRes.size, 1_048_576)
        XCTAssertEqual(decodedOpenRes.seekable, true)
        XCTAssertEqual(decodedOpenRes.suggestedFilename, "01 - X.flac")

        // 3. media-open-res (unknown size = -1)
        let liveRes = MediaOpenRes(
            handle: 8,
            size: -1,
            seekable: false,
            mime: "video/mp2t",
            ext: "ts",
            suggestedFilename: ""
        )
        let liveResHex = "0008010a766964656f2f6d70327402747300"
        XCTAssertEqual(hexString(try encode(mediaOpenRes, liveRes)), liveResHex)
        let decodedLive = try decode(mediaOpenRes, dataFromHex(liveResHex))
        XCTAssertEqual(decodedLive.size, -1)
        XCTAssertEqual(decodedLive.seekable, false)

        // 4. media-read-req
        let readReq = MediaReadReq(handle: 7, offset: 524_288, length: 524_288)
        XCTAssertEqual(hexString(try encode(mediaReadReq, readReq)), "07fe00000800fe00000800")

        // 5. media-close-req + ok-res
        XCTAssertEqual(hexString(try encode(mediaCloseReq, MediaCloseReq(handle: 7))), "07")
        XCTAssertEqual(hexString(try encode(okRes, OkRes(ok: true))), "01")

        // 6. art-get-req + art-get-res
        let artReq = ArtGetReq(kind: "p2p", id: String(repeating: "b", count: 64), provider: "")
        XCTAssertEqual(
            hexString(try encode(artGetReq, artReq)),
            "03703270406262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626262626200"
        )
        let artRes = ArtGetRes(found: true, mime: "image/webp", etag: "\"abc\"", bytes: Data([0xDE, 0xAD, 0xBE, 0xEF]))
        XCTAssertEqual(
            hexString(try encode(artGetRes, artRes)),
            "010a696d6167652f7765627005226162632204deadbeef"
        )

        // 7. control-req, control-res, event-msg
        XCTAssertEqual(
            hexString(try encode(controlReq, ControlReq(method: "status", paramsJson: "{}"))),
            "06737461747573027b7d"
        )
        XCTAssertEqual(
            hexString(try encode(controlRes, ControlRes(resultJson: "{\"peers\":4}"))),
            "0b7b227065657273223a347d"
        )
        XCTAssertEqual(
            hexString(try encode(eventMsg, EventMsg(name: "update", payloadJson: "{}"))),
            "06757064617465027b7d"
        )
    }

    func testIsP2PEntryClassification() {
        let p2pLoopback = MediaEntry(
            key: "album:abc:s01e01",
            mediaID: "album:abc:s01e01",
            title: "X",
            size: 12_345_678,
            streamURL: "http://127.0.0.1:49343/?key=aaa&blob=bbb"
        )
        XCTAssertTrue(isP2PEntry(p2pLoopback))

        let p2pEmptyUrl = MediaEntry(
            key: "imdb:tt0133093",
            mediaID: "imdb:tt0133093",
            title: "The Matrix",
            size: 500_000_000,
            streamURL: ""
        )
        XCTAssertTrue(isP2PEntry(p2pEmptyUrl))

        let locked = MediaEntry(
            key: "imdb:tt0133093",
            mediaID: "imdb:tt0133093",
            title: "Locked",
            locked: true,
            streamURL: "http://127.0.0.1:8175/?key=aaa"
        )
        XCTAssertFalse(isP2PEntry(locked))

        let external = MediaEntry(
            key: "ext:tok-123",
            mediaID: "imdb:tt0133093",
            title: "External",
            streamURL: "http://127.0.0.1:8174/v1/external/stream/tok-123"
        )
        XCTAssertFalse(isP2PEntry(external))

        let discover = MediaEntry(
            key: "disc:youtube:abc123",
            mediaID: "clip:abc123",
            title: "Discover",
            streamURL: "http://127.0.0.1:8174/v1/discover/stream/abc123"
        )
        XCTAssertFalse(isP2PEntry(discover))

        let remoteHttps = MediaEntry(
            key: "clip:remote",
            mediaID: "clip:remote",
            title: "Remote",
            streamURL: "https://cdn.example.com/video.mp4"
        )
        XCTAssertFalse(isP2PEntry(remoteHttps))

        let uiSeed = MediaEntry(
            key: "seed-track-1",
            mediaID: "album:seed:s01e01",
            title: "Seed",
            streamURL: "http://127.0.0.1:1/seed-track-1.flac"
        )
        XCTAssertFalse(isP2PEntry(uiSeed))
    }

    func testRunningDownloadsNeverShareAName() {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let names = DownloadNames()
        XCTAssertEqual(names.reserve("film.mkv", in: folder), "film.mkv")
        XCTAssertEqual(names.reserve("Film.mkv", in: folder), "Film (2).mkv")
        names.release("film.mkv")
        XCTAssertEqual(names.reserve("film.mkv", in: folder), "film.mkv")
        XCTAssertEqual(names.reserve(".film.mkv.PART", in: folder), ".film.mkv.PART.mkv")
        XCTAssertEqual(names.reserve(".film.mkv.PART.mkv", in: folder), ".film.mkv.PART (2).mkv")
    }

    func testDownloadNeedsAKnownSize() throws {
        XCTAssertEqual(try AppModel.downloadSize(opened: 8, expected: 5), 8)
        XCTAssertEqual(try AppModel.downloadSize(opened: 0, expected: 5), 5)
        XCTAssertThrowsError(try AppModel.downloadSize(opened: 0, expected: 0)) { error in
            XCTAssertEqual(error.localizedDescription, "This title has no size, so it cannot be downloaded")
        }
    }

    func testParseIpcArtRequest() {
        let hex = String(repeating: "a", count: 64)
        let p2p = parseIpcArtRequest(url: URL(string: "http://127.0.0.1:8174/v1/art/\(hex)")!)
        XCTAssertEqual(p2p?.kind, "p2p")
        XCTAssertEqual(p2p?.id, hex)
        XCTAssertEqual(p2p?.provider, "")

        let disc = parseIpcArtRequest(url: URL(string: "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123")!)
        XCTAssertEqual(disc?.kind, "discover-thumb")
        XCTAssertEqual(disc?.id, "0123456789abcdef0123")

        let prov = parseIpcArtRequest(url: URL(string: "http://127.0.0.1:8174/v1/providers/youtube/thumb/dQw4w9WgXcQ")!)
        XCTAssertEqual(prov?.kind, "provider-thumb")
        XCTAssertEqual(prov?.provider, "youtube")
        XCTAssertEqual(prov?.id, "dQw4w9WgXcQ")

        XCTAssertNil(parseIpcArtRequest(url: URL(string: "https://images.metahub.space/poster/medium/tt0133093/img")!))
        XCTAssertNil(parseIpcArtRequest(url: URL(string: "http://127.0.0.1:8174/v1/poster/tt0133093")!))
    }

    func testMapLoopbackRouteToHRPC() {
        let settings = mapLoopbackRouteToHRPC(method: "GET", path: "v1/settings")
        XCTAssertEqual(settings?.method, "settings.get")

        let delCreator = mapLoopbackRouteToHRPC(
            method: "DELETE",
            path: "v1/discover/creators",
            percentEncodedTail: "youtube%3AUC123"
        )
        XCTAssertEqual(delCreator?.method, "discover.creators.delete")
        XCTAssertEqual(delCreator?.params["id"] as? String, "youtube:UC123")

        let feed = mapLoopbackRouteToHRPC(
            method: "GET",
            path: "v1/discover/feed",
            queryItems: [
                URLQueryItem(name: "limit", value: "25"),
                URLQueryItem(name: "refresh", value: "1"),
                URLQueryItem(name: "source", value: "youtube")
            ]
        )
        XCTAssertEqual(feed?.method, "discover.feed")
        XCTAssertEqual(feed?.params["limit"] as? Int, 25)
        XCTAssertEqual(feed?.params["refresh"] as? Bool, true)
        XCTAssertEqual(feed?.params["source"] as? String, "youtube")

        let browse = mapLoopbackRouteToHRPC(
            method: "POST",
            path: "v1/providers/soulseek/browse",
            body: ["peer": "alice"]
        )
        XCTAssertEqual(browse?.method, "providers.browse")
        XCTAssertEqual(browse?.params["name"] as? String, "soulseek")
        XCTAssertEqual(browse?.params["peer"] as? String, "alice")

        let title = mapLoopbackRouteToHRPC(
            method: "GET",
            path: "v1/catalog/title",
            queryItems: [URLQueryItem(name: "type", value: "movie")],
            percentEncodedTail: "tt0133093"
        )
        XCTAssertEqual(title?.method, "catalog.title")
        XCTAssertEqual(title?.params["id"] as? String, "tt0133093")
        XCTAssertEqual(title?.params["type"] as? String, "movie")
    }

    func testLoopbackApiNeverFallsThroughToURLSessionForVirtualIpcHost() async {
        let api = LoopbackApi(
            baseURL: URL(string: "http://peartube.ipc")!,
            transportProvider: { nil }
        )
        do {
            _ = try await api.requestRaw(method: "GET", path: "/v1/external/config", body: nil, timeout: 5)
            XCTFail("Expected virtual IPC host request without active transport to fail before URLSession")
        } catch let err as WorkerError {
            XCTAssertEqual(err.message, "The P2P worker is closed.")
        } catch {
            XCTFail("Expected WorkerError instead of URLSession/ATS error: \(error)")
        }
    }
}
