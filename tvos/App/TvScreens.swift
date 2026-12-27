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

    /// Goes up each time a cover closes, so the row that led there takes the focus back.
    @State private var focusReturns = 0

    var body: some View {
        let showsFullMusic = music.state.isActive && music.state.expanded
        let fullVideo = model.activePlayback != nil && !presentation.minimized
        let mini = model.activePlayback != nil && presentation.minimized
        let obscured = !fullVideo && model.showSourcesSheet
        let controlsActive = mini && presentation.controlsVisible && !obscured
        let browserVisible = !fullVideo && !showsFullMusic
        let browserBlocked = !browserVisible || controlsActive
        ZStack {
            TvColor.bg.ignoresSafeArea()

            browse(blocked: browserBlocked)
                .environment(\.tvFocusReturns, focusReturns)
                .opacity(browserVisible ? 1 : 0)
                .modifier(TVPlayerBrowser(presentation, blocked: browserBlocked))

            if showsFullMusic && !fullVideo {
                TvFullMusicPlayerView(music: music, clock: clock)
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
                    furthestMs: model.furthestPositions[playback.recentWatchId]?.ms ?? 0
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
        }
        .onChange(of: obscured) { _, visible in
            if visible { presentation.dismissControls() }
        }
        .onChange(of: fullVideo) { _, full in
            // Minimizing hands the focus to the Now playing button instead.
            if !full && model.activePlayback == nil { focusReturns += 1 }
        }
        .onChange(of: showsFullMusic) { _, full in
            if !full { focusReturns += 1 }
        }
        .onChange(of: model.routeStack.count) { old, new in
            if new < old { focusReturns += 1 }
        }
        .onPlayPauseCommand(perform: mini ? { model.activeVideoController?.togglePlayPause() } : nil)
    }

    /// Screens that lead somewhere stay in place under the next one, so Back returns to the same
    /// card and scroll position.
    private func browse(blocked: Bool) -> some View {
        ZStack(alignment: .bottom) {
            ZStack {
                ZStack(alignment: .top) {
                    tabScreen
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    TvTopNavBar(
                        activeTab: model.activeTab,
                        onSelectTab: { model.selectTab($0) },
                        musicState: music.state,
                        onOpenMusicPlayer: { music.expand() },
                        onOpenCastHelp: { model.showCastHelp() }
                    )
                    .ignoresSafeArea()
                }
                .environment(\.tvScreenId, "tab.\(model.activeTab.rawValue)")
                .modifier(TvCovered(covered: !model.routeStack.isEmpty))

                ForEach(Array(model.routeStack.enumerated()), id: \.offset) { index, route in
                    let isTop = index == model.routeStack.count - 1
                    if isTop || route.staysInPlace {
                        routeScreen(route)
                            .id(route)
                            .environment(\.tvScreenId, "route.\(index)")
                            .modifier(TvCovered(covered: !isTop))
                    }
                }
            }
            // With nothing to go back to, Menu leaves the app.
            .onExitCommand(perform: model.canNavigateBack && !blocked ? { model.navigateBack() } : nil)

            TvMusicMiniDock(music: music)
        }
    }

    @ViewBuilder
    private var tabScreen: some View {
        switch model.activeTab {
        case .home:
            TvHomeView(model: model)
        case .watch:
            TvWatchView(model: model)
        case .listen:
            TvListenView(model: model)
        case .discover:
            TvDiscoverView(model: model)
        case .search:
            TvSearchView(model: model, clock: clock)
        case .account:
            TvAccountView(model: model)
        case .providers:
            TvProvidersView(model: model)
        }
    }

    @ViewBuilder
    private func routeScreen(_ route: TvRoute) -> some View {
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
        case .shelfBrowse:
            TvShelfBrowseView(model: model)
        case .watchHistory:
            TvWatchHistoryView(model: model)
        case let .collection(id):
            TvCollectionView(model: model, id: id)
        }
    }
}

/// Keeps a screen alive but unseen and out of reach of the remote while another one is on top.
private struct TvCovered: ViewModifier {
    let covered: Bool

    func body(content: Content) -> some View {
        content
            .opacity(covered ? 0 : 1)
            .disabled(covered)
            .accessibilityHidden(covered)
    }
}

// MARK: - Card Actions

/// The options menu of each kind of card, the same on every screen.
extension TvAppModel {
    func catalogActions(_ item: TvCatalogItem, shelf: TvCatalogShelf? = nil) -> [TvQuickAction] {
        var actions: [TvQuickAction] = []
        if !item.isSeries {
            actions.append(TvQuickAction("Play Now", primary: true) { self.playMovie(item) })
        }
        actions.append(TvQuickAction("Open Details", primary: item.isSeries) { self.openTitleDetail(item: item) })
        actions.append(TvQuickAction("Choose Source / Version") {
            self.openTitleDetail(item: item)
            self.openSourcesPicker(imdbId: item.imdbId, type: item.type, title: item.title, year: item.year, season: nil, episode: nil)
        })
        if let shelf {
            actions.append(TvQuickAction("See All · \(shelf.title)") { self.openShelfBrowse(shelf: shelf) })
        }
        return actions
    }

    func recentActions(_ item: TvRecentWatchItem, removeLabel: String) -> [TvQuickAction] {
        [
            TvQuickAction("Resume", primary: true) { self.openRecentWatch(item) },
            TvQuickAction("Open Details") { self.openRecentWatchDetails(item) },
            TvQuickAction("View Full Watch History") { self.openWatchHistory() },
            TvQuickAction(removeLabel) { self.removeRecentWatch(item.id) }
        ]
    }

    func openLibraryCard(_ card: TvLibraryCard) {
        let item = card.catalogItem
        if !item.imdbId.isEmpty {
            openTitleDetail(item: item)
            return
        }
        switch card {
        case let .file(entry): playLibraryEntry(entry)
        case let .show(show): pushRoute(.collection(id: show.id))
        }
    }

    func libraryActions(_ card: TvLibraryCard) -> [TvQuickAction] {
        let item = card.catalogItem
        var actions: [TvQuickAction] = []
        if case let .file(entry) = card {
            actions.append(TvQuickAction("Play Now", primary: true) { self.playLibraryEntry(entry) })
        }
        if !item.imdbId.isEmpty {
            actions.append(TvQuickAction("Open Details") { self.openTitleDetail(item: item) })
        }
        if case let .show(show) = card {
            actions.append(TvQuickAction("Episodes in Library") { self.pushRoute(.collection(id: show.id)) })
        }
        return actions
    }

    func albumActions(_ album: TvLibraryCollection) -> [TvQuickAction] {
        [
            TvQuickAction("Play Album", primary: true) { if let first = album.entries.first { self.playLibraryEntry(first) } },
            TvQuickAction("Open Album") { self.pushRoute(.collection(id: album.id)) }
        ]
    }

    private func playMovie(_ item: TvCatalogItem) {
        playCatalogTitle(
            imdbId: item.imdbId,
            type: item.type,
            title: item.title,
            year: item.year,
            season: nil,
            episode: nil,
            backdropUrl: item.backdrop
        )
    }
}

// MARK: - Home Screen

struct TvHomeView: View {
    @ObservedObject var model: TvAppModel

    /// The focused card, and the one on the stage. The stage waits until the focus settles.
    @State private var focusedStage: TvStagePreview?
    @State private var shownStage: TvStagePreview?
    @State private var topRow: String?
    @Environment(\.tvScreenId) private var screenId
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let resumeHint = "Press to resume  ·  Hold for options"
    private static let openHint = "Press to open  ·  Hold for options"

    var body: some View {
        let relayUrl = model.effectiveRelayUrl
        let history = TvBrowseLogic.homeHistory(model.recentlyWatched)
        let library = TvBrowseLogic.libraryCards(model.libraryEntries)
        let albums = TvBrowseLogic.albums(model.libraryEntries)
        let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)
        let hasRows = !model.recentlyWatched.isEmpty || !model.libraryEntries.isEmpty || !model.homeShelves.isEmpty
        let target = focusedStage ?? firstStage(history: history, library: library, albums: albums)
        let stage = shownStage ?? target

        ZStack(alignment: .topLeading) {
            TvStageBackdrop(backdropUrl: stage.backdropUrl, fallbackPosterUrl: stage.fallbackPosterUrl)

            VStack(alignment: .leading, spacing: 0) {
                TvFocusStageHeader(stage: stage)
                    .padding(.horizontal, TvLayout.gutter)
                    .padding(.top, 156)

                if hasRows {
                    ScrollView(.vertical, showsIndicators: false) {
                        LazyVStack(alignment: .leading, spacing: 32) {
                            historyRow("home.continue", "Continue watching", history.resume, hasHistoryCard: history.recent.isEmpty, relayUrl: relayUrl)
                            historyRow("home.recent", "Recently watched", history.recent, hasHistoryCard: true, relayUrl: relayUrl)
                            libraryRow(library, watched: watched, relayUrl: relayUrl)
                            musicRow(albums, relayUrl: relayUrl)
                            ForEach(model.homeShelves) { shelf in
                                shelfRow(shelf, watched: watched, relayUrl: relayUrl)
                            }
                        }
                        .scrollTargetLayout()
                        .padding(.top, 16)
                        // Lets the last row reach the same place as the others.
                        .padding(.bottom, 380)
                    }
                    .scrollPosition(id: $topRow, anchor: .top)
                } else {
                    emptyState
                }
            }
        }
        .ignoresSafeArea()
        .task(id: target) {
            if shownStage != nil {
                try? await Task.sleep(for: .milliseconds(90))
                guard !Task.isCancelled else { return }
            }
            shownStage = target
        }
    }

    private var emptyState: some View {
        VStack(spacing: 24) {
            if model.homeLoading {
                ProgressView()
            } else {
                Text("Can’t load titles right now")
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                Button("Try again") { Task { await model.bootstrap() } }
                    .buttonStyle(TvActionPillButtonStyle(primary: true))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: Rows

    @ViewBuilder
    private func historyRow(
        _ id: String,
        _ title: String,
        _ entries: [TvRecentWatchItem],
        hasHistoryCard: Bool,
        relayUrl: String?
    ) -> some View {
        if !entries.isEmpty {
            row(
                id,
                title,
                hint: Self.resumeHint,
                items: entries.prefix(16).map { TvPosterRowItem(recent: $0, relayUrl: relayUrl) },
                sources: entries,
                stage: { stage(recent: $0) },
                onSelect: { model.openRecentWatch($0) },
                actions: { model.recentActions($0, removeLabel: "Remove from Recently Watched") },
                onSeeAll: hasHistoryCard ? { model.openWatchHistory() } : nil,
                seeAllLabel: "See full history",
                seeAllDetail: "\(model.recentlyWatched.count) watched"
            )
        }
    }

    @ViewBuilder
    private func libraryRow(_ cards: [TvLibraryCard], watched: Set<String>, relayUrl: String?) -> some View {
        if !cards.isEmpty {
            row(
                "home.library",
                "From your library",
                items: cards.prefix(20).map { TvPosterRowItem(library: $0, watched: watched, relayUrl: relayUrl) },
                sources: cards,
                stage: { stage(library: $0) },
                onSelect: { model.openLibraryCard($0) },
                actions: { model.libraryActions($0) },
                onSeeAll: { model.selectTab(.watch) }
            )
        }
    }

    @ViewBuilder
    private func musicRow(_ albums: [TvLibraryCollection], relayUrl: String?) -> some View {
        if !albums.isEmpty {
            row(
                "home.music",
                "Your music",
                items: albums.prefix(20).map { TvPosterRowItem(album: $0, relayUrl: relayUrl) },
                sources: albums,
                size: .homeAlbum,
                stage: { stage(album: $0) },
                onSelect: { model.pushRoute(.collection(id: $0.id)) },
                actions: { model.albumActions($0) },
                onSeeAll: { model.selectTab(.listen) }
            )
        }
    }

    private func shelfRow(_ shelf: TvCatalogShelf, watched: Set<String>, relayUrl: String?) -> some View {
        row(
            "home.shelf.\(shelf.id)",
            shelf.title,
            items: shelf.items.map { TvPosterRowItem(catalog: $0, watched: watched, relayUrl: relayUrl) },
            sources: shelf.items,
            stage: { stage(catalog: $0) },
            onNearEnd: { model.loadMoreHomeShelf(shelf.id) },
            onSelect: { model.openTitleDetail(item: $0) },
            actions: { model.catalogActions($0, shelf: shelf) },
            onSeeAll: { model.openShelfBrowse(shelf: shelf) }
        )
    }

    /// `items` are the cards for the first `sources`, in the same order.
    private func row<Source>(
        _ id: String,
        _ title: String,
        hint: String = Self.openHint,
        items: [TvPosterRowItem],
        sources: [Source],
        size: TvPosterSize = .home,
        stage: @escaping (Source) -> TvStagePreview,
        onNearEnd: @escaping () -> Void = {},
        onSelect: @escaping (Source) -> Void,
        actions: @escaping (Source) -> [TvQuickAction],
        onSeeAll: (() -> Void)?,
        seeAllLabel: String = "See all",
        seeAllDetail: String? = nil
    ) -> some View {
        func source(_ item: TvPosterRowItem) -> Source? {
            items.firstIndex { $0.id == item.id }.map { sources[$0] }
        }
        return TvPosterRow(
            id: id,
            title: title,
            hint: hint,
            items: items,
            size: size,
            focusesOnAppear: TvRowMemory.shared.lastRow[screenId] == nil,
            onFocus: { item in
                bringToTop(id)
                focusedStage = source(item).map(stage)
                if let index = items.firstIndex(where: { $0.id == item.id }), index >= items.count - 4 { onNearEnd() }
            },
            onSelect: { source($0).map(onSelect) },
            actions: { source($0).map(actions) ?? [] },
            onSeeAll: onSeeAll,
            seeAllLabel: seeAllLabel,
            seeAllDetail: seeAllDetail
        )
        .id(id)
    }

    /// The focused row always sits in the same place, right under the stage.
    private func bringToTop(_ rowId: String) {
        withAnimation(reduceMotion ? nil : .spring(TvPosterMotion.spring)) { topRow = rowId }
    }

    // MARK: Stage

    private func firstStage(
        history: (resume: [TvRecentWatchItem], recent: [TvRecentWatchItem]),
        library: [TvLibraryCard],
        albums: [TvLibraryCollection]
    ) -> TvStagePreview {
        if let recent = history.resume.first ?? history.recent.first { return stage(recent: recent) }
        if let card = library.first { return stage(library: card) }
        if let album = albums.first { return stage(album: album) }
        if let item = model.homeShelves.first?.items.first { return stage(catalog: item) }
        return TvStagePreview(key: "welcome", title: "PearTube Cinema")
    }

    /// The catalogue knows the rating, genres and description that history and library files lack.
    private func catalogItem(imdbId: String) -> TvCatalogItem? {
        guard !imdbId.isEmpty else { return nil }
        for shelf in model.homeShelves {
            if let item = shelf.items.first(where: { $0.imdbId == imdbId }) { return item }
        }
        return nil
    }

    private func stage(catalog item: TvCatalogItem) -> TvStagePreview {
        TvStagePreview(
            key: "cat:\(item.imdbId)",
            title: item.title,
            year: item.year,
            runtimeMs: TvClockLogic.parseRuntimeMs(item.runtime),
            rating: item.rating,
            genres: item.genres,
            description: item.description,
            backdropUrl: TvArtworkURL.backdropURL(rawUrl: item.backdrop, imdbOrId: item.imdbId, relayUrl: model.effectiveRelayUrl),
            fallbackPosterUrl: TvArtworkURL.posterURL(rawUrl: item.poster, imdbOrId: item.imdbId, relayUrl: model.effectiveRelayUrl),
            badge: item.savedLocally ? "Saved locally" : (item.inLibrary ? "In library" : "")
        )
    }

    private func stage(recent item: TvRecentWatchItem) -> TvStagePreview {
        let known = catalogItem(imdbId: TvRecentWatchLogic.normalizeImdbId(item.imdbId))
        let card = TvPosterRowItem(recent: item, relayUrl: model.effectiveRelayUrl)
        return TvStagePreview(
            key: "recent:\(item.id)",
            title: card.title,
            subtitle: card.badge,
            year: item.year ?? known?.year,
            runtimeMs: item.durationMs > 0 ? item.durationMs : nil,
            remainingMs: card.progress > 0 ? item.remainingMs : nil,
            rating: known?.rating ?? "",
            genres: known?.genres ?? [],
            description: known?.description ?? "",
            backdropUrl: card.wideUrl,
            fallbackPosterUrl: card.posterUrl,
            badge: card.mark == .watched ? "Watched" : ""
        )
    }

    private func stage(library card: TvLibraryCard) -> TvStagePreview {
        let item = card.catalogItem
        var stage = stage(catalog: catalogItem(imdbId: item.imdbId) ?? item)
        stage.key = card.id
        if case let .show(show) = card {
            stage.runtimeMs = nil
            stage.badge = show.entries.count == 1 ? "1 episode in library" : "\(show.entries.count) episodes in library"
        } else {
            stage.badge = "In library"
        }
        return stage
    }

    private func stage(album: TvLibraryCollection) -> TvStagePreview {
        let card = TvPosterRowItem(album: album, relayUrl: model.effectiveRelayUrl)
        return TvStagePreview(
            key: album.id,
            title: album.title,
            subtitle: card.meta,
            year: Int(album.year),
            fallbackPosterUrl: card.posterUrl,
            badge: album.entries.count == 1 ? "1 track" : "\(album.entries.count) tracks"
        )
    }
}

// MARK: - Discover Screen

struct TvDiscoverView: View {
    @ObservedObject var model: TvAppModel

    @State private var focusedItem: TvCatalogItem?
    @State private var focusedGridIndex = 0

    private var shelves: [TvCatalogShelf] {
        model.discoverType == "series" ? model.discoverSeriesShelves : model.discoverMovieShelves
    }

    private var stageItem: TvCatalogItem? {
        if model.showDiscoverShelves { return focusedItem ?? shelves.first?.items.first }
        let items = model.discoverGridItems
        return items.indices.contains(focusedGridIndex) ? items[focusedGridIndex] : items.first
    }

    var body: some View {
        let relayUrl = model.effectiveRelayUrl
        let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)

        ZStack(alignment: .topLeading) {
            TvStageBackdrop(backdropUrl: stageItem?.backdrop ?? "", fallbackPosterUrl: stageItem?.poster ?? "")

            VStack(alignment: .leading, spacing: 18) {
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
                .padding(.horizontal, TvLayout.gutter)
                .focusSection()

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 14) {
                        ForEach(TvShelfLogic.discoverGenres, id: \.id) { genre in
                            Button(genre.label) { model.setDiscoverFilter(genre: genre.id) }
                                .buttonStyle(TvChipButtonStyle(selected: model.discoverGenre == genre.id))
                        }
                    }
                    .padding(.horizontal, TvLayout.gutter)
                    .padding(.vertical, 6)
                }
                .focusSection()

                if let item = stageItem {
                    TvFocusLine(
                        title: item.title,
                        meta: item.factsLine,
                        position: model.showDiscoverShelves ? nil : (focusedGridIndex, model.discoverGridItems.count)
                    )
                }

                if model.showDiscoverShelves {
                    if shelves.isEmpty {
                        loading
                    } else {
                        ScrollView(.vertical, showsIndicators: false) {
                            LazyVStack(alignment: .leading, spacing: 32) {
                                ForEach(shelves) { shelf in
                                    shelfRow(shelf, watched: watched, relayUrl: relayUrl)
                                }
                            }
                            .padding(.vertical, 14)
                        }
                    }
                } else if model.discoverGridBusy && model.discoverGridItems.isEmpty {
                    loading
                } else {
                    TvCatalogGrid(
                        id: "discover.\(model.discoverType).\(model.discoverList).\(model.discoverGenre)",
                        items: model.discoverGridItems,
                        model: model,
                        isLoadingMore: model.discoverGridLoadingMore,
                        focusedIndex: $focusedGridIndex,
                        onNearEnd: { model.loadMoreDiscoverGrid() }
                    )
                }
            }
            .padding(.top, 156)
        }
        .ignoresSafeArea()
        .onAppear { Task { await model.refreshDiscover(force: false) } }
        .onChange(of: model.discoverType) { focusedItem = nil }
    }

    private var loading: some View {
        ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func shelfRow(_ shelf: TvCatalogShelf, watched: Set<String>, relayUrl: String?) -> some View {
        TvPosterRow(
            id: "discover.\(shelf.id)",
            title: shelf.title,
            items: shelf.items.map { TvPosterRowItem(catalog: $0, watched: watched, relayUrl: relayUrl) },
            size: .browse,
            captions: .below,
            onFocus: { card in
                guard let index = shelf.items.firstIndex(where: { $0.id == card.id }) else { return }
                focusedItem = shelf.items[index]
                if index >= shelf.items.count - 4 {
                    model.loadMoreDiscoverShelf(type: model.discoverType, shelfId: shelf.id)
                }
            },
            onSelect: { card in
                shelf.items.first { $0.id == card.id }.map { model.openTitleDetail(item: $0) }
            },
            actions: { card in
                shelf.items.first { $0.id == card.id }.map { model.catalogActions($0, shelf: shelf) } ?? []
            },
            onSeeAll: { model.openShelfBrowse(shelf: shelf) }
        )
    }
}

private extension TvCatalogItem {
    var factsLine: String {
        let runtime = TvClockLogic.parseRuntimeMs(self.runtime).map(TvClockLogic.formatDurationShort) ?? self.runtime
        return [year.map(String.init) ?? "", runtime, rating.isEmpty ? "" : "★ \(rating)", genres.prefix(2).joined(separator: ", ")]
            .filter { !$0.isEmpty }
            .joined(separator: "  ·  ")
    }
}

/// A scrolling grid of catalogue titles that asks for more near its end.
private struct TvCatalogGrid: View {
    let id: String
    let items: [TvCatalogItem]
    let model: TvAppModel
    let isLoadingMore: Bool
    @Binding var focusedIndex: Int
    let onNearEnd: () -> Void

    var body: some View {
        let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)
        let relayUrl = model.effectiveRelayUrl
        ScrollView(.vertical, showsIndicators: false) {
            TvPosterGrid(
                id: id,
                items: items.map { TvPosterRowItem(catalog: $0, watched: watched, relayUrl: relayUrl) },
                onFocus: { _, index in
                    focusedIndex = index
                    if index >= items.count - 14 { onNearEnd() }
                },
                onSelect: { card in
                    items.first { $0.id == card.id }.map { model.openTitleDetail(item: $0) }
                },
                actions: { card in
                    items.first { $0.id == card.id }.map { model.catalogActions($0) } ?? []
                }
            )
            .padding(.vertical, 14)
            if isLoadingMore {
                ProgressView().padding(.vertical, 24)
            }
        }
        // A new filter starts at the top.
        .id(id)
    }
}

// MARK: - See All Grid

struct TvShelfBrowseView: View {
    @ObservedObject var model: TvAppModel
    @State private var focusedIndex = 0

    private var focusedItem: TvCatalogItem? {
        let items = model.shelfBrowseItems
        return items.indices.contains(focusedIndex) ? items[focusedIndex] : items.first
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            TvStageBackdrop(backdropUrl: focusedItem?.backdrop ?? "", fallbackPosterUrl: focusedItem?.poster ?? "")

            VStack(alignment: .leading, spacing: 18) {
                TvScreenHeader(
                    title: model.shelfBrowseTitle,
                    detail: model.shelfBrowseItems.isEmpty
                        ? "" : "\(model.shelfBrowseItems.count)\(model.shelfBrowseHasMore ? "+" : "") titles",
                    onBack: { model.navigateBack() }
                )
                if let item = focusedItem {
                    TvFocusLine(title: item.title, meta: item.factsLine, position: (focusedIndex, model.shelfBrowseItems.count))
                }
                TvCatalogGrid(
                    id: "browse.\(model.shelfBrowseTitle)",
                    items: model.shelfBrowseItems,
                    model: model,
                    isLoadingMore: model.shelfBrowseLoadingMore,
                    focusedIndex: $focusedIndex,
                    onNearEnd: { model.loadMoreShelfBrowse() }
                )
            }
            .padding(.top, 60)
        }
        .ignoresSafeArea()
    }
}

/// Back button, title and count at the top of a screen that covers the tabs.
private struct TvScreenHeader: View {
    let title: String
    var detail: String = ""
    let onBack: () -> Void

    var body: some View {
        HStack(spacing: 24) {
            Button("Back", action: onBack)
                .buttonStyle(TvActionPillButtonStyle(compact: true))
                .modifier(TVPlayerReturnTarget())
            Text(title)
                .font(.system(size: 38, weight: .bold))
                .foregroundStyle(TvColor.ink)
            Text(detail)
                .font(.system(size: 24, weight: .medium))
                .foregroundStyle(TvColor.dim)
            Spacer(minLength: 0)
            TvNowPlayingButton()
        }
        .lineLimit(1)
        .padding(.horizontal, TvLayout.gutter)
        .focusSection()
    }
}

// MARK: - Watch History

struct TvWatchHistoryView: View {
    @ObservedObject var model: TvAppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 20) {
            TvScreenHeader(
                title: "Watch History",
                detail: "\(model.recentlyWatched.count) watched",
                onBack: { model.navigateBack() }
            )
            TvWatchHistoryGridBody(model: model)
        }
        .padding(.top, 60)
        .background(TvColor.bg)
        .ignoresSafeArea()
    }
}

struct TvWatchHistoryGridBody: View {
    @ObservedObject var model: TvAppModel

    @State private var filter: TvWatchHistoryFilter = .all
    @State private var focusedIndex = 0

    var body: some View {
        let items = TvRecentWatchLogic.filter(items: model.recentlyWatched, by: filter)
        let relayUrl = model.effectiveRelayUrl
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        VStack(alignment: .leading, spacing: 18) {
            HStack(spacing: 14) {
                ForEach(TvWatchHistoryFilter.allCases) { item in
                    let count = TvRecentWatchLogic.filter(items: model.recentlyWatched, by: item).count
                    Button(count > 0 && item != .all ? "\(item.label) (\(count))" : item.label) {
                        filter = item
                        focusedIndex = 0
                    }
                    .buttonStyle(TvChipButtonStyle(selected: filter == item))
                }
                Spacer()
                if !model.recentlyWatched.isEmpty {
                    Button("Clear History") { model.clearRecentWatchHistory() }
                        .buttonStyle(TvChipButtonStyle(selected: false))
                }
            }
            .padding(.horizontal, TvLayout.gutter)
            .focusSection()

            if let item = items.indices.contains(focusedIndex) ? items[focusedIndex] : items.first {
                TvFocusLine(title: item.title, meta: meta(item, nowMs: nowMs), position: (focusedIndex, items.count))
                ScrollView(.vertical, showsIndicators: false) {
                    TvPosterGrid(
                        id: "history.\(filter.rawValue)",
                        items: items.map { TvPosterRowItem(recent: $0, relayUrl: relayUrl, agoNowMs: nowMs) },
                        onFocus: { _, index in focusedIndex = index },
                        onSelect: { card in items.first { $0.id == card.id }.map { model.openRecentWatch($0) } },
                        actions: { card in items.first { $0.id == card.id }.map(actions) ?? [] }
                    )
                    .padding(.vertical, 14)
                }
                .id(filter)
            } else {
                empty
            }
        }
    }

    private func actions(_ item: TvRecentWatchItem) -> [TvQuickAction] {
        [
            TvQuickAction("Resume", primary: true) { model.openRecentWatch(item) },
            TvQuickAction("Open Details") { model.openRecentWatchDetails(item) },
            TvQuickAction("Remove from History") { model.removeRecentWatch(item.id) },
            TvQuickAction("Clear All Watch History") { model.clearRecentWatchHistory() }
        ]
    }

    private func meta(_ item: TvRecentWatchItem, nowMs: Int64) -> String {
        let progress = item.positionMs > 0 && item.durationMs > 0
            ? "\(TvClockLogic.formatClock(item.positionMs)) / \(TvClockLogic.formatClock(item.durationMs))" : ""
        return [item.subtitle, progress, TvRecentWatchLogic.formatWatchedAgo(watchedAtMs: item.watchedAtMs, nowMs: nowMs)]
            .filter { !$0.isEmpty }
            .joined(separator: "  ·  ")
    }

    private var empty: some View {
        TvEmptyState(
            title: model.recentlyWatched.isEmpty ? "No watch history yet" : "No \(filter.label.lowercased()) items in history",
            message: "Everything you watch across movies, shows, and videos is saved here so you can jump right back in."
        ) {
            if model.recentlyWatched.isEmpty {
                Button("Browse Discover") { model.selectTab(.discover) }
                    .buttonStyle(TvActionPillButtonStyle(primary: true))
            } else {
                Button("Show All History") { filter = .all }
                    .buttonStyle(TvActionPillButtonStyle(primary: true))
            }
        }
    }
}

private struct TvEmptyState<Actions: View>: View {
    let title: String
    let message: String
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(spacing: 16) {
            Text(title)
                .font(.system(size: 32, weight: .bold))
                .foregroundStyle(TvColor.ink)
            Text(message)
                .font(.system(size: 24))
                .foregroundStyle(TvColor.dim)
            HStack(spacing: 18) { actions }
                .padding(.top, 8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .focusSection()
    }
}

// MARK: - Watch Screen

struct TvWatchView: View {
    @ObservedObject var model: TvAppModel

    private func cards(_ filter: TvLibraryFilter) -> [TvLibraryCard] {
        switch filter {
        case .movies: return TvBrowseLogic.movies(model.libraryEntries).map(TvLibraryCard.file)
        case .shows: return TvBrowseLogic.shows(model.libraryEntries).map(TvLibraryCard.show)
        case .clips: return TvBrowseLogic.clips(model.libraryEntries).map(TvLibraryCard.file)
        case .history: return []
        }
    }

    var body: some View {
        let filter = model.libraryFilter
        let shown = cards(filter)

        VStack(alignment: .leading, spacing: 24) {
            HStack(spacing: 14) {
                ForEach(TvLibraryFilter.allCases) { item in
                    let count = item == .history ? model.recentlyWatched.count : cards(item).count
                    Button(count > 0 ? "\(item.label) (\(count))" : item.label) { model.libraryFilter = item }
                        .buttonStyle(TvChipButtonStyle(selected: filter == item))
                }
                Spacer()
                Button("Refresh") { Task { await model.refreshRelayAndLibrary() } }
                    .buttonStyle(TvChipButtonStyle(selected: false))
            }
            .padding(.horizontal, TvLayout.gutter)
            .focusSection()

            if filter == .history {
                TvWatchHistoryGridBody(model: model)
            } else if shown.isEmpty {
                TvEmptyLibrary(model: model, what: filter.label.lowercased())
            } else {
                let relayUrl = model.effectiveRelayUrl
                let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)
                ScrollView(.vertical, showsIndicators: false) {
                    TvPosterGrid(
                        id: "watch.\(filter.rawValue)",
                        items: shown.map { TvPosterRowItem(library: $0, watched: watched, relayUrl: relayUrl) },
                        onSelect: { card in shown.first { $0.id == card.id }.map { model.openLibraryCard($0) } },
                        actions: { card in shown.first { $0.id == card.id }.map { model.libraryActions($0) } ?? [] }
                    )
                    .padding(.vertical, 14)
                }
                .id(filter)
            }
        }
        .padding(.top, 156)
        .background(TvColor.bg)
        .ignoresSafeArea()
    }
}

private struct TvEmptyLibrary: View {
    let model: TvAppModel
    let what: String

    var body: some View {
        TvEmptyState(
            title: "No \(what) in your library yet",
            message: "Connect your PearTube Relay in Account or browse Discover to watch movies and shows."
        ) {
            Button("Discover") { model.selectTab(.discover) }
                .buttonStyle(TvActionPillButtonStyle(primary: true))
            Button("Account & Relay") { model.selectTab(.account) }
                .buttonStyle(TvActionPillButtonStyle())
        }
    }
}

// MARK: - Listen Screen

struct TvListenView: View {
    @ObservedObject var model: TvAppModel

    var body: some View {
        let albums = TvBrowseLogic.albums(model.libraryEntries)

        VStack(alignment: .leading, spacing: 24) {
            HStack {
                TvRowTitle("Albums")
                Spacer()
                Button("Refresh") { Task { await model.refreshRelayAndLibrary() } }
                    .buttonStyle(TvChipButtonStyle(selected: false))
                    .padding(.trailing, TvLayout.gutter)
            }
            .focusSection()

            if albums.isEmpty {
                TvEmptyLibrary(model: model, what: "music")
            } else {
                let relayUrl = model.effectiveRelayUrl
                ScrollView(.vertical, showsIndicators: false) {
                    TvPosterGrid(
                        id: "listen",
                        items: albums.map { TvPosterRowItem(album: $0, relayUrl: relayUrl) },
                        onSelect: { model.pushRoute(.collection(id: $0.id)) },
                        actions: { card in albums.first { $0.id == card.id }.map { model.albumActions($0) } ?? [] },
                        size: .album
                    )
                    .padding(.vertical, 14)
                }
            }
        }
        .padding(.top, 156)
        .background(TvColor.bg)
        .ignoresSafeArea()
    }
}

// MARK: - Album Tracks & Saved Episodes

struct TvCollectionView: View {
    @ObservedObject var model: TvAppModel
    let id: String
    @FocusState private var focusedKey: String?
    @State private var lastKey: String?
    @Environment(\.tvFocusReturns) private var focusReturns

    var body: some View {
        VStack(alignment: .leading, spacing: 32) {
            if let collection = TvBrowseLogic.collection(id: id, in: model.libraryEntries) {
                TvScreenHeader(title: collection.title, detail: detail(collection), onBack: { model.navigateBack() })
                HStack(alignment: .top, spacing: 72) {
                    artwork(collection)
                    list(collection)
                }
                .padding(.horizontal, TvLayout.gutter)
            } else {
                TvScreenHeader(title: "No longer in your library", onBack: { model.navigateBack() })
                Spacer()
            }
        }
        .padding(.top, 60)
        .background(TvColor.bg)
        .ignoresSafeArea()
    }

    private func detail(_ collection: TvLibraryCollection) -> String {
        let count = collection.entries.count
        let unit = collection.kind == .album ? "track" : "episode"
        return [collection.artist, collection.year, "\(count) \(unit)\(count == 1 ? "" : "s")"]
            .filter { !$0.isEmpty }
            .joined(separator: "  ·  ")
    }

    private func artwork(_ collection: TvLibraryCollection) -> some View {
        let isAlbum = collection.kind == .album
        let url = isAlbum
            ? TvArtworkURL.resolveLoopbackURL(collection.artUrl, relayUrl: model.effectiveRelayUrl)
            : TvArtworkURL.posterURL(rawUrl: nil, imdbOrId: collection.imdbId, relayUrl: model.effectiveRelayUrl)
        return TvAsyncImageView(urlString: url, fallbackTitle: collection.title, seed: collection.id.hashValue, showsFullTitle: true)
            .frame(width: 480, height: isAlbum ? 480 : 720)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
    }

    private func list(_ collection: TvLibraryCollection) -> some View {
        ScrollView(.vertical, showsIndicators: false) {
            LazyVStack(spacing: 12) {
                ForEach(Array(collection.entries.enumerated()), id: \.element.id) { index, entry in
                    let code = TvBrowseLogic.episodeBadge(season: entry.season, episode: entry.episode)
                    Button { model.playLibraryEntry(entry) } label: {
                        HStack(spacing: 28) {
                            Text(collection.kind == .album ? "\(index + 1)" : code)
                                .foregroundStyle(TvColor.dim)
                                .frame(width: collection.kind == .album ? 56 : 120, alignment: .leading)
                            Text(entry.trackTitle.isEmpty ? entry.title : entry.trackTitle)
                                .foregroundStyle(TvColor.ink)
                            Spacer(minLength: 0)
                            if collection.artist.isEmpty && !entry.artist.isEmpty {
                                Text(entry.artist).foregroundStyle(TvColor.dim)
                            }
                        }
                        .font(.system(size: 28, weight: .semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 28)
                        .frame(height: 76)
                        .background(
                            focusedKey == entry.key ? TvColor.raised : .clear,
                            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(focusedKey == entry.key ? TvColor.brandRing : .clear, lineWidth: TvStroke.tvFocus)
                        )
                    }
                    .buttonStyle(TvPlainCardButtonStyle())
                    .focused($focusedKey, equals: entry.key)
                }
            }
            .padding(.bottom, 120)
        }
        .focusSection()
        .defaultFocus($focusedKey, lastKey ?? collection.entries.first?.key, priority: .userInitiated)
        .onAppear { focusSoon(collection.entries.first?.key) }
        .onChange(of: focusedKey) { _, key in if let key { lastKey = key } }
        .onChange(of: focusReturns) { focusSoon(lastKey) }
    }

    private func focusSoon(_ key: String?) {
        // The rows accept focus only after the update that enabled them has been committed.
        Task { @MainActor in focusedKey = key }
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

/// Account and Providers sit side by side behind the account icon.
private struct TvAccountTabs: View {
    let model: TvAppModel

    var body: some View {
        HStack(spacing: 14) {
            ForEach([TvTab.account, .providers]) { tab in
                Button(tab.label) { model.selectTab(tab) }
                    .buttonStyle(TvChipButtonStyle(selected: model.activeTab == tab))
            }
        }
        .padding(.top, 100)
        .focusSection()
    }
}

struct TvProvidersView: View {
    @ObservedObject var model: TvAppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            TvAccountTabs(model: model)
            Text("Providers & Indexers")
                .font(.system(size: 38, weight: .heavy))
                .foregroundStyle(.white)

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
                TvAccountTabs(model: model)
                Text("Account & Relay")
                    .font(.system(size: 38, weight: .heavy))
                    .foregroundStyle(.white)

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
