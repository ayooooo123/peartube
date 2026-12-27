import SwiftUI

// MARK: - Root Screen

struct TvRootView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    var body: some View {
        TvRootViewBody(
            model: model,
            music: model.musicPlayer,
            clock: clock
        )
    }
}

private struct TvRootViewBody: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var music: TvMusicPlayerController
    @ObservedObject var clock: TvClockTicker

    var body: some View {
        ZStack {
            TvColor.bg.ignoresSafeArea()

            if let playback = model.activePlayback {
                TvPlayerView(
                    session: playback,
                    clock: clock,
                    nextQueuedItem: model.nextQueuedItem,
                    onPlayNext: {
                        model.playNextInQueue()
                    },
                    onProgress: { pos, dur in
                        model.updatePlaybackProgress(session: playback, positionMs: pos, durationMs: dur)
                    },
                    onClose: { pos, dur in
                        if pos > 0 {
                            model.updatePlaybackProgress(session: playback, positionMs: pos, durationMs: dur)
                        }
                        model.stopPlayback()
                    },
                    onControllerAttach: { controller in
                        model.activeVideoController = controller
                    },
                    furthestMs: model.furthestPositions[playback.recentWatchId]?.ms ?? 0
                )
                .id(playback.id)
            } else if music.state.isActive && music.state.expanded {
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
                        _ = model.navigateBack()
                    }

                    TvMusicMiniDock(music: music)
                }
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

            if let menu = model.quickMenu {
                TvQuickActionOverlay(menu: menu, onDismiss: { model.quickMenu = nil })
            }
        }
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
                                            TvSeeAllPosterCard(shelfTitle: shelf.title, width: 216, height: 324) {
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
                                                TvSeeAllPosterCard(shelfTitle: shelf.title, width: 216, height: 324) {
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
                    Text(model.shelfBrowseTitle)
                        .font(.system(size: 36, weight: .heavy))
                        .foregroundStyle(.white)
                    if !model.shelfBrowseItems.isEmpty {
                        Text("\(model.shelfBrowseItems.count)\(model.shelfBrowseHasMore ? "+" : "") titles")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                    }
                    Spacer()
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
                    Text("Watch History")
                        .font(.system(size: 36, weight: .heavy))
                        .foregroundStyle(.white)
                    Text("\(model.recentlyWatched.count) watched")
                        .font(.system(size: 22, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                    Spacer()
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
