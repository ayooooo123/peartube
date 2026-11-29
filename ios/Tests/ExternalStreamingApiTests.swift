import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

final class ExternalStreamingApiTests: XCTestCase {
    func testTorrentEngineConfigDefaultsDecodeAndPayload() throws {
        let empty = try JSONDecoder().decode(TorrentEngineConfig.self, from: Data("{}".utf8))
        XCTAssertTrue(empty.enabled)
        XCTAssertEqual(empty.engineUrl, "")
        XCTAssertEqual(empty.cacheMaxMb, 512)
        XCTAssertEqual(empty.maxConnections, 64)
        XCTAssertFalse(empty.seedingEnabled)
        XCTAssertEqual(empty.maxUploadKbps, 0)
        XCTAssertEqual(empty.seedRatioLimit, 1.0, accuracy: 0.001)
        XCTAssertTrue(empty.dhtEnabled)

        let fullJSON = Data("""
        {
          "enabled": false,
          "engineUrl": "http://127.0.0.1:8090",
          "cacheMaxMb": "1024",
          "maxConnections": 128,
          "seedingEnabled": true,
          "maxUploadKbps": 2500,
          "seedRatioLimit": "2.5",
          "dhtEnabled": false
        }
        """.utf8)
        let full = try JSONDecoder().decode(TorrentEngineConfig.self, from: fullJSON)
        XCTAssertFalse(full.enabled)
        XCTAssertEqual(full.engineUrl, "http://127.0.0.1:8090")
        XCTAssertEqual(full.cacheMaxMb, 1024)
        XCTAssertEqual(full.maxConnections, 128)
        XCTAssertTrue(full.seedingEnabled)
        XCTAssertEqual(full.maxUploadKbps, 2500)
        XCTAssertEqual(full.seedRatioLimit, 2.5, accuracy: 0.001)
        XCTAssertFalse(full.dhtEnabled)

        let payload = full.toPayload()
        XCTAssertEqual(payload.count, 8)
        XCTAssertEqual(payload["enabled"] as? Bool, false)
        XCTAssertEqual(payload["engineUrl"] as? String, "http://127.0.0.1:8090")
        XCTAssertEqual(payload["cacheMaxMb"] as? Int, 1024)
        XCTAssertEqual(payload["maxConnections"] as? Int, 128)
        XCTAssertEqual(payload["seedingEnabled"] as? Bool, true)
        XCTAssertEqual(payload["maxUploadKbps"] as? Int, 2500)
        XCTAssertEqual((payload["seedRatioLimit"] as? Double) ?? 0, 2.5, accuracy: 0.001)
        XCTAssertEqual(payload["dhtEnabled"] as? Bool, false)
    }

    func testCapabilitiesAndConfigDecodeEmbeddedAndP2PMagnetFields() throws {
        let defaultCap = TorrentCapability()
        XCTAssertEqual(defaultCap.mode, "disabled")
        XCTAssertFalse(defaultCap.available)

        let cfgJSON = Data("""
        {
          "version": 1,
          "allowExternalOverClearnet": false,
          "shareMagnetIndex": false,
          "torrent": {
            "enabled": true,
            "cacheMaxMb": 768
          },
          "capabilities": {
            "debridCount": 1,
            "indexerCount": 2,
            "usenetReady": false,
            "torrent": {
              "available": true,
              "mode": "embedded",
              "enabled": true,
              "activeTorrents": 2,
              "cacheBytes": 1048576,
              "cacheMaxBytes": 536870912,
              "seedingEnabled": true
            },
            "p2pMagnetIndex": true,
            "homeRelayConfigured": true,
            "ready": true
          }
        }
        """.utf8)
        let cfg = try JSONDecoder().decode(ExternalStreamingConfig.self, from: cfgJSON)
        XCTAssertFalse(cfg.shareMagnetIndex)
        XCTAssertEqual(cfg.torrent.cacheMaxMb, 768)
        XCTAssertTrue(cfg.capabilities.torrent.available)
        XCTAssertEqual(cfg.capabilities.torrent.mode, "embedded")
        XCTAssertEqual(cfg.capabilities.torrent.activeTorrents, 2)
        XCTAssertEqual(cfg.capabilities.torrent.cacheBytes, 1_048_576, accuracy: 0.5)
        XCTAssertEqual(cfg.capabilities.torrent.cacheMaxBytes, 536_870_912, accuracy: 0.5)
        XCTAssertTrue(cfg.capabilities.torrent.seedingEnabled)
        XCTAssertTrue(cfg.capabilities.torrentAvailable)
        XCTAssertEqual(cfg.capabilities.torrentMode, "embedded")
        XCTAssertTrue(cfg.capabilities.p2pMagnetIndex)
        XCTAssertTrue(cfg.capabilities.homeRelayConfigured)
        XCTAssertTrue(cfg.capabilities.ready)

        let omittedShare = try JSONDecoder().decode(ExternalStreamingConfig.self, from: Data("{}".utf8))
        XCTAssertTrue(omittedShare.shareMagnetIndex)
        XCTAssertEqual(omittedShare.capabilities.torrent.mode, "disabled")
    }

    func testUnifiedSearchResultAndCandidateDecode() throws {
        let searchJSON = Data("""
        {
          "query": "Severance S01E01",
          "id": "imdb:tt11280740:s01e01",
          "imdbId": "tt11280740",
          "type": "series",
          "season": 1,
          "episode": 1,
          "peartube": {
            "library": [
              {
                "key": "lib-key-1",
                "id": "imdb:tt11280740:s01e01",
                "title": "Severance S01E01",
                "size": 1500000000,
                "local": true,
                "streamUrl": "/v1/blob/lib-key-1"
              }
            ],
            "global": [
              {
                "key": "glob-key-1",
                "id": "imdb:tt11280740:s01e01",
                "title": "Severance S01E01 1080p",
                "size": 1800000000,
                "magnetUrl": "peartube://watch?k=glob-key-1",
                "relays": 3
              }
            ]
          },
          "peartubeHits": [
            {
              "sourceKind": "peartube-library",
              "key": "lib-key-1",
              "id": "imdb:tt11280740:s01e01",
              "title": "Severance S01E01",
              "size": 1500000000,
              "local": true,
              "streamUrl": "/v1/blob/lib-key-1"
            },
            {
              "sourceKind": "peartube-global",
              "key": "glob-key-1",
              "id": "imdb:tt11280740:s01e01",
              "title": "Severance S01E01 1080p",
              "size": 1800000000,
              "magnetUrl": "peartube://watch?k=glob-key-1",
              "relays": 3
            }
          ],
          "candidates": [
            {
              "id": "cand-p2p-1",
              "title": "Severance.S01E01.1080p.WEB-DL",
              "kind": "magnet",
              "infoHash": "0123456789abcdef0123456789abcdef01234567",
              "fileIdx": 2,
              "sizeBytes": 2147483648,
              "seeders": 42,
              "relays": 4,
              "sourceKind": "p2p-magnet",
              "providerType": "torrent",
              "playable": true,
              "indexers": ["PearTube P2P", "Torrentio"],
              "trackers": ["udp://tracker.example:6969/announce"],
              "resolution": "1080p",
              "quality": "WEB-DL",
              "badges": ["1080p"]
            }
          ],
          "counts": {
            "peartube": 2,
            "p2pMagnets": 1,
            "externalIndexers": 0
          },
          "warnings": ["Indexer timeout on Zilean"],
          "homeRelayConfigured": true
        }
        """.utf8)

        let res = try JSONDecoder().decode(ExternalSearchResult.self, from: searchJSON)
        XCTAssertEqual(res.query, "Severance S01E01")
        XCTAssertEqual(res.type, "series")
        XCTAssertEqual(res.season, 1)
        XCTAssertEqual(res.episode, 1)
        XCTAssertEqual(res.counts.peartube, 2)
        XCTAssertEqual(res.counts.p2pMagnets, 1)
        XCTAssertEqual(res.counts.externalIndexers, 0)
        XCTAssertEqual(res.warnings, ["Indexer timeout on Zilean"])
        XCTAssertEqual(res.peartubeHits.count, 2)
        XCTAssertFalse(res.peartubeHits[0].isGlobal)
        XCTAssertTrue(res.peartubeHits[1].isGlobal)

        let cand = try XCTUnwrap(res.candidates.first)
        XCTAssertEqual(cand.sourceKind, "p2p-magnet")
        XCTAssertEqual(cand.providerType, "torrent")
        XCTAssertTrue(cand.playable)
        XCTAssertEqual(cand.relays, 4)
        XCTAssertEqual(cand.fileIdx, 2)
        XCTAssertEqual(cand.resolution, "1080p")
        XCTAssertEqual(cand.quality, "WEB-DL")
        XCTAssertEqual(cand.trackers, ["udp://tracker.example:6969/announce"])

        let untypedReq = ExternalSearchRequest(query: "Severance S01E01", type: nil, title: "Severance S01E01")
        XCTAssertNil(untypedReq.toPayload()["type"])
        let typedReq = ExternalSearchRequest(query: "Severance", type: "series")
        XCTAssertEqual(typedReq.toPayload()["type"] as? String, "series")

        // Verify fallback synthesis when peartubeHits and counts are omitted.
        let legacySearchJSON = Data("""
        {
          "id": "imdb:tt0111161",
          "peartube": {
            "library": [],
            "global": [
              {
                "key": "glob-legacy-1",
                "id": "imdb:tt0111161",
                "title": "Shawshank",
                "size": 1200000000,
                "magnetUrl": "peartube://watch?k=glob-legacy-1",
                "relays": 2
              }
            ]
          },
          "candidates": [
            {
              "id": "cand-ext-1",
              "title": "Shawshank.1994.1080p",
              "sourceKind": "external-indexer",
              "providerType": "torrent",
              "rejected": true,
              "rejectedReason": "CAM"
            }
          ]
        }
        """.utf8)
        let legacyRes = try JSONDecoder().decode(ExternalSearchResult.self, from: legacySearchJSON)
        XCTAssertEqual(legacyRes.peartubeHits.count, 1)
        XCTAssertTrue(legacyRes.peartubeHits[0].isGlobal)
        XCTAssertEqual(legacyRes.counts.peartube, 1)
        XCTAssertEqual(legacyRes.counts.p2pMagnets, 0)
        XCTAssertEqual(legacyRes.counts.externalIndexers, 1)
        XCTAssertFalse(legacyRes.candidates[0].playable)

        let saveReq = ExternalSaveRequest(
            token: "tok-1",
            streamToken: "tok-1",
            candidateId: "cand-1",
            id: "imdb:tt0111161",
            title: "Shawshank",
            year: 1994,
            target: "local"
        )
        let savePayload = saveReq.toPayload()
        XCTAssertEqual(savePayload["token"] as? String, "tok-1")
        XCTAssertEqual(savePayload["streamToken"] as? String, "tok-1")
        XCTAssertEqual(savePayload["candidateId"] as? String, "cand-1")
        XCTAssertEqual(savePayload["target"] as? String, "local")
        XCTAssertEqual(savePayload["year"] as? Int, 1994)
    }

    func testPlayResultDecodesBothLegacyAndUnifiedContracts() throws {
        let unifiedStreamJSON = Data("""
        {
          "kind": "stream",
          "streamToken": "tok-stream-99",
          "streamUrl": "/v1/external/stream/tok-stream-99",
          "filename": "movie.mkv",
          "sizeBytes": 1234567,
          "provider": "bittorrent",
          "cached": false,
          "canSave": true,
          "homeRelayConfigured": true
        }
        """.utf8)
        let streamRes = try JSONDecoder().decode(ExternalPlayResult.self, from: unifiedStreamJSON)
        XCTAssertFalse(streamRes.isPearTube)
        XCTAssertEqual(streamRes.kind, "stream")
        XCTAssertEqual(streamRes.mode, "external")
        XCTAssertEqual(streamRes.effectiveToken, "tok-stream-99")
        XCTAssertTrue(streamRes.effectiveCanSave)
        XCTAssertFalse(streamRes.cached)

        let legacyPearTubeJSON = Data("""
        {
          "mode": "peartube",
          "source": "library",
          "token": "tok-legacy-1",
          "canSaveToPearTube": false,
          "cached": true
        }
        """.utf8)
        let ptRes = try JSONDecoder().decode(ExternalPlayResult.self, from: legacyPearTubeJSON)
        XCTAssertTrue(ptRes.isPearTube)
        XCTAssertEqual(ptRes.kind, "peartube")
        XCTAssertEqual(ptRes.effectiveToken, "tok-legacy-1")
        XCTAssertFalse(ptRes.effectiveCanSave)
        XCTAssertTrue(ptRes.cached)
    }
}
