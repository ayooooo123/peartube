import Foundation
import SwiftUI

@MainActor
public final class TVPlayer: ObservableObject {
    @Published public private(set) var minimized = false
    @Published public private(set) var controlsVisible = false
    private var sessionID: UUID?

    public init() {}

    public func start(sessionID: UUID) {
        guard self.sessionID != sessionID else { return }
        self.sessionID = sessionID
        expand()
    }

    public func minimize() {
        guard !minimized else { return }
        minimized = true
    }

    public func expand() {
        guard minimized else { return }
        dismissControls()
        minimized = false
    }

    /// The host supplies only currently active actions. One Menu press consumes one level.
    public func handleExit(
        chapters: (() -> Void)? = nil,
        info: (() -> Void)? = nil,
        cancelNextAndStop: (() -> Void)? = nil,
        scrub: (() -> Void)? = nil,
        quickSeek: (() -> Void)? = nil,
        skip: (() -> Void)? = nil,
        hud: (() -> Void)? = nil
    ) {
        if minimized {
            dismissControls()
        } else if let dismiss = chapters ?? info ?? cancelNextAndStop {
            dismiss()
        } else if let dismiss = scrub ?? quickSeek ?? hud ?? skip {
            dismiss()
        } else {
            minimize()
        }
    }

    public func showControls() {
        guard minimized, !controlsVisible else { return }
        controlsVisible = true
    }

    public func dismissControls() {
        guard controlsVisible else { return }
        controlsVisible = false
    }
}

private struct TVLauncherFocus: EnvironmentKey {
    static let defaultValue: FocusState<Bool>.Binding? = nil
}

private extension EnvironmentValues {
    var tvLauncherFocus: FocusState<Bool>.Binding? {
        get { self[TVLauncherFocus.self] }
        set { self[TVLauncherFocus.self] = newValue }
    }
}

// Resolve the default among all browser destinations, not just the launcher itself.
public struct TVPlayerBrowser: ViewModifier {
    @ObservedObject private var presentation: TVPlayer
    @FocusState private var launcherFocused: Bool
    private let blocked: Bool

    public init(_ presentation: TVPlayer, blocked: Bool) {
        self.presentation = presentation
        self.blocked = blocked
    }

    public func body(content: Content) -> some View {
        content
            .environmentObject(presentation)
            .environment(\.tvLauncherFocus, $launcherFocused)
            .disabled(blocked)
            .allowsHitTesting(!blocked)
            .onChange(of: presentation.minimized) { _, minimized in
                guard minimized, !blocked else { return }
                // Full screen has no launcher. Finish installing its button before requesting focus.
                DispatchQueue.main.async {
                    if presentation.minimized && !presentation.controlsVisible { launcherFocused = true }
                }
            }
            .onChange(of: presentation.controlsVisible) { _, visible in
                if !visible && !blocked && presentation.minimized { launcherFocused = true }
            }
    }
}

/// The current tab or a detail screen's Back button takes focus when Close removes the launcher.
public struct TVPlayerReturnTarget: ViewModifier {
    @EnvironmentObject private var presentation: TVPlayer
    @Environment(\.isEnabled) private var enabled
    @FocusState private var focused: Bool
    private let selected: Bool

    public init(selected: Bool = true) {
        self.selected = selected
    }

    public func body(content: Content) -> some View {
        content
            .focused($focused)
            .onChange(of: presentation.minimized) { _, minimized in
                // On Expand the browser stays disabled; the transport owns focus instead.
                guard !minimized, enabled, selected else { return }
                DispatchQueue.main.async {
                    if !presentation.minimized { focused = true }
                }
            }
    }
}

public struct TVNowPlayingButton: View {
    @EnvironmentObject private var presentation: TVPlayer
    @Environment(\.tvLauncherFocus) private var launcherFocus

    public init() {}

    public var body: some View {
        if presentation.minimized, let launcherFocus {
            Button("Now playing") { presentation.showControls() }
                .focused(launcherFocus)
                .fixedSize()
                .accessibilityIdentifier("tv.nowPlaying")
        }
    }
}

public struct TVTransport: View {
    @FocusState private var playFocused: Bool
    @Environment(\.isEnabled) private var enabled
    private let playing: Bool
    private let onToggle: () -> Void
    private let onSkip: (Int64) -> Void
    private let onMinimize: () -> Void
    private let onNext: (() -> Void)?
    private let onChapters: (() -> Void)?
    private let onInfo: (() -> Void)?
    private let onStop: (() -> Void)?

    public init(
        playing: Bool,
        onToggle: @escaping () -> Void,
        onSkip: @escaping (Int64) -> Void,
        onMinimize: @escaping () -> Void,
        onNext: (() -> Void)? = nil,
        onChapters: (() -> Void)? = nil,
        onInfo: (() -> Void)? = nil,
        onStop: (() -> Void)? = nil
    ) {
        self.playing = playing
        self.onToggle = onToggle
        self.onSkip = onSkip
        self.onMinimize = onMinimize
        self.onNext = onNext
        self.onChapters = onChapters
        self.onInfo = onInfo
        self.onStop = onStop
    }

    public var body: some View {
        HStack(spacing: 16) {
            Button(action: onToggle) {
                Label(playing ? "Pause" : "Play", systemImage: playing ? "pause.fill" : "play.fill")
            }
            .focused($playFocused)
            .accessibilityIdentifier("tv.transport.toggle")

            Button { onSkip(-10_000) } label: {
                Label("Back 10 seconds", systemImage: "gobackward.10")
            }
            .labelStyle(.iconOnly)
            .accessibilityIdentifier("tv.transport.backward")

            Button { onSkip(10_000) } label: {
                Label("Forward 10 seconds", systemImage: "goforward.10")
            }
            .labelStyle(.iconOnly)
            .accessibilityIdentifier("tv.transport.forward")

            Button(action: onMinimize) {
                Label("Minimize", systemImage: "arrow.down.right.and.arrow.up.left")
            }
            .accessibilityIdentifier("tv.transport.minimize")

            if let onNext {
                Button("Next", systemImage: "forward.end.fill", action: onNext)
                    .accessibilityIdentifier("tv.transport.next")
            }
            if onChapters != nil || onInfo != nil || onStop != nil { Spacer(minLength: 16) }
            if let onChapters {
                Button("Chapters", systemImage: "list.bullet", action: onChapters)
                    .accessibilityIdentifier("tv.transport.chapters")
            }
            if let onInfo {
                Button("Info", systemImage: "info.circle", action: onInfo)
                    .accessibilityIdentifier("tv.transport.info")
            }
            if let onStop {
                Button("Stop", systemImage: "stop.fill", action: onStop)
                    .accessibilityIdentifier("tv.transport.stop")
            }
        }
        .labelStyle(.titleAndIcon)
        .lineLimit(1)
        .fixedSize(horizontal: false, vertical: true)
        .onAppear { playFocused = true }
        // The host disables the controls behind a sheet. Take focus back when it closes.
        .onChange(of: enabled) { _, enabled in
            if enabled { DispatchQueue.main.async { playFocused = true } }
        }
    }
}
