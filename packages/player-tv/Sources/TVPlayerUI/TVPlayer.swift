import Foundation
import SwiftUI

@MainActor
public final class TVPlayer: ObservableObject {
    @Published public private(set) var minimized = false
    @Published public private(set) var controlsVisible = false
    /// The full-screen controls show their second row of tools.
    @Published public private(set) var moreOpen = false
    private var sessionID: UUID?

    public init() {}

    public func start(sessionID: UUID) {
        guard self.sessionID != sessionID else { return }
        self.sessionID = sessionID
        closeMore()
        expand()
    }

    public func minimize() {
        guard !minimized else { return }
        closeMore()
        minimized = true
    }

    public func openMore() {
        guard !minimized, !moreOpen else { return }
        moreOpen = true
    }

    public func closeMore() {
        guard moreOpen else { return }
        moreOpen = false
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
        } else if let dismiss = scrub ?? quickSeek {
            dismiss()
        } else if moreOpen {
            closeMore()
        } else if let dismiss = hud ?? skip {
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

/// One app action beside Play or under More.
public struct TVPlayerAction: Identifiable {
    public let id: String
    let title: String
    let action: () -> Void

    public init(_ title: String, action: @escaping () -> Void) {
        self.id = title.lowercased()
        self.title = title
        self.action = action
    }
}

/// Play, the app's `main` actions and More. More shows quick skips, Minimize, the app's `extra` actions and Stop in
/// the same row.
public struct TVTransport: View {
    @ObservedObject private var presentation: TVPlayer
    @FocusState private var focused: String?
    @State private var last = "toggle"
    @Environment(\.isEnabled) private var enabled
    private let playing: Bool
    private let main: [TVPlayerAction]
    private let extra: [TVPlayerAction]
    private let onToggle: () -> Void
    private let onSkip: (Int64) -> Void
    private let onStop: () -> Void
    private let onInteraction: () -> Void

    public init(
        presentation: TVPlayer,
        playing: Bool,
        main: [TVPlayerAction],
        extra: [TVPlayerAction],
        onToggle: @escaping () -> Void,
        onSkip: @escaping (Int64) -> Void,
        onStop: @escaping () -> Void,
        onInteraction: @escaping () -> Void = {}
    ) {
        self.presentation = presentation
        self.playing = playing
        self.main = main
        self.extra = extra
        self.onToggle = onToggle
        self.onSkip = onSkip
        self.onStop = onStop
        self.onInteraction = onInteraction
    }

    public var body: some View {
        HStack(spacing: 20) {
            if presentation.moreOpen {
                control("backward", "Back 10 seconds", icon: "gobackward.10") { onSkip(-10_000) }
                    .labelStyle(.iconOnly)
                control("forward", "Forward 10 seconds", icon: "goforward.10") { onSkip(10_000) }
                    .labelStyle(.iconOnly)
                control("minimize", "Minimize", action: presentation.minimize)
                ForEach(extra) { control($0.id, $0.title, action: $0.action) }
                control("stop", "Stop", action: onStop)
                control("less", "Less", action: presentation.closeMore)
            } else {
                control("toggle", playing ? "Pause" : "Play", icon: playing ? "pause.fill" : "play.fill", action: onToggle)
                ForEach(main) { control($0.id, $0.title, action: $0.action) }
                control("more", "More", icon: "ellipsis", action: presentation.openMore)
            }
            Spacer(minLength: 0)
        }
        .labelStyle(.titleAndIcon)
        .lineLimit(1)
        .fixedSize(horizontal: false, vertical: true)
        // Up from anywhere on the seek bar reaches the row.
        .focusSection()
        .onAppear { focused = "toggle" }
        .onDisappear { presentation.closeMore() }
        .onChange(of: focused) { _, id in
            guard let id else { return }
            last = id
            onInteraction()
        }
        .onChange(of: presentation.moreOpen) { _, open in
            // The new row must exist before it can take focus.
            DispatchQueue.main.async { focused = open ? "backward" : "more" }
        }
        // The host disables the controls behind a sheet. The button that opened it takes focus back.
        .onChange(of: enabled) { _, enabled in
            if enabled { DispatchQueue.main.async { focused = last } }
        }
    }

    private func control(_ id: String, _ title: String, icon: String? = nil, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            if let icon { Label(title, systemImage: icon) } else { Text(title) }
        }
        .focused($focused, equals: id)
        .accessibilityIdentifier("tv.transport.\(id)")
    }
}
