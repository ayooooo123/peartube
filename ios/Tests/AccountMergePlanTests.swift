import Foundation
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

final class AccountMergePlanTests: XCTestCase {
    func testParseFullAccountMergePlanWithAllEightSections() throws {
        let chA = String(repeating: "a", count: 64)
        let chB = String(repeating: "b", count: 64)
        let chC = String(repeating: "c", count: 64)
        let epochKey = String(repeating: "f", count: 64)
        let relayHex = String(repeating: "9", count: 64)
        let passUri = "peartube://access/\(chA):3:\(epochKey)"

        let raw: [String: Any] = [
            "sources": [
                "add": [["key": chA, "kind": "channel", "alias": "Cinema"]],
                "updateAlias": [["key": chB, "alias": "Renamed"]],
                "remove": [chC]
            ],
            "watchHistory": [
                "put": [[
                    "entryKey": "ch1/movie:0",
                    "key": "ch1/movie:0",
                    "id": "imdb:tt0133093",
                    "positionMs": 42_000,
                    "durationMs": 120_000,
                    "updatedAt": 1_730_000_000_123
                ]],
                "remove": ["ch1/old:0"]
            ],
            "musicState": [
                "apply": [
                    "trackKey": "t2",
                    "queueKeys": ["t1", "t2"],
                    "order": [1, 0],
                    "index": 0,
                    "positionMs": 15_500,
                    "sourceLabel": "Late Night Mix",
                    "shuffle": true,
                    "repeatMode": "all",
                    "pausedForVideo": true,
                    "finished": false,
                    "updatedAt": 1_730_000_100_000
                ],
                "deferred": false
            ],
            "discoverCreators": [
                "follow": [[
                    "source": "youtube",
                    "id": "UC123",
                    "name": "Science",
                    "url": "https://youtube.com/channel/UC123",
                    "handle": "@science",
                    "addedAt": 1_730_000_200_000
                ]],
                "remove": [[
                    "key": "discover:rumble:c1",
                    "source": "rumble",
                    "id": "rumble:c1",
                    "url": "https://rumble.com/c/c1"
                ]]
            ],
            "accessKeys": [
                "add": [[
                    "id": "\(chA):3",
                    "channel": chA,
                    "epoch": 3,
                    "key": epochKey,
                    "passUri": passUri,
                    "updatedAt": 1_730_000_300_000
                ]],
                "remove": ["\(chB):1"]
            ],
            "soulseek": [
                "apply": [
                    "username": "alice",
                    "password": "secret",
                    "server": "server.slsknet.org:2242",
                    "sharePublicMusic": true,
                    "updatedAt": 1_730_000_400_000
                ]
            ],
            "visitedShelves": [
                "list": [[
                    "peer": "peer-one",
                    "label": "peer-one",
                    "visitedAt": 1_730_000_500_000,
                    "trackCount": 42,
                    "folderCount": 4
                ]],
                "changed": true
            ],
            "networkPrefs": [
                "apply": [
                    "privateRouting": true,
                    "relayThrough": [relayHex],
                    "bootstrap": ["1.2.3.4:49737"],
                    "updatedAt": 1_730_000_600_000
                ],
                "restartNeeded": true
            ]
        ]

        let plan = AccountMergePlan(raw)

        XCTAssertEqual(plan.sources.add.count, 1)
        XCTAssertEqual(plan.sources.add[0].key, chA)
        XCTAssertEqual(plan.sources.add[0].alias, "Cinema")
        XCTAssertEqual(plan.sources.updateAlias, [.init(key: chB, alias: "Renamed")])
        XCTAssertEqual(plan.sources.remove, [chC])

        XCTAssertEqual(plan.watchHistory.put.count, 1)
        XCTAssertEqual(plan.watchHistory.put[0].entryKey, "ch1/movie:0")
        XCTAssertEqual(plan.watchHistory.put[0].id, "imdb:tt0133093")
        XCTAssertEqual(plan.watchHistory.put[0].progress.positionMs, 42_000)
        XCTAssertEqual(plan.watchHistory.put[0].progress.durationMs, 120_000)
        XCTAssertEqual(plan.watchHistory.put[0].progress.updatedAt, 1_730_000_000_123)
        XCTAssertEqual(plan.watchHistory.remove, ["ch1/old:0"])

        let music = try XCTUnwrap(plan.musicState.apply)
        XCTAssertFalse(plan.musicState.deferred)
        XCTAssertEqual(music.trackKey, "t2")
        XCTAssertEqual(music.queueKeys, ["t1", "t2"])
        XCTAssertEqual(music.order, [1, 0])
        XCTAssertEqual(music.index, 0)
        XCTAssertEqual(music.positionMs, 15_500)
        XCTAssertEqual(music.sourceLabel, "Late Night Mix")
        XCTAssertTrue(music.shuffle)
        XCTAssertEqual(music.repeatMode, .all)
        XCTAssertTrue(music.pausedForVideo)
        XCTAssertFalse(music.finished)
        XCTAssertEqual(music.updatedAt, 1_730_000_100_000)

        XCTAssertEqual(plan.discoverCreators.follow.count, 1)
        XCTAssertEqual(plan.discoverCreators.follow[0].id, "UC123")
        XCTAssertEqual(plan.discoverCreators.remove.count, 1)
        XCTAssertEqual(plan.discoverCreators.remove[0].id, "rumble:c1")

        XCTAssertEqual(plan.accessKeys.add.count, 1)
        XCTAssertEqual(plan.accessKeys.add[0].id, "\(chA):3")
        XCTAssertEqual(plan.accessKeys.add[0].passUri, passUri)
        XCTAssertEqual(plan.accessKeys.remove, ["\(chB):1"])

        let slsk = try XCTUnwrap(plan.soulseek.apply)
        XCTAssertEqual(slsk.username, "alice")
        XCTAssertEqual(slsk.password, "secret")
        XCTAssertTrue(slsk.sharePublicMusic)

        XCTAssertTrue(plan.visitedShelves.changed)
        XCTAssertEqual(plan.visitedShelves.list.count, 1)
        XCTAssertEqual(plan.visitedShelves.list[0].peer, "peer-one")
        XCTAssertEqual(plan.visitedShelves.list[0].trackCount, 42)
        XCTAssertEqual(plan.visitedShelves.list[0].folderCount, 4)

        let np = try XCTUnwrap(plan.networkPrefs.apply)
        XCTAssertTrue(plan.networkPrefs.restartNeeded)
        XCTAssertTrue(np.privateRouting)
        XCTAssertEqual(np.relayThrough, [relayHex])
        XCTAssertEqual(np.bootstrap, ["1.2.3.4:49737"])
    }

    func testParseNullAndDeferredMergePlanBranches() {
        let raw: [String: Any] = [
            "musicState": ["apply": NSNull(), "deferred": true],
            "soulseek": ["apply": NSNull()],
            "visitedShelves": ["list": [], "changed": false],
            "networkPrefs": ["apply": NSNull(), "restartNeeded": false]
        ]

        let plan = AccountMergePlan(raw)
        XCTAssertNil(plan.musicState.apply)
        XCTAssertTrue(plan.musicState.deferred)
        XCTAssertNil(plan.soulseek.apply)
        XCTAssertFalse(plan.visitedShelves.changed)
        XCTAssertNil(plan.networkPrefs.apply)
        XCTAssertFalse(plan.networkPrefs.restartNeeded)
    }

    func testOpenURIResultAccessFieldsAndMusicEngineRestore() {
        let ch = String(repeating: "a", count: 64)
        let key = String(repeating: "e", count: 64)
        let openRes = OpenURIResult([
            "action": "access",
            "channel": ch,
            "epoch": 4,
            "key": key,
            "source": ["key": ch, "kind": "channel", "alias": "VIP"]
        ])
        XCTAssertEqual(openRes.action, "access")
        XCTAssertEqual(openRes.channel, ch)
        XCTAssertEqual(openRes.epoch, 4)
        XCTAssertEqual(openRes.key, key)
        XCTAssertEqual(openRes.source?.alias, "VIP")

        let e1 = MediaEntry(
            key: "t1",
            mediaID: "album:1:s01e01",
            title: "Track One",
            streamURL: "http://127.0.0.1:8174/v1/blob?key=t1",
            seasonNumber: 1,
            episodeNumber: 1,
            seriesKey: "album:1",
            baseTitle: "Test Album",
            music: MusicMeta(title: "Track One", artist: "Artist")
        )
        let e2 = MediaEntry(
            key: "t2",
            mediaID: "album:1:s01e02",
            title: "Track Two",
            streamURL: "http://127.0.0.1:8174/v1/blob?key=t2",
            seasonNumber: 1,
            episodeNumber: 2,
            seriesKey: "album:1",
            baseTitle: "Test Album",
            music: MusicMeta(title: "Track Two", artist: "Artist")
        )
        let catalog = LibraryCatalog.build(entries: [e1, e2])
        let synced = AccountMusicState([
            "trackKey": "t2",
            "queueKeys": ["t1", "t2"],
            "order": [1, 0],
            "index": 0,
            "positionMs": 9_000,
            "sourceLabel": "Test Album",
            "shuffle": true,
            "repeatMode": "one",
            "pausedForVideo": true,
            "finished": false,
            "updatedAt": 1_730_000_999_000
        ])

        var engine = MusicQueueEngine()
        engine.restore(from: synced.toPersistedMusicState(), catalog: catalog)
        XCTAssertEqual(engine.currentTrack?.entry.key, "t2")
        XCTAssertEqual(engine.order, [1, 0])
        XCTAssertEqual(engine.index, 0)
        XCTAssertEqual(engine.sourceLabel, "Test Album")
        XCTAssertTrue(engine.shuffle)
        XCTAssertEqual(engine.repeatMode, .one)
        XCTAssertTrue(engine.pausedForVideo)
        XCTAssertFalse(engine.finished)
    }
}
