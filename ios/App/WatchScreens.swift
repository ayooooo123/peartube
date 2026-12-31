import SwiftUI

enum WatchKindFilter: String, CaseIterable {
    case all = "All", movies = "Movies", series = "Series", creators = "Creators", clips = "Clips"
}

private func watchTitleHue(_ title: String) -> Int { Int(CatalogText.sleeveHash(title) % 360) }

@MainActor
private func playLibraryTile(_ model: AppModel, tile: LibraryTile, entry: MediaEntry) {
    if tile.kind == .show { model.startShowQueue(for: tile, startingAt: entry, shuffle: false) } else { model.play(entry) }
}

private struct DiscoverVideoThumbnail: View {
    @ObservedObject var model: AppModel
    let item: DiscoverItem
    let width: CGFloat
    let height: CGFloat
    let cornerRadius: CGFloat
    var badgeHPadding: CGFloat = 4
    var badgeVPadding: CGFloat = 1
    var badgeOuterPadding: CGFloat = 4

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            if let url = model.discoverImageURL(item.thumbnail) {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase { img.resizable().scaledToFill() } else { PTColor.raised }
                }
            } else {
                PTColor.raised
            }
            if let dur = item.durationText {
                Text(dur)
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .padding(.horizontal, badgeHPadding).padding(.vertical, badgeVPadding)
                    .background(PTColor.bg.opacity(0.84), in: RoundedRectangle(cornerRadius: 4))
                    .padding(badgeOuterPadding)
            }
        }
        .frame(width: width, height: height)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius))
    }
}

private struct CreatorAvatarView: View {
    let url: URL?
    let name: String
    let size: CGFloat
    var fallbackFont: Font = .headline.weight(.bold)

    private var fallback: some View {
        ZStack {
            PTColor.raised
            Text(String(name.prefix(1)).uppercased()).font(fallbackFont).foregroundStyle(PTColor.brandRing)
        }
    }

    var body: some View {
        Group {
            if let url {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase { img.resizable().scaledToFill() } else { fallback }
                }
            } else {
                fallback
            }
        }
        .frame(width: size, height: size)
        .opticalCircleFrame()
    }
}

@MainActor
private struct DiscoverVideoRow<MenuContent: View>: View {
    @ObservedObject var model: AppModel
    let item: DiscoverItem
    let thumbWidth: CGFloat
    let thumbHeight: CGFloat
    let subtitle: String
    var subtitleColor: Color = PTColor.dim
    @ViewBuilder let menuContent: () -> MenuContent

    var body: some View {
        HStack(spacing: 12) {
            Button { Task { await model.playDiscoverItem(item) } } label: {
                HStack(spacing: 12) {
                    DiscoverVideoThumbnail(model: model, item: item, width: thumbWidth, height: thumbHeight, cornerRadius: 8)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2).multilineTextAlignment(.leading)
                        Text(subtitle).font(.caption).foregroundStyle(subtitleColor).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.externalPlayBusy)

            Menu { menuContent() } label: {
                Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 34, height: 40)
            }
        }
    }
}

@MainActor
struct WatchScreen: View {
    @ObservedObject var model: AppModel
    let onNavigate: (AppRoute) -> Void

    @State private var savedOnly = false
    @State private var showPendingQueue = false
    @State private var showFollowSheet = false
    @State private var followInput = ""
    @State private var creatorSourceFilter = ""

    private var kind: WatchKindFilter {
        get { model.watchKindFilter }
        nonmutating set { model.watchKindFilter = newValue }
    }

    private func filterTiles(_ list: [LibraryTile]) -> [LibraryTile] {
        list.filter { tile in
            (model.sourceFilter.isEmpty || tile.items.contains { $0.entry.source == model.sourceFilter }) && (!savedOnly || tile.isFullySaved)
        }
    }

    private var movies: [LibraryTile] { filterTiles(model.catalog.movies) }
    private var series: [LibraryTile] { filterTiles(model.catalog.series) }
    private var clips: [LibraryTile] { filterTiles(model.catalog.clips) }
    private var moviesAndSeries: [LibraryTile] { (movies + series).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending } }
    private var totalCount: Int { movies.count + series.count + clips.count }

    private var continueVideos: [(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)] {
        model.continueVideos.filter { (model.sourceFilter.isEmpty || $0.entry.source == model.sourceFilter) && (!savedOnly || $0.entry.saved) }
    }

    private let twoColumns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]
    private var watchCatalogType: String { kind == .series ? "series" : "movie" }

    private var filteredRecentWatches: [RecentWatchItem] {
        switch kind {
        case .movies: return model.recentWatches.filter { !$0.isSeries && !$0.isExternalVideo }
        case .series: return model.recentWatches.filter { $0.isSeries }
        default: return model.recentWatches
        }
    }

    private var filteredBecauseYouWatchedShelves: [CatalogShelf] {
        switch kind {
        case .movies: return model.becauseYouWatchedShelves.filter { $0.type == "movie" }
        case .series: return model.becauseYouWatchedShelves.filter { $0.type == "series" }
        default: return model.becauseYouWatchedShelves
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("Watch").font(.title2.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer(minLength: 8)
                    if model.videoQueueIndex == nil && !model.videoQueue.isEmpty {
                        Button { showPendingQueue = true } label: {
                            Label("\(model.videoQueue.count)", systemImage: "list.bullet")
                                .font(.caption.weight(.semibold).monospacedDigit()).foregroundStyle(PTColor.brandRing)
                                .padding(.horizontal, 10).padding(.vertical, 6).background(PTColor.brand.opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain).accessibilityLabel("Up Next Queue").accessibilityIdentifier("watch.queue")
                    }
                    if !model.catalog.allVideos.isEmpty || savedOnly || !model.sourceFilter.isEmpty {
                        let active = savedOnly || !model.sourceFilter.isEmpty
                        Menu {
                            Toggle("Saved on this device", isOn: $savedOnly)
                            if model.sources.count > 1 {
                                Section("Channel") {
                                    Button { model.sourceFilter = "" } label: {
                                        if model.sourceFilter.isEmpty { Label("All channels", systemImage: "checkmark") } else { Text("All channels") }
                                    }
                                    ForEach(model.sources, id: \.selfKey) { source in
                                        let key = source.string("key")
                                        Button { model.sourceFilter = model.sourceFilter == key ? "" : key } label: {
                                            if model.sourceFilter == key { Label(SourceSpec(source).name, systemImage: "checkmark") } else { Text(SourceSpec(source).name) }
                                        }
                                    }
                                }
                            }
                        } label: {
                            Image(systemName: active ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                                .font(.body).foregroundStyle(active ? PTColor.brandRing : PTColor.dim)
                                .frame(width: 34, height: 34)
                                .background(active ? PTColor.brand.opacity(0.18) : PTColor.raised, in: Circle())
                                .overlay(Circle().strokeBorder(active ? PTColor.brand.opacity(0.7) : Color.clear, lineWidth: PTStroke.hairline))
                        }
                        .accessibilityLabel("Filter Watch library").accessibilityIdentifier("filters.device")
                    }
                    PTStatusDotButton(model: model)
                }
                .padding(.horizontal, 16).padding(.top, 8)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        PTChipButton(title: "All", count: totalCount > 0 ? totalCount : nil, selected: kind == .all, identifier: "filters.all") { kind = .all }
                        PTChipButton(title: "Movies", count: movies.count > 0 ? movies.count : nil, selected: kind == .movies, identifier: "filters.movies") { kind = .movies }
                        PTChipButton(title: "TV Shows", count: series.count > 0 ? series.count : nil, selected: kind == .series, identifier: "filters.series") { kind = .series }
                        if !model.settings.privateRouting {
                            PTChipButton(title: "Creators", count: model.discoverCreators.isEmpty ? nil : model.discoverCreators.count, selected: kind == .creators, identifier: "filters.creators") { kind = .creators }
                        }
                        if !clips.isEmpty {
                            PTChipButton(title: "Clips", count: clips.count, selected: kind == .clips, identifier: "filters.clips") { kind = .clips }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, (kind == .movies || kind == .series) && !model.settings.privateRouting ? 4 : 10)
                }

                if (kind == .movies || kind == .series) && !model.settings.privateRouting {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(CatalogShelfLogic.discoverGenres, id: \.id) { genre in
                                PTChipButton(title: genre.label, selected: model.watchCatalogGenre == genre.id, identifier: "watch.genre.\(genre.id.isEmpty ? "all" : genre.id.lowercased())") {
                                    model.setWatchCatalogGenre(type: watchCatalogType, genre: genre.id)
                                }
                            }
                        }
                        .padding(.horizontal, 16).padding(.bottom, 10)
                    }
                }
            }

            PTDivider()
            rowsContent
        }
        .background(PTColor.bg)
        .onChange(of: model.watchKindFilter) { _, newKind in
            if newKind == .movies || newKind == .series {
                model.setWatchCatalogGenre(type: newKind == .series ? "series" : "movie", genre: model.watchCatalogGenre)
            } else if !model.watchCatalogGenre.isEmpty {
                model.watchCatalogGenre = ""
            }
        }
        .sheet(isPresented: $showPendingQueue) {
            VideoQueueSheet(model: model).presentationDetents([.medium, .large]).presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showFollowSheet) { followChannelSheet }
    }

    private var featuredHeroSelection: (eyebrow: String, tile: LibraryTile, entry: MediaEntry, facts: String, progress: Double?, isContinue: Bool)? {
        if let cont = continueVideos.first {
            let remaining = cont.progress.durationMs > 0 ? timeLeftText(seconds: cont.progress.remainingSeconds) : "Resume at \(clock(cont.progress.positionMs))"
            let facts = [cont.entry.episode, remaining, cont.tile.stateLabel].compactMap { $0 }.joined(separator: " · ")
            return ("Continue", cont.tile, cont.entry, facts, cont.progress.fraction > 0 ? cont.progress.fraction : nil, true)
        }
        let candidates: [LibraryTile]
        switch kind {
        case .all: candidates = moviesAndSeries + clips
        case .movies: candidates = movies
        case .series: candidates = series
        case .creators: candidates = []
        case .clips: candidates = clips
        }
        for tile in candidates {
            if let entry = model.primaryEntry(for: tile), !entry.locked {
                return ("On this relay", tile, entry, "\(tile.lineText) · \(tile.stateLabel)", nil, false)
            }
        }
        return nil
    }

    private var isShowingGenreGrid: Bool {
        (kind == .movies || kind == .series) && !model.settings.privateRouting && !model.watchCatalogGenre.isEmpty
    }

    private var rowsContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                if kind == .all, let hero = featuredHeroSelection {
                    CinemaBackdropHero(
                        eyebrow: hero.eyebrow, title: hero.tile.title, facts: hero.facts,
                        backdropURL: model.backdropURL(imdb: hero.tile.imdb), posterURL: model.posterURL(imdb: hero.tile.imdb),
                        logoURL: model.logoURL(imdb: hero.tile.imdb), fallbackHue: Double(watchTitleHue(hero.tile.title)),
                        progress: hero.progress, height: 390
                    ) {
                        Button { playLibraryTile(model, tile: hero.tile, entry: hero.entry) } label: {
                            Label(hero.isContinue ? "Continue" : "Play", systemImage: "play.fill")
                        }
                        .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                        .accessibilityLabel(hero.isContinue ? "Continue \(hero.tile.title)" : "Play \(hero.tile.title)")
                        .accessibilityIdentifier("watch.hero.play")

                        Button("Details") { onNavigate(.title(hero.tile.key)) }
                            .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                            .accessibilityIdentifier("watch.hero.details")
                    }
                }

                if isShowingGenreGrid {
                    let genreLabel = CatalogShelfLogic.discoverGenres.first(where: { $0.id == model.watchCatalogGenre })?.label ?? model.watchCatalogGenre
                    VStack(alignment: .leading, spacing: 14) {
                        PTSectionHeader(title: "\(genreLabel) \(kind == .series ? "TV Shows" : "Movies")")
                        CatalogInfiniteGridView(
                            items: model.watchCatalogGridItems, busy: model.watchCatalogGridBusy,
                            loadingMore: model.watchCatalogGridLoadingMore, hasMore: model.watchCatalogGridHasMore,
                            loadingText: "Loading \(genreLabel.lowercased()) titles…",
                            emptyText: "No \(genreLabel.lowercased()) titles available right now.",
                            model: model, onLoadMore: { model.loadMoreWatchCatalogGrid(type: watchCatalogType) }, onNavigate: onNavigate
                        )
                    }
                    .padding(.horizontal, 16).padding(.top, 16)
                } else {
                    if kind == .all && !continueVideos.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            PTSectionHeader(title: "Keep watching").padding(.horizontal, 16)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(alignment: .top, spacing: 12) {
                                    ForEach(continueVideos.prefix(10), id: \.entry.key) { item in
                                        Button { playLibraryTile(model, tile: item.tile, entry: item.entry) } label: {
                                            VStack(alignment: .leading, spacing: 6) {
                                                WideArtView(title: item.tile.title, kind: item.tile.kind, backdropURL: model.backdropURL(imdb: item.tile.imdb), posterURL: model.posterURL(imdb: item.tile.imdb), progress: item.progress.fraction)
                                                    .frame(width: 224)
                                                Text(item.entry.episode.map { "\(item.tile.title) · \($0)" } ?? item.tile.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                                Text(item.progress.durationMs > 0 ? timeLeftText(seconds: item.progress.remainingSeconds) : "Resume at \(clock(item.progress.positionMs))").font(.caption).foregroundStyle(PTColor.dim)
                                            }
                                            .frame(width: 224, alignment: .leading)
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("library.continue.\(item.entry.key)")
                                    }
                                }
                                .padding(.horizontal, 16)
                            }
                        }
                        .padding(.top, kind == .all && featuredHeroSelection != nil ? 0 : 16)
                    }

                    if (kind == .all || kind == .movies || kind == .series) && !filteredRecentWatches.isEmpty {
                        RecentWatchesRailView(items: filteredRecentWatches, model: model, horizontalPadding: 16, onNavigate: onNavigate)
                            .padding(.top, (kind == .all && (featuredHeroSelection != nil || !continueVideos.isEmpty)) ? 0 : 16)
                    }

                    VStack(alignment: .leading, spacing: 24) {
                        switch kind {
                        case .all:
                            if !moviesAndSeries.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    PTSectionHeader(title: "Movies and series")
                                    posterGrid(moviesAndSeries)
                                }
                            }
                            if !clips.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    PTSectionHeader(title: "Clips")
                                    ForEach(clips) { ClipWideCard(tile: $0, model: model, width: nil, onNavigate: onNavigate) }
                                }
                            }
                            if moviesAndSeries.isEmpty && clips.isEmpty && !hasWatchDiscovery { emptyWatchState }
                        case .movies:
                            if !movies.isEmpty { posterGrid(movies) }
                            else if model.settings.privateRouting || (model.watchMovieShelves.isEmpty && model.catalogMovies.isEmpty && !model.catalogBusy) { emptyWatchState }
                        case .series:
                            if !series.isEmpty { posterGrid(series) }
                            else if model.settings.privateRouting || (model.watchSeriesShelves.isEmpty && model.catalogSeries.isEmpty && !model.catalogBusy) { emptyWatchState }
                        case .creators:
                            creatorsWatchSection
                        case .clips:
                            if !clips.isEmpty { ForEach(clips) { ClipWideCard(tile: $0, model: model, width: nil, onNavigate: onNavigate) } }
                            else if discoverCreatorVideos.isEmpty { emptyWatchState }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, (kind == .all && (featuredHeroSelection != nil || !continueVideos.isEmpty || !filteredRecentWatches.isEmpty)) || ((kind == .movies || kind == .series) && !filteredRecentWatches.isEmpty) ? 0 : 16)

                    if kind != .creators { watchDiscoverySection }
                }
            }
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .task(id: "\(model.apiBaseURL?.absoluteString ?? "")|\(kind.rawValue)") {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
            if (kind == .movies || kind == .series) && model.watchCatalogGenre.isEmpty {
                await model.loadWatchCatalogShelves(type: watchCatalogType, force: false)
            }
            if model.discoverFeed == nil && !model.discoverLoading { await model.loadDiscoverFeed(refresh: false) }
        }
        .refreshable {
            await model.refresh()
            await model.loadCatalogShelves(force: true)
            if kind == .movies || kind == .series {
                if model.watchCatalogGenre.isEmpty { await model.loadWatchCatalogShelves(type: watchCatalogType, force: true) }
                else { model.setWatchCatalogGenre(type: watchCatalogType, genre: model.watchCatalogGenre) }
            }
        }
    }

    private func posterGrid(_ tiles: [LibraryTile]) -> some View {
        LazyVGrid(columns: twoColumns, spacing: 18) {
            ForEach(tiles) { VideoPosterCard(tile: $0, model: model, width: nil, onNavigate: onNavigate) }
        }
    }

    private var filteredCreatorFeed: [DiscoverItem] {
        creatorSourceFilter.isEmpty ? discoverCreatorVideos : discoverCreatorVideos.filter { $0.source.lowercased() == creatorSourceFilter }
    }

    private var creatorsWatchSection: some View {
        VStack(alignment: .leading, spacing: 18) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Channels").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer()
                    Button { showFollowSheet = true } label: { Label("Follow", systemImage: "plus") }
                        .buttonStyle(PTQuietButtonStyle(compact: true)).accessibilityIdentifier("watch.creators.follow")
                }

                if !model.discoverCreators.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 14) {
                            ForEach(model.discoverCreators) { creator in
                                Button {
                                    onNavigate(.creatorChannel(url: creator.url, source: creator.source, name: creator.displayName, creatorId: creator.id))
                                } label: {
                                    VStack(spacing: 6) {
                                        CreatorAvatarView(url: model.discoverImageURL(creator.avatar), name: creator.displayName, size: 56)
                                        Text(creator.displayName).font(.caption2.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1).frame(width: 68)
                                        Text(creator.sourceBadge).font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                                    }
                                }
                                .buttonStyle(.plain).accessibilityIdentifier("watch.creator.\(creator.id)")
                            }
                        }
                    }
                }
            }

            if !model.discoverCreators.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach([("", "All"), ("youtube", "YouTube"), ("rumble", "Rumble"), ("odysee", "Odysee"), ("peertube", "PeerTube")], id: \.0) { pair in
                            PTChipButton(title: pair.1, selected: creatorSourceFilter == pair.0) { creatorSourceFilter = pair.0 }
                        }
                    }
                }
            }

            if model.discoverLoading && filteredCreatorFeed.isEmpty {
                PTInlineLoadingRow(text: "Loading channel uploads…", tint: PTColor.brandRing).padding(.vertical, 16)
            } else if filteredCreatorFeed.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text(model.discoverCreators.isEmpty ? "Follow YouTube & Rumble channels" : "No recent uploads").font(.headline).foregroundStyle(PTColor.ink)
                    Text(model.discoverCreators.isEmpty
                         ? "Follow any YouTube, Rumble, Odysee, or PeerTube channel to browse their uploads and stream directly without leaving PearTube."
                         : "Pull down to refresh or tap a channel above to browse all uploads.")
                        .font(.subheadline).foregroundStyle(PTColor.dim)
                    HStack(spacing: 10) {
                        Button("Follow channel") { showFollowSheet = true }.buttonStyle(PTPrimaryButtonStyle(compact: true))
                        Button("Search creators") { model.room = .search; model.focusSearchTrigger += 1 }.buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                    }
                }
                .padding(16).frame(maxWidth: .infinity, alignment: .leading).ptCard()
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(filteredCreatorFeed.prefix(30)) { item in
                        DiscoverVideoRow(model: model, item: item, thumbWidth: 96, thumbHeight: 54, subtitle: "\(item.creatorName) · \(item.sourceBadge)") {
                            Button("Play now", systemImage: "play.fill") { Task { await model.playDiscoverItem(item) } }
                            if !item.creatorUrl.isEmpty {
                                Button("Open channel", systemImage: "person.crop.circle") {
                                    onNavigate(.creatorChannel(url: item.creatorUrl, source: item.source, name: item.creatorName, creatorId: item.creatorId))
                                }
                            }
                            Button("Save to library", systemImage: "arrow.down.circle") { Task { await model.addDiscoverItem(item, audioOverride: false) } }
                        }
                        PTDivider()
                    }
                }
            }
        }
    }

    private var followChannelSheet: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text("Paste a YouTube, Rumble, Odysee, or PeerTube channel link or @handle.").font(.subheadline).foregroundStyle(PTColor.dim)
                TextField("@handle or channel URL", text: $followInput)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .padding(12).ptFieldChrome()
                Button {
                    let target = followInput.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !target.isEmpty else { return }
                    Task {
                        if await model.followDiscoverCreator(url: target) { followInput = ""; showFollowSheet = false }
                    }
                } label: {
                    HStack { Spacer(); if model.discoverFollowBusy { ProgressView().controlSize(.small) }; Text("Follow Channel").bold(); Spacer() }
                }
                .buttonStyle(PTPrimaryButtonStyle())
                .disabled(followInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.discoverFollowBusy)

                if let err = model.discoverError, !err.isEmpty { Text(err).font(.caption).foregroundStyle(PTColor.bad) }
                Spacer()
            }
            .padding(20).background(PTColor.bg)
            .navigationTitle("Follow Channel").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { showFollowSheet = false } } }
        }
        .presentationDetents([.height(270)]).presentationDragIndicator(.visible)
    }

    private var discoverCreatorVideos: [DiscoverItem] { (model.discoverFeed?.items ?? []).filter { !$0.audioOnly } }

    private var hasWatchDiscovery: Bool {
        !model.recentWatches.isEmpty || !model.becauseYouWatchedShelves.isEmpty || !model.homeCatalogShelves.isEmpty
            || !model.watchMovieShelves.isEmpty || !model.watchSeriesShelves.isEmpty
            || !model.catalogMovies.isEmpty || !model.catalogSeries.isEmpty || !discoverCreatorVideos.isEmpty
    }

    @ViewBuilder
    private var watchDiscoverySection: some View {
        let allowExternal = !model.settings.privateRouting
        let showCreators = allowExternal && (kind == .all || kind == .clips) && !discoverCreatorVideos.isEmpty
        let bywShelves = allowExternal ? filteredBecauseYouWatchedShelves : []
        let activeShelves: [CatalogShelf] = {
            guard allowExternal else { return [] }
            switch kind {
            case .all: return model.homeCatalogShelves
            case .movies: return model.watchMovieShelves
            case .series: return model.watchSeriesShelves
            case .creators, .clips: return []
            }
        }()

        if !bywShelves.isEmpty || !activeShelves.isEmpty || showCreators || (allowExternal && model.catalogBusy && (kind == .all || kind == .movies || kind == .series)) {
            LazyVStack(alignment: .leading, spacing: 24) {
                ForEach(bywShelves) { shelf in
                    CatalogShelfRowView(shelf: shelf, model: model, horizontalPadding: 16, posterWidth: 132, onLoadMore: { model.loadMoreBecauseYouWatchedShelf(shelf.id) }, onNavigate: onNavigate)
                }
                ForEach(activeShelves) { shelf in
                    CatalogShelfRowView(shelf: shelf, model: model, horizontalPadding: 16, posterWidth: 132, onLoadMore: {
                        if kind == .all { model.loadMoreHomeCatalogShelf(shelf.id) }
                        else if kind == .movies || kind == .series { model.loadMoreWatchCatalogShelf(type: watchCatalogType, shelfId: shelf.id) }
                    }, onNavigate: onNavigate)
                }
                if activeShelves.isEmpty && allowExternal && model.catalogBusy && (kind == .all || kind == .movies || kind == .series) {
                    PTInlineLoadingRow(text: "Loading curated shelves…").padding(.horizontal, 16).padding(.vertical, 8)
                }
                if showCreators {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "From Creators", actionTitle: "Browse") { model.room = .search }.padding(.horizontal, 16)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(alignment: .top, spacing: 12) {
                                ForEach(discoverCreatorVideos.prefix(10)) { item in
                                    Button { Task { await model.playDiscoverItem(item) } } label: {
                                        VStack(alignment: .leading, spacing: 6) {
                                            DiscoverVideoThumbnail(model: model, item: item, width: 210, height: 118, cornerRadius: 10, badgeHPadding: 5, badgeVPadding: 2, badgeOuterPadding: 6)
                                            Text(item.title).font(.caption.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                                            Text("\(item.creatorName) · \(item.sourceBadge)").font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                                        }
                                        .frame(width: 210, alignment: .leading)
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(.horizontal, 16)
                        }
                    }
                }
            }
        }
    }

    private var emptyWatchState: some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.busy { ProgressView("Connecting to your sources…").tint(PTColor.brand) }
            Text(model.entries.isEmpty ? "Nothing to watch yet." : "Nothing matches this filter.").font(.headline).foregroundStyle(PTColor.ink)
            Text(model.entries.isEmpty ? "Add a channel or open a link to bring movies, series, and clips here." : "Try choosing All or turning off Saved here.").font(.subheadline).foregroundStyle(PTColor.dim)
            if model.entries.isEmpty { Button("Add to library") { model.showSettings = true }.buttonStyle(PTPrimaryButtonStyle()) }
        }
        .padding(.vertical, 28)
    }
}

@MainActor
private struct LibraryTileFooterRow: View {
    let title: String
    let subtitle: String
    var subtitleColor: Color = PTColor.dim
    let playIdentifier: String?
    let onOpen: () -> Void
    let onPlay: (() -> Void)?

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            Button(action: onOpen) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                    Text(subtitle).font(.caption).foregroundStyle(subtitleColor).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)

            if let onPlay, let playIdentifier {
                Button(action: onPlay) {
                    Image(systemName: "play.fill").font(.caption2.weight(.bold)).foregroundStyle(PTColor.pearl)
                        .frame(width: 28, height: 28).background(PTColor.raised, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Play \(title)")
                .accessibilityIdentifier(playIdentifier)
            }
        }
    }
}

@MainActor
struct VideoPosterCard: View {
    let tile: LibraryTile
    @ObservedObject var model: AppModel
    let width: CGFloat?
    let onNavigate: (AppRoute) -> Void

    private var primaryEntry: MediaEntry? {
        tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { onNavigate(.title(tile.key)) } label: {
                PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb))
            }
            .buttonStyle(.plain).accessibilityLabel(tile.title).accessibilityIdentifier("library.title.\(tile.key)")

            LibraryTileFooterRow(
                title: tile.title, subtitle: tile.lineText,
                playIdentifier: primaryEntry.flatMap { $0.locked ? nil : (tile.kind == .show ? "library.seriesResume.\($0.groupKey)" : "library.entry.\($0.key)") },
                onOpen: { onNavigate(.title(tile.key)) },
                onPlay: primaryEntry.flatMap { entry in entry.locked ? nil : { playLibraryTile(model, tile: tile, entry: entry) } }
            )
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if let entry = primaryEntry, !entry.locked {
                Button("Play", systemImage: "play.fill") { playLibraryTile(model, tile: tile, entry: entry) }
                if tile.kind == .show && model.showQueueItems(for: tile).count > 1 {
                    Button("Shuffle", systemImage: "shuffle") { model.startShowQueue(for: tile, shuffle: true) }
                }
                let poster = model.posterURL(imdb: tile.imdb)?.absoluteString
                Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.kind == .show ? nil : tile.title, posterUrl: poster), playNext: true) }
                Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.kind == .show ? nil : tile.title, posterUrl: poster), playNext: false) }
                if tile.kind == .movie || tile.kind == .show {
                    Button("Sources", systemImage: "list.bullet") { model.openSourcesForEntry(entry, tile: tile) }
                }
            }
            Button("Details", systemImage: "info.circle") { onNavigate(.title(tile.key)) }
        }
    }
}

@MainActor
struct ClipWideCard: View {
    let tile: LibraryTile
    @ObservedObject var model: AppModel
    let width: CGFloat?
    let onNavigate: (AppRoute) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Button { onNavigate(.title(tile.key)) } label: {
                WideArtView(title: tile.title, kind: tile.kind, backdropURL: nil, posterURL: nil, progress: tile.firstEntry.flatMap { model.history[$0.key]?.partial == true ? model.history[$0.key]?.fraction : nil })
            }
            .buttonStyle(.plain).accessibilityIdentifier("library.title.\(tile.key)")

            LibraryTileFooterRow(
                title: tile.title, subtitle: "\(tile.lineText) · \(tile.stateLabel)",
                subtitleColor: tile.isFullySaved ? PTColor.ok : PTColor.dim,
                playIdentifier: tile.firstEntry.flatMap { $0.locked ? nil : "library.entry.\($0.key)" },
                onOpen: { onNavigate(.title(tile.key)) },
                onPlay: tile.firstEntry.flatMap { entry in entry.locked ? nil : { model.play(entry) } }
            )
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if let entry = tile.firstEntry, !entry.locked {
                Button("Play", systemImage: "play.fill") { model.play(entry) }
                Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.title), playNext: true) }
                Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.title), playNext: false) }
            }
            Button("Details", systemImage: "info.circle") { onNavigate(.title(tile.key)) }
        }
    }
}

// MARK: - Title Detail Screen (Movie / Series / Clip)

@MainActor
struct TitleScreen: View {
    let tileKey: String
    @ObservedObject var model: AppModel
    var onNavigate: (AppRoute) -> Void = { _ in }
    @State private var selectedSeason: Int?
    @State private var showProvenanceSheet = false
    @State private var blurUnwatchedSpoilers = false
    @State private var revealedEpisodeKeys: Set<String> = []
    @State private var similarItems: [CatalogItem] = []
    @State private var similarLoading = false

    private var tile: LibraryTile? { model.catalog.tile(forKey: tileKey) }

    private func resolvedIMDbID(for tile: LibraryTile) -> String? {
        if let direct = tile.imdb, !direct.isEmpty { return direct }
        return tile.items.compactMap { CatalogText.matchIMDb($0.entry.mediaID)?.imdb }.first
    }

    var body: some View {
        ScrollView {
            if let tile {
                VStack(alignment: .leading, spacing: 20) {
                    header(tile)
                    VStack(alignment: .leading, spacing: 20) {
                        PTDivider()
                        if tile.kind == .show { seriesBody(tile) } else { versionsBody(tile) }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, (tile.kind == .movie || tile.kind == .show) && !model.settings.privateRouting ? 8 : 28)

                    if (tile.kind == .movie || tile.kind == .show) && !model.settings.privateRouting {
                        SimilarTitlesShelfView(isSeries: tile.kind == .show, items: similarItems, loading: similarLoading, model: model, horizontalPadding: 16, onNavigate: onNavigate)
                            .padding(.bottom, 28)
                    }
                }
            } else {
                Text("This title is no longer in your library.").foregroundStyle(PTColor.dim).padding(24)
            }
        }
        .ignoresSafeArea(edges: tile != nil ? .top : [])
        .background(PTColor.bg)
        .navigationTitle(tile?.title ?? "Title")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.hidden, for: .navigationBar)
        .task(id: "\(tileKey)|\(model.settings.privateRouting)") { await loadSimilarIfNeeded() }
        .sheet(isPresented: $showProvenanceSheet) {
            if let tile { ProvenanceDetailSheet(title: "Source & Availability", rows: provenanceRows(for: tile)) }
        }
    }

    private func loadSimilarIfNeeded() async {
        guard !model.settings.privateRouting, let tile, tile.kind == .movie || tile.kind == .show,
              let imdbId = resolvedIMDbID(for: tile), !imdbId.isEmpty else {
            similarItems = []; similarLoading = false; return
        }
        let mediaType = tile.kind == .show ? "series" : "movie"
        similarLoading = true
        var genres: [String] = []
        var year: Int? = tile.year.flatMap { Int($0.prefix(4)) }
        if let cached = model.cachedCatalogItem(forImdbId: imdbId) {
            genres = cached.genres; if year == nil { year = cached.year }
        }
        if genres.isEmpty {
            do {
                let detail = try await model.loadCatalogTitleDetail(imdbId: imdbId, type: mediaType)
                genres = detail.genres; if year == nil { year = detail.year }
            } catch { /* best-effort genre enrichment for similar ranking */ }
        }
        let loaded = await model.loadSimilarTitles(imdbId: imdbId, mediaType: mediaType, title: tile.title, genres: genres, year: year)
        if !Task.isCancelled { similarItems = loaded; similarLoading = false }
    }

    private func provenanceSummary(for tile: LibraryTile, primary: MediaEntry?) -> String {
        let location = tile.isFullySaved ? "On device"
            : ((tile.saved > 0 || tile.partial) ? tile.stateLabel : (primary.flatMap { $0.source.isEmpty ? nil : model.sourceName(forKey: $0.source) } ?? "On the network"))
        return [location, tile.totalSize > 0 ? bytes(tile.totalSize) : nil].compactMap { $0 }.joined(separator: " · ")
    }

    private func provenanceRows(for tile: LibraryTile) -> [ProvenanceFactRow] {
        let primary = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
        let formatValue: String
        switch tile.kind {
        case .show: formatValue = plural(tile.items.count, "episode", "episodes")
        case .movie: formatValue = tile.items.count > 1 ? "Film · \(tile.items.count) versions" : "Film"
        case .clip: formatValue = "Video clip"
        case .album: formatValue = "Audio"
        }
        let accessDetail = primary.map { $0.locked ? "Subscriber pass needed" : ($0.isPrivate ? "Subscribers only" : "Public channel copy") }
        return [
            ProvenanceFactRow(label: "Format", value: formatValue, detail: tile.year),
            ProvenanceFactRow(label: "Availability", value: tile.isFullySaved ? "On device" : tile.stateLabel, detail: tile.totalSize > 0 ? bytes(tile.totalSize) : nil),
            ProvenanceFactRow(label: "Origin", value: primary.map { model.sourceName(forKey: $0.source) } ?? "Your library", detail: accessDetail)
        ]
    }

    @ViewBuilder
    private func entryMenuItems(entry: MediaEntry, tile: LibraryTile, versions: [MediaEntry] = [], includePlayAndCast: Bool = false) -> some View {
        let dl = model.downloads[entry.key]
        if includePlayAndCast && (tile.kind == .movie || tile.kind == .show) {
            Button("Choose source", systemImage: "globe") { model.openSourcesForEntry(entry, tile: tile) }
        }
        if !entry.locked {
            if includePlayAndCast {
                Button("Play", systemImage: "play.fill") { playLibraryTile(model, tile: tile, entry: entry) }
            }
            Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(queueItem(for: entry, in: tile), playNext: true) }
            Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(queueItem(for: entry, in: tile), playNext: false) }
            if includePlayAndCast { Button("Play on a TV", systemImage: "tv") { model.chooseCast(entry) } }
            if versions.count > 1 {
                Menu("Versions") {
                    ForEach(versions) { v in
                        Button("\(v.title) · \(bytes(v.size))") { playLibraryTile(model, tile: tile, entry: v) }
                    }
                }
            }
            if dl != nil {
                Button("Cancel download", systemImage: "xmark.circle", role: .destructive) { model.cancelDownload(entry.key) }
            } else {
                Button("Download", systemImage: "arrow.down.circle") { model.download(entry) }
            }
        }
        if !entry.magnetURL.isEmpty {
            ShareLink("Share link", item: entry.magnetURL)
            Button("Show sharing QR", systemImage: "qrcode") { model.shareURI = entry.magnetURL }
        }
        if !entry.local && entry.cachedBytes > 0 {
            Button("Free up cache", systemImage: "internaldrive", role: .destructive) { Task { await model.clearCache(entry.key) } }
        }
        if model.canDelete(entry) {
            Button("Delete from channel", systemImage: "trash", role: .destructive) { Task { await model.removeChannelEntry(entry.key) } }
        }
    }

    @ViewBuilder
    private func header(_ tile: LibraryTile) -> some View {
        let primaryEntry = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
        let showQueue = tile.kind == .show ? model.showQueueItems(for: tile) : []
        let facts = [tile.year, tile.lineText, tile.stateLabel].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
        let imdbId = resolvedIMDbID(for: tile)

        VStack(alignment: .leading, spacing: 10) {
            CinemaBackdropHero(
                eyebrow: tile.kind == .show ? "Series" : (tile.kind == .clip ? "Clip" : "Film"),
                title: tile.title, facts: facts,
                backdropURL: model.backdropURL(imdb: imdbId), posterURL: model.posterURL(imdb: imdbId), logoURL: model.logoURL(imdb: imdbId),
                fallbackHue: Double(watchTitleHue(tile.title)),
                progress: primaryEntry.flatMap { model.history[$0.key]?.partial == true ? model.history[$0.key]?.fraction : nil },
                height: 410
            ) {
                if let entry = primaryEntry {
                    Button { playLibraryTile(model, tile: tile, entry: entry) } label: {
                        let isPartial = model.history[entry.key]?.partial == true
                        let label = tile.kind == .show ? "\(isPartial ? "Resume" : "Play") \(entry.episode ?? "")" : (isPartial ? "Resume" : "Play")
                        Label(label, systemImage: "play.fill")
                    }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                    .disabled(entry.locked).accessibilityIdentifier("title.play.\(entry.key)")

                    if tile.kind == .show && showQueue.count > 1 {
                        Button { model.startShowQueue(for: tile, shuffle: true) } label: { Label("Shuffle", systemImage: "shuffle") }
                            .buttonStyle(PTHeroSecondaryButtonStyle(compact: true)).accessibilityIdentifier("title.shuffle.\(tile.key)")
                    }
                    if tile.kind == .movie || tile.kind == .show {
                        Button { model.openSourcesForEntry(entry, tile: tile) } label: { Label("Sources", systemImage: "globe") }
                            .buttonStyle(PTHeroSecondaryButtonStyle(compact: true)).accessibilityIdentifier("title.sources.\(tile.key)")
                    }
                    if !entry.locked {
                        Button { model.chooseCast(entry) } label: { Label("TV", systemImage: "tv") }
                            .buttonStyle(PTHeroSecondaryButtonStyle(compact: true)).accessibilityIdentifier("title.cast.\(entry.key)")
                    }
                    Menu { entryMenuItems(entry: entry, tile: tile) } label: {
                        Image(systemName: "ellipsis").foregroundStyle(Color.white).frame(width: 40, height: 38)
                            .adaptiveGlass(in: RoundedRectangle(cornerRadius: PTRadius.control))
                    }
                    .accessibilityLabel("More")
                }
            }

            CalmProvenanceLine(summary: provenanceSummary(for: tile, primary: primaryEntry), accent: tile.isFullySaved ? PTColor.ok : PTColor.dim, identifier: "title.provenance") {
                showProvenanceSheet = true
            }
            .padding(.horizontal, 16)

            if let entry = primaryEntry, let dl = model.downloads[entry.key], entry.size > 0 {
                ProgressView(value: min(1, max(0.02, dl / entry.size))).tint(PTColor.brand).padding(.horizontal, 16)
            }
        }
    }

    private func queueItem(for entry: MediaEntry, in tile: LibraryTile) -> VideoQueueItem {
        let poster = model.posterURL(imdb: tile.imdb)?.absoluteString
        if tile.kind == .show, let ep = entry.episode {
            let displayTitle = "\(tile.title) · \(ep)"
            let sub = [entry.title != displayTitle ? entry.title : nil, whereLabel(for: entry)].compactMap { $0 }.joined(separator: " · ")
            return VideoQueueItem.fromEntry(entry, title: displayTitle, subtitle: sub, posterUrl: poster)
        }
        return VideoQueueItem.fromEntry(entry, title: tile.title, posterUrl: poster)
    }

    @ViewBuilder
    private func seriesBody(_ tile: LibraryTile) -> some View {
        let grouped = Dictionary(grouping: tile.items, by: { $0.season ?? 1 })
        let seasons = grouped.keys.sorted()
        let activeSeason = selectedSeason ?? seasons.first ?? 1
        let seasonItems = (grouped[activeSeason] ?? []).sorted { ($0.episode ?? 0) < ($1.episode ?? 0) }
        let episodes = Dictionary(grouping: seasonItems, by: { $0.entry.mediaID }).values
            .compactMap { $0.sorted { $0.entry.size > $1.entry.size }.first }
            .sorted { ($0.episode ?? 0) < ($1.episode ?? 0) }

        HStack(spacing: 8) {
            if seasons.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(seasons, id: \.self) { season in
                            PTChipButton(title: "Season \(season)", selected: activeSeason == season, identifier: "library.season.\(tile.key).S\(String(format: "%02d", season))") {
                                selectedSeason = season
                            }
                        }
                    }
                }
            } else {
                Spacer(minLength: 0)
            }

            Button {
                withAnimation(.snappy(duration: 0.2)) {
                    blurUnwatchedSpoilers.toggle()
                    if !blurUnwatchedSpoilers { revealedEpisodeKeys.removeAll() }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: blurUnwatchedSpoilers ? "eye.slash.fill" : "eye.slash").font(.caption.weight(.semibold))
                    Text("Blur unwatched spoilers").font(.caption.weight(.medium)).lineLimit(1)
                }
                .foregroundStyle(blurUnwatchedSpoilers ? PTColor.pearlInk : PTColor.dim)
                .padding(.horizontal, 11).frame(height: 30)
                .background(blurUnwatchedSpoilers ? PTColor.pearl : PTColor.raised, in: Capsule())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(blurUnwatchedSpoilers ? .isSelected : [])
            .accessibilityIdentifier("title.blurSpoilers")
        }

        let imdbId = resolvedIMDbID(for: tile)
        LazyVStack(spacing: 0) {
            ForEach(episodes) { item in
                let entry = item.entry
                let versions = seasonItems.filter { $0.entry.mediaID == entry.mediaID }.map(\.entry)
                let blurred = blurUnwatchedSpoilers && model.history[entry.key] == nil && !revealedEpisodeKeys.contains(entry.key)
                fileRow(entry: entry, label: entry.episode.map { "\($0) · \(entry.title)" } ?? entry.title, versions: versions, tile: tile, episodeStillURL: model.backdropURL(imdb: imdbId), spoilerBlurred: blurred)
                PTDivider()
            }
        }
    }

    @ViewBuilder
    private func versionsBody(_ tile: LibraryTile) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(tile.items.count > 1 ? "Versions" : "File").font(.headline).foregroundStyle(PTColor.ink)
            LazyVStack(spacing: 0) {
                ForEach(tile.items) { item in fileRow(entry: item.entry, label: item.entry.title, versions: [], tile: tile); PTDivider() }
            }
        }
    }

    private func fileRow(entry: MediaEntry, label: String, versions: [MediaEntry], tile: LibraryTile, episodeStillURL: URL? = nil, spoilerBlurred: Bool = false) -> some View {
        let dl = model.downloads[entry.key]
        let progress = model.history[entry.key]

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Button {
                    if spoilerBlurred { withAnimation(.easeOut(duration: 0.2)) { _ = revealedEpisodeKeys.insert(entry.key) } }
                    else { playLibraryTile(model, tile: tile, entry: entry) }
                } label: {
                    HStack(spacing: 10) {
                        if tile.kind == .show, let stillURL = episodeStillURL {
                            ZStack {
                                AsyncImage(url: stillURL) { phase in
                                    if case .success(let img) = phase { img.resizable().scaledToFill() } else { PTColor.raised }
                                }
                                .blur(radius: spoilerBlurred ? 10 : 0)
                                if spoilerBlurred {
                                    Image(systemName: "eye.slash").font(.caption.weight(.semibold)).foregroundStyle(PTColor.pearl)
                                        .padding(6).background(PTColor.bg.opacity(0.62), in: Circle())
                                }
                            }
                            .frame(width: 72, height: 42).opticalFrame(cornerRadius: 6)
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            if spoilerBlurred, let ep = entry.episode {
                                HStack(spacing: 6) {
                                    Text(ep).font(.subheadline.weight(.semibold).monospacedDigit()).foregroundStyle(PTColor.ink)
                                    Text(entry.title).font(.subheadline.weight(.medium)).foregroundStyle(PTColor.dim).lineLimit(1).blur(radius: 6)
                                }
                                Text("Tap to reveal episode details").font(.caption2).foregroundStyle(PTColor.brandRing)
                            } else {
                                Text(label).font(.subheadline.weight(.medium)).foregroundStyle(PTColor.ink).multilineTextAlignment(.leading)
                            }
                            if let dl {
                                let pct = entry.size > 0 ? Int(min(100, (dl * 100) / max(1, entry.size))) : 0
                                Text("Downloading \(entry.size > 0 ? "\(pct)%" : bytes(dl))").font(.caption).foregroundStyle(PTColor.brandRing)
                            } else {
                                let lock = entry.locked ? " · Subscriber pass needed" : (entry.isPrivate ? " · Subscribers only" : "")
                                Text("\(bytes(entry.size)) · \(whereLabel(for: entry))\(lock)").font(.caption).foregroundStyle(entry.locked ? PTColor.bad : PTColor.dim)
                            }
                            if let progress, progress.partial {
                                Text(progress.durationMs > 0 ? timeLeftText(seconds: progress.remainingSeconds) : "Resume at \(clock(progress.positionMs))")
                                    .font(.caption2).foregroundStyle(PTColor.brandRing)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
                }
                .buttonStyle(.plain).accessibilityIdentifier("library.entry.\(entry.key)")

                if tile.kind == .movie || tile.kind == .show {
                    IconButton(title: "Sources", icon: "globe", identifier: "library.sources.\(entry.key)") { model.openSourcesForEntry(entry, tile: tile) }.foregroundStyle(PTColor.dim)
                }
                if !entry.locked {
                    IconButton(title: "Play on a TV", icon: "tv", identifier: "library.cast.\(entry.key)") { model.chooseCast(entry) }.foregroundStyle(PTColor.dim)
                }
                Menu { entryMenuItems(entry: entry, tile: tile, versions: versions, includePlayAndCast: true) } label: {
                    Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 34, height: 44)
                }
                .accessibilityIdentifier("library.more.\(entry.key)")
            }

            if let dl, entry.size > 0 { ProgressView(value: min(1, max(0.02, dl / entry.size))).tint(PTColor.brand) }
            else if let progress, progress.partial, progress.durationMs > 0 { ProgressView(value: progress.fraction).tint(PTColor.brand) }
        }
        .contextMenu {
            if !entry.locked {
                Button("Play", systemImage: "play.fill") { playLibraryTile(model, tile: tile, entry: entry) }
                Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(queueItem(for: entry, in: tile), playNext: true) }
                Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(queueItem(for: entry, in: tile), playNext: false) }
                Button("Play on a TV", systemImage: "tv") { model.chooseCast(entry) }
            }
        }
    }
}

// MARK: - Creator Channel Browser

@MainActor
struct CreatorChannelScreen: View {
    let channelURL: String
    let source: String
    let initialName: String
    let creatorId: String
    @ObservedObject var model: AppModel

    @State private var page: CreatorChannelPage?
    @State private var activeTab = "videos"
    @State private var loading = true
    @State private var loadingMore = false
    @State private var error: String?

    private var displayCreator: DiscoverCreator? { page?.creator }
    private var displayName: String {
        let n = displayCreator?.displayName ?? ""
        return n.isEmpty ? (initialName.isEmpty ? "Channel" : initialName) : n
    }
    private var isFollowed: Bool {
        if let f = displayCreator?.followed { return f }
        let target = (displayCreator?.url ?? channelURL).lowercased()
        return model.discoverCreators.contains { $0.url.lowercased() == target || (!creatorId.isEmpty && $0.id == creatorId) }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                channelHeader
                if let tabs = page?.tabs, tabs.count > 1 {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(tabs, id: \.self) { tab in
                                PTChipButton(title: tab.capitalized, selected: activeTab == tab, identifier: "channel.tab.\(tab)") {
                                    guard activeTab != tab else { return }
                                    activeTab = tab; Task { await loadChannel(tab: tab, cursor: nil) }
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                }

                if loading && (page?.items.isEmpty ?? true) {
                    PTInlineLoadingRow(text: "Loading uploads…", tint: PTColor.brandRing).padding(.horizontal, 16).padding(.vertical, 24)
                } else if let error, (page?.items.isEmpty ?? true) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(error).font(.subheadline).foregroundStyle(PTColor.bad)
                        Button("Retry") { Task { await loadChannel(tab: activeTab, cursor: nil) } }.buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(.horizontal, 16)
                } else if let items = page?.items {
                    LazyVStack(spacing: 0) {
                        ForEach(items) { item in
                            DiscoverVideoRow(model: model, item: item, thumbWidth: 104, thumbHeight: 58, subtitle: item.inLibrary ? "In your library" : item.sourceBadge, subtitleColor: item.inLibrary ? PTColor.ok : PTColor.dim) {
                                Button("Play now", systemImage: "play.fill") { Task { await model.playDiscoverItem(item) } }
                                Button("Save video", systemImage: "film") { Task { await model.addDiscoverItem(item, audioOverride: false) } }
                                Button("Save audio", systemImage: "music.note") { Task { await model.addDiscoverItem(item, audioOverride: true) } }
                            }
                            PTDivider()
                        }
                    }
                    .padding(.horizontal, 16)

                    if page?.hasMore == true, let cursor = page?.nextCursor, !cursor.isEmpty {
                        Button { Task { await loadChannel(tab: activeTab, cursor: cursor) } } label: {
                            HStack { Spacer(); if loadingMore { ProgressView().controlSize(.small) }; Text(loadingMore ? "Loading…" : "Load more"); Spacer() }
                        }
                        .buttonStyle(PTQuietButtonStyle()).disabled(loadingMore).padding(.horizontal, 16)
                    }
                }
            }
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle(displayName).navigationBarTitleDisplayMode(.inline)
        .task(id: channelURL) { await loadChannel(tab: activeTab, cursor: nil) }
    }

    private var channelHeader: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let banner = displayCreator?.banner, !banner.isEmpty, let url = model.discoverImageURL(banner) {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase { img.resizable().scaledToFill() } else { PTColor.surface }
                }
                .frame(height: 110).frame(maxWidth: .infinity).clipped()
            }

            HStack(spacing: 14) {
                CreatorAvatarView(url: displayCreator.flatMap { $0.avatar.isEmpty ? nil : model.discoverImageURL($0.avatar) }, name: displayName, size: 60, fallbackFont: .title3.weight(.bold))

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                        Text(displayName).font(.title3.weight(.bold)).foregroundStyle(PTColor.ink).lineLimit(1)
                        if displayCreator?.verified == true { Image(systemName: "checkmark.seal.fill").font(.caption).foregroundStyle(PTColor.ok) }
                    }
                    let meta = [discoverSourceLabel(displayCreator?.source ?? source), displayCreator?.handle.isEmpty == false ? displayCreator?.handle : nil, displayCreator?.subscriberText.isEmpty == false ? displayCreator?.subscriberText : nil].compactMap { $0 }.joined(separator: " · ")
                    Text(meta).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                }
                Spacer(minLength: 4)

                Button(isFollowed ? "Following" : "Follow") {
                    Task {
                        if isFollowed {
                            await model.unfollowDiscoverCreator(id: displayCreator?.id ?? creatorId)
                            page?.creator?.followed = false
                        } else if await model.followDiscoverCreator(url: displayCreator?.url ?? channelURL, name: displayName) {
                            page?.creator?.followed = true
                        }
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(model.discoverFollowBusy).accessibilityIdentifier("channel.follow")
            }
            .padding(.horizontal, 16).padding(.top, displayCreator?.banner.isEmpty == false ? 0 : 12)
        }
    }

    private func loadChannel(tab: String, cursor: String?) async {
        if cursor == nil { loading = true; error = nil } else { loadingMore = true }
        defer { loading = false; loadingMore = false }
        do {
            let next = try await model.loadCreatorChannel(url: channelURL, source: source.isEmpty ? nil : source, creatorId: creatorId.isEmpty ? nil : creatorId, tab: tab, cursor: cursor)
            if cursor != nil, var existing = page {
                let seen = Set(existing.items.map(\.id))
                existing.items.append(contentsOf: next.items.filter { !seen.contains($0.id) })
                existing.nextCursor = next.nextCursor; existing.hasMore = next.hasMore; page = existing
            } else {
                page = next
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
