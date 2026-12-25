import LocalAuthentication
import SwiftUI

/// What this device can say about the 12 recovery words of the open account.
enum RecoveryWordsState: Equatable {
    case needed
    case locked
    case confirmed
    case gone
    case notChecked
    case notCheckedLocked

    /// `nil` while the identity is not loaded yet.
    init?(identity: [String: Any], vaultLocked: Bool) {
        guard !identity.isEmpty else { return nil }
        switch identity.string("wordsBackup") {
        case "needed": self = vaultLocked ? .locked : .needed
        case "confirmed": self = .confirmed
        // Only an open vault can prove that the words are gone: a vault from 0.5.0 can hold them inside.
        case "unknown" where !vaultLocked: self = .gone
        default: self = vaultLocked ? .notCheckedLocked : .notChecked
        }
    }

    var text: String {
        switch self {
        case .needed:
            return "This device still holds the 12 recovery words for your account. Write them on paper. Also link a second device: the words alone do not bring back your history."
        case .locked:
            return "Unlock your vault first to see your 12 words."
        case .confirmed:
            return "You confirmed your copy of the 12 recovery words, so PearTube does not show them any more."
        case .gone:
            return "PearTube cannot show your 12 recovery words on this device, and it cannot make them again. If you wrote words down, keep them, but do not rely on them alone. Link a second device now: the words alone do not bring back your history."
        case .notChecked:
            return "PearTube cannot check now if this device has your 12 recovery words."
        case .notCheckedLocked:
            return "Your vault is locked, so PearTube cannot check now if this device has your 12 recovery words. Unlock it first."
        }
    }
}

enum DeviceOwnerCheck: Equatable {
    case passed
    case cancelled
    case noScreenLock
    case failed

    /// Asks for Face ID, Touch ID or the device passcode.
    /// This policy asks for the passcode when biometrics are missing, not set up or locked out.
    static func run(context: LAContext) async -> DeviceOwnerCheck {
        do {
            let passed = try await context.evaluatePolicy(
                .deviceOwnerAuthentication,
                localizedReason: "Show your 12 recovery words"
            )
            return passed ? .passed : .failed
        } catch {
            return DeviceOwnerCheck(error: error)
        }
    }

    init(error: Error) {
        switch (error as? LAError)?.code {
        case .passcodeNotSet: self = .noScreenLock
        case .userCancel: self = .cancelled
        default: self = .failed
        }
    }
}

/// Holds the words only while they are on the screen.
@MainActor
final class RecoveryWordsReveal: ObservableObject {
    enum Step: Equatable {
        case idle
        case checkingOwner
        /// The owner check passed, but its prompt still keeps the app inactive.
        case ownerPassed
        case fetching
        case shown([String])
    }

    @Published private(set) var step = Step.idle
    @Published private(set) var message: String?
    private let checkOwner: (LAContext) async -> DeviceOwnerCheck
    private let fetch: () async throws -> [String]
    /// Changes with each drop, so an answer that arrives after it is discarded.
    private var attempt = 0
    private var appActive = true

    init(
        checkOwner: @escaping (LAContext) async -> DeviceOwnerCheck = { await DeviceOwnerCheck.run(context: $0) },
        fetch: @escaping () async throws -> [String]
    ) {
        self.checkOwner = checkOwner
        self.fetch = fetch
    }

    func show() async {
        guard step == .idle else { return }
        let mine = attempt
        step = .checkingOwner
        message = nil
        // A new context each time, so an earlier unlock never counts.
        let result = await checkOwner(LAContext())
        guard attempt == mine else { return }
        switch result {
        case .passed:
            step = .ownerPassed
            await fetchIfReady()
        case .cancelled:
            step = .idle
        case .noScreenLock:
            step = .idle
            message = "Set a screen lock on this device to see your 12 words."
        case .failed:
            step = .idle
            message = "Could not confirm that it is you, so the words stay hidden."
        }
    }

    func drop() {
        attempt += 1
        step = .idle
        message = nil
    }

    func appBecameActive() async {
        appActive = true
        await fetchIfReady()
    }

    /// The owner prompt itself makes the app inactive, so only words on the screen or on their way are dropped.
    func appResignedActive() {
        appActive = false
        switch step {
        case .fetching, .shown: drop()
        case .idle, .checkingOwner, .ownerPassed: break
        }
    }

    func appEnteredBackground() {
        if step == .ownerPassed { drop() }
    }

    private func fetchIfReady() async {
        guard step == .ownerPassed, appActive else { return }
        let mine = attempt
        step = .fetching
        do {
            let words = try await fetch()
            guard attempt == mine else { return }
            step = .shown(words)
        } catch {
            guard attempt == mine else { return }
            step = .idle
            message = "Could not read the words. Try again."
        }
    }
}

struct RecoveryWordsSection: View {
    let identity: [String: Any]
    let vaultLocked: Bool
    @StateObject private var reveal: RecoveryWordsReveal

    private let wordColumns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10)
    ]

    init(identity: [String: Any], vaultLocked: Bool, reveal: @autoclosure @escaping () -> RecoveryWordsReveal) {
        self.identity = identity
        self.vaultLocked = vaultLocked
        _reveal = StateObject(wrappedValue: reveal())
    }

    var body: some View {
        let state = RecoveryWordsState(identity: identity, vaultLocked: vaultLocked)
        VStack(alignment: .leading, spacing: 16) {
            if let state {
                PTEngravedSectionHeader(index: "RECOVERY", title: "Recovery Words")
                Text(state.text)
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("settings.mnemonicNote")
                if state == .needed {
                    if case .shown(let words) = reveal.step {
                        wordGrid(words)
                            .textSelection(.disabled)
                            .overlay(RecoveryWordsCover())
                        Button("Hide") { reveal.drop() }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .accessibilityIdentifier("settings.recoveryWords.hide")
                    } else {
                        Button("Show the 12 words") { Task { await reveal.show() } }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            .disabled(reveal.step != .idle)
                            .accessibilityIdentifier("settings.recoveryWords.show")
                        if let message = reveal.message {
                            Text(message)
                                .font(.caption)
                                .foregroundStyle(PTColor.bad)
                                .accessibilityIdentifier("settings.recoveryWords.message")
                        }
                    }
                }
            }
        }
        .onChange(of: state) { reveal.drop() }
        .onChange(of: identity.string("channel")) { reveal.drop() }
        .onDisappear { reveal.drop() }
        // These arrive inside a sheet too.
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willResignActiveNotification)) { _ in
            reveal.appResignedActive()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in
            reveal.appEnteredBackground()
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
            Task { await reveal.appBecameActive() }
        }
    }

    private func wordGrid(_ words: [String]) -> some View {
        LazyVGrid(columns: wordColumns, spacing: 10) {
            ForEach(Array(words.enumerated()), id: \.offset) { idx, word in
                HStack(spacing: 8) {
                    Text("\(idx + 1).")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PTColor.dim)
                        .frame(width: 22, alignment: .trailing)
                    Text(word)
                        .font(.callout.monospaced().weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                        .minimumScaleFactor(0.85)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .ptCard(fill: PTColor.raised, cornerRadius: PTRadius.control)
                .accessibilityIdentifier("settings.recoveryWords.word.\(idx + 1)")
            }
        }
    }
}

/// Covers the words at the moment the app stops being active, and draws at once: the words are then covered or gone
/// before iOS takes the app switcher picture.
struct RecoveryWordsCover: UIViewRepresentable {
    func makeUIView(context: Context) -> RecoveryWordsCoverView { RecoveryWordsCoverView() }
    func updateUIView(_ view: RecoveryWordsCoverView, context: Context) {}
}

final class RecoveryWordsCoverView: UIView {
    init() {
        super.init(frame: .zero)
        backgroundColor = UIColor(PTColor.bg)
        isUserInteractionEnabled = false
        isHidden = true
        NotificationCenter.default.addObserver(
            self, selector: #selector(cover), name: UIApplication.willResignActiveNotification, object: nil
        )
    }

    required init?(coder: NSCoder) { nil }

    @objc private func cover() {
        isHidden = false
        CATransaction.flush()
    }
}
