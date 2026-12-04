import SwiftUI

enum WatchKindFilter: String, CaseIterable {
    case all = "All"
    case movies = "Movies"
    case series = "Series"
    case creators = "Creators"
    case clips = "Clips"

    var idSuffix: String {
        switch self {
        case .all: return "all"
        case .movies: return "movies"
        case .series: return "series"
        case .creators: return "creators"
        case .clips: return "clips"
        }
    }
}

private func watchTitleHue(_ title: String) -> Int {
    Int(CatalogText.sleeveHash(title) % 360)
}

@MainActor
struct WatchScreen: View {
    @ObservedObject var model: AppModel
    let onNavigate: (AppRoute) -> Void

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    @State private var savedOnly = false
    @State private var showPendingQueue = false
    @State private var showFollowSheet = false
    @State private var followInput = ""
    @State private var creatorSourceFilter = ""

    private var kind: WatchKindFilter {
        get { model.watchKindFilter }
        nonmutating set { model.watchKindFilter = newValue }
    }

    private func matchesSource(_ tile: LibraryTile) -> Bool {
        guard !model.sourceFilter.isEmpty else { return true }
        return tile.items.contains { $0.entry.source == model.sourceFilter }
    }

    private func filterTiles(_ list: [LibraryTile]) -> [LibraryTile] {
        list.filter { tile in
            matchesSource(tile) && (!savedOnly || tile.isFullySaved)
        }
    }

    private var movies: [LibraryTile] { filterTiles(model.catalog.movies) }
    private var series: [LibraryTile] { filterTiles(model.catalog.series) }
    private var clips: [LibraryTile] { filterTiles(model.catalog.clips) }
    private var moviesAndSeries: [LibraryTile] {
        (movies + series).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
    private var allFilteredVideos: [LibraryTile] {
        (movies + series + clips).sorted { $0.title.localizedStandardCompare($1.title) == .orderedAscending }
    }
    private var totalCount: Int { movies.count + series.count + clips.count }

    private var continueVideos: [(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)] {
        model.continueVideos.filter { item in
            (model.sourceFilter.isEmpty || item.entry.source == model.sourceFilter)
                && (!savedOnly || item.entry.saved)
        }
    }

    private let twoColumns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]

    private var adaptiveCatalogColumns: [GridItem] {
        let count = horizontalSizeClass == .regular ? 3 : 2
        return Array(repeating: GridItem(.flexible(), spacing: 14), count: count)
    }

    private var watchCatalogType: String {
        kind == .series ? "series" : "movie"
    }

    private var filteredRecentWatches: [RecentWatchItem] {
        switch kind {
        case .movies:
            return model.recentWatches.filter { !$0.isSeries && !$0.isExternalVideo }
        case .series:
            return model.recentWatches.filter { $0.isSeries }
        default:
            return model.recentWatches
        }
    }

    private var filteredBecauseYouWatchedShelves: [CatalogShelf] {
        switch kind {
        case .movies:
            return model.becauseYouWatchedShelves.filter { $0.type == "movie" }
        case .series:
            return model.becauseYouWatchedShelves.filter { $0.type == "series" }
        default:
            return model.becauseYouWatchedShelves
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("Watch")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer(minLength: 8)
                    if model.videoQueueIndex == nil && !model.videoQueue.isEmpty {
                        Button {
                            showPendingQueue = true
                        } label: {
                            Label("\(model.videoQueue.count)", systemImage: "list.bullet")
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(PTColor.brandRing)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(PTColor.brand.opacity(0.18), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Up Next Queue")
                        .accessibilityIdentifier("watch.queue")
                    }
                    if !model.catalog.allVideos.isEmpty || savedOnly || !model.sourceFilter.isEmpty {
                        Menu {
                            Toggle("Saved on this device", isOn: $savedOnly)
                            if model.sources.count > 1 {
                                Section("Channel") {
                                    Button {
                                        model.sourceFilter = ""
                                    } label: {
                                        if model.sourceFilter.isEmpty {
                                            Label("All channels", systemImage: "checkmark")
                                        } else {
                                            Text("All channels")
                                        }
                                    }
                                    ForEach(model.sources, id: \.selfKey) { source in
                                        let key = source.string("key")
                                        Button {
                                            model.sourceFilter = model.sourceFilter == key ? "" : key
                                        } label: {
                                            if model.sourceFilter == key {
                                                Label(SourceSpec(source).name, systemImage: "checkmark")
                                            } else {
                                                Text(SourceSpec(source).name)
                                            }
                                        }
                                    }
                                }
                            }
                        } label: {
                            Image(systemName: (savedOnly || !model.sourceFilter.isEmpty) ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease.circle")
                                .font(.body)
                                .foregroundStyle((savedOnly || !model.sourceFilter.isEmpty) ? PTColor.brandRing : PTColor.dim)
                                .frame(width: 34, height: 34)
                                .background(PTColor.surface, in: Circle())
                                .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
                        }
                        .accessibilityLabel("Filter Watch library")
                        .accessibilityIdentifier("filters.device")
                    }
                    PTStatusDotButton(model: model)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        PTChipButton(title: "All", count: totalCount > 0 ? totalCount : nil, selected: kind == .all, identifier: "filters.all") { kind = .all }
                        PTChipButton(title: "Movies", count: movies.count > 0 ? movies.count : nil, selected: kind == .movies, identifier: "filters.movies") { kind = .movies }
                        PTChipButton(title: "TV Shows", count: series.count > 0 ? series.count : nil, selected: kind == .series, identifier: "filters.series") { kind = .series }
                        if !model.settings.privateRouting {
                            PTChipButton(
                                title: "Creators",
                                count: model.discoverCreators.isEmpty ? nil : model.discoverCreators.count,
                                selected: kind == .creators,
                                identifier: "filters.creators"
                            ) { kind = .creators }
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
                                PTChipButton(
                                    title: genre.label,
                                    selected: model.watchCatalogGenre == genre.id,
                                    identifier: "watch.genre.\(genre.id.isEmpty ? "all" : genre.id.lowercased())"
                                ) {
                                    model.setWatchCatalogGenre(type: watchCatalogType, genre: genre.id)
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 10)
                    }
                }
            }

            PTDivider()

            rowsContent
        }
        .background(PTColor.bg)
        .onChange(of: model.watchKindFilter) { _, newKind in
            if newKind == .movies || newKind == .series {
                let targetType = newKind == .series ? "series" : "movie"
                model.setWatchCatalogGenre(type: targetType, genre: model.watchCatalogGenre)
            } else if !model.watchCatalogGenre.isEmpty {
                model.watchCatalogGenre = ""
            }
        }
        .sheet(isPresented: $showPendingQueue) {
            VideoQueueSheet(model: model)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .sheet(isPresented: $showFollowSheet) {
            followChannelSheet
        }
    }

    private var featuredHeroSelection: (eyebrow: String, tile: LibraryTile, entry: MediaEntry, facts: String, progress: Double?, isContinue: Bool)? {
        if let cont = continueVideos.first {
            let ep = cont.entry.episode
            let remaining = cont.progress.durationMs > 0
                ? timeLeftText(seconds: cont.progress.remainingSeconds)
                : "Resume at \(clock(cont.progress.positionMs))"
            let facts = [ep, remaining, cont.tile.stateLabel].compactMap { $0 }.joined(separator: " · ")
            return (
                eyebrow: "Continue",
                tile: cont.tile,
                entry: cont.entry,
                facts: facts,
                progress: cont.progress.fraction > 0 ? cont.progress.fraction : nil,
                isContinue: true
            )
        }
        let candidates: [LibraryTile] = {
            switch kind {
            case .all: return moviesAndSeries + clips
            case .movies: return movies
            case .series: return series
            case .creators: return []
            case .clips: return clips
            }
        }()
        for tile in candidates {
            if let entry = model.primaryEntry(for: tile), !entry.locked {
                return (
                    eyebrow: "On this relay",
                    tile: tile,
                    entry: entry,
                    facts: "\(tile.lineText) · \(tile.stateLabel)",
                    progress: nil,
                    isContinue: false
                )
            }
        }
        return nil
    }

    private func featuredHeroCard(
        eyebrow: String,
        tile: LibraryTile,
        entry: MediaEntry,
        facts: String,
        progress: Double?,
        isContinue: Bool
    ) -> some View {
        let hue = Double(watchTitleHue(tile.title))
        return CinemaBackdropHero(
            eyebrow: eyebrow,
            title: tile.title,
            facts: facts,
            backdropURL: model.backdropURL(imdb: tile.imdb),
            posterURL: model.posterURL(imdb: tile.imdb),
            logoURL: model.logoURL(imdb: tile.imdb),
            fallbackHue: hue,
            progress: progress,
            height: 390
        ) {
            Button {
                if tile.kind == .show {
                    model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                } else {
                    model.play(entry)
                }
            } label: {
                Label(isContinue ? "Continue" : "Play", systemImage: "play.fill")
            }
            .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
            .accessibilityLabel(isContinue ? "Continue \(tile.title)" : "Play \(tile.title)")
            .accessibilityIdentifier("watch.hero.play")

            Button("Details") { onNavigate(.title(tile.key)) }
                .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                .accessibilityIdentifier("watch.hero.details")
        }
    }

    private var isShowingGenreGrid: Bool {
        (kind == .movies || kind == .series)
            && !model.settings.privateRouting
            && !model.watchCatalogGenre.isEmpty
    }

    private var rowsContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                if kind == .all, let hero = featuredHeroSelection {
                    featuredHeroCard(
                        eyebrow: hero.eyebrow,
                        tile: hero.tile,
                        entry: hero.entry,
                        facts: hero.facts,
                        progress: hero.progress,
                        isContinue: hero.isContinue
                    )
                }

                if isShowingGenreGrid {
                    watchGenreGridSection
                        .padding(.horizontal, 16)
                        .padding(.top, 16)
                } else {
                    if kind == .all && !continueVideos.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            PTSectionHeader(title: "Keep watching")
                                .padding(.horizontal, 16)
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(alignment: .top, spacing: 12) {
                                    ForEach(continueVideos.prefix(10), id: \.entry.key) { item in
                                        Button {
                                            if item.tile.kind == .show {
                                                model.startShowQueue(for: item.tile, startingAt: item.entry, shuffle: false)
                                            } else {
                                                model.play(item.entry)
                                            }
                                        } label: {
                                            VStack(alignment: .leading, spacing: 6) {
                                                WideArtView(
                                                    title: item.tile.title,
                                                    kind: item.tile.kind,
                                                    backdropURL: model.backdropURL(imdb: item.tile.imdb),
                                                    posterURL: model.posterURL(imdb: item.tile.imdb),
                                                    progress: item.progress.fraction
                                                )
                                                .frame(width: 224)
                                                Text(item.entry.episode.map { "\(item.tile.title) · \($0)" } ?? item.tile.title)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(PTColor.ink)
                                                    .lineLimit(1)
                                                Text(item.progress.durationMs > 0 ? timeLeftText(seconds: item.progress.remainingSeconds) : "Resume at \(clock(item.progress.positionMs))")
                                                    .font(.caption)
                                                    .foregroundStyle(PTColor.dim)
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
                        RecentWatchesRailView(
                            items: filteredRecentWatches,
                            model: model,
                            horizontalPadding: 16,
                            onNavigate: onNavigate
                        )
                        .padding(.top, (kind == .all && (featuredHeroSelection != nil || !continueVideos.isEmpty)) ? 0 : 16)
                    }

                    VStack(alignment: .leading, spacing: 24) {
                        switch kind {
                        case .all:
                            if !moviesAndSeries.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    PTSectionHeader(title: "Movies and series")
                                    LazyVGrid(columns: twoColumns, spacing: 18) {
                                        ForEach(moviesAndSeries) { tile in
                                            VideoPosterCard(tile: tile, model: model, width: nil, onNavigate: onNavigate)
                                        }
                                    }
                                }
                            }
                            if !clips.isEmpty {
                                VStack(alignment: .leading, spacing: 12) {
                                    PTSectionHeader(title: "Clips")
                                    ForEach(clips) { tile in
                                        ClipWideCard(tile: tile, model: model, width: nil, onNavigate: onNavigate)
                                    }
                                }
                            }
                            if moviesAndSeries.isEmpty && clips.isEmpty && !hasWatchDiscovery {
                                emptyWatchState
                            }
                        case .movies:
                            if !movies.isEmpty {
                                LazyVGrid(columns: twoColumns, spacing: 18) {
                                    ForEach(movies) { tile in
                                        VideoPosterCard(tile: tile, model: model, width: nil, onNavigate: onNavigate)
                                    }
                                }
                            } else if model.settings.privateRouting || (model.watchMovieShelves.isEmpty && model.catalogMovies.isEmpty && !model.catalogBusy) {
                                emptyWatchState
                            }
                        case .series:
                            if !series.isEmpty {
                                LazyVGrid(columns: twoColumns, spacing: 18) {
                                    ForEach(series) { tile in
                                        VideoPosterCard(tile: tile, model: model, width: nil, onNavigate: onNavigate)
                                    }
                                }
                            } else if model.settings.privateRouting || (model.watchSeriesShelves.isEmpty && model.catalogSeries.isEmpty && !model.catalogBusy) {
                                emptyWatchState
                            }
                        case .creators:
                            creatorsWatchSection
                        case .clips:
                            if !clips.isEmpty {
                                ForEach(clips) { tile in
                                    ClipWideCard(tile: tile, model: model, width: nil, onNavigate: onNavigate)
                                }
                            } else if discoverCreatorVideos.isEmpty {
                                emptyWatchState
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, (kind == .all && (featuredHeroSelection != nil || !continueVideos.isEmpty || !filteredRecentWatches.isEmpty)) || ((kind == .movies || kind == .series) && !filteredRecentWatches.isEmpty) ? 0 : 16)

                    if kind != .creators {
                        watchDiscoverySection
                    }
                }
            }
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .task(id: "\(model.apiBaseURL?.absoluteString ?? "")|\(kind.rawValue)") {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
            if kind == .movies && model.watchCatalogGenre.isEmpty {
                await model.loadWatchCatalogShelves(type: "movie", force: false)
            } else if kind == .series && model.watchCatalogGenre.isEmpty {
                await model.loadWatchCatalogShelves(type: "series", force: false)
            }
            if model.discoverFeed == nil && !model.discoverLoading {
                await model.loadDiscoverFeed(refresh: false)
            }
        }
        .refreshable {
            await model.refresh()
            await model.loadCatalogShelves(force: true)
            if kind == .movies {
                if model.watchCatalogGenre.isEmpty {
                    await model.loadWatchCatalogShelves(type: "movie", force: true)
                } else {
                    model.setWatchCatalogGenre(type: "movie", genre: model.watchCatalogGenre)
                }
            } else if kind == .series {
                if model.watchCatalogGenre.isEmpty {
                    await model.loadWatchCatalogShelves(type: "series", force: true)
                } else {
                    model.setWatchCatalogGenre(type: "series", genre: model.watchCatalogGenre)
                }
            }
        }
    }

    @ViewBuilder
    private var watchGenreGridSection: some View {
        let genreLabel = CatalogShelfLogic.discoverGenres.first(where: { $0.id == model.watchCatalogGenre })?.label ?? model.watchCatalogGenre
        VStack(alignment: .leading, spacing: 14) {
            PTSectionHeader(title: "\(genreLabel) \(kind == .series ? "TV Shows" : "Movies")")

            if model.watchCatalogGridBusy && model.watchCatalogGridItems.isEmpty {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brand)
                    Text("Loading \(genreLabel.lowercased()) titles…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 24)
            } else if model.watchCatalogGridItems.isEmpty {
                Text("No \(genreLabel.lowercased()) titles available right now.")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                    .padding(.vertical, 20)
            } else {
                LazyVGrid(columns: adaptiveCatalogColumns, spacing: 18) {
                    ForEach(Array(model.watchCatalogGridItems.enumerated()), id: \.element.id) { idx, item in
                        CatalogPosterCard(item: item, model: model, width: nil, onNavigate: onNavigate)
                            .onAppear {
                                if idx >= model.watchCatalogGridItems.count - 6 {
                                    model.loadMoreWatchCatalogGrid(type: watchCatalogType)
                                }
                            }
                    }
                }

                if model.watchCatalogGridLoadingMore {
                    HStack {
                        Spacer()
                        ProgressView().tint(PTColor.brand)
                        Spacer()
                    }
                    .padding(.vertical, 16)
                } else if model.watchCatalogGridHasMore {
                    Color.clear
                        .frame(height: 1)
                        .onAppear {
                            model.loadMoreWatchCatalogGrid(type: watchCatalogType)
                        }
                }
            }
        }
    }

    private var filteredCreatorFeed: [DiscoverItem] {
        let items = discoverCreatorVideos
        guard !creatorSourceFilter.isEmpty else { return items }
        return items.filter { $0.source.lowercased() == creatorSourceFilter }
    }

    private var creatorsWatchSection: some View {
        VStack(alignment: .leading, spacing: 18) {
            // Followed channels avatar rail + clean "+" button to follow any YouTube / Rumble / Odysee / PeerTube channel
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Channels")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer()
                    Button {
                        showFollowSheet = true
                    } label: {
                        Label("Follow", systemImage: "plus")
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
                    .accessibilityIdentifier("watch.creators.follow")
                }

                if !model.discoverCreators.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(alignment: .top, spacing: 14) {
                            ForEach(model.discoverCreators) { creator in
                                Button {
                                    onNavigate(.creatorChannel(
                                        url: creator.url,
                                        source: creator.source,
                                        name: creator.displayName,
                                        creatorId: creator.id
                                    ))
                                } label: {
                                    VStack(spacing: 6) {
                                        Group {
                                            if let url = model.discoverImageURL(creator.avatar) {
                                                AsyncImage(url: url) { phase in
                                                    if case .success(let img) = phase {
                                                        img.resizable().scaledToFill()
                                                    } else {
                                                        creatorInitialBadge(creator.displayName)
                                                    }
                                                }
                                            } else {
                                                creatorInitialBadge(creator.displayName)
                                            }
                                        }
                                        .frame(width: 56, height: 56)
                                        .clipShape(Circle())
                                        .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))

                                        Text(creator.displayName)
                                            .font(.caption2.weight(.semibold))
                                            .foregroundStyle(PTColor.ink)
                                            .lineLimit(1)
                                            .frame(width: 68)
                                        Text(creator.sourceBadge)
                                            .font(.caption2)
                                            .foregroundStyle(PTColor.dim)
                                            .lineLimit(1)
                                    }
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("watch.creator.\(creator.id)")
                            }
                        }
                    }
                }
            }

            if !model.discoverCreators.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach([("", "All"), ("youtube", "YouTube"), ("rumble", "Rumble"), ("odysee", "Odysee"), ("peertube", "PeerTube")], id: \.0) { pair in
                            PTChipButton(title: pair.1, selected: creatorSourceFilter == pair.0) {
                                creatorSourceFilter = pair.0
                            }
                        }
                    }
                }
            }

            if model.discoverLoading && filteredCreatorFeed.isEmpty {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brandRing)
                    Text("Loading channel uploads…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 16)
            } else if filteredCreatorFeed.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text(model.discoverCreators.isEmpty ? "Follow YouTube & Rumble channels" : "No recent uploads")
                        .font(.headline)
                        .foregroundStyle(PTColor.ink)
                    Text(model.discoverCreators.isEmpty
                         ? "Follow any YouTube, Rumble, Odysee, or PeerTube channel to browse their uploads and stream directly without leaving PearTube."
                         : "Pull down to refresh or tap a channel above to browse all uploads.")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                    HStack(spacing: 10) {
                        Button("Follow channel") { showFollowSheet = true }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        Button("Search creators") {
                            model.room = .search
                            model.focusSearchTrigger += 1
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                }
                .padding(16)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
            } else {
                LazyVStack(spacing: 0) {
                    ForEach(filteredCreatorFeed.prefix(30)) { item in
                        creatorFeedRow(item)
                        PTDivider()
                    }
                }
            }
        }
    }

    private func creatorInitialBadge(_ name: String) -> some View {
        ZStack {
            PTColor.raised
            Text(String(name.prefix(1)).uppercased())
                .font(.headline.weight(.bold))
                .foregroundStyle(PTColor.brandRing)
        }
    }

    private func creatorFeedRow(_ item: DiscoverItem) -> some View {
        HStack(spacing: 12) {
            Button {
                Task { await model.playDiscoverItem(item) }
            } label: {
                HStack(spacing: 12) {
                    ZStack(alignment: .bottomTrailing) {
                        if let url = model.discoverImageURL(item.thumbnail) {
                            AsyncImage(url: url) { phase in
                                if case .success(let img) = phase {
                                    img.resizable().scaledToFill()
                                } else {
                                    PTColor.raised
                                }
                            }
                        } else {
                            PTColor.raised
                        }
                        if let dur = item.durationText {
                            Text(dur)
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(PTColor.bg.opacity(0.84), in: RoundedRectangle(cornerRadius: 4))
                                .padding(4)
                        }
                    }
                    .frame(width: 96, height: 54)
                    .clipShape(RoundedRectangle(cornerRadius: 8))

                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Text("\(item.creatorName) · \(item.sourceBadge)")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.externalPlayBusy)

            Menu {
                Button("Play now", systemImage: "play.fill") {
                    Task { await model.playDiscoverItem(item) }
                }
                if !item.creatorUrl.isEmpty {
                    Button("Open channel", systemImage: "person.crop.circle") {
                        onNavigate(.creatorChannel(
                            url: item.creatorUrl,
                            source: item.source,
                            name: item.creatorName,
                            creatorId: item.creatorId
                        ))
                    }
                }
                Button("Save to library", systemImage: "arrow.down.circle") {
                    Task { await model.addDiscoverItem(item, audioOverride: false) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 34, height: 40)
            }
        }
    }

    private var followChannelSheet: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text("Paste a YouTube, Rumble, Odysee, or PeerTube channel link or @handle.")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                TextField("@handle or channel URL", text: $followInput)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .padding(12)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                Button {
                    let target = followInput.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard !target.isEmpty else { return }
                    Task {
                        let ok = await model.followDiscoverCreator(url: target)
                        if ok {
                            followInput = ""
                            showFollowSheet = false
                        }
                    }
                } label: {
                    HStack {
                        Spacer()
                        if model.discoverFollowBusy { ProgressView().controlSize(.small) }
                        Text("Follow Channel").bold()
                        Spacer()
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle())
                .disabled(followInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.discoverFollowBusy)

                if let err = model.discoverError, !err.isEmpty {
                    Text(err).font(.caption).foregroundStyle(PTColor.bad)
                }
                Spacer()
            }
            .padding(20)
            .background(PTColor.bg)
            .navigationTitle("Follow Channel")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { showFollowSheet = false }
                }
            }
        }
        .presentationDetents([.height(270)])
        .presentationDragIndicator(.visible)
    }

    private var discoverCreatorVideos: [DiscoverItem] {
        (model.discoverFeed?.items ?? []).filter { !$0.audioOnly }
    }

    private var hasWatchDiscovery: Bool {
        !model.recentWatches.isEmpty
            || !model.becauseYouWatchedShelves.isEmpty
            || !model.homeCatalogShelves.isEmpty
            || !model.watchMovieShelves.isEmpty
            || !model.watchSeriesShelves.isEmpty
            || !model.catalogMovies.isEmpty
            || !model.catalogSeries.isEmpty
            || !discoverCreatorVideos.isEmpty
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
                    CatalogShelfRowView(
                        shelf: shelf,
                        model: model,
                        horizontalPadding: 16,
                        posterWidth: 132,
                        onLoadMore: { model.loadMoreBecauseYouWatchedShelf(shelf.id) },
                        onNavigate: onNavigate
                    )
                }

                ForEach(activeShelves) { shelf in
                    CatalogShelfRowView(
                        shelf: shelf,
                        model: model,
                        horizontalPadding: 16,
                        posterWidth: 132,
                        onLoadMore: {
                            switch kind {
                            case .all:
                                model.loadMoreHomeCatalogShelf(shelf.id)
                            case .movies:
                                model.loadMoreWatchCatalogShelf(type: "movie", shelfId: shelf.id)
                            case .series:
                                model.loadMoreWatchCatalogShelf(type: "series", shelfId: shelf.id)
                            case .creators, .clips:
                                break
                            }
                        },
                        onNavigate: onNavigate
                    )
                }

                if activeShelves.isEmpty && allowExternal && model.catalogBusy && (kind == .all || kind == .movies || kind == .series) {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brand)
                        Text("Loading curated shelves…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }

                if showCreators {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "From Creators", actionTitle: "Browse") {
                            model.room = .search
                        }
                        .padding(.horizontal, 16)
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(alignment: .top, spacing: 12) {
                                ForEach(discoverCreatorVideos.prefix(10)) { item in
                                    Button {
                                        Task { await model.playDiscoverItem(item) }
                                    } label: {
                                        VStack(alignment: .leading, spacing: 6) {
                                            ZStack(alignment: .bottomTrailing) {
                                                if let url = model.discoverImageURL(item.thumbnail) {
                                                    AsyncImage(url: url) { phase in
                                                        if case .success(let img) = phase {
                                                            img.resizable().scaledToFill()
                                                        } else {
                                                            PTColor.raised
                                                        }
                                                    }
                                                } else {
                                                    PTColor.raised
                                                }
                                                if let dur = item.durationText {
                                                    Text(dur)
                                                        .font(.caption2.monospacedDigit().weight(.semibold))
                                                        .foregroundStyle(PTColor.ink)
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 2)
                                                        .background(PTColor.bg.opacity(0.84), in: RoundedRectangle(cornerRadius: 4))
                                                        .padding(6)
                                                }
                                            }
                                            .frame(width: 210, height: 118)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))

                                            Text(item.title)
                                                .font(.caption.weight(.semibold))
                                                .foregroundStyle(PTColor.ink)
                                                .lineLimit(2)
                                            Text("\(item.creatorName) · \(item.sourceBadge)")
                                                .font(.caption2)
                                                .foregroundStyle(PTColor.dim)
                                                .lineLimit(1)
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

    private func watchCatalogRail(title: String, items: [CatalogItem]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title, actionTitle: "Search") {
                model.room = .search
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(items.prefix(16)) { item in
                        Button {
                            onNavigate(.catalogTitle(item.imdbId, item.type))
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                PosterView(
                                    title: item.title,
                                    year: item.year.map(String.init),
                                    kind: item.isSeries ? .show : .movie,
                                    url: model.discoverImageURL(item.poster),
                                    cornerRadius: 10
                                )
                                .frame(width: 132)
                                Text(item.title)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                if !item.subtitleText.isEmpty {
                                    Text(item.subtitleText)
                                        .font(.caption2)
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                }
                            }
                            .frame(width: 132, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("watch.discover.\(item.imdbId)")
                    }
                }
            }
        }
    }

    private var emptyWatchState: some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.busy { ProgressView("Connecting to your sources…").tint(PTColor.brand) }
            Text(model.entries.isEmpty ? "Nothing to watch yet." : "Nothing matches this filter.")
                .font(.headline)
                .foregroundStyle(PTColor.ink)
            Text(model.entries.isEmpty
                 ? "Add a channel or open a link to bring movies, series, and clips here."
                 : "Try choosing All or turning off Saved here.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
            if model.entries.isEmpty {
                Button("Add to library") { model.showSettings = true }
                    .buttonStyle(PTPrimaryButtonStyle())
            }
        }
        .padding(.vertical, 28)
    }
}

/// Poster card for a Movie or Series.
/// Poster/title opens TitleScreen; quick play button plays directly (carrying `library.entry.<key>` for movies).
@MainActor
struct VideoPosterCard: View {
    let tile: LibraryTile
    @ObservedObject var model: AppModel
    let width: CGFloat?
    let onNavigate: (AppRoute) -> Void

    private var primaryEntry: MediaEntry? {
        if tile.kind == .show {
            return model.seriesNext(tile.items.map(\.entry))
        }
        return tile.firstEntry
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { onNavigate(.title(tile.key)) } label: {
                PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(tile.title)
            .accessibilityIdentifier("library.title.\(tile.key)")

            HStack(alignment: .center, spacing: 6) {
                Button { onNavigate(.title(tile.key)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tile.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text(tile.lineText)
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                if let entry = primaryEntry, !entry.locked {
                    Button {
                        if tile.kind == .show {
                            model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                        } else {
                            model.play(entry)
                        }
                    } label: {
                        Image(systemName: "play.fill")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(PTColor.pearl)
                            .frame(width: 28, height: 28)
                            .background(PTColor.raised, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Play \(tile.title)")
                    .accessibilityIdentifier(tile.kind == .show ? "library.seriesResume.\(entry.groupKey)" : "library.entry.\(entry.key)")
                }
            }
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if let entry = primaryEntry, !entry.locked {
                Button("Play", systemImage: "play.fill") {
                    if tile.kind == .show {
                        model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                    } else {
                        model.play(entry)
                    }
                }
                if tile.kind == .show && model.showQueueItems(for: tile).count > 1 {
                    Button("Shuffle", systemImage: "shuffle") {
                        model.startShowQueue(for: tile, shuffle: true)
                    }
                }
                Button("Play Next", systemImage: "text.insert") {
                    let poster = model.posterURL(imdb: tile.imdb)?.absoluteString
                    model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.kind == .show ? nil : tile.title, posterUrl: poster), playNext: true)
                }
                Button("Add to Queue", systemImage: "text.append") {
                    let poster = model.posterURL(imdb: tile.imdb)?.absoluteString
                    model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.kind == .show ? nil : tile.title, posterUrl: poster), playNext: false)
                }
                if tile.kind == .movie || tile.kind == .show {
                    Button("Sources", systemImage: "list.bullet") {
                        model.openSourcesForEntry(entry, tile: tile)
                    }
                }
            }
            Button("Details", systemImage: "info.circle") {
                onNavigate(.title(tile.key))
            }
        }
    }
}

/// Wide tile card for a Clip.
@MainActor
struct ClipWideCard: View {
    let tile: LibraryTile
    @ObservedObject var model: AppModel
    let width: CGFloat?
    let onNavigate: (AppRoute) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            Button { onNavigate(.title(tile.key)) } label: {
                WideArtView(
                    title: tile.title,
                    kind: tile.kind,
                    backdropURL: nil,
                    posterURL: nil,
                    progress: tile.firstEntry.flatMap { model.history[$0.key]?.partial == true ? model.history[$0.key]?.fraction : nil }
                )
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("library.title.\(tile.key)")

            HStack(alignment: .center, spacing: 6) {
                Button { onNavigate(.title(tile.key)) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tile.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text("\(tile.lineText) · \(tile.stateLabel)")
                            .font(.caption)
                            .foregroundStyle(tile.isFullySaved ? PTColor.ok : PTColor.dim)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                if let entry = tile.firstEntry, !entry.locked {
                    Button { model.play(entry) } label: {
                        Image(systemName: "play.fill")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(PTColor.pearl)
                            .frame(width: 28, height: 28)
                            .background(PTColor.raised, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Play \(tile.title)")
                    .accessibilityIdentifier("library.entry.\(entry.key)")
                }
            }
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if let entry = tile.firstEntry, !entry.locked {
                Button("Play", systemImage: "play.fill") { model.play(entry) }
                Button("Play Next", systemImage: "text.insert") {
                    model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.title), playNext: true)
                }
                Button("Add to Queue", systemImage: "text.append") {
                    model.enqueueVideo(VideoQueueItem.fromEntry(entry, title: tile.title), playNext: false)
                }
            }
            Button("Details", systemImage: "info.circle") {
                onNavigate(.title(tile.key))
            }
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
        for item in tile.items {
            if let match = CatalogText.matchIMDb(item.entry.mediaID) {
                return match.imdb
            }
        }
        return nil
    }

    var body: some View {
        ScrollView {
            if let tile {
                VStack(alignment: .leading, spacing: 20) {
                    header(tile)
                    VStack(alignment: .leading, spacing: 20) {
                        PTDivider()
                        switch tile.kind {
                        case .show:
                            seriesBody(tile)
                        case .movie, .clip, .album:
                            versionsBody(tile)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, (tile.kind == .movie || tile.kind == .show) && !model.settings.privateRouting ? 8 : 28)

                    if (tile.kind == .movie || tile.kind == .show) && !model.settings.privateRouting {
                        SimilarTitlesShelfView(
                            isSeries: tile.kind == .show,
                            items: similarItems,
                            loading: similarLoading,
                            model: model,
                            horizontalPadding: 16,
                            onNavigate: onNavigate
                        )
                        .padding(.bottom, 28)
                    }
                }
            } else {
                Text("This title is no longer in your library.")
                    .foregroundStyle(PTColor.dim)
                    .padding(24)
            }
        }
        .ignoresSafeArea(edges: tile != nil ? .top : [])
        .background(PTColor.bg)
        .navigationTitle(tile?.title ?? "Title")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(.hidden, for: .navigationBar)
        .task(id: "\(tileKey)|\(model.settings.privateRouting)") {
            await loadSimilarIfNeeded()
        }
        .sheet(isPresented: $showProvenanceSheet) {
            if let tile {
                ProvenanceDetailSheet(title: "Source & Availability", rows: provenanceRows(for: tile))
            }
        }
    }

    private func loadSimilarIfNeeded() async {
        guard !model.settings.privateRouting,
              let tile,
              tile.kind == .movie || tile.kind == .show else {
            similarItems = []
            similarLoading = false
            return
        }
        guard let imdbId = resolvedIMDbID(for: tile), !imdbId.isEmpty else {
            similarItems = []
            similarLoading = false
            return
        }
        let mediaType = tile.kind == .show ? "series" : "movie"
        similarLoading = true
        var genres: [String] = []
        var year: Int? = tile.year.flatMap { Int($0.prefix(4)) }
        if let cached = model.cachedCatalogItem(forImdbId: imdbId) {
            genres = cached.genres
            if year == nil { year = cached.year }
        }
        if genres.isEmpty, let detail = try? await model.loadCatalogTitleDetail(imdbId: imdbId, type: mediaType) {
            genres = detail.genres
            if year == nil { year = detail.year }
        }
        let loaded = await model.loadSimilarTitles(
            imdbId: imdbId,
            mediaType: mediaType,
            title: tile.title,
            genres: genres,
            year: year
        )
        if !Task.isCancelled {
            similarItems = loaded
            similarLoading = false
        }
    }

    private func provenanceSummary(for tile: LibraryTile, primary: MediaEntry?) -> String {
        let location: String = {
            if tile.isFullySaved { return "On device" }
            if tile.saved > 0 || tile.partial { return tile.stateLabel }
            if let src = primary?.source, !src.isEmpty {
                return model.sourceName(forKey: src)
            }
            return "On the network"
        }()
        let sizePart = tile.totalSize > 0 ? bytes(tile.totalSize) : nil
        return [location, sizePart].compactMap { $0 }.joined(separator: " · ")
    }

    private func provenanceRows(for tile: LibraryTile) -> [ProvenanceFactRow] {
        let primary = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
        let formatValue: String = {
            switch tile.kind {
            case .show:
                return plural(tile.items.count, "episode", "episodes")
            case .movie:
                return tile.items.count > 1 ? "Film · \(tile.items.count) versions" : "Film"
            case .clip:
                return "Video clip"
            case .album:
                return "Audio"
            }
        }()
        let availabilityValue = tile.isFullySaved ? "On device" : tile.stateLabel
        let sizeDetail = tile.totalSize > 0 ? bytes(tile.totalSize) : nil
        let originName = primary.map { model.sourceName(forKey: $0.source) } ?? "Your library"
        let accessDetail: String? = {
            guard let primary else { return nil }
            if primary.locked { return "Subscriber pass needed" }
            if primary.isPrivate { return "Subscribers only" }
            return "Public channel copy"
        }()
        return [
            ProvenanceFactRow(label: "Format", value: formatValue, detail: tile.year),
            ProvenanceFactRow(label: "Availability", value: availabilityValue, detail: sizeDetail),
            ProvenanceFactRow(label: "Origin", value: originName, detail: accessDetail)
        ]
    }

    @ViewBuilder
    private func header(_ tile: LibraryTile) -> some View {
        let primaryEntry = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
        let showQueue = tile.kind == .show ? model.showQueueItems(for: tile) : []
        let facts = [tile.year, tile.lineText, tile.stateLabel]
            .compactMap { $0 }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")

        let imdbId = resolvedIMDbID(for: tile)

        VStack(alignment: .leading, spacing: 10) {
            CinemaBackdropHero(
                eyebrow: tile.kind == .show ? "Series" : (tile.kind == .clip ? "Clip" : "Film"),
                title: tile.title,
                facts: facts,
                backdropURL: model.backdropURL(imdb: imdbId),
                posterURL: model.posterURL(imdb: imdbId),
                logoURL: model.logoURL(imdb: imdbId),
                fallbackHue: Double(watchTitleHue(tile.title)),
                progress: primaryEntry.flatMap { model.history[$0.key] }?.partial == true
                    ? primaryEntry.flatMap { model.history[$0.key]?.fraction }
                    : nil,
                height: 410
            ) {
                if let entry = primaryEntry {
                    let dl = model.downloads[entry.key]
                    Button {
                        if tile.kind == .show {
                            model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                        } else {
                            model.play(entry)
                        }
                    } label: {
                        let label: String = {
                            if tile.kind == .show {
                                let ep = entry.episode ?? ""
                                return model.history[entry.key]?.partial == true ? "Resume \(ep)" : "Play \(ep)"
                            }
                            return model.history[entry.key]?.partial == true ? "Resume" : "Play"
                        }()
                        Label(label, systemImage: "play.fill")
                    }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                    .disabled(entry.locked)
                    .accessibilityIdentifier("title.play.\(entry.key)")

                    if tile.kind == .show && showQueue.count > 1 {
                        Button {
                            model.startShowQueue(for: tile, shuffle: true)
                        } label: {
                            Label("Shuffle", systemImage: "shuffle")
                        }
                        .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                        .accessibilityIdentifier("title.shuffle.\(tile.key)")
                    }

                    if tile.kind == .movie || tile.kind == .show {
                        Button {
                            model.openSourcesForEntry(entry, tile: tile)
                        } label: {
                            Label("Sources", systemImage: "globe")
                        }
                        .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                        .accessibilityIdentifier("title.sources.\(tile.key)")
                    }

                    if !entry.locked {
                        Button { model.chooseCast(entry) } label: {
                            Label("TV", systemImage: "tv")
                        }
                        .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                        .accessibilityIdentifier("title.cast.\(entry.key)")
                    }

                    Menu {
                        if !entry.locked {
                            Button("Play Next", systemImage: "text.insert") {
                                model.enqueueVideo(queueItem(for: entry, in: tile), playNext: true)
                            }
                            Button("Add to Queue", systemImage: "text.append") {
                                model.enqueueVideo(queueItem(for: entry, in: tile), playNext: false)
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
                            Button("Free up cache", systemImage: "internaldrive", role: .destructive) {
                                Task { await model.clearCache(entry.key) }
                            }
                        }
                        if model.canDelete(entry) {
                            Button("Delete from channel", systemImage: "trash", role: .destructive) {
                                Task { await model.removeChannelEntry(entry.key) }
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .foregroundStyle(Color.white)
                            .frame(width: 40, height: 38)
                            .adaptiveGlass(in: RoundedRectangle(cornerRadius: PTRadius.control))
                    }
                    .accessibilityLabel("More")
                }
            }

            CalmProvenanceLine(
                summary: provenanceSummary(for: tile, primary: primaryEntry),
                accent: tile.isFullySaved ? PTColor.ok : PTColor.dim,
                identifier: "title.provenance"
            ) {
                showProvenanceSheet = true
            }
            .padding(.horizontal, 16)

            if let entry = primaryEntry, let dl = model.downloads[entry.key], entry.size > 0 {
                ProgressView(value: min(1, max(0.02, dl / entry.size)))
                    .tint(PTColor.brand)
                    .padding(.horizontal, 16)
            }
        }
    }

    private func queueItem(for entry: MediaEntry, in tile: LibraryTile) -> VideoQueueItem {
        let poster = model.posterURL(imdb: tile.imdb)?.absoluteString
        if tile.kind == .show, let ep = entry.episode {
            let displayTitle = "\(tile.title) · \(ep)"
            let sub = [entry.title != displayTitle ? entry.title : nil, whereLabel(for: entry)]
                .compactMap { $0 }
                .joined(separator: " · ")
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
        // Deduplicate multiple versions per episode in the main list
        let episodes = Dictionary(grouping: seasonItems, by: { $0.entry.mediaID })
            .values
            .compactMap { $0.sorted { $0.entry.size > $1.entry.size }.first }
            .sorted { ($0.episode ?? 0) < ($1.episode ?? 0) }

        HStack(spacing: 8) {
            if seasons.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(seasons, id: \.self) { season in
                            PTChipButton(
                                title: String(format: "Season %d", season),
                                selected: activeSeason == season,
                                identifier: "library.season.\(tile.key).S\(String(format: "%02d", season))"
                            ) {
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
                    if !blurUnwatchedSpoilers {
                        revealedEpisodeKeys.removeAll()
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: blurUnwatchedSpoilers ? "eye.slash.fill" : "eye.slash")
                        .font(.caption.weight(.semibold))
                    Text("Blur unwatched spoilers")
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                }
                .foregroundStyle(blurUnwatchedSpoilers ? PTColor.pearlInk : PTColor.dim)
                .padding(.horizontal, 11)
                .frame(height: 30)
                .background(blurUnwatchedSpoilers ? PTColor.pearl : PTColor.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(blurUnwatchedSpoilers ? PTColor.pearl : PTColor.line, lineWidth: 1))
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
                let isWatchedOrStarted = model.history[entry.key] != nil
                let isSpoilerBlurred = blurUnwatchedSpoilers && !isWatchedOrStarted && !revealedEpisodeKeys.contains(entry.key)
                fileRow(
                    entry: entry,
                    label: entry.episode.map { "\($0) · \(entry.title)" } ?? entry.title,
                    versions: versions,
                    tile: tile,
                    episodeStillURL: model.backdropURL(imdb: imdbId),
                    spoilerBlurred: isSpoilerBlurred
                )
                PTDivider()
            }
        }
    }

    @ViewBuilder
    private func versionsBody(_ tile: LibraryTile) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(tile.items.count > 1 ? "Versions" : "File")
                .font(.headline)
                .foregroundStyle(PTColor.ink)
            LazyVStack(spacing: 0) {
                ForEach(tile.items) { item in
                    fileRow(entry: item.entry, label: item.entry.title, versions: [], tile: tile)
                    PTDivider()
                }
            }
        }
    }

    private func fileRow(
        entry: MediaEntry,
        label: String,
        versions: [MediaEntry],
        tile: LibraryTile,
        episodeStillURL: URL? = nil,
        spoilerBlurred: Bool = false
    ) -> some View {
        let dl = model.downloads[entry.key]
        let progress = model.history[entry.key]
        let playAction = {
            if tile.kind == .show {
                model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
            } else {
                model.play(entry)
            }
        }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Button {
                    if spoilerBlurred {
                        withAnimation(.easeOut(duration: 0.2)) {
                            _ = revealedEpisodeKeys.insert(entry.key)
                        }
                    } else {
                        playAction()
                    }
                } label: {
                    HStack(spacing: 10) {
                        if tile.kind == .show, let stillURL = episodeStillURL {
                            ZStack {
                                AsyncImage(url: stillURL) { phase in
                                    if case .success(let img) = phase {
                                        img.resizable().scaledToFill()
                                    } else {
                                        PTColor.raised
                                    }
                                }
                                .blur(radius: spoilerBlurred ? 10 : 0)

                                if spoilerBlurred {
                                    Image(systemName: "eye.slash")
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(PTColor.pearl)
                                        .padding(6)
                                        .background(PTColor.bg.opacity(0.62), in: Circle())
                                }
                            }
                            .frame(width: 72, height: 42)
                            .opticalFrame(cornerRadius: 6)
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            if spoilerBlurred, let ep = entry.episode {
                                HStack(spacing: 6) {
                                    Text(ep)
                                        .font(.subheadline.weight(.semibold).monospacedDigit())
                                        .foregroundStyle(PTColor.ink)
                                    Text(entry.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                        .blur(radius: 6)
                                }
                                Text("Tap to reveal episode details")
                                    .font(.caption2)
                                    .foregroundStyle(PTColor.brandRing)
                            } else {
                                Text(label)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(PTColor.ink)
                                    .multilineTextAlignment(.leading)
                            }
                            if let dl {
                                let pct = entry.size > 0 ? Int(min(100, (dl * 100) / max(1, entry.size))) : 0
                                Text("Downloading \(entry.size > 0 ? "\(pct)%" : bytes(dl))")
                                    .font(.caption)
                                    .foregroundStyle(PTColor.brandRing)
                            } else {
                                let lock = entry.locked ? " · Subscriber pass needed" : (entry.isPrivate ? " · Subscribers only" : "")
                                Text("\(bytes(entry.size)) · \(whereLabel(for: entry))\(lock)")
                                    .font(.caption)
                                    .foregroundStyle(entry.locked ? PTColor.bad : PTColor.dim)
                            }
                            if let progress, progress.partial {
                                Text(progress.durationMs > 0 ? timeLeftText(seconds: progress.remainingSeconds) : "Resume at \(clock(progress.positionMs))")
                                    .font(.caption2)
                                    .foregroundStyle(PTColor.brandRing)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 10)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("library.entry.\(entry.key)")

                if tile.kind == .movie || tile.kind == .show {
                    IconButton(title: "Sources", icon: "globe", identifier: "library.sources.\(entry.key)") {
                        model.openSourcesForEntry(entry, tile: tile)
                    }
                    .foregroundStyle(PTColor.dim)
                }

                if !entry.locked {
                    IconButton(title: "Play on a TV", icon: "tv", identifier: "library.cast.\(entry.key)") {
                        model.chooseCast(entry)
                    }
                    .foregroundStyle(PTColor.dim)
                }

                Menu {
                    if tile.kind == .movie || tile.kind == .show {
                        Button("Choose source", systemImage: "globe") {
                            model.openSourcesForEntry(entry, tile: tile)
                        }
                    }
                    if !entry.locked {
                        Button("Play", systemImage: "play.fill", action: playAction)
                        Button("Play Next", systemImage: "text.insert") {
                            model.enqueueVideo(queueItem(for: entry, in: tile), playNext: true)
                        }
                        Button("Add to Queue", systemImage: "text.append") {
                            model.enqueueVideo(queueItem(for: entry, in: tile), playNext: false)
                        }
                        Button("Play on a TV", systemImage: "tv") { model.chooseCast(entry) }
                        if versions.count > 1 {
                            Menu("Versions") {
                                ForEach(versions) { v in
                                    Button("\(v.title) · \(bytes(v.size))") {
                                        if tile.kind == .show {
                                            model.startShowQueue(for: tile, startingAt: v, shuffle: false)
                                        } else {
                                            model.play(v)
                                        }
                                    }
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
                        Button("Free up cache", role: .destructive) { Task { await model.clearCache(entry.key) } }
                    }
                    if model.canDelete(entry) {
                        Button("Delete from channel", systemImage: "trash", role: .destructive) {
                            Task { await model.removeChannelEntry(entry.key) }
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .foregroundStyle(PTColor.dim)
                        .frame(width: 34, height: 44)
                }
                .accessibilityIdentifier("library.more.\(entry.key)")
            }

            if let dl, entry.size > 0 {
                ProgressView(value: min(1, max(0.02, dl / entry.size))).tint(PTColor.brand)
            } else if let progress, progress.partial, progress.durationMs > 0 {
                ProgressView(value: progress.fraction).tint(PTColor.brand)
            }
        }
        .contextMenu {
            if !entry.locked {
                Button("Play", systemImage: "play.fill", action: playAction)
                Button("Play Next", systemImage: "text.insert") {
                    model.enqueueVideo(queueItem(for: entry, in: tile), playNext: true)
                }
                Button("Add to Queue", systemImage: "text.append") {
                    model.enqueueVideo(queueItem(for: entry, in: tile), playNext: false)
                }
                Button("Play on a TV", systemImage: "tv") { model.chooseCast(entry) }
            }
        }
    }
}

// MARK: - Creator Channel Browser (YouTube / Rumble / Odysee / PeerTube)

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
                                PTChipButton(
                                    title: tab.capitalized,
                                    selected: activeTab == tab,
                                    identifier: "channel.tab.\(tab)"
                                ) {
                                    guard activeTab != tab else { return }
                                    activeTab = tab
                                    Task { await loadChannel(tab: tab, cursor: nil) }
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                    }
                }

                if loading && (page?.items.isEmpty ?? true) {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brandRing)
                        Text("Loading uploads…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 24)
                } else if let error, (page?.items.isEmpty ?? true) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(error)
                            .font(.subheadline)
                            .foregroundStyle(PTColor.bad)
                        Button("Retry") { Task { await loadChannel(tab: activeTab, cursor: nil) } }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(.horizontal, 16)
                } else if let items = page?.items {
                    LazyVStack(spacing: 0) {
                        ForEach(items) { item in
                            channelVideoRow(item)
                            PTDivider()
                        }
                    }
                    .padding(.horizontal, 16)

                    if page?.hasMore == true, let cursor = page?.nextCursor, !cursor.isEmpty {
                        Button {
                            Task { await loadChannel(tab: activeTab, cursor: cursor) }
                        } label: {
                            HStack {
                                Spacer()
                                if loadingMore { ProgressView().controlSize(.small) }
                                Text(loadingMore ? "Loading…" : "Load more")
                                Spacer()
                            }
                        }
                        .buttonStyle(PTQuietButtonStyle())
                        .disabled(loadingMore)
                        .padding(.horizontal, 16)
                    }
                }
            }
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle(displayName)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: channelURL) {
            await loadChannel(tab: activeTab, cursor: nil)
        }
    }

    private var channelHeader: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let banner = displayCreator?.banner, !banner.isEmpty, let url = model.discoverImageURL(banner) {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase {
                        img.resizable().scaledToFill()
                    } else {
                        PTColor.surface
                    }
                }
                .frame(height: 110)
                .frame(maxWidth: .infinity)
                .clipped()
            }

            HStack(spacing: 14) {
                Group {
                    if let av = displayCreator?.avatar, !av.isEmpty, let url = model.discoverImageURL(av) {
                        AsyncImage(url: url) { phase in
                            if case .success(let img) = phase {
                                img.resizable().scaledToFill()
                            } else {
                                avatarFallback
                            }
                        }
                    } else {
                        avatarFallback
                    }
                }
                .frame(width: 60, height: 60)
                .clipShape(Circle())
                .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                        Text(displayName)
                            .font(.title3.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        if displayCreator?.verified == true {
                            Image(systemName: "checkmark.seal.fill")
                                .font(.caption)
                                .foregroundStyle(PTColor.ok)
                        }
                    }
                    let meta = [
                        discoverSourceLabel(displayCreator?.source ?? source),
                        displayCreator?.handle.isEmpty == false ? displayCreator?.handle : nil,
                        displayCreator?.subscriberText.isEmpty == false ? displayCreator?.subscriberText : nil
                    ].compactMap { $0 }.joined(separator: " · ")
                    Text(meta)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)

                Button(isFollowed ? "Following" : "Follow") {
                    Task {
                        let targetURL = displayCreator?.url ?? channelURL
                        let targetID = displayCreator?.id ?? creatorId
                        if isFollowed {
                            await model.unfollowDiscoverCreator(id: targetID)
                            page?.creator?.followed = false
                        } else {
                            let ok = await model.followDiscoverCreator(url: targetURL, name: displayName)
                            if ok { page?.creator?.followed = true }
                        }
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(model.discoverFollowBusy)
                .accessibilityIdentifier("channel.follow")
            }
            .padding(.horizontal, 16)
            .padding(.top, displayCreator?.banner.isEmpty == false ? 0 : 12)
        }
    }

    private var avatarFallback: some View {
        ZStack {
            PTColor.raised
            Text(String(displayName.prefix(1)).uppercased())
                .font(.title3.weight(.bold))
                .foregroundStyle(PTColor.brandRing)
        }
    }

    private func channelVideoRow(_ item: DiscoverItem) -> some View {
        HStack(spacing: 12) {
            Button {
                Task { await model.playDiscoverItem(item) }
            } label: {
                HStack(spacing: 12) {
                    ZStack(alignment: .bottomTrailing) {
                        if let url = model.discoverImageURL(item.thumbnail) {
                            AsyncImage(url: url) { phase in
                                if case .success(let img) = phase {
                                    img.resizable().scaledToFill()
                                } else {
                                    PTColor.raised
                                }
                            }
                        } else {
                            PTColor.raised
                        }
                        if let dur = item.durationText {
                            Text(dur)
                                .font(.caption2.monospacedDigit().weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 4)
                                .padding(.vertical, 1)
                                .background(PTColor.bg.opacity(0.84), in: RoundedRectangle(cornerRadius: 4))
                                .padding(4)
                        }
                    }
                    .frame(width: 104, height: 58)
                    .clipShape(RoundedRectangle(cornerRadius: 8))

                    VStack(alignment: .leading, spacing: 3) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Text(item.inLibrary ? "In your library" : item.sourceBadge)
                            .font(.caption)
                            .foregroundStyle(item.inLibrary ? PTColor.ok : PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.externalPlayBusy)

            Menu {
                Button("Play now", systemImage: "play.fill") {
                    Task { await model.playDiscoverItem(item) }
                }
                Button("Save video", systemImage: "film") {
                    Task { await model.addDiscoverItem(item, audioOverride: false) }
                }
                Button("Save audio", systemImage: "music.note") {
                    Task { await model.addDiscoverItem(item, audioOverride: true) }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 34, height: 40)
            }
        }
    }

    private func loadChannel(tab: String, cursor: String?) async {
        if cursor == nil {
            loading = true
            error = nil
        } else {
            loadingMore = true
        }
        defer {
            loading = false
            loadingMore = false
        }
        do {
            let next = try await model.loadCreatorChannel(
                url: channelURL,
                source: source.isEmpty ? nil : source,
                creatorId: creatorId.isEmpty ? nil : creatorId,
                tab: tab,
                cursor: cursor
            )
            if cursor != nil, var existing = page {
                let seen = Set(existing.items.map(\.id))
                existing.items.append(contentsOf: next.items.filter { !seen.contains($0.id) })
                existing.nextCursor = next.nextCursor
                existing.hasMore = next.hasMore
                page = existing
            } else {
                page = next
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}
