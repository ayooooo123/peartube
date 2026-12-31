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

    // MARK: The app restarts its engine

    func testAutomaticRestartKeepsTheSavedQueue() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await model.save(model.settings)
        XCTAssertFalse(model.status.isEmpty, "The node runs again")
        XCTAssertEqual(savedQueue, ["song-1", "song-2"], "Nobody emptied the queue")
    }

    func testQueueComesBackAfterAnAutomaticRestart() {
        let controller = restoredMusic(updatedAt: 1_700_000_000_000)
        var saves = 0
        controller.onSaveState = { _ in saves += 1 }
        controller.stop(byPerson: false)
        controller.restoreIfNeeded(catalog: demoCatalog)
        XCTAssertEqual(saves, 0)
        XCTAssertEqual(controller.queue.map(\.entry.key), ["t1", "t2", "t3"])
    }

    // MARK: Another account replaces this one, without the local data

    func testFailedReplacementKeepsTheOldData() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: Self.failingSeed)
        XCTAssertTrue(model.status.isEmpty, "The test needs a new account that does not open")
        try await assertOldAccountHasItsDataAgain(model)
    }

    func testFailedReplacementWithoutAVaultKeepsTheOldData() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await replaceAccount(of: model, seed: Self.failingSeed)
        XCTAssertTrue(model.status.isEmpty, "The test needs a new account that does not open")
        try await assertOldAccountHasItsDataAgain(model)
    }

    /// The stopped player may save its empty queue. That is newer than the queue the person left, but not worth more.
    func testANewerEmptyQueueDoesNotKeepTheOldQueueAway() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await replaceAccount(of: model, seed: Self.failingSeed)
        var empty = PersistedMusicState()
        empty.updatedAt = 1_800_000_000_000
        try AppStorage().save(empty, name: music)
        try await assertOldAccountHasItsDataAgain(model)
    }

    /// One file cannot be set aside. The switch does not start, and the open account has all its data at once.
    func testFailedStepBeforeTheSwitchGivesTheDataBack() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        try lock([music])
        await replaceAccount(of: model, seed: vmkHex)
        XCTAssertEqual(model.settings.tracker, "", "The old account stays")
        XCTAssertNotEqual(model.notice, "Linked with Demo")
        XCTAssertEqual(savedHistory.keys.sorted(), ["a", "b"])
        XCTAssertEqual(savedFollows, [String(repeating: "c", count: 64)])
        XCTAssertEqual(savedQueue, ["song-1", "song-2"])
    }

    func testOldAccountKeepsWhatItSavedSinceThen() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await replaceAccount(of: model, seed: Self.failingSeed)
        let storage = try AppStorage()
        try storage.save(
            [
                "a": WatchProgress(positionMs: 120_000, durationMs: 600_000, updatedAt: 1_800_000_000_000),
                "new": WatchProgress(positionMs: 30_000, durationMs: 600_000, updatedAt: 1_800_000_000_000)
            ],
            name: history
        )
        var queue = PersistedMusicState()
        queue.queueKeys = ["new-song"]
        queue.order = [0]
        queue.updatedAt = 1_800_000_000_000
        try storage.save(queue, name: music)

        await model.start()
        XCTAssertFalse(model.status.isEmpty, "The old account is open again")
        XCTAssertEqual(savedHistory.mapValues(\.positionMs), ["a": 120_000, "b": 90_000, "new": 30_000])
        XCTAssertEqual(savedQueue, ["new-song"])
        let waiting = try folderNames().filter { $0.hasPrefix(music + ".") }
        XCTAssertEqual(
            try waiting.map { try XCTUnwrap(storage.read($0, empty: PersistedMusicState())).queueKeys }, [["song-1", "song-2"]],
            "Two queues do not merge, so both stay"
        )
    }

    /// The account was left twice, each time with a queue. The names of the files must not decide, so both orders run.
    func testNewestOfTwoQueuesLeftBehindComesBack() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        let storage = try AppStorage()
        let names = ["0", "1"].map { "\(music).\(String(repeating: "a", count: 64)).\($0).left" }
        for (newer, older) in [(names[0], names[1]), (names[1], names[0])] {
            try storage.save(PersistedMusicState(), name: music)
            for (name, song, time) in [(newer, "newer", 1_800_000_000_000.0), (older, "older", 1_700_000_000_000.0)] {
                var queue = PersistedMusicState()
                queue.queueKeys = [song]
                queue.order = [0]
                queue.updatedAt = time
                try storage.save(queue, name: name)
            }
            await model.start()
            XCTAssertEqual(savedQueue, ["newer"])
            XCTAssertFalse(exists(newer))
            XCTAssertTrue(exists(older), "The other queue stays aside")
        }
    }

    func testClearHistoryAlsoClearsTheHistoryLeftBehind() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await replaceAccount(of: model, seed: Self.failingSeed)
        model.clearHistory()
        await model.start()
        XCTAssertFalse(model.status.isEmpty, "The old account is open again")
        XCTAssertEqual(savedHistory.keys.sorted(), [])
        XCTAssertEqual(try folderNames().filter { $0.hasPrefix(history + ".") }, [])
        XCTAssertEqual(savedQueue, ["song-1", "song-2"], "Only the history was cleared")
    }

    // MARK: The new account was saved but did not open, and then something else goes wrong

    func testThirdAccountGetsNoDataThatTheSecondOneDidNotGet() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: Self.savedButFailingSeed)
        XCTAssertTrue(model.status.isEmpty, "The test needs a second account that does not open")
        // Without own titles a link asks nothing and brings the local data along.
        await replaceAccount(of: model, seed: Self.thirdSeed, importLocal: true)
        await model.refresh()
        XCTAssertEqual(model.accountSyncStatus.accountKey, String(repeating: "d", count: 64))
        try assertNoOldDataWasSent(model)
    }

    /// Whatever the app wrote down about the "no" is damaged. Neither account may lose or get anything by that.
    func testDamagedRecordOfTheNoSendsNothing() async throws {
        let first = try await startWithSeededFiles(account: .refuses)
        let before = Set(try folderNames())
        await replaceAccount(of: first, seed: Self.savedButFailingSeed)
        let written = Set(try folderNames()).subtracting(before)
        XCTAssertFalse(written.isEmpty)
        for name in written { try Data("\"\"".utf8).write(to: file(name)) }

        let second = try relaunch(first, vault: true)
        await second.start()
        await second.refresh()
        try assertNoOldDataWasSent(second)
        XCTAssertEqual(written.filter { !exists($0) }, [], "What does not read is kept")
    }

    /// What the app wrote down about the "no" cannot be removed. The new account's own queue must not pay for that.
    func testRecordOfTheNoThatStaysDoesNotCostTheNewAccountItsQueue() async throws {
        let first = try await startWithSeededFiles(account: .stores, vault: false)
        let before = Set(try folderNames())
        await replaceAccount(of: first, seed: Self.savedButFailingSeed)
        try lock(Set(try folderNames()).subtracting(before))

        let second = try relaunch(first, vault: false)
        await second.start()
        XCTAssertFalse(second.status.isEmpty, "The new account is open")
        XCTAssertEqual(savedQueue, [], "The old queue is not the new account's")
        var queue = PersistedMusicState()
        queue.queueKeys = ["new-song"]
        queue.order = [0]
        queue.updatedAt = 1_800_000_000_000
        try AppStorage().save(queue, name: music)
        await second.start()
        XCTAssertEqual(savedQueue, ["new-song"])
    }

    /// The old engine can still report its follows while it closes.
    func testLateFollowListOfTheOldEngineStaysOutOfTheNewAccount() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: Self.lateListSeed)
        await model.refresh()
        try assertNoOldDataWasSent(model)
        XCTAssertEqual(model.settings.sources.map(\.key), [])
    }

    func testReplacementSendsNoOldHistoryFollowsOrQueue() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: vmkHex)
        await model.refresh()
        let sent = try XCTUnwrap(model.status["accountKeys"] as? [String])
        XCTAssertEqual(sent.filter { $0.hasPrefix("watch:") || $0.hasPrefix("source:") || $0 == "music:state" }, [])
        XCTAssertFalse(exists(history))
        XCTAssertFalse(exists(music))
        XCTAssertEqual(savedFollows, [])
    }

    func testNewAccountThatOpensLockedGetsNoOldDataAfterTheUnlock() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: Self.lockedSeed)
        XCTAssertTrue(model.vault.locked, "The test needs a new account that opens locked")
        try await assertNextStartSendsNoOldData(model)
    }

    /// The engine saves the new account first and can stop after that. The app then starts anew, in the new account.
    func testNewAccountThatWasSavedButDidNotOpenGetsNoOldDataAfterARelaunch() async throws {
        let first = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: first, seed: Self.savedButFailingSeed)
        XCTAssertTrue(first.status.isEmpty, "The test needs a new account that does not open")
        XCTAssertNotEqual(first.notice, "Linked with Demo")

        let second = try relaunch(first, vault: true)
        try await assertNextStartSendsNoOldData(second)
        XCTAssertEqual(second.status["startSources"] as? Int, 0, "The engine reports the follows it gets back to the app")
    }

    /// Without its key the app could not tell later whose data this is.
    func testLockedAccountIsNotReplaced() async throws {
        let model = try await startWithSeededFiles(account: .refuses, locked: true)
        await replaceAccount(of: model, seed: vmkHex)
        XCTAssertEqual(model.settings.tracker, "")
        XCTAssertNotEqual(model.notice, "Linked with Demo")
        XCTAssertTrue(exists(history))
    }

    /// A recovery phrase starts the engine twice. Here the new account is locked after the first start only.
    func testRecoveryPhraseSendsNoOldDataAtItsSecondStart() async throws {
        let model = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: model, seed: vmkHex, phrase: "made up words")
        try await assertNextStartSendsNoOldData(model)
    }

    /// The vault is on, but the old data had not reached the account yet. It moves there when that account is back.
    func testOldAccountThatOpensAgainStillMovesItsData() async throws {
        let first = try await startWithSeededFiles(account: .refuses)
        await replaceAccount(of: first, seed: Self.failingSeed)
        let second = try relaunch(first, vault: true, open: "a")
        await second.start()
        await second.refresh()
        let sent = try XCTUnwrap(second.status["accountKeys"] as? [String])
        XCTAssertEqual(
            Set(["watch:a", "watch:b", "music:state", "source:" + String(repeating: "c", count: 64)]).subtracting(sent), []
        )
        XCTAssertEqual(try folderNames().filter { $0.hasSuffix(".left") }, [])
    }

    private func assertOldAccountHasItsDataAgain(_ model: AppModel) async throws {
        await model.start()
        XCTAssertFalse(model.status.isEmpty, "The old account is open again")
        XCTAssertEqual(savedHistory.keys.sorted(), ["a", "b"])
        XCTAssertEqual(savedFollows, [String(repeating: "c", count: 64)])
        XCTAssertEqual(savedQueue, ["song-1", "song-2"])
        XCTAssertEqual(try folderNames().filter { $0.hasSuffix(".left") }, [], "Nothing waits any more")
    }

    /// The app starts anew, in the account that the engine saved last.
    private func relaunch(_ first: AppModel, vault: Bool, open: String = "b") throws -> AppModel {
        first.onboardingCompleted = false
        WorkerRPCTransport.current?.close()
        try hooks.use(script: Self.script(.stores, locked: false, vault: vault, open: open))
        let second = AppModel()
        model = second
        hooks.model = second
        return second
    }

    private func assertNextStartSendsNoOldData(_ model: AppModel) async throws {
        await model.start()
        await model.refresh()
        XCTAssertFalse(model.vault.locked)
        try assertNoOldDataWasSent(model)
    }

    private func assertNoOldDataWasSent(_ model: AppModel) throws {
        let sent = try XCTUnwrap(model.status["accountKeys"] as? [String])
        XCTAssertEqual(sent.filter { $0.hasPrefix("watch:") || $0.hasPrefix("source:") || $0 == "music:state" }, [])
        XCTAssertFalse(exists(history))
        XCTAssertFalse(exists(music))
        XCTAssertEqual(savedFollows, [])
    }

    func testReplacementWithoutAVaultLeavesTheOldQueueBehind() async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        await replaceAccount(of: model, seed: vmkHex)
        XCTAssertFalse(model.status.isEmpty, "The new account is open")
        XCTAssertEqual(savedQueue, [], "The next start would load it into the new account")
    }

    // MARK: The settings do not read

    func testUnreadableSettingsKeepACopyAndCanBeSaved() async throws {
        let model = try await startWithSeededFiles(account: .stores)
        let damaged = Data(#"{"sources":[{"key":"cc"#.utf8)
        try damaged.write(to: file("settings.json"))
        await model.save(model.settings)
        let copies = try setAsideFiles().filter { $0.lastPathComponent.hasPrefix("settings.json.") }
        XCTAssertEqual(try copies.map { try Data(contentsOf: $0) }, [damaged])
        XCTAssertNotNil(try AppStorage().read("settings.json", empty: Settings()), "A damaged file must not block later saves")
    }

    private static let failingSeed = String(repeating: "de", count: 32)
    private static let savedButFailingSeed = String(repeating: "df", count: 32)
    private static let lockedSeed = String(repeating: "1c", count: 32)
    private static let thirdSeed = String(repeating: "3d", count: 32)
    private static let lateListSeed = String(repeating: "1e", count: 32)

    /// The person links another account and answers "do not bring the local data along", unless `importLocal`.
    private func replaceAccount(of model: AppModel, seed: String, phrase: String = "", importLocal: Bool = false) async {
        model.pendingLocalMigration = PendingLocalMigration(
            masterSeed: seed, mnemonic: phrase, channelKey: phrase.isEmpty ? String(repeating: "b", count: 64) : "",
            accountKey: "", inviterName: "Demo",
            localItemCount: 1, previousChannelKey: String(repeating: "a", count: 64)
        )
        await model.resolveLocalMigration(importLocal: importLocal)
    }

    private var savedHistory: [String: WatchProgress] {
        (try? AppStorage().load(history, fallback: [String: WatchProgress]())) ?? [:]
    }

    private func folderNames() throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: folder.path)
    }

    /// These files can be read, but not moved, written over or removed, until `clearFiles`.
    private func lock(_ names: some Sequence<String>) throws {
        for name in names {
            try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: file(name).path)
        }
    }

    private var savedQueue: [String]? {
        try? AppStorage().load(music, fallback: PersistedMusicState()).queueKeys
    }

    private var savedFollows: [String]? {
        try? AppStorage().load("settings.json", fallback: Settings()).sources.map(\.key)
    }

    private func setAsideFiles() throws -> [URL] {
        try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)
            .filter { ["old", "left"].contains($0.pathExtension) }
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
    private enum Account: String { case stores, refuses, forgets, refusesFirstHistoryWrite, hasNewerHistory, hasNewerQueue }

    @discardableResult
    private func startWithSeededFiles(
        account: Account,
        locked: Bool = false,
        vault: Bool = true,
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

        hooks = try RuntimeHooks(script: Self.script(account, locked: locked, vault: vault, open: "a"))
        let model = AppModel()
        self.model = model
        hooks.model = model
        // Saved after the model exists: with follows on disk it would start on its own, at a time the test cannot see.
        try storage.save(settings, name: "settings.json")
        model.settings = settings
        await model.start()
        XCTAssertFalse(model.status.isEmpty, "The test needs a running node")
        XCTAssertEqual(model.vault.configured, vault)
        return model
    }

    private static func script(_ account: Account, locked: Bool, vault: Bool, open: String) -> String {
        FakeWorker.healthy
            .replacingOccurrences(of: "const results = {", with: #"""
            let mode = '\#(account.rawValue)'
            let channelKey = '\#(open)'.repeat(64)
            let locked = \#(locked)
            let startSources = 0
            const raw = {}
            if (mode === 'hasNewerHistory') raw['watch:a'] = { value: { key: 'a', positionMs: 1, updatedAt: 1800000000000 } }
            if (mode === 'hasNewerQueue') raw['music:state'] = { value: { queueKeys: ['other'], updatedAt: 1750000000000 } }
            const historyWrites = []
            const storedTwice = []
            let refused = false
            const put = ({ key, value }) => {
              if (mode === 'refuses') throw new Error('Account write rejected')
              if (mode === 'refusesFirstHistoryWrite' && !refused && key.startsWith('watch:')) {
                refused = true
                throw new Error('Account write rejected')
              }
              if (key.startsWith('watch:')) historyWrites.push(key)
              if (raw[key]) storedTwice.push(key)
              if (mode !== 'forgets') raw[key] = { value }
              return { key }
            }
            const results = {
              // A start with a seed opens another account: it takes every write, or it does not open.
              start: ({ masterSeed, settings }) => {
                startSources = settings.sources.length
                if (masterSeed === '\#(failingSeed)') throw new Error('The new account did not open')
                locked = masterSeed ? masterSeed === '\#(lockedSeed)' || Boolean(settings.mnemonic) : \#(locked)
                if (!masterSeed) return {}
                mode = 'stores'
                channelKey = (masterSeed === '\#(thirdSeed)' ? 'd' : 'b').repeat(64)
                if (masterSeed === '\#(lateListSeed)') {
                  const list = JSON.stringify({ sources: [{ key: 'c'.repeat(64), kind: 'channel', alias: '' }] })
                  const event = Buffer.concat([sized(Buffer.from('sources')), sized(Buffer.from(list))])
                  const body = Buffer.concat([uint(1), uint(0), uint(6), uint(0), sized(event)])
                  send(1, Buffer.concat([u32(body.byteLength), body]))
                }
                if (masterSeed === '\#(savedButFailingSeed)') throw new Error('The new account was saved but did not open')
                return {}
              },
              vaultStatus: () => ({ configured: \#(vault), locked }),
              accountSyncStatus: () => ({ open: !locked, accountKey: locked ? '' : channelKey }),
              accountState: () => ({ raw, tombstones: {} }),
              accountPut: put,
            """#)
            // A real switch takes a while, so what the old engine still reports arrives before the answer.
            .replacingOccurrences(of: "if (method !== 'external.play') return answer()", with: #"""
            if (method === 'start' && params.masterSeed) return setTimeout(answer, 200)
                  if (method !== 'external.play') return answer()
            """#)
            .replacingOccurrences(of: "status: () => ({", with: "status: () => ({ channel: channelKey[0] !== 'a' ? channelKey : '', startSources, historyWrites, storedTwice, accountKeys: Object.keys(raw), accountQueue: raw['music:state']?.value.queueKeys,")
    }

    private func recent(_ id: String) -> RecentWatchItem {
        RecentWatchItem(id: id, kind: "catalog", title: "Film", positionMs: 60_000, durationMs: 600_000, watchedAtMs: 1_700_000_000_000)
    }

    /// One step of playback on another device, which the app records like its own.
    private func play(_ model: AppModel) {
        model.cast = ["session": ["state": ["entry": ["key": "playing", "id": "playing"], "positionMs": 600_000, "durationMs": 900_000]]]
        model.recordProgress(force: true)
    }

    private func file(_ name: String) -> URL { folder.appendingPathComponent(name) }
    private func exists(_ name: String) -> Bool { FileManager.default.fileExists(atPath: file(name).path) }
    private func clearFiles() {
        for name in (try? folderNames()) ?? [] {
            try? FileManager.default.setAttributes([.immutable: false], ofItemAtPath: file(name).path)
        }
        for name in [history, recents, shelves, music, "settings.json", SealedFurthest.fileName, sealedRecents, "furthest-positions.json"] {
            try? FileManager.default.removeItem(at: file(name))
        }
        for copy in (try? setAsideFiles()) ?? [] { try? FileManager.default.removeItem(at: copy) }
    }
}
