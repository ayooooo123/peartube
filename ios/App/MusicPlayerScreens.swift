import SwiftUI

// MARK: - Full Music Player Screen (Locked Now Playing Stage + Dedicated Up Next View)

@MainActor
struct MusicPlayerScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    @Environment(\.dismiss) private var dismiss

    @State private var scrubbing = false
    @State private var scrubMs: Double = 0
    @State private var showQueue = false
    @State private var dragOffset: CGFloat = 0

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

                    // Bottom bar: Queue toggle + track position
                    HStack {
                        Text(music.positionLabel)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("music.positionLabel")

                        Spacer()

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
                    guard !showQueue, value.translation.height > 0,
                          abs(value.translation.height) > abs(value.translation.width) else { return }
                    dragOffset = value.translation.height
                }
                .onEnded { value in
                    guard !showQueue else { dragOffset = 0; return }
                    if value.translation.height > 120 || value.predictedEndTranslation.height > 260 {
                        dismiss()
                    } else {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
                            dragOffset = 0
                        }
                    }
                }
        )
    }

    @ViewBuilder
    private var ambientBackdrop: some View {
        let hue = Double(music.currentTrack?.hue ?? 258)
        ZStack {
            PTColor.bg.ignoresSafeArea()
            RadialGradient(
                stops: [
                    .init(color: Color.hsl(hue: hue, saturation: 0.58, lightness: 0.32).opacity(0.55), location: 0.0),
                    .init(color: Color.hsl(hue: hue + 36, saturation: 0.48, lightness: 0.16).opacity(0.28), location: 0.48),
                    .init(color: PTColor.bg, location: 1.0)
                ],
                center: UnitPoint(x: 0.5, y: 0.28),
                startRadius: 20,
                endRadius: 460
            )
            .ignoresSafeArea()
        }
    }

    @ViewBuilder
    private func nowPlayingBody(track: TrackRow) -> some View {
        VStack(spacing: 0) {
            Spacer(minLength: 10)

            // Artwork (scaled to fit cleanly without scrolling)
            SleeveView(hue: track.hue, seed: track.seed, monogram: track.monogramText, cornerRadius: 16)
                .frame(maxWidth: 310, maxHeight: 310)
                .shadow(color: .black.opacity(0.52), radius: 28, y: 14)
                .padding(.horizontal, 28)

            Spacer(minLength: 18)

            // Title, artist, status
            VStack(spacing: 5) {
                Text(track.title)
                    .font(.title2.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("music.title")
                Text("\(track.displayArtist) · \(track.albumTitle)")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                    .lineLimit(1)
                    .multilineTextAlignment(.center)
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

            Spacer(minLength: 16)

            // Seek slider + clocks
            VStack(spacing: 6) {
                let maxDuration = max(1, music.durationMs)
                Slider(
                    value: Binding(
                        get: { scrubbing ? scrubMs : min(music.positionMs, maxDuration) },
                        set: { scrubMs = $0 }
                    ),
                    in: 0...maxDuration
                ) { editing in
                    scrubbing = editing
                    if editing { scrubMs = music.positionMs }
                    else { music.seek(scrubMs) }
                }
                .tint(PTColor.pearl)
                .disabled(music.durationMs <= 0)
                .accessibilityLabel("Playback position")
                .accessibilityIdentifier("music.seek")

                HStack {
                    Text(clock(scrubbing ? scrubMs : music.positionMs))
                    Spacer()
                    Text(music.durationMs > 0 ? clock(music.durationMs) : "--:--")
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(PTColor.dim)
            }
            .padding(.horizontal, 24)

            Spacer(minLength: 14)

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
                SleeveView(hue: track.hue, seed: track.seed, monogram: track.monogramText, cornerRadius: 8)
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
                                        SleeveView(hue: item.track.hue, seed: item.track.seed, monogram: item.track.monogramText, cornerRadius: 6)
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
