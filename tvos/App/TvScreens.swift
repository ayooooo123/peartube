import SwiftUI
import TVPlayerUI

// MARK: - Root Screen

struct TvRootView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    var body: some View {
        TvRootViewBody(
            model: model,
            music: model.musicPlayer,
            presentation: model.videoPresentation,
            clock: clock
        )
    }
}

private struct TvRootViewBody: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var music: TvMusicPlayerController
    @ObservedObject var presentation: TVPlayer
    @ObservedObject var clock: TvClockTicker

    var body: some View {
        let mini = model.activePlayback != nil && presentation.minimized
        let browserVisible = model.activePlayback == nil || mini
        let obscured = browserVisible && (model.quickMenu != nil || model.showSourcesSheet)
        let controlsActive = mini && presentation.controlsVisible && !obscured
        let browserBlocked = !browserVisible || controlsActive || model.quickMenu != nil
        ZStack {
            TvColor.bg.ignoresSafeArea()

            if music.state.isActive && music.state.expanded {
                TvFullMusicPlayerView(music: music, clock: clock)
            } else {
                ZStack(alignment: .bottom) {
                    Group {
                        if let route = model.currentRoute {
                            switch route {
                            case let .titleDetail(imdbId, type, fallbackTitle, year, posterUrl, backdropUrl, initialSeason, initialEpisode):
                                TvTitleDetailView(
                                    model: model,
                                    clock: clock,
                                    imdbId: imdbId,
                                    type: type,
                                    fallbackTitle: fallbackTitle,
                                    year: year,
                                    posterUrl: posterUrl,
                                    backdropUrl: backdropUrl,
                                    initialSeason: initialSeason,
                                    initialEpisode: initialEpisode
                                )
                                .id("\(imdbId)|\(type)")
                            case .shelfBrowse:
                                TvShelfBrowseView(model: model, clock: clock)
                            case .watchHistory:
                                TvWatchHistoryView(model: model, clock: clock)
                            }
                        } else {
                            ZStack(alignment: .top) {
                                Group {
                                    switch model.activeTab {
                                    case .home:
                                        TvHomeView(model: model, clock: clock)
                                    case .library:
                                        TvLibraryView(model: model, clock: clock)
                                    case .discover:
                                        TvDiscoverView(model: model, clock: clock)
                                    case .search:
                                        TvSearchView(model: model, clock: clock)
                                    case .providers:
                                        TvProvidersView(model: model)
                                    case .account:
                                        TvAccountView(model: model)
                                    }
                                }
                                .frame(maxWidth: .infinity, maxHeight: .infinity)

                                TvTopNavBar(
                                    activeTab: model.activeTab,
                                    relayConnected: model.relayStatus.connected,
                                    peerCount: model.relayStatus.peers,
                                    onSelectTab: { model.selectTab($0) },
                                    clock: clock,
                                    musicState: music.state,
                                    onOpenMusicPlayer: { music.expand() }
                                )
                            }
                        }
                    }
                    .onExitCommand {
                        guard !browserBlocked else { return }
                        _ = model.navigateBack()
                    }

                    TvMusicMiniDock(music: music)
                }
                .opacity(browserVisible ? 1 : 0)
                .modifier(TVPlayerBrowser(presentation, blocked: browserBlocked))
            }

            // Only a new source may replace the controller and its AVPlayerLayer.
            if let playback = model.activePlayback {
                TvPlayerView(
                    session: playback,
                    clock: clock,
                    presentation: presentation,
                    obscured: obscured,
                    nextQueuedItem: {
                        guard model.activePlayback?.id == playback.id, !model.playBusy else { return nil }
                        return model.nextQueuedItem
                    },
                    onPlayNext: {
                        guard model.activePlayback?.id == playback.id else { return }
                        model.playNextInQueue()
                    },
                    onProgress: { pos, dur in
                        guard model.activePlayback?.id == playback.id else { return }
                        model.updatePlaybackProgress(session: playback, positionMs: pos, durationMs: dur)
                    },
                    onClose: { reason in
                        guard model.activePlayback?.id == playback.id else { return }
                        model.stopPlayback(cancelPending: reason == .stop)
                        if reason == .failure {
                            model.showToast("Unable to play this stream.", isError: true)
                        }
                    },
                    onControllerAttach: { controller in
                        guard model.activePlayback?.id == playback.id else { return }
                        model.activeVideoController = controller
                    },
                    furthestMs: model.furthestPositions[playback.recentWatchId]?.ms ?? 0,
                    loadSources: model.playerSources(for: playback),
                    onSelectSource: { candidate, positionMs in
                        guard model.activePlayback?.id == playback.id else { return }
                        model.switchSource(of: playback, to: candidate, positionMs: positionMs)
                    }
                )
                .id(playback.id)
            }

            // Floating auto-dismissing toast & stream-loading notice
            VStack(spacing: 12) {
                if let notice = model.notice, !notice.isEmpty {
                    HStack(spacing: 14) {
                        if model.noticeIsError {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 22, weight: .bold))
                                .foregroundStyle(TvColor.bad)
                        }
                        Text(notice)
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(.white)
                        Spacer()
                        Button("Dismiss") { model.dismissNotice() }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                    }
                    .padding(.horizontal, 28)
                    .padding(.vertical, 16)
                    .tvPanel(fill: TvColor.raised.opacity(0.96), cornerRadius: 18)
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .strokeBorder(model.noticeIsError ? TvColor.bad.opacity(0.65) : .clear, lineWidth: model.noticeIsError ? 1.5 : 0)
                    )
                    .padding(.horizontal, 80)
                    .padding(.top, model.currentRoute == nil ? 110 : 28)
                }

                if model.playBusy {
                    HStack(spacing: 14) {
                        ProgressView()
                        Text("Finding best stream…")
                            .font(.system(size: 22, weight: .semibold))
                            .foregroundStyle(.white)
                    }
                    .padding(.horizontal, 28)
                    .padding(.vertical, 14)
                    .background(TvColor.brand.opacity(0.28), in: Capsule())
                    .overlay(Capsule().strokeBorder(TvColor.brand, lineWidth: 1.5))
                }
                Spacer()
            }

            .disabled(controlsActive || obscured)

            if browserVisible, let menu = model.quickMenu {
                TvQuickActionOverlay(menu: menu, onDismiss: { model.quickMenu = nil })
            }
        }
        .onChange(of: obscured) { _, visible in
            if visible { presentation.dismissControls() }
        }
        .onPlayPauseCommand(perform: mini ? { model.activeVideoController?.togglePlayPause() } : nil)
    }
}

// MARK: - Home Screen (Fixed Cinema Stage + Recently Watched + 20 Curated Zero-Duplicate Shelves)

struct TvHomeView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    @State private var focusedStage: TvStagePreview?
    @State private var settledStage: TvStagePreview = TvStagePreview(
        key: "welcome",
        title: "PearTube Cinema",
        eyebrow: "LIVING ROOM",
        description: "Browse curated movies and shows, connect your PearTube Relay, or resume right where you left off."
    )

    private var defaultStage: TvStagePreview {
        if let recent = model.recentlyWatched.first {
            return stageForRecentWatch(recent)
        }
        if let first = model.homeShelves.first?.items.first {
            return stageForCatalog(first)
        }
        return TvStagePreview(
            key: "welcome",
            title: "PearTube Cinema",
            eyebrow: "LIVING ROOM",
            description: "Loading curated living-room cinema shelves…"
        )
    }

    private var activeTargetStage: TvStagePreview {
        if let cur = focusedStage {
            if cur.key.hasPrefix("recent:") {
                let exists = model.recentlyWatched.contains { "recent:\($0.id):\($0.watchedAtMs)" == cur.key }
                return exists ? cur : defaultStage
            }
            return cur
        }
        return defaultStage
    }

    var body: some View {
        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: settledStage.backdropUrl,
                fallbackPosterUrl: settledStage.fallbackPosterUrl,
                fallbackTitle: settledStage.title,
                seed: settledStage.seed
            )

            VStack(alignment: .leading, spacing: 14) {
                // Fixed upper Cinema Stage below floating top nav bar
                VStack(alignment: .leading) {
                    Spacer(minLength: 0)
                    TvFocusStageHeader(
                        stage: settledStage,
                        clock: clock,
                        maxDescriptionLines: 2,
                        compact: !settledStage.eyebrow.isEmpty && !settledStage.subtitle.isEmpty
                    )
                }
                .frame(height: 295, alignment: .bottomLeading)
                .padding(.horizontal, 80)
                .padding(.top, 92)

                if model.homeLoading && model.homeShelves.isEmpty && model.recentlyWatched.isEmpty {
                    Spacer()
                    HStack {
                        Spacer()
                        ProgressView("Loading PearTube Cinema…")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(TvColor.ink)
                        Spacer()
                    }
                    Spacer()
                } else {
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVStack(alignment: .leading, spacing: 30) {
                            if !model.recentlyWatched.isEmpty {
                                VStack(alignment: .leading, spacing: 14) {
                                    Text("Recently Watched")
                                        .font(.system(size: 28, weight: .bold))
                                        .foregroundStyle(Color.white.opacity(0.95))
                                        .padding(.horizontal, 80)

                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 28) {
                                            ForEach(model.recentlyWatched.prefix(16)) { item in
                                                TvRecentWatchCard(
                                                    item: item,
                                                    relayUrl: model.effectiveRelayUrl,
                                                    onFocus: { focusedStage = stageForRecentWatch(item) },
                                                    onSelect: { model.openRecentWatch(item) },
                                                    onContextAction: {
                                                        model.quickMenu = TvQuickActionMenu(
                                                            title: item.title,
                                                            subtitle: item.subtitle.isEmpty ? "Recently watched" : item.subtitle,
                                                            actions: [
                                                                TvQuickAction("Resume", primary: true) { model.openRecentWatch(item) },
                                                                TvQuickAction("Open Details") { model.openRecentWatchDetails(item) },
                                                                TvQuickAction("View Full Watch History") { model.openWatchHistory() },
                                                                TvQuickAction("Remove from Recently Watched") { model.removeRecentWatch(item.id) }
                                                            ]
                                                        )
                                                    }
                                                )
                                            }
                                            TvWatchHistorySeeAllCard(totalCount: model.recentlyWatched.count) {
                                                model.openWatchHistory()
                                            }
                                        }
                                        .padding(.horizontal, 80)
                                        .padding(.vertical, 16)
                                    }
                                    .focusSection()
                                }
                            }

                            ForEach(model.homeShelves) { shelf in
                                VStack(alignment: .leading, spacing: 14) {
                                    Text(shelf.title)
                                        .font(.system(size: 28, weight: .bold))
                                        .foregroundStyle(Color.white.opacity(0.95))
                                        .padding(.horizontal, 80)

                                    ScrollView(.horizontal, showsIndicators: false) {
                                        LazyHStack(spacing: 26) {
                                            ForEach(Array(shelf.items.enumerated()), id: \.element.id) { idx, item in
                                                TvPosterCard(
                                                    item: item,
                                                    showLabels: false,
                                                    onFocus: {
                                                        focusedStage = stageForCatalog(item)
                                                        if idx >= shelf.items.count - 4 {
                                                            model.loadMoreHomeShelf(shelf.id)
                                                        }
                                                    },
                                                    onSelect: { model.openTitleDetail(item: item) },
                                                    onContextAction: {
                                                        model.quickMenu = catalogQuickMenu(item: item, shelf: shelf)
                                                    }
                                                )
                                            }
                                            TvSeeAllPosterCard(shelfTitle: shelf.title) {
                                                model.openShelfBrowse(shelf: shelf)
                                            }
                                        }
                                        .padding(.horizontal, 80)
                                        .padding(.vertical, 16)
                                    }
                                    .focusSection()
                                }
                            }
                        }
                        .padding(.bottom, 48)
                    }
                }
            }
        }
        .task(id: activeTargetStage.key) {
            let target = activeTargetStage
            if settledStage.key == target.key {
                settledStage = target
                return
            }
            try? await Task.sleep(nanoseconds: 90_000_000)
            if !Task.isCancelled {
                settledStage = target
            }
        }
    }

    private func stageForCatalog(_ item: TvCatalogItem) -> TvStagePreview {
        TvStagePreview(
            key: "cat:\(item.imdbId)",
            title: item.title,
            year: item.year,
            runtimeMs: TvClockLogic.parseRuntimeMs(item.runtime),
            rating: item.rating,
            genres: item.genres,
            description: item.description,
            backdropUrl: item.backdrop,
            fallbackPosterUrl: item.poster,
            logoUrl: TvArtworkURL.logoURL(imdbOrId: item.imdbId),
            seed: item.imdbId.hashValue,
            badge: item.savedLocally ? "Saved locally" : (item.inLibrary ? "In library" : "")
        )
    }

    private func stageForRecentWatch(_ item: TvRecentWatchItem) -> TvStagePreview {
        let progressText: String = {
            if item.positionMs > 0 && item.durationMs > 0 {
                return "\(TvClockLogic.formatClock(item.positionMs)) / \(TvClockLogic.formatClock(item.durationMs))"
            }
            if item.positionMs > 0 {
                return "Watched to \(TvClockLogic.formatClock(item.positionMs))"
            }
            return "Recently watched"
        }()
        let subtitle = [item.subtitle.isEmpty ? nil : item.subtitle, progressText]
            .compactMap { $0 }
            .joined(separator: " · ")
        let backdrop = item.imdbId.isEmpty
            ? TvArtworkURL.resolveLoopbackURL(item.thumbnailUrl, relayUrl: model.effectiveRelayUrl)
            : TvArtworkURL.backdropURL(rawUrl: item.backdropUrl, imdbOrId: item.imdbId, relayUrl: model.effectiveRelayUrl)
        return TvStagePreview(
            key: "recent:\(item.id):\(item.watchedAtMs)",
            title: item.title,
            eyebrow: "RECENTLY WATCHED",
            subtitle: subtitle,
            year: item.year,
            runtimeMs: item.durationMs > 0 ? item.durationMs : nil,
            remainingMs: item.remainingMs,
            backdropUrl: backdrop,
            fallbackPosterUrl: TvArtworkURL.posterURL(rawUrl: nil, imdbOrId: item.imdbId, relayUrl: model.effectiveRelayUrl),
            logoUrl: item.imdbId.isEmpty ? "" : TvArtworkURL.logoURL(imdbOrId: item.imdbId),
            seed: item.id.hashValue
        )
    }

    private func catalogQuickMenu(item: TvCatalogItem, shelf: TvCatalogShelf) -> TvQuickActionMenu {
        var actions: [TvQuickAction] = []
        if !item.isSeries {
            actions.append(
                TvQuickAction("Play Now", primary: true) {
                    model.playCatalogTitle(
                        imdbId: item.imdbId,
                        type: item.type,
                        title: item.title,
                        year: item.year,
                        season: nil,
                        episode: nil,
                        backdropUrl: item.backdrop
                    )
                }
            )
        }
        actions.append(TvQuickAction("Open Details", primary: item.isSeries) { model.openTitleDetail(item: item) })
        actions.append(
            TvQuickAction("Choose Source / Version") {
                model.openTitleDetail(item: item)
                model.openSourcesPicker(imdbId: item.imdbId, type: item.type, title: item.title, year: item.year, season: nil, episode: nil)
            }
        )
        actions.append(TvQuickAction("See All · \(shelf.title)") { model.openShelfBrowse(shelf: shelf) })
        let sub = [item.year.map(String.init), item.runtime.isEmpty ? nil : item.runtime, item.rating.isEmpty ? nil : "★ \(item.rating)"]
            .compactMap { $0 }
            .joined(separator: " · ")
        return TvQuickActionMenu(title: item.title, subtitle: sub, actions: actions)
    }
}

// MARK: - Discover Screen (16 Movie / 14 Series Editorial Shelves + 7-Column Infinite Grid)

struct TvDiscoverView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    @State private var focusedItem: TvCatalogItem?
    @State private var focusedGridIndex: Int = 0

    private var activeShelves: [TvCatalogShelf] {
        model.discoverType == "series" ? model.discoverSeriesShelves : model.discoverMovieShelves
    }

    private var stageItem: TvCatalogItem? {
        if model.showDiscoverShelves {
            return focusedItem ?? activeShelves.first?.items.first
        }
        return model.discoverGridItems.indices.contains(focusedGridIndex)
            ? model.discoverGridItems[focusedGridIndex]
            : model.discoverGridItems.first
    }

    var body: some View {
        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: stageItem?.backdrop ?? "",
                fallbackPosterUrl: stageItem?.poster ?? "",
                fallbackTitle: stageItem?.title ?? "Discover",
                seed: stageItem?.imdbId.hashValue ?? 11,
                bottomScrimAlpha: 0.98
            )

            VStack(alignment: .leading, spacing: 18) {
                // Mode + Type bar
                HStack(spacing: 16) {
                    Button("Movies") { model.setDiscoverFilter(type: "movie") }
                        .buttonStyle(TvChipButtonStyle(selected: model.discoverType == "movie"))
                    Button("TV Shows") { model.setDiscoverFilter(type: "series") }
                        .buttonStyle(TvChipButtonStyle(selected: model.discoverType == "series"))

                    Spacer().frame(width: 24)

                    Button("Shelves") { model.setDiscoverFilter(list: "top", genre: "") }
                        .buttonStyle(TvChipButtonStyle(selected: model.showDiscoverShelves))
                    Button("Popular Grid") { model.setDiscoverFilter(list: "popular") }
                        .buttonStyle(TvChipButtonStyle(selected: model.discoverList == "popular"))

                    Spacer()
                }
                .padding(.horizontal, 80)
                .padding(.top, 118)
                .focusSection()

                // Genre strip
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 14) {
                        ForEach(TvShelfLogic.discoverGenres, id: \.id) { genre in
                            Button(genre.label) {
                                model.setDiscoverFilter(genre: genre.id)
                            }
                            .buttonStyle(TvChipButtonStyle(selected: model.discoverGenre == genre.id))
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.vertical, 6)
                }
                .focusSection()

                // Focused title metadata row + non-overlapping top-right counter
                if let item = stageItem {
                    let runtimeMs = TvClockLogic.parseRuntimeMs(item.runtime)
                    let endsAt = clock.endsAtText(remainingMs: runtimeMs)
                    let meta = [
                        item.year.map(String.init),
                        runtimeMs.map(TvClockLogic.formatDurationShort) ?? (item.runtime.isEmpty ? nil : item.runtime),
                        item.rating.isEmpty ? nil : "★ \(item.rating)",
                        endsAt
                    ].compactMap { $0 }.joined(separator: " · ")

                    HStack(spacing: 16) {
                        Text(item.title)
                            .font(.system(size: 28, weight: .bold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        if !meta.isEmpty {
                            Text(meta)
                                .font(.system(size: 21, weight: .semibold))
                                .foregroundStyle(TvColor.ink.opacity(0.88))
                                .lineLimit(1)
                        }
                        Spacer()
                        if !model.showDiscoverShelves && !model.discoverGridItems.isEmpty {
                            TvPositionCounter(currentIndex: focusedGridIndex, totalCount: model.discoverGridItems.count)
                        }
                    }
                    .padding(.horizontal, 80)
                }

                if model.showDiscoverShelves {
                    if activeShelves.isEmpty {
                        Spacer()
                        HStack {
                            Spacer()
                            ProgressView("Loading curated shelves…")
                            Spacer()
                        }
                        Spacer()
                    } else {
                        ScrollView(.vertical, showsIndicators: false) {
                            LazyVStack(alignment: .leading, spacing: 30) {
                                ForEach(activeShelves) { shelf in
                                    VStack(alignment: .leading, spacing: 14) {
                                        Text(shelf.title)
                                            .font(.system(size: 28, weight: .bold))
                                            .foregroundStyle(Color.white.opacity(0.95))
                                            .padding(.horizontal, 80)

                                        ScrollView(.horizontal, showsIndicators: false) {
                                            LazyHStack(spacing: 26) {
                                                ForEach(Array(shelf.items.enumerated()), id: \.element.id) { idx, item in
                                                    TvPosterCard(
                                                        item: item,
                                                        showLabels: true,
                                                        onFocus: {
                                                            focusedItem = item
                                                            if idx >= shelf.items.count - 4 {
                                                                model.loadMoreDiscoverShelf(type: model.discoverType, shelfId: shelf.id)
                                                            }
                                                        },
                                                        onSelect: { model.openTitleDetail(item: item) }
                                                    )
                                                }
                                                TvSeeAllPosterCard(shelfTitle: shelf.title) {
                                                    model.openShelfBrowse(shelf: shelf)
                                                }
                                            }
                                            .padding(.horizontal, 80)
                                            .padding(.vertical, 16)
                                        }
                                        .focusSection()
                                    }
                                }
                            }
                            .padding(.bottom, 48)
                        }
                    }
                } else {
                    if model.discoverGridBusy && model.discoverGridItems.isEmpty {
                        Spacer()
                        HStack { Spacer(); ProgressView(); Spacer() }
                        Spacer()
                    } else {
                        let columns = Array(repeating: GridItem(.flexible(), spacing: 26), count: 7)
                        ScrollView(.vertical, showsIndicators: false) {
                            LazyVGrid(columns: columns, spacing: 30) {
                                ForEach(Array(model.discoverGridItems.enumerated()), id: \.element.id) { idx, item in
                                    TvPosterCard(
                                        item: item,
                                        width: 224,
                                        showLabels: true,
                                        onFocus: {
                                            focusedGridIndex = idx
                                            if idx >= model.discoverGridItems.count - 14 {
                                                model.loadMoreDiscoverGrid()
                                            }
                                        },
                                        onSelect: { model.openTitleDetail(item: item) }
                                    )
                                }
                            }
                            .padding(.horizontal, 80)
                            .padding(.vertical, 20)

                            if model.discoverGridLoadingMore {
                                ProgressView()
                                    .padding(.vertical, 24)
                            }
                        }
                    }
                }
            }
        }
        .onAppear {
            Task { await model.refreshDiscover(force: false) }
        }
    }
}

// MARK: - Dedicated "See All" 7-Column Infinite Grid

struct TvShelfBrowseView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker
    @State private var focusedIndex: Int = 0

    private var focusedItem: TvCatalogItem? {
        model.shelfBrowseItems.indices.contains(focusedIndex)
            ? model.shelfBrowseItems[focusedIndex]
            : model.shelfBrowseItems.first
    }

    var body: some View {
        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: focusedItem?.backdrop ?? "",
                fallbackPosterUrl: focusedItem?.poster ?? "",
                fallbackTitle: focusedItem?.title ?? model.shelfBrowseTitle,
                seed: focusedItem?.imdbId.hashValue ?? 13,
                bottomScrimAlpha: 0.98
            )

            VStack(alignment: .leading, spacing: 18) {
                HStack(spacing: 20) {
                    Button("Back") { _ = model.navigateBack() }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                        .modifier(TVPlayerReturnTarget())
                    Text(model.shelfBrowseTitle)
                        .font(.system(size: 36, weight: .heavy))
                        .foregroundStyle(.white)
                    if !model.shelfBrowseItems.isEmpty {
                        Text("\(model.shelfBrowseItems.count)\(model.shelfBrowseHasMore ? "+" : "") titles")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                    }
                    Spacer()
                    TvNowPlayingButton()
                    Text(clock.wallClockText)
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TvColor.ink.opacity(0.9))
                }
                .padding(.horizontal, 80)
                .padding(.top, 36)

                if let item = focusedItem {
                    let runtimeMs = TvClockLogic.parseRuntimeMs(item.runtime)
                    let meta = [
                        item.year.map(String.init),
                        runtimeMs.map(TvClockLogic.formatDurationShort),
                        item.rating.isEmpty ? nil : "★ \(item.rating)",
                        clock.endsAtText(remainingMs: runtimeMs)
                    ].compactMap { $0 }.joined(separator: " · ")

                    HStack(spacing: 16) {
                        Text(item.title)
                            .font(.system(size: 28, weight: .bold))
                            .foregroundStyle(.white)
                            .lineLimit(1)
                        if !meta.isEmpty {
                            Text(meta)
                                .font(.system(size: 21, weight: .semibold))
                                .foregroundStyle(TvColor.ink.opacity(0.88))
                                .lineLimit(1)
                        }
                        Spacer()
                        TvPositionCounter(currentIndex: focusedIndex, totalCount: model.shelfBrowseItems.count)
                    }
                    .padding(.horizontal, 80)
                }

                let columns = Array(repeating: GridItem(.flexible(), spacing: 26), count: 7)
                ScrollView(.vertical, showsIndicators: false) {
                    LazyVGrid(columns: columns, spacing: 30) {
                        ForEach(Array(model.shelfBrowseItems.enumerated()), id: \.element.id) { idx, item in
                            TvPosterCard(
                                item: item,
                                width: 224,
                                showLabels: true,
                                onFocus: {
                                    focusedIndex = idx
                                    if idx >= model.shelfBrowseItems.count - 14 {
                                        model.loadMoreShelfBrowse()
                                    }
                                },
                                onSelect: { model.openTitleDetail(item: item) }
                            )
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.vertical, 20)

                    if model.shelfBrowseLoadingMore {
                        ProgressView().padding(.vertical, 24)
                    }
                }
            }
        }
    }
}

// MARK: - Extensive Watch History Screen & Shared Body

struct TvWatchHistoryView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker
    @State private var focusedItem: TvRecentWatchItem?

    private var activeItem: TvRecentWatchItem? {
        focusedItem ?? model.recentlyWatched.first
    }

    var body: some View {
        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: TvArtworkURL.backdropURL(
                    rawUrl: activeItem?.backdropUrl,
                    imdbOrId: activeItem?.imdbId,
                    relayUrl: model.effectiveRelayUrl
                ),
                fallbackPosterUrl: "",
                fallbackTitle: activeItem?.title ?? "Watch History",
                seed: activeItem?.id.hashValue ?? 19,
                bottomScrimAlpha: 0.98
            )

            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 20) {
                    Button("Back") { _ = model.navigateBack() }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                        .modifier(TVPlayerReturnTarget())
                    Text("Watch History")
                        .font(.system(size: 36, weight: .heavy))
                        .foregroundStyle(.white)
                    Text("\(model.recentlyWatched.count) watched")
                        .font(.system(size: 22, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                    Spacer()
                    TvNowPlayingButton()
                    Text(clock.wallClockText)
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TvColor.ink.opacity(0.9))
                }
                .padding(.horizontal, 80)
                .padding(.top, 36)

                TvWatchHistoryGridBody(
                    model: model,
                    clock: clock,
                    onFocusedItem: { focusedItem = $0 }
                )
            }
        }
    }
}

struct TvWatchHistoryGridBody: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker
    let onFocusedItem: (TvRecentWatchItem?) -> Void

    @State private var selectedFilter: TvWatchHistoryFilter = .all
    @State private var focusedIndex: Int = 0

    private var filtered: [TvRecentWatchItem] {
        TvRecentWatchLogic.filter(items: model.recentlyWatched, by: selectedFilter)
    }

    private var focusedItem: TvRecentWatchItem? {
        filtered.indices.contains(focusedIndex) ? filtered[focusedIndex] : filtered.first
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 14) {
                ForEach(TvWatchHistoryFilter.allCases) { f in
                    let count = TvRecentWatchLogic.filter(items: model.recentlyWatched, by: f).count
                    let label = (count > 0 && f != .all) ? "\(f.label) (\(count))" : f.label
                    Button(label) {
                        selectedFilter = f
                        focusedIndex = 0
                    }
                    .buttonStyle(TvChipButtonStyle(selected: selectedFilter == f))
                }
                Spacer()
                if !model.recentlyWatched.isEmpty {
                    Button("Clear History") { model.clearRecentWatchHistory() }
                        .buttonStyle(TvChipButtonStyle(selected: false))
                }
            }
            .padding(.horizontal, 80)
            .focusSection()

            if let item = focusedItem {
                let ago = TvRecentWatchLogic.formatWatchedAgo(
                    watchedAtMs: item.watchedAtMs,
                    nowMs: Int64(clock.now.timeIntervalSince1970 * 1000.0)
                )
                let progress = item.positionMs > 0 && item.durationMs > 0
                    ? "\(TvClockLogic.formatClock(item.positionMs)) / \(TvClockLogic.formatClock(item.durationMs))"
                    : nil
                let meta = [
                    item.subtitle.isEmpty ? nil : item.subtitle,
                    progress,
                    clock.endsAtText(remainingMs: item.remainingMs),
                    ago.isEmpty ? nil : ago
                ].compactMap { $0 }.joined(separator: " · ")

                HStack(spacing: 16) {
                    Text(item.title)
                        .font(.system(size: 28, weight: .bold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    if !meta.isEmpty {
                        Text(meta)
                            .font(.system(size: 21, weight: .semibold))
                            .foregroundStyle(TvColor.ink.opacity(0.88))
                            .lineLimit(1)
                    }
                    Spacer()
                    TvPositionCounter(currentIndex: focusedIndex, totalCount: filtered.count)
                }
                .padding(.horizontal, 80)
            }

            if filtered.isEmpty {
                VStack(spacing: 16) {
                    Spacer()
                    Text(model.recentlyWatched.isEmpty ? "No watch history yet" : "No \(selectedFilter.label.lowercased()) items in history")
                        .font(.system(size: 30, weight: .bold))
                        .foregroundStyle(.white)
                    Text("Everything you watch across movies, shows, and videos is saved here so you can jump right back in.")
                        .font(.system(size: 22))
                        .foregroundStyle(TvColor.dim)
                    if model.recentlyWatched.isEmpty {
                        Button("Browse Discover") { model.selectTab(.discover) }
                            .buttonStyle(TvActionPillButtonStyle(primary: true))
                    } else {
                        Button("Show All History") { selectedFilter = .all }
                            .buttonStyle(TvActionPillButtonStyle(primary: true))
                    }
                    Spacer()
                }
                .frame(maxWidth: .infinity)
            } else {
                let columns = Array(repeating: GridItem(.flexible(), spacing: 28), count: 4)
                ScrollView(.vertical, showsIndicators: false) {
                    LazyVGrid(columns: columns, spacing: 32) {
                        ForEach(Array(filtered.enumerated()), id: \.element.id) { idx, item in
                            let ago = TvRecentWatchLogic.formatWatchedAgo(
                                watchedAtMs: item.watchedAtMs,
                                nowMs: Int64(clock.now.timeIntervalSince1970 * 1000.0)
                            )
                            let cardMeta = [item.subtitle.isEmpty ? nil : item.subtitle, ago.isEmpty ? nil : ago]
                                .compactMap { $0 }
                                .joined(separator: " · ")
                            TvRecentWatchCard(
                                item: item,
                                relayUrl: model.effectiveRelayUrl,
                                width: 410,
                                metaLine: cardMeta,
                                onFocus: {
                                    focusedIndex = idx
                                    onFocusedItem(item)
                                },
                                onSelect: { model.openRecentWatch(item) },
                                onContextAction: {
                                    model.quickMenu = TvQuickActionMenu(
                                        title: item.title,
                                        subtitle: cardMeta.isEmpty ? "Watch history" : cardMeta,
                                        actions: [
                                            TvQuickAction("Resume", primary: true) { model.openRecentWatch(item) },
                                            TvQuickAction("Open Details") { model.openRecentWatchDetails(item) },
                                            TvQuickAction("Remove from History") { model.removeRecentWatch(item.id) },
                                            TvQuickAction("Clear All Watch History") { model.clearRecentWatchHistory() }
                                        ]
                                    )
                                }
                            )
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.vertical, 20)
                }
            }
        }
        .onChange(of: focusedItem) { _, item in
            onFocusedItem(item)
        }
    }
}

// MARK: - Library Screen (Movies, TV Shows, Clips, Music, History)

struct TvLibraryView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker
    @State private var focusedHistoryItem: TvRecentWatchItem?

    private var filteredEntries: [TvLibraryEntry] {
        switch model.libraryFilter {
        case .movies:
            return model.libraryEntries.filter { !$0.isAudio && !$0.isSeries }
        case .shows:
            return model.libraryEntries.filter { !$0.isAudio && $0.isSeries }
        case .clips:
            return model.libraryEntries.filter { !$0.isAudio && TvArtworkURL.extractImdbId($0.mediaId) == nil }
        case .music:
            return model.libraryEntries.filter { $0.isAudio }
        case .history:
            return []
        }
    }

    var body: some View {
        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: model.libraryFilter == .history
                    ? TvArtworkURL.backdropURL(
                        rawUrl: focusedHistoryItem?.backdropUrl ?? model.recentlyWatched.first?.backdropUrl,
                        imdbOrId: focusedHistoryItem?.imdbId ?? model.recentlyWatched.first?.imdbId,
                        relayUrl: model.effectiveRelayUrl
                    )
                    : "",
                fallbackPosterUrl: "",
                fallbackTitle: "Library",
                seed: 3,
                bottomScrimAlpha: 0.98
            )

            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 14) {
                    ForEach(TvLibraryFilter.allCases) { f in
                        let count: Int = {
                            switch f {
                            case .movies: return model.libraryEntries.filter { !$0.isAudio && !$0.isSeries }.count
                            case .shows: return model.libraryEntries.filter { !$0.isAudio && $0.isSeries }.count
                            case .clips: return model.libraryEntries.filter { !$0.isAudio && TvArtworkURL.extractImdbId($0.mediaId) == nil }.count
                            case .music: return model.libraryEntries.filter { $0.isAudio }.count
                            case .history: return model.recentlyWatched.count
                            }
                        }()
                        Button("\(f.label) (\(count))") {
                            model.libraryFilter = f
                        }
                        .buttonStyle(TvChipButtonStyle(selected: model.libraryFilter == f))
                    }
                    Spacer()
                    Button("Refresh") {
                        Task { await model.refreshRelayAndLibrary() }
                    }
                    .buttonStyle(TvChipButtonStyle(selected: false))
                }
                .padding(.horizontal, 80)
                .padding(.top, 118)
                .focusSection()

                if model.libraryFilter == .history {
                    TvWatchHistoryGridBody(
                        model: model,
                        clock: clock,
                        onFocusedItem: { focusedHistoryItem = $0 }
                    )
                } else if filteredEntries.isEmpty {
                    VStack(spacing: 16) {
                        Spacer()
                        Text("No \(model.libraryFilter.label.lowercased()) in your library yet")
                            .font(.system(size: 30, weight: .bold))
                            .foregroundStyle(.white)
                        Text("Connect your PearTube Relay in Account or browse Discover to watch movies and shows.")
                            .font(.system(size: 22))
                            .foregroundStyle(TvColor.dim)
                        HStack(spacing: 18) {
                            Button("Discover") { model.selectTab(.discover) }
                                .buttonStyle(TvActionPillButtonStyle(primary: true))
                            Button("Account & Relay") { model.selectTab(.account) }
                                .buttonStyle(TvActionPillButtonStyle())
                        }
                        Spacer()
                    }
                    .frame(maxWidth: .infinity)
                } else {
                    let columns = Array(repeating: GridItem(.flexible(), spacing: 26), count: 6)
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVGrid(columns: columns, spacing: 28) {
                            ForEach(filteredEntries) { entry in
                                let imdb = TvArtworkURL.extractImdbId(entry.mediaId) ?? ""
                                let item = TvCatalogItem(
                                    id: entry.key,
                                    imdbId: imdb.isEmpty ? entry.key : imdb,
                                    type: entry.isSeries ? "series" : "movie",
                                    title: entry.title,
                                    year: Int(entry.year),
                                    poster: TvArtworkURL.posterURL(rawUrl: nil, imdbOrId: imdb, relayUrl: model.effectiveRelayUrl),
                                    backdrop: TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: imdb, relayUrl: model.effectiveRelayUrl),
                                    inLibrary: true,
                                    savedLocally: true,
                                    libraryCopies: 1
                                )
                                TvPosterCard(
                                    item: item,
                                    width: 248,
                                    showLabels: true,
                                    onFocus: {},
                                    onSelect: { model.playLibraryEntry(entry) }
                                )
                            }
                        }
                        .padding(.horizontal, 80)
                        .padding(.vertical, 20)
                    }
                }
            }
        }
    }
}

// MARK: - Search Screen (Persistent Recent Searches + Live Suggestions + Quick Search + Trending)

struct TvSearchView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    private let quickQueries = ["Sci-Fi", "Action", "Comedy", "Thriller", "Documentary", "Animation", "4K"]

    private var matchingHistory: [TvSearchHistoryEntry] {
        TvSearchHistoryLogic.matchingSuggestions(existing: model.searchHistory, prefix: model.searchQuery)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            // Search bar row
            HStack(spacing: 18) {
                TextField("Search movies, shows, or genres…", text: $model.searchQuery)
                    .font(.system(size: 24, weight: .medium))
                    .padding(.horizontal, 18)
                    .padding(.vertical, 12)
                    .tvFieldChrome()
                    .onSubmit {
                        model.submitSearch()
                    }

                Button("Search All") {
                    model.submitSearch()
                }
                .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))

                if !model.searchQuery.isEmpty {
                    Button("Clear") {
                        model.clearSearchQuery()
                    }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                }
            }
            .padding(.horizontal, 80)
            .padding(.top, 118)
            .focusSection()

            // Live matching suggestions from Search History while typing
            if !model.searchQuery.isEmpty && !matchingHistory.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 12) {
                        Text("Recent:")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(TvColor.dim)
                        ForEach(matchingHistory) { entry in
                            Button(entry.query) {
                                model.submitSearch(entry.query)
                            }
                            .buttonStyle(TvChipButtonStyle(selected: true))
                        }
                    }
                    .padding(.horizontal, 80)
                    .padding(.vertical, 4)
                }
                .focusSection()
            }

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 28) {
                    if model.searchQuery.isEmpty {
                        if !model.searchHistory.isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                HStack {
                                    Text("Recent Searches")
                                        .font(.system(size: 26, weight: .bold))
                                        .foregroundStyle(.white)
                                    Spacer()
                                    Button("Clear History") {
                                        model.clearSearchHistory()
                                    }
                                    .buttonStyle(TvChipButtonStyle(selected: false))
                                }
                                .padding(.horizontal, 80)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 14) {
                                        ForEach(model.searchHistory.prefix(16)) { entry in
                                            Button(entry.query) {
                                                model.submitSearch(entry.query)
                                            }
                                            .buttonStyle(TvChipButtonStyle(selected: true))
                                            .contextMenu {
                                                Button("Search Again") { model.submitSearch(entry.query) }
                                                Button("Remove from Search History") { model.removeSearchHistory(entry.query) }
                                                Button("Clear All Search History") { model.clearSearchHistory() }
                                            }
                                        }
                                    }
                                    .padding(.horizontal, 80)
                                    .padding(.vertical, 6)
                                }
                                .focusSection()
                            }
                        }

                        VStack(alignment: .leading, spacing: 14) {
                            Text("Quick Search")
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(TvColor.dim)
                                .padding(.horizontal, 80)

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 14) {
                                    ForEach(quickQueries, id: \.self) { term in
                                        Button(term) {
                                            model.submitSearch(term)
                                        }
                                        .buttonStyle(TvChipButtonStyle(selected: false))
                                    }
                                }
                                .padding(.horizontal, 80)
                                .padding(.vertical, 6)
                            }
                            .focusSection()
                        }

                        if let trending = model.homeShelves.first, !trending.items.isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                Text("Trending Now")
                                    .font(.system(size: 28, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 80)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 26) {
                                        ForEach(trending.items.prefix(16)) { item in
                                            TvPosterCard(
                                                item: item,
                                                showLabels: true,
                                                onFocus: {},
                                                onSelect: { model.openTitleDetail(item: item) }
                                            )
                                        }
                                    }
                                    .padding(.horizontal, 80)
                                    .padding(.vertical, 16)
                                }
                                .focusSection()
                            }
                        }
                    } else if model.searchBusy {
                        HStack {
                            Spacer()
                            ProgressView("Searching \"\(model.searchQuery)\"…")
                                .padding(.top, 80)
                            Spacer()
                        }
                    } else if model.searchResults.isEmpty {
                        VStack(spacing: 12) {
                            Text("No results for \"\(model.searchQuery)\"")
                                .font(.system(size: 28, weight: .bold))
                                .foregroundStyle(.white)
                            Text("Try another title, actor, or genre.")
                                .font(.system(size: 22))
                                .foregroundStyle(TvColor.dim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 80)
                    } else {
                        VStack(alignment: .leading, spacing: 14) {
                            Text("Discover Catalog (\(model.searchResults.count))")
                                .font(.system(size: 28, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 80)

                            let columns = Array(repeating: GridItem(.flexible(), spacing: 26), count: 7)
                            LazyVGrid(columns: columns, spacing: 30) {
                                ForEach(model.searchResults) { item in
                                    TvPosterCard(
                                        item: item,
                                        width: 224,
                                        showLabels: true,
                                        onFocus: {},
                                        onSelect: { model.openTitleDetail(item: item) }
                                    )
                                }
                            }
                            .padding(.horizontal, 80)
                            .padding(.vertical, 16)
                        }
                    }
                }
                .padding(.bottom, 48)
            }
        }
    }
}

// MARK: - Title Detail Screen (Full-Bleed ClearLogo + Season 1 First / Specials Last + 16:9 Episodes)

struct TvTitleDetailView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    let imdbId: String
    let type: String
    let fallbackTitle: String
    let year: Int?
    let posterUrl: String
    let backdropUrl: String
    let initialSeason: Int?
    let initialEpisode: Int?

    @State private var selectedSeason: Int = 1
    @State private var focusedEpisode: TvCatalogEpisode?
    @State private var didApplyInitialSeason = false

    private var detail: TvCatalogDetail? { model.detailData }
    private var isSeries: Bool { (detail?.type ?? type).lowercased() == "series" }
    private var displayTitle: String { detail?.title ?? fallbackTitle }

    private var recentForTitle: TvRecentWatchItem? {
        TvRecentWatchLogic.latestWatchedForImdb(model.recentlyWatched, imdbId: imdbId)
    }

    private var effectiveResumeEpisode: (season: Int?, episode: Int?) {
        TvRecentWatchLogic.resolveResumeEpisode(
            routeSeason: initialSeason,
            routeEpisode: initialEpisode,
            recent: recentForTitle
        )
    }

    private var seasons: [Int] {
        let raw = Array(Set((detail?.episodes ?? []).map(\.season))).sorted()
        return raw.filter { $0 > 0 } + raw.filter { $0 == 0 }
    }

    private var seasonEpisodes: [TvCatalogEpisode] {
        (detail?.episodes ?? []).filter { $0.season == selectedSeason }
    }

    private var stageEpisode: TvCatalogEpisode? {
        if let focusedEpisode { return focusedEpisode }
        let target = effectiveResumeEpisode
        if let ep = target.episode, target.season == nil || target.season == selectedSeason,
           let matched = seasonEpisodes.first(where: { $0.episode == ep }) {
            return matched
        }
        return seasonEpisodes.first
    }

    private var playTargetSeason: Int? {
        guard isSeries else { return nil }
        return stageEpisode?.season ?? effectiveResumeEpisode.season ?? selectedSeason
    }

    private var playTargetEpisode: Int? {
        guard isSeries else { return nil }
        return stageEpisode?.episode ?? effectiveResumeEpisode.episode ?? 1
    }

    private var stageResumeMs: Int64 {
        TvRecentWatchLogic.resumePositionMs(
            items: model.recentlyWatched,
            imdbId: imdbId,
            season: playTargetSeason,
            episode: playTargetEpisode
        )
    }

    private func applyInitialSeasonIfNeeded() {
        guard !didApplyInitialSeason, !seasons.isEmpty else { return }
        didApplyInitialSeason = true
        if let targetSeason = effectiveResumeEpisode.season, seasons.contains(targetSeason) {
            selectedSeason = targetSeason
        } else {
            selectedSeason = seasons.first(where: { $0 > 0 }) ?? seasons.first ?? 1
        }
    }

    var body: some View {
        let effectiveBackdrop: String = {
            if let thumb = stageEpisode?.thumbnail, !thumb.isEmpty { return thumb }
            if let d = detail, !d.backdrop.isEmpty { return d.backdrop }
            return backdropUrl.isEmpty ? TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: imdbId, relayUrl: model.effectiveRelayUrl) : backdropUrl
        }()
        let runtimeMs = TvClockLogic.parseRuntimeMs(detail?.runtime)
        let stage = TvStagePreview(
            key: "detail:\(imdbId):\(stageEpisode?.id ?? "")",
            title: displayTitle,
            eyebrow: isSeries ? "SERIES" : "MOVIE",
            subtitle: (isSeries && stageEpisode != nil) ? "\(stageEpisode?.codeLabel ?? "") · \(stageEpisode?.title ?? "")" : "",
            year: detail?.year ?? year,
            runtimeMs: runtimeMs,
            remainingMs: runtimeMs,
            rating: detail?.rating ?? "",
            genres: detail?.genres ?? [],
            description: (isSeries && !(stageEpisode?.overview.isEmpty ?? true)) ? (stageEpisode?.overview ?? "") : (detail?.description ?? ""),
            backdropUrl: effectiveBackdrop,
            fallbackPosterUrl: detail?.poster ?? posterUrl,
            logoUrl: TvArtworkURL.logoURL(imdbOrId: imdbId),
            seed: imdbId.hashValue,
            badge: (isSeries && !(stageEpisode?.released.isEmpty ?? true)) ? String((stageEpisode?.released ?? "").prefix(10)) : ""
        )

        ZStack {
            TvFullBleedBackdrop(
                backdropUrl: effectiveBackdrop,
                fallbackPosterUrl: detail?.poster ?? posterUrl,
                fallbackTitle: displayTitle,
                seed: imdbId.hashValue,
                bottomScrimAlpha: 0.96
            )

            VStack(alignment: .leading, spacing: 20) {
                // Top ambient bar with Season tabs (for series) + clock
                HStack(spacing: 16) {
                    Button("Back") { _ = model.navigateBack() }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                        .modifier(TVPlayerReturnTarget())

                    if isSeries && seasons.count > 1 {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 12) {
                                ForEach(seasons, id: \.self) { s in
                                    Button(s == 0 ? "Specials" : "Season \(s)") {
                                        selectedSeason = s
                                        focusedEpisode = nil
                                    }
                                    .buttonStyle(TvChipButtonStyle(selected: selectedSeason == s))
                                }
                            }
                            .padding(.vertical, 4)
                        }
                    } else {
                        Text(isSeries ? "Series" : "Movie")
                            .font(.system(size: 24, weight: .semibold))
                            .foregroundStyle(TvColor.ink.opacity(0.88))
                    }

                    Spacer()
                    TvNowPlayingButton()
                    Text(clock.wallClockText)
                        .font(.system(size: 24, weight: .semibold))
                        .foregroundStyle(TvColor.ink.opacity(0.92))
                }
                .padding(.horizontal, 80)
                .padding(.top, 32)
                .focusSection()

                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 26) {
                        VStack(alignment: .leading, spacing: 20) {
                            TvFocusStageHeader(
                                stage: stage,
                                clock: clock,
                                maxDescriptionLines: isSeries ? 2 : 3,
                                compact: isSeries
                            )

                            HStack(spacing: 18) {
                                let resumeMs = stageResumeMs
                                let targetCode: String = {
                                    if let ep = stageEpisode { return ep.codeLabel }
                                    if let s = playTargetSeason, let e = playTargetEpisode {
                                        return String(format: "S%02dE%02d", s, e)
                                    }
                                    return "S01E01"
                                }()
                                let playLabel: String = {
                                    if isSeries {
                                        if resumeMs > 0 {
                                            return "Continue \(targetCode) · \(TvClockLogic.formatClock(resumeMs))"
                                        }
                                        return "Play \(targetCode)"
                                    }
                                    if resumeMs > 0 {
                                        return "Resume · \(TvClockLogic.formatClock(resumeMs))"
                                    }
                                    return "Play"
                                }()
                                Button(playLabel) {
                                    model.playCatalogTitle(
                                        imdbId: imdbId,
                                        type: isSeries ? "series" : "movie",
                                        title: displayTitle,
                                        year: detail?.year ?? year,
                                        season: playTargetSeason,
                                        episode: playTargetEpisode,
                                        backdropUrl: effectiveBackdrop
                                    )
                                }
                                .buttonStyle(TvActionPillButtonStyle(primary: true))

                                Button("Sources") {
                                    model.openSourcesPicker(
                                        imdbId: imdbId,
                                        type: isSeries ? "series" : "movie",
                                        title: displayTitle,
                                        year: detail?.year ?? year,
                                        season: playTargetSeason,
                                        episode: playTargetEpisode
                                    )
                                }
                                .buttonStyle(TvActionPillButtonStyle())
                            }
                        }
                        .padding(.horizontal, 80)
                        .focusSection()

                        if isSeries && !seasonEpisodes.isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                Text("\(selectedSeason == 0 ? "Specials" : "Season \(selectedSeason)") · \(seasonEpisodes.count) episodes")
                                    .font(.system(size: 26, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 80)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 28) {
                                        ForEach(seasonEpisodes) { ep in
                                            TvEpisodeCard(
                                                episode: ep,
                                                fallbackBackdrop: effectiveBackdrop,
                                                onFocus: { focusedEpisode = ep },
                                                onSelect: {
                                                    model.playCatalogTitle(
                                                        imdbId: imdbId,
                                                        type: "series",
                                                        title: displayTitle,
                                                        year: detail?.year ?? year,
                                                        season: ep.season,
                                                        episode: ep.episode,
                                                        backdropUrl: ep.thumbnail.isEmpty ? effectiveBackdrop : ep.thumbnail
                                                    )
                                                }
                                            )
                                        }
                                    }
                                    .padding(.horizontal, 80)
                                    .padding(.vertical, 16)
                                }
                                .focusSection()
                            }
                        }

                        if let cast = detail?.cast, !cast.isEmpty {
                            VStack(alignment: .leading, spacing: 12) {
                                Text("Cast")
                                    .font(.system(size: 24, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 80)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    HStack(spacing: 14) {
                                        ForEach(cast.prefix(12), id: \.self) { person in
                                            Text(person)
                                                .font(.system(size: 20, weight: .semibold))
                                                .foregroundStyle(TvColor.ink)
                                                .padding(.horizontal, 20)
                                                .padding(.vertical, 10)
                                                .background(TvColor.raised.opacity(0.84), in: Capsule())
                                        }
                                    }
                                    .padding(.horizontal, 80)
                                }
                            }
                        }

                        if !model.similarItems.isEmpty {
                            VStack(alignment: .leading, spacing: 14) {
                                Text(isSeries ? "Similar Shows" : "Similar Movies")
                                    .font(.system(size: 26, weight: .bold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 80)

                                ScrollView(.horizontal, showsIndicators: false) {
                                    LazyHStack(spacing: 26) {
                                        ForEach(model.similarItems) { item in
                                            TvPosterCard(
                                                item: item,
                                                showLabels: true,
                                                onFocus: {},
                                                onSelect: { model.openTitleDetail(item: item) }
                                            )
                                        }
                                    }
                                    .padding(.horizontal, 80)
                                    .padding(.vertical, 16)
                                }
                                .focusSection()
                            }
                        }
                    }
                    .padding(.bottom, 50)
                }
            }

            .disabled(model.showSourcesSheet)
            .accessibilityHidden(model.showSourcesSheet)

            if model.showSourcesSheet {
                TvSourcesOverlay(
                    title: displayTitle,
                    candidates: model.sourcesCandidates,
                    busy: model.sourcesBusy,
                    onSelect: { cand in
                        model.playCatalogTitle(
                            imdbId: imdbId,
                            type: isSeries ? "series" : "movie",
                            title: displayTitle,
                            year: detail?.year ?? year,
                            season: playTargetSeason,
                            episode: playTargetEpisode,
                            backdropUrl: effectiveBackdrop,
                            candidateId: cand.id,
                            directStreamUrl: cand.streamUrl.isEmpty ? nil : cand.streamUrl,
                            providerOverride: cand.provider
                        )
                    },
                    onDismiss: { model.showSourcesSheet = false }
                )
            }
        }
        .task(id: "\(imdbId)|\(type)") {
            model.ensureTitleDetailLoaded(
                imdbId: imdbId,
                type: type,
                fallbackTitle: fallbackTitle,
                year: year
            )
        }
        .onAppear {
            applyInitialSeasonIfNeeded()
        }
        .onChange(of: detail?.episodes.count ?? 0) { _, _ in
            applyInitialSeasonIfNeeded()
        }
    }
}

private struct TvEpisodeCard: View {
    let episode: TvCatalogEpisode
    let fallbackBackdrop: String
    let onFocus: () -> Void
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 10) {
                ZStack(alignment: .topTrailing) {
                    TvAsyncImageView(
                        urlString: episode.thumbnail.isEmpty ? fallbackBackdrop : episode.thumbnail,
                        fallbackTitle: episode.codeLabel,
                        seed: episode.id.hashValue
                    )
                    .frame(width: 390, height: 220)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(isFocused ? Color.white : TvColor.artEdge, lineWidth: isFocused ? TvStroke.tvFocus : TvStroke.hairline)
                    )

                    Text("E\(episode.episode)")
                        .font(.system(size: 16, weight: .bold))
                        .foregroundStyle(.white)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 5)
                        .background(TvColor.bg.opacity(0.84), in: RoundedRectangle(cornerRadius: 8))
                        .padding(12)
                }
                .shadow(color: Color.black.opacity(isFocused ? 0.65 : 0.25), radius: isFocused ? 22 : 8, y: isFocused ? 10 : 4)

                Text(episode.title)
                    .font(.system(size: 21, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? .white : TvColor.ink.opacity(0.92))
                    .lineLimit(1)
                    .frame(width: 390, alignment: .leading)
            }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .scaleEffect(isFocused ? 1.05 : 1.0)
        .animation(.easeOut(duration: 0.16), value: isFocused)
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus() }
        }
    }
}

private struct TvSourcesOverlay: View {
    let title: String
    let candidates: [TvStreamCandidate]
    let busy: Bool
    let onSelect: (TvStreamCandidate) -> Void
    let onDismiss: () -> Void

    var body: some View {
        ZStack {
            Color.black.opacity(0.76).ignoresSafeArea()

            VStack(alignment: .leading, spacing: 22) {
                HStack {
                    Text("Sources · \(title)")
                        .font(.system(size: 32, weight: .bold))
                        .foregroundStyle(.white)
                        .lineLimit(1)
                    Spacer()
                    Button("Close", action: onDismiss)
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                }

                if busy {
                    HStack {
                        Spacer()
                        ProgressView("Searching providers & indexers…")
                        Spacer()
                    }
                    .padding(.vertical, 60)
                } else if candidates.isEmpty {
                    VStack(spacing: 12) {
                        Text("No external sources found")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundStyle(.white)
                        Text("Connect a PearTube Relay with Debrid or Stremio providers configured in Account.")
                            .font(.system(size: 21))
                            .foregroundStyle(TvColor.dim)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 60)
                } else {
                    ScrollView(.vertical) {
                        VStack(spacing: 14) {
                            ForEach(candidates) { cand in
                                Button {
                                    onSelect(cand)
                                } label: {
                                    HStack(spacing: 16) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            Text(cand.title)
                                                .font(.system(size: 22, weight: .bold))
                                                .lineLimit(1)
                                            Text(candidateSubtitle(cand))
                                                .font(.system(size: 18, weight: .medium))
                                                .opacity(0.8)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        Text("Play")
                                            .font(.system(size: 20, weight: .bold))
                                    }
                                    .frame(maxWidth: .infinity)
                                }
                                .buttonStyle(TvActionPillButtonStyle(compact: true))
                            }
                        }
                    }
                    .frame(maxHeight: 540)
                }
            }
            .padding(42)
            .frame(maxWidth: 1120)
            .tvPanel(cornerRadius: 28)
        }
        .onExitCommand(perform: onDismiss)
    }

    private func candidateSubtitle(_ cand: TvStreamCandidate) -> String {
        var parts: [String] = []
        if !cand.provider.isEmpty { parts.append(cand.provider) }
        if !cand.quality.isEmpty { parts.append(cand.quality) }
        if !cand.sizeText.isEmpty { parts.append(cand.sizeText) }
        if cand.cached { parts.append("Cached") }
        return parts.joined(separator: " · ")
    }
}

// MARK: - Providers & Account Rooms

struct TvProvidersView: View {
    @ObservedObject var model: TvAppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            Text("Providers & Indexers")
                .font(.system(size: 38, weight: .heavy))
                .foregroundStyle(.white)
                .padding(.top, 118)

            HStack(spacing: 24) {
                providerStatCard(
                    title: "Relay Link",
                    value: model.relayStatus.connected ? "Connected" : "Public Catalog",
                    accent: model.relayStatus.connected ? TvColor.ok : TvColor.brandHover
                )
                providerStatCard(
                    title: "Debrid Services",
                    value: "\(model.relayStatus.debridCount) active",
                    accent: TvColor.ink
                )
                providerStatCard(
                    title: "Indexers",
                    value: "\(model.relayStatus.indexerCount) active",
                    accent: TvColor.ink
                )
                providerStatCard(
                    title: "P2P Peers",
                    value: "\(model.relayStatus.peers)",
                    accent: TvColor.ok
                )
            }

            VStack(alignment: .leading, spacing: 14) {
                Text("Streaming Sources")
                    .font(.system(size: 26, weight: .bold))
                    .foregroundStyle(.white)
                Text("PearTube TV uses your connected PearTube Relay for Real-Debrid, TorBox, Stremio add-ons, Torznab indexers, and private P2P channels. Configure your relay in the Account tab.")
                    .font(.system(size: 22))
                    .foregroundStyle(TvColor.dim)
                    .frame(maxWidth: 1100, alignment: .leading)

                HStack(spacing: 18) {
                    Button("Configure Relay in Account") {
                        model.selectTab(.account)
                    }
                    .buttonStyle(TvActionPillButtonStyle(primary: true))

                    Button("Refresh Provider Status") {
                        Task { await model.refreshRelayAndLibrary() }
                    }
                    .buttonStyle(TvActionPillButtonStyle())
                }
                .padding(.top, 8)
            }
            .padding(32)
            .tvPanel(cornerRadius: 22)

            Spacer()
        }
        .padding(.horizontal, 80)
    }

    private func providerStatCard(title: String, value: String, accent: Color) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(.system(size: 19, weight: .semibold))
                .foregroundStyle(TvColor.dim)
            Text(value)
                .font(.system(size: 28, weight: .bold))
                .foregroundStyle(accent)
        }
        .padding(26)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tvPanel(cornerRadius: 18)
    }
}

struct TvAccountView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject private var discovery: TvRelayDiscovery
    @State private var relayDraft: String = ""

    init(model: TvAppModel) {
        self.model = model
        self._discovery = ObservedObject(wrappedValue: model.relayDiscovery)
    }

    var body: some View {
        ScrollView(.vertical, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 26) {
                Text("Account & Relay")
                    .font(.system(size: 38, weight: .heavy))
                    .foregroundStyle(.white)
                    .padding(.top, 118)

                VStack(alignment: .leading, spacing: 16) {
                    Text("PearTube Home Relay")
                        .font(.system(size: 26, weight: .bold))
                        .foregroundStyle(.white)
                    Text("Enter your LAN PearTube Relay address (for example http://192.168.1.50:8174) or select a discovered relay below.")
                        .font(.system(size: 21))
                        .foregroundStyle(TvColor.dim)

                    HStack(spacing: 16) {
                        TextField("http://192.168.1.50:8174", text: $relayDraft)
                            .font(.system(size: 24))
                            .padding(.horizontal, 18)
                            .padding(.vertical, 12)
                            .tvFieldChrome()
                        Button("Save & Connect") {
                            model.saveRelayUrl(relayDraft)
                        }
                        .buttonStyle(TvActionPillButtonStyle(primary: true, compact: true))
                        if !model.relayUrl.isEmpty {
                            Button("Disconnect") {
                                relayDraft = ""
                                model.saveRelayUrl("")
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                        }
                    }

                    HStack(spacing: 10) {
                        Circle()
                            .fill(model.relayStatus.connected ? TvColor.ok : TvColor.warn)
                            .frame(width: 12, height: 12)
                        Text(model.relayStatus.connected
                             ? "Connected to \(model.effectiveRelayUrl ?? "") (\(model.libraryEntries.count) library items)"
                             : "Not connected to a local relay — browsing public catalog directly")
                            .font(.system(size: 20, weight: .medium))
                            .foregroundStyle(TvColor.ink.opacity(0.9))
                    }
                }
                .padding(32)
                .tvPanel(cornerRadius: 22)

                if !discovery.discoveredRelays.isEmpty {
                    VStack(alignment: .leading, spacing: 14) {
                        Text("Discovered Relays on Wi-Fi")
                            .font(.system(size: 26, weight: .bold))
                            .foregroundStyle(.white)
                        ForEach(discovery.discoveredRelays) { peer in
                            Button {
                                relayDraft = peer.url
                                model.saveRelayUrl(peer.url)
                            } label: {
                                HStack {
                                    Text(peer.name)
                                    Spacer()
                                    Text(peer.url).foregroundStyle(TvColor.dim)
                                }
                            }
                            .buttonStyle(TvActionPillButtonStyle(compact: true))
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 16) {
                    Text("History & Storage")
                        .font(.system(size: 26, weight: .bold))
                        .foregroundStyle(.white)
                    HStack(spacing: 18) {
                        Button("Open Watch History (\(model.recentlyWatched.count))") {
                            model.openWatchHistory()
                        }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))

                        Button("Clear Watch History") {
                            model.clearRecentWatchHistory()
                        }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))

                        Button("Clear Search History (\(model.searchHistory.count))") {
                            model.clearSearchHistory()
                        }
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                    }
                }
                .padding(32)
                .tvPanel(cornerRadius: 22)
            }
            .padding(.horizontal, 80)
            .padding(.bottom, 60)
        }
        .onAppear {
            relayDraft = model.relayUrl
        }
    }
}
