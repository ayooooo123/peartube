import AVFoundation
import Foundation
import SwiftUI

// MARK: - Pure Testable Music Cast Logic

struct TvCastMusicMetadata: Equatable {
    let title: String
    let artist: String
    let album: String
    let artUrl: String
    let seed: Int
    let monogram: String
}

enum TvMusicControlKind: Equatable {
    case none
    case play
    case pause
    case seek
    case stop
    case expand
    case minimize
}

struct TvMusicControlPlan: Equatable {
    let kind: TvMusicControlKind
    let targetPositionMs: Int64?

    init(kind: TvMusicControlKind = .none, targetPositionMs: Int64? = nil) {
        self.kind = kind
        self.targetPositionMs = targetPositionMs
    }
}

enum TvMusicCastLogic {
    private static let musicIdPrefixes = [
        "music:", "audio:", "album:", "mb:", "discogs:", "track:", "ytmusic:", "soundcloud:"
    ]
    private static let musicKeyPrefixes = [
        "music:", "audio:", "ext:ytmusic:", "ext:music:", "ytmusic:"
    ]
    private static let audioExtensions = [
        ".mp3", ".flac", ".m4a", ".aac", ".ogg", ".opus", ".wav", ".alac", ".aiff"
    ]

    static func isMusicCast(
        mediaKind: String = "",
        entryId: String = "",
        entryKey: String = "",
        title: String = "",
        streamUrl: String = ""
    ) -> Bool {
        let kind = mediaKind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if kind == "music" || kind == "audio" { return true }
        if kind == "video" || kind == "movie" || kind == "series" { return false }

        let idLower = entryId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if musicIdPrefixes.contains(where: { idLower.hasPrefix($0) }) { return true }

        let keyLower = entryKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if musicKeyPrefixes.contains(where: { keyLower.hasPrefix($0) }) { return true }

        let lowerTitle = title.lowercased()
        let lowerUrl = streamUrl.lowercased().components(separatedBy: "?").first ?? ""
        for ext in audioExtensions {
            if lowerTitle.hasSuffix(ext) || lowerUrl.hasSuffix(ext) || idLower.hasSuffix(ext) {
                return true
            }
        }
        return false
    }

    static func parseMetadata(
        title: String,
        artist: String = "",
        album: String = "",
        artUrl: String = "",
        entryKey: String = ""
    ) -> TvCastMusicMetadata {
        let rawTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRaw = rawTitle.isEmpty ? "Cast Music" : rawTitle
        let explicitArtist = artist.trimmingCharacters(in: .whitespacesAndNewlines)
        let explicitAlbum = album.trimmingCharacters(in: .whitespacesAndNewlines)

        let parsedTitle: String
        let parsedArtist: String
        if !explicitArtist.isEmpty {
            parsedTitle = stripTrailingArtist(cleanRaw, artist: explicitArtist)
            parsedArtist = explicitArtist
        } else {
            let split = splitTitleAndArtist(cleanRaw)
            parsedTitle = split.0
            parsedArtist = split.1
        }

        let finalTitle = parsedTitle.isEmpty ? cleanRaw : parsedTitle
        let finalArtist = parsedArtist.isEmpty ? "Cast from Phone" : parsedArtist
        let finalAlbum = explicitAlbum.isEmpty ? "Cast from Phone" : explicitAlbum
        let seedText = "\(finalTitle.lowercased())|\(finalArtist.lowercased())|\(entryKey)"
        var hash = 5381
        for scalar in seedText.unicodeScalars {
            hash = ((hash &<< 5) &+ hash) &+ Int(scalar.value)
        }
        let seed = max(1, abs(hash))
        return TvCastMusicMetadata(
            title: finalTitle,
            artist: finalArtist,
            album: finalAlbum,
            artUrl: artUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            seed: seed,
            monogram: buildMonogram(title: finalTitle, artist: finalArtist)
        )
    }

    static func clampSeek(rawMs: Int64, durationMs: Int64) -> Int64 {
        let nonNeg = max(0, rawMs)
        return durationMs > 0 ? min(durationMs, nonNeg) : nonNeg
    }

    static func resolveCastControl(
        isCastActive: Bool,
        playing: Bool,
        positionMs: Int64,
        durationMs: Int64,
        action: String,
        targetPositionMs: Int64? = nil,
        deltaMs: Int64? = nil
    ) -> TvMusicControlPlan {
        guard isCastActive else { return TvMusicControlPlan() }
        switch action {
        case "play":
            return TvMusicControlPlan(kind: .play)
        case "pause":
            return TvMusicControlPlan(kind: .pause)
        case "togglePlay":
            return TvMusicControlPlan(kind: playing ? .pause : .play)
        case "seek":
            guard let targetPositionMs else { return TvMusicControlPlan() }
            return TvMusicControlPlan(kind: .seek, targetPositionMs: clampSeek(rawMs: targetPositionMs, durationMs: durationMs))
        case "skip":
            guard let deltaMs else { return TvMusicControlPlan() }
            return TvMusicControlPlan(kind: .seek, targetPositionMs: clampSeek(rawMs: positionMs + deltaMs, durationMs: durationMs))
        case "stop":
            return TvMusicControlPlan(kind: .stop)
        case "expand":
            return TvMusicControlPlan(kind: .expand)
        case "minimize":
            return TvMusicControlPlan(kind: .minimize)
        default:
            return TvMusicControlPlan()
        }
    }

    private static func stripTrailingArtist(_ rawTitle: String, artist: String) -> String {
        for sep in [" — ", " – ", " - "] {
            let suffix = "\(sep)\(artist)"
            if rawTitle.lowercased().hasSuffix(suffix.lowercased()) {
                let trimmed = String(rawTitle.dropLast(suffix.count)).trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
        }
        return rawTitle
    }

    private static func splitTitleAndArtist(_ raw: String) -> (String, String) {
        for sep in [" — ", " – ", " - "] {
            if let range = raw.range(of: sep) {
                let left = String(raw[..<range.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                let right = String(raw[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
                if !left.isEmpty && !right.isEmpty {
                    return (left, right)
                }
            }
        }
        return (raw, "")
    }

    private static func buildMonogram(title: String, artist: String) -> String {
        let words = title.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if words.count >= 2, let a = words[0].first, let b = words[1].first {
            return "\(a)\(b)".uppercased()
        }
        if let first = words.first, first.count >= 2 {
            return String(first.prefix(2)).uppercased()
        }
        if let a = words.first?.first {
            let b = artist.first ?? "♪"
            return "\(a)\(b)".uppercased()
        }
        return "PT"
    }
}

// MARK: - Music Player State & Controller

struct TvMusicTrack: Identifiable, Hashable {
    let id: String
    let entryKey: String
    let title: String
    let artist: String
    let album: String
    let artUrl: String
    let streamUrl: String
    let seed: Int
    let monogram: String
}

struct TvMusicPlayerState: Equatable {
    var queue: [TvMusicTrack] = []
    var index: Int = 0
    var playing: Bool = false
    var buffering: Bool = false
    var positionMs: Int64 = 0
    var durationMs: Int64 = 0
    var error: String? = nil
    var isCast: Bool = false
    var castMode: String = ""
    var expanded: Bool = false

    var currentTrack: TvMusicTrack? {
        guard queue.indices.contains(index) else { return nil }
        return queue[index]
    }
    var isActive: Bool { currentTrack != nil }
    var isCastActive: Bool { isCast && isActive }
    var hasQueueControls: Bool { queue.count > 1 }
}

@MainActor
final class TvMusicPlayerController: ObservableObject {
    @Published private(set) var state = TvMusicPlayerState()

    private var player: AVPlayer?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var statusObservation: NSKeyValueObservation?
    private var pendingSeekMs: Int64?

    deinit {
        statusObservation?.invalidate()
        if let obs = timeObserver, let p = player {
            p.removeTimeObserver(obs)
        }
        if let end = endObserver {
            NotificationCenter.default.removeObserver(end)
        }
        player?.pause()
    }

    func loadCastMusic(
        streamUrl: String,
        title: String,
        artist: String = "",
        album: String = "",
        artUrl: String = "",
        entryKey: String = "",
        startPositionMs: Int64 = 0,
        mode: String = "lan"
    ) {
        let cleanUrl = streamUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanUrl.isEmpty else { return }
        let track = Self.castTrack(
            streamUrl: cleanUrl, title: title, artist: artist, album: album, artUrl: artUrl, entryKey: entryKey
        )
        loadCastQueue([track], startIndex: 0, startPositionMs: startPositionMs, mode: mode)
    }

    static func castTrack(
        streamUrl: String, title: String, artist: String, album: String, artUrl: String, entryKey: String
    ) -> TvMusicTrack {
        let meta = TvMusicCastLogic.parseMetadata(
            title: title,
            artist: artist,
            album: album,
            artUrl: artUrl,
            entryKey: entryKey
        )
        return TvMusicTrack(
            id: entryKey.isEmpty ? "cast:\(streamUrl)" : entryKey,
            entryKey: entryKey,
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            artUrl: meta.artUrl,
            streamUrl: streamUrl,
            seed: meta.seed,
            monogram: meta.monogram
        )
    }

    /// Plays tracks that a phone sent, from `startIndex`.
    func loadCastQueue(_ tracks: [TvMusicTrack], startIndex: Int, startPositionMs: Int64, mode: String = "lan") {
        // Cast music always starts minimized so browsing on TV stays unobstructed.
        openTrack(
            queue: tracks,
            index: startIndex,
            startPositionMs: max(0, startPositionMs),
            isCast: true,
            castMode: mode,
            expanded: false
        )
    }

    func playLibraryTracks(_ tracks: [TvMusicTrack], startIndex: Int = 0, expanded: Bool = false) {
        guard !tracks.isEmpty else { return }
        let clamped = min(max(0, startIndex), tracks.count - 1)
        openTrack(
            queue: tracks,
            index: clamped,
            startPositionMs: 0,
            isCast: false,
            castMode: "",
            expanded: expanded
        )
    }

    func playIndex(_ index: Int) {
        guard state.queue.indices.contains(index) else { return }
        openTrack(
            queue: state.queue,
            index: index,
            startPositionMs: 0,
            isCast: state.isCast,
            castMode: state.castMode,
            expanded: state.expanded
        )
    }

    func expand() {
        guard state.isActive else { return }
        state.expanded = true
    }

    func minimize() {
        if state.expanded {
            state.expanded = false
        }
    }

    func togglePlayPause() {
        guard state.isActive else { return }
        if state.playing {
            pause()
        } else {
            play()
        }
    }

    func play() {
        guard state.isActive, let player else { return }
        player.play()
        state.playing = true
    }

    func pause() {
        guard state.isActive, let player else { return }
        player.pause()
        state.playing = false
    }

    func seek(toMs targetMs: Int64) {
        guard state.isActive else { return }
        let clamped = TvMusicCastLogic.clampSeek(rawMs: targetMs, durationMs: state.durationMs)
        state.positionMs = clamped
        guard let player else {
            pendingSeekMs = clamped
            return
        }
        let cmTime = CMTime(value: clamped, timescale: 1000)
        player.seek(to: cmTime, toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func skip(byMs deltaMs: Int64) {
        guard state.isActive else { return }
        seek(toMs: state.positionMs + deltaMs)
    }

    func nextTrack() {
        guard state.queue.count > 1, state.index + 1 < state.queue.count else { return }
        playIndex(state.index + 1)
    }

    func previousTrack() {
        guard state.queue.count > 1 else {
            seek(toMs: 0)
            return
        }
        if state.positionMs > 4_000 || state.index == 0 {
            seek(toMs: 0)
        } else {
            playIndex(state.index - 1)
        }
    }

    func stop() {
        cleanupPlayer()
        state = TvMusicPlayerState()
    }

    @discardableResult
    func handleCastCommand(action: String, positionMs: Int64? = nil, deltaMs: Int64? = nil) -> Bool {
        let plan = TvMusicCastLogic.resolveCastControl(
            isCastActive: state.isCastActive,
            playing: state.playing,
            positionMs: state.positionMs,
            durationMs: state.durationMs,
            action: action,
            targetPositionMs: positionMs,
            deltaMs: deltaMs
        )
        switch plan.kind {
        case .play:
            play()
            return true
        case .pause:
            pause()
            return true
        case .seek:
            if let target = plan.targetPositionMs {
                seek(toMs: target)
            }
            return true
        case .stop:
            stop()
            return true
        case .expand:
            expand()
            return true
        case .minimize:
            minimize()
            return true
        case .none:
            return false
        }
    }

    func castStateDictionary() -> [String: Any] {
        guard let track = state.currentTrack else {
            return [
                "status": "idle",
                "playing": false,
                "buffering": false,
                "ended": false,
                "positionMs": 0,
                "durationMs": 0,
                "mediaKind": "music",
                "expanded": false
            ]
        }
        let status: String
        if let err = state.error, !err.isEmpty {
            status = "error"
        } else if state.buffering {
            status = "buffering"
        } else if state.playing {
            status = "playing"
        } else {
            status = "paused"
        }
        return [
            "status": status,
            "playing": state.playing,
            "buffering": state.buffering,
            "ended": false,
            "positionMs": state.positionMs,
            "durationMs": state.durationMs,
            "mediaKind": "music",
            "expanded": state.expanded,
            "error": state.error ?? "",
            "entry": [
                "key": track.entryKey,
                "id": track.id,
                "title": track.title,
                "artist": track.artist,
                "album": track.album,
                "artUrl": track.artUrl
            ]
        ]
    }

    private func openTrack(
        queue: [TvMusicTrack],
        index: Int,
        startPositionMs: Int64,
        isCast: Bool,
        castMode: String,
        expanded: Bool
    ) {
        cleanupPlayer()
        guard queue.indices.contains(index) else { return }
        let track = queue[index]
        guard let url = URL(string: track.streamUrl) else {
            state = TvMusicPlayerState(
                queue: queue,
                index: index,
                playing: false,
                buffering: false,
                positionMs: 0,
                durationMs: 0,
                error: "Invalid audio stream URL",
                isCast: isCast,
                castMode: castMode,
                expanded: expanded
            )
            return
        }

        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
        try? AVAudioSession.sharedInstance().setActive(true)

        let item = AVPlayerItem(url: url)
        let avPlayer = AVPlayer(playerItem: item)
        self.player = avPlayer
        self.pendingSeekMs = startPositionMs > 0 ? startPositionMs : nil

        state = TvMusicPlayerState(
            queue: queue,
            index: index,
            playing: true,
            buffering: true,
            positionMs: startPositionMs,
            durationMs: 0,
            error: nil,
            isCast: isCast,
            castMode: castMode,
            expanded: expanded
        )

        statusObservation = item.observe(\.status, options: [.new]) { [weak self] observedItem, _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                switch observedItem.status {
                case .readyToPlay:
                    let durSec = observedItem.duration.seconds
                    if durSec.isFinite && durSec > 0 {
                        self.state.durationMs = Int64(durSec * 1000.0)
                    }
                    self.state.buffering = false
                    if let seekMs = self.pendingSeekMs {
                        self.pendingSeekMs = nil
                        self.seek(toMs: seekMs)
                    }
                case .failed:
                    self.state.buffering = false
                    self.state.playing = false
                    self.state.error = observedItem.error?.localizedDescription ?? "Could not play audio stream."
                default:
                    break
                }
            }
        }

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self else { return }
                if self.state.index + 1 < self.state.queue.count {
                    self.playIndex(self.state.index + 1)
                } else {
                    self.stop()
                }
            }
        }

        let interval = CMTime(seconds: 0.4, preferredTimescale: 600)
        timeObserver = avPlayer.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] cmTime in
            Task { @MainActor [weak self] in
                guard let self, let currentPlayer = self.player else { return }
                let posSec = cmTime.seconds
                if posSec.isFinite && posSec >= 0 {
                    self.state.positionMs = Int64(posSec * 1000.0)
                }
                if let durSec = currentPlayer.currentItem?.duration.seconds, durSec.isFinite && durSec > 0 {
                    self.state.durationMs = Int64(durSec * 1000.0)
                }
                self.state.playing = currentPlayer.timeControlStatus == .playing
                self.state.buffering = currentPlayer.timeControlStatus == .waitingToPlayAtSpecifiedRate
            }
        }

        avPlayer.play()
    }

    private func cleanupPlayer() {
        statusObservation?.invalidate()
        statusObservation = nil
        if let obs = timeObserver, let p = player {
            p.removeTimeObserver(obs)
        }
        timeObserver = nil
        if let end = endObserver {
            NotificationCenter.default.removeObserver(end)
        }
        endObserver = nil
        player?.pause()
        player = nil
        pendingSeekMs = nil
    }
}

// MARK: - Animated Equalizer & Accessible Top-Nav Now Playing Pill

struct TvMusicEqualizerBars: View {
    let playing: Bool
    var color: Color = TvColor.brandHover
    var barWidth: CGFloat = 4
    var maxHeight: CGFloat = 18

    @State private var phase: Bool = false

    var body: some View {
        HStack(alignment: .bottom, spacing: 3) {
            Capsule()
                .fill(color)
                .frame(width: barWidth, height: maxHeight * (playing ? (phase ? 0.92 : 0.32) : 0.35))
            Capsule()
                .fill(color)
                .frame(width: barWidth, height: maxHeight * (playing ? (phase ? 0.38 : 1.0) : 0.55))
            Capsule()
                .fill(color)
                .frame(width: barWidth, height: maxHeight * (playing ? (phase ? 0.80 : 0.44) : 0.35))
        }
        .frame(height: maxHeight, alignment: .bottom)
        .animation(
            playing ? .easeInOut(duration: 0.48).repeatForever(autoreverses: true) : .easeOut(duration: 0.2),
            value: phase
        )
        .onAppear {
            if playing { phase.toggle() }
        }
        .onChange(of: playing) { _, isPlaying in
            phase = isPlaying
        }
    }
}

/// Accessible "Now Playing" pill inside TvTopNavBar so users can press Up on Siri Remote
/// from any shelf and immediately expand the minimized music player into the full player.
struct TvMusicTopNavPill: View {
    let state: TvMusicPlayerState
    let onOpenPlayer: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        if let track = state.currentTrack {
            Button(action: onOpenPlayer) {
                HStack(spacing: 8) {
                    TvMusicEqualizerBars(
                        playing: state.playing,
                        color: isFocused ? TvColor.pearlInk : (state.isCast ? TvColor.ok : TvColor.brandHover),
                        barWidth: 3,
                        maxHeight: 15
                    )
                    Text(track.title)
                        .font(.system(size: 18, weight: .bold))
                        .foregroundStyle(isFocused ? TvColor.pearlInk : .white)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: 165)

                    if state.isCast {
                        Text("CAST")
                            .font(.system(size: 12, weight: .heavy))
                            .foregroundStyle(isFocused ? TvColor.pearlInk : TvColor.ok)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(
                                (isFocused ? TvColor.pearlInk.opacity(0.14) : TvColor.ok.opacity(0.20)),
                                in: Capsule()
                            )
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(
                    isFocused ? TvColor.pearl : TvColor.brand.opacity(0.24),
                    in: Capsule()
                )
                .overlay(
                    Capsule().strokeBorder(
                        isFocused ? Color.white : .clear,
                        lineWidth: isFocused ? 2.5 : 0
                    )
                )
            }
            .buttonStyle(TvPlainCardButtonStyle())
            .focused($isFocused)
            .scaleEffect(isFocused ? 1.05 : 1.0)
            .animation(.easeOut(duration: 0.14), value: isFocused)
            .accessibilityIdentifier("nav.musicNowPlaying")
        }
    }
}

// MARK: - Minimized Music Dock (Bottom of tvOS Browse Screens)

struct TvMusicMiniDock: View {
    @ObservedObject var music: TvMusicPlayerController

    var body: some View {
        if let track = music.state.currentTrack, !music.state.expanded {
            let dur = max(0, music.state.durationMs)
            let progress = dur > 0 ? min(1.0, max(0.0, Double(music.state.positionMs) / Double(dur))) : 0.0
            let accent = music.state.isCast ? TvColor.ok : TvColor.brand

            VStack(spacing: 0) {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Rectangle().fill(Color.white.opacity(0.10))
                        Rectangle()
                            .fill(accent)
                            .frame(width: geo.size.width * progress)
                    }
                }
                .frame(height: 4)

                HStack(spacing: 18) {
                    ZStack(alignment: .bottomTrailing) {
                        TvAsyncImageView(
                            urlString: track.artUrl,
                            fallbackTitle: track.title,
                            seed: track.seed
                        )
                        .frame(width: 64, height: 64)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(TvColor.artEdge, lineWidth: TvStroke.hairline)
                        )

                        TvMusicEqualizerBars(
                            playing: music.state.playing,
                            color: music.state.isCast ? TvColor.ok : TvColor.brandHover,
                            barWidth: 2.5,
                            maxHeight: 11
                        )
                        .padding(.horizontal, 5)
                        .padding(.vertical, 4)
                        .background(TvColor.bg.opacity(0.82), in: RoundedRectangle(cornerRadius: 5))
                        .padding(4)
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 10) {
                            Text(track.title)
                                .font(.system(size: 22, weight: .bold))
                                .foregroundStyle(.white)
                                .lineLimit(1)

                            if music.state.isCast {
                                Text("CAST")
                                    .font(.system(size: 13, weight: .heavy))
                                    .foregroundStyle(TvColor.ok)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 3)
                                    .background(TvColor.ok.opacity(0.18), in: Capsule())
                            }
                            if music.state.buffering {
                                ProgressView()
                                    .scaleEffect(0.65)
                            }
                        }

                        let timeText = dur > 0
                            ? "\(TvClockLogic.formatClock(music.state.positionMs)) / \(TvClockLogic.formatClock(dur))"
                            : TvClockLogic.formatClock(music.state.positionMs)
                        let metaParts = [
                            track.artist,
                            track.album != track.artist ? track.album : "",
                            timeText
                        ].filter { !$0.isEmpty }
                        Text(metaParts.joined(separator: " · "))
                            .font(.system(size: 18, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                            .lineLimit(1)
                    }

                    Spacer()

                    Button("Open Player") {
                        music.expand()
                    }
                    .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))
                    .accessibilityIdentifier("music.mini.open")

                    if music.state.hasQueueControls {
                        Button("Prev") { music.previousTrack() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                    }

                    Button(music.state.playing ? "Pause" : "Play") {
                        music.togglePlayPause()
                    }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                    .accessibilityIdentifier("music.mini.playPause")

                    if music.state.hasQueueControls {
                        Button("Next") { music.nextTrack() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                    }

                    Button("Stop") {
                        music.stop()
                    }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                    .accessibilityIdentifier("music.mini.stop")
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 14)
            }
            .tvPanel(fill: TvColor.raised.opacity(0.96), cornerRadius: 22)
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .strokeBorder(TvColor.floatEdge, lineWidth: TvStroke.hairline)
            )
            .shadow(color: Color.black.opacity(0.55), radius: 24, y: 12)
            .padding(.horizontal, 80)
            .padding(.bottom, 26)
            .focusSection()
        }
    }
}

// MARK: - Dedicated Full-Screen Music Player (tvOS)

struct TvFullMusicPlayerView: View {
    @ObservedObject var music: TvMusicPlayerController
    @ObservedObject var clock: TvClockTicker
    @FocusState private var playPauseFocused: Bool

    var body: some View {
        if let track = music.state.currentTrack {
            let dur = max(0, music.state.durationMs)
            let progress = dur > 0 ? min(1.0, max(0.0, Double(music.state.positionMs) / Double(dur))) : 0.0
            let remaining = dur > 0 ? max(0, dur - music.state.positionMs) : 0
            let endsAt = clock.endsAtText(remainingMs: remaining > 0 ? remaining : nil)
            let accent = music.state.isCast ? TvColor.ok : TvColor.brandHover

            ZStack {
                TvFullBleedBackdrop(
                    backdropUrl: track.artUrl,
                    fallbackPosterUrl: track.artUrl,
                    fallbackTitle: track.title,
                    seed: track.seed,
                    bottomScrimAlpha: 0.92
                )

                RadialGradient(
                    colors: [
                        (music.state.isCast ? TvColor.ok : TvColor.brand).opacity(0.24),
                        TvColor.bg.opacity(0.74),
                        TvColor.bg.opacity(0.96)
                    ],
                    center: .topLeading,
                    startRadius: 40,
                    endRadius: 1100
                )
                .ignoresSafeArea()

                VStack(spacing: 32) {
                    // Header
                    HStack {
                        HStack(spacing: 14) {
                            TvMusicEqualizerBars(playing: music.state.playing, color: accent, barWidth: 4, maxHeight: 20)
                            Text(music.state.isCast ? "CAST FROM PHONE" : "MUSIC PLAYER")
                                .font(.system(size: 18, weight: .heavy))
                                .tracking(1.6)
                                .foregroundStyle(accent)
                                .padding(.horizontal, 16)
                                .padding(.vertical, 8)
                                .background(accent.opacity(0.16), in: Capsule())
                        }
                        Spacer()
                        HStack(spacing: 20) {
                            Text(clock.wallClockText)
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TvColor.ink.opacity(0.90))
                            Button("Minimize") {
                                music.minimize()
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                            .accessibilityIdentifier("music.full.minimize")
                        }
                    }

                    Spacer(minLength: 0)

                    // Center stage: Artwork + Metadata & Controls + Optional Queue
                    HStack(alignment: .center, spacing: 56) {
                        TvAsyncImageView(
                            urlString: track.artUrl,
                            fallbackTitle: track.title,
                            seed: track.seed
                        )
                        .frame(width: 400, height: 400)
                        .clipShape(RoundedRectangle(cornerRadius: 28, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 28, style: .continuous)
                                .strokeBorder(TvColor.artEdge, lineWidth: TvStroke.hairline)
                        )
                        .shadow(color: Color.black.opacity(0.65), radius: 36, y: 18)

                        VStack(alignment: .leading, spacing: 18) {
                            Text(music.state.isCast ? "NOW CASTING" : "NOW PLAYING")
                                .font(.system(size: 18, weight: .bold))
                                .tracking(1.8)
                                .foregroundStyle(accent)

                            Text(track.title)
                                .font(.system(size: 52, weight: .heavy))
                                .foregroundStyle(.white)
                                .lineLimit(2)

                            Text(track.artist)
                                .font(.system(size: 30, weight: .semibold))
                                .foregroundStyle(TvColor.ink.opacity(0.88))
                                .lineLimit(1)

                            if !track.album.isEmpty && track.album != track.artist {
                                Text(track.album)
                                    .font(.system(size: 22, weight: .medium))
                                    .foregroundStyle(TvColor.dim)
                                    .lineLimit(1)
                            }

                            if music.state.buffering {
                                HStack(spacing: 12) {
                                    ProgressView()
                                    Text("Buffering audio stream…")
                                        .font(.system(size: 20, weight: .medium))
                                        .foregroundStyle(TvColor.dim)
                                }
                            }

                            if let err = music.state.error, !err.isEmpty {
                                Text(err)
                                    .font(.system(size: 20, weight: .semibold))
                                    .foregroundStyle(TvColor.bad)
                                    .lineLimit(2)
                            }

                            // Scrubber bar + time summary
                            VStack(alignment: .leading, spacing: 10) {
                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule()
                                            .fill(Color.white.opacity(0.22))
                                            .frame(height: 8)
                                        Capsule()
                                            .fill(accent)
                                            .frame(width: geo.size.width * progress, height: 8)
                                    }
                                }
                                .frame(height: 8)

                                HStack {
                                    Text(TvClockLogic.formatClock(music.state.positionMs))
                                    if dur > 0 {
                                        Text("/ \(TvClockLogic.formatClock(dur))")
                                            .foregroundStyle(TvColor.dim)
                                        Text("·  -\(TvClockLogic.formatClock(remaining))")
                                            .foregroundStyle(TvColor.dim)
                                    }
                                    if let endsAt {
                                        Text("·  \(endsAt)")
                                            .foregroundStyle(.white)
                                    }
                                    Spacer()
                                }
                                .font(.system(size: 20, weight: .medium, design: .rounded))
                                .foregroundStyle(TvColor.ink)
                            }
                            .padding(.top, 8)

                            // Transport controls
                            HStack(spacing: 16) {
                                if music.state.hasQueueControls {
                                    Button("Prev") { music.previousTrack() }
                                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                                }
                                Button("-15s") { music.skip(byMs: -15_000) }
                                    .buttonStyle(TvActionPillButtonStyle(compact: true))

                                Button(music.state.playing ? "Pause" : "Play") {
                                    music.togglePlayPause()
                                }
                                .buttonStyle(TvActionPillButtonStyle(primary: true))
                                .focused($playPauseFocused)
                                .accessibilityIdentifier("music.full.playPause")

                                Button("+15s") { music.skip(byMs: 15_000) }
                                    .buttonStyle(TvActionPillButtonStyle(compact: true))

                                if music.state.hasQueueControls {
                                    Button("Next") { music.nextTrack() }
                                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                                }

                                Button("Stop") { music.stop() }
                                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                                    .accessibilityIdentifier("music.full.stop")
                            }
                            .padding(.top, 10)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        if music.state.hasQueueControls {
                            VStack(alignment: .leading, spacing: 14) {
                                Text("UP NEXT (\(music.state.queue.count))")
                                    .font(.system(size: 17, weight: .bold))
                                    .tracking(1.4)
                                    .foregroundStyle(TvColor.dim)

                                ScrollView(.vertical, showsIndicators: false) {
                                    LazyVStack(spacing: 10) {
                                        ForEach(Array(music.state.queue.enumerated()), id: \.element.id) { idx, row in
                                            let isCurrent = idx == music.state.index
                                            Button {
                                                music.playIndex(idx)
                                            } label: {
                                                HStack(spacing: 12) {
                                                    Text("\(idx + 1)")
                                                        .font(.system(size: 18, weight: .bold))
                                                        .foregroundStyle(isCurrent ? accent : TvColor.dim)
                                                        .frame(width: 30)
                                                    VStack(alignment: .leading, spacing: 2) {
                                                        Text(row.title)
                                                            .font(.system(size: 19, weight: isCurrent ? .bold : .medium))
                                                            .foregroundStyle(isCurrent ? accent : .white)
                                                            .lineLimit(1)
                                                        Text(row.artist)
                                                            .font(.system(size: 16))
                                                            .foregroundStyle(TvColor.dim)
                                                            .lineLimit(1)
                                                    }
                                                    Spacer()
                                                }
                                                .padding(.horizontal, 16)
                                                .padding(.vertical, 12)
                                                .background(
                                                    isCurrent ? accent.opacity(0.14) : TvColor.surface.opacity(0.82),
                                                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                                                )
                                            }
                                            .buttonStyle(TvPlainCardButtonStyle())
                                        }
                                    }
                                }
                            }
                            .padding(24)
                            .frame(width: 400, height: 460)
                            .tvPanel(fill: TvColor.raised.opacity(0.86), cornerRadius: 24)
                        }
                    }

                    Spacer(minLength: 0)

                    HStack {
                        Text("Press Menu to minimize and keep listening while browsing PearTube")
                            .font(.system(size: 19, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                        Spacer()
                    }
                }
                .padding(.horizontal, 80)
                .padding(.vertical, 44)
            }
            .onAppear {
                playPauseFocused = true
            }
            .onExitCommand {
                music.minimize()
            }
        }
    }
}
