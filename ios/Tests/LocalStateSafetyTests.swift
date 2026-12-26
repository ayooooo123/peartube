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

    /// Only a tap on Follow counts from now. The move into the account is no tap.
    func testMoveIntoTheAccountKeepsTheFollowTimeOfACreator() async throws {
        let model = try await startWithSeededFiles(account: .refusesFirstHistoryWrite)
        model.discoverCreators = [creatorC]

        await model.start()
        await model.refresh()

        XCTAssertEqual(accountValue(model, "discover:youtube:c")?["addedAt"] as? Double, 1_600_000_000_000)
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

        controller.park()
        XCTAssertEqual(controller.updatedAt, 1_750_000_000_000, "The app restarts its engine")
    }

    // MARK: The app restarts its engine

    func testSettingsSaveKeepsTheQueueWithoutAVault() async throws { try await settingsSaveKeepsTheQueue(vault: false) }
    func testSettingsSaveKeepsTheQueueWithAVault() async throws { try await settingsSaveKeepsTheQueue(vault: true) }

    private func settingsSaveKeepsTheQueue(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .stores, vault: vault)
        await model.save(model.settings)
        await model.refresh()
        if vault {
            XCTAssertEqual(model.status["accountQueue"] as? [String], ["t1", "t2", "t3"])
        } else {
            XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"])
        }
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t1", "t2", "t3"])
        XCTAssertEqual(model.music.updatedAt, 1_700_000_000_000, "Nobody changed the queue")
    }

    func testSettingsSaveKeepsTheQueueWhileTheVaultIsLocked() async throws {
        let model = try await startWithDemoQueue(account: .stores, vault: true, locked: true)
        await model.save(model.settings)
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t1", "t2", "t3"])
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"], "Not in the account yet")
    }

    func testLinkShowsTheQueueOfTheAccountWithoutAVault() async throws { try await linkShowsTheAccountQueue(vault: false) }
    func testLinkShowsTheQueueOfTheAccountWithAVault() async throws { try await linkShowsTheAccountQueue(vault: true) }

    /// The queue of the account is older than the one here, and still the one that stays.
    private func linkShowsTheAccountQueue(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .linksToAQueue, vault: vault)
        try await linkWithWords(model)
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t3"])
        XCTAssertEqual(model.status["emptyQueueWrites"] as? Int, 0)
        if !vault { XCTAssertEqual(queueOnDisk(), ["t3"]) }
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t3"])
    }

    func testLinkToAnAccountWithoutAQueueBringsThisOneWithoutAVault() async throws { try await linkBringsTheQueue(vault: false) }
    func testLinkToAnAccountWithoutAQueueBringsThisOneWithAVault() async throws { try await linkBringsTheQueue(vault: true) }

    private func linkBringsTheQueue(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: vault)
        try await linkWithWords(model)
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t1", "t2", "t3"])
        XCTAssertEqual(model.status["emptyQueueWrites"] as? Int, 0)
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t1", "t2", "t3"])
    }

    /// Without a vault the queue is also in a file, and the vault that the link sets up moves that file into the account.
    func testVaultSetUpInALinkKeepsTheOlderQueueOfTheAccount() async throws {
        let model = try await startWithDemoQueue(account: .linksToAQueue, vault: false, vaultAfterLink: true)
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"], "The test needs the file")
        try await linkWithWords(model)
        XCTAssertTrue(model.vault.configured, "The test needs a vault from the link")
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t3"])
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t3"])
    }

    func testVaultSetUpInALinkBringsTheQueueThatTheAccountLacks() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false, vaultAfterLink: true)
        try await linkWithWords(model)
        XCTAssertTrue(model.vault.configured, "The test needs a vault from the link")
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t1", "t2", "t3"])
    }

    func testStartAfterALinkShowsTheQueueOfTheAccountWithoutAVault() async throws { try await startAfterALink(vault: false) }
    func testStartAfterALinkShowsTheQueueOfTheAccountWithAVault() async throws { try await startAfterALink(vault: true) }

    /// The app ends after the link, before the older queue of the account came: the file is still there.
    private func startAfterALink(vault: Bool) async throws {
        try await linkOnce()
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"], "The test needs the file")

        let model = try await startAgain(account: .hasOlderQueue, vault: vault)
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t3"])
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t3"])
    }

    /// The account says only that its queue was deleted. So the file is the only copy.
    func testADeletedQueueInTheAccountKeepsTheFileFromBeforeTheLink() async throws {
        try await linkOnce()
        XCTAssertEqual(try AppStorage().load(music, fallback: PersistedMusicState()).beforeLink, true, "The test needs the mark")
        let model = try await startAgain(account: .deletedQueue, vault: true)
        XCTAssertNil(model.status["accountQueue"] as? [String])
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"])
    }

    /// Casting a song pauses the music here, also if none plays. That changes nothing in the queue, so nothing is sent.
    func testAPauseDoesNotSendTheQueueFromBeforeALink() async throws {
        try await linkOnce()
        let model = try await startAgain(account: .deletedQueue, vault: false)
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.count, 3)
        model.music.pause()
        try await Task.sleep(for: .milliseconds(500))
        await model.refresh()
        XCTAssertNil(model.status["accountQueue"] as? [String], "The person deleted this queue in the account")
    }

    func testANewerQueueInTheAccountReplacesTheFileFromBeforeTheLink() async throws {
        try await linkOnce()
        let model = try await startAgain(account: .hasNewerQueue, vault: true)
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["other"])
        XCTAssertFalse(exists(music))
    }

    func testAQueueWithTheSameTimeInTheAccountReplacesTheFileFromBeforeTheLink() async throws {
        try await linkOnce()
        let model = try await startAgain(account: .hasEqualQueue, vault: true)
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["other"])
        XCTAssertFalse(exists(music))
    }

    func testAQueueChangeAfterTheLinkIsNoLongerFromBeforeIt() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        try await linkWithWords(model)
        model.entries = demoEntries
        model.music.cycleRepeat()
        let saved = try AppStorage().load(music, fallback: PersistedMusicState())
        XCTAssertEqual(saved.queueKeys, ["t1", "t2", "t3"])
        XCTAssertNil(saved.beforeLink)
        XCTAssertGreaterThan(saved.updatedAt, 1_700_000_000_000)
    }

    /// Its own function, so that nothing holds the first model at the second start.
    private func linkOnce() async throws {
        try await linkWithWords(try await startWithDemoQueue(account: .linksToNoQueue, vault: false))
    }

    /// The app was closed and opens again with the files that are on the device.
    private func startAgain(account: Account, vault: Bool) async throws -> AppModel {
        WorkerRPCTransport.current?.close()
        model = nil
        hooks.remove()
        hooks = try RuntimeHooks(script: Self.script(account, vault: vault, locked: false))
        let model = AppModel()
        self.model = model
        hooks.model = model
        for _ in 0 ..< 100 where model.busy || model.loopback == nil {
            try await Task.sleep(for: .milliseconds(100))
        }
        // It started on its own; this waits for one whole start.
        await model.save(model.settings)
        await model.refresh()
        return model
    }

    func testLinkWithoutLocalDataLeavesTheQueueBehind() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        try await linkWithWords(model, addLocalData: false)
        XCTAssertNil(model.status["accountQueue"] as? [String])
        XCTAssertEqual(model.status["emptyQueueWrites"] as? Int, 0)
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.count, 0)
        XCTAssertEqual(queueOnDisk(), [])
    }

    // MARK: The question before a link

    func testNotNowSendsNothingAndKeepsTheDataWithoutAVault() async throws { try await notNowKeepsTheData(vault: false) }
    func testNotNowSendsNothingAndKeepsTheDataWithAVault() async throws { try await notNowKeepsTheData(vault: true) }

    /// Also not at a later start, when a vault takes what is in the app's lists.
    private func notNowKeepsTheData(vault: Bool) async throws {
        try await linkNotNow(vault: vault)
        let kept = try XCTUnwrap(try setAsideData().first)
        XCTAssertEqual(kept.sources.map(\.key), [String(repeating: "c", count: 64)])
        XCTAssertEqual(kept.history["a"]?.positionMs, 60_000)
        XCTAssertEqual(kept.history["b"]?.positionMs, 90_000)
        XCTAssertEqual(kept.creators.map(\.id), ["c"])
        XCTAssertEqual(kept.shelves.map(\.peer), ["Peer"])
        XCTAssertEqual(kept.queue.queueKeys, ["t1", "t2", "t3"])

        let later = try await startAgain(account: .stores, vault: true)
        XCTAssertEqual(sentKeys(later), [])
        XCTAssertEqual(try setAsideData().count, 1)
    }

    /// Its own function, so that nothing holds the first model at the second start.
    private func linkNotNow(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: vault)
        model.discoverCreators = [creatorC]
        model.settings.relayThrough = [String(repeating: "d", count: 64)]
        try await linkWithWords(model, addLocalData: false)
        XCTAssertEqual(sentKeys(model), [])
        XCTAssertTrue(model.history.isEmpty, "It is no part of the linked account")
        XCTAssertTrue(model.visitedShelves.isEmpty)
        XCTAssertTrue(model.settings.sources.isEmpty)
        XCTAssertEqual(model.status["creatorsRemoved"] as? Int, 1, "The engine would list the creator again")
    }

    /// Not now, a restart, and then the row in Settings.
    func testSettingsRowAddsTheKeptDataWithItsOldTimes() async throws {
        try await linkNotNow(vault: false)
        let model = try await startAgain(account: .stores, vault: false)
        XCTAssertEqual(model.filesBeforeLink.count, 1, "Settings shows the row")
        await model.addDataBeforeLink(try XCTUnwrap(model.filesBeforeLink.first))
        XCTAssertEqual(model.notice, "Added to your account")
        await model.refresh()
        XCTAssertEqual(accountValue(model, followKey)?["addedAt"] as? Double, 1)
        XCTAssertEqual(accountValue(model, "watch:a")?["updatedAt"] as? Double, 1_700_000_000_000)
        XCTAssertEqual(accountValue(model, "shelf:peer")?["visitedAt"] as? Double, 1_700_000_000_000)
        XCTAssertEqual(accountValue(model, "discover:youtube:c")?["addedAt"] as? Double, 1_600_000_000_000)
        XCTAssertNil(accountValue(model, "soulseek:config"))
        XCTAssertNil(accountValue(model, "prefs:network"))
        XCTAssertEqual(try setAsideData().count, 0)
        XCTAssertEqual(model.filesBeforeLink, [], "The row goes")
    }

    /// The queue was deleted in the account, so the file is its only copy: the row goes, the file stays under another name.
    func testSettingsRowKeepsTheFileIfAPartWasRemovedInTheAccount() async throws {
        try await linkNotNow(vault: false)
        let model = try await startAgain(account: .deletedQueue, vault: false)
        await model.addDataBeforeLink(try XCTUnwrap(model.filesBeforeLink.first))
        XCTAssertEqual(
            model.notice,
            "Added, except: 3 queued songs. The old copy stays in a file on this iPhone."
        )
        await model.refresh()
        XCTAssertNotNil(accountValue(model, "watch:a"), "The test needs a finished move")
        XCTAssertNil(accountValue(model, "music:state"))
        XCTAssertEqual(model.filesBeforeLink, [])
        XCTAssertEqual(try setAsideData().first?.queue.queueKeys, ["t1", "t2", "t3"])
    }

    /// The account keeps its own queue, so the one in the file is nowhere else.
    func testSettingsRowKeepsTheFileIfTheAccountHasAnotherOlderQueue() async throws {
        try await linkNotNow(vault: false)
        let model = try await startAgain(account: .hasOlderQueue, vault: false)
        await model.addDataBeforeLink(try XCTUnwrap(model.filesBeforeLink.first))
        XCTAssertEqual(model.notice, "Added, except: 3 queued songs. The old copy stays in a file on this iPhone.")
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t3"])
        XCTAssertEqual(try setAsideData().first?.queue.queueKeys, ["t1", "t2", "t3"])
    }

    func testSettingsRowWithOnlyTheChannelOfTheAccountKeepsTheFile() async throws {
        let model = try await addKeptData(sources: [String(repeating: "e", count: 64)])
        XCTAssertEqual(model.notice, "Nothing to add. The old copy stays in a file on this iPhone.")
        XCTAssertTrue(try keptFileIsSetAside())
    }

    func testSettingsRowWithOnlyUnplayedVideosKeepsTheFile() async throws {
        let model = try await addKeptData(history: ["zero": 0])
        XCTAssertEqual(model.notice, "Nothing to add. The old copy stays in a file on this iPhone.")
        XCTAssertTrue(try keptFileIsSetAside())
    }

    func testSettingsRowNamesWhatItDidNotAdd() async throws {
        let model = try await addKeptData(sources: [String(repeating: "e", count: 64)], history: ["zero": 0, "played": 60_000])
        XCTAssertEqual(
            model.notice, "Added, except: 1 follow, 1 watched video. The old copy stays in a file on this iPhone."
        )
        XCTAssertTrue(try keptFileIsSetAside())
        await model.refresh()
        XCTAssertNotNil(accountValue(model, "watch:played"))
        XCTAssertNil(accountValue(model, "watch:zero"))
    }

    private let keptFile = "before-link-test.json"

    private func addKeptData(sources: [String] = [], history: [String: Double] = [:]) async throws -> AppModel {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        try await linkWithWords(model, addLocalData: false)
        XCTAssertEqual(model.status.string("channel"), String(repeating: "e", count: 64))
        let kept = DataBeforeLink(
            sources: sources.map { SourceSpec(key: $0) },
            history: history.mapValues { WatchProgress(positionMs: $0, durationMs: 600_000, updatedAt: 1_700_000_000_000) },
            creators: [], shelves: [], queue: PersistedMusicState()
        )
        try AppStorage().save(kept, name: keptFile)
        await model.addDataBeforeLink(FileBeforeLink(id: keptFile, title: ""))
        return model
    }

    private func keptFileIsSetAside() throws -> Bool {
        try FileManager.default.contentsOfDirectory(atPath: folder.path)
            .contains { $0.hasPrefix(keptFile) && $0.hasSuffix(".old") }
    }

    // MARK: A link with a vault that is not open

    private let unlockFirst = "Unlock PearTube first, then link again."

    /// A pairing link opens its sheet above the lock screen.
    func testLinkWithALockedVaultAsksToUnlockFirst() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: true, locked: true)
        let joined = await model.joinDeviceWithInvite("code")
        XCTAssertFalse(joined)
        XCTAssertEqual(model.pairError, unlockFirst)
        let linked = await model.linkWithRecoveryPhrase(Self.words)
        XCTAssertFalse(linked)
        XCTAssertEqual(model.pairError, unlockFirst)
        XCTAssertNil(model.pendingLocalMigration)
        XCTAssertTrue(exists(history))
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"])
    }

    /// The vault can also lock while the question is open. Without its key there is only plain text to write.
    func testNotNowWritesNoPlainTextNextToAVault() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: true)
        let asked = await model.linkWithRecoveryPhrase(Self.words)
        XCTAssertTrue(asked, model.pairError ?? "")
        await model.resolveLocalMigration(importLocal: false)
        XCTAssertEqual(model.error, unlockFirst)
        XCTAssertEqual(try setAsideData().count, 0)
        XCTAssertEqual(Set(model.history.keys), ["a", "b"], "Nothing changes")
        await model.refresh()
        XCTAssertEqual(model.status["linked"] as? Bool, false)
    }

    func testARefusedWriteOfTheSettingsRowKeepsTheData() async throws { try await settingsRowKeepsTheData(.refuses) }
    func testAWriteOfTheSettingsRowThatDoesNotReadBackKeepsTheData() async throws { try await settingsRowKeepsTheData(.forgets) }

    private func settingsRowKeepsTheData(_ account: Account) async throws {
        try await linkNotNow(vault: false)
        let model = try await startAgain(account: account, vault: false)
        await model.addDataBeforeLink(try XCTUnwrap(model.filesBeforeLink.first))
        XCTAssertEqual(try setAsideData().first?.history["a"]?.positionMs, 60_000)
        XCTAssertEqual(model.filesBeforeLink.count, 1, "The row stays for another try")
    }

    func testASecondLinkKeepsTheDataOfTheFirst() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        try await linkWithWords(model, addLocalData: false)
        model.visitedShelves = [VisitedShelf(peer: "Second", visitedAt: 1_700_000_000_005)]
        try await linkWithWords(model, addLocalData: false)
        XCTAssertEqual(Set(try setAsideData().flatMap { $0.shelves.map(\.peer) }), ["Peer", "Second"])
        XCTAssertEqual(model.filesBeforeLink.count, 2)

        // One tap adds one file, and the row says which one: the second holds what came from the first account.
        let day = Date().formatted(date: .abbreviated, time: .omitted)
        let phone = "Add what this iPhone had before \(day): 1 follow, 2 watched videos, 1 visited shelf, 3 queued songs"
        let account = "Add what came from the account linked before \(day): 1 visited shelf"
        XCTAssertEqual(Set(model.filesBeforeLink.map(\.title)), [phone, account])
        await model.addDataBeforeLink(model.filesBeforeLink.first { $0.title == account } ?? model.filesBeforeLink[0])
        await model.refresh()
        XCTAssertEqual(sentKeys(model), ["shelf:second"])
        XCTAssertEqual(model.filesBeforeLink.map(\.title), [phone])
    }

    /// The same account again, by code: what is in the app belongs to it already, so there is no question.
    /// What the person kept out of it with Not now is not in the app, and stays in its file.
    func testJoinOfTheSameAccountLeavesTheKeptFileAlone() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        try await linkWithWords(model, addLocalData: false)
        model.history["new"] = WatchProgress(positionMs: 60_000, durationMs: 600_000, updatedAt: 1_700_000_000_003)
        let joined = await model.joinDeviceWithInvite("code")
        XCTAssertTrue(joined, model.pairError ?? "")
        XCTAssertNil(model.pendingLocalMigration)
        await model.refresh()
        XCTAssertEqual(sentKeys(model), ["watch:new"])
        XCTAssertEqual(model.filesBeforeLink.count, 1)
    }

    func testCancelLeavesEverythingAsItWas() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        let asked = await model.linkWithRecoveryPhrase(Self.words)
        XCTAssertTrue(asked, model.pairError ?? "")
        XCTAssertNotNil(model.pendingLocalMigration, "The app must ask first")
        model.pendingLocalMigration = nil
        await model.refresh()
        XCTAssertEqual(model.status["linked"] as? Bool, false)
        XCTAssertEqual(sentKeys(model), [])
        XCTAssertEqual(Set(model.history.keys), ["a", "b"])
        XCTAssertEqual(queueOnDisk(), ["t1", "t2", "t3"])
        XCTAssertFalse(exists("linked.json"))
    }

    func testAnEndBeforeTheAnswerLeavesEverythingAsItWas() async throws {
        try await askAndEnd()
        let model = try await startAgain(account: .linksToNoQueue, vault: false)
        XCTAssertNil(model.pendingLocalMigration)
        XCTAssertEqual(model.status["linked"] as? Bool, false)
        XCTAssertEqual(sentKeys(model), [])
        XCTAssertEqual(Set(model.history.keys), ["a", "b"])
        XCTAssertEqual(model.settings.sources.map(\.key), [String(repeating: "c", count: 64)])
    }

    private func askAndEnd() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        _ = await model.linkWithRecoveryPhrase(Self.words)
    }

    /// Progress is sent at most every 10 seconds, so a write can wait while the person links the device.
    func testAWaitingWatchWriteDoesNotReachTheLinkedAccount() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        play(model)
        model.cast = ["session": ["state": ["entry": ["key": "playing", "id": "playing"], "positionMs": 610_000, "durationMs": 900_000]]]
        model.recordProgress()
        try await linkWithWords(model, addLocalData: false)
        try await Task.sleep(for: .seconds(11))
        await model.refresh()
        XCTAssertEqual(sentKeys(model), [])
        XCTAssertEqual(try setAsideData().first?.history["playing"]?.positionMs, 610_000)
    }

    private var creatorC: DiscoverCreator {
        DiscoverCreator(id: "c", source: "youtube", name: "C", url: "https://example.com/c", followedAt: 1_600_000_000_000)
    }

    private func sentKeys(_ model: AppModel) -> [String] { model.status.object("account").keys.sorted() }

    private func setAsideData() throws -> [DataBeforeLink] {
        try FileManager.default.contentsOfDirectory(atPath: folder.path)
            .filter { $0.hasPrefix(DataBeforeLink.filePrefix) }
            .map { name in
                try XCTUnwrap(try AppStorage().readBeforeLink(name, key: SealedFurthest.key(vmkHex: vmkHex)))
            }
    }

    // MARK: A link leaves the account's own entries alone

    func testLinkKeepsTheChannelNameOfTheAccountWithoutAVault() async throws { try await linkKeepsTheChannelName(vault: false) }
    func testLinkKeepsTheChannelNameOfTheAccountWithAVault() async throws { try await linkKeepsTheChannelName(vault: true) }

    private func linkKeepsTheChannelName(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .linksToOwnSettings, vault: vault)
        try await linkWithWords(model)
        XCTAssertEqual(accountValue(model, followKey)?["alias"] as? String, "Name in the account")
    }

    func testLinkBringsWhatTheAccountLacksWithItsOldTime() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        model.discoverCreators = [creatorC]
        try await linkWithWords(model)
        let follow = try XCTUnwrap(accountValue(model, followKey)?["addedAt"] as? Double)
        XCTAssertEqual(follow, 1, "Nobody followed it now, and this phone does not know when: any other entry must win")
        XCTAssertEqual(accountValue(model, "discover:youtube:c")?["addedAt"] as? Double, 1_600_000_000_000)
        XCTAssertNotNil(accountValue(model, "watch:a"))
        XCTAssertNotNil(accountValue(model, "shelf:peer") ?? accountValue(model, "shelf:Peer"))
    }

    func testLinkSendsNoSoulseekSettings() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        XCTAssertEqual(model.soulseekSettings.user, "phone-user", "The test needs settings on this phone")
        try await linkWithWords(model)
        XCTAssertNil(accountValue(model, "soulseek:config"))
        XCTAssertEqual(model.soulseekSettings, SoulseekSettings(user: "phone-user", passwordSet: true, share: true))

        await model.saveSoulseekSettings(user: "phone-user", password: "demo", share: false)
        await model.refresh()
        XCTAssertEqual(accountValue(model, "soulseek:config")?["username"] as? String, "phone-user", "The person saved it")
        XCTAssertEqual(accountValue(model, "soulseek:config")?["password"] as? String, "demo")
    }

    func testLinkTakesTheSoulseekSettingsOfTheAccount() async throws {
        let model = try await startWithDemoQueue(account: .linksToOwnSettings, vault: false)
        try await linkWithWords(model)
        XCTAssertEqual(accountValue(model, "soulseek:config")?["username"] as? String, "account-user")
        XCTAssertEqual(accountValue(model, "soulseek:config")?["password"] as? String, "account-pass")
        XCTAssertEqual(model.soulseekSettings.user, "account-user")
    }

    // MARK: The records of the account arrive after the link

    func testLateAccountKeepsItsEntriesWithoutAVault() async throws { try await lateAccountKeepsItsEntries(vault: false) }
    func testLateAccountKeepsItsEntriesWithAVault() async throws { try await lateAccountKeepsItsEntries(vault: true) }

    /// Until they arrive the account looks empty, so what this device sends must carry its own old time.
    private func lateAccountKeepsItsEntries(vault: Bool) async throws {
        let model = try await startWithDemoQueue(account: .arrivesLate, vault: vault)
        try await linkWithWords(model)
        XCTAssertNotNil(accountValue(model, followKey), "The test needs an entry that was sent early")
        _ = try? await XCTUnwrap(model.loopback).identify(url: "arrive")
        await model.refresh()
        XCTAssertEqual(accountValue(model, followKey)?["alias"] as? String, "Name in the account")
        XCTAssertEqual(model.status["accountQueue"] as? [String], ["t3"])
        XCTAssertEqual(accountValue(model, "watch:a")?["updatedAt"] as? Double, 1_700_000_000_000)
    }

    /// The app ends after a link, and at the next start the vault takes what is left on the device.
    func testStartAfterALinkSendsNoNetworkOrSoulseekSettings() async throws {
        let relay = String(repeating: "d", count: 64)
        try await linkOnce(relay: relay)

        let model = try await startAgain(account: .stores, vault: true)
        XCTAssertNotNil(accountValue(model, followKey), "The test needs a finished move")
        XCTAssertNil(accountValue(model, "prefs:network"))
        XCTAssertNil(accountValue(model, "soulseek:config"))
        XCTAssertEqual(try AppStorage().load("settings.json", fallback: Settings()).relayThrough, [relay], "The only copy")

        var changed = model.settings
        changed.privateRouting.toggle()
        await model.save(changed)
        await model.refresh()
        XCTAssertEqual(accountValue(model, "prefs:network")?["relayThrough"] as? [String], [relay], "The person saved it")
    }

    /// Its own function, so that nothing holds the first model at the second start.
    private func linkOnce(relay: String) async throws {
        let model = try await startWithSeededFiles(account: .linksToNoQueue, vault: false, relays: [relay])
        try await linkWithWords(model)
        XCTAssertNil(accountValue(model, "prefs:network"))
    }

    func testEntriesWithoutATimeStayOnTheDevice() async throws {
        let model = try await startWithDemoQueue(account: .linksToNoQueue, vault: false)
        model.discoverCreators = [DiscoverCreator(id: "c", source: "youtube", name: "C", url: "https://example.com/c")]
        model.history["old"] = WatchProgress(positionMs: 60_000, durationMs: 600_000, updatedAt: 0)
        try await linkWithWords(model)
        XCTAssertNotNil(accountValue(model, "watch:a"), "The test needs a finished link")
        XCTAssertNil(accountValue(model, "discover:youtube:c"))
        XCTAssertNil(accountValue(model, "watch:old"))
    }

    // MARK: A tap counts from now, and an older write shows the newer entry

    func testATapOnFollowCountsFromNow() async throws { try await followTapCountsFromNow(stillListed: false) }
    func testATapOnFollowCountsFromNowIfTheCreatorIsStillListed() async throws { try await followTapCountsFromNow(stillListed: true) }

    private func followTapCountsFromNow(stillListed: Bool) async throws {
        let model = try await startWithSeededFiles(account: .stores, vault: false)
        if stillListed {
            model.discoverCreators = [
                DiscoverCreator(id: "c", source: "youtube", name: "C", url: "https://example.com/c", followedAt: 1_600_000_000_000)
            ]
        }
        let before = (Date().timeIntervalSince1970 * 1000).rounded(.down)
        let followed = await model.followDiscoverCreator(url: "https://example.com/c")
        XCTAssertTrue(followed, model.discoverError ?? "")
        await model.refresh()
        let addedAt = try XCTUnwrap(accountValue(model, "discover:youtube:c")?["addedAt"] as? Double)
        XCTAssertGreaterThanOrEqual(addedAt, before, "This device followed the creator long ago, and the person again now")
    }

    func testASkippedWriteShowsTheNewerEntryAfterOneSync() async throws {
        let model = try await startWithDemoQueue(account: .skipsQueueWrites, vault: false)
        model.entries = demoEntries
        await model.refresh()
        model.entries = demoEntries
        let before = try XCTUnwrap(model.status["plansAsked"] as? Int)
        model.music.cycleRepeat()
        for _ in 0 ..< 50 where model.music.queue.count != 1 {
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(model.music.queue.map(\.entry.key), ["t3"], "The queue that the account holds")
        try await Task.sleep(for: .milliseconds(500))
        await model.refresh()
        XCTAssertEqual(model.status["plansAsked"] as? Int, before + 1)
    }

    private var followKey: String { "source:" + String(repeating: "c", count: 64) }

    private func accountValue(_ model: AppModel, _ key: String) -> [String: Any]? {
        AccountRecords(["raw": model.status.object("account")]).value(key)
    }

    private static let words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about"

    private func startWithDemoQueue(
        account: Account, vault: Bool, locked: Bool = false, vaultAfterLink: Bool = false
    ) async throws -> AppModel {
        let model = try await startWithSeededFiles(
            account: account, vault: vault, locked: locked, vaultAfterLink: vaultAfterLink
        ) {
            var queue = PersistedMusicState()
            queue.queueKeys = ["t1", "t2", "t3"]
            queue.order = [0, 1, 2]
            queue.updatedAt = 1_700_000_000_000
            try AppStorage().save(queue, name: self.music)
        }
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.count, 3)
        model.entries = []
        return model
    }

    private func linkWithWords(_ model: AppModel, addLocalData: Bool = true) async throws {
        // Like an unlock: what stays on the device is sealed then.
        if model.vault.configured, !addLocalData { model.openLocalSeals(vmkHex: vmkHex) }
        let asked = await model.linkWithRecoveryPhrase(Self.words)
        XCTAssertTrue(asked, model.pairError ?? "")
        XCTAssertNotNil(model.pendingLocalMigration, "The app must ask first")
        await model.resolveLocalMigration(importLocal: addLocalData)
        XCTAssertNil(model.error)
        await model.refresh()
        XCTAssertEqual(model.status["linked"] as? Bool, true, "The test needs the other account")
    }

    private func queueOnDisk() -> [String]? {
        try? AppStorage().load(music, fallback: PersistedMusicState()).queueKeys
    }

    private var demoCatalog: LibraryCatalog { LibraryCatalog.build(entries: demoEntries) }

    private var demoEntries: [MediaEntry] {
        (1 ... 3).map { (track: Int) in
            MediaEntry(
                key: "t\(track)", mediaID: "album:T:s01e0\(track)", title: "Demo Artist · Demo Album", size: 1_000,
                local: true, streamURL: "/missing/t\(track)", seasonNumber: 1, episodeNumber: track, seriesKey: "album:T",
                music: MusicMeta(title: "Demo \(track)", artist: "Demo Artist")
            )
        }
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
        case linksToAQueue, linksToNoQueue, linksToOwnSettings, hasOlderQueue, hasEqualQueue, deletedQueue, skipsQueueWrites, arrivesLate
    }

    @discardableResult
    private func startWithSeededFiles(
        account: Account,
        vault: Bool = true,
        locked: Bool = false,
        vaultAfterLink: Bool = false,
        relays: [String] = [],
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
        settings.relayThrough = relays
        try alter()

        hooks = try RuntimeHooks(script: Self.script(account, vault: vault, locked: locked, vaultAfterLink: vaultAfterLink))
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

    private static func script(_ account: Account, vault: Bool, locked: Bool, vaultAfterLink: Bool = false) -> String {
        FakeWorker.healthy
            .replacingOccurrences(of: "const results = {", with: #"""
            const mode = '\#(account.rawValue)'
            const raw = {}
            if (mode === 'hasNewerHistory') raw['watch:a'] = { value: { key: 'a', positionMs: 1, updatedAt: 1800000000000 } }
            if (mode === 'hasNewerQueue') raw['music:state'] = { value: { queueKeys: ['other'], updatedAt: 1750000000000 } }
            if (mode === 'hasOlderQueue') raw['music:state'] = { value: { queueKeys: ['t3'], order: [0], updatedAt: 1600000000000 } }
            if (mode === 'hasEqualQueue') raw['music:state'] = { value: { queueKeys: ['other'], updatedAt: 1700000000000 } }
            const followed = { id: 'c', source: 'youtube', name: 'C', url: 'https://example.com/c', followedAt: 1600000000000 }
            const historyWrites = []
            const storedTwice = []
            let emptyQueueWrites = 0
            let creatorsRemoved = 0
            let linked = false
            // Like the engine: of two entries the one with the newer time stays, also when it arrives later.
            const arrive = () => {
              const held = {
                ['source:' + 'c'.repeat(64)]: { alias: 'Name in the account', addedAt: 1600000000000 },
                'music:state': { queueKeys: ['t3'], order: [0], updatedAt: 1750000000000 },
                'watch:a': { key: 'a', positionMs: 1, updatedAt: 1600000000000 }
              }
              const time = (value) => value?.addedAt ?? value?.updatedAt ?? 0
              for (const [key, value] of Object.entries(held)) if (time(value) > time(raw[key]?.value)) raw[key] = { value }
              return {}
            }
            const start = ({ masterSeed }) => {
              if (masterSeed && !linked) {
                linked = true
                for (const key of Object.keys(raw)) delete raw[key]
                if (mode === 'linksToAQueue') raw['music:state'] = { value: { queueKeys: ['t3'], order: [0], updatedAt: 1600000000000 } }
                if (mode === 'linksToOwnSettings') {
                  raw['source:' + 'c'.repeat(64)] = { value: { alias: 'Name in the account', addedAt: 1600000000000 } }
                  raw['soulseek:config'] = { value: { username: 'account-user', password: 'account-pass', sharePublicMusic: false, updatedAt: 1600000000000 } }
                }
              }
              return linked ? { channel: 'e'.repeat(64) } : {}
            }
            const queuePlan = ({ localSnapshot }) => {
              plansAsked++
              const queue = raw['music:state']?.value
              const soulseek = { apply: raw['soulseek:config']?.value ?? null }
              return queue?.updatedAt > localSnapshot.musicUpdatedAt ? { soulseek, musicState: { apply: queue } } : { soulseek }
            }
            const phoneSettings = { slskUser: 'phone-user', slskPassSet: true, slskShare: true }
            let refused = false
            const put = ({ key, value }) => {
              if (mode === 'refuses') throw new Error('Account write rejected')
              if (mode === 'refusesFirstHistoryWrite' && !refused && key.startsWith('watch:')) {
                refused = true
                throw new Error('Account write rejected')
              }
              if (mode === 'skipsQueueWrites' && key === 'music:state') {
                raw[key] = { value: { queueKeys: ['t3'], order: [0], updatedAt: Date.now() + 3600000 } }
                return { key, skipped: true, ok: true, changed: false, reason: 'newer' }
              }
              if (key.startsWith('watch:')) historyWrites.push(key)
              if (key === 'music:state' && !value.queueKeys.length) emptyQueueWrites++
              if (raw[key]) storedTwice.push(key)
              if (mode !== 'forgets') raw[key] = { value }
              return { key }
            }
            const results = {
              start,
              normalizeSettings: ({ settings }) => settings,
              vaultStatus: () => ({ configured: \#(vault) || (\#(vaultAfterLink) && linked), locked: \#(locked) }),
              accountState: () => ({ raw, tombstones: mode === 'deletedQueue' ? { 'music:state': { ts: 1800000000000 } } : {} }),
              accountPut: put,
              identify: arrive,
              pairJoin: () => ({ paired: true, masterSeed: 'a'.repeat(64), channelKey: 'e'.repeat(64) }),
              'discover.creators.delete': () => (creatorsRemoved++, { removed: true, creators: [] }),
              'settings.get': () => phoneSettings,
              'settings.update': ({ slskUser, slskShare }) => Object.assign(phoneSettings, { slskUser, slskShare }),
            """#)
            .replacingOccurrences(of: "accountMergePlan: () => (++plansAsked === busyPlan ? plan : {}),", with: "accountMergePlan: queuePlan,")
            .replacingOccurrences(of: "() => { Bare.exit(3); return {} }", with: "() => ({ creator: followed, creators: [followed] })")
            .replacingOccurrences(of: "status: () => ({", with: "status: () => ({ account: raw, creatorsRemoved, plansAsked, historyWrites, storedTwice, linked, channel: linked ? 'e'.repeat(64) : '', emptyQueueWrites, accountQueue: raw['music:state']?.value.queueKeys,")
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
        for name in [history, recents, shelves, music, "settings.json", "linked.json", SealedFurthest.fileName, sealedRecents, "furthest-positions.json"] {
            try? FileManager.default.removeItem(at: file(name))
        }
        for name in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        where name.hasPrefix(DataBeforeLink.filePrefix) || name.hasSuffix(".old") {
            try? FileManager.default.removeItem(at: file(name))
        }
    }
}
