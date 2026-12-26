import Combine
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// A failed account write, a file that cannot be read and a sealed file that does not open must never cost the only copy.
/// Drives the real `AppModel` over a fake worker, with made-up records.
@MainActor
final class LocalStateSafetyTests: XCTestCase {
    private var hooks: RuntimeHooks!
    private var model: AppModel?
    private var folder: URL!
    private var savedOnboarding: Any?
    private let onboardingKey = "peartube.onboarding.completed"
    private let vmkHex = String(repeating: "ab", count: 32)
    private let history = "watch-history.json"
    private let recents = "recent-watches.json"
    private let shelves = "visited-shelves.json"
    private let music = "music-state.json"
    private let sealedRecents = "recent-watches.sealed"
    private let positions = "furthest-positions.json"
    private let likes = "liked-songs.json"

    override func setUp() async throws {
        savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        folder = try AppStorage().privateFiles
        clearFiles()
    }

    override func tearDown() async throws {
        model?.onboardingCompleted = false
        WorkerRPCTransport.current?.close()
        model = nil
        hooks?.remove()
        clearFiles()
        UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
    }

    // MARK: The account write fails

    func testRefusedAccountWriteKeepsWatchHistory() async throws {
        try await startWithSeededFiles(account: .refuses)
        XCTAssertTrue(exists(history), "No history entry reached the account, so its file must stay")
    }

    func testRefusedAccountWriteKeepsVisitedShelves() async throws {
        try await startWithSeededFiles(account: .refuses)
        XCTAssertTrue(exists(shelves), "No shelf reached the account, so its file must stay")
    }

    func testRefusedAccountWriteKeepsTheMusicQueue() async throws {
        try await startWithSeededFiles(account: .refuses)
        XCTAssertTrue(exists(music), "The queue did not reach the account, so its file must stay")
    }

    func testRefusedAccountWriteKeepsFollowsInSettings() async throws {
        try await startWithSeededFiles(account: .refuses)
        let onDisk = try AppStorage().load("settings.json", fallback: Settings())
        XCTAssertEqual(onDisk.sources.map(\.key), [String(repeating: "c", count: 64)])
    }

    func testWriteThatDoesNotReadBackKeepsWatchHistory() async throws {
        try await startWithSeededFiles(account: .forgets)
        XCTAssertTrue(exists(history), "The write was answered, but the account does not have the entry")
    }

    func testDamagedWatchHistoryIsNotRemoved() async throws {
        let damaged = Data(#"{"a":{"positionMs":60000,"dur"#.utf8)
        try await startWithSeededFiles(account: .stores) { try damaged.write(to: self.file(self.history)) }
        XCTAssertEqual(try? Data(contentsOf: file(history)), damaged)
    }

    // MARK: The next try

    func testNextStartFinishesWhatFailedAndWritesNothingTwice() async throws {
        let model = try await startWithSeededFiles(account: .refusesFirstHistoryWrite)
        XCTAssertTrue(exists(history), "One entry is still missing from the account")

        await model.start()
        await model.refresh()

        XCTAssertFalse(exists(history), "Every entry is in the account now")
        XCTAssertFalse(exists(shelves))
        XCTAssertFalse(exists(music))
        XCTAssertEqual(try AppStorage().load("settings.json", fallback: Settings()).sources, [])
        XCTAssertEqual(model.status["storedTwice"] as? [String], [])
    }

    func testOlderLocalEntryDoesNotReplaceANewerOneInTheAccount() async throws {
        let model = try await startWithSeededFiles(account: .hasNewerHistory)
        await model.refresh()
        XCTAssertEqual(model.status["historyWrites"] as? [String], ["watch:b"], "The account has a newer entry for a")
        XCTAssertFalse(exists(history))
    }

    // MARK: The person's change reaches the account

    func testUnfollowDuringASyncReachesTheAccount() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        let followed = String(repeating: "c", count: 64)
        try await duringASync(model) { await model.removeSource(followed) }
        XCTAssertFalse(model.settings.sources.contains { $0.key == followed })
        let changes = await accountChanges(model) { !$0.isEmpty }
        XCTAssertEqual(changes, ["del source:\(followed)"], "Else the next sync follows the channel again")
    }

    func testProgressDuringASyncReachesTheAccount() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        try await duringASync(model) { self.play(model) }
        let changes = await accountChanges(model) { !$0.isEmpty }
        XCTAssertEqual(changes, ["put watch:playing"])
    }

    // MARK: Clear History

    func testClearIsOneAccountRecordWithoutAVault() async throws { try await clearIsOneRecord(vault: false) }
    func testClearIsOneAccountRecordWithAVault() async throws { try await clearIsOneRecord(vault: true) }

    /// Deletes for each title would miss the titles that only another device knows.
    private func clearIsOneRecord(vault: Bool) async throws {
        let before = Date().timeIntervalSince1970 * 1000
        let model = try await startWithSeededFiles(account: .stores, vault: vault)
        let earlier = await accountChanges(model) { _ in true }
        model.clearHistory()
        let changes = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        let new = Array(changes.dropFirst(earlier.count))
        XCTAssertEqual(new.count, 1, "\(new)")
        let at = try XCTUnwrap(new.first.flatMap { Double($0.replacingOccurrences(of: "put watch-cleared:", with: "")) })
        XCTAssertGreaterThanOrEqual(at, before)
    }

    func testClearRemovesWatchedRowsFromEveryFileAndNothingElse() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false) { try self.seedPositionsLikesAndOldCopy() }
        model.clearHistory()
        try assertNoWatchedRow()
        try assertOtherListsStay(model)
    }

    func testClearWithAVaultRemovesSealedAndUnreadableFiles() async throws {
        let model = try await startWithSeededFiles(account: .stores) { try self.seedPositionsLikesAndOldCopy() }
        model.openLocalSeals(vmkHex: vmkHex)
        try Data("damaged".utf8).write(to: file(history))
        model.clearHistory()
        try assertNoWatchedRow()
        XCTAssertFalse(exists(sealedRecents))
        XCTAssertFalse(exists(SealedFurthest.fileName))
        XCTAssertFalse(exists(history))
    }

    func testClearOfAnotherDeviceRemovesOnlyOlderRowsFromTheFiles() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false, clearedAt: 1_700_000_000_000) {
            try self.seedPositionsLikesAndOldCopy()
            try AppStorage().save([self.recent("film"), self.recent("later", at: 1_700_000_000_001)], name: self.recents)
        }
        XCTAssertEqual(Set(model.history.keys), ["b"])
        let storage = try AppStorage()
        XCTAssertEqual(Set(storage.load(history, fallback: [String: WatchProgress]()).keys), ["b"])
        XCTAssertEqual(storage.load(recents, fallback: [RecentWatchItem]()).map(\.id), ["later"])
        XCTAssertEqual(Set(storage.load(positions, fallback: [String: FurthestPosition]()).keys), ["b"])
        try assertOtherListsStay(model)
    }

    func testClearOfAnotherDeviceReachesSealedFilesThatOpenLater() async throws {
        let key = try XCTUnwrap(SealedFurthest.key(vmkHex: vmkHex))
        let model = try await startWithSeededFiles(account: .stores, clearedAt: 1_700_000_000_000) {
            try SealedFurthest.seal([self.recent("film"), self.recent("later", at: 1_700_000_000_001)], key: key)
                .write(to: self.file(self.sealedRecents))
            try SealedFurthest.seal(self.seededPositions, key: key).write(to: self.file(SealedFurthest.fileName))
        }
        model.openLocalSeals(vmkHex: vmkHex)
        let storage = try AppStorage()
        let films = storage.readSealed(sealedRecents, empty: [RecentWatchItem](), key: key)
        XCTAssertEqual(films?.map(\.id), ["later"])
        let furthest = storage.readSealed(SealedFurthest.fileName, empty: [String: FurthestPosition](), key: key)
        XCTAssertEqual(furthest.map { Set($0.keys) }, ["b"])
    }

    /// The clock of the clearing device was a day ahead. The engine then names only the times that device knew, and the
    /// film watched here after the real clear is not among them.
    func testClearFromAClockADayAheadKeepsWhatWasWatchedHereAfterIt() async throws {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let model = try await startWithSeededFiles(
            account: .aheadClear, vault: false, clearedTimes: [1_700_000_000_000, 1_700_000_000_001]
        ) {
            try self.seedPositionsLikesAndOldCopy()
            let storage = try AppStorage()
            var rows = storage.load(self.history, fallback: [String: WatchProgress]())
            rows["mine"] = WatchProgress(positionMs: 5_000, durationMs: 600_000, updatedAt: Double(now) + 0.7)
            try storage.save(rows, name: self.history)
            var furthest = self.seededPositions
            furthest["mine"] = FurthestPosition(ms: 5_000, updatedAt: Double(now) + 0.7)
            try storage.save(furthest, name: self.positions)
            try storage.save([self.recent("mine", at: now), self.recent("film")], name: self.recents)
        }
        XCTAssertEqual(Set(model.history.keys), ["mine"])
        XCTAssertEqual(model.recentWatches.map(\.id), ["mine"])
        let storage = try AppStorage()
        XCTAssertEqual(Set(storage.load(history, fallback: [String: WatchProgress]()).keys), ["mine"])
        XCTAssertEqual(Set(storage.load(positions, fallback: [String: FurthestPosition]()).keys), ["mine"])
        XCTAssertEqual(storage.load(recents, fallback: [RecentWatchItem]()).map(\.id), ["mine"])
    }

    /// With a vault, the old plain history goes only if the account holds it or the clear took it.
    func testClearFromAClockADayAheadDoesNotCountALaterRowAsMoved() async throws {
        let model = try await startWithSeededFiles(account: .aheadClear, clearedTimes: [1_700_000_000_000])
        await model.refresh()
        XCTAssertEqual(model.status["historyWrites"] as? [String], ["watch:b"], "Only the row that was not cleared moves")
        XCTAssertFalse(exists(history))
    }

    /// The engine takes a clear as given if it is up to one minute ahead of this clock.
    func testWatchingRightAfterAClearFromAClockSecondsAheadStays() async throws {
        let ahead = (Date().timeIntervalSince1970 * 1000 + 50_000).rounded()
        let model = try await startWithSeededFiles(account: .stores, vault: false, clearedAt: ahead)
        XCTAssertEqual(model.history.count, 0)
        play(model)
        await model.pullAccountSync()
        XCTAssertEqual(Set(model.history.keys), ["playing"])
        XCTAssertEqual(Set(try AppStorage().load(history, fallback: [String: WatchProgress]()).keys), ["playing"])
    }

    /// The history row names the title, so an older copy with another time goes with it.
    func testClearedHistoryRowTakesItsOtherCopiesAlong() async throws {
        let model = try await startWithSeededFiles(account: .removesHistoryRowB, vault: false) {
            let storage = try AppStorage()
            try storage.save(["b": FurthestPosition(ms: 90_000, updatedAt: 1_600_000_000_000)], name: self.positions)
            var film = self.recent("b-film", at: 1_600_000_000_000)
            film.entryKey = "b"
            try storage.save([film, self.recent("other")], name: self.recents)
        }
        XCTAssertEqual(Set(model.history.keys), ["a"])
        let storage = try AppStorage()
        XCTAssertEqual(storage.load(positions, fallback: [String: FurthestPosition]()).count, 0)
        XCTAssertEqual(storage.load(recents, fallback: [RecentWatchItem]()).map(\.id), ["other"])
    }

    func testClearOnAClockDaysBehindCoversNewerRows() async throws {
        let ahead = (Date().timeIntervalSince1970 * 1000 + 5 * 86_400_000).rounded()
        let model = try await startWithSeededFiles(account: .stores, vault: false) {
            try AppStorage().save(["a": WatchProgress(positionMs: 1, durationMs: 2, updatedAt: ahead)], name: self.history)
        }
        model.clearHistory()
        let changes = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        let at = changes.compactMap { Double($0.replacingOccurrences(of: "put watch-cleared:", with: "")) }.max() ?? 0
        XCTAssertGreaterThanOrEqual(at, ahead)
        try assertNoWatchedRow()

        play(model)
        await model.pullAccountSync()
        XCTAssertEqual(Set(model.history.keys), ["playing"], "Watched after the clear, on the slow clock")
        let storage = try AppStorage()
        XCTAssertEqual(Set(storage.load(history, fallback: [String: WatchProgress]()).keys), ["playing"])
        XCTAssertEqual(Set(storage.load(positions, fallback: [String: FurthestPosition]()).keys), ["playing"])
    }

    /// The first clear came from a slow clock and left a row. With the clock corrected, the next clear takes it.
    func testSecondClearRemovesWhatAClearFromAWrongClockLeft() async throws {
        let model = try await startWithSeededFiles(
            account: .stores, vault: false, clearedAt: 1_700_000_000_000, nextClearAt: 1_700_000_000_001
        ) {
            try self.seedPositionsLikesAndOldCopy()
            try AppStorage().save([self.recent("film"), self.recent("later", at: 1_700_000_000_001)], name: self.recents)
        }
        XCTAssertEqual(Set(try AppStorage().load(history, fallback: [String: WatchProgress]()).keys), ["b"])
        await model.pullAccountSync()
        XCTAssertEqual(model.history.count, 0)
        XCTAssertEqual(model.recentWatches.count, 0)
        try assertNoWatchedRow()
        try assertOtherListsStay(model)
    }

    func testWatchingWhileAClearWaitsStays() async throws {
        let model = try await startWithSeededFiles(account: .refusesFirstClear, vault: false)
        model.clearHistory()
        play(model)
        try await Task.sleep(for: .seconds(1))
        await model.pullAccountSync()
        await model.pullAccountSync()
        XCTAssertFalse(model.watchClearWaiting)
        XCTAssertEqual(Set(model.history.keys), ["playing"])
        XCTAssertEqual(Set(try AppStorage().load(history, fallback: [String: WatchProgress]()).keys), ["playing"])
    }

    /// A lock empties the lists in memory, and with them the newest watch time.
    func testClearAfterALockStillCoversRowsFromAClockAhead() async throws {
        let ahead = (Date().timeIntervalSince1970 * 1000 + 5 * 86_400_000).rounded()
        let model = try await startWithSeededFiles(account: .stores) {
            try AppStorage().save(["a": WatchProgress(positionMs: 1, durationMs: 2, updatedAt: ahead)], name: self.history)
        }
        model.clearInMemoryPersonalState()
        model.clearHistory()
        let changes = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        let at = changes.compactMap { Double($0.replacingOccurrences(of: "put watch-cleared:", with: "")) }.max() ?? 0
        XCTAssertGreaterThanOrEqual(at, ahead)
    }

    func testRefusedClearFromBeforeTheAccountOpenedIsSentLater() async throws {
        let model = try await startWithSeededFiles(account: .opensAfterClear, vault: false)
        model.clearHistory()
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(model.watchClearWaiting)
        await model.pullAccountSync()
        let changes = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        XCTAssertEqual(changes.filter { $0.hasPrefix("put watch-cleared:") }.count, 1)
        XCTAssertFalse(model.watchClearWaiting)
    }

    func testRefusedClearIsNeverSentToAnotherAccount() async throws {
        let model = try await startWithSeededFiles(account: .switchesAfterClear, vault: false)
        model.clearHistory()
        try await Task.sleep(for: .seconds(1))
        await model.pullAccountSync()
        await model.refresh()
        let changes = model.status["changes"] as? [String] ?? []
        XCTAssertEqual(changes.filter { $0.hasPrefix("put watch-cleared:") }, [])
        XCTAssertFalse(model.watchClearWaiting)
    }

    func testWaitingClearSaysSoUntilItIsSent() async throws {
        let model = try await startWithSeededFiles(account: .queuesClear, vault: false)
        XCTAssertFalse(model.watchClearWaiting)
        model.clearHistory()
        _ = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        await model.pullAccountSync()
        XCTAssertTrue(model.watchClearWaiting)
        await model.pullAccountSync()
        XCTAssertFalse(model.watchClearWaiting, "The engine sent it")
    }

    func testClearThatWasRefusedIsSentAgain() async throws {
        let model = try await startWithSeededFiles(account: .refusesFirstClear, vault: false)
        model.clearHistory()
        try await Task.sleep(for: .seconds(1))
        XCTAssertTrue(model.watchClearWaiting)
        await model.pullAccountSync()
        let changes = await accountChanges(model) { $0.contains { $0.hasPrefix("put watch-cleared:") } }
        XCTAssertEqual(changes.filter { $0.hasPrefix("put watch-cleared:") }.count, 1)
        XCTAssertFalse(model.watchClearWaiting)
    }

    // MARK: The time of the music queue

    /// Another device saved its queue, then the person changed the one here: that is the newer queue.
    func testQueueChangedAfterANewerAccountQueueIsKeptAndSent() async throws {
        let model = try await startWithSeededFiles(account: .hasNewerQueue) {
            let controller = self.restoredMusic(updatedAt: 1_700_000_000_000)
            controller.onSaveState = { try? AppStorage().save($0, name: self.music) }
            controller.cycleRepeat()
        }
        await model.refresh()
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t1", "t2", "t3"])
    }

    func testEveryQueueChangeOfThePersonGetsANewTime() {
        // The other device's clock is a day ahead: the change here must still count as later.
        let before = Date().timeIntervalSince1970 * 1000 + 86_400_000
        let changes: [(String, (MusicController) -> Void)] = [
            ("play next", { $0.playNext([$0.queue[0]], sourceLabel: "Demo") }),
            ("play last", { $0.playLast([$0.queue[0]], sourceLabel: "Demo") }),
            ("shuffle", { $0.toggleShuffle() }),
            ("repeat", { $0.cycleRepeat() }),
            ("remove", { $0.removeFromQueue(atOrderIndex: 2) }),
            ("clear up next", { $0.clearUpNext() }),
            ("seek", { $0.seek(5_000) }),
            ("move to a track", { $0.place(atOrderIndex: 2, ms: 5_000) }),
            ("stop and clear", { $0.stop() })
        ]
        for (name, change) in changes {
            let controller = restoredMusic(updatedAt: before)
            var stored: PersistedMusicState?
            controller.onSaveState = { stored = $0 }
            change(controller)
            XCTAssertGreaterThan(stored?.updatedAt ?? 0, before, name)
        }
    }

    /// Else a phone that only opens would replace the newer queue of another device.
    func testSavesWithoutAChangeKeepTheTime() {
        let controller = restoredMusic(updatedAt: 1_700_000_000_000)
        XCTAssertEqual(controller.updatedAt, 1_700_000_000_000, "Restored")
        controller.pause()
        XCTAssertEqual(controller.updatedAt, 1_700_000_000_000, "It was paused already")

        var other = PersistedMusicState()
        other.queueKeys = ["t1"]
        other.order = [0]
        other.updatedAt = 1_750_000_000_000
        controller.applySyncedState(other, catalog: demoCatalog)
        XCTAssertEqual(controller.queue.count, 1)
        XCTAssertEqual(controller.updatedAt, 1_750_000_000_000, "The time of the other device")

        controller.stop(byPerson: false)
        XCTAssertEqual(controller.updatedAt, 1_750_000_000_000, "The app restarts its engine")
    }

    private var demoCatalog: LibraryCatalog {
        LibraryCatalog.build(entries: (1 ... 3).map { (track: Int) in
            MediaEntry(
                key: "t\(track)", mediaID: "album:T:s01e0\(track)", title: "Demo Artist · Demo Album", size: 1_000,
                local: true, streamURL: "/missing/t\(track)", seasonNumber: 1, episodeNumber: track, seriesKey: "album:T",
                music: MusicMeta(title: "Demo \(track)", artist: "Demo Artist")
            )
        })
    }

    private func restoredMusic(updatedAt: Double) -> MusicController {
        var saved = PersistedMusicState()
        saved.queueKeys = ["t1", "t2", "t3"]
        saved.order = [0, 1, 2]
        saved.updatedAt = updatedAt
        let controller = MusicController()
        controller.loadPersisted(saved)
        controller.restoreIfNeeded(catalog: demoCatalog)
        XCTAssertEqual(controller.queue.count, 3)
        return controller
    }

    // MARK: Recent watches stay on the device

    func testRecentWatchesStayUntilAKeyCanSealThem() async throws {
        try await startWithSeededFiles(account: .stores)
        XCTAssertTrue(exists(recents), "They never go to the account, and nothing sealed them yet")
    }

    func testLockedVaultKeepsUnsealedRecentWatches() async throws {
        try await startWithSeededFiles(account: .stores, locked: true)
        XCTAssertTrue(exists(recents))
    }

    func testUnlockSealsRecentWatchesBeforeThePlainFileGoes() async throws {
        let model = try await startWithSeededFiles(account: .stores)
        model.openLocalSeals(vmkHex: vmkHex)
        XCTAssertTrue(exists(sealedRecents), "Recent watches need a sealed copy")
        XCTAssertFalse(exists(recents))
        XCTAssertEqual(model.recentWatches.map(\.id), ["film"])
    }

    func testFailedSealedWriteKeepsThePlainFile() throws {
        let storage = try AppStorage()
        try storage.save([recent("film")], name: recents)
        XCTAssertThrowsError(try storage.writeSealed(Data("sealed".utf8), name: "no-such-folder/file", replacing: recents))
        XCTAssertTrue(exists(recents))
    }

    // MARK: A sealed file does not open

    func testDamagedSealedPositionsAreNotWrittenOver() async throws {
        let damaged = Data("not a sealed file".utf8)
        let model = try await startWithSeededFiles(account: .stores)
        try damaged.write(to: file(SealedFurthest.fileName))
        model.openLocalSeals(vmkHex: vmkHex)
        play(model)
        XCTAssertEqual(try Data(contentsOf: file(SealedFurthest.fileName)), damaged)
    }

    func testDamagedSealedRecentWatchesAreNotWrittenOver() async throws {
        let damaged = Data("not a sealed file".utf8)
        let model = try await startWithSeededFiles(account: .stores)
        try damaged.write(to: file(sealedRecents))
        model.openLocalSeals(vmkHex: vmkHex)
        play(model)
        XCTAssertEqual(try Data(contentsOf: file(sealedRecents)), damaged)
        XCTAssertTrue(exists(recents), "The plain file is the only copy that opens")
    }

    func testSealedPositionsMergeOnceTheFileOpens() async throws {
        let key = try XCTUnwrap(SealedFurthest.key(vmkHex: vmkHex))
        let old = try SealedFurthest.seal(["old": FurthestPosition(ms: 900_000, updatedAt: 1)], key: key)
        let model = try await startWithSeededFiles(account: .stores)
        // A folder in its place: the file is there and cannot be read, for now.
        try FileManager.default.createDirectory(at: file(SealedFurthest.fileName), withIntermediateDirectories: true)
        model.openLocalSeals(vmkHex: vmkHex)
        play(model)

        try FileManager.default.removeItem(at: file(SealedFurthest.fileName))
        try old.write(to: file(SealedFurthest.fileName))
        play(model)

        let kept = SealedFurthest.open(try Data(contentsOf: file(SealedFurthest.fileName)), key: key)
        XCTAssertEqual(Set((kept ?? [:]).keys), ["old", "playing"])
    }

    // MARK: Vault setup fails

    func testDeviceKeyStaysUnlessTheEngineSaysThereIsNoVault() {
        XCTAssertFalse(VaultStatus.mayDropNewKey(["configured": true]), "The vault was saved; only the reply failed")
        XCTAssertFalse(VaultStatus.mayDropNewKey(nil), "The engine did not answer")
        XCTAssertFalse(VaultStatus.mayDropNewKey([:]), "The answer says nothing about a vault")
        XCTAssertTrue(VaultStatus.mayDropNewKey(["configured": false]))
    }

    // MARK: Helpers

    /// How the fake account answers a write.
    private enum Account: String {
        case stores, refuses, forgets, refusesFirstHistoryWrite, hasNewerHistory, hasNewerQueue
        case queuesClear, refusesFirstClear, opensAfterClear, switchesAfterClear, aheadClear, removesHistoryRowB
    }

    private let seededPositions = [
        "a": FurthestPosition(ms: 60_000, updatedAt: 1_700_000_000_000),
        "b": FurthestPosition(ms: 90_000, updatedAt: 1_700_000_000_001)
    ]

    private func seedPositionsLikesAndOldCopy() throws {
        try AppStorage().save(seededPositions, name: positions)
        SongCollectionStore(directory: folder, filename: likes).save([SavedSongRecord(id: "liked", title: "Song", artist: "Artist")])
        let old = file("\(sealedRecents).copy.old")
        try Data("sealed under an earlier vault".utf8).write(to: old)
        let time = Date(timeIntervalSince1970: 1_600_000_000)
        try FileManager.default.setAttributes([.modificationDate: time], ofItemAtPath: old.path)
    }

    private func assertNoWatchedRow(line: UInt = #line) throws {
        let storage = try AppStorage()
        XCTAssertEqual(storage.load(history, fallback: [String: WatchProgress]()).count, 0, line: line)
        XCTAssertEqual(storage.load(recents, fallback: [RecentWatchItem]()).count, 0, line: line)
        XCTAssertEqual(storage.load(positions, fallback: [String: FurthestPosition]()).count, 0, line: line)
        XCTAssertEqual(oldCopies(), [], line: line)
    }

    private func assertOtherListsStay(_ model: AppModel, line: UInt = #line) throws {
        let storage = try AppStorage()
        XCTAssertEqual(oldCopies(), [], line: line)
        XCTAssertTrue(model.settings.sources.contains { $0.key == String(repeating: "c", count: 64) }, line: line)
        XCTAssertEqual(storage.load(shelves, fallback: [VisitedShelf]()).map(\.peer), ["Peer"], line: line)
        XCTAssertEqual(storage.load(music, fallback: PersistedMusicState()).queueKeys, ["song-1", "song-2"], line: line)
        XCTAssertEqual(SongCollectionStore(directory: folder, filename: likes).load().map(\.id), ["liked"], line: line)
    }

    private func oldCopies() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []).filter { $0.hasSuffix(".old") }
    }

    /// The fake account's second merge plan, the first one after the start, adds this follow.
    private static let syncedFollow = String(repeating: "d", count: 64)

    /// Runs one sync and the person's `change` inside it: the sync adds a follow, and the fake engine takes two seconds
    /// to answer that.
    private func duringASync(_ model: AppModel, change: @escaping @MainActor () async -> Void) async throws {
        var made: Task<Void, Never>?
        let started = model.$settings
            .first { $0.sources.contains { $0.key == Self.syncedFollow } }
            .sink { _ in made = Task { @MainActor in await change() } }
        await model.pullAccountSync()
        started.cancel()
        try await XCTUnwrap(made, "The sync did not add its follow").value
    }

    /// Every put and delete the fake account got, once `done` accepts them or five seconds are over.
    private func accountChanges(_ model: AppModel, until done: ([String]) -> Bool) async -> [String] {
        let end = Date().addingTimeInterval(5)
        while true {
            await model.refresh()
            let changes = model.status["changes"] as? [String] ?? []
            if done(changes) || Date() > end { return changes }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    @discardableResult
    private func startWithSeededFiles(
        account: Account,
        vault: Bool = true,
        locked: Bool = false,
        clearedAt: Double = 0,
        nextClearAt: Double = 0,
        clearedTimes: [Int64] = [],
        alter: () throws -> Void = {}
    ) async throws -> AppModel {
        let storage = try AppStorage()
        try storage.save(
            [
                "a": WatchProgress(positionMs: 60_000, durationMs: 600_000, updatedAt: 1_700_000_000_000),
                "b": WatchProgress(positionMs: 90_000, durationMs: 600_000, updatedAt: 1_700_000_000_001)
            ],
            name: history
        )
        try storage.save([recent("film")], name: recents)
        try storage.save([VisitedShelf(peer: "Peer", visitedAt: 1_700_000_000_000)], name: shelves)
        var queue = PersistedMusicState()
        queue.queueKeys = ["song-1", "song-2"]
        queue.order = [0, 1]
        queue.updatedAt = 1_700_000_000_000
        try storage.save(queue, name: music)
        var settings = Settings()
        settings.sources = [SourceSpec(key: String(repeating: "c", count: 64))]
        try alter()

        hooks = try RuntimeHooks(
            script: Self.script(
                account, vault: vault, locked: locked, clearedAt: clearedAt, nextClearAt: nextClearAt, clearedTimes: clearedTimes
            )
        )
        let model = AppModel()
        self.model = model
        hooks.model = model
        // Saved after the model exists: with follows on disk it would start on its own, at a time the test cannot see.
        try storage.save(settings, name: "settings.json")
        model.settings = settings
        await model.start()
        XCTAssertNotNil(model.loopback, "The test needs a running node")
        XCTAssertEqual(model.vault.configured, vault)
        return model
    }

    /// Another device's clear is there from the start (`clearedAt`), or arrives with the second plan (`nextClearAt`).
    private static func script(
        _ account: Account, vault: Bool, locked: Bool, clearedAt: Double, nextClearAt: Double, clearedTimes: [Int64]
    ) -> String {
        FakeWorker.healthy
            .replacingOccurrences(of: "const results = {", with: #"""
            const mode = '\#(account.rawValue)'
            const raw = {}
            if (mode === 'hasNewerHistory') raw['watch:a'] = { value: { key: 'a', positionMs: 1, updatedAt: 1800000000000 } }
            if (mode === 'hasNewerQueue') raw['music:state'] = { value: { queueKeys: ['other'], updatedAt: 1750000000000 } }
            const historyWrites = []
            const storedTwice = []
            const changes = []
            let clearedAt = \#(Int64(clearedAt))
            const clearedTimes = \#(clearedTimes)
            if (mode === 'aheadClear') {
              const ahead = Date.now() + 86400000
              raw[`watch-cleared:${ahead}`] = { value: { at: ahead } }
            }
            let clearWaits = 0
            let refused = false
            const put = ({ key, value }) => {
              if (mode === 'refuses') throw new Error('Account write rejected')
              if (mode === 'refusesFirstHistoryWrite' && !refused && key.startsWith('watch:')) {
                refused = true
                throw new Error('Account write rejected')
              }
              const refusesClear = ['refusesFirstClear', 'opensAfterClear', 'switchesAfterClear'].includes(mode)
              if (refusesClear && !refused && key.startsWith('watch-cleared:')) {
                refused = true
                throw new Error('Account write rejected')
              }
              if (key.startsWith('watch-cleared:')) {
                // Like the engine: a clear that is more than a minute ahead of this clock sets no limit.
                if (value.at <= Date.now() + 60000) clearedAt = Math.max(clearedAt, value.at)
                changes.push(`put ${key}`)
                if (mode !== 'queuesClear') return { key }
                clearWaits = 1
                return { key, queued: true, pendingCount: 1 }
              }
              if (key.startsWith('watch:')) historyWrites.push(key)
              if (raw[key]) storedTwice.push(key)
              if (mode !== 'forgets') raw[key] = { value }
              changes.push(`put ${key}`)
              return { key }
            }
            const accountKey = () => {
              if (mode === 'opensAfterClear' && !refused) return ''
              return mode === 'switchesAfterClear' && refused ? 'other' : 'account'
            }
            const results = {
              vaultStatus: () => ({ configured: \#(vault), locked: \#(locked) }),
              accountDelete: ({ key }) => { delete raw[key]; changes.push(`del ${key}`); return { key } },
              accountSyncStatus: () => ({ open: true, writable: true, accountKey: accountKey() }),
              accountState: () => ({ raw, tombstones: {}, watchClearedAt: clearedAt, watchClearedTimes: clearedTimes }),
              accountPut: put,
            """#)
            .replacingOccurrences(
                of: "if (method !== 'external.play')",
                with: "if (method === 'addSource') return setTimeout(answer, 2000)\n      if (method !== 'external.play')"
            )
            .replacingOccurrences(
                of: "(++plansAsked === busyPlan ? plan : {})",
                with: """
                ({
                  ...(++plansAsked === 2 ? { sources: { add: [{ key: '\(syncedFollow)' }] } } : {}),
                  watchClearedAt: (clearedAt = Math.max(clearedAt, plansAsked >= 2 ? \(Int64(nextClearAt)) : 0)),
                  watchClearedTimes: clearedTimes,
                  watchHistory: mode === 'removesHistoryRowB' ? { remove: ['b'] } : {},
                  watchClearWaiting: clearWaits-- > 0
                })
                """
            )
            .replacingOccurrences(of: "status: () => ({", with: "status: () => ({ historyWrites, storedTwice, changes, accountQueue: raw['music:state']?.value.queueKeys,")
    }

    private func recent(_ id: String, at watchedAtMs: Int64 = 1_700_000_000_000) -> RecentWatchItem {
        RecentWatchItem(id: id, kind: "catalog", title: "Film", positionMs: 60_000, durationMs: 600_000, watchedAtMs: watchedAtMs)
    }

    /// One step of playback on another device, which the app records like its own.
    private func play(_ model: AppModel) {
        model.cast = ["session": ["state": ["entry": ["key": "playing", "id": "playing"], "positionMs": 600_000, "durationMs": 900_000]]]
        model.recordProgress(force: true)
    }

    private func file(_ name: String) -> URL { folder.appendingPathComponent(name) }
    private func exists(_ name: String) -> Bool { FileManager.default.fileExists(atPath: file(name).path) }
    private func clearFiles() {
        let named = [
            history, recents, shelves, music, positions, likes, sealedRecents,
            SealedFurthest.fileName, "settings.json", "watch-cleared.json", "watch-clear-unsent.json"
        ]
        for name in named + oldCopies() {
            try? FileManager.default.removeItem(at: file(name))
        }
    }
}
