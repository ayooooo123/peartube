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

    func testANewerQueueInTheAccountReplacesTheFileFromBeforeTheLink() async throws {
        try await linkOnce()
        let model = try await startAgain(account: .hasNewerQueue, vault: true)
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
        model.pendingLocalMigration = PendingLocalMigration(
            mnemonic: Self.words, channelKey: "", accountKey: "", inviterName: "", localItemCount: 1, previousChannelKey: ""
        )
        await model.resolveLocalMigration(importLocal: false)
        await model.refresh()
        XCTAssertNil(model.status["accountQueue"] as? [String])
        XCTAssertEqual(model.status["emptyQueueWrites"] as? Int, 0)
        model.entries = demoEntries
        XCTAssertEqual(model.music.queue.count, 0)
        XCTAssertEqual(queueOnDisk(), [])
    }

    // MARK: A tap counts from now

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
        let record = AccountRecords(["raw": model.status.object("account")]).value("discover:youtube:c")
        let addedAt = try XCTUnwrap(record?["addedAt"] as? Double)
        XCTAssertGreaterThanOrEqual(addedAt, before, "This device followed the creator long ago, and the person again now")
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

    private func linkWithWords(_ model: AppModel) async throws {
        let linked = await model.linkWithRecoveryPhrase(Self.words)
        XCTAssertTrue(linked, model.pairError ?? "")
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
        case linksToAQueue, linksToNoQueue, hasOlderQueue, deletedQueue
    }

    @discardableResult
    private func startWithSeededFiles(
        account: Account,
        vault: Bool = true,
        locked: Bool = false,
        vaultAfterLink: Bool = false,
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
            const followed = { id: 'c', source: 'youtube', name: 'C', url: 'https://example.com/c', followedAt: 1600000000000 }
            const historyWrites = []
            const storedTwice = []
            let emptyQueueWrites = 0
            let linked = false
            const start = ({ masterSeed }) => {
              if (masterSeed && !linked) {
                linked = true
                for (const key of Object.keys(raw)) delete raw[key]
                if (mode === 'linksToAQueue') raw['music:state'] = { value: { queueKeys: ['t3'], order: [0], updatedAt: 1600000000000 } }
              }
              return linked ? { channel: 'e'.repeat(64) } : {}
            }
            const queuePlan = ({ localSnapshot }) => {
              const queue = raw['music:state']?.value
              return queue?.updatedAt > localSnapshot.musicUpdatedAt ? { musicState: { apply: queue } } : {}
            }
            let refused = false
            const put = ({ key, value }) => {
              if (mode === 'refuses') throw new Error('Account write rejected')
              if (mode === 'refusesFirstHistoryWrite' && !refused && key.startsWith('watch:')) {
                refused = true
                throw new Error('Account write rejected')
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
            """#)
            .replacingOccurrences(of: "accountMergePlan: () => (++plansAsked === busyPlan ? plan : {}),", with: "accountMergePlan: queuePlan,")
            .replacingOccurrences(of: "() => { Bare.exit(3); return {} }", with: "() => ({ creator: followed, creators: [followed] })")
            .replacingOccurrences(of: "status: () => ({", with: "status: () => ({ account: raw, historyWrites, storedTwice, linked, channel: linked ? 'e'.repeat(64) : '', emptyQueueWrites, accountQueue: raw['music:state']?.value.queueKeys,")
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
        for name in [history, recents, shelves, music, "settings.json", SealedFurthest.fileName, sealedRecents, "furthest-positions.json"] {
            try? FileManager.default.removeItem(at: file(name))
        }
    }
}
