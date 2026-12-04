import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Full Music Player Screen (Locked Square Stage + Signal-Weave Scrubber + Up Next)

@MainActor
struct MusicPlayerScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    @Environment(\.dismiss) private var dismiss

    @State private var scrubbing = false
    @State private var scrubMs: Double = 0
    @State private var showQueue = false
    @State private var showCastSheet = false
    @State private var dragOffset: CGFloat = 0
    @State private var seekUndoPreviousMs: Double? = nil
    @State private var seekUndoTask: Task<Void, Never>? = nil

    var body: some View {
        ZStack {
            ambientBackdrop

            if let track = music.currentTrack {
                VStack(spacing: 0) {
                    // Drag handle
                    Capsule()
                        .fill(Color.white.opacity(0.24))
                        .frame(width: 38, height: 4)
                        .padding(.top, 10)
                        .padding(.bottom, 6)

                    // Top bar (always locked)
                    HStack {
                        Button { dismiss() } label: {
                            Image(systemName: "chevron.down")
                                .font(.title3.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Close player")
                        .accessibilityIdentifier("music.close")

                        Spacer()

                        VStack(spacing: 2) {
                            Text("Playing from")
                                .font(.caption2)
                                .foregroundStyle(PTColor.dim)
                            Text(music.sourceLabel.isEmpty ? track.albumTitle : music.sourceLabel)
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                        }

                        Spacer()

                        Menu {
                            Button("Stop and clear list", systemImage: "stop.circle", role: .destructive) {
                                music.stop()
                                dismiss()
                            }
                        } label: {
                            Image(systemName: "ellipsis")
                                .foregroundStyle(PTColor.dim)
                                .frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Player options")
                    }
                    .padding(.horizontal, 12)

                    if showQueue {
                        queueBody(track: track)
                    } else {
                        nowPlayingBody(track: track)
                    }

                    // Bottom bar: Track position + Cast to TV + Up Next toggle
                    HStack(spacing: 10) {
                        Text(music.positionLabel)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("music.positionLabel")

                        Spacer()

                        Button {
                            model.chooseCastMusic(track, presentFromRoot: false)
                            showCastSheet = true
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "tv")
                                    .font(.subheadline.weight(.semibold))
                                Text("Cast")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(Color.white.opacity(0.10), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Cast music to TV")
                        .accessibilityIdentifier("music.cast")

                        Button {
                            withAnimation(.snappy(duration: 0.24)) { showQueue.toggle() }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: showQueue ? "music.note" : "list.bullet")
                                    .font(.subheadline.weight(.semibold))
                                Text(showQueue ? "Now Playing" : "Up Next (\(music.upNextTracks.count))")
                                    .font(.caption.weight(.semibold))
                            }
                            .foregroundStyle(showQueue ? PTColor.pearlInk : PTColor.ink)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(
                                showQueue ? PTColor.pearl : Color.white.opacity(0.10),
                                in: Capsule()
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(showQueue ? "Show Now Playing" : "Show Up Next queue")
                        .accessibilityIdentifier("music.toggleQueue")
                    }
                    .padding(.horizontal, 24)
                    .padding(.top, 8)
                    .padding(.bottom, 18)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 16) {
                    Text("Nothing is playing.")
                        .foregroundStyle(PTColor.dim)
                    Button("Close player") { dismiss() }
                        .buttonStyle(PTQuietButtonStyle())
                }
                .padding(32)
            }
        }
        .offset(y: max(0, dragOffset))
        .gesture(
            DragGesture(minimumDistance: 16)
                .onChanged { value in
                    guard !showQueue, !scrubbing, value.translation.height > 0,
                          abs(value.translation.height) > abs(value.translation.width) else { return }
                    dragOffset = value.translation.height
                }
                .onEnded { value in
                    guard !showQueue, !scrubbing else { dragOffset = 0; return }
                    if value.translation.height > 120 || value.predictedEndTranslation.height > 260 {
                        dismiss()
                    } else {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                            dragOffset = 0
                        }
                    }
                }
        )
        .sheet(isPresented: $showCastSheet, onDismiss: {
            model.pendingCast = nil
        }) {
            CastScreen(model: model)
        }
        .onChange(of: model.castDismissCounter) { _, _ in
            if showCastSheet {
                showCastSheet = false
            }
        }
    }

    @ViewBuilder
    private var ambientBackdrop: some View {
        let hue = Double(music.currentTrack?.hue ?? 258)
        ZStack {
            PTColor.bg.ignoresSafeArea()
            RadialGradient(
                stops: [
                    .init(color: Color.hsl(hue: hue, saturation: 0.52, lightness: 0.26).opacity(0.42), location: 0.0),
                    .init(color: Color.hsl(hue: hue + 36, saturation: 0.42, lightness: 0.14).opacity(0.20), location: 0.46),
                    .init(color: PTColor.bg, location: 1.0)
                ],
                center: UnitPoint(x: 0.5, y: 0.26),
                startRadius: 16,
                endRadius: 420
            )
            .ignoresSafeArea()
        }
    }

    private func cachedFraction(for track: TrackRow) -> Double {
        if track.entry.saved { return 1.0 }
        if track.entry.size > 0 && track.entry.cachedBytes > 0 {
            return min(1.0, max(0.0, track.entry.cachedBytes / track.entry.size))
        }
        return 0.0
    }

    private func scheduleSeekUndo(previousMs: Double) {
        seekUndoTask?.cancel()
        withAnimation(.snappy(duration: 0.22)) {
            seekUndoPreviousMs = previousMs
        }
        seekUndoTask = Task {
            try? await Task.sleep(for: .milliseconds(4500))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                withAnimation(.snappy(duration: 0.22)) {
                    seekUndoPreviousMs = nil
                }
            }
        }
    }

    @ViewBuilder
    private func nowPlayingBody(track: TrackRow) -> some View {
        VStack(spacing: 0) {
            Spacer(minLength: 10)

            // Locked Square Stage (Craft Constitution Law 1 & Law 2: fixed 1:1 optical frame so controls never jump)
            GeometryReader { geo in
                let side = min(geo.size.width, 312)
                ZStack {
                    Color.clear
                    SongArtworkThumbnail(
                        hue: track.hue,
                        seed: track.seed,
                        monogram: track.monogramText,
                        artURL: model.discoverImageURL(track.artURL),
                        cornerRadius: 16
                    )
                    .frame(width: side, height: side)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
            .frame(height: 312)
            .padding(.horizontal, 28)

            Spacer(minLength: 18)

            // Title, artist, 1-tap LikeSongButton, status
            VStack(spacing: 6) {
                HStack(alignment: .center, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(track.title)
                            .font(.title3.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                            .accessibilityIdentifier("music.title")
                        Text("\(track.displayArtist) · \(track.albumTitle)")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    LikeSongButton(
                        liked: model.isLiked(track: track),
                        touchSize: 44,
                        iconSize: 22,
                        unlikedTint: PTColor.dim.opacity(0.70),
                        identifier: "music.like",
                        onToggle: { _ = model.toggleLike(track: track) }
                    )
                }

                if music.pausedForVideo {
                    Text("Paused for a video")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(PTColor.warn)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(PTColor.raised, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line, lineWidth: 1))
                        .padding(.top, 2)
                        .accessibilityIdentifier("music.pausedForVideo")
                }
                if let err = music.errorMessage {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(PTColor.bad)
                        .lineLimit(2)
                        .multilineTextAlignment(.center)
                }
            }
            .padding(.horizontal, 24)

            Spacer(minLength: 14)

            // Wave 1 #2: Signal-Weave Scrubber + Overcast Seek-Undo Pill (Prototype 5)
            VStack(spacing: 4) {
                ZStack(alignment: .top) {
                    SignalWeaveScrubber(
                        positionMs: music.positionMs,
                        durationMs: music.durationMs,
                        cachedFraction: cachedFraction(for: track),
                        scrubbing: $scrubbing,
                        scrubMs: $scrubMs,
                        onCommitSeek: { originMs, targetMs in
                            music.seek(targetMs)
                            if abs(targetMs - originMs) >= 15_000 {
                                scheduleSeekUndo(previousMs: originMs)
                            }
                        }
                    )
                    .accessibilityIdentifier("music.seek")

                    if let previousMs = seekUndoPreviousMs, !scrubbing {
                        Button {
                            seekUndoTask?.cancel()
                            music.seek(previousMs)
                            withAnimation(.snappy(duration: 0.2)) {
                                seekUndoPreviousMs = nil
                            }
                        } label: {
                            Label("Jump back to \(clock(previousMs))", systemImage: "arrow.uturn.backward")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .adaptiveGlass(in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .offset(y: -34)
                        .accessibilityLabel("Jump back to \(clock(previousMs))")
                        .accessibilityIdentifier("music.seekUndo")
                        .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                }
                .animation(.snappy(duration: 0.22), value: seekUndoPreviousMs)

                HStack {
                    Text(clock(scrubbing ? scrubMs : music.positionMs))
                    Spacer()
                    Text(music.durationMs > 0 ? clock(music.durationMs) : "--:--")
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(PTColor.dim)
            }
            .padding(.horizontal, 24)
            .onChange(of: music.currentTrack?.entry.key) { _, _ in
                seekUndoTask?.cancel()
                seekUndoPreviousMs = nil
            }
            .onDisappear {
                seekUndoTask?.cancel()
            }

            Spacer(minLength: 12)

            // Transport controls
            HStack(spacing: 18) {
                Button { music.toggleShuffle() } label: {
                    Image(systemName: "shuffle")
                        .font(.title3)
                        .foregroundStyle(music.shuffle ? PTColor.brandHover : PTColor.dim)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Shuffle")
                .accessibilityValue(music.shuffle ? "On" : "Off")
                .accessibilityIdentifier("music.shuffle")

                Button { music.previous() } label: {
                    Image(systemName: "backward.fill")
                        .font(.title2)
                        .foregroundStyle(PTColor.ink)
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel("Previous")
                .accessibilityIdentifier("music.prev")

                Button { music.togglePlayPause() } label: {
                    Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 66, height: 66)
                        .background(PTColor.pearl, in: Circle())
                }
                .accessibilityLabel(music.isPlaying ? "Pause" : "Play")
                .accessibilityIdentifier("music.play")

                Button { music.next() } label: {
                    Image(systemName: "forward.fill")
                        .font(.title2)
                        .foregroundStyle(PTColor.ink)
                        .frame(width: 48, height: 48)
                }
                .accessibilityLabel("Next")
                .accessibilityIdentifier("music.next")

                Button { music.cycleRepeat() } label: {
                    Image(systemName: music.repeatMode.icon)
                        .font(.title3)
                        .foregroundStyle(music.repeatMode == .off ? PTColor.dim : PTColor.brandHover)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Repeat")
                .accessibilityValue(music.repeatMode.label)
                .accessibilityIdentifier("music.repeat")
            }

            Spacer(minLength: 12)
        }
    }

    @ViewBuilder
    private func queueBody(track: TrackRow) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            // Compact pinned current-track mini header while browsing queue
            HStack(spacing: 12) {
                SongArtworkThumbnail(
                    hue: track.hue,
                    seed: track.seed,
                    monogram: track.monogramText,
                    artURL: model.discoverImageURL(track.artURL),
                    cornerRadius: 8
                )
                .frame(width: 46, height: 46)
                VStack(alignment: .leading, spacing: 2) {
                    Text(track.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    Text(track.displayArtist)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer()
                Button { music.togglePlayPause() } label: {
                    Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                        .font(.body.weight(.bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 38, height: 38)
                        .background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(.plain)
            }
            .padding(12)
            .background(Color.white.opacity(0.06), in: RoundedRectangle(cornerRadius: PTRadius.card))
            .padding(.horizontal, 20)
            .padding(.top, 8)

            HStack {
                Text("Up next")
                    .font(.headline)
                    .foregroundStyle(PTColor.ink)
                Spacer()
                if !music.upNextTracks.isEmpty {
                    Button("Clear") { music.clearUpNext() }
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PTColor.dim)
                        .accessibilityIdentifier("music.clearUpNext")
                }
            }
            .padding(.horizontal, 20)

            if music.upNextTracks.isEmpty {
                Spacer()
                Text("Nothing else is lined up after this track.")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                    .frame(maxWidth: .infinity, alignment: .center)
                Spacer()
            } else {
                ScrollView {
                    LazyVStack(spacing: 0) {
                        ForEach(music.upNextTracks, id: \.orderIndex) { item in
                            HStack(spacing: 12) {
                                Button { music.playOrderIndex(item.orderIndex) } label: {
                                    HStack(spacing: 12) {
                                        SongArtworkThumbnail(
                                            hue: item.track.hue,
                                            seed: item.track.seed,
                                            monogram: item.track.monogramText,
                                            artURL: model.discoverImageURL(item.track.artURL),
                                            cornerRadius: 6
                                        )
                                        .frame(width: 38, height: 38)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(item.track.title)
                                                .font(.subheadline)
                                                .foregroundStyle(PTColor.ink)
                                                .lineLimit(1)
                                            Text(item.track.displayArtist)
                                                .font(.caption)
                                                .foregroundStyle(PTColor.dim)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                    }
                                    .padding(.vertical, 9)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)

                                Button { music.removeFromQueue(atOrderIndex: item.orderIndex) } label: {
                                    Image(systemName: "xmark")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PTColor.dim)
                                        .frame(width: 34, height: 38)
                                }
                                .accessibilityLabel("Remove \(item.track.title) from Up next")
                                .accessibilityIdentifier("music.remove.\(item.orderIndex)")
                            }
                            PTDivider()
                        }
                    }
                    .padding(.horizontal, 20)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

// MARK: - Wave 1 #2: Signal-Weave Scrubber

private enum FineJogTier: Equatable {
    case full
    case half
    case quarter

    var multiplier: Double {
        switch self {
        case .full: return 1.0
        case .half: return 0.5
        case .quarter: return 0.25
        }
    }

    var badge: String? {
        switch self {
        case .full: return nil
        case .half: return "0.5×"
        case .quarter: return "0.25×"
        }
    }
}

private struct SignalWeaveScrubber: View {
    let positionMs: Double
    let durationMs: Double
    let cachedFraction: Double
    @Binding var scrubbing: Bool
    @Binding var scrubMs: Double
    let onCommitSeek: (_ originMs: Double, _ targetMs: Double) -> Void

    @State private var jogTier: FineJogTier = .full
    @State private var anchorX: CGFloat = 0
    @State private var anchorMs: Double = 0
    @State private var scrubOriginMs: Double = 0

    private var canScrub: Bool { durationMs > 0 }

    private var displayedMs: Double {
        guard durationMs > 0 else { return 0 }
        let raw = scrubbing ? scrubMs : positionMs
        return min(durationMs, max(0, raw))
    }

    private var progressFraction: Double {
        guard durationMs > 0 else { return 0 }
        return min(1.0, max(0.0, displayedMs / durationMs))
    }

    private var clampedCacheFraction: Double {
        min(1.0, max(progressFraction, cachedFraction))
    }

    var body: some View {
        GeometryReader { geo in
            let trackWidth = max(1, geo.size.width)
            let thumbX = trackWidth * CGFloat(progressFraction)
            let loupeX = min(max(44, thumbX), trackWidth - 44)

            ZStack(alignment: .leading) {
                // Base hairline rail (3pt)
                Capsule()
                    .fill(Color.white.opacity(0.14))
                    .frame(height: 3)

                // Verified cached/buffered region ahead of playhead at 28% Pearl
                if clampedCacheFraction > progressFraction {
                    Capsule()
                        .fill(PTColor.pearl.opacity(0.28))
                        .frame(width: trackWidth * CGFloat(clampedCacheFraction), height: 3)
                }

                // Active Pearl playhead fill
                Capsule()
                    .fill(PTColor.pearl)
                    .frame(width: max(0, thumbX), height: scrubbing ? 4 : 3)

                // Tactile thumb dot
                Circle()
                    .fill(PTColor.pearl)
                    .frame(width: scrubbing ? 13 : 9, height: scrubbing ? 13 : 9)
                    .offset(x: thumbX - (scrubbing ? 6.5 : 4.5))
                    .animation(.snappy(duration: 0.14), value: scrubbing)

                // Floating Time Loupe 44pt above thumb while scrubbing
                if scrubbing {
                    HStack(spacing: 5) {
                        Text(clock(scrubMs))
                            .font(.caption.weight(.bold).monospacedDigit())
                            .foregroundStyle(PTColor.pearlInk)
                        if let badge = jogTier.badge {
                            Text(badge)
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .foregroundStyle(PTColor.pearlInk.opacity(0.75))
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(PTColor.pearl, in: Capsule())
                    .position(x: loupeX, y: -22)
                    .transition(.opacity.combined(with: .scale(scale: 0.92)))
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard canScrub else { return }
                        if !scrubbing {
                            scrubbing = true
                            jogTier = .full
                            scrubOriginMs = positionMs
                            let startFraction = min(1.0, max(0.0, Double(value.startLocation.x / trackWidth)))
                            let initialMs = startFraction * durationMs
                            scrubMs = initialMs
                            anchorX = value.startLocation.x
                            anchorMs = initialMs
                            #if canImport(UIKit)
                            let gen = UIImpactFeedbackGenerator(style: .light)
                            gen.impactOccurred()
                            #endif
                        }

                        let upwardPull = max(0, value.startLocation.y - value.location.y)
                        let nextTier: FineJogTier = {
                            if upwardPull >= 76 { return .quarter }
                            if upwardPull >= 36 { return .half }
                            return .full
                        }()

                        if nextTier != jogTier {
                            anchorX = value.location.x
                            anchorMs = scrubMs
                            jogTier = nextTier
                            #if canImport(UIKit)
                            let gen = UIImpactFeedbackGenerator(style: .light)
                            gen.impactOccurred()
                            #endif
                        }

                        if jogTier == .full {
                            let frac = min(1.0, max(0.0, Double(value.location.x / trackWidth)))
                            scrubMs = frac * durationMs
                        } else {
                            let deltaPx = Double(value.location.x - anchorX)
                            let deltaMs = (deltaPx / Double(trackWidth)) * durationMs * jogTier.multiplier
                            scrubMs = min(durationMs, max(0, anchorMs + deltaMs))
                        }
                    }
                    .onEnded { _ in
                        guard canScrub, scrubbing else {
                            scrubbing = false
                            jogTier = .full
                            return
                        }
                        let originMs = scrubOriginMs
                        let finalMs = scrubMs
                        scrubbing = false
                        jogTier = .full
                        onCommitSeek(originMs, finalMs)
                    }
            )
        }
        .frame(height: 44)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Playback position")
        .accessibilityValue("\(clock(displayedMs)) of \(durationMs > 0 ? clock(durationMs) : "unknown")")
        .accessibilityAdjustableAction { direction in
            guard canScrub else { return }
            let step: Double = 10_000
            switch direction {
            case .increment:
                onCommitSeek(positionMs, min(durationMs, positionMs + step))
            case .decrement:
                onCommitSeek(positionMs, max(0, positionMs - step))
            @unknown default:
                break
            }
        }
    }
}
