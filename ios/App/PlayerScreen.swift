import SwiftUI

@MainActor
struct PlayerScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var player: NativePlayer
    @State private var controls = true
    @State private var scrubbing = false
    @State private var scrub: Double = 0
    @State private var info = false
    @State private var showQueue = false
    @State private var showChapters = false
    @State private var hideTask: Task<Void, Never>?
    @State private var dismissedSkipKeys: Set<String> = []
    private var entry: MediaEntry? { player.entry }

    private var isCurrentEpisode: Bool {
        guard let entry else { return false }
        if entry.seasonNumber != nil && entry.episodeNumber != nil { return true }
        if let queued = model.currentQueuedVideo, queued.season != nil && queued.episode != nil { return true }
        if let matched = CatalogText.matchIMDb(entry.mediaID), matched.season != nil && matched.episode != nil { return true }
        return false
    }

    private var isCurrentExternalVideo: Bool {
        guard let entry else { return false }
        return entry.key.hasPrefix("disc:") || (model.currentQueuedVideo?.isDiscoverVideo == true)
    }

    private var chapters: [PlayerChapter] {
        PlaybackContinuity.normalizeChapters(
            containerChapters: player.state.chapters,
            discoverChapters: isCurrentExternalVideo ? model.activeDiscoverChapters : [],
            durationMs: player.state.durationMs
        )
    }

    private var activeSkipPrompt: SkipPrompt? {
        guard player.state.error.isEmpty,
              !player.state.ended,
              model.pendingAutoAdvanceItem == nil,
              player.state.durationMs > 0 else { return nil }
        let chapters = self.chapters
        if let intro = PlaybackContinuity.detectSkipIntroPrompt(
            positionMs: player.state.positionMs,
            durationMs: player.state.durationMs,
            chapters: chapters,
            isEpisode: isCurrentEpisode
        ), !dismissedSkipKeys.contains(intro.key) {
            return intro
        }
        if let credits = PlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: player.state.positionMs,
            durationMs: player.state.durationMs,
            chapters: chapters,
            isEpisode: isCurrentEpisode,
            isExternalVideo: isCurrentExternalVideo,
            hasNext: model.hasNextQueuedVideo,
            nextTitle: model.nextQueuedVideo?.title
        ), !dismissedSkipKeys.contains(credits.key) {
            return credits
        }
        return nil
    }
    var body: some View {
        ZStack {
            PlayerSurface(player: player).ignoresSafeArea()
            Color.clear.contentShape(Rectangle()).ignoresSafeArea().onTapGesture {
                if player.state.playing && controls {
                    hideTask?.cancel()
                    controls = false
                } else {
                    reveal()
                }
            }
            if player.state.buffering && player.state.error.isEmpty { ProgressView().tint(.white).accessibilityIdentifier("player.buffering") }
            if !player.state.error.isEmpty {
                Text(player.state.error).foregroundStyle(PTColor.bad).padding().background(.black.opacity(0.8), in: RoundedRectangle(cornerRadius: 12)).padding().accessibilityIdentifier("player.error")
            }
            if controls || !player.state.playing || model.pendingAutoAdvanceItem != nil {
                playbackControls
                    .transition(.opacity)
                    .simultaneousGesture(TapGesture().onEnded { reveal() })
            }
            if let prompt = activeSkipPrompt {
                VStack {
                    Spacer(minLength: 0)
                    HStack {
                        Spacer(minLength: 0)
                        skipPromptPill(prompt)
                    }
                    .padding(.horizontal, 20)
                    .padding(.bottom, (controls || !player.state.playing) ? 116 : 36)
                }
                .transition(.move(edge: .trailing).combined(with: .opacity))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.black.ignoresSafeArea())
        .statusBarHidden(true)
        .persistentSystemOverlays(.hidden)
        .sheet(isPresented: $info) {
            PlayerInfoScreen(model: model, player: player)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showChapters) {
            PlayerChaptersSheet(model: model, player: player, chapters: chapters, frames: StoryboardFrameSource(storyboard: isCurrentExternalVideo ? model.activeDiscoverStoryboard : nil))
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showQueue) {
            VideoQueueSheet(model: model)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .onAppear { reveal() }
        .onDisappear {
            hideTask?.cancel()
            model.cancelVideoAutoAdvance()
        }
        .onChange(of: player.state.playing) { _, playing in
            if !playing { model.recordProgress(force: true) }
            reveal()
        }
        .onChange(of: player.state.ended) { wasEnded, isEnded in
            if isEnded && !wasEnded {
                model.handleVideoPlaybackEnded()
            } else if !isEnded {
                model.cancelVideoAutoAdvance(resetEndedKey: true)
            }
            reveal()
        }
        .onChange(of: player.entry?.key) { _, _ in
            dismissedSkipKeys = []
            model.cancelVideoAutoAdvance(resetEndedKey: true)
            reveal()
        }
        .onChange(of: info) { _, _ in reveal() }
        .onChange(of: showQueue) { _, _ in reveal() }
        .onChange(of: showChapters) { _, _ in reveal() }
    }
    private var playbackControls: some View {
        VStack(spacing: 0) {
            HStack {
                IconButton(title: "Back", icon: "chevron.left", identifier: "player.back") { model.closePlayback() }
                Text(entry?.title ?? "").font(.subheadline.bold()).lineLimit(1)
                Spacer(minLength: 0)
                if let ext = model.activeExternalPlayback, ext.canSaveToPearTube {
                    Button {
                        Task { await model.saveActiveExternalStream() }
                        reveal()
                    } label: {
                        HStack(spacing: 5) {
                            if model.activeExternalSaveBusy {
                                ProgressView().controlSize(.mini).tint(PTColor.brandOn)
                            } else {
                                Image(systemName: model.activeExternalSaved ? "checkmark.circle.fill" : "arrow.down.to.line")
                                    .font(.caption.weight(.bold))
                            }
                            Text(model.activeExternalSaved
                                 ? "Saved"
                                 : ((ext.homeRelayConfigured && !ext.isLocalTorrent) ? "Save to Home Relay" : "Save to PearTube"))
                                .font(.caption.weight(.semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(model.activeExternalSaved ? PTColor.ok : PTColor.brandOn)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            (model.activeExternalSaved ? PTColor.ok.opacity(0.22) : PTColor.brand.opacity(0.85)),
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .layoutPriority(1)
                    .disabled(model.activeExternalSaveBusy || model.activeExternalSaved)
                    .accessibilityIdentifier("player.saveToPearTube")
                }
                IconButton(title: "File info", icon: "info.circle", identifier: "player.info") { info = true }
                IconButton(title: "Play on a TV", icon: "tv", identifier: "player.cast") { model.chooseCast() }
            }
            Spacer(minLength: 4)
            HStack(spacing: model.hasNextQueuedVideo ? 28 : 36) {
                IconButton(title: "Back 10 seconds", icon: "gobackward.10", identifier: "player.skipBack") {
                    model.cancelVideoAutoAdvance(resetEndedKey: true)
                    player.skip(-10000)
                    reveal()
                }
                IconButton(title: player.state.ended ? "Play again" : player.state.playing ? "Pause" : "Play", icon: player.state.ended ? "arrow.counterclockwise" : player.state.playing ? "pause.fill" : "play.fill", identifier: "player.pause") {
                    if player.state.ended {
                        model.cancelVideoAutoAdvance(resetEndedKey: true)
                        player.seek(0)
                        player.play()
                    } else {
                        player.toggle()
                    }
                    reveal()
                }
                IconButton(title: "Forward 10 seconds", icon: "goforward.10", identifier: "player.skipForward") {
                    player.skip(10000)
                    reveal()
                }
                if model.hasNextQueuedVideo {
                    IconButton(title: "Next", icon: "forward.end.fill", identifier: "player.next") {
                        model.playNextInVideoQueue()
                        reveal()
                    }
                }
            }
            Spacer(minLength: 4)
            if let nextItem = model.pendingAutoAdvanceItem {
                upNextBanner(nextItem)
                    .padding(.bottom, 10)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            VStack(spacing: 0) {
                Slider(value: Binding(get: { scrubbing ? scrub : min(player.state.positionMs, max(1, player.state.durationMs)) }, set: { scrub = $0 }), in: 0...max(1, player.state.durationMs)) { editing in
                    scrubbing = editing
                    if editing {
                        model.cancelVideoAutoAdvance()
                        scrub = player.state.positionMs
                        hideTask?.cancel()
                    } else {
                        player.seek(scrub)
                        reveal()
                    }
                }
                .tint(PTColor.brand)
                .overlay { ChapterGaps(segments: ChapterNav.segments(chapters, durationMs: player.state.durationMs)) }
                .disabled(player.state.durationMs <= 0)
                .accessibilityIdentifier("player.seek")
                .accessibilityLabel("Playback position")
                HStack(spacing: 6) {
                    Text("\(scrubbing ? clock(scrub) : clock(player.state.positionMs)) / \(clock(player.state.durationMs))")
                        .font(.caption.monospacedDigit())
                        .accessibilityIdentifier("player.clock")
                        .accessibilityLabel("Playback clock \(clock(player.state.positionMs)) / \(clock(player.state.durationMs))")
                        .accessibilityValue("\(Int(player.state.positionMs)) milliseconds of \(Int(player.state.durationMs)) milliseconds")
                    Spacer(minLength: 4)
                    if !chapters.isEmpty {
                        let idx = ChapterNav.shownIndex(chapters, positionMs: player.state.positionMs)
                        Button {
                            showChapters = true
                            reveal()
                        } label: {
                            Text(idx >= 0 ? "Chapters · \(idx + 1) of \(chapters.count)" : "Chapters")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .lineLimit(1)
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .background(Color.white.opacity(0.18), in: Capsule())
                                .overlay(Capsule().strokeBorder(PTColor.overVideoEdge, lineWidth: PTStroke.hairline))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Chapters")
                        .accessibilityIdentifier("player.chapters")
                    }
                    if model.videoQueue.count > 1 || model.hasNextQueuedVideo {
                        Button {
                            showQueue = true
                            reveal()
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: model.videoQueueShuffle ? "shuffle" : "list.bullet")
                                    .font(.caption.weight(.semibold))
                                Text("Up Next (\(model.upcomingQueuedVideoCount))")
                                    .font(.caption.weight(.semibold).monospacedDigit())
                                    .lineLimit(1)
                            }
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(Color.white.opacity(0.18), in: Capsule())
                            .overlay(Capsule().strokeBorder(PTColor.overVideoEdge, lineWidth: PTStroke.hairline))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Up Next")
                        .accessibilityIdentifier("player.queue")
                    }
                    audioMenu
                    subtitleMenu
                }
            }
        }
        .padding(.horizontal, 20).padding(.top, 12).padding(.bottom, 20)
        .foregroundStyle(.white)
        .background(LinearGradient(colors: [.black.opacity(0.65), .clear, .black.opacity(0.75)], startPoint: .top, endPoint: .bottom).allowsHitTesting(false))
    }

    private func skipPromptPill(_ prompt: SkipPrompt) -> some View {
        HStack(spacing: 4) {
            Button {
                if prompt.actionIsNext {
                    model.playNextInVideoQueue()
                } else if let targetMs = prompt.targetMs {
                    dismissedSkipKeys.insert(prompt.key)
                    player.seek(targetMs)
                }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: prompt.actionIsNext ? "forward.end.fill" : "forward.fill")
                        .font(.caption.weight(.bold))
                    Text(prompt.label)
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                }
                .foregroundStyle(.white)
                .padding(.leading, 14)
                .padding(.trailing, 8)
                .padding(.vertical, 10)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("player.skipPrompt")

            Button {
                dismissedSkipKeys.insert(prompt.key)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(.white.opacity(0.72))
                    .frame(width: 30, height: 34)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss \(prompt.label)")
            .accessibilityIdentifier("player.skipPrompt.dismiss")
            .padding(.trailing, 4)
        }
        .background(Color.black.opacity(0.76), in: Capsule())
        .background(.ultraThinMaterial, in: Capsule())
        .overlay(Capsule().strokeBorder(PTColor.overVideoEdge, lineWidth: PTStroke.hairline))
        .shadow(color: .black.opacity(0.4), radius: 10, y: 4)
    }

    private func upNextBanner(_ item: VideoQueueItem) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text("Up next · \(max(1, model.pendingAutoAdvanceSeconds))s")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(PTColor.brandRing)
                Text(item.title)
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(2)
                if !item.subtitle.isEmpty {
                    Text(item.subtitle)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 8)
            HStack(spacing: 8) {
                Button("Play Now") {
                    model.playNextInVideoQueue()
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .accessibilityIdentifier("player.upNext.playNow")

                Button("Cancel") {
                    model.cancelVideoAutoAdvance()
                }
                .buttonStyle(PTQuietButtonStyle(compact: true))
                .accessibilityIdentifier("player.upNext.cancel")
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(PTColor.surface.opacity(0.95), in: RoundedRectangle(cornerRadius: PTRadius.card))
        .overlay(
            RoundedRectangle(cornerRadius: PTRadius.card)
                .strokeBorder(PTColor.brand.opacity(0.65), lineWidth: 1)
        )
        .accessibilityIdentifier("player.upNext.banner")
    }
    private var audioMenu: some View {
        Menu {
            Button("Audio Off") { player.audio(-1) }
            ForEach(player.state.tracks.filter { $0.kind == "audio" }) { track in
                Button { player.audio(track.stream) } label: { if Int(player.state.json.number("audio")) == track.stream && player.state.json["audio"] is NSNumber { Label(track.label, systemImage: "checkmark") } else { Text(track.label) } }
            }
        } label: { Image(systemName: "speaker.wave.2").frame(width: 44, height: 44) }.accessibilityLabel("Audio").accessibilityIdentifier("player.audio")
    }
    private var subtitleMenu: some View {
        Menu {
            Button("Subtitles Off") { player.subtitle(-1) }
            ForEach(player.state.tracks.filter { $0.kind == "subtitle" }) { track in
                Button { player.subtitle(track.stream) } label: { if Int(player.state.json.number("subtitle")) == track.stream && player.state.json["subtitle"] is NSNumber { Label(track.label, systemImage: "checkmark") } else { Text(track.label) } }
            }
        } label: { Image(systemName: "captions.bubble").frame(width: 44, height: 44) }.accessibilityLabel("Subtitles").accessibilityIdentifier("player.subtitles")
    }
    private func reveal() {
        controls = true; hideTask?.cancel()
        guard player.state.playing, !scrubbing, !info, !showQueue, !showChapters, model.pendingAutoAdvanceItem == nil else { return }
        hideTask = Task {
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            if player.state.playing && !scrubbing && !info && !showQueue && !showChapters && model.pendingAutoAdvanceItem == nil { withAnimation { controls = false } }
        }
    }
}

@MainActor
struct VideoQueueSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    private struct QueueRowEntry: Identifiable {
        let index: Int
        let position: Int
        let item: VideoQueueItem
        var id: UUID { item.queueUID }
    }

    private var upcomingEntries: [QueueRowEntry] {
        model.upcomingQueuedVideos.enumerated().map { offset, pair in
            QueueRowEntry(index: pair.index, position: offset, item: pair.item)
        }
    }

    private var earlierEntries: [QueueRowEntry] {
        guard let idx = model.videoQueueIndex, idx > 0 else { return [] }
        return (0..<min(idx, model.videoQueue.count)).enumerated().map { offset, i in
            QueueRowEntry(index: i, position: offset, item: model.videoQueue[i])
        }
    }

    var body: some View {
        let upcoming = upcomingEntries
        let earlier = earlierEntries
        let canShuffleUpcoming = upcoming.count >= 2
        let canClearUpcoming = !upcoming.isEmpty

        NavigationStack {
            List {
                Section {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 6) {
                            if model.videoQueueShuffle {
                                Label("Shuffle", systemImage: "shuffle")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.brandRing)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(PTColor.brand.opacity(0.20), in: Capsule())
                            }
                            Text(queueSummaryText(upcomingCount: upcoming.count))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                            Spacer(minLength: 0)
                        }

                        PTWrapLayout(spacing: 8, rowSpacing: 8) {
                            if model.videoQueueIndex == nil && !model.videoQueue.isEmpty {
                                Button {
                                    model.jumpToVideoQueue(index: 0)
                                    dismiss()
                                } label: {
                                    Label("Play Queue", systemImage: "play.fill")
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .accessibilityIdentifier("player.queue.playAll")
                            }

                            Button {
                                model.shuffleUpcomingVideoQueue()
                            } label: {
                                Label("Shuffle Upcoming", systemImage: "shuffle")
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true, active: model.videoQueueShuffle))
                            .disabled(!canShuffleUpcoming)
                            .accessibilityIdentifier("player.queue.shuffle")

                            Button {
                                model.clearUpcomingVideoQueue()
                            } label: {
                                Label("Clear", systemImage: "trash")
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .disabled(!canClearUpcoming)
                            .accessibilityIdentifier("player.queue.clear")
                        }
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(PTColor.surface)
                }

                if let current = model.currentQueuedVideo {
                    Section("Now Playing") {
                        HStack(spacing: 12) {
                            Image(systemName: "play.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.brandRing)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(current.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(2)
                                if !current.subtitle.isEmpty {
                                    Text(current.subtitle)
                                        .font(.caption)
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                }
                            }
                            Spacer(minLength: 4)
                            Text("Playing")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PTColor.brandRing)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(PTColor.brand.opacity(0.18), in: Capsule())
                        }
                        .padding(.vertical, 2)
                        .listRowBackground(PTColor.raised)
                    }
                }

                Section(model.videoQueueIndex == nil ? "Queued Videos" : "Up Next") {
                    if upcoming.isEmpty {
                        Text("No upcoming videos in the queue.")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                            .listRowBackground(PTColor.surface)
                    } else {
                        ForEach(upcoming) { row in
                            queueRow(index: row.index, item: row.item, badge: row.position == 0 ? "Next" : "\(row.position + 1)")
                        }
                    }
                }

                if !earlier.isEmpty {
                    Section("Earlier") {
                        ForEach(earlier) { row in
                            queueRow(index: row.index, item: row.item, badge: nil)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(PTColor.bg)
            .navigationTitle(model.videoQueueLabel.isEmpty ? "Up Next" : model.videoQueueLabel)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("player.queue.close")
                }
            }
        }
    }

    private func queueSummaryText(upcomingCount: Int) -> String {
        if model.videoQueueIndex == nil {
            return "\(plural(upcomingCount, "video", "videos")) queued"
        }
        return "\(plural(upcomingCount, "video", "videos")) remaining"
    }

    private func queueRow(index: Int, item: VideoQueueItem, badge: String?) -> some View {
        HStack(spacing: 10) {
            Button {
                model.jumpToVideoQueue(index: index)
                dismiss()
            } label: {
                HStack(spacing: 10) {
                    if let badge {
                        Text(badge)
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(badge == "Next" ? PTColor.bg : PTColor.dim)
                            .padding(.horizontal, badge == "Next" ? 7 : 0)
                            .padding(.vertical, badge == "Next" ? 2 : 0)
                            .frame(minWidth: 26)
                            .background(badge == "Next" ? PTColor.ok : Color.clear, in: Capsule())
                    } else {
                        Image(systemName: "clock.arrow.circlepath")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .frame(width: 26)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        let sourceBadge: String = {
                            if item.isDiscoverVideo {
                                return (item.discoverSource?.isEmpty == false ? (item.discoverSource ?? "Video") : "Video").capitalized
                            }
                            return item.isExternal ? "External / PearTube" : "Library"
                        }()
                        let metaParts = [
                            item.subtitle.isEmpty ? nil : item.subtitle,
                            sourceBadge
                        ].compactMap { $0 }
                        Text(metaParts.joined(separator: " · "))
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("player.queue.item.\(index)")

            Button {
                model.removeFromVideoQueue(index: index)
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.body)
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 32, height: 32)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(item.title)")
            .accessibilityIdentifier("player.queue.remove.\(index)")
        }
        .listRowBackground(PTColor.surface)
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            Button(role: .destructive) {
                model.removeFromVideoQueue(index: index)
            } label: {
                Label("Remove", systemImage: "trash")
            }
        }
    }
}

@MainActor
struct PlayerInfoScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var player: NativePlayer
    @Environment(\.dismiss) private var dismiss
    @State private var season = ""
    private var formats: [MediaEntry] { model.entries.filter { $0.mediaID == player.entry?.mediaID } }
    private var episodes: [MediaEntry] {
        guard let entry = player.entry, entry.episode != nil else { return [] }
        return Dictionary(grouping: model.entries.filter { $0.groupKey == entry.groupKey }, by: \.mediaID).values.compactMap(\.first).sorted { $0.episodeOrder < $1.episodeOrder }
    }
    private var seasons: [String] { Array(Set(episodes.map(\.season))).sorted() }
    var body: some View {
        NavigationStack {
            List {
                Section("File info") {
                    Text(player.entry?.title ?? "").font(.headline).accessibilityIdentifier("player.info.title")
                    LabeledContent("ID", value: player.entry?.mediaID ?? "")
                    LabeledContent("Size", value: bytes(player.entry?.size ?? 0))
                    LabeledContent("Duration", value: clock(player.state.durationMs))
                    LabeledContent("Picture", value: "\(Int(player.state.json.number("videoWidth"))) × \(Int(player.state.json.number("videoHeight")))")
                    LabeledContent("Decoder", value: player.state.json.string("videoDecoder"))
                    LabeledContent("Dropped Frames", value: String(Int(player.state.json.number("droppedFrames"))))
                    if player.state.durationMs > 0 { LabeledContent("Average Bitrate", value: String(format: "%.2f Mbps", (player.entry?.size ?? 0) * 8 / (player.state.durationMs / 1000) / 1000000)) }
                    if let entry = player.entry {
                        LabeledContent("Source", value: model.activeExternalPlayback.map { "External · \($0.provider.isEmpty ? "Provider" : $0.provider)" } ?? whereLabel(for: entry))
                        LabeledContent("Cached", value: bytes(entry.cachedBytes))
                        Text(entry.source).font(.caption.monospaced()).textSelection(.enabled)
                        if !entry.magnetURL.isEmpty { ShareLink("Share link", item: entry.magnetURL) }
                    }
                    if let ext = model.activeExternalPlayback, ext.canSaveToPearTube {
                        if ext.homeRelayConfigured && !ext.isLocalTorrent {
                            Button {
                                Task { await model.saveActiveExternalStream(target: "relay") }
                            } label: {
                                Label("Save to Home Relay", systemImage: "server.rack")
                            }
                            .disabled(model.activeExternalSaveBusy)
                            Button {
                                Task { await model.saveActiveExternalStream(target: "local") }
                            } label: {
                                Label("Save to PearTube on this device", systemImage: "arrow.down.to.line")
                            }
                            .disabled(model.activeExternalSaveBusy)
                        } else {
                            Button {
                                Task { await model.saveActiveExternalStream(target: "local") }
                            } label: {
                                Label(model.activeExternalSaved ? "Saved to PearTube" : "Save to PearTube", systemImage: model.activeExternalSaved ? "checkmark.circle.fill" : "arrow.down.to.line")
                            }
                            .disabled(model.activeExternalSaveBusy || model.activeExternalSaved)
                        }
                    }
                }
                Section("Audio") {
                    Button("Audio Off") { player.audio(-1) }.accessibilityIdentifier("player.audio.off")
                    ForEach(player.state.tracks.filter { $0.kind == "audio" }) { track in Button(track.label) { player.audio(track.stream) }.accessibilityIdentifier("player.audio.\(track.stream)") }
                }
                Section("Subtitles") {
                    Button("Subtitles Off") { player.subtitle(-1) }.accessibilityIdentifier("player.subtitles.off")
                    ForEach(player.state.tracks.filter { $0.kind == "subtitle" }) { track in Button(track.label) { player.subtitle(track.stream) }.accessibilityIdentifier("player.subtitles.\(track.stream)") }
                }
                Section("Versions · Keeps Your Position") {
                    ForEach(formats) { format in
                        Button { if format.key != player.entry?.key { model.switchFormat(format) } } label: {
                            HStack { VStack(alignment: .leading) { Text(format.title); Text(bytes(format.size)).font(.caption).foregroundStyle(PTColor.dim) }; Spacer(); if format.key == player.entry?.key { Image(systemName: "checkmark") } }
                        }.accessibilityIdentifier("player.format.\(format.key)")
                    }
                }
                if !episodes.isEmpty {
                    Section("Episodes") {
                        Picker("Season", selection: $season) { ForEach(seasons, id: \.self) { Text($0).tag($0) } }.accessibilityIdentifier("player.seasons")
                        ForEach(episodes.filter { $0.season == (season.isEmpty ? player.entry?.season ?? "" : season) }) { episode in
                            Button {
                                if episode.mediaID != player.entry?.mediaID {
                                    if let idx = model.videoQueue.firstIndex(where: { $0.entry?.key == episode.key || (!episode.mediaID.isEmpty && $0.entry?.mediaID == episode.mediaID) }) {
                                        model.jumpToVideoQueue(index: idx)
                                    } else {
                                        model.play(episode, localOnly: true)
                                    }
                                    season = episode.season
                                }
                            } label: {
                                HStack { Text(episode.episode ?? episode.title); Spacer(); Text(bytes(episode.size)).foregroundStyle(PTColor.dim); if episode.mediaID == player.entry?.mediaID { Image(systemName: "play.fill") } }
                            }.accessibilityIdentifier("player.episode.\(episode.key)")
                        }
                    }
                }
                Section("Native Player State") { Text(jsonText(player.state.json)).font(.caption.monospaced()).textSelection(.enabled) }
            }.navigationTitle("File info").toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("player.info.close") } }
        }.onAppear { season = player.entry?.season ?? "" }
    }
}

/// Gaps cut into the seek track between chapters. The slider keeps its own drag and accessibility.
private struct ChapterGaps: View {
    let segments: [(from: Double, to: Double, chapter: Int)]
    /// The slider thumb center never reaches the track ends; this matches its inset.
    private let thumbInset: CGFloat = 14

    var body: some View {
        GeometryReader { geo in
            let span = max(0, geo.size.width - thumbInset * 2)
            ForEach(Array(segments.dropFirst().enumerated()), id: \.offset) { _, seg in
                Rectangle()
                    .fill(Color.black.opacity(0.9))
                    .frame(width: 3, height: 8)
                    .position(x: thumbInset + span * seg.from, y: geo.size.height / 2)
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// One storyboard cell cropped from its sprite sheet, or the chapter number on a tint when there is no frame.
private struct ChapterFrameTile: View {
    let frame: ChapterFrame?
    let number: Int
    let baseURL: URL?
    var width: CGFloat = 112
    @State private var cell: UIImage?

    private var height: CGFloat {
        guard let frame, frame.width > 0 else { return width * 9 / 16 }
        return width * CGFloat(frame.height) / CGFloat(frame.width)
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            PTColor.brand.opacity(0.22)
            Text("\(number)")
                .font(.title3.weight(.bold).monospacedDigit())
                .foregroundStyle(PTColor.pearl)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            if let cell {
                Image(uiImage: cell).resizable().scaledToFill().frame(width: width, height: height).clipped()
            }
        }
        .frame(width: width, height: height, alignment: .topLeading)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityHidden(true)
        .task(id: frame) {
            guard let frame, let url = resolvedURL(frame.url) else { cell = nil; return }
            cell = await Self.loadCell(url: url, frame: frame)
        }
    }

    /// Decoded sprite sheets, shared by every tile; NSCache is thread-safe.
    nonisolated(unsafe) private static let sheets = NSCache<NSURL, UIImage>()

    /// Fetches and decodes the sheet off the main thread, then crops one cell, so a strip of tiles never
    /// decodes a full sheet per tile on the main thread.
    private static func loadCell(url: URL, frame: ChapterFrame) async -> UIImage? {
        let sheet: UIImage
        if let hit = sheets.object(forKey: url as NSURL) {
            sheet = hit
        } else {
            guard let (data, _) = try? await URLSession.shared.data(from: url) else { return nil }
            let decoded = await Task.detached(priority: .utility) { UIImage(data: data)?.preparingForDisplay() }.value
            guard let decoded else { return nil }
            sheets.setObject(decoded, forKey: url as NSURL)
            sheet = decoded
        }
        return await Task.detached(priority: .utility) { () -> UIImage? in
            guard let cg = sheet.cgImage, frame.cols > 0, frame.width > 0 else { return nil }
            // The relay may serve a larger sheet than the declared cell grid; scale the cell rect to it.
            let scale = CGFloat(cg.width) / CGFloat(frame.cols * frame.width)
            let rect = CGRect(
                x: CGFloat(frame.x) * scale,
                y: CGFloat(frame.y) * scale,
                width: CGFloat(frame.width) * scale,
                height: CGFloat(frame.height) * scale
            ).integral.intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
            guard !rect.isEmpty, let crop = cg.cropping(to: rect) else { return nil }
            return UIImage(cgImage: crop)
        }.value
    }

    private func resolvedURL(_ raw: String) -> URL? {
        if raw.hasPrefix("/") { return baseURL?.appendingPathComponent(String(raw.dropFirst())) }
        return URL(string: raw)
    }
}

/// Design A: the Now card, a filmstrip of chapter frames, and the full list behind See all.
@MainActor
struct PlayerChaptersSheet: View {
    @ObservedObject var model: AppModel
    @ObservedObject var player: NativePlayer
    let chapters: [PlayerChapter]
    let frames: ChapterFrameSource
    @Environment(\.dismiss) private var dismiss
    @State private var showAll = false
    @State private var showWatched = false

    private var durationMs: Double { player.state.durationMs }
    private var positionMs: Double { player.state.positionMs }
    private var furthestMs: Double {
        let key = player.entry?.key ?? ""
        return max(positionMs, model.furthestPositions[key]?.ms ?? 0)
    }

    var body: some View {
        let current = ChapterNav.currentIndex(chapters, positionMs: positionMs)
        let shown = ChapterNav.shownIndex(chapters, positionMs: positionMs)
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if shown >= 0 { nowCard(shown, mode: ChapterNav.nowMode(chapters, positionMs: positionMs)) }
                if showAll { fullList(current) } else { filmstrip(current) }
            }
            .padding(20)
        }
        .background(PTColor.surface)
        .foregroundStyle(PTColor.ink)
        .accessibilityIdentifier("player.chaptersSheet")
    }

    private func seek(_ chapter: PlayerChapter) {
        player.seek(chapter.startMs)
        dismiss()
    }

    private func endsAt(_ remainingMs: Double) -> String {
        Date().addingTimeInterval(remainingMs / 1000).formatted(date: .omitted, time: .shortened)
    }

    private func progressBar(_ fraction: Double) -> some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(PTColor.line)
                Capsule().fill(PTColor.brand).frame(width: geo.size.width * CGFloat(min(1, max(0, fraction))))
            }
        }
        .frame(height: 3)
        .accessibilityHidden(true)
    }

    /// NOW while the position is inside a chapter; UP NEXT in uncovered time before one; ENDED after the last.
    private func nowCard(_ idx: Int, mode: ChapterNav.NowMode) -> some View {
        let ch = chapters[idx]
        let end = ChapterNav.endMs(ch, durationMs: durationMs)
        let len = max(1, end - ch.startMs)
        let left = max(0, end - positionMs)
        let pill: String
        let status: String
        switch mode {
        case .now:
            pill = "NOW"
            status = "\(clock(left)) left · ends \(endsAt(left))"
        case .upNext:
            pill = "UP NEXT"
            status = "Starts in \(clock(max(0, ch.startMs - positionMs)))"
        case .ended:
            pill = "ENDED"
            status = "Ended"
        }
        let next = mode == .upNext ? ch : (idx + 1 < chapters.count ? chapters[idx + 1] : nil)
        return HStack(alignment: .top, spacing: 12) {
            ChapterFrameTile(frame: frames.frameFor(ch, durationMs: durationMs), number: idx + 1, baseURL: model.apiBaseURL)
            VStack(alignment: .leading, spacing: 4) {
                Text("\(pill) · \(idx + 1) of \(chapters.count)")
                    .font(.caption2.weight(.bold)).foregroundStyle(PTColor.pearl)
                Text(ch.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                if mode == .now { progressBar((positionMs - ch.startMs) / len) }
                Text(status)
                    .font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim)
            }
            Spacer(minLength: 0)
            if let next {
                Button { seek(next) } label: {
                    Text("Next ⏭ \(clock(next.startMs))")
                        .font(.caption.weight(.semibold).monospacedDigit())
                        .padding(.horizontal, 10).padding(.vertical, 7)
                        .background(PTColor.raised, in: Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("player.chapterNext")
            }
        }
        .padding(12)
        .background(PTColor.raised.opacity(0.6), in: RoundedRectangle(cornerRadius: PTRadius.card))
    }

    private func tagView(_ title: String) -> some View {
        Group {
            if let tag = PlaybackContinuity.chapterTag(title) {
                Text(tag).font(.caption2.weight(.bold))
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(PTColor.raised, in: Capsule())
                    .foregroundStyle(PTColor.dim)
            }
        }
    }

    private func filmstrip(_ current: Int) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Chapters").font(.headline)
                Spacer()
                Button("See all") { showAll = true }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.pearl)
                    .accessibilityIdentifier("player.chaptersSeeAll")
            }
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 10) {
                        ForEach(Array(chapters.enumerated()), id: \.offset) { idx, ch in
                            let end = ChapterNav.endMs(ch, durationMs: durationMs)
                            let watched = idx != current && ChapterNav.isWatched(ch, furthestMs: furthestMs, durationMs: durationMs)
                            Button { seek(ch) } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    ChapterFrameTile(frame: frames.frameFor(ch, durationMs: durationMs), number: idx + 1, baseURL: model.apiBaseURL, width: 128)
                                        .overlay(alignment: .bottomLeading) {
                                            Text(clock(ch.startMs))
                                                .font(.caption2.weight(.semibold).monospacedDigit())
                                                .padding(.horizontal, 5).padding(.vertical, 2)
                                                .background(Color.black.opacity(0.7), in: Capsule())
                                                .foregroundStyle(.white)
                                                .padding(5)
                                        }
                                        .overlay(alignment: .topTrailing) {
                                            if watched {
                                                Image(systemName: "checkmark")
                                                    .font(.caption2.weight(.bold))
                                                    .padding(4)
                                                    .background(Color.black.opacity(0.7), in: Circle())
                                                    .foregroundStyle(.white)
                                                    .padding(5)
                                            }
                                        }
                                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(idx == current ? PTColor.pearl : .clear, lineWidth: 2))
                                        .opacity(watched ? 0.55 : 1)
                                    Text("\(idx + 1) \(ch.title)").font(.caption.weight(.semibold)).lineLimit(2)
                                    HStack(spacing: 4) {
                                        Text(idx == current ? "\(clock(max(0, end - positionMs))) left" : clock(max(0, end - ch.startMs)))
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(idx == current ? PTColor.pearl : PTColor.dim)
                                        tagView(ch.title)
                                    }
                                    if idx == current { progressBar((positionMs - ch.startMs) / max(1, end - ch.startMs)) }
                                }
                                .frame(width: 128, alignment: .leading)
                            }
                            .buttonStyle(.plain)
                            .id(idx)
                            .accessibilityLabel("Chapter \(idx + 1), \(ch.title), \(clock(ch.startMs))\(watched ? ", watched" : "")")
                        }
                    }
                }
                .onAppear { if current >= 0 { proxy.scrollTo(current, anchor: .center) } }
            }
        }
    }

    private func fullList(_ current: Int) -> some View {
        let watchedPrefix = chapters.prefix { ChapterNav.isWatched($0, furthestMs: furthestMs, durationMs: durationMs) }.count
        let folded = min(watchedPrefix, max(0, current))
        let leftInTitle = max(0, durationMs - positionMs)
        let hours = Int(durationMs / 3_600_000)
        let mins = Int(durationMs.truncatingRemainder(dividingBy: 3_600_000) / 60_000)
        let total = hours > 0 ? "\(hours) h \(mins) min" : "\(mins) min"
        let longest = chapters.map { ChapterNav.endMs($0, durationMs: durationMs) - $0.startMs }.max() ?? 1
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("\(chapters.count) chapters · \(total) · \(clock(leftInTitle)) left").font(.subheadline.weight(.semibold))
                Spacer()
                Button("Close") { showAll = false }.font(.subheadline).foregroundStyle(PTColor.pearl)
            }
            if folded > 0 && !showWatched {
                HStack {
                    Text(folded == 1 ? "Chapter 1 watched" : "Chapters 1–\(folded) watched").font(.caption).foregroundStyle(PTColor.dim)
                    Spacer()
                    Button("Show") { showWatched = true }.font(.caption.weight(.semibold)).foregroundStyle(PTColor.pearl)
                }
                .padding(.vertical, 6)
            }
            ForEach(Array(chapters.enumerated()), id: \.offset) { idx, ch in
                if showWatched || idx >= folded {
                    let len = ChapterNav.endMs(ch, durationMs: durationMs) - ch.startMs
                    Button { seek(ch) } label: {
                        HStack(spacing: 12) {
                            ChapterFrameTile(frame: frames.frameFor(ch, durationMs: durationMs), number: idx + 1, baseURL: model.apiBaseURL, width: 96)
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text(ch.title).font(.subheadline.weight(idx == current ? .bold : .regular)).lineLimit(1)
                                    tagView(ch.title)
                                }
                                Text(idx == current
                                     ? "Playing · \(clock(max(0, ChapterNav.endMs(ch, durationMs: durationMs) - positionMs))) left"
                                     : "\(clock(ch.startMs)) · \(clock(len))")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(idx == current ? PTColor.pearl : PTColor.dim)
                                GeometryReader { geo in
                                    Capsule().fill(PTColor.line)
                                        .frame(width: geo.size.width * CGFloat(max(0.04, len / max(1, longest))), height: 3)
                                }
                                .frame(height: 3)
                            }
                            Spacer(minLength: 0)
                            if ChapterNav.isWatched(ch, furthestMs: furthestMs, durationMs: durationMs) {
                                Image(systemName: "checkmark").font(.caption.weight(.bold)).foregroundStyle(PTColor.dim)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Chapter \(idx + 1), \(ch.title), \(clock(ch.startMs))")
                }
            }
        }
    }
}
