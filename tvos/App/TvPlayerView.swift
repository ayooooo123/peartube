import AVFoundation
import SwiftUI
import TVPlayerUI

/// The app supplies the clock, title and chapter-aware scrubber. The library owns all transport controls.
struct TvPlaybackHUD<Preview: View, Timeline: View>: View {
    @ObservedObject var presentation: TVPlayer
    let title: String
    @ObservedObject var clock: TvClockTicker
    let remainingMs: Int64
    let transport: TVTransport
    @ViewBuilder var preview: () -> Preview
    @ViewBuilder var timeline: () -> Timeline

    var body: some View {
        VStack {
            HStack {
                Spacer(minLength: 0)
                VStack(alignment: .trailing, spacing: 4) {
                    Text(clock.wallClockText)
                        .font(.system(size: 26, weight: .bold))
                        .foregroundStyle(.white)
                    if let ends = clock.endsAtText(remainingMs: remainingMs) {
                        Text(ends)
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(TvColor.ink.opacity(0.86))
                    }
                }
            }
            .padding(.top, 46)

            Spacer()

            VStack(spacing: 24) {
                preview()
                HStack(alignment: .firstTextBaseline, spacing: 40) {
                    Text(title)
                        .font(.system(size: 48, weight: .bold))
                        .foregroundStyle(.white)
                    Spacer(minLength: 0)
                    if !presentation.moreOpen {
                        Text("Back twice to browse")
                            .font(.system(size: 26, weight: .semibold))
                            .foregroundStyle(TvColor.ink.opacity(0.78))
                            .fixedSize()
                    }
                }
                .lineLimit(1)
                transport.buttonStyle(TvPlayerButtonStyle())
                timeline()
            }
            .padding(.bottom, 48)
        }
        .padding(.horizontal, 80)
        .background(
            LinearGradient(
                stops: [
                    .init(color: Color.black.opacity(0.72), location: 0.0),
                    .init(color: .clear, location: 0.28),
                    .init(color: .clear, location: 0.65),
                    .init(color: Color.black.opacity(0.84), location: 1.0)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()
        )
    }
}

/// Dark pill that turns pearl inside a lilac ring. The ring is an overlay, so focus moves no neighbour.
struct TvPlayerButtonStyle: ButtonStyle {
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 26, weight: .semibold))
            .foregroundStyle(isFocused ? TvColor.pearlInk : TvColor.ink)
            .padding(.horizontal, 28)
            .padding(.vertical, 18)
            .background(isFocused ? TvColor.pearl : TvColor.raised.opacity(0.92), in: Capsule())
            .overlay {
                if isFocused { Capsule().strokeBorder(TvColor.brandRing, lineWidth: 5).padding(-9) }
            }
            .opacity(configuration.isPressed ? 0.85 : 1)
    }
}

/// Hardware-accelerated full-screen tvOS AVPlayer surface with YouTube TV / Apple TV+ Quick-Seek Overlay,
/// progressive Siri Remote step acceleration, live `Ends at` HUD, and Stream & Decoder Info sheet.
struct TvPlayerView: View {
    let session: TvPlaybackSession
    @ObservedObject var clock: TvClockTicker
    enum Exit { case stop, end, failure }

    @ObservedObject var presentation: TVPlayer
    let obscured: Bool
    // The queue can finish hydrating after the AVPlayer end observer is installed.
    let nextQueuedItem: () -> TvVideoQueueItem?
    let onPlayNext: () -> Void
    let onProgress: (Int64, Int64) -> Void
    let onClose: (Exit) -> Void
    var onControllerAttach: (TvPlayerController?) -> Void = { _ in }
    /// Furthest position ever reached in this title; chapter watched marks read it.
    var furthestMs: Int64 = 0
    /// Frames for chapter tiles in the rail and the scrub preview; tvOS has the fallback only for now.
    var frameSource: any TvChapterFrameSource = TvFallbackFrameSource()
    /// Nil hides Sources. The search returns nil when the relay did not answer.
    var loadSources: (() async -> [TvStreamCandidate]?)? = nil
    var onSelectSource: (TvStreamCandidate, Int64) -> Void = { _, _ in }

    private enum Sheet { case info, audio, subtitles, sources }

    private enum PlayerFocusTarget: Hashable {
        case skipPrimary
        case skipDismiss
        case upNextPlayNow
        case upNextCancel
        case scrubBar
        case failedBack
    }

    @StateObject private var controller = TvPlayerController()
    @FocusState private var focusedTarget: PlayerFocusTarget?
    @State private var hudVisible = true
    @State private var sheet: Sheet?
    /// Nil while the search runs.
    @State private var sources: [TvStreamCandidate]?
    @State private var sourcesUnanswered = false
    @State private var quickSeekDeltaMs: Int64 = 0
    @State private var quickSeekTargetMs: Int64 = 0
    @State private var quickSeekVisible = false
    @State private var quickSeekTapCount = 0
    @State private var quickSeekCommitTask: Task<Void, Never>?
    @State private var hudAutoHideTask: Task<Void, Never>?
    @State private var dismissedSkipKeys: Set<String> = []
    @State private var upNextCountdown: Int? = nil
    @State private var upNextTask: Task<Void, Never>?
    @State private var showChapterRail = false
    /// Design C chapter-snap scrub on the HUD seek bar: a target that commits only on Select.
    @State private var scrubPendingMs: Double? = nil
    @State private var scrubLastPressAt: Date? = nil
    @State private var scrubHeldPresses = 0

    private var chapters: [TvPlayerChapter] {
        TvPlaybackContinuity.normalizeChapters(controller.chapters, durationMs: Double(controller.durationMs))
    }

    /// With two or more chapters, Down on the hidden stage or the HUD transport opens the chapter rail, and
    /// ◀/▶ on the HUD seek bar snaps chapter by chapter.
    private var hasChapters: Bool { chapters.count >= 2 && controller.durationMs > 0 }

    private var isEpisode: Bool {
        session.mediaType.lowercased() == "series" || (session.season != nil && session.episode != nil)
    }

    private var isExternalVideo: Bool {
        session.kind == "external_video"
    }

    private var activeSkipPrompt: TvSkipPrompt? {
        guard sheet == nil,
              !showChapterRail,
              upNextCountdown == nil,
              !controller.failed,
              controller.durationMs > 0 else { return nil }
        let posMs = Double(controller.positionMs)
        let durMs = Double(controller.durationMs)
        let chapters = self.chapters
        if let intro = TvPlaybackContinuity.detectSkipIntroPrompt(
            positionMs: posMs,
            durationMs: durMs,
            chapters: chapters,
            isEpisode: isEpisode
        ), !dismissedSkipKeys.contains(intro.key) {
            return intro
        }
        let next = nextQueuedItem()
        if let credits = TvPlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: posMs,
            durationMs: durMs,
            chapters: chapters,
            isEpisode: isEpisode,
            isExternalVideo: isExternalVideo,
            hasNext: next != nil,
            nextTitle: next?.displayTitle
        ), !dismissedSkipKeys.contains(credits.key) {
            return credits
        }
        return nil
    }

    var body: some View {
        TVPlayerStage(
            presentation: presentation,
            player: controller.player,
            title: session.title,
            playing: controller.isPlaying,
            buffering: controller.isBuffering,
            positionMs: controller.positionMs,
            durationMs: controller.durationMs,
            obscured: obscured,
            onToggle: { controller.togglePlayPause() },
            onClose: { onClose(.stop) }
        ) {
            if !presentation.minimized { fullscreenOverlay }
        }
        .onChange(of: presentation.minimized) { _, minimized in
            if minimized {
                focusedTarget = nil
                hudAutoHideTask?.cancel()
            } else if upNextCountdown == nil {
                hudVisible = true
                scheduleHudAutoHide()
            }
        }
        .onAppear {
            onControllerAttach(controller)
            controller.onBack = handleExit
            controller.open(
                urlString: session.streamUrl,
                startPositionMs: session.startPositionMs,
                onPeriodicProgress: onProgress,
                onEnded: handlePlaybackEnded,
                onFailure: { onClose(.failure) }
            )
            scheduleHudAutoHide()
        }
        .onDisappear {
            onControllerAttach(nil)
            quickSeekCommitTask?.cancel()
            hudAutoHideTask?.cancel()
            cancelUpNextCountdown()
            controller.stop()
        }
    }

    private var fullscreenOverlay: some View {
        ZStack {
            // Focus rests here while the controls are hidden. On the container, even
            // focusable(false) stops the remote from moving between the buttons inside it.
            Color.clear.contentShape(Rectangle())
                .focusable(!hudVisible && sheet == nil && !showChapterRail && activeSkipPrompt == nil && upNextCountdown == nil && !controller.failed)

            // Quick-Seek Overlay (shown when tapping Left/Right while full HUD is hidden)
            if quickSeekVisible && !hudVisible {
                VStack {
                    Spacer()
                    VStack(spacing: 14) {
                        Text(TvClockLogic.formatSeekDelta(quickSeekDeltaMs))
                            .font(.system(size: 32, weight: .heavy, design: .rounded))
                            .foregroundStyle(TvColor.pearlInk)
                            .padding(.horizontal, 26)
                            .padding(.vertical, 10)
                            .background(TvColor.pearl, in: Capsule())

                        let dur = max(1, controller.durationMs)
                        TvSegmentedSeekBar(
                            fraction: Double(controller.positionMs) / Double(dur),
                            pendingFraction: Double(quickSeekTargetMs) / Double(dur),
                            segments: TvChapterNav.segments(chapters, durationMs: Double(controller.durationMs))
                        )
                        .frame(height: 8)

                        HStack {
                            Text("\(TvClockLogic.formatClock(quickSeekTargetMs)) / \(TvClockLogic.formatClock(controller.durationMs))")
                                .font(.system(size: 22, weight: .bold))
                                .foregroundStyle(.white)
                            Spacer()
                            if let ends = clock.endsAtText(remainingMs: max(0, controller.durationMs - quickSeekTargetMs)) {
                                Text(ends)
                                    .font(.system(size: 22, weight: .semibold))
                                    .foregroundStyle(TvColor.ink.opacity(0.9))
                            }
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.bottom, 54)
                }
                .transition(.opacity)
            }

            if hudVisible && !controller.failed {
                TvPlaybackHUD(
                    presentation: presentation, title: session.title,
                    clock: clock, remainingMs: max(0, controller.durationMs - controller.positionMs),
                    transport: TVTransport(
                        presentation: presentation,
                        playing: controller.isPlaying,
                        main: mainActions,
                        extra: [TVPlayerAction("Info") { sheet = .info }],
                        onToggle: {
                            controller.togglePlayPause()
                            scheduleHudAutoHide()
                        },
                        onSkip: { deltaMs in
                            controller.seekBy(deltaMs: deltaMs)
                            scheduleHudAutoHide()
                        },
                        onStop: { onClose(.stop) },
                        onInteraction: scheduleHudAutoHide
                    )
                ) {
                    if let pending = scrubPendingMs { scrubPreview(targetMs: pending) }
                } timeline: {
                    // Down from a button reaches the seek bar, then the chapter rail.
                    scrubBar
                }
                .disabled(showChapterRail || sheet != nil || upNextCountdown != nil)
            }

            // Focusable Skip Intro / Skip Credits floating pill (visible even when HUD is hidden)
            if let prompt = activeSkipPrompt {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        HStack(spacing: 12) {
                            Button {
                                triggerSkipPrompt(prompt)
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: prompt.actionIsNext ? "forward.end.fill" : "forward.fill")
                                        .font(.system(size: 20, weight: .bold))
                                    Text(prompt.label)
                                        .font(.system(size: 22, weight: .bold))
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))
                            .focused($focusedTarget, equals: .skipPrimary)

                            Button("Dismiss") {
                                dismissedSkipKeys.insert(prompt.key)
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                            .focused($focusedTarget, equals: .skipDismiss)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                        .background(TvColor.surface.opacity(0.88), in: Capsule())
                        .overlay(Capsule().strokeBorder(TvColor.overVideoEdge, lineWidth: TvStroke.hairline))
                        .focusSection()
                    }
                    .padding(.horizontal, 80)
                    .padding(.bottom, hudVisible ? 330 : 54)
                }
                .transition(.opacity)
            }

            // 5-second Up Next countdown overlay when an episode finishes
            if let countdown = upNextCountdown, let nextItem = nextQueuedItem() {
                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        VStack(alignment: .leading, spacing: 18) {
                            Text("UP NEXT · \(max(1, countdown))s")
                                .font(.system(size: 20, weight: .heavy))
                                .tracking(1.2)
                                .foregroundStyle(TvColor.brand)
                            Text("Up Next: \(nextItem.displayTitle)")
                                .font(.system(size: 30, weight: .bold))
                                .foregroundStyle(.white)
                                .lineLimit(2)
                            HStack(spacing: 16) {
                                Button("Play Now") {
                                    playNextEpisodeNow()
                                }
                                .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))
                                .focused($focusedTarget, equals: .upNextPlayNow)

                                Button("Cancel") {
                                    cancelUpNextCountdown()
                                    onClose(.stop)
                                }
                                .buttonStyle(TvActionPillButtonStyle(compact: true))
                                .focused($focusedTarget, equals: .upNextCancel)
                            }
                        }
                        .padding(32)
                        .frame(maxWidth: 640, alignment: .leading)
                        .background(TvColor.surface.opacity(0.94), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).strokeBorder(TvColor.brand.opacity(0.65), lineWidth: 1.5))
                        .focusSection()
                    }
                    .padding(.horizontal, 80)
                    .padding(.bottom, 64)
                }
                .transition(.opacity)
            }

            if showChapterRail {
                TvChapterRailOverlay(
                    chapters: chapters,
                    positionMs: Double(controller.positionMs),
                    durationMs: Double(controller.durationMs),
                    furthestMs: Double(max(furthestMs, controller.positionMs)),
                    frameSource: frameSource,
                    clock: clock,
                    onSeek: { ms in
                        showChapterRail = false
                        controller.seekTo(positionMs: Int64(ms))
                        scheduleHudAutoHide()
                    },
                    onDismiss: {
                        showChapterRail = false
                        scheduleHudAutoHide()
                    }
                )
            }

            switch sheet {
            case nil:
                EmptyView()
            case .info:
                TvPlayerInfoOverlay(session: session, controller: controller, onDismiss: closeSheet)
            case .audio:
                TvPlayerListOverlay(title: "Audio", rows: controller.audioTracks, onSelect: { row in
                    controller.selectAudio(row.id)
                    closeSheet()
                }, onDismiss: closeSheet)
            case .subtitles:
                TvPlayerListOverlay(title: "Subtitles", rows: controller.subtitleTracks, onSelect: { row in
                    controller.selectSubtitle(row.id)
                    closeSheet()
                }, onDismiss: closeSheet)
            case .sources:
                TvPlayerListOverlay(
                    title: "Sources",
                    emptyText: sourcesUnanswered ? "Your relay didn’t answer" : "No other sources found",
                    rows: sources?.enumerated().map { index, candidate in
                        TvPlayerListRow(id: index, title: candidate.title, detail: candidate.playerDetail, selected: false)
                    },
                    onSelect: { row in
                        guard let sources, sources.indices.contains(row.id) else { return }
                        closeSheet()
                        onSelectSource(sources[row.id], controller.positionMs)
                    },
                    onDismiss: closeSheet
                )
                .task {
                    sources = nil
                    guard let loadSources else { return }
                    let found = await loadSources()
                    guard !Task.isCancelled else { return }
                    sourcesUnanswered = found == nil
                    sources = found ?? []
                }
            }

            if controller.failed {
                VStack(spacing: 18) {
                    Text("Can’t play this file")
                        .font(.system(size: 36, weight: .heavy))
                        .foregroundStyle(.white)
                    Text(session.title)
                        .font(.system(size: 26, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                        .lineLimit(2)
                    Button("Back") { onClose(.stop) }
                        .buttonStyle(TvActionPillButtonStyle(primary: true))
                        .focused($focusedTarget, equals: .failedBack)
                        .onAppear { focusedTarget = .failedBack }
                        .padding(.top, 12)
                }
                .padding(.horizontal, 80)
            }
        }
        .onMoveCommand { direction in
            guard !hudVisible && sheet == nil && !showChapterRail && upNextCountdown == nil && !controller.failed else { return }
            switch direction {
            case .right:
                triggerQuickSeek(forward: true)
            case .left:
                triggerQuickSeek(forward: false)
            case .down where hasChapters:
                // Design C: Down opens the chapter rail; ◀/▶ there moves chapter by chapter, Select plays.
                commitQuickSeekNow()
                showChapterRail = true
            case .down, .up:
                commitQuickSeekNow()
                hudVisible = true
                scheduleHudAutoHide()
            @unknown default:
                break
            }
        }
        .onPlayPauseCommand {
            if controller.failed {
                return
            } else if upNextCountdown != nil {
                playNextEpisodeNow()
            } else if quickSeekVisible {
                commitQuickSeekNow()
            } else if scrubPendingMs != nil {
                commitScrub()
            } else {
                controller.togglePlayPause()
                hudVisible = true
                scheduleHudAutoHide()
            }
        }
        .onExitCommand(perform: handleExit)
        .onChange(of: activeSkipPrompt?.key, initial: true) { _, newKey in
            if newKey != nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if !presentation.minimized, activeSkipPrompt?.key == newKey {
                        focusedTarget = .skipPrimary
                    }
                }
            } else if focusedTarget == .skipPrimary || focusedTarget == .skipDismiss {
                focusedTarget = nil
            }
        }
        .onChange(of: controller.failed) { _, failed in
            guard failed else { return }
            // Nothing may cover the message or hold the remote.
            quickSeekCommitTask?.cancel()
            quickSeekVisible = false
            scrubPendingMs = nil
            sheet = nil
            showChapterRail = false
            // The corner has no room for the message and its Back button.
            presentation.expand()
        }
        .onChange(of: upNextCountdown != nil, initial: true) { _, active in
            if active {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if upNextCountdown != nil {
                        focusedTarget = .upNextPlayNow
                    }
                }
            }
        }
        .onChange(of: focusedTarget) { _, target in
            // Leaving the seek bar cancels a pending scrub.
            if target != .scrubBar, scrubPendingMs != nil { cancelScrub() }
        }
        // A phone can pause while the controls are hidden. Never leave a still picture unexplained.
        .onChange(of: controller.isPlaying) { _, playing in
            if !playing, upNextCountdown == nil, !controller.failed { hudVisible = true }
        }
        .onChange(of: hudVisible) { _, visible in
            if !visible, activeSkipPrompt != nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if !presentation.minimized, !hudVisible, activeSkipPrompt != nil {
                        focusedTarget = .skipPrimary
                    }
                }
            }
        }
    }

    private var mainActions: [TVPlayerAction] {
        var actions: [TVPlayerAction] = []
        if !controller.audioTracks.isEmpty {
            actions.append(TVPlayerAction("Audio") {
                controller.refreshTracks()
                sheet = .audio
            })
        }
        if !controller.subtitleTracks.isEmpty {
            actions.append(TVPlayerAction("Subtitles") {
                controller.refreshTracks()
                sheet = .subtitles
            })
        }
        if !chapters.isEmpty {
            actions.append(TVPlayerAction("Chapters") {
                hudAutoHideTask?.cancel()
                showChapterRail = true
            })
        }
        if loadSources != nil { actions.append(TVPlayerAction("Sources") { sheet = .sources }) }
        if nextQueuedItem() != nil { actions.append(TVPlayerAction("Next", action: playNextEpisodeNow)) }
        return actions
    }

    private func closeSheet() {
        sheet = nil
        scheduleHudAutoHide()
    }

    private func handleExit() {
        if controller.failed {
            onClose(.stop)
            return
        }
        presentation.handleExit(
            chapters: showChapterRail ? { showChapterRail = false; scheduleHudAutoHide() } : nil,
            info: sheet == nil ? nil : closeSheet,
            cancelNextAndStop: upNextCountdown == nil ? nil : {
                cancelUpNextCountdown()
                onClose(.stop)
            },
            scrub: scrubPendingMs == nil ? nil : cancelScrub,
            quickSeek: quickSeekVisible ? cancelQuickSeek : nil,
            skip: activeSkipPrompt.map { prompt in { _ = dismissedSkipKeys.insert(prompt.key) } },
            hud: hudVisible ? { hudVisible = false } : nil
        )
    }

    private func triggerSkipPrompt(_ prompt: TvSkipPrompt) {
        if prompt.actionIsNext {
            playNextEpisodeNow()
        } else if let targetMs = prompt.targetMs {
            dismissedSkipKeys.insert(prompt.key)
            controller.seekTo(positionMs: Int64(targetMs))
        }
    }

    private func handlePlaybackEnded() {
        guard nextQueuedItem() != nil else {
            onClose(.end)
            return
        }
        cancelQuickSeek()
        scrubPendingMs = nil
        sheet = nil
        showChapterRail = false
        hudAutoHideTask?.cancel()
        startUpNextCountdown()
        presentation.expand()
    }

    private func startUpNextCountdown() {
        cancelUpNextCountdown()
        hudVisible = false
        upNextCountdown = 5
        upNextTask = Task {
            for remaining in stride(from: 5, through: 1, by: -1) {
                guard !Task.isCancelled else { return }
                upNextCountdown = remaining
                try? await Task.sleep(nanoseconds: 1_000_000_000)
            }
            guard !Task.isCancelled else { return }
            upNextCountdown = nil
            playNextEpisodeNow()
        }
    }

    private func cancelUpNextCountdown() {
        upNextTask?.cancel()
        upNextTask = nil
        upNextCountdown = nil
    }

    private func playNextEpisodeNow() {
        cancelUpNextCountdown()
        quickSeekCommitTask?.cancel()
        hudAutoHideTask?.cancel()
        onPlayNext()
    }

    /// Hidden-HUD ◀/▶ is always the fine seek; chapter jumps live in the rail, which commits only on Select.
    private func triggerQuickSeek(forward: Bool) {
        let basePos = quickSeekVisible ? quickSeekTargetMs : controller.positionMs
        let step = TvClockLogic.seekStepMs(repeatCount: quickSeekTapCount)
        let signedStep = forward ? step : -step
        let clamped = max(0, min(max(controller.durationMs, basePos), basePos + signedStep))
        quickSeekTargetMs = clamped
        quickSeekDeltaMs = clamped - controller.positionMs
        quickSeekTapCount += 1
        quickSeekVisible = true

        quickSeekCommitTask?.cancel()
        quickSeekCommitTask = Task {
            try? await Task.sleep(nanoseconds: 280_000_000)
            if !Task.isCancelled {
                commitQuickSeekNow()
            }
        }
    }

    private func cancelQuickSeek() {
        quickSeekCommitTask?.cancel()
        quickSeekVisible = false
        quickSeekDeltaMs = 0
        quickSeekTapCount = 0
    }

    private func commitQuickSeekNow() {
        guard quickSeekVisible else { return }
        cancelQuickSeek()
        controller.seekTo(positionMs: quickSeekTargetMs)
    }

    private func scheduleHudAutoHide() {
        hudAutoHideTask?.cancel()
        hudAutoHideTask = Task {
            try? await Task.sleep(nanoseconds: 4_500_000_000)
            if !Task.isCancelled && controller.isPlaying && sheet == nil && !showChapterRail && scrubPendingMs == nil {
                hudVisible = false
            }
        }
    }

    /// The HUD seek bar. Focused, ◀/▶ snap to chapter starts (or step finely on a hold, or without chapters),
    /// Select plays from the pending target, and Menu or leaving the bar cancels it.
    private var scrubBar: some View {
        let dur = max(1, controller.durationMs)
        let focused = focusedTarget == .scrubBar
        return Button {
            // Select plays from the pending target; with none it plays or pauses, like the Apple TV bar.
            if scrubPendingMs != nil {
                commitScrub()
            } else {
                controller.togglePlayPause()
                scheduleHudAutoHide()
            }
        } label: {
            VStack(spacing: 12) {
                TvSegmentedSeekBar(
                    fraction: Double(controller.positionMs) / Double(dur),
                    pendingFraction: scrubPendingMs.map { $0 / Double(dur) },
                    segments: TvChapterNav.segments(chapters, durationMs: Double(controller.durationMs))
                )
                .frame(height: focused ? 12 : 8)
                HStack {
                    Text(TvClockLogic.formatClock(controller.positionMs))
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(.white)
                    Spacer()
                    if focused {
                        Text(scrubPendingMs != nil
                             ? "◀▶ Chapter    Hold Fine seek    Select Play from here    Menu Cancel"
                             : (hasChapters ? "◀▶ Chapter    Hold Fine seek    ▼ All chapters" : "◀▶ Seek"))
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(TvColor.pearl)
                        Spacer()
                    }
                    Text(TvClockLogic.formatClock(controller.durationMs))
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(.white)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(focused ? Color.white.opacity(0.08) : .clear, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(focused ? TvColor.pearl.opacity(0.85) : .clear, lineWidth: 2)
            )
        }
        .buttonStyle(.plain)
        .focused($focusedTarget, equals: .scrubBar)
        .onMoveCommand { direction in
            let move: TvChapterNav.Move
            switch direction {
            case .left: move = .left
            case .right: move = .right
            case .down: move = .down
            default: move = .up
            }
            switch TvChapterNav.scrubBarAction(move, hasChapters: hasChapters) {
            case .step(let forward):
                scrubPress(forward: forward)
            case .openRail:
                cancelScrub()
                hudAutoHideTask?.cancel()
                showChapterRail = true
            case .focusEngine:
                break
            }
        }
    }

    /// Design C scrub preview: the target chapter's tile large, its neighbours small on each side.
    private func scrubPreview(targetMs: Double) -> some View {
        let durMs = Double(controller.durationMs)
        let posMs = Double(controller.positionMs)
        let delta = targetMs - posMs
        return HStack(alignment: .center, spacing: 18) {
            if let ids = TvChapterNav.previewIndices(chapters, targetMs: targetMs) {
                if let prev = ids.prev {
                    TvChapterFrameTile(index: prev, frame: frameSource.frame(for: chapters[prev], durationMs: durMs), tint: TvColor.surface)
                        .frame(width: 200, height: 112)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .opacity(0.6)
                }
                TvChapterFrameTile(index: ids.current, frame: frameSource.frame(for: chapters[ids.current], durationMs: durMs), tint: TvColor.brand.opacity(0.35))
                    .frame(width: 400, height: 225)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(TvColor.pearl, lineWidth: 4))
                if let next = ids.next {
                    TvChapterFrameTile(index: next, frame: frameSource.frame(for: chapters[next], durationMs: durMs), tint: TvColor.surface)
                        .frame(width: 200, height: 112)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .opacity(0.6)
                }
                let ch = chapters[ids.current]
                let lenMin = max(1, Int((TvChapterNav.endMs(ch, durationMs: durMs) - ch.startMs) / 60_000))
                let move = TvClockLogic.formatClock(Int64(abs(delta)))
                VStack(alignment: .leading, spacing: 6) {
                    Text("Chapter \(ids.current + 1) · \(ch.title)")
                        .font(.system(size: 28, weight: .heavy))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Text("\(lenMin) min · \(move) \(delta >= 0 ? "ahead of" : "before") where you were")
                        .font(.system(size: 20, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                    Text("\(TvClockLogic.formatClock(Int64(targetMs))) · was \(TvClockLogic.formatClock(controller.positionMs))")
                        .font(.system(size: 20, weight: .semibold))
                        .foregroundStyle(TvColor.pearl)
                }
                .padding(.leading, 12)
            }
            Spacer(minLength: 0)
        }
        .padding(18)
        .background(Color.black.opacity(0.72), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .transition(.opacity)
    }

    private func scrubPress(forward: Bool) {
        hudAutoHideTask?.cancel()
        let dur = Double(controller.durationMs)
        guard dur > 0 else { return }
        // tvOS reports no key repeat, so presses less than 0.3 s apart count as a hold.
        let now = Date()
        let held = scrubLastPressAt.map { now.timeIntervalSince($0) < 0.3 } ?? false
        scrubHeldPresses = held ? scrubHeldPresses + 1 : 0
        scrubLastPressAt = now
        let step = Double(TvClockLogic.seekStepMs(repeatCount: scrubHeldPresses))
        guard hasChapters else {
            controller.seekBy(deltaMs: Int64(forward ? step : -step))
            scheduleHudAutoHide()
            return
        }
        let from = scrubPendingMs ?? Double(controller.positionMs)
        scrubPendingMs = TvChapterNav.scrubTarget(chapters, fromMs: from, forward: forward, held: held, stepMs: step, durationMs: dur)
    }

    private func commitScrub() {
        guard let target = scrubPendingMs else { return }
        scrubPendingMs = nil
        scrubHeldPresses = 0
        controller.seekTo(positionMs: Int64(target))
        scheduleHudAutoHide()
    }

    private func cancelScrub() {
        scrubPendingMs = nil
        scrubHeldPresses = 0
        scheduleHudAutoHide()
    }
}

struct TvPlayerListRow: Identifiable, Equatable {
    let id: Int
    let title: String
    var detail = ""
    let selected: Bool

    /// Files often name several tracks the same. A number tells them apart.
    static func distinct(_ names: [String]) -> [String] {
        let total = Dictionary(names.map { ($0, 1) }, uniquingKeysWith: +)
        var seen: [String: Int] = [:]
        return names.map { name in
            guard total[name, default: 0] > 1 else { return name }
            seen[name, default: 0] += 1
            return "\(name) \(seen[name, default: 0])"
        }
    }
}

private extension TvStreamCandidate {
    var playerDetail: String {
        [provider, quality, sizeText, cached ? "Cached" : ""].filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// A list over the video: audio, subtitles or sources. Nil rows are still loading.
private struct TvPlayerListOverlay: View {
    let title: String
    var emptyText = ""
    let rows: [TvPlayerListRow]?
    let onSelect: (TvPlayerListRow) -> Void
    let onDismiss: () -> Void
    @FocusState private var focused: Int?
    private static let close = -2

    var body: some View {
        ZStack {
            Color.black.opacity(0.6).ignoresSafeArea()
            VStack(alignment: .leading, spacing: 24) {
                HStack {
                    Text(title)
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(.white)
                    Spacer()
                    Button("Close", action: onDismiss)
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                        .focused($focused, equals: Self.close)
                }
                if let rows, !rows.isEmpty {
                    ScrollView(.vertical) {
                        VStack(spacing: 14) {
                            ForEach(rows) { row in
                                Button { onSelect(row) } label: { label(row) }
                                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                                    .focused($focused, equals: row.id)
                                    .accessibilityAddTraits(row.selected ? .isSelected : [])
                            }
                        }
                        // Room for the focused row to grow without being clipped.
                        .padding(.horizontal, 36)
                        .padding(.vertical, 12)
                    }
                    .frame(maxHeight: 560)
                } else if rows == nil {
                    ProgressView("Looking for sources…").frame(maxWidth: .infinity).padding(.vertical, 60)
                } else {
                    Text(emptyText)
                        .font(.system(size: 26, weight: .semibold))
                        .foregroundStyle(TvColor.dim)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 60)
                }
            }
            .padding(40)
            .frame(maxWidth: 1040)
            .tvPanel(cornerRadius: 28)
        }
        .onExitCommand(perform: onDismiss)
        // The controls behind the sheet give up focus in this same update. Rows can also arrive later.
        .onChange(of: rows?.isEmpty, initial: true) {
            let target = rows?.first(where: \.selected)?.id ?? rows?.first?.id ?? Self.close
            DispatchQueue.main.async { focused = target }
        }
    }

    private func label(_ row: TvPlayerListRow) -> some View {
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text(row.title).lineLimit(1)
                if !row.detail.isEmpty {
                    Text(row.detail).font(.system(size: 18, weight: .medium)).opacity(0.8).lineLimit(1)
                }
            }
            Spacer()
            if row.selected { Image(systemName: "checkmark") }
        }
        .frame(maxWidth: .infinity)
    }
}

private struct TvPlayerInfoOverlay: View {
    let session: TvPlaybackSession
    @ObservedObject var controller: TvPlayerController
    let onDismiss: () -> Void
    @FocusState private var closeFocused: Bool

    var body: some View {
        ZStack {
            Color.black.opacity(0.75).ignoresSafeArea()
            VStack(alignment: .leading, spacing: 20) {
                HStack {
                    Text("Stream & Decoder Info")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(.white)
                    Spacer()
                    Button("Close", action: onDismiss)
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                        .focused($closeFocused)
                        // The controls behind the sheet give up focus in this same update.
                        .onAppear { DispatchQueue.main.async { closeFocused = true } }
                }
                infoRow("Title", session.title)
                infoRow("Picture", controller.resolutionText.isEmpty ? "Hardware VideoToolbox" : controller.resolutionText)
                infoRow("Decoder", "AVPlayer · Hardware Accelerated")
                infoRow("Source", "STREAM · \(session.provider.uppercased())")
                infoRow("Position", "\(TvClockLogic.formatClock(controller.positionMs)) / \(TvClockLogic.formatClock(controller.durationMs))")
            }
            .padding(40)
            .frame(maxWidth: 880)
            .tvPanel(cornerRadius: 28)
        }
        .onExitCommand(perform: onDismiss)
    }

    private func infoRow(_ label: String, _ value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 22, weight: .medium))
                .foregroundStyle(TvColor.dim)
            Spacer()
            Text(value)
                .font(.system(size: 22, weight: .bold))
                .foregroundStyle(.white)
                .lineLimit(1)
        }
    }
}

// MARK: - AVPlayer Controller

@MainActor
final class TvPlayerController: ObservableObject {
    let player = AVPlayer()
    @Published var isPlaying = false
    @Published private(set) var isBuffering = false
    @Published var positionMs: Int64 = 0
    @Published var durationMs: Int64 = 0
    @Published var resolutionText: String = ""
    @Published var chapters: [TvPlayerChapter] = []
    @Published private(set) var audioTracks: [TvPlayerListRow] = []
    /// Starts with Off. Empty when the video has no subtitles.
    @Published private(set) var subtitleTracks: [TvPlayerListRow] = []
    /// AVPlayer cannot play this file. It stays so until the next `open`.
    @Published private(set) var failed = false

    var onBack: (() -> Void)?
    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var failureObserver: NSObjectProtocol?
    private var itemStatusObserver: NSKeyValueObservation?
    private var playbackStatusObserver: NSKeyValueObservation?
    private var chapterTask: Task<Void, Never>?
    private var trackTask: Task<Void, Never>?
    private var audioGroup: AVMediaSelectionGroup?
    private var subtitleGroup: AVMediaSelectionGroup?
    private static let subtitlesOff = -1
    private var tickCount = 0

    func open(
        urlString: String,
        startPositionMs: Int64,
        onPeriodicProgress: @escaping (Int64, Int64) -> Void,
        onEnded: @escaping () -> Void,
        onFailure: @escaping () -> Void
    ) {
        guard let url = URL(string: urlString), url.scheme != nil else {
            onFailure()
            return
        }
        let item = AVPlayerItem(url: url)
        itemStatusObserver = item.observe(\.status) { [weak self] observed, _ in
            guard observed.status == .failed else { return }
            Task { @MainActor in
                guard let self, self.player.currentItem === observed else { return }
                self.isPlaying = false
                self.isBuffering = false
                self.failed = true
            }
        }
        failureObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                // A failed item already shows its message in the player.
                guard let self, !self.failed, item.status != .failed, self.player.currentItem === item else { return }
                onFailure()
            }
        }
        playbackStatusObserver = player.observe(\.timeControlStatus, options: [.new]) { [weak self] _, _ in
            Task { @MainActor in
                guard let self, !self.failed, self.player.currentItem === item else { return }
                let status = self.player.timeControlStatus
                self.isBuffering = status == .waitingToPlayAtSpecifiedRate
                self.isPlaying = status != .paused
            }
        }
        player.replaceCurrentItem(with: item)
        if startPositionMs > 0 {
            let target = CMTime(value: startPositionMs, timescale: 1000)
            player.seek(to: target)
        }
        player.play()
        isPlaying = true

        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.player.currentItem === item else { return }
                self.isPlaying = false
                self.isBuffering = false
                self.positionMs = max(self.durationMs, self.positionMs)
                self.durationMs = self.positionMs
                onEnded()
            }
        }

        let asset = item.asset
        trackTask = Task { [weak self] in
            // Tracks are optional and may not exist on all streams.
            let audio = try? await asset.loadMediaSelectionGroup(for: .audible)
            let subtitles = try? await asset.loadMediaSelectionGroup(for: .legible)
            guard !Task.isCancelled, let self, self.player.currentItem === item else { return }
            self.audioGroup = audio
            self.subtitleGroup = subtitles
            self.refreshTracks()
        }
        chapterTask = Task { [weak self] in
            do {
                let locales = try await asset.load(.availableChapterLocales)
                guard !Task.isCancelled, let locale = locales.first else { return }
                let groups = try await asset.loadChapterMetadataGroups(
                    withTitleLocale: locale,
                    containingItemsWithCommonKeys: [.commonKeyTitle]
                )
                guard !Task.isCancelled else { return }
                var parsed: [TvPlayerChapter] = []
                parsed.reserveCapacity(groups.count)
                for (idx, group) in groups.enumerated() {
                    let startSec = group.timeRange.start.seconds
                    guard startSec.isFinite && startSec >= 0 else { continue }
                    let durSec = group.timeRange.duration.seconds
                    let endMs: Double? = (durSec.isFinite && durSec > 0) ? (startSec + durSec) * 1000.0 : nil
                    let titleItem = AVMetadataItem.metadataItems(
                        from: group.items,
                        withKey: AVMetadataKey.commonKeyTitle,
                        keySpace: .common
                    ).first
                    let rawTitle = (try? await titleItem?.load(.stringValue))?
                        .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                    let title = rawTitle.isEmpty ? "Chapter \(idx + 1)" : rawTitle
                    parsed.append(TvPlayerChapter(title: title, startMs: startSec * 1000.0, endMs: endMs))
                }
                if !Task.isCancelled {
                    self?.chapters = parsed
                }
            } catch {
                // Chapter metadata is optional and may not exist on all streams.
            }
        }

        let interval = CMTime(value: 500, timescale: 1000)
        timeObserver = player.addPeriodicTimeObserver(forInterval: interval, queue: .main) { [weak self] time in
            Task { @MainActor in
                guard let self, self.player.currentItem === item else { return }
                let posSec = time.seconds.isFinite ? max(0, time.seconds) : 0
                self.positionMs = Int64(posSec * 1000.0)
                if let dur = self.player.currentItem?.duration, dur.seconds.isFinite && dur.seconds > 0 {
                    self.durationMs = Int64(dur.seconds * 1000.0)
                }
                if let size = self.player.currentItem?.presentationSize, size.width > 0 && size.height > 0 {
                    let text = "\(Int(size.width)) × \(Int(size.height))"
                    if self.resolutionText != text { self.resolutionText = text }
                }
                self.tickCount += 1
                if self.tickCount % 16 == 0 && self.positionMs > 0 {
                    onPeriodicProgress(self.positionMs, self.durationMs)
                }
            }
        }
    }

    func play() {
        player.play()
        isPlaying = true
    }

    func pause() {
        player.pause()
        isPlaying = false
    }

    func togglePlayPause() {
        if isPlaying { pause() } else { play() }
    }

    /// AVPlayer can change the selection by itself, so the lists read it again before they show.
    func refreshTracks() {
        guard let selection = player.currentItem?.currentMediaSelection else { return }
        func rows(_ group: AVMediaSelectionGroup, _ options: [AVMediaSelectionOption]) -> [TvPlayerListRow] {
            let current = selection.selectedMediaOption(in: group)
            let names = TvPlayerListRow.distinct(options.map(\.displayName))
            return options.indices.map { TvPlayerListRow(id: $0, title: names[$0], selected: options[$0] == current) }
        }
        audioTracks = audioGroup.map { rows($0, $0.options) } ?? []
        subtitleTracks = subtitleGroup.map { group in
            let tracks = rows(group, Self.subtitles(in: group))
            guard !tracks.isEmpty else { return [] }
            return [TvPlayerListRow(id: Self.subtitlesOff, title: "Off", selected: !tracks.contains(where: \.selected))] + tracks
        } ?? []
    }

    func selectAudio(_ id: Int) {
        guard let audioGroup, audioGroup.options.indices.contains(id) else { return }
        player.currentItem?.select(audioGroup.options[id], in: audioGroup)
        refreshTracks()
    }

    func selectSubtitle(_ id: Int) {
        guard let subtitleGroup else { return }
        let options = Self.subtitles(in: subtitleGroup)
        player.currentItem?.select(options.indices.contains(id) ? options[id] : nil, in: subtitleGroup)
        refreshTracks()
    }

    /// AVPlayer shows forced subtitles by itself. They are not a choice.
    private static func subtitles(in group: AVMediaSelectionGroup) -> [AVMediaSelectionOption] {
        AVMediaSelectionGroup.mediaSelectionOptions(from: group.options, withoutMediaCharacteristics: [.containsOnlyForcedSubtitles])
    }

    func seekTo(positionMs target: Int64) {
        let clamped = max(0, target)
        positionMs = clamped
        player.seek(to: CMTime(value: clamped, timescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero)
    }

    func seekBy(deltaMs: Int64) {
        let target = max(0, min(durationMs > 0 ? durationMs : positionMs + deltaMs, positionMs + deltaMs))
        seekTo(positionMs: target)
    }

    func stop() {
        failed = false
        onBack = nil
        itemStatusObserver = nil
        playbackStatusObserver = nil
        if let obs = failureObserver {
            NotificationCenter.default.removeObserver(obs)
            failureObserver = nil
        }
        if let obs = timeObserver {
            player.removeTimeObserver(obs)
            timeObserver = nil
        }
        if let endObs = endObserver {
            NotificationCenter.default.removeObserver(endObs)
            endObserver = nil
        }
        chapterTask?.cancel()
        chapterTask = nil
        chapters = []
        trackTask?.cancel()
        trackTask = nil
        audioGroup = nil
        subtitleGroup = nil
        audioTracks = []
        subtitleTracks = []
        tickCount = 0
        player.pause()
        player.replaceCurrentItem(with: nil)
        isPlaying = false
        isBuffering = false
    }
}

/// Seek track cut into chapter segments, with an optional pending fine-seek target and a lit chapter segment
/// (the chapter focused in the rail).
struct TvSegmentedSeekBar: View {
    let fraction: Double
    let pendingFraction: Double?
    let segments: [(from: Double, to: Double, chapter: Int)]
    var highlight: Int? = nil

    var body: some View {
        GeometryReader { geo in
            let w = geo.size.width
            let played = min(1, max(0, fraction))
            ZStack(alignment: .leading) {
                Capsule().fill(Color.white.opacity(0.22))
                if let pending = pendingFraction.map({ min(1, max(0, $0)) }) {
                    Capsule()
                        .fill(TvColor.pearl.opacity(0.4))
                        .frame(width: max(8, w * max(pending, played)))
                }
                Capsule()
                    .fill(TvColor.brandRing)
                    .frame(width: max(8, w * played))
                ForEach(Array(segments.dropFirst().enumerated()), id: \.offset) { _, seg in
                    Rectangle()
                        .fill(Color.black)
                        .frame(width: 4, height: geo.size.height + 2)
                        .position(x: w * seg.from, y: geo.size.height / 2)
                }
                if let lit = segments.first(where: { $0.chapter >= 0 && $0.chapter == highlight }) {
                    RoundedRectangle(cornerRadius: 4, style: .continuous)
                        .strokeBorder(TvColor.pearl, lineWidth: 3)
                        .frame(width: max(8, w * (lit.to - lit.from)), height: geo.size.height + 12)
                        .position(x: w * (lit.from + lit.to) / 2, y: geo.size.height / 2)
                }
                Circle()
                    .fill(pendingFraction == nil ? .white : TvColor.pearl)
                    .frame(width: 24, height: 24)
                    .position(x: w * (pendingFraction.map { min(1, max(0, $0)) } ?? played), y: geo.size.height / 2)
            }
        }
    }
}

/// A chapter tile: the frame from the frame source, else the fallback (the chapter number on a tint).
private struct TvChapterFrameTile: View {
    let index: Int
    let frame: TvChapterFrame?
    let tint: Color

    var body: some View {
        ZStack {
            tint
            if let frame {
                Image(decorative: frame.image, scale: 1)
                    .resizable()
                    .scaledToFill()
            } else {
                Text("\(index + 1)")
                    .font(.system(size: 44, weight: .heavy, design: .rounded))
                    .minimumScaleFactor(0.5)
                    .foregroundStyle(TvColor.pearl)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Design C: a D-pad rail of chapter cards, framed through the frame source.
private struct TvChapterRailOverlay: View {
    let chapters: [TvPlayerChapter]
    let positionMs: Double
    let durationMs: Double
    let furthestMs: Double
    let frameSource: any TvChapterFrameSource
    @ObservedObject var clock: TvClockTicker
    let onSeek: (Double) -> Void
    let onDismiss: () -> Void
    @FocusState private var focused: Int?

    var body: some View {
        // `current` is the live chapter (-1 in uncovered time); focus starts on the one a Now card would name.
        let current = TvChapterNav.currentIndex(chapters, positionMs: positionMs)
        let initial = max(0, TvChapterNav.shownIndex(chapters, positionMs: positionMs))
        let shown = focused ?? initial
        VStack(alignment: .leading, spacing: 22) {
            Spacer()
            if chapters.indices.contains(shown) {
                header(shown)
            }
            // The rail covers the HUD transport bar, so it carries its own: the focused chapter's segment is lit.
            TvSegmentedSeekBar(
                fraction: durationMs > 0 ? positionMs / durationMs : 0,
                pendingFraction: nil,
                segments: TvChapterNav.segments(chapters, durationMs: durationMs),
                highlight: shown
            )
            .frame(height: 8)
            .padding(.horizontal, 80)
            ScrollViewReader { proxy in
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 28) {
                        ForEach(Array(chapters.enumerated()), id: \.offset) { idx, ch in
                            Button { onSeek(ch.startMs) } label: { card(idx, ch, isCurrent: idx == current, isFocused: focused == idx) }
                                .buttonStyle(.plain)
                                .focused($focused, equals: idx)
                                .id(idx)
                        }
                    }
                    .padding(.vertical, 24)
                    .padding(.horizontal, 80)
                }
                .onAppear {
                    proxy.scrollTo(initial, anchor: .center)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { focused = initial }
                }
            }
            .focusSection()
            Text("◀▶ Chapter    Select Play from here    Menu Back to controls")
                .font(.system(size: 18, weight: .semibold))
                .foregroundStyle(TvColor.dim)
                .padding(.horizontal, 80)
        }
        .padding(.bottom, 48)
        .background(
            LinearGradient(colors: [.clear, Color.black.opacity(0.9)], startPoint: .top, endPoint: .bottom)
                .ignoresSafeArea()
        )
        .onExitCommand(perform: onDismiss)
    }

    private func header(_ idx: Int) -> some View {
        let ch = chapters[idx]
        let lenMin = max(1, Int((TvChapterNav.endMs(ch, durationMs: durationMs) - ch.startMs) / 60_000))
        var parts = ["\(TvClockLogic.formatClock(Int64(ch.startMs)))", "\(lenMin) min"]
        if ch.startMs > positionMs {
            parts.append("starts in \(TvClockLogic.formatClock(Int64(ch.startMs - positionMs)))")
        }
        if let ends = clock.endsAtText(remainingMs: Int64(max(0, TvChapterNav.endMs(ch, durationMs: durationMs) - positionMs))) {
            parts.append(ends.lowercased())
        }
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 12) {
                Text("\(idx + 1) · \(ch.title)")
                    .font(.system(size: 34, weight: .heavy))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                if let tag = TvPlaybackContinuity.chapterTag(ch.title) {
                    Text(tag)
                        .font(.system(size: 18, weight: .bold))
                        .foregroundStyle(TvColor.ink)
                        .padding(.horizontal, 12).padding(.vertical, 4)
                        .background(TvColor.surface, in: Capsule())
                }
            }
            Text(parts.joined(separator: " · "))
                .font(.system(size: 22, weight: .medium))
                .foregroundStyle(TvColor.dim)
        }
        .padding(.horizontal, 80)
    }

    private func card(_ idx: Int, _ ch: TvPlayerChapter, isCurrent: Bool, isFocused: Bool) -> some View {
        let watched = !isCurrent && TvChapterNav.isWatched(ch, furthestMs: furthestMs, durationMs: durationMs)
        let end = TvChapterNav.endMs(ch, durationMs: durationMs)
        return VStack(alignment: .leading, spacing: 10) {
            ZStack(alignment: .topTrailing) {
                TvChapterFrameTile(
                    index: idx,
                    frame: frameSource.frame(for: ch, durationMs: durationMs),
                    tint: isCurrent ? TvColor.brand.opacity(0.35) : TvColor.surface
                )
                if watched {
                    Image(systemName: "checkmark")
                        .font(.system(size: 20, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(8)
                        .background(Color.black.opacity(0.7), in: Circle())
                        .padding(10)
                        .accessibilityLabel("Watched")
                }
            }
            .frame(width: 320, height: 180)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(isFocused ? TvColor.pearl : .clear, lineWidth: 6)
            )
            .opacity(watched ? 0.6 : 1)
            Text(ch.title)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(.white)
                .lineLimit(1)
                .frame(width: 320, alignment: .leading)
            Text(isCurrent ? "Playing · \(TvClockLogic.formatClock(Int64(max(0, end - positionMs)))) left" : TvClockLogic.formatClock(Int64(ch.startMs)))
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(isCurrent ? TvColor.pearl : TvColor.dim)
        }
        .scaleEffect(isFocused ? 1.1 : 1)
        .animation(.easeOut(duration: 0.15), value: isFocused)
    }
}
