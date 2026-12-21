import AVFoundation
import SwiftUI
import TVPlayerUI
import UIKit

@main
@MainActor
struct PlayerTestHost: App {
    // Keep one itemless player for the lifetime of the host. Only the UI state changes.
    private let player = AVFoundation.AVPlayer()

    var body: some Scene {
        WindowGroup {
            PlayerTestSurface(player: player)
        }
    }
}

@MainActor
private struct PlayerTestSurface: View {
    let player: AVFoundation.AVPlayer
    private let durationMs: Int64 = 3_600_000
    @StateObject private var clock = TvClockTicker()
    @StateObject private var presentation: TVPlayerUI.TVPlayer = {
        let presentation = TVPlayerUI.TVPlayer()
        presentation.start(sessionID: UUID())
        presentation.minimize()
        return presentation
    }()
    @State private var activeTab: TvTab = .home
    private let library = ["Island Trails", "Winter Harbor", "Northern Lights"]
    @State private var featured = 0
    @State private var closed = false
    @State private var showInfo = false
    @State private var hudVisible = true
    private let title = "Along the Northern Coast: A Winter Journey Through the Islands and Fishing Villages of the North Atlantic"
    @State private var playing = false
    @State private var positionMs: Int64 = 935_000
    @State private var focusPoint = ""

    var body: some View {
        ZStack(alignment: .top) {
            TvColor.bg.ignoresSafeArea()
            navigationBar
            if !closed {
                stage.ignoresSafeArea()
            }
        }
        .onPlayPauseCommand {
            if !closed { toggle() }
        }
        // Read the OS focus item, not SwiftUI selection. No focus request or extra focusable view.
        .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
            guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first,
                  let item = UIFocusSystem.focusSystem(for: window)?.focusedItem,
                  let space = item.parentFocusEnvironment?.focusItemContainer?.coordinateSpace else {
                focusPoint = ""
                return
            }
            let rect = space.convert(item.frame, to: window)
            focusPoint = NSCoder.string(for: CGPoint(x: rect.midX, y: rect.midY))
        }
    }

    private var navigationBar: some View {
        let browserVisible = closed || presentation.minimized
        let browserBlocked = !browserVisible || presentation.controlsVisible
        return VStack(alignment: .leading, spacing: 32) {
            TvTopNavBar(
                activeTab: activeTab, relayConnected: false, peerCount: 0,
                onSelectTab: { (tab: TvTab) in activeTab = tab }, clock: clock
            )

            Group {
                Spacer()
                Text(library[featured]).font(.largeTitle.bold())
                    .accessibilityIdentifier("browser.featured")
                    .accessibilityValue(focusPoint)
                Spacer()
                Text("In your library").font(.headline)
                    .accessibilityIdentifier("browser.libraryHeading")
                HStack(spacing: 32) {
                    ForEach(library.indices, id: \.self) { index in
                        Button { featured = index } label: {
                            Text(library[index])
                                .font(.headline)
                                .frame(maxWidth: .infinity, minHeight: 200)
                                .background(Color.indigo.gradient, in: RoundedRectangle(cornerRadius: 18))
                        }
                        .buttonStyle(.card)
                        .accessibilityIdentifier("library.\(index)")
                    }
                }
            }
        }
        .opacity(browserVisible ? 1 : 0)
        .modifier(TVPlayerBrowser(presentation, blocked: browserBlocked))
    }

    private var stage: some View {
        TVPlayerUI.TVPlayerStage(
            presentation: presentation, player: player,
            title: title,
            playing: playing, buffering: false, positionMs: positionMs, durationMs: durationMs,
            obscured: false, onToggle: toggle, onClose: close
        ) {
            if !presentation.minimized {
                ZStack {
                    if hudVisible { transportBar } else { Color.clear.focusable() }
                }
                .onExitCommand {
                    presentation.handleExit(
                        info: showInfo ? { showInfo = false } : nil,
                        hud: hudVisible ? { hudVisible = false } : nil
                    )
                }
                .onAppear { hudVisible = true }
            }
        }
    }

    private var transportBar: some View {
        TvPlaybackHUD(
            title: title, codec: "", provider: "Library", clock: clock, remainingMs: durationMs - positionMs,
            transport: TVPlayerUI.TVTransport(
                playing: playing, onToggle: toggle,
                onSkip: { deltaMs in
                    positionMs = Swift.min(durationMs, Swift.max(0, positionMs + deltaMs))
                },
                onMinimize: { presentation.minimize() },
                onInfo: { showInfo = true }, onStop: close
            )
        ) {
            EmptyView()
        } timeline: {
            VStack(spacing: 12) {
                TvSegmentedSeekBar(fraction: Double(positionMs) / Double(durationMs), pendingFraction: nil, segments: [])
                    .frame(height: 8)
                Text("\(TvClockLogic.formatClock(positionMs)) / \(TvClockLogic.formatClock(durationMs))")
                    .font(.system(size: 22, weight: .semibold)).foregroundStyle(.white)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("tv.elapsed")
            }
            .padding(.horizontal, 14).padding(.vertical, 10)
        }
        .alert(title, isPresented: $showInfo) {
            Button("Done", role: .cancel) { showInfo = false }
        } message: {
            Text(TvClockLogic.formatClock(durationMs))
        }
    }

    private func close() {
        closed = true
        presentation.expand()
    }

    private func toggle() {
        playing.toggle()
    }
}
