import UIKit
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

/// Drives the real `AppModel`, `Worker` and Bare runtime. Only the script inside the worklet is replaced,
/// so each test decides how the worker answers, hangs or dies.
@MainActor
final class WorkerRestartTests: XCTestCase {
    private var hooks: RuntimeHooks!
    private var model: AppModel?
    private var savedOnboarding: Any?
    private let onboardingKey = "peartube.onboarding.completed"

    override func setUp() async throws {
        savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        hooks = try RuntimeHooks(script: FakeWorker.healthy)
    }

    override func tearDown() async throws {
        model?.onboardingCompleted = false
        WorkerRPCTransport.current?.close()
        model = nil
        hooks.remove()
        UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
    }

    // MARK: Restart

    func testStartAfterTransportCloseCreatesOneNewWorker() async throws {
        let model = try await runningModel()
        await closeTransport(of: model)

        await model.start()

        XCTAssertEqual(hooks.created, 2)
        XCTAssertEqual(hooks.oldWorkletExitedAtCreation, [true], "The old worklet can still hold the storage lock")
        XCTAssertTrue(isRunning(model))
        XCTAssertNil(model.error)
    }

    func testConcurrentStartsAfterTransportCloseCreateOneWorker() async throws {
        let model = try await runningModel()
        await closeTransport(of: model)

        async let first: Void = model.start()
        async let second: Void = model.start(masterSeed: String(repeating: "a", count: 64))
        async let third: Void = model.start(masterSeed: String(repeating: "a", count: 64))
        _ = await (first, second, third)

        XCTAssertEqual(hooks.created, 2)
        XCTAssertTrue(isRunning(model))
    }

    func testRunningNodeRecoversByItselfWhenTheTransportCloses() async throws {
        let model = try await runningModel()
        model.onboardingCompleted = true
        WorkerRPCTransport.current?.close()

        await waitUntil { self.hooks.created == 2 && self.isRunning(model) }

        XCTAssertEqual(hooks.created, 2)
        XCTAssertTrue(isRunning(model))
        XCTAssertNil(model.error)
    }

    func testSourceAddedAfterTheWorkerClosedReachesTheNewWorker() async throws {
        let model = try await runningModel()
        let storage = try XCTUnwrap(model.storage)
        let saved = storage.load("settings.json", fallback: Settings())
        defer { try? storage.save(saved, name: "settings.json") }
        await closeTransport(of: model)

        await model.addSource(SourceSpec(key: String(repeating: "b", count: 64)))
        await model.refresh()

        XCTAssertEqual(hooks.created, 2)
        XCTAssertEqual(model.status["sourcesAdded"] as? Int, 1, "The new worker must get the call")
        XCTAssertNil(model.error)
    }

    // MARK: Unfollow

    func testUnfollowReachesTheAccountBeforeTheChannelLeavesThisDevice() async throws {
        let (model, _) = try await followingModel(refusesDelete: false)
        await model.removeSource(followed)
        await model.refresh()
        XCTAssertEqual(calls(of: model).suffix(2), ["accountDelete source:\(followed)", "removeSource \(followed)"])
        XCTAssertEqual(model.settings.sources.map(\.key), [])
        XCTAssertNil(model.error)
    }

    func testUnfollowThatTheEngineRefusesKeepsTheChannelAndShowsTheError() async throws {
        let (model, storage) = try await followingModel(refusesDelete: true)
        await model.removeSource(followed)
        await model.refresh()
        XCTAssertFalse(calls(of: model).contains("removeSource \(followed)"))
        XCTAssertEqual(model.settings.sources.map(\.key), [followed])
        XCTAssertEqual(storage.load("settings.json", fallback: Settings()).sources.map(\.key), [followed])
        XCTAssertEqual(model.error, "no answer")
    }

    func testUnfollowWithoutAnAccountRemovesTheChannel() async throws {
        let (model, _) = try await followingModel(refusesDelete: true, hasAccount: false)
        await model.removeSource(followed)
        await model.refresh()
        XCTAssertEqual(calls(of: model).last, "removeSource \(followed)")
        XCTAssertFalse(calls(of: model).contains("accountDelete source:\(followed)"))
        XCTAssertEqual(model.settings.sources.map(\.key), [])
        XCTAssertNil(model.error)
    }

    func testChannelRemovedInSettingsStaysWhenTheEngineRefusesTheUnfollow() async throws {
        let (model, storage) = try await followingModel(refusesDelete: true)
        var next = model.settings
        next.sources = []
        await model.save(next)
        await model.refresh()
        XCTAssertEqual(calls(of: model).last, "accountDelete source:\(followed)")
        XCTAssertEqual(model.settings.sources.map(\.key), [followed])
        XCTAssertEqual(storage.load("settings.json", fallback: Settings()).sources.map(\.key), [followed])
        XCTAssertEqual(model.error, "no answer")
    }

    func testAccountSwitchBetweenTwoDeletionsStopsTheSecond() async throws {
        try await checkSwitch(after: "removeSource", staying: [other])
    }

    func testAccountSwitchDuringADeletionSavesNothing() async throws {
        try await checkSwitch(after: "accountDelete", staying: [followed, other])
    }

    /// Removes both channels in Settings; the engine opens another account after the first call named `call`.
    private func checkSwitch(after call: String, staying: [String]) async throws {
        let (model, storage) = try await followingModel(refusesDelete: false, switchesAfter: call)
        await model.addSource(SourceSpec(key: other))
        await waitUntil { model.vault.sealPublicKey == "A" }
        var next = model.settings
        next.sources = []
        next.cacheMaxGb += 1
        await model.save(next)
        await model.refresh()
        XCTAssertFalse(calls(of: model).contains("accountDelete source:\(other)"), "The other account got the deletion")
        XCTAssertEqual(model.status["owners"] as? [String], ["A"], "The engine must get the account the person saw")
        let saved = storage.load("settings.json", fallback: Settings())
        XCTAssertEqual(model.settings.sources.map(\.key), staying)
        XCTAssertEqual(saved.sources.map(\.key), staying)
        XCTAssertEqual(saved.cacheMaxGb, next.cacheMaxGb - 1)
        XCTAssertEqual(model.error, "Account changed since the write began")
    }

    func testFollowMadeWhileTheUnfollowWaitsStaysAndReachesTheAccountLast() async throws {
        let (model, storage) = try await followingModel(refusesDelete: false, deleteMs: 1000)
        let unfollow = Task { await model.removeSource(followed) }
        try await Task.sleep(for: .milliseconds(100))
        await model.addSource(SourceSpec(key: followed))
        await unfollow.value
        await model.refresh()
        XCTAssertEqual(model.settings.sources.map(\.key), [followed])
        XCTAssertEqual(storage.load("settings.json", fallback: Settings()).sources.map(\.key), [followed])
        XCTAssertEqual(
            calls(of: model).suffix(3),
            ["accountDelete source:\(followed)", "removeSource \(followed)", "accountPut source:\(followed)"]
        )
        XCTAssertNil(model.error)
    }

    func testSecondUnfollowTapSendsNothing() async throws {
        let (model, _) = try await followingModel(refusesDelete: false, deleteMs: 1000)
        let first = Task { await model.removeSource(followed) }
        try await Task.sleep(for: .milliseconds(100))
        await model.removeSource(followed)
        await first.value
        await model.refresh()
        XCTAssertEqual(calls(of: model).filter { $0.hasPrefix("accountDelete") }.count, 1)
        XCTAssertEqual(model.settings.sources.map(\.key), [])
        XCTAssertNil(model.error)
    }

    func testFollowMadeWhileSettingsSaveStays() async throws {
        let (model, storage) = try await followingModel(refusesDelete: false, deleteMs: 1000)
        var next = model.settings
        next.sources = []
        let save = Task { [next] in await model.save(next) }
        try await Task.sleep(for: .milliseconds(100))
        await model.addSource(SourceSpec(key: other))
        await save.value
        XCTAssertEqual(model.settings.sources.map(\.key), [other])
        XCTAssertEqual(storage.load("settings.json", fallback: Settings()).sources.map(\.key), [other])
        XCTAssertNil(model.error)
    }

    func testOnlyTheRefusedChannelStaysWhenSettingsRemovesTwo() async throws {
        let (model, storage) = try await followingModel(refusesDelete: false, refusedKey: other)
        await model.addSource(SourceSpec(key: other))
        var next = model.settings
        next.sources = []
        next.cacheMaxGb += 1
        await model.save(next)
        let saved = storage.load("settings.json", fallback: Settings())
        XCTAssertEqual(model.settings.sources.map(\.key), [other])
        XCTAssertEqual(saved.sources.map(\.key), [other])
        XCTAssertEqual(saved.cacheMaxGb, next.cacheMaxGb - 1)
        XCTAssertEqual(model.error, "no answer")
    }

    /// The account took the unfollow, and the app stopped before it saved its settings.
    func testUnfollowThatWasNotSavedDoesNotComeBackAtTheNextStart() async throws {
        let storage = try AppStorage(suffix: nil)
        let saved = storage.load("settings.json", fallback: Settings())
        addTeardownBlock { try? storage.save(saved, name: "settings.json") }
        // The deletion is in the account under this device's writer, or still in its queue without one.
        for writer in [String(repeating: "e", count: 64), ""] {
            var old = Settings()
            old.configured = true
            old.sources = [SourceSpec(key: followed), SourceSpec(key: other)]
            try storage.save(old, name: "settings.json")
            try hooks.use(script: FakeWorker.unfollowing(
                refusesDelete: false, hasAccount: true, deleted: (key: followed, writer: writer)
            ))
            let model = try await runningModel()
            await model.refresh()
            await waitUntil { self.calls(of: model).contains("accountPut source:\(self.other)") }
            XCTAssertTrue(calls(of: model).contains("accountPut source:\(other)"))
            XCTAssertFalse(calls(of: model).contains("accountPut source:\(followed)"), "The follow came back")
            XCTAssertEqual(model.settings.sources.map(\.key), [other])
            model.onboardingCompleted = false
            WorkerRPCTransport.current?.close()
        }
    }

    private let followed = String(repeating: "b", count: 64)
    private let other = String(repeating: "a", count: 64)

    /// A running model that follows one channel.
    private func followingModel(
        refusesDelete: Bool, hasAccount: Bool = true, refusedKey: String = "", deleteMs: Int = 0, switchesAfter: String = ""
    ) async throws -> (AppModel, AppStorage) {
        try hooks.use(script: FakeWorker.unfollowing(
            refusesDelete: refusesDelete, hasAccount: hasAccount, refusedKey: refusedKey, deleteMs: deleteMs,
            switchesAfter: switchesAfter
        ))
        let model = try await runningModel()
        let storage = try XCTUnwrap(model.storage)
        let saved = storage.load("settings.json", fallback: Settings())
        addTeardownBlock { try? storage.save(saved, name: "settings.json") }
        model.settings.sources = []
        await model.addSource(SourceSpec(key: followed))
        XCTAssertNil(model.error)
        return (model, storage)
    }

    private func calls(of model: AppModel) -> [String] { model.status["calls"] as? [String] ?? [] }

    /// The worker dies while the sync follows a creator. The sync then loads the creators, which starts the node
    /// again, and goes on to the access pass.
    func testAccountSyncThatRestartsTheWorkerGoesOnWithTheNewOne() async throws {
        try hooks.use(script: FakeWorker.dyingInAccountSync)
        let model = try await runningModel()

        await model.pullAccountSync()
        await model.refresh()

        XCTAssertEqual(hooks.created, 2)
        XCTAssertEqual(model.status["passesOpened"] as? Int, 1, "The new worker must get the call")
    }

    func testReturnToActiveRestartsAWorkerThatClosedInTheBackground() async throws {
        let model = try await runningModel()
        model.onboardingCompleted = true
        model.sceneChanged(.background)
        await closeTransport(of: model)
        try await Task.sleep(for: .seconds(1))
        XCTAssertEqual(hooks.created, 1, "Nothing restarts while the app is in the background")

        model.sceneChanged(.active)
        await waitUntil { self.isRunning(model) }

        XCTAssertEqual(hooks.created, 2)
        XCTAssertTrue(isRunning(model))
    }

    func testWorkerThatDiesOnEveryStartStopsAndShowsTheRealError() async throws {
        let model = try await runningModel()
        model.onboardingCompleted = true
        try hooks.use(script: FakeWorker.dying)
        WorkerRPCTransport.current?.close()

        var settled = 0
        for _ in 0..<10 {
            let before = hooks.created
            try await Task.sleep(for: .seconds(2))
            if before > 1 && before == hooks.created && !model.busy { settled = before; break }
        }
        XCTAssertTrue((2...4).contains(settled), "Expected a few tries and then a stop, got \(hooks.created) workers")
        XCTAssertEqual(model.error, "Worker exited with code 7")

        // Screens keep asking for the node; that must not start the tries again.
        model.error = nil
        await model.start()
        XCTAssertEqual(hooks.created, settled)
        XCTAssertEqual(model.error, "Worker exited with code 7")

        // The user coming back to the app is a new chance.
        try hooks.use(script: FakeWorker.healthy)
        model.sceneChanged(.active)
        await waitUntil { self.isRunning(model) }
        XCTAssertTrue(isRunning(model))
    }

    // MARK: Background

    func testExpiredDownloadTimeSuspendsOnceAndActiveResumesOnce() async throws {
        try await checkExpiry { $0.downloads["movie"] = 0 }
    }

    func testExpiredCastTimeSuspendsOnceAndActiveResumesOnce() async throws {
        try await checkExpiry { $0.cast = ["session": ["id": "tv"]] }
    }

    func testWorkerIsSuspendedWhenNoBackgroundTimeIsGranted() async throws {
        let model = try await runningModel()
        hooks.grantsBackgroundTime = false
        model.downloads["movie"] = 0
        model.sceneChanged(.background)
        XCTAssertEqual(isWorkerSuspended(model), true)
    }

    private func checkExpiry(keepAwake: (AppModel) -> Void) async throws {
        let model = try await runningModel()
        keepAwake(model)
        model.sceneChanged(.background)
        XCTAssertEqual(isWorkerSuspended(model), false, "Work that still has background time keeps its worker")
        guard let expire = hooks.expirationHandler else { return XCTFail("The app asked for no background time") }

        expire()
        await waitUntil { !self.hooks.endedWhileSuspended(model).isEmpty }
        XCTAssertEqual(hooks.endedWhileSuspended(model), [true], "The worker must be suspended before the task ends")
        // Work that is still listed must not wake the worker again in the background.
        model.cancelDownload("something else")

        model.sceneChanged(.active)
        await waitUntil { model.status["resumes"] as? Int == 1 }
        XCTAssertEqual(model.status["suspends"] as? Int, 1)
        XCTAssertEqual(model.status["resumes"] as? Int, 1)
    }

    // MARK: Pending calls

    func testPendingCallFailsWhenTheTransportClosesInsideAFrame() async throws {
        let worker = try Worker()
        _ = try await worker.request("init")
        let failed = expectation(description: "the pending call fails")
        Task {
            do { _ = try await worker.request("hang") } catch { failed.fulfill() }
        }
        // The worker answers "hang" with the first bytes of a frame and never sends the rest.
        try await Task.sleep(for: .seconds(1))

        WorkerRPCTransport.current?.close()

        await fulfillment(of: [failed], timeout: 5)
    }

    // MARK: Create and restore

    /// Only "Create channel" says that this device founds the channel of its words.
    func testCreateChannelSendsTheMarkAndDropsTheWordsAfterTheStart() async throws {
        let model = try await onboardingModel(holdsWords: true)
        await model.beginNewChannelOnboarding()
        XCTAssertNotNil(model.onboardingPhrase)

        await model.confirmNewChannelPhraseAndStart()
        await model.refresh()

        XCTAssertEqual(starts(of: model).last, ["found": true, "words": true, "replace": false])
        XCTAssertNil(model.error)
        XCTAssertNil(model.onboardingPhrase)
        XCTAssertTrue(model.onboardingCompleted)
        XCTAssertTrue(UserDefaults.standard.bool(forKey: onboardingKey))
    }

    func testCreateChannelKeepsTheWordsWhenTheEngineDoesNotHoldThem() async throws {
        let model = try await onboardingModel(holdsWords: false)
        await model.beginNewChannelOnboarding()

        await model.confirmNewChannelPhraseAndStart()

        XCTAssertNotNil(model.onboardingPhrase, "The words are the only copy")
        XCTAssertNotNil(model.error)
        XCTAssertFalse(model.onboardingCompleted)
        XCTAssertFalse(UserDefaults.standard.bool(forKey: onboardingKey), "The next launch shows the welcome screen")
    }

    func testRestoreWithARecoveryPhraseFailsWhenTheCanonicalReopenHoldsNoChannel() async throws {
        let model = try await onboardingModel(holdsWords: true, reopenFails: true)
        let restored = await model.linkWithRecoveryPhrase(FakeWorker.phrase)

        XCTAssertFalse(restored, "A reopen that holds no channel is not a restore")
        XCTAssertFalse(model.onboardingCompleted, "The welcome screen stays up for another try")
        XCTAssertFalse(UserDefaults.standard.bool(forKey: onboardingKey), "The next launch shows the welcome screen")
        let saved = try XCTUnwrap(model.storage).load("settings.json", fallback: Settings())
        XCTAssertNotEqual(
            saved.tracker,
            String(repeating: "c", count: 64),
            "settings.json must not name the channel the words resolved but the engine never opened"
        )
    }

    /// A start that runs but resolves no channel is not a restore: nothing is saved and the welcome screen stays.
    func testRestoreWithARecoveryPhraseFailsWhenTheEngineResolvesNoChannel() async throws {
        let model = try await onboardingModel(holdsWords: false)

        let restored = await model.linkWithRecoveryPhrase(FakeWorker.phrase)

        XCTAssertFalse(restored, "A start that resolves no channel is not a restore")
        XCTAssertNotNil(model.pairError, "The welcome screen shows why")
        XCTAssertFalse(model.onboardingCompleted, "The welcome screen stays up for another try")
        XCTAssertFalse(UserDefaults.standard.bool(forKey: onboardingKey), "The next launch shows the welcome screen")
    }

    func testRestoreWithARecoveryPhraseSendsNoMark() async throws {
        let model = try await onboardingModel(holdsWords: true)

        let restored = await model.linkWithRecoveryPhrase(FakeWorker.phrase)
        await model.refresh()

        XCTAssertTrue(restored)
        let withWords = starts(of: model).filter { $0["words"] == true }
        XCTAssertFalse(withWords.isEmpty)
        XCTAssertFalse(withWords.contains { $0["found"] == true })
        XCTAssertTrue(withWords.allSatisfy { $0["replace"] == true }, "The person asked for this account")
        XCTAssertTrue(model.onboardingCompleted)
    }

    // MARK: The account saved on the device

    func testCreateOverAChannelAsksBeforeItMakesNewWords() async throws {
        let model = try await onboardingModel(holdsWords: true, hasChannel: true)

        await model.beginNewChannelOnboarding()
        XCTAssertNil(model.onboardingPhrase)
        XCTAssertNil(model.error)
        XCTAssertTrue(model.onboardingHasChannel)

        await model.beginNewChannelOnboarding(replaceAccount: true)
        XCTAssertNotNil(model.onboardingPhrase)
        await model.confirmNewChannelPhraseAndStart()
        await model.refresh()
        XCTAssertEqual(starts(of: model).last, ["found": true, "words": true, "replace": true])
    }

    func testContinueWithTheSavedChannelSendsNoWords() async throws {
        let model = try await onboardingModel(holdsWords: true, hasChannel: true)
        await model.beginNewChannelOnboarding()

        await model.continueWithSavedChannel()
        await model.refresh()

        XCTAssertTrue(model.onboardingCompleted)
        XCTAssertFalse(model.onboardingHasChannel)
        XCTAssertFalse(starts(of: model).contains { $0["words"] == true || $0["replace"] == true })
    }

    /// v0.5.0 kept the words in settings.json. They leave the file only when the engine holds that account.
    func testOldWordsLeaveTheSettingsOnlyWhenTheEngineHoldsThem() async throws {
        for (account, left) in [("different", FakeWorker.phrase), ("locked", FakeWorker.phrase), ("same", ""), ("kept", "")] {
            let model = try await onboardingModel(holdsWords: true, settingsAccount: account)
            let storage = try XCTUnwrap(model.storage)
            model.settings.mnemonic = FakeWorker.phrase
            try storage.save(model.settings, name: "settings.json")

            await model.start()

            let onDisk = storage.load("settings.json", fallback: Settings()).mnemonic
            XCTAssertTrue(onDisk == left, "\(account): wrong words in the file")
            XCTAssertEqual(model.notice == phraseConflictText, account == "different")
            model.onboardingCompleted = false
            WorkerRPCTransport.current?.close()
        }
    }

    /// The file has the old words but does not read: a save must not be the end of them.
    func testASaveNeverWritesOverWordsThatItCouldNotRead() async throws {
        let good = Data(#"{"mnemonic":"\#(FakeWorker.phrase)"}"#.utf8)
        for (name, bytes, mode) in [("healthy", good, 0o600), ("damaged", good.dropLast(1), 0o600), ("no permission", good, 0o000)] {
            let model = try await onboardingModel(holdsWords: true, settingsAccount: "different")
            let folder = try XCTUnwrap(model.storage).privateFiles
            let file = folder.appendingPathComponent("settings.json")
            let aside = folder.appendingPathComponent("settings.json.old")
            let original = folder.appendingPathComponent(UUID().uuidString)
            let fm = FileManager.default
            if fm.fileExists(atPath: aside.path) { try fm.moveItem(at: aside, to: original) }
            defer {
                if fm.fileExists(atPath: aside.path) { XCTAssertNoThrow(try fm.removeItem(at: aside)) }
                if fm.fileExists(atPath: original.path) { XCTAssertNoThrow(try fm.moveItem(at: original, to: aside)) }
            }
            try bytes.write(to: file)
            try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: file.path)

            await model.save(model.settings)

            XCTAssertEqual(model.error == settingsNotSavedText, name == "no permission", "\(name): what the person reads")
            XCTAssertEqual(FileManager.default.fileExists(atPath: aside.path), name == "damaged", name)
            // As after the first unlock of the phone: the file reads again, and so does the next save.
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
            model.error = nil
            await model.save(model.settings)
            XCTAssertNil(model.error, name)
            let holder = name == "damaged" ? aside : file
            let text = String(decoding: try Data(contentsOf: holder), as: UTF8.self)
            XCTAssertTrue(text.contains(FakeWorker.phrase), "\(name): the words are gone")
            model.onboardingCompleted = false
            WorkerRPCTransport.current?.close()
        }
    }

    func testARefusalReadsAsASentenceWithoutItsCode() {
        for code in ["ACCOUNT_EXISTS", "vault_locked", "IDENTITY_UNREADABLE"] {
            XCTAssertFalse(accountErrorText("\(code): engine text").contains(code))
        }
        XCTAssertEqual(accountErrorText("No network"), "No network")
    }

    // MARK: Helpers

    /// A running model that has no account yet; the test's settings are removed when it ends.
    private func onboardingModel(
        holdsWords: Bool, hasChannel: Bool = false, settingsAccount: String = "", reopenFails: Bool = false
    ) async throws -> AppModel {
        try hooks.use(script: FakeWorker.onboarding(
            holdsWords: holdsWords, hasChannel: hasChannel, settingsAccount: settingsAccount, reopenFails: reopenFails
        ))
        let model = try await runningModel()
        let storage = try XCTUnwrap(model.storage)
        let saved = storage.load("settings.json", fallback: Settings())
        addTeardownBlock { try? storage.save(saved, name: "settings.json") }
        // The simulator may hold the settings of an earlier run; the launch then marks the welcome step as done.
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        return model
    }

    private func starts(of model: AppModel) -> [[String: Bool]] {
        model.status["starts"] as? [[String: Bool]] ?? []
    }

    private func runningModel() async throws -> AppModel {
        let createdBefore = hooks.created
        let model = AppModel()
        self.model = model
        hooks.model = model
        await waitUntil { !model.busy }
        model.onboardingCompleted = false
        await model.start()
        XCTAssertTrue(isRunning(model))
        XCTAssertEqual(hooks.created, createdBefore + 1)
        return model
    }

    private func closeTransport(of model: AppModel) async {
        guard let transport = WorkerRPCTransport.current else { return XCTFail("No transport") }
        if let worklet = Mirror(reflecting: transport).descendant("worklet") as? Worklet {
            hooks.watchExit(of: worklet)
        } else {
            XCTFail("No worklet")
        }
        transport.close()
        await waitUntil { model.error != nil }
    }

    private func isRunning(_ model: AppModel) -> Bool { !model.busy && model.loopback != nil }

    private func waitUntil(_ timeout: TimeInterval = 15, _ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }
}

@MainActor
private func isWorkerSuspended(_ model: AppModel) -> Bool? {
    guard let worker = Mirror(reflecting: model).descendant("worker") as? Worker else { return nil }
    return Mirror(reflecting: worker).descendant("suspended") as? Bool
}

/// Replaces three system calls: the lookup of `worker.bundle`, which each `Worker` makes once, and the
/// start and end of the app's background time. Every other caller gets the original: Bare Kit takes
/// background time of its own, on its own threads.
@MainActor
final class RuntimeHooks {
    private(set) var created = 0
    private(set) var oldWorkletExitedAtCreation: [Bool] = []
    private(set) var expirationHandler: (() -> Void)?
    var grantsBackgroundTime = true
    weak var model: AppModel?
    private var ended: [Bool] = []
    private var oldWorkletExited: Bool?
    private var restore: [() -> Void] = []
    private let bundle: URL
    private nonisolated static let taskID: UInt = 987_654

    init(script: String) throws {
        bundle = FileManager.default.temporaryDirectory.appendingPathComponent("fake-worker-\(UUID().uuidString)")
        try use(script: script)

        typealias Lookup = @convention(c) (Bundle, Selector, NSString?, NSString?) -> NSURL?
        try replace(Bundle.self, "URLForResource:withExtension:") { original, selector in
            let block: @convention(block) (Bundle, NSString?, NSString?) -> NSURL? = { [unowned self] target, name, ext in
                guard name == "worker" else {
                    return unsafeBitCast(original, to: Lookup.self)(target, selector, name, ext)
                }
                return MainActor.assumeIsolated {
                    self.created += 1
                    if let exited = self.oldWorkletExited { self.oldWorkletExitedAtCreation.append(exited) }
                    return self.bundle as NSURL
                }
            }
            return block
        }

        typealias Handler = @convention(block) () -> Void
        typealias Begin = @convention(c) (UIApplication, Selector, NSString?, Handler?) -> UInt
        try replace(UIApplication.self, "beginBackgroundTaskWithName:expirationHandler:") { original, selector in
            let block: @convention(block) (UIApplication, NSString?, Handler?) -> UInt = { [unowned self] app, name, handler in
                guard name == "PearTubeTransfer" else {
                    return unsafeBitCast(original, to: Begin.self)(app, selector, name, handler)
                }
                return MainActor.assumeIsolated {
                    guard self.grantsBackgroundTime else { return UInt(UIBackgroundTaskIdentifier.invalid.rawValue) }
                    self.expirationHandler = handler
                    return Self.taskID
                }
            }
            return block
        }

        typealias End = @convention(c) (UIApplication, Selector, UInt) -> Void
        try replace(UIApplication.self, "endBackgroundTask:") { original, selector in
            let block: @convention(block) (UIApplication, UInt) -> Void = { [unowned self] app, id in
                guard id == Self.taskID else { return unsafeBitCast(original, to: End.self)(app, selector, id) }
                MainActor.assumeIsolated {
                    self.ended.append(self.model.flatMap(isWorkerSuspended) ?? false)
                }
            }
            return block
        }
    }

    func use(script: String) throws { try FakeWorker.bundle(script).write(to: bundle) }

    /// For each background task the app ended, whether the worker was suspended by then.
    func endedWhileSuspended(_: AppModel) -> [Bool] { ended }

    func watchExit(of worklet: Worklet) {
        oldWorkletExited = false
        Task {
            await worklet.wait()
            self.oldWorkletExited = true
        }
    }

    func remove() {
        restore.forEach { $0() }
        restore = []
        try? FileManager.default.removeItem(at: bundle)
    }

    private func replace(_ type: AnyClass, _ name: String, _ block: (IMP, Selector) -> Any) throws {
        let selector = NSSelectorFromString(name)
        let method = try XCTUnwrap(class_getInstanceMethod(type, selector), "No method \(name)")
        let original = method_getImplementation(method)
        method_setImplementation(method, imp_implementationWithBlock(block(original, selector)))
        restore.append { method_setImplementation(method, original) }
    }
}

/// Scripts that speak just enough of the worker protocol: bare-stow frames around bare-rpc frames.
enum FakeWorker {
    static let dying = "Bare.exit(7)"

    /// Each start asks for a sync plan. Here only a second question to the same worker gets one with work in it,
    /// and that work ends the worker.
    static let dyingInAccountSync = healthy.replacingOccurrences(of: "const busyPlan = 0", with: "const busyPlan = 2")

    static let phrase = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above"

    /// A worker that makes a phrase and records each start. `holdsWords`: it opens the channel of the words.
    /// `hasChannel`: it makes no words over the account on the device unless the app says so.
    static func onboarding(holdsWords: Bool, hasChannel: Bool, settingsAccount: String, reopenFails: Bool) -> String {
        healthy
            .replacingOccurrences(of: "const results = {", with: """
            const wordsChannel = 'c'.repeat(64)
            let channel = ''
            const starts = []
            const results = {
              generateRecoveryPhrase: ({ replaceAccount }) => {
                if (\(hasChannel) && !replaceAccount) throw new Error('ACCOUNT_EXISTS: this device has an account')
                return { mnemonic: '\(phrase)', channelKey: wordsChannel }
              },
              normalizeSettings: ({ settings }) => settings,
              start: ({ settings, masterSeed, replaceAccount }) => {
                starts.push({ found: settings.found === true, words: Boolean(masterSeed), replace: replaceAccount === true })
                if (masterSeed && \(holdsWords)) channel = wordsChannel
                if (\(reopenFails) && settings.tracker === wordsChannel) channel = ''
                return { channel, settingsAccount: '\(settingsAccount)' }
              },
            """)
            .replacingOccurrences(
                of: "status: () => ({", with: "status: () => ({ channel, starts, settingsAccount: '\(settingsAccount)',"
            )
    }

    /// A worker that records, in order, the calls of a follow or an unfollow. It refuses the deletion of `refusedKey`,
    /// answers each deletion after `deleteMs`, and goes from account A to B after the first call named `switchesAfter`.
    /// `deleted`: a follow that its account holds as deleted by `writer`; this device's own account writer is "eee…".
    static func unfollowing(
        refusesDelete: Bool, hasAccount: Bool, refusedKey: String = "", deleteMs: Int = 0, switchesAfter: String = "",
        deleted: (key: String, writer: String)? = nil
    ) -> String {
        let account = deleted.map {
            "{ devices: { [device]: { accountWriterKey: 'e'.repeat(64) } }, "
                + "tombstones: { 'source:\($0.key)': { rev: 2, ts: 1, writer: '\($0.writer)' } } }"
        } ?? "{}"
        return healthy
            .replacingOccurrences(of: "const results = {", with: """
            const calls = []
            const device = 'd'.repeat(64)
            let seal = 'A'
            const owners = []
            const results = {
              accountDelete: ({ key, owner }) => {
                calls.push('accountDelete ' + key)
                owners.push(owner || '')
                if (\(refusesDelete) || key === 'source:\(refusedKey)') throw new Error('no answer')
                if ('\(switchesAfter)' === 'accountDelete') seal = 'B'
                return { key, deleted: true, queued: false }
              },
              removeSource: ({ key }) => {
                calls.push('removeSource ' + key)
                if ('\(switchesAfter)' === 'removeSource') seal = 'B'
                return {}
              },
              accountPut: ({ key }) => { calls.push('accountPut ' + key); return {} },
              accountState: () => (\(account)),
              vaultStatus: () => ({ configured: \(deleted != nil), locked: false, sealPublicKey: seal }),
              identity: () => ({ mnemonicSet: \(hasAccount) }),
            """)
            .replacingOccurrences(of: "status: () => ({", with: "status: () => ({ calls, owners, writer: device,")
            .replacingOccurrences(of: "if (method !== 'external.play') return answer()", with: """
            if (method === 'accountDelete') return setTimeout(answer, \(deleteMs))
                  if (method !== 'external.play') return answer()
            """)
    }

    /// A worker with these library rows. It answers a play request with the library row of that id if the id is in
    /// `reachable`, and with an error otherwise: the first request after 300 ms, each later one after 1 s.
    static func library(_ rows: [[String: Any]], reachable: [String]) throws -> String {
        func json(_ value: Any) throws -> String {
            String(decoding: try JSONSerialization.data(withJSONObject: value), as: UTF8.self)
        }
        return healthy
            .replacingOccurrences(of: "const library = []", with: "const library = \(try json(rows))")
            .replacingOccurrences(of: "const reachable = []", with: "const reachable = \(try json(reachable))")
    }

    static let healthy = #"""
    const { IPC } = Bare
    const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b }
    const uint = (n) => Buffer.from(n <= 0xfc ? [n] : [0xfd, n & 0xff, n >> 8])
    const sized = (b) => Buffer.concat([uint(b.byteLength), b])
    const send = (tag, b) => IPC.write(Buffer.concat([u32(b.byteLength + 1), Buffer.from([tag]), b]))
    const framer = (onframe) => {
      let pending = Buffer.alloc(0)
      return (data) => {
        pending = Buffer.concat([pending, data])
        while (pending.byteLength >= 4) {
          const end = 4 + pending.readUInt32LE(0)
          if (pending.byteLength < end) return
          const frame = pending.subarray(4, end)
          pending = pending.subarray(end)
          onframe(frame)
        }
      }
    }
    let suspends = 0
    let resumes = 0
    let sourcesAdded = 0
    let passesOpened = 0
    let plansAsked = 0
    const busyPlan = 0
    const plan = {
      discoverCreators: { follow: [{ source: 'youtube', id: 'c', url: 'https://example.com/c', name: 'C' }] },
      accessKeys: { add: [{ channel: 'ab', epoch: 1, key: 'cd', passUri: 'peartube://pass' }] }
    }
    Bare.on('suspend', () => suspends++)
    Bare.on('resume', () => resumes++)
    const library = []
    const reachable = []
    let playRequestCount = 0
    let playAnswerCount = 0
    const playRequests = [] // the first three
    const results = {
      search: () => library,
      'external.play': ({ id }) => {
        if (++playRequestCount <= 3) playRequests.push(id)
        if (!reachable.includes(id)) throw new Error('No streams found')
        return { mode: 'peartube', source: 'library', entry: library.find((row) => row.id === id), streamUrl: '' }
      },
      addSource: () => { sourcesAdded++; return {} },
      openUri: () => { passesOpened++; return { entry: library[0] } },
      accountMergePlan: () => (++plansAsked === busyPlan ? plan : {}),
      'discover.creators.add': () => { Bare.exit(3); return {} },
      status: () => ({ suspends, resumes, sourcesAdded, passesOpened, playRequestCount, playAnswerCount, playRequests })
    }
    const onrequest = framer((frame) => {
      let at = 0
      const next = () => {
        const n = frame[at++]
        if (n === 0xfd) { at += 2; return frame.readUInt16LE(at - 2) }
        if (n === 0xfe) { at += 4; return frame.readUInt32LE(at - 4) }
        return n
      }
      const [type, id, command] = [next(), next(), next()]
      if (type !== 1 || id === 0 || command !== 4) return
      next() // stream flags
      next() // payload size
      const size = next()
      const method = frame.subarray(at, at + size).toString()
      at += size
      const paramsSize = next()
      const params = JSON.parse(frame.subarray(at, at + paramsSize).toString())
      if (method === 'hang') return send(1, Buffer.concat([u32(100), Buffer.from([2])]))
      let reply
      try {
        const json = Buffer.from(JSON.stringify(results[method] ? results[method](params) : {}))
        reply = [Buffer.from([0, 0]), sized(sized(json))]
      } catch (err) {
        reply = [Buffer.from([1, 0]), sized(Buffer.from(err.message)), sized(Buffer.from('ERR')), Buffer.from([0])]
      }
      const body = Buffer.concat([uint(2), uint(id), ...reply])
      const answer = () => send(1, Buffer.concat([u32(body.byteLength), body]))
      if (method !== 'external.play') return answer()
      setTimeout(() => { playAnswerCount++; answer() }, playRequestCount === 1 ? 300 : 1000)
    })
    IPC.on('data', framer((frame) => {
      if (frame[0] === 1) return onrequest(frame.subarray(1))
      // A real worker needs a moment to close its storage, so the exit comes late here too.
      if (JSON.parse(frame.subarray(1).toString()).type === 'terminate') setTimeout(() => Bare.exit(0), 400)
    }))
    send(0, Buffer.from(JSON.stringify({ type: 'ready' })))
    """#

    /// The bare-bundle format: the header size, the JSON header, then the files.
    static func bundle(_ script: String) -> Data {
        let source = Data(script.utf8)
        let header = """

        {"version":0,"id":null,"main":"/worker.js","imports":{},"resolutions":{},"addons":[],"assets":[],\
        "files":{"/worker.js":{"offset":0,"length":\(source.count),"mode":420}}}

        """
        return Data("\(header.utf8.count)\(header)".utf8) + source
    }
}
