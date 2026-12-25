import LocalAuthentication
import SwiftUI
import XCTest
#if canImport(PearTube)
@testable import PearTube
#endif

@MainActor
final class RecoveryWordsTests: XCTestCase {
    /// The public BIP39 test vector, never a real account.
    private let words = Array(repeating: "abandon", count: 11) + ["about"]
    private var window: UIWindow?
    private var fetches = 0
    private var ownerChecks = 0

    override func tearDown() async throws {
        window?.isHidden = true
        window = nil
    }

    // MARK: States and texts

    func testEachStateHasItsText() {
        XCTAssertEqual(
            state("needed")?.text,
            "This device still holds the 12 recovery words for your account. Write them on paper. Also link a second device: the words alone do not bring back your history."
        )
        XCTAssertEqual(
            state("confirmed")?.text,
            "You confirmed your copy of the 12 recovery words, so PearTube does not show them any more."
        )
        XCTAssertEqual(
            state("unknown")?.text,
            "PearTube cannot show your 12 recovery words on this device, and it cannot make them again. If you wrote words down, keep them, but do not rely on them alone. Link a second device now: the words alone do not bring back your history."
        )
        XCTAssertEqual(state("later")?.text, "PearTube cannot check now if this device has your 12 recovery words.")
        XCTAssertEqual(
            state("unknown", locked: true)?.text,
            "Your vault is locked, so PearTube cannot check now if this device has your 12 recovery words. Unlock it first."
        )
        XCTAssertEqual(state("needed", locked: true)?.text, "Unlock your vault first to see your 12 words.")
    }

    func testMissingOrNewBackupValueNeverMeansGone() {
        XCTAssertEqual(state("unknown"), .gone)
        XCTAssertEqual(state("later"), .notChecked)
        XCTAssertEqual(state("later", locked: true), .notCheckedLocked)
        XCTAssertEqual(RecoveryWordsState(identity: ["channel": "a"], vaultLocked: false), .notChecked)
    }

    func testNoStateBeforeTheIdentityIsLoaded() {
        XCTAssertNil(RecoveryWordsState(identity: [:], vaultLocked: false))
    }

    func testALockedVaultCannotShowOrDenyTheWords() {
        XCTAssertEqual(state("needed", locked: false), .needed)
        XCTAssertEqual(state("needed", locked: true), .locked)
        XCTAssertEqual(state("confirmed", locked: true), .confirmed)
        // A vault from 0.5.0 can hold the words inside, so the engine cannot know before it is open.
        XCTAssertEqual(state("unknown", locked: true), .notCheckedLocked)
    }

    // MARK: Owner check

    func testWordsAreFetchedOnlyAfterTheOwnerCheckPassed() async {
        let owner = Gate<DeviceOwnerCheck>()
        let reveal = makeReveal(checkOwner: { _ in await owner.value() })
        let show = Task { await reveal.show() }
        await waitUntil { owner.isWaiting }
        XCTAssertEqual(fetches, 0)
        owner.open(.passed)
        await show.value
        XCTAssertEqual(fetches, 1)
        XCTAssertEqual(reveal.step, .shown(words))
    }

    func testCancelFetchesNothingAndShowsNoMessage() async {
        let reveal = makeReveal(checkOwner: { _ in .cancelled })
        await reveal.show()
        XCTAssertEqual(fetches, 0)
        XCTAssertEqual(reveal.step, .idle)
        XCTAssertNil(reveal.message)
    }

    func testFailedCheckFetchesNothingAndShowsAMessage() async {
        let reveal = makeReveal(checkOwner: { _ in .failed })
        await reveal.show()
        XCTAssertEqual(fetches, 0)
        XCTAssertEqual(reveal.step, .idle)
        XCTAssertNotNil(reveal.message)
    }

    /// With this policy iOS asks for the passcode when biometrics cannot be used.
    func testTheOwnerCheckAllowsThePasscode() async {
        let context = FakeContext(error: nil)
        let result = await DeviceOwnerCheck.run(context: context)
        XCTAssertEqual(context.policies, [.deviceOwnerAuthentication])
        XCTAssertEqual(context.reuseDurations, [0])
        XCTAssertEqual(result, .passed)
    }

    func testEachShowAsksWithANewContext() async {
        var contexts: [LAContext] = []
        let reveal = makeReveal(checkOwner: { contexts.append($0); return .passed })
        await reveal.show()
        reveal.drop()
        await reveal.show()
        XCTAssertEqual(contexts.count, 2)
        XCTAssertFalse(contexts.first === contexts.last)
        XCTAssertEqual(contexts.map(\.touchIDAuthenticationAllowableReuseDuration), [0, 0])
    }

    func testUnusableBiometricsNeverPass() async {
        for code in [LAError.biometryNotAvailable, .biometryNotEnrolled, .biometryLockout] {
            let result = await DeviceOwnerCheck.run(context: FakeContext(error: LAError(code)))
            XCTAssertEqual(result, .failed, "\(code.rawValue)")
        }
    }

    func testNoOwnerCheckErrorFetchesTheWords() async {
        let codes = [
            LAError.userCancel, .authenticationFailed, .systemCancel, .appCancel, .notInteractive,
            .biometryNotAvailable, .biometryNotEnrolled, .biometryLockout
        ]
        for error in codes.map({ LAError($0) as Error }) + [WorkerError(message: "other")] {
            let reveal = makeReveal(checkOwner: { _ in await DeviceOwnerCheck.run(context: FakeContext(error: error)) })
            await reveal.show()
            XCTAssertEqual(fetches, 0, "\(error)")
            XCTAssertEqual(reveal.step, .idle, "\(error)")
        }
    }

    func testADeviceWithoutAScreenLockNeverShowsTheWords() async {
        let reveal = makeReveal(checkOwner: { _ in
            await DeviceOwnerCheck.run(context: FakeContext(error: LAError(.passcodeNotSet)))
        })
        await reveal.show()
        XCTAssertEqual(fetches, 0)
        XCTAssertEqual(reveal.step, .idle)
        XCTAssertEqual(reveal.message, "Set a screen lock on this device to see your 12 words.")
    }

    /// Face ID makes the app inactive, and the check can pass before the app is active again.
    func testTheOwnerPromptDoesNotCancelItselfAndTheFetchWaitsForTheActiveApp() async {
        let owner = Gate<DeviceOwnerCheck>()
        let reveal = makeReveal(checkOwner: { _ in await owner.value() })
        let show = Task { await reveal.show() }
        await waitUntil { owner.isWaiting }
        reveal.appResignedActive()
        owner.open(.passed)
        await show.value
        XCTAssertEqual(fetches, 0)
        await reveal.appBecameActive()
        XCTAssertEqual(reveal.step, .shown(words))
    }

    func testLeavingTheAppAfterTheCheckNeedsANewCheck() async {
        let reveal = makeReveal()
        reveal.appResignedActive()
        await reveal.show()
        reveal.appEnteredBackground()
        await reveal.appBecameActive()
        XCTAssertEqual(fetches, 0)
        XCTAssertEqual(reveal.step, .idle)
    }

    // MARK: Dropping the words

    func testHiddenWordsNeedANewOwnerCheck() async {
        let reveal = makeReveal()
        await reveal.show()
        reveal.drop()
        XCTAssertEqual(reveal.step, .idle)
        await reveal.show()
        XCTAssertEqual(ownerChecks, 2)
    }

    func testDropDuringTheOwnerCheckFetchesNothing() async {
        let owner = Gate<DeviceOwnerCheck>()
        let reveal = makeReveal(checkOwner: { _ in await owner.value() })
        let show = Task { await reveal.show() }
        await waitUntil { owner.isWaiting }
        reveal.drop()
        owner.open(.passed)
        await show.value
        XCTAssertEqual(fetches, 0)
        XCTAssertEqual(reveal.step, .idle)
    }

    func testLateAnswerIsDiscarded() async {
        for leave in [{ $0.drop() }, { $0.appResignedActive() }] as [(RecoveryWordsReveal) -> Void] {
            let answer = Gate<[String]>()
            let reveal = RecoveryWordsReveal(checkOwner: { _ in .passed }, fetch: { await answer.value() })
            let show = Task { await reveal.show() }
            await waitUntil { answer.isWaiting }
            leave(reveal)
            answer.open(words)
            await show.value
            XCTAssertEqual(reveal.step, .idle)
        }
    }

    func testFetchErrorShowsNoErrorDetail() async {
        let reveal = RecoveryWordsReveal(checkOwner: { _ in .passed }, fetch: { [words] in
            throw WorkerError(message: words.joined(separator: " "))
        })
        await reveal.show()
        XCTAssertEqual(reveal.step, .idle)
        XCTAssertEqual(reveal.message, "Could not read the words. Try again.")
    }

    // MARK: The view on the screen

    func testInactiveAppDropsTheWordsOnTheScreen() async {
        let reveal = await shownOnScreen()
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
        XCTAssertEqual(reveal.step, .idle)
    }

    func testDroppedWordsAreNotKept() async {
        let reveal = await shownOnScreen()
        XCTAssertTrue(contents(of: reveal).contains("abandon"))
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
        XCTAssertFalse(contents(of: reveal).contains("abandon"))
    }

    /// Looks in the same turn as the notification: the word grid is off the screen or its cover is up.
    func testInactiveAppLeavesNoWordsOnTheScreenAtOnce() async throws {
        _ = await shownOnScreen()
        let window = try XCTUnwrap(window)
        XCTAssertEqual(coverView(in: window)?.isHidden, true)
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
        XCTAssertNotEqual(coverView(in: window)?.isHidden, true)
        await waitUntil { self.coverView(in: window) == nil }
        XCTAssertNil(coverView(in: window), "The word grid is still on the screen")
    }

    func testTheCoverHidesWhatIsUnderItAtOnce() async throws {
        host(AnyView(Text("abandon").font(.largeTitle).frame(width: 300, height: 200).overlay(RecoveryWordsCover())))
        try await Task.sleep(for: .milliseconds(300))
        let window = try XCTUnwrap(window)
        let cover = try XCTUnwrap(coverView(in: window))
        let area = cover.convert(cover.bounds, to: window)
        XCTAssertEqual(area.size, CGSize(width: 300, height: 200))
        XCTAssertGreaterThan(Set(try pixels(window, area)).count, 1)
        NotificationCenter.default.post(name: UIApplication.willResignActiveNotification, object: UIApplication.shared)
        XCTAssertEqual(Set(try pixels(window, area)).count, 1)
    }

    func testVaultLockDropsTheWordsOnTheScreen() async {
        let reveal = await shownOnScreen()
        host(reveal, vaultLocked: true)
        await waitUntil { reveal.step == .idle }
        XCTAssertEqual(reveal.step, .idle)
    }

    func testAccountChangeDropsTheWordsOnTheScreen() async {
        let reveal = await shownOnScreen()
        host(reveal, channel: "b")
        await waitUntil { reveal.step == .idle }
        XCTAssertEqual(reveal.step, .idle)
    }

    func testClosedScreenDropsTheWords() async {
        let reveal = await shownOnScreen()
        (window?.rootViewController as? UIHostingController<AnyView>)?.rootView = AnyView(EmptyView())
        await waitUntil { reveal.step == .idle }
        XCTAssertEqual(reveal.step, .idle)
    }

    // MARK: The worker

    /// The screen asks for the words, saves them nowhere and never calls `confirmRecoveryWords`.
    func testTheWorkerIsAskedForTheWordsAndNeverToEraseThem() async throws {
        try await withRunningModel { model in
            let reveal = RecoveryWordsReveal(checkOwner: { _ in .passed }, fetch: { try await model.recoveryWords() })
            host(reveal, identity: model.identity)
            _ = try await recordedCalls()
            await reveal.show()
            XCTAssertEqual(reveal.step, .shown(words))
            XCTAssertEqual(savedPlacesWithTheWords(), [])
            reveal.drop()
            window?.rootViewController = nil
            let calls = try await recordedCalls()
            XCTAssertEqual(calls.filter { !Self.readCalls.contains($0) }, ["recoveryWords"])
        }
    }

    func testARefusedOwnerCheckLeavesTheWordsAsTheyAre() async throws {
        try await withRunningModel { model in
            for code in [LAError.passcodeNotSet, .userCancel, .authenticationFailed] {
                window = nil
                let reveal = RecoveryWordsReveal(
                    checkOwner: { _ in await DeviceOwnerCheck.run(context: FakeContext(error: LAError(code))) },
                    fetch: { try await model.recoveryWords() }
                )
                host(reveal, identity: model.identity)
                try await Task.sleep(for: .milliseconds(300))
                let window = try XCTUnwrap(window)
                let before = try pixels(window, window.bounds)
                _ = try await recordedCalls()
                await reveal.show()
                try await Task.sleep(for: .milliseconds(500))
                await model.refresh()
                let calls = try await recordedCalls()
                XCTAssertTrue(calls.contains("identity"), "\(code.rawValue)")
                XCTAssertEqual(calls.filter { !Self.readCalls.contains($0) }, [], "\(code.rawValue)")
                XCTAssertEqual(RecoveryWordsState(identity: model.identity, vaultLocked: false), .needed)
                XCTAssertEqual(reveal.step, .idle)
                // The button ends the section, and a message comes below it.
                let end = try XCTUnwrap(before.lastIndex { $0 != before.last }, "Nothing was drawn")
                let after = try pixels(window, window.bounds)
                XCTAssertTrue(before[...end] == after[...end], "The button changed: \(code.rawValue)")
            }
        }
    }

    /// The calls that the app makes by itself while it runs. They only read.
    private static let readCalls: Set = ["status", "identity", "search", "vaultStatus", "accountSyncStatus"]

    /// Every call the worker got since the last question.
    private func recordedCalls() async throws -> [String] {
        let transport = try XCTUnwrap(WorkerRPCTransport.current)
        let answer = try await transport.controlCall("recordedCalls")
        return try XCTUnwrap(answer as? [String]).filter { $0 != "recordedCalls" }
    }

    /// Runs the real model on a worker that records each call and holds the words until it is told to erase them.
    private func withRunningModel(_ body: (AppModel) async throws -> Void) async throws {
        let onboardingKey = "peartube.onboarding.completed"
        let savedOnboarding = UserDefaults.standard.object(forKey: onboardingKey)
        UserDefaults.standard.removeObject(forKey: onboardingKey)
        let script = FakeWorker.healthy.replacingOccurrences(of: "const results = {", with: """
        const calls = []
        let wordsBackup = 'needed'
        const results = {
          recordedCalls: () => calls.splice(0),
          identity: () => ({ channel: 'a', wordsBackup }),
          recoveryWords: () => ({ mnemonic: '\(words.joined(separator: " "))', channelKey: 'a', accountKey: 'b' }),
          confirmRecoveryWords: () => { wordsBackup = 'confirmed'; return { wordsBackup } },
        """).replacingOccurrences(of: "if (method === 'hang')", with: "calls.push(method)\nif (method === 'hang')")
        let hooks = try RuntimeHooks(script: script)
        let model = AppModel()
        hooks.model = model
        defer {
            model.onboardingCompleted = false
            WorkerRPCTransport.current?.close()
            hooks.remove()
            UserDefaults.standard.set(savedOnboarding, forKey: onboardingKey)
        }
        await waitUntil { !model.busy }
        model.onboardingCompleted = false
        await model.start()
        await model.refresh()
        try await body(model)
    }

    // MARK: Helpers

    private func state(_ backup: String, locked: Bool = false) -> RecoveryWordsState? {
        RecoveryWordsState(identity: ["channel": "a", "wordsBackup": backup], vaultLocked: locked)
    }

    private func contents(of reveal: RecoveryWordsReveal) -> String {
        var text = ""
        dump(reveal, to: &text)
        return text
    }

    private func coverView(in view: UIView) -> UIView? {
        if view is RecoveryWordsCoverView { return view }
        return view.subviews.lazy.compactMap { self.coverView(in: $0) }.first
    }

    /// Draws the layers as they are now, without giving SwiftUI a chance to update them.
    private func pixels(_ window: UIWindow, _ area: CGRect) throws -> [UInt32] {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let inner = area.insetBy(dx: 2, dy: 2).integral
        let image = UIGraphicsImageRenderer(bounds: inner, format: format).image { window.layer.render(in: $0.cgContext) }
        let picture = try XCTUnwrap(image.cgImage)
        var pixels = [UInt32](repeating: 0, count: picture.width * picture.height)
        let canvas = try XCTUnwrap(CGContext(
            data: &pixels, width: picture.width, height: picture.height, bitsPerComponent: 8,
            bytesPerRow: picture.width * 4, space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        canvas.draw(picture, in: CGRect(x: 0, y: 0, width: picture.width, height: picture.height))
        return pixels
    }

    /// Settings, and files of the app outside its temporary folder, where the fake worker itself lives.
    private func savedPlacesWithTheWords() -> [String] {
        let phrase = words.joined(separator: " ")
        var places = UserDefaults.standard.dictionaryRepresentation()
            .filter { "\($0.value)".contains("abandon") }.map(\.key)
        for folder in ["Documents", "Library"] {
            let root = URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(folder)
            let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil)
            while let file = files?.nextObject() as? URL {
                guard let data = try? Data(contentsOf: file, options: .mappedIfSafe) else { continue }
                if data.range(of: Data(phrase.utf8)) != nil { places.append(file.lastPathComponent) }
            }
        }
        return places
    }

    private func makeReveal(
        checkOwner: @escaping (LAContext) async -> DeviceOwnerCheck = { _ in .passed }
    ) -> RecoveryWordsReveal {
        RecoveryWordsReveal(
            checkOwner: { self.ownerChecks += 1; return await checkOwner($0) },
            fetch: { self.fetches += 1; return self.words }
        )
    }

    private func shownOnScreen() async -> RecoveryWordsReveal {
        let reveal = makeReveal()
        host(reveal)
        // The view listens and compares only once it is on the screen.
        try? await Task.sleep(for: .milliseconds(300))
        await reveal.show()
        XCTAssertEqual(reveal.step, .shown(words))
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(reveal.step, .shown(words))
        return reveal
    }

    private func host(_ reveal: RecoveryWordsReveal, channel: String = "a", vaultLocked: Bool = false) {
        host(reveal, identity: ["channel": channel, "wordsBackup": "needed"], vaultLocked: vaultLocked)
    }

    private func host(_ reveal: RecoveryWordsReveal, identity: [String: Any], vaultLocked: Bool = false) {
        host(AnyView(
            RecoveryWordsSection(identity: identity, vaultLocked: vaultLocked, reveal: reveal)
                .frame(maxHeight: .infinity, alignment: .top)
        ))
    }

    private func host(_ view: AnyView) {
        if let controller = window?.rootViewController as? UIHostingController<AnyView> {
            controller.rootView = view
            return
        }
        guard let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first else {
            return XCTFail("No window scene")
        }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIHostingController(rootView: view)
        window.isHidden = false
        self.window = window
    }

    private func waitUntil(_ timeout: TimeInterval = 15, _ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition() && Date() < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }
}

/// Answers the owner check without a prompt and notes the policy it was asked for.
private final class FakeContext: LAContext {
    private let error: Error?
    private(set) var policies: [LAPolicy] = []
    private(set) var reuseDurations: [TimeInterval] = []

    init(error: Error?) {
        self.error = error
        super.init()
    }

    override func evaluatePolicy(_ policy: LAPolicy, localizedReason: String, reply: @escaping (Bool, Error?) -> Void) {
        policies.append(policy)
        reuseDurations.append(touchIDAuthenticationAllowableReuseDuration)
        reply(error == nil, error)
    }
}

/// Holds one answer back until the test opens it.
@MainActor
private final class Gate<Value: Sendable> {
    private var continuation: CheckedContinuation<Value, Never>?
    var isWaiting: Bool { continuation != nil }

    func value() async -> Value {
        await withCheckedContinuation { continuation = $0 }
    }

    func open(_ value: Value) {
        continuation?.resume(returning: value)
        continuation = nil
    }
}
