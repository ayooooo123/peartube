import Network
import SwiftUI
import UIKit

// THROWAWAY PROBE of main's TvPlayerView. No app model, discovery, cast receiver or media.
@main
struct PlayerProbe: App {
    var body: some Scene { WindowGroup { ProbeRoot().preferredColorScheme(.dark) } }
}

@MainActor
private struct ProbeRoot: View {
    @StateObject private var silence = SilentServer()
    @StateObject private var clock = TvClockTicker()
    @State private var session: TvPlaybackSession?
    @State private var point = ""
    @State private var closes = 0

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if let session {
                TvPlayerView(session: session, clock: clock, nextQueuedItem: nil,
                             onPlayNext: {}, onProgress: { _, _ in }, onClose: { _, _ in closes += 1 },
                             onControllerAttach: { controller in
                                 // Chapters without media, so the rail can open. Opening the player clears them.
                                 DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
                                     controller?.durationMs = 3_600_000
                                     controller?.chapters = [
                                         TvPlayerChapter(title: "One", startMs: 0, endMs: 600_000),
                                         TvPlayerChapter(title: "Two", startMs: 600_000, endMs: 1_800_000),
                                         TvPlayerChapter(title: "Three", startMs: 1_800_000, endMs: 3_600_000)
                                     ]
                                 }
                             })
                    .id(session.id)
            }
        }
        .overlay(alignment: .bottomLeading) {
            Text(verbatim: "Test").font(.system(size: 8)).opacity(0.02)
                .accessibilityIdentifier("test.focusPoint").accessibilityValue("\(point) closes=\(closes)")
        }
        .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in
            guard let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first,
                  let item = UIFocusSystem.focusSystem(for: window)?.focusedItem,
                  let space = item.parentFocusEnvironment?.focusItemContainer?.coordinateSpace else { point = ""; return }
            let rect = space.convert(item.frame, to: window)
            point = NSCoder.string(for: CGPoint(x: rect.midX, y: rect.midY))
        }
        .onReceive(silence.$url) { url in
            guard let url, session == nil else { return }
            session = TvPlaybackSession(
                recentWatchId: "test", kind: "catalog", title: "Probe", subtitle: "", imdbId: "", mediaType: "movie",
                year: nil, season: nil, episode: nil, provider: "Test", streamUrl: url + "/stream.mp4",
                backdropUrl: "", startPositionMs: 0
            )
        }
    }
}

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
