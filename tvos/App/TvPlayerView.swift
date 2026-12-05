import AVFoundation
import SwiftUI
import UIKit

/// Hardware-accelerated full-screen tvOS AVPlayer surface with YouTube TV / Apple TV+ Quick-Seek Overlay,
/// progressive Siri Remote step acceleration, live `Ends at` HUD, and Stream & Decoder Info sheet.
struct TvPlayerView: View {
    let session: TvPlaybackSession
    @ObservedObject var clock: TvClockTicker
    let nextQueuedItem: TvVideoQueueItem?
    let onPlayNext: () -> Void
    let onProgress: (Int64, Int64) -> Void
    let onClose: (Int64, Int64) -> Void
    var onControllerAttach: (TvPlayerController?) -> Void = { _ in }
    /// Furthest position ever reached in this title; chapter watched marks read it.
    var furthestMs: Int64 = 0

    private enum PlayerFocusTarget: Hashable {
        case skipPrimary
        case skipDismiss
        case upNextPlayNow
        case upNextCancel
    }

    @StateObject private var controller = TvPlayerController()
    @FocusState private var focusedTarget: PlayerFocusTarget?
    @State private var hudVisible = true
    @State private var showInfoSheet = false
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

    private var chapters: [TvPlayerChapter] {
        TvPlaybackContinuity.normalizeChapters(controller.chapters, durationMs: Double(controller.durationMs))
    }

    /// With two or more chapters, Left/Right snap to chapter starts instead of stepping by time.
    private var chapterSnaps: Bool { chapters.count >= 2 && controller.durationMs > 0 }

    private var isEpisode: Bool {
        session.mediaType.lowercased() == "series" || (session.season != nil && session.episode != nil)
    }

    private var isExternalVideo: Bool {
        session.kind == "external_video"
    }

    private var activeSkipPrompt: TvSkipPrompt? {
        guard !showInfoSheet,
              !showChapterRail,
              upNextCountdown == nil,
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
        if let credits = TvPlaybackContinuity.detectSkipCreditsOrNextPrompt(
            positionMs: posMs,
            durationMs: durMs,
            chapters: chapters,
            isEpisode: isEpisode,
            isExternalVideo: isExternalVideo,
            hasNext: nextQueuedItem != nil,
            nextTitle: nextQueuedItem?.displayTitle
        ), !dismissedSkipKeys.contains(credits.key) {
            return credits
        }
        return nil
    }

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()

            TvAVPlayerLayerView(player: controller.player)
                .ignoresSafeArea()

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

                        if chapterSnaps {
                            chapterSnapPreview
                        }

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

            // Full Translucent Apple TV+ Player HUD
            if hudVisible {
                VStack {
                    // Top header bar
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(session.title)
                                .font(.system(size: 36, weight: .heavy))
                                .foregroundStyle(.white)
                                .lineLimit(1)
                            if !controller.codecSummary.isEmpty {
                                Text(controller.codecSummary)
                                    .font(.system(size: 20, weight: .medium))
                                    .foregroundStyle(TvColor.dim)
                            }
                        }
                        Spacer()
                        HStack(spacing: 18) {
                            VStack(alignment: .trailing, spacing: 4) {
                                Text(clock.wallClockText)
                                    .font(.system(size: 26, weight: .bold))
                                    .foregroundStyle(.white)
                                if let ends = clock.endsAtText(remainingMs: max(0, controller.durationMs - controller.positionMs)) {
                                    Text(ends)
                                        .font(.system(size: 20, weight: .semibold))
                                        .foregroundStyle(TvColor.ink.opacity(0.86))
                                }
                            }
                            Text("STREAM · \(session.provider.uppercased())")
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(TvColor.ink)
                                .padding(.horizontal, 18)
                                .padding(.vertical, 8)
                                .background(TvColor.surface.opacity(0.76), in: Capsule())
                                .overlay(Capsule().strokeBorder(Color.white.opacity(0.18), lineWidth: 1))
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.top, 46)

                    Spacer()

                    // Bottom timeline + transport & secondary controls
                    VStack(spacing: 18) {
                        let dur = max(1, controller.durationMs)
                        TvSegmentedSeekBar(
                            fraction: Double(controller.positionMs) / Double(dur),
                            pendingFraction: nil,
                            segments: TvChapterNav.segments(chapters, durationMs: Double(controller.durationMs))
                        )
                        .frame(height: 8)

                        HStack {
                            Text("\(TvClockLogic.formatClock(controller.positionMs)) / \(TvClockLogic.formatClock(controller.durationMs))")
                                .font(.system(size: 22, weight: .semibold))
                                .foregroundStyle(.white)
                            Spacer()
                            let remaining = max(0, controller.durationMs - controller.positionMs)
                            Text("-\(TvClockLogic.formatClock(remaining))")
                                .font(.system(size: 22, weight: .medium))
                                .foregroundStyle(TvColor.dim)
                        }

                        HStack(spacing: 16) {
                            Button(controller.isPlaying ? "Pause" : "Play") {
                                controller.togglePlayPause()
                                scheduleHudAutoHide()
                            }
                            .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))

                            Button("-10s") {
                                controller.seekBy(deltaMs: -10_000)
                                scheduleHudAutoHide()
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))

                            Button("+10s") {
                                controller.seekBy(deltaMs: 10_000)
                                scheduleHudAutoHide()
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))

                            if nextQueuedItem != nil {
                                Button("Next") {
                                    playNextEpisodeNow()
                                }
                                .buttonStyle(TvActionPillButtonStyle(compact: true))
                            }

                            Spacer()

                            if !chapters.isEmpty {
                                Button("Chapters") {
                                    hudAutoHideTask?.cancel()
                                    showChapterRail = true
                                }
                                .buttonStyle(TvActionPillButtonStyle(compact: true))
                            }

                            Button("Info") {
                                showInfoSheet = true
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))

                            Button("Stop") {
                                closePlayer()
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.bottom, 48)
                }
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
                        .overlay(Capsule().strokeBorder(Color.white.opacity(0.22), lineWidth: 1.5))
                        .focusSection()
                    }
                    .padding(.horizontal, 80)
                    .padding(.bottom, hudVisible ? 196 : 54)
                }
                .transition(.opacity)
            }

            // 5-second Up Next countdown overlay when an episode finishes
            if let countdown = upNextCountdown, let nextItem = nextQueuedItem {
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
                                    closePlayer()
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

            if showInfoSheet {
                TvPlayerInfoOverlay(
                    session: session,
                    controller: controller,
                    onDismiss: { showInfoSheet = false }
                )
            }
        }
        .focusable(!hudVisible && !showInfoSheet && !showChapterRail && activeSkipPrompt == nil && upNextCountdown == nil)
        .onMoveCommand { direction in
            guard !hudVisible && !showInfoSheet && !showChapterRail && upNextCountdown == nil else { return }
            switch direction {
            case .right:
                triggerQuickSeek(forward: true)
            case .left:
                triggerQuickSeek(forward: false)
            case .down, .up:
                commitQuickSeekNow()
                hudVisible = true
                scheduleHudAutoHide()
            @unknown default:
                break
            }
        }
        .onPlayPauseCommand {
            if upNextCountdown != nil {
                playNextEpisodeNow()
            } else if quickSeekVisible {
                commitQuickSeekNow()
            } else {
                controller.togglePlayPause()
                hudVisible = true
                scheduleHudAutoHide()
            }
        }
        .onExitCommand {
            if showChapterRail {
                showChapterRail = false
            } else if showInfoSheet {
                showInfoSheet = false
            } else if upNextCountdown != nil {
                cancelUpNextCountdown()
                closePlayer()
            } else if quickSeekVisible {
                quickSeekCommitTask?.cancel()
                quickSeekVisible = false
                quickSeekDeltaMs = 0
                quickSeekTapCount = 0
            } else if hudVisible {
                hudVisible = false
            } else if let prompt = activeSkipPrompt {
                dismissedSkipKeys.insert(prompt.key)
            } else {
                closePlayer()
            }
        }
        .onChange(of: activeSkipPrompt?.key) { _, newKey in
            if newKey != nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if activeSkipPrompt?.key == newKey {
                        focusedTarget = .skipPrimary
                    }
                }
            } else if focusedTarget == .skipPrimary || focusedTarget == .skipDismiss {
                focusedTarget = nil
            }
        }
        .onChange(of: upNextCountdown != nil) { _, active in
            if active {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if upNextCountdown != nil {
                        focusedTarget = .upNextPlayNow
                    }
                }
            }
        }
        .onChange(of: hudVisible) { _, visible in
            if !visible, activeSkipPrompt != nil {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                    if !hudVisible, activeSkipPrompt != nil {
                        focusedTarget = .skipPrimary
                    }
                }
            }
        }
        .onAppear {
            dismissedSkipKeys = []
            cancelUpNextCountdown()
            onControllerAttach(controller)
            controller.open(
                urlString: session.streamUrl,
                startPositionMs: session.startPositionMs,
                onPeriodicProgress: { pos, dur in
                    onProgress(pos, dur)
                },
                onEnded: {
                    handlePlaybackEnded()
                }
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

    private func triggerSkipPrompt(_ prompt: TvSkipPrompt) {
        if prompt.actionIsNext {
            playNextEpisodeNow()
        } else if let targetMs = prompt.targetMs {
            dismissedSkipKeys.insert(prompt.key)
            controller.seekTo(positionMs: Int64(targetMs))
        }
    }

    private func handlePlaybackEnded() {
        let dur = max(controller.durationMs, controller.positionMs)
        if dur > 0 {
            onProgress(dur, dur)
        }
        guard nextQueuedItem != nil else {
            closePlayer()
            return
        }
        startUpNextCountdown()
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
        let pos = controller.positionMs
        let dur = controller.durationMs
        if pos > 0 {
            onProgress(pos, dur)
        }
        controller.stop()
        onPlayNext()
    }

    private func triggerQuickSeek(forward: Bool) {
        let basePos = quickSeekVisible ? quickSeekTargetMs : controller.positionMs
        let clamped: Int64
        if chapterSnaps {
            // Each press snaps to the next or previous chapter start; Play/Pause jumps, Menu cancels.
            let snapped = TvChapterNav.snapTarget(chapters, fromMs: Double(basePos), forward: forward)
            clamped = snapped.map { Int64($0) } ?? basePos
        } else {
            let step = TvClockLogic.seekStepMs(repeatCount: quickSeekTapCount)
            let signedStep = forward ? step : -step
            clamped = max(0, min(max(controller.durationMs, basePos), basePos + signedStep))
        }
        quickSeekTargetMs = clamped
        quickSeekDeltaMs = clamped - controller.positionMs
        quickSeekTapCount += 1
        quickSeekVisible = true

        quickSeekCommitTask?.cancel()
        // A chapter snap waits longer so the viewer can read the preview and press again.
        let commitDelayNs: UInt64 = chapterSnaps ? 2_500_000_000 : 280_000_000
        quickSeekCommitTask = Task {
            try? await Task.sleep(nanoseconds: commitDelayNs)
            if !Task.isCancelled {
                commitQuickSeekNow()
            }
        }
    }

    private func commitQuickSeekNow() {
        quickSeekCommitTask?.cancel()
        guard quickSeekVisible else { return }
        let target = quickSeekTargetMs
        quickSeekVisible = false
        quickSeekDeltaMs = 0
        quickSeekTapCount = 0
        controller.seekTo(positionMs: target)
    }

    private func scheduleHudAutoHide() {
        hudAutoHideTask?.cancel()
        hudAutoHideTask = Task {
            try? await Task.sleep(nanoseconds: 4_500_000_000)
            if !Task.isCancelled && controller.isPlaying && !showInfoSheet && !showChapterRail {
                hudVisible = false
            }
        }
    }

    /// Chapter, length, and distance from the current position for a pending chapter-snap target.
    @ViewBuilder
    private var chapterSnapPreview: some View {
        let idx = TvChapterNav.currentIndex(chapters, positionMs: Double(quickSeekTargetMs))
        if idx >= 0 {
            let ch = chapters[idx]
            let lenMin = max(1, Int((TvChapterNav.endMs(ch, durationMs: Double(controller.durationMs)) - ch.startMs) / 60_000))
            let delta = quickSeekTargetMs - controller.positionMs
            let whereText = delta >= 0
                ? "\(TvClockLogic.formatClock(delta)) ahead of where you were"
                : "\(TvClockLogic.formatClock(-delta)) before where you were"
            VStack(spacing: 6) {
                Text("Chapter \(idx + 1) · \(ch.title)")
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                Text("\(lenMin) min · \(whereText)")
                    .font(.system(size: 22, weight: .medium))
                    .foregroundStyle(TvColor.dim)
                Text("\(TvClockLogic.formatClock(quickSeekTargetMs)) · was \(TvClockLogic.formatClock(controller.positionMs))")
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(TvColor.pearl)
                Text("◀▶ Chapter    Play/Pause Jump    Menu Cancel")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(TvColor.dim)
            }
        }
    }

    private func closePlayer() {
        let pos = controller.positionMs
        let dur = controller.durationMs
        controller.stop()
        onClose(pos, dur)
    }
}

private struct TvPlayerInfoOverlay: View {
    let session: TvPlaybackSession
    @ObservedObject var controller: TvPlayerController
    let onDismiss: () -> Void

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
                }
                infoRow("Title", session.title)
                infoRow("Picture", controller.resolutionText.isEmpty ? "Hardware VideoToolbox" : controller.resolutionText)
                infoRow("Decoder", "AVPlayer · Hardware Accelerated")
                infoRow("Source", "STREAM · \(session.provider.uppercased())")
                infoRow("Position", "\(TvClockLogic.formatClock(controller.positionMs)) / \(TvClockLogic.formatClock(controller.durationMs))")
            }
            .padding(40)
            .frame(maxWidth: 880)
            .background(TvColor.surface.opacity(0.96), in: RoundedRectangle(cornerRadius: 28, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 28, style: .continuous).strokeBorder(Color.white.opacity(0.16), lineWidth: 1.5))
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

// MARK: - AVPlayer Controller & Layer Bridge

@MainActor
final class TvPlayerController: ObservableObject {
    let player = AVPlayer()
    @Published var isPlaying = false
    @Published var positionMs: Int64 = 0
    @Published var durationMs: Int64 = 0
    @Published var resolutionText: String = ""
    @Published var codecSummary: String = ""
    @Published var chapters: [TvPlayerChapter] = []

    private var timeObserver: Any?
    private var endObserver: NSObjectProtocol?
    private var chapterTask: Task<Void, Never>?
    private var tickCount = 0

    func open(
        urlString: String,
        startPositionMs: Int64,
        onPeriodicProgress: @escaping (Int64, Int64) -> Void,
        onEnded: @escaping () -> Void = {}
    ) {
        stop()
        guard let url = URL(string: urlString) else { return }
        let item = AVPlayerItem(url: url)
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
                guard let self else { return }
                self.isPlaying = false
                onEnded()
            }
        }

        let asset = item.asset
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
                guard let self else { return }
                let posSec = time.seconds.isFinite ? max(0, time.seconds) : 0
                self.positionMs = Int64(posSec * 1000.0)
                if let dur = self.player.currentItem?.duration, dur.seconds.isFinite && dur.seconds > 0 {
                    self.durationMs = Int64(dur.seconds * 1000.0)
                }
                if let size = self.player.currentItem?.presentationSize, size.width > 0 && size.height > 0 {
                    let text = "\(Int(size.width)) × \(Int(size.height))"
                    if self.resolutionText != text {
                        self.resolutionText = text
                        self.codecSummary = "\(text) · AVPlayer Hardware"
                    }
                }
                self.isPlaying = self.player.rate > 0.01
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
        if player.rate > 0.01 {
            player.pause()
            isPlaying = false
        } else {
            player.play()
            isPlaying = true
        }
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
        tickCount = 0
        player.pause()
        player.replaceCurrentItem(with: nil)
        isPlaying = false
    }
}

private struct TvAVPlayerLayerView: UIViewRepresentable {
    let player: AVPlayer

    func makeUIView(context: Context) -> PlayerContainerView {
        let view = PlayerContainerView()
        view.playerLayer.player = player
        view.playerLayer.videoGravity = .resizeAspect
        return view
    }

    func updateUIView(_ uiView: PlayerContainerView, context: Context) {
        uiView.playerLayer.player = player
    }

    final class PlayerContainerView: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        var playerLayer: AVPlayerLayer {
            // swiftlint:disable:next force_cast
            (layer as? AVPlayerLayer) ?? AVPlayerLayer()
        }
    }
}

/// Seek track cut into chapter segments, with an optional pending target for the chapter-snap scrub.
private struct TvSegmentedSeekBar: View {
    let fraction: Double
    let pendingFraction: Double?
    let segments: [(from: Double, to: Double)]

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
                    .fill(TvColor.pearl)
                    .frame(width: max(8, w * played))
                ForEach(Array(segments.dropFirst().enumerated()), id: \.offset) { _, seg in
                    Rectangle()
                        .fill(Color.black)
                        .frame(width: 4, height: geo.size.height + 2)
                        .position(x: w * seg.from, y: geo.size.height / 2)
                }
                if let pending = pendingFraction.map({ min(1, max(0, $0)) }) {
                    Circle()
                        .fill(TvColor.pearl)
                        .frame(width: 20, height: 20)
                        .position(x: w * pending, y: geo.size.height / 2)
                }
            }
        }
    }
}

/// Design C: a D-pad rail of chapter cards. Frames always fall back on tvOS (chapter number on a tint).
private struct TvChapterRailOverlay: View {
    let chapters: [TvPlayerChapter]
    let positionMs: Double
    let durationMs: Double
    let furthestMs: Double
    @ObservedObject var clock: TvClockTicker
    let onSeek: (Double) -> Void
    let onDismiss: () -> Void
    @FocusState private var focused: Int?

    var body: some View {
        let current = max(0, TvChapterNav.currentIndex(chapters, positionMs: positionMs))
        let shown = focused ?? current
        VStack(alignment: .leading, spacing: 22) {
            Spacer()
            if chapters.indices.contains(shown) {
                header(shown)
            }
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
                    proxy.scrollTo(current, anchor: .center)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { focused = current }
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
        let watched = TvChapterNav.isWatched(ch, furthestMs: furthestMs, durationMs: durationMs)
        return VStack(alignment: .leading, spacing: 10) {
            ZStack {
                (isCurrent ? TvColor.brand.opacity(0.35) : TvColor.surface)
                Text("\(idx + 1)")
                    .font(.system(size: 44, weight: .heavy, design: .rounded))
                    .foregroundStyle(TvColor.pearl)
            }
            .frame(width: 320, height: 180)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(isFocused ? TvColor.pearl : .clear, lineWidth: 6)
            )
            .opacity(watched && !isCurrent ? 0.6 : 1)
            Text(ch.title)
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(.white)
                .lineLimit(1)
                .frame(width: 320, alignment: .leading)
            Text(isCurrent ? "Playing" : TvClockLogic.formatClock(Int64(ch.startMs)))
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(isCurrent ? TvColor.pearl : TvColor.dim)
        }
        .scaleEffect(isFocused ? 1.1 : 1)
        .animation(.easeOut(duration: 0.15), value: isFocused)
    }
}
