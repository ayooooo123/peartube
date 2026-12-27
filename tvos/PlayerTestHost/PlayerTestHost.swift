import AVFoundation
import Network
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
            if ProcessInfo.processInfo.arguments.contains("production-root") {
                ProductionRoot()
            } else {
                PlayerTestSurface(player: player)
            }
        }
    }
}

/// The center of the item that tvOS itself has focused. This never requests focus.
@MainActor
private func focusedPoint() -> String {
    guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first,
          let item = UIFocusSystem.focusSystem(for: window)?.focusedItem,
          let space = item.parentFocusEnvironment?.focusItemContainer?.coordinateSpace else { return "" }
    let rect = space.convert(item.frame, to: window)
    return NSCoder.string(for: CGPoint(x: rect.midX, y: rect.midY))
}

/// The app's real root and model. The model never starts, so nothing listens or browses the network.
@MainActor
private struct ProductionRoot: View {
    @StateObject private var silence = SilentServer()
    @State private var focusPoint = ""
    @StateObject private var model = TvAppModel()
    @StateObject private var clock = TvClockTicker()

    var body: some View {
        TvRootView(model: model, clock: clock)
            .preferredColorScheme(.dark)
            .overlay(alignment: .bottomLeading) {
                Text(verbatim: "Test").font(.system(size: 8)).opacity(0.02)
                    .accessibilityIdentifier("test.focusPoint").accessibilityValue(focusPoint)
            }
            .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
                focusPoint = focusedPoint()
            }
            .onReceive(silence.$url) { url in
                guard let url else { return }
                // The relay and the stream both wait on this Mac, so Home loads nothing and no media plays.
                model.relayUrl = url
                model.startPlaybackSession(TvPlaybackSession(
                    recentWatchId: "test:root", kind: "catalog", title: "Along the Northern Coast", subtitle: "",
                    imdbId: "", mediaType: "movie", year: nil, season: nil, episode: nil, provider: "Test",
                    streamUrl: url + "/stream.mp4", backdropUrl: "", startPositionMs: 0
                ))
            }
            .task {
                guard ProcessInfo.processInfo.arguments.contains("phone-pause") else { return }
                // Well after the controls hide themselves.
                try? await Task.sleep(nanoseconds: 12_000_000_000)
                model.activeVideoController?.pause()
            }
    }
}

/// Accepts loopback connections and never answers them.
@MainActor
private final class SilentServer: ObservableObject {
    @Published private(set) var url: String?
    private var listener: NWListener?
    private var connections: [NWConnection] = []

    init() {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        guard let listener = try? NWListener(using: parameters) else { return }
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in
            connection.start(queue: .main)
            Task { @MainActor in self?.connections.append(connection) }
        }
        listener.stateUpdateHandler = { [weak self] state in
            guard state == .ready, let port = listener.port else { return }
            Task { @MainActor in self?.url = "http://localhost:\(port.rawValue)" }
        }
        listener.start(queue: .main)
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
        .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
            focusPoint = focusedPoint()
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
                // One item can fill the page and leave no corner for the picture.
                let fillsPage = ProcessInfo.processInfo.arguments.contains("full-page-card")
                HStack(spacing: 32) {
                    ForEach(fillsPage ? library.indices.prefix(1) : library.indices[...], id: \.self) { index in
                        Button { featured = index } label: {
                            Text(library[index])
                                .font(.headline)
                                .frame(maxWidth: .infinity, minHeight: fillsPage ? 640 : 200)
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
            presentation: presentation, title: title, clock: clock, remainingMs: durationMs - positionMs,
            transport: TVPlayerUI.TVTransport(
                presentation: presentation, playing: playing,
                main: ["Audio", "Subtitles", "Chapters", "Sources", "Next"].map { TVPlayerAction($0) {} },
                extra: [TVPlayerAction("Info") { showInfo = true }],
                onToggle: toggle,
                onSkip: { deltaMs in
                    positionMs = Swift.min(durationMs, Swift.max(0, positionMs + deltaMs))
                },
                onStop: close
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
