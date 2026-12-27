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

@MainActor
private func expectSoon(_ what: String, until condition: () -> Bool) async throws {
    let deadline = Date().addingTimeInterval(15)
    while !condition() {
        guard Date() < deadline else { return XCTFail("Timed out: \(what)") }
        try await Task.sleep(for: .milliseconds(5))
    }
}

private func stubbedApi() throws -> LoopbackApi {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.protocolClasses = [EngineStub.self]
    let base = try XCTUnwrap(URL(string: "http://127.0.0.1:1"))
    return LoopbackApi(baseURL: base, session: URLSession(configuration: configuration))
}

private func configJSON(_ state: AccountCopyState?, url: String = "https://relay.test") -> String {
    let field = state.map { #","accountCopy":"\#($0.rawValue)""# } ?? ""
    return #"{"homeRelay":{"url":"\#(url)"\#(field)}}"#
}

@MainActor
final class HomeRelayAccountCopyTests: XCTestCase {
    private var model: AppModel!
    private var api: LoopbackApi!
    private var savedOnboarding: Any?
    private let onboardingKey = "peartube.onboarding.completed"
    private let old = "https://old.test"
    private let new = "https://new.test"

    override func setUp() async throws {
        // With onboarding done, the model would start the real engine and load its config over the test's.
        savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        model = AppModel()
        api = try stubbedApi()
        EngineStub.reset()
    }

    override func tearDown() async throws {
        WorkerRPCTransport.current?.close()
        model = nil
        api = nil
        EngineStub.reset()
        UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
    }

    /// Loads this relay the way the screen does. Afterwards every request fails until the test sets an answer.
    private func show(_ state: AccountCopyState?, url: String = "https://relay.test") async {
        EngineStub.config(200, configJSON(state, url: url))
        await model.loadExternalConfig(using: api)
        XCTAssertEqual(model.externalConfig.homeRelay.url, url)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, state)
        EngineStub.reset()
    }

    private func expect(_ state: AccountCopyState?, url: String, line: UInt = #line) {
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, state, line: line)
        XCTAssertEqual(model.externalConfig.homeRelay.url, url, line: line)
    }

    private func relay(_ json: String) throws -> HomeRelayConfig {
        try JSONDecoder().decode(ExternalStreamingConfig.self, from: Data(json.utf8)).homeRelay
    }

    func testSwitchShowsOnlyForASavedRelayOnAnEngineThatReportsAState() throws {
        let older = try relay(#"{"homeRelay":{"enabled":true,"url":"https://relay.test"}}"#)
        XCTAssertNil(older.accountCopy)
        XCTAssertFalse(older.showsAccountCopy)
        XCTAssertFalse(try relay(#"{"homeRelay":{"url":"","accountCopy":"off"}}"#).showsAccountCopy)

        for state in [AccountCopyState.off, .on, .removing] {
            let saved = try relay(#"{"homeRelay":{"url":"https://relay.test","accountCopy":"\#(state.rawValue)"}}"#)
            XCTAssertEqual(saved.accountCopy, state)
            XCTAssertTrue(saved.showsAccountCopy)
        }
        let unknown = try relay(#"{"homeRelay":{"url":"https://relay.test","accountCopy":"later"}}"#)
        XCTAssertEqual(unknown.url, "https://relay.test")
        XCTAssertFalse(unknown.showsAccountCopy)
    }

    func testRemovalStaysVisibleAfterTheRelayIsDeleted() throws {
        XCTAssertTrue(try relay(#"{"homeRelay":{"url":"","accountCopy":"removing"}}"#).showsAccountCopy)
        XCTAssertFalse(try relay(#"{"homeRelay":{"url":"","accountCopy":"on"}}"#).showsAccountCopy)
    }

    func testAPendingRemovalIsOffAndANewRelayCanBeTurnedOn() async throws {
        await show(.removing)
        XCTAssertFalse(model.externalConfig.homeRelay.accountCopyIsOn)
        XCTAssertTrue(model.externalConfig.homeRelay.canChangeAccountCopy(draft: "https://relay.test"))

        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(200, configJSON(.on))
        await model.setAccountCopy(!model.externalConfig.homeRelay.accountCopyIsOn, using: api)
        XCTAssertEqual(EngineStub.taps, [#"POST /v1/external/account-copy {"enabled":true}"#])
        XCTAssertTrue(model.externalConfig.homeRelay.accountCopyIsOn)
    }

    func testAPendingRemovalWithoutARelayIsOffAndDisabled() throws {
        let deleted = try relay(#"{"homeRelay":{"url":"","accountCopy":"removing"}}"#)
        XCTAssertTrue(deleted.showsAccountCopy)
        XCTAssertFalse(deleted.accountCopyIsOn)
        XCTAssertFalse(deleted.canChangeAccountCopy(draft: ""))
    }

    func testAnAddressOfOnlySpacesIsNoRelay() throws {
        XCTAssertFalse(try relay(#"{"homeRelay":{"url":"  ","accountCopy":"on"}}"#).showsAccountCopy)
        XCTAssertFalse(try relay(#"{"homeRelay":{"url":"  ","accountCopy":"off"}}"#).showsAccountCopy)
        let removing = try relay(#"{"homeRelay":{"url":"  ","accountCopy":"removing"}}"#)
        XCTAssertTrue(removing.showsAccountCopy)
        XCTAssertFalse(removing.canChangeAccountCopy(draft: "  "))
    }

    func testARefusedTurnOnKeepsThePendingRemoval() async {
        await show(.removing)
        EngineStub.reply(400, #"{"error":"engine text","code":"OTHER_ACCOUNT"}"#)
        EngineStub.config(200, configJSON(.removing))
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .removing)
        XCTAssertEqual(model.accountCopyError, "This relay already keeps another account.")
    }

    func testAWrongTypeForTheStateKeepsTheRestOfTheRelay() throws {
        let wrong = try relay(#"{"homeRelay":{"enabled":true,"url":"https://relay.test","hasApiToken":true,"accountCopy":7}}"#)
        XCTAssertNil(wrong.accountCopy)
        XCTAssertTrue(wrong.enabled)
        XCTAssertEqual(wrong.url, "https://relay.test")
        XCTAssertTrue(wrong.hasApiToken)
    }

    func testPollsNeitherShowNorClearAnError() async {
        await show(.removing)
        EngineStub.reply(500, #"{"error":"RELAY_UNREACHABLE"}"#)
        EngineStub.config(500, #"{"error":"RELAY_UNREACHABLE"}"#)
        await model.refreshAccountCopy(using: api)
        XCTAssertEqual(EngineStub.requests.count, 1)
        XCTAssertNil(model.accountCopyError)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .removing)

        await model.setAccountCopy(false, using: api)
        let shown = model.accountCopyError
        XCTAssertEqual(shown, "The relay did not answer. Try again.")
        EngineStub.config(200, configJSON(.removing))
        await model.refreshAccountCopy(using: api)
        XCTAssertEqual(model.accountCopyError, shown)
    }

    func testRequestShowsTheStateTheEngineReportsNotTheOneTapped() async {
        await show(.on)
        EngineStub.reply(200, #"{"accountCopy":"off"}"#)
        EngineStub.config(200, configJSON(.removing))
        await model.setAccountCopy(false, using: api)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .removing)
        XCTAssertNil(model.accountCopyError)
        XCTAssertFalse(model.accountCopyBusy)
        XCTAssertEqual(EngineStub.taps, [#"POST /v1/external/account-copy {"enabled":false}"#])
        XCTAssertEqual(EngineStub.requests.count, 2, "One config read follows the tap")

        let route = mapLoopbackRouteToHRPC(method: "POST", path: "v1/external/account-copy", body: ["enabled": true])
        XCTAssertEqual(route?.method, "external.account-copy")
        XCTAssertEqual(route?.params["enabled"] as? Bool, true)
    }

    func testEachRefusalShowsItsSentenceAndKeepsTheOldState() async {
        let general = "That did not work. Try again."
        let texts = [
            "NO_TOKEN": "Add the relay token first.",
            "INSECURE_URL": "Use a secure (https) address for this relay.",
            "RELAY_UNREACHABLE": "The relay did not answer. Try again.",
            "RELAY_TOO_OLD": "Update the relay first.",
            "WRONG_RELAY": "This is not the relay you set up. Check the address.",
            "OTHER_ACCOUNT": "This relay already keeps another account.",
            "LOCKED": "Unlock PearTube, or link this device again if it was removed.",
            "SOMETHING_NEW": general
        ]
        for (code, text) in texts {
            await show(.off)
            EngineStub.reply(400, #"{"error":"engine text","code":"\#(code)"}"#)
            await model.setAccountCopy(true, using: api)
            XCTAssertEqual(model.accountCopyError, text, code)
            XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off, code)
            XCTAssertFalse(model.accountCopyBusy, code)
            // The Rust engine sends the code only inside its message.
            XCTAssertEqual(accountCopyErrorText(AppFailure("\(code): engine text")), text, code)
        }
        EngineStub.reply(200, #"{"accountCopy":"later"}"#)
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.accountCopyError, general)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off)
    }

    func testDoubleTapSendsOneRequest() async {
        await show(.off)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#, delay: 0.2)
        EngineStub.config(200, configJSON(.on))
        let first = Task { await self.model.setAccountCopy(true, using: self.api) }
        let second = Task { await self.model.setAccountCopy(true, using: self.api) }
        await first.value
        await second.value
        XCTAssertEqual(EngineStub.taps.count, 1)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on)
    }

    func testARefusedTurnOffShowsTheRemovalThatTheEngineSaved() async throws {
        await show(.on)
        EngineStub.reply(409, #"{"error":"engine text","code":"WRONG_RELAY"}"#, delay: 0.3)
        EngineStub.config(200, configJSON(.removing))
        let tap = Task { await self.model.setAccountCopy(false, using: self.api) }
        try await expectSoon("the tap is sent") { EngineStub.taps.count == 1 }
        XCTAssertTrue(model.accountCopyBusy)
        XCTAssertTrue(model.externalConfig.homeRelay.accountCopyIsOn)
        await tap.value
        XCTAssertEqual(EngineStub.requests.count, 2, "One config read follows the tap at once")
        XCTAssertFalse(model.externalConfig.homeRelay.accountCopyIsOn)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopyHelp, "The relay may still have a copy of your account.")
        XCTAssertEqual(model.accountCopyError, "This is not the relay you set up. Check the address.")
        await model.refreshAccountCopy(using: api)
        XCTAssertEqual(model.accountCopyError, "This is not the relay you set up. Check the address.")
        XCTAssertEqual(EngineStub.taps.count, 1)
    }

    /// Taps On, and answers the read after the tap only when a newer read already shows On.
    private func answerInReverse(late: AccountCopyState?) async throws {
        await show(.off)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(200, configJSON(late), delay: 1)
        let tap = Task { await self.model.setAccountCopy(true, using: self.api) }
        try await expectSoon("the read after the tap is sent") { EngineStub.requests.count == 2 }
        EngineStub.config(200, configJSON(.on))
        await model.refreshAccountCopy(using: api)
        expect(.on, url: "https://relay.test")
        XCTAssertTrue(model.accountCopyBusy, "The older read is still open")
        await tap.value
        XCTAssertFalse(model.accountCopyBusy)
    }

    func testTwoReadsAfterATapAnsweredInReverseKeepTheNewerState() async throws {
        try await answerInReverse(late: .off)
        expect(.on, url: "https://relay.test")
        XCTAssertEqual(EngineStub.requests.count, 3, "The dropped read has a newer one on screen and asks no more")
    }

    func testALateReplyWithoutTheStateDoesNotHideTheRow() async throws {
        try await answerInReverse(late: nil)
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)
        EngineStub.config(200, configJSON(.removing))
        await model.refreshAccountCopy(using: api)
        expect(.removing, url: "https://relay.test")
    }

    func testTwoLoadsAnsweredInReverseKeepTheNewerAddressAndState() async throws {
        EngineStub.config(200, configJSON(.off, url: old), delay: 1)
        let first = Task { await self.model.loadExternalConfig(using: self.api) }
        try await expectSoon("the first load is sent") { EngineStub.requests.count == 1 }
        EngineStub.config(200, configJSON(.on, url: new))
        await model.loadExternalConfig(using: api)
        await first.value
        expect(.on, url: new)
        XCTAssertEqual(EngineStub.requests.count, 2, "A newer load never makes the older one ask again")
    }

    func testAnOldLoadNeverReplacesANewerTimerRead() async throws {
        EngineStub.config(200, configJSON(.off, url: old), delay: 1)
        let load = Task { await self.model.loadExternalConfig(using: self.api) }
        try await expectSoon("the load is sent") { EngineStub.requests.count == 1 }
        EngineStub.config(200, configJSON(.on, url: new))
        await model.refreshAccountCopy(using: api)
        expect(.on, url: new)
        await load.value
        expect(.on, url: new)
    }

    /// Relay A refuses a tap; then a timer read reports relay B. Returns the form as it was with relay A.
    private func replaceTheRelayAfterARefusal() async -> ExternalSettingsForm {
        await show(.off, url: old)
        EngineStub.reply(409, #"{"error":"engine text","code":"OTHER_ACCOUNT"}"#)
        EngineStub.config(200, configJSON(.off, url: old))
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.accountCopyError, "This relay already keeps another account.")
        var form = ExternalSettingsForm()
        form.follow(model.externalSettings)
        EngineStub.config(200, configJSON(.on, url: new))
        await model.refreshAccountCopy(using: api)
        return form
    }

    func testATimerReadOfAnotherRelayMovesTheFieldTheSwitchAndTheError() async {
        var form = await replaceTheRelayAfterARefusal()
        expect(.on, url: new)
        form.draft.homeRelayUrl = " \(old) "
        form.follow(model.externalSettings)
        XCTAssertEqual(form.draft.homeRelayUrl, new)
        XCTAssertTrue(model.externalConfig.homeRelay.canChangeAccountCopy(draft: form.draft.homeRelayUrl))
        XCTAssertNil(model.accountCopyError)

        EngineStub.config(200, configJSON(.off, url: old))
        await model.refreshAccountCopy(using: api)
        XCTAssertNil(model.accountCopyError, "The old sentence does not come back with the old address")
    }

    func testAnEditedAddressStaysAndDisablesTheSwitch() async {
        var form = await replaceTheRelayAfterARefusal()
        form.draft.homeRelayUrl = "https://draft.test"
        form.follow(model.externalSettings)
        let after = model.externalConfig.homeRelay
        XCTAssertEqual(form.draft.homeRelayUrl, "https://draft.test")
        XCTAssertFalse(after.canChangeAccountCopy(draft: form.draft.homeRelayUrl))
        XCTAssertTrue(after.canChangeAccountCopy(draft: " \(new) "), "The draft equals the saved address again")

        // The person types the address of the relay before; a poll without news must not take it away.
        form.draft.homeRelayUrl = old
        form.follow(model.externalSettings)
        XCTAssertEqual(form.draft.homeRelayUrl, old)
    }

    private func settings(_ json: String) throws -> ExternalSettings {
        let config = try JSONDecoder().decode(ExternalStreamingConfig.self, from: Data(json.utf8))
        return ExternalSettings(config: config, owner: UUID(), account: "a")
    }

    func testAReadThatChangesOneSettingKeepsUnsavedTextInTheOthers() throws {
        var form = ExternalSettingsForm()
        form.follow(try settings(#"{"torrent":{"cacheMaxMb":512,"maxUploadKbps":10},"usenet":{"bridge":{"url":"https://a.test"}}}"#))
        form.draft.torrentCacheMaxMb = "2048"
        form.draft.bridgeUrl = "https://draft.test"
        form.follow(try settings(
            #"{"torrent":{"cacheMaxMb":512,"maxUploadKbps":20},"usenet":{"bridge":{"enabled":true,"url":"https://a.test"}}}"#
        ))
        XCTAssertEqual(form.draft.torrentCacheMaxMb, "2048")
        XCTAssertEqual(form.draft.torrentMaxUploadKbps, "20")
        XCTAssertEqual(form.draft.bridgeUrl, "https://draft.test")
        XCTAssertTrue(form.draft.bridgeEnabled)
    }

    func testASaveTakesTheSavedFormButKeepsTextTypedMeanwhileAndOtherGroups() throws {
        var form = ExternalSettingsForm()
        form.follow(try settings(#"{"homeRelay":{"url":"https://a.test"}}"#))
        form.draft.homeRelayUrl = "https://b.test/"
        form.draft.homeRelayToken = "secret"
        form.draft.torrentCacheMaxMb = "2048"
        let sent = form.draft
        let saved = try settings(#"{"homeRelay":{"url":"https://b.test"}}"#)

        var typed = form
        typed.draft.homeRelayUrl = "https://c.test"
        typed.saveEnded(.homeRelay, sent: sent, settings: saved)
        XCTAssertEqual(typed.draft.homeRelayUrl, "https://c.test")

        form.saveEnded(.homeRelay, sent: sent, settings: saved)
        XCTAssertEqual(form.draft.homeRelayUrl, "https://b.test")
        XCTAssertEqual(form.draft.homeRelayToken, "")
        XCTAssertEqual(form.draft.torrentCacheMaxMb, "2048")
    }

    func testAnAnswerNeverSpeaksForTheRelayThatReplacedTheOldOne() async {
        let answers = [(200, #"{"accountCopy":"on"}"#), (409, #"{"error":"engine text","code":"WRONG_RELAY"}"#)]
        for (status, answer) in answers {
            await show(.off, url: old)
            EngineStub.reply(status, answer)
            EngineStub.config(200, configJSON(.removing, url: new))
            await model.setAccountCopy(true, using: api)
            expect(.removing, url: new)
            XCTAssertNil(model.accountCopyError, "\(status)")
            EngineStub.config(200, configJSON(.off, url: old))
            await model.refreshAccountCopy(using: api)
            XCTAssertNil(model.accountCopyError, "\(status): the sentence does not come back with the old address")
        }
    }

    func testARemovalStaysVisibleAndDisabledWhenTheSavedAddressDisappears() async {
        await show(.removing, url: old)
        var form = ExternalSettingsForm()
        form.follow(model.externalSettings)
        EngineStub.config(200, configJSON(.removing, url: ""))
        await model.refreshAccountCopy(using: api)
        form.follow(model.externalSettings)
        let after = model.externalConfig.homeRelay
        XCTAssertTrue(after.showsAccountCopy)
        XCTAssertEqual(form.draft.homeRelayUrl, "")
        XCTAssertFalse(after.canChangeAccountCopy(draft: form.draft.homeRelayUrl))
        XCTAssertFalse(after.canChangeAccountCopy(draft: old))
    }

    func testASaveThatATapOvertookNeverMixesTwoRelays() async throws {
        await show(.off, url: old)
        EngineStub.save(200, configJSON(.off, url: new), delay: 1)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(200, configJSON(.on, url: new))
        let save = Task { await self.model.updateExternalConfig([:], using: self.api) }
        try await expectSoon("the save is sent") { EngineStub.requests.count == 1 }
        await model.setAccountCopy(true, using: api)
        expect(.on, url: new)
        let saved = await save.value
        XCTAssertTrue(saved)
        expect(.on, url: new)
    }

    func testAFailedReadChangesNothingAndTheNextOneIsApplied() async {
        await show(.on, url: old)
        await model.refreshAccountCopy(using: api)
        expect(.on, url: old)
        EngineStub.config(200, configJSON(.off, url: new))
        await model.refreshAccountCopy(using: api)
        expect(.off, url: new)
    }

    func testALoadThatATapOvertookReadsAgain() async throws {
        await show(.off, url: old)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(200, configJSON(.off, url: old), delay: 1)
        let load = Task { await self.model.loadExternalConfig(using: self.api) }
        try await expectSoon("the load is sent") { EngineStub.requests.count == 1 }
        // The read after the tap fails, so nothing newer is on the way.
        EngineStub.config(500, "")
        await model.setAccountCopy(true, using: api)
        EngineStub.config(200, configJSON(.on, url: new))
        await load.value
        expect(.on, url: new)
    }

    func testTheSwitchFollowsAnotherDeviceInEveryState() async throws {
        await show(.off)
        let watch = Task { await self.model.watchAccountCopy(every: .milliseconds(10), using: self.api) }
        defer { watch.cancel() }
        for state in [AccountCopyState.on, .removing, .off] {
            EngineStub.config(200, configJSON(state))
            try await expectSoon(state.rawValue) { model.externalConfig.homeRelay.accountCopy == state }
        }
        XCTAssertTrue(EngineStub.taps.isEmpty)
    }

    func testAConfigWithoutTheStateHidesTheRowAndAFailedReadDoesNot() async {
        await show(.off)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(500, "")
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off)
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)

        await model.refreshAccountCopy(using: api)
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)

        EngineStub.config(200, configJSON(nil))
        await model.refreshAccountCopy(using: api)
        XCTAssertFalse(model.externalConfig.homeRelay.showsAccountCopy)

        await show(.off)
        EngineStub.config(200, configJSON(nil))
        await model.setAccountCopy(true, using: api)
        XCTAssertFalse(model.externalConfig.homeRelay.showsAccountCopy)
    }

    func testAReadThatStartsDuringATapAndEndsAfterItIsDropped() async throws {
        for late in [AccountCopyState.removing, .off] {
            await show(.removing)
            EngineStub.reply(200, #"{"accountCopy":"on"}"#, delay: 0.3)
            EngineStub.config(200, configJSON(late), delay: 1.5)
            let tap = Task { await self.model.setAccountCopy(true, using: self.api) }
            try await expectSoon("the tap is sent") { EngineStub.taps.count == 1 }
            let read = Task { await self.model.refreshAccountCopy(using: self.api) }
            try await expectSoon("the read is sent") { EngineStub.requests.count == 2 }
            EngineStub.config(200, configJSON(.on))
            await tap.value
            XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on, late.rawValue)
            await read.value
            XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on, late.rawValue)
        }
    }

    func testASlowReadFromBeforeATapNeverReplacesTheNewerState() async throws {
        await show(.off)
        EngineStub.reply(200, #"{"accountCopy":"on"}"#, delay: 0.3)
        EngineStub.config(200, configJSON(.off), delay: 1.5)
        let before = Task { await self.model.refreshAccountCopy(using: self.api) }
        try await expectSoon("the read is sent") { EngineStub.requests.count == 1 }
        EngineStub.config(200, configJSON(.on))
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on)
        await before.value
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on)
    }
}

/// The account changes at the same relay address, through the start that a linked account uses.
@MainActor
final class HomeRelayAccountSwitchTests: XCTestCase {
    private var hooks: RuntimeHooks!
    private var model: AppModel!
    private var savedOnboarding: Any?
    private let onboardingKey = "peartube.onboarding.completed"

    override func setUp() async throws {
        savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        EngineStub.reset()
    }

    /// How the worker answers the first config read of the new account. A held answer comes after 1.5 s.
    private enum FirstRead: String { case good, held, fails }

    /// Opens account A. `switchAccount` then opens account B in the same worker.
    private func open(_ firstRead: FirstRead = .good, oldUrl: String = "https://relay.test") async throws {
        let script = FakeWorker.onboarding(holdsWords: true, hasChannel: false, settingsAccount: "", reopenFails: false)
            .replacingOccurrences(of: "const results = {", with: """
            let newReads = 0
            const results = {
              'external.config.get': () => {
                if (channel && ++newReads === 1 && '\(firstRead.rawValue)' === 'fails') throw new Error('not yet')
                return { homeRelay: { url: channel ? 'https://relay.test' : '\(oldUrl)', accountCopy: 'off' } }
              },
            """)
            .replacingOccurrences(of: "if (method !== 'external.play') return answer()", with: """
            if (method === 'external.config.get' && newReads === 1 && '\(firstRead.rawValue)' === 'held') {
                return setTimeout(answer, 1500)
              }
              if (method !== 'external.play') return answer()
            """)
        hooks = try RuntimeHooks(script: script)
        model = AppModel()
        try await expectSoon("the model is idle") { !self.model.busy }
        model.onboardingCompleted = false
        await model.start()
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off)
        XCTAssertEqual(model.externalConfig.homeRelay.url, oldUrl)
    }

    private func startOtherAccount() async {
        await model.start(masterSeed: String(repeating: "a", count: 64), replaceAccount: true)
    }

    private func expectNoSettings(line: UInt = #line) {
        XCTAssertEqual(model.externalConfig.homeRelay.url, "", line: line)
        XCTAssertFalse(model.externalConfig.homeRelay.showsAccountCopy, line: line)
    }

    func testATapBeforeTheNewAccountAnswersSendsNothing() async throws {
        try await open(.held)
        let api = try stubbedApi()
        let change = Task { await self.startOtherAccount() }
        try await expectSoon("the new account is open") { !self.model.status.string("channel").isEmpty }
        expectNoSettings()
        await model.setAccountCopy(true, using: api)
        XCTAssertTrue(EngineStub.taps.isEmpty)
        XCTAssertFalse(model.accountCopyBusy)
        await change.value
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)
    }

    func testAFailedFirstReadOfTheNewAccountIsRepeatedAndThenATapSendsOneRequest() async throws {
        try await open(.fails)
        let api = try stubbedApi()
        await startOtherAccount()
        expectNoSettings()
        await model.setAccountCopy(true, using: api)
        XCTAssertTrue(EngineStub.taps.isEmpty)

        let watch = Task { await self.model.watchAccountCopy(every: .milliseconds(10)) }
        defer { watch.cancel() }
        try await expectSoon("the new row shows") { self.model.externalConfig.homeRelay.showsAccountCopy }
        watch.cancel()
        await watch.value
        XCTAssertNil(model.externalConfigError)

        EngineStub.reply(200, #"{"accountCopy":"on"}"#)
        EngineStub.config(200, configJSON(.on))
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(EngineStub.taps.count, 1)
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .on)
    }

    func testTheNewRowShowsAlsoWhenTheOldOneWasHidden() async throws {
        try await open(oldUrl: "")
        XCTAssertFalse(model.externalConfig.homeRelay.showsAccountCopy)
        await switchAccount()
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)
    }

    func testASaveBeforeTheNewAccountAnswersSendsNothing() async throws {
        try await open(.held)
        let api = try stubbedApi()
        let change = Task { await self.startOtherAccount() }
        try await expectSoon("the new account is open") { !self.model.status.string("channel").isEmpty }
        let saved = await model.updateExternalConfig(["homeRelay": ["url": "https://relay.test"]], using: api)
        XCTAssertFalse(saved)
        XCTAssertFalse(EngineStub.requests.contains { $0.hasPrefix("PUT ") })
        await change.value
    }

    func testATapOrASaveFromTheOldScreenSendsNothingAfterTheNewAccountAnswered() async throws {
        try await open()
        let api = try stubbedApi()
        let screen = try XCTUnwrap(model.externalSettings).owner
        await switchAccount()
        await model.setAccountCopy(true, from: screen, using: api)
        let saved = await model.updateExternalConfig([:], from: screen, using: api)
        XCTAssertFalse(saved)
        XCTAssertTrue(EngineStub.requests.allSatisfy { $0.hasPrefix("GET ") })
    }

    func testUnsavedTextStaysWithTheAccountAndGoesWithIt() async throws {
        try await open()
        var form = ExternalSettingsForm()
        form.follow(model.externalSettings)
        form.draft.homeRelayUrl = "https://draft.test"
        form.draft.homeRelayToken = "secret"
        await switchAccount()
        XCTAssertTrue(form.follow(model.externalSettings), "Another account")
        XCTAssertEqual(form.draft.homeRelayUrl, "https://relay.test")
        XCTAssertEqual(form.draft.homeRelayToken, "")

        form.draft.homeRelayUrl = "https://draft.test"
        let before = form.owner
        await model.start()
        XCTAssertNotEqual(model.externalSettings?.owner, before, "The engine started again")
        XCTAssertFalse(form.follow(nil))
        XCTAssertFalse(form.follow(model.externalSettings), "The same account")
        XCTAssertEqual(form.draft.homeRelayUrl, "https://draft.test")
        XCTAssertTrue(model.externalConfig.homeRelay.showsAccountCopy)
    }

    override func tearDown() async throws {
        model?.onboardingCompleted = false
        WorkerRPCTransport.current?.close()
        model = nil
        hooks?.remove()
        EngineStub.reset()
        UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
    }

    private func switchAccount() async {
        await startOtherAccount()
        XCTAssertEqual(model.status.string("channel"), String(repeating: "c", count: 64))
        XCTAssertEqual(model.externalConfig.homeRelay.url, "https://relay.test")
    }

    private func expectNothingFromTheOldAccount(status: Int, answer: String) async throws {
        try await open()
        let api = try stubbedApi()
        EngineStub.reply(status, answer, delay: 1.5)
        EngineStub.config(200, #"{"homeRelay":{"url":"https://relay.test","accountCopy":"off"}}"#)
        let tap = Task { await self.model.setAccountCopy(true, using: api) }
        try await expectSoon("the tap is sent") { EngineStub.taps.count == 1 }
        await switchAccount()
        await tap.value
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off)
        XCTAssertNil(model.accountCopyError)
        XCTAssertFalse(model.accountCopyBusy)
    }

    func testALateSuccessOfTheOldAccountIsNotShown() async throws {
        try await expectNothingFromTheOldAccount(status: 200, answer: #"{"accountCopy":"on"}"#)
    }

    func testALateErrorOfTheOldAccountIsNotShown() async throws {
        try await expectNothingFromTheOldAccount(
            status: 409, answer: #"{"error":"engine text","code":"OTHER_ACCOUNT"}"#
        )
    }

    func testAShownErrorOfTheOldAccountDisappears() async throws {
        try await open()
        let api = try stubbedApi()
        EngineStub.reply(409, #"{"error":"engine text","code":"OTHER_ACCOUNT"}"#)
        EngineStub.config(200, configJSON(.off))
        await model.setAccountCopy(true, using: api)
        XCTAssertEqual(model.accountCopyError, "This relay already keeps another account.")
        await switchAccount()
        XCTAssertNil(model.accountCopyError)
    }

    func testALateReadOfTheOldAccountIsNotShown() async throws {
        try await open()
        let api = try stubbedApi()
        EngineStub.config(200, #"{"homeRelay":{"url":"https://relay.test","accountCopy":"on"}}"#, delay: 1.5)
        let read = Task { await self.model.refreshAccountCopy(using: api) }
        try await expectSoon("the read is sent") { EngineStub.requests.count == 1 }
        // The dropped read asks again, and then the new account answers.
        EngineStub.config(200, configJSON(.off))
        await switchAccount()
        await read.value
        XCTAssertEqual(model.externalConfig.homeRelay.accountCopy, .off)
    }
}

/// Answers a tap (POST), a save (PUT) and a config read (GET) with one canned reply each, and records what was sent.
private final class EngineStub: URLProtocol {
    private static let lock = NSLock()
    private static var tapReply = (status: 500, body: "", delay: 0.0)
    private static var configReply = (status: 500, body: "", delay: 0.0)
    private static var saveReply = (status: 500, body: "", delay: 0.0)
    private static var sent: [String] = []

    static var requests: [String] { lock.withLock { sent } }
    static var taps: [String] { requests.filter { $0.hasPrefix("POST ") } }
    static func reset() {
        lock.withLock { sent = []; tapReply = (500, "", 0); configReply = (500, "", 0); saveReply = (500, "", 0) }
    }
    static func reply(_ status: Int, _ body: String, delay: Double = 0) {
        lock.withLock { tapReply = (status, body, delay) }
    }
    static func save(_ status: Int, _ body: String, delay: Double = 0) {
        lock.withLock { saveReply = (status, body, delay) }
    }
    static func config(_ status: Int, _ body: String, delay: Double = 0) {
        lock.withLock { configReply = (status, body, delay) }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url else { return }
        var body = Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while case let count = stream.read(&buffer, maxLength: buffer.count), count > 0 {
                body.append(contentsOf: buffer[..<count])
            }
            stream.close()
        }
        let line = "\(request.httpMethod ?? "") \(url.path) \(String(decoding: body, as: UTF8.self))"
        let reply = Self.lock.withLock {
            Self.sent.append(line)
            switch request.httpMethod {
            case "POST": return Self.tapReply
            case "PUT": return Self.saveReply
            default: return Self.configReply
            }
        }
        guard let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: nil, headerFields: nil) else { return }
        // All stubs share one loading thread, so a sleep here would also hold back the later requests.
        DispatchQueue.global().asyncAfter(deadline: .now() + reply.delay) { [self] in
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(reply.body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
    }
}
