import SwiftUI

private enum HomeScope: String, CaseIterable, Identifiable {
    case all = "All", music = "Music", liked = "Liked", watch = "Watch"
    var id: String { rawValue }
}

private struct HomeQuickTile: Identifiable {
    let id: String
    let title: String
    let subtitle: String
    let isLikedCollection: Bool
    let isPlaying: Bool
    let hue: Int
    let seed: UInt32
    let monogram: String
    let artUrl: String
    let action: () -> Void
}

private struct PorchChannelDrop: Identifiable {
    let id: String
    let channelName: String
    let summary: String
    let latestTitle: String
    let tile: LibraryTile
}

@MainActor
struct PTScopePillStrip<Scope: CaseIterable & Identifiable & Equatable & RawRepresentable>: View where Scope.RawValue == String {
    let selected: Scope
    let likedScope: Scope
    let likedCount: Int
    let spacing: CGFloat
    let itemHorizontalPadding: CGFloat
    let stripHorizontalPadding: CGFloat
    let fontSize: CGFloat?
    let heartSize: CGFloat
    let identifierFor: (Scope) -> String
    let onSelect: (Scope) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: spacing) {
                ForEach(Array(Scope.allCases)) { item in
                    let active = selected == item
                    let isLiked = item == likedScope
                    let label = (isLiked && likedCount > 0) ? "Liked · \(likedCount)" : item.rawValue
                    Button { onSelect(item) } label: {
                        HStack(spacing: spacing < 8 ? 4 : 5) {
                            if isLiked {
                                Image(systemName: (active || likedCount > 0) ? "heart.fill" : "heart")
                                    .font(.system(size: heartSize, weight: .semibold))
                                    .foregroundStyle(active ? PTColor.pearlInk : (likedCount > 0 ? PTColor.brandHover : PTColor.dim))
                            }
                            Text(label)
                                .font(fontSize.map { .system(size: $0, weight: active ? .semibold : .medium) } ?? .subheadline.weight(active ? .semibold : .medium))
                                .foregroundStyle(active ? PTColor.pearlInk : PTColor.ink.opacity(0.84))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, itemHorizontalPadding)
                        .frame(height: 32)
                        .background(active ? PTColor.pearl : PTColor.raised, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                    .accessibilityIdentifier(identifierFor(item))
                }
            }
            .padding(.horizontal, stripHorizontalPadding)
        }
    }
}

@MainActor
struct PTHorizontalRail<Content: View>: View {
    let title: String
    var actionTitle: String? = nil
    var actionIdentifier: String? = nil
    var horizontalPadding: CGFloat = 16
    var onAction: (() -> Void)? = nil
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(
                title: title,
                actionTitle: actionTitle,
                actionIdentifier: actionIdentifier,
                onAction: onAction
            )
            .padding(.horizontal, horizontalPadding)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14, content: content)
                    .padding(.horizontal, horizontalPadding)
            }
        }
    }
}

@MainActor
struct HomeScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @State private var scope: HomeScope = .all

    private var likedIds: Set<String> { model.likedSongIds }

    private var activeTrackId: String? {
        guard let cur = music.currentTrack else { return nil }
        return canonicalSongId(
            title: cur.title,
            artist: cur.artist,
            album: cur.albumTitle,
            entryKey: cur.entry.key,
            externalVideoId: cur.externalVideoId
        )
    }

    private var showMusic: Bool { scope == .all || scope == .music }
    private var showWatch: Bool { scope == .all || scope == .watch }

    private var quickPickItems: [QuickPickItem] {
        buildQuickPickItems(
            catalog: model.catalog,
            discoverTracks: model.listenDiscoverTracks,
            selectedMood: "Featured"
        )
    }

    private var quickGridTiles: [HomeQuickTile] {
        var tiles: [HomeQuickTile] = [
            HomeQuickTile(
                id: "quick.liked",
                title: "Liked Songs",
                subtitle: model.likedSongs.isEmpty ? "Favorites" : plural(model.likedSongs.count, "song", "songs"),
                isLikedCollection: true,
                isPlaying: false,
                hue: 258, seed: 0, monogram: "", artUrl: "",
                action: { onNavigate(.likedSongs) }
            )
        ]
        var seen = Set<String>()

        for song in model.recentSongs {
            if tiles.count >= 6 { break }
            let dedupe = !song.albumKey.isEmpty ? "alb:\(song.albumKey)" : "song:\(song.id)"
            guard seen.insert(dedupe).inserted else { continue }
            let playing = song.id == activeTrackId && music.isPlaying
            if !song.albumKey.isEmpty, let album = model.catalog.tile(forKey: song.albumKey) {
                tiles.append(HomeQuickTile(
                    id: "quick.recAlb.\(album.key)",
                    title: album.displayName,
                    subtitle: album.artist.isEmpty ? "Album" : album.artist,
                    isLikedCollection: false, isPlaying: playing,
                    hue: album.hue, seed: album.seed, monogram: album.monogramText, artUrl: song.artUrl,
                    action: { onNavigate(.album(album.key)) }
                ))
            } else {
                tiles.append(HomeQuickTile(
                    id: "quick.recSong.\(song.id)",
                    title: song.title,
                    subtitle: song.artist.isEmpty ? "Recent" : song.artist,
                    isLikedCollection: false, isPlaying: playing,
                    hue: song.hue, seed: song.seed, monogram: song.monogramText, artUrl: song.artUrl,
                    action: { model.playSavedSongs([song], startIndex: 0, sourceLabel: "Quick Access", shuffle: false) }
                ))
            }
        }

        for album in model.catalog.albums {
            if tiles.count >= 6 { break }
            guard seen.insert("alb:\(album.key)").inserted else { continue }
            let playing = music.currentTrack?.albumKey == album.key && music.isPlaying
            tiles.append(HomeQuickTile(
                id: "quick.alb.\(album.key)",
                title: album.displayName,
                subtitle: album.artist.isEmpty ? "Album" : album.artist,
                isLikedCollection: false, isPlaying: playing,
                hue: album.hue, seed: album.seed, monogram: album.monogramText, artUrl: "",
                action: { onNavigate(.album(album.key)) }
            ))
        }
        return tiles
    }

    private var porchDrops: [PorchChannelDrop] {
        var bySource: [String: [LibraryTile]] = [:]
        for tile in model.catalog.tiles {
            guard let sourceKey = tile.firstEntry?.source, !sourceKey.isEmpty else { continue }
            bySource[sourceKey, default: []].append(tile)
        }
        guard bySource.count >= 2 else { return [] }

        return bySource.compactMap { sourceKey, tiles -> PorchChannelDrop? in
            guard let lead = tiles.first else { return nil }
            let albumsCount = tiles.filter { $0.kind == .album }.count
            let filmsCount = tiles.filter { $0.kind == .movie || $0.kind == .show }.count
            let clipsCount = tiles.filter { $0.kind == .clip }.count
            var parts: [String] = []
            if albumsCount > 0 { parts.append(plural(albumsCount, "album", "albums")) }
            if filmsCount > 0 { parts.append(plural(filmsCount, "title", "titles")) }
            if clipsCount > 0 && parts.isEmpty { parts.append(plural(clipsCount, "clip", "clips")) }
            return PorchChannelDrop(
                id: sourceKey,
                channelName: model.sourceName(forKey: sourceKey),
                summary: parts.isEmpty ? plural(tiles.count, "item", "items") : parts.joined(separator: " · "),
                latestTitle: lead.displayName,
                tile: lead
            )
        }
        .sorted { $0.channelName.localizedCaseInsensitiveCompare($1.channelName) == .orderedAscending }
    }

    private var hasAnyContent: Bool {
        !model.catalog.tiles.isEmpty || !model.likedSongs.isEmpty || !model.recentSongs.isEmpty
            || music.currentTrack != nil || !model.listenDiscoverTracks.isEmpty || !model.recentWatches.isEmpty
            || !model.becauseYouWatchedShelves.isEmpty || !model.homeCatalogShelves.isEmpty
            || !model.catalogMovies.isEmpty || !model.catalogSeries.isEmpty
    }

    private var hasVideoSections: Bool {
        showWatch && (!model.recentWatches.isEmpty || !model.catalog.allVideos.isEmpty
            || !model.becauseYouWatchedShelves.isEmpty || !model.homeCatalogShelves.isEmpty
            || !model.catalogMovies.isEmpty || !model.catalogSeries.isEmpty)
    }

    private let quickGridColumns = [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)]

    var body: some View {
        Group {
            if scope == .liked {
                VStack(spacing: 0) {
                    homeScopeStrip
                        .padding(.top, 56)
                        .padding(.bottom, 8)
                    LikedSongsContent(
                        model: model,
                        music: music,
                        onNavigate: onNavigate,
                        isStandaloneScreen: false,
                        onExploreMusic: { scope = .music }
                    )
                }
            } else if !hasAnyContent && !model.catalogBusy && !model.listenDiscoverBusy {
                ScrollView {
                    VStack(alignment: .leading, spacing: 20) {
                        homeScopeStrip
                        emptyLibrary.padding(.horizontal, 16)
                    }
                    .padding(.top, 56)
                    .padding(.bottom, 120)
                }
            } else {
                mainLaunchpadScroll
            }
        }
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            async let shelves: Void = model.loadCatalogShelves(force: false)
            async let musicDiscover: Void = model.loadListenDiscover(force: false)
            _ = await (shelves, musicDiscover)
        }
        .refreshable {
            await model.refresh()
            async let shelves: Void = model.loadCatalogShelves(force: true)
            async let musicDiscover: Void = model.loadListenDiscover(force: true)
            _ = await (shelves, musicDiscover)
        }
    }

    private var mainLaunchpadScroll: some View {
        let continueVideos = showWatch ? model.continueVideos : []
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                homeScopeStrip

                if showMusic, let curTrack = music.currentTrack, music.pausedForVideo {
                    resumeMusicBanner(track: curTrack).padding(.horizontal, 16)
                }

                if showMusic && !quickGridTiles.isEmpty {
                    LazyVGrid(columns: quickGridColumns, spacing: 10) {
                        ForEach(quickGridTiles) { quickGridTileView($0) }
                    }
                    .padding(.horizontal, 16)
                }

                if let seat = continueVideos.first {
                    nightTableCinemaSeat(tile: seat.tile, entry: seat.entry, progress: seat.progress)
                        .padding(.horizontal, 16)
                }

                if !porchDrops.isEmpty { thePorchSection }

                if showMusic && !model.recentSongs.isEmpty {
                    ListenAgainShelf(
                        title: "Listen Again",
                        songs: model.recentSongs,
                        likedIds: likedIds,
                        activeTrackId: activeTrackId,
                        model: model,
                        actionTitle: model.likedSongs.isEmpty ? nil : "Liked (\(model.likedSongs.count))",
                        onAction: model.likedSongs.isEmpty ? nil : { onNavigate(.likedSongs) },
                        onPlayIndex: { idx in
                            model.playSavedSongs(Array(model.recentSongs.prefix(12)), startIndex: idx, sourceLabel: "Listen Again", shuffle: false)
                        }
                    )
                }

                if showMusic && (!quickPickItems.isEmpty || (!model.settings.privateRouting && model.listenDiscoverBusy)) {
                    QuickPicksSection(
                        title: "Quick Picks",
                        items: quickPickItems,
                        activeTrackId: activeTrackId,
                        likedIds: likedIds,
                        loading: model.listenDiscoverBusy,
                        showMoodPills: false,
                        selectedMood: "Featured",
                        privateRouting: model.settings.privateRouting,
                        model: model,
                        actionTitle: "Listen",
                        onAction: { model.room = .listen },
                        onSelectMood: { _ in },
                        onPlayIndex: { idx in
                            model.playSavedSongs(quickPickItems.map(\.record), startIndex: idx, sourceLabel: "Quick Picks", shuffle: false)
                        },
                        onPlayAll: {
                            model.playSavedSongs(quickPickItems.map(\.record), startIndex: 0, sourceLabel: "Quick Picks", shuffle: false)
                        },
                        onToggleLike: { model.toggleLike(record: $0) }
                    )
                }

                if showMusic && !model.catalog.artists.isEmpty {
                    ArtistsShelf(
                        title: "Artists",
                        artists: model.catalog.artists,
                        actionTitle: "See all",
                        onAction: { model.room = .listen },
                        onOpenArtist: { onNavigate(.artist($0)) }
                    )
                }

                if showMusic && !model.catalog.albums.isEmpty {
                    PTHorizontalRail(title: "Albums", actionTitle: "See all", actionIdentifier: "home.allAlbums", onAction: { model.room = .listen }) {
                        ForEach(model.catalog.albums.prefix(12)) { album in
                            AlbumTileCard(album: album, model: model, music: music, width: 138, onNavigate: onNavigate)
                        }
                    }
                }

                if showMusic && hasVideoSections { PTDivider().padding(.horizontal, 16) }

                if continueVideos.count > 1 {
                    additionalContinueWatchingRail(continueVideos.dropFirst().prefix(8))
                }

                if showWatch && (continueVideos.isEmpty || scope == .watch) {
                    if let spotlight = spotlightLibraryVideo {
                        compactCinemaSpotlight(tile: spotlight).padding(.horizontal, 16)
                    } else if let discoverSpot = model.catalogMovies.first ?? model.catalogSeries.first {
                        compactDiscoverSpotlight(item: discoverSpot).padding(.horizontal, 16)
                    }
                }

                if showWatch && !model.recentWatches.isEmpty {
                    RecentWatchesRailView(items: model.recentWatches, model: model, horizontalPadding: 16, onNavigate: onNavigate)
                }

                if showWatch && !model.catalog.moviesAndSeries.isEmpty {
                    PTHorizontalRail(title: "Movies & TV", actionTitle: "See all", actionIdentifier: "home.allVideo", onAction: { model.room = .watch }) {
                        ForEach(model.catalog.moviesAndSeries.prefix(14)) { tile in
                            VideoPosterCard(tile: tile, model: model, width: 128, onNavigate: onNavigate)
                        }
                    }
                } else if showWatch && !model.catalog.clips.isEmpty {
                    PTHorizontalRail(title: "Videos", actionTitle: "See all", actionIdentifier: "home.allClips", onAction: { model.room = .watch }) {
                        ForEach(model.catalog.clips.prefix(12)) { tile in
                            ClipWideCard(tile: tile, model: model, width: 224, onNavigate: onNavigate)
                        }
                    }
                }

                if showWatch && !model.settings.privateRouting {
                    ForEach(model.becauseYouWatchedShelves) { shelf in
                        CatalogShelfRowView(
                            shelf: shelf, model: model, horizontalPadding: 16, posterWidth: 126,
                            onLoadMore: { model.loadMoreBecauseYouWatchedShelf(shelf.id) },
                            onNavigate: onNavigate
                        )
                    }
                    if !model.homeCatalogShelves.isEmpty {
                        ForEach(model.homeCatalogShelves) { shelf in
                            CatalogShelfRowView(
                                shelf: shelf, model: model, horizontalPadding: 16, posterWidth: 126,
                                onLoadMore: { model.loadMoreHomeCatalogShelf(shelf.id) },
                                onNavigate: onNavigate
                            )
                        }
                    } else {
                        if !model.catalogMovies.isEmpty { discoverCatalogRail(title: "Trending Movies", items: model.catalogMovies) }
                        if !model.catalogSeries.isEmpty { discoverCatalogRail(title: "Popular TV Shows", items: model.catalogSeries) }
                    }
                }
            }
            .padding(.top, 56)
            .padding(.bottom, 120)
        }
    }

    private var homeScopeStrip: some View {
        PTScopePillStrip(
            selected: scope,
            likedScope: .liked,
            likedCount: model.likedSongs.count,
            spacing: 8,
            itemHorizontalPadding: 14,
            stripHorizontalPadding: 16,
            fontSize: nil,
            heartSize: 11.5,
            identifierFor: { "home.scope.\($0.rawValue.lowercased())" },
            onSelect: { scope = $0 }
        )
    }

    private func resumeMusicBanner(track: TrackRow) -> some View {
        let remaining = max(0, music.order.count - music.index - 1)
        let sub = [track.displayArtist, remaining > 0 ? "\(remaining) left in queue" : track.albumTitle]
            .filter { !$0.isEmpty }.joined(separator: " · ")

        return VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button { model.showMusicPlayer = true } label: {
                    HStack(spacing: 12) {
                        SongArtworkThumbnail(
                            hue: track.hue, seed: track.seed, monogram: track.monogramText,
                            artURL: model.discoverImageURL(track.artURL), cornerRadius: 8
                        )
                        .frame(width: 52, height: 52)
                        VStack(alignment: .leading, spacing: 2) {
                            Text("PAUSED FOR A VIDEO")
                                .font(.system(size: 10, weight: .semibold)).tracking(1.1).foregroundStyle(PTColor.warn)
                            Text(track.title)
                                .font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                            Text(sub).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                LikeSongButton(liked: model.isLiked(track: track), touchSize: 40, iconSize: 18) {
                    _ = model.toggleLike(track: track)
                }

                Button { music.togglePlayPause() } label: {
                    Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                        .font(.subheadline.weight(.bold)).foregroundStyle(PTColor.pearlInk)
                        .frame(width: 38, height: 38).background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(music.isPlaying ? "Pause" : "Resume")
            }
            .padding(10)

            if music.progressFraction > 0 {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Rectangle().fill(PTColor.divider)
                        Rectangle().fill(PTColor.pearl).frame(width: geo.size.width * music.progressFraction)
                    }
                }
                .frame(height: 2)
            }
        }
        .ptCard()
        .accessibilityIdentifier("home.continue.music")
    }

    private func quickGridTileView(_ tile: HomeQuickTile) -> some View {
        Button(action: tile.action) {
            HStack(spacing: 10) {
                if tile.isLikedCollection {
                    LikedSongsEmblem(size: 54, cornerRadius: 8, iconSize: 21)
                } else {
                    SongArtworkThumbnail(
                        hue: tile.hue, seed: tile.seed, monogram: tile.monogram,
                        artURL: model.discoverImageURL(tile.artUrl), cornerRadius: 8, isActive: tile.isPlaying
                    )
                    .frame(width: 54, height: 54)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(tile.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tile.isPlaying ? PTColor.brandHover : PTColor.ink)
                        .lineLimit(2).multilineTextAlignment(.leading)
                    Text(tile.subtitle).font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                }
                Spacer(minLength: 2)
            }
            .padding(.trailing, 8)
            .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
            .ptCard(fill: PTColor.raised, cornerRadius: 10)
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(tile.isPlaying ? PTColor.brand.opacity(0.45) : Color.clear, lineWidth: PTStroke.hairline)
            )
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(tile.id)
    }

    private func cinemaSpotlightCard<Actions: View>(
        eyebrow: String,
        title: String,
        subtitle: String,
        monospacedSubtitle: Bool = false,
        backdropURL: URL?,
        progressFraction: Double? = nil,
        @ViewBuilder actions: () -> Actions
    ) -> some View {
        let fallbackHue = Double(CatalogText.sleeveHash(title) % 360)
        return ZStack(alignment: .bottomLeading) {
            ZStack {
                PTHeroBackground(hue: fallbackHue, showOrb: false)
                if let url = backdropURL {
                    AsyncImage(url: url) { phase in
                        if case .success(let image) = phase { image.resizable().scaledToFill() }
                    }
                }
            }
            .frame(height: 196)
            .clipped()

            CinemaHeroScrim().frame(height: 160)

            VStack(alignment: .leading, spacing: 8) {
                Text(eyebrow)
                    .font(.system(size: 10, weight: .bold)).tracking(1.3).foregroundStyle(PTColor.pearl.opacity(0.82))
                Text(title).font(.title3.weight(.bold)).foregroundStyle(PTColor.ink).lineLimit(1)
                Text(subtitle)
                    .font(monospacedSubtitle ? .caption.monospacedDigit() : .caption)
                    .foregroundStyle(PTColor.ink.opacity(monospacedSubtitle ? 0.82 : 0.80))
                    .lineLimit(1)
                HStack(spacing: 10, content: actions).padding(.top, 2)
            }
            .padding(16)
            .padding(.bottom, progressFraction == nil ? 0 : 4)

            if let fraction = progressFraction {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Rectangle().fill(Color.white.opacity(0.18))
                        Rectangle().fill(PTColor.pearl).frame(width: geo.size.width * max(0.02, min(1, fraction)))
                    }
                    .frame(height: 2)
                    .frame(maxHeight: .infinity, alignment: .bottom)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 196)
        .opticalFrame(cornerRadius: 16)
    }

    private func nightTableCinemaSeat(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress) -> some View {
        let epPrefix = entry.episode.map { "\($0) · " } ?? ""
        let remaining = progress.durationMs > 0
            ? timeLeftText(seconds: progress.remainingSeconds)
            : "Resume at \(clock(progress.positionMs))"
        return cinemaSpotlightCard(
            eyebrow: "THE NIGHT TABLE · CONTINUE WATCHING",
            title: tile.title,
            subtitle: epPrefix + remaining,
            monospacedSubtitle: true,
            backdropURL: model.backdropURL(imdb: tile.imdb) ?? model.posterURL(imdb: tile.imdb),
            progressFraction: progress.fraction
        ) {
            Button { model.playTile(tile, entry: entry) } label: { Label("Resume", systemImage: "play.fill") }
                .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                .accessibilityIdentifier("home.nightTable.resume")
            Button { onNavigate(.title(tile.key)) } label: { Label("Details", systemImage: "info.circle") }
                .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                .accessibilityIdentifier("home.nightTable.details")
        }
        .accessibilityIdentifier("library.continue.\(entry.key)")
    }

    private var thePorchSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "From People You Follow").padding(.horizontal, 16)
            VStack(spacing: 0) {
                ForEach(Array(porchDrops.enumerated()), id: \.element.id) { idx, drop in
                    Button {
                        onNavigate(drop.tile.kind == .album ? .album(drop.tile.key) : .title(drop.tile.key))
                    } label: {
                        HStack(spacing: 14) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(drop.channelName).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                Text(drop.summary).font(.caption.monospacedDigit()).foregroundStyle(PTColor.brandRing).lineLimit(1)
                                Text(drop.latestTitle).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            porchOpticalArtworkSlot(for: drop.tile)
                        }
                        .padding(.horizontal, 16).padding(.vertical, 10).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("home.porch.\(drop.id)")

                    if idx < porchDrops.count - 1 { PTDivider().padding(.horizontal, 16) }
                }
            }
        }
    }

    private func porchOpticalArtworkSlot(for tile: LibraryTile) -> some View {
        ZStack {
            switch tile.kind {
            case .album:
                SleeveView(hue: tile.hue, seed: tile.seed, monogram: tile.monogramText, cornerRadius: 8)
                    .frame(width: 78, height: 78)
            case .movie, .show:
                PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb), cornerRadius: 7)
                    .frame(width: 56, height: 84)
            case .clip:
                WideArtView(title: tile.title, kind: tile.kind, backdropURL: nil, posterURL: nil, cornerRadius: 7)
                    .frame(width: 96, height: 54)
            }
        }
        .frame(width: 96, height: 84, alignment: .trailing)
    }

    private func additionalContinueWatchingRail(
        _ items: ArraySlice<(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)>
    ) -> some View {
        PTHorizontalRail(title: "Continue Watching") {
            ForEach(items, id: \.entry.key) { item in
                Button { model.playTile(item.tile, entry: item.entry) } label: {
                    VStack(alignment: .leading, spacing: 7) {
                        WideArtView(
                            title: item.tile.title, kind: item.tile.kind,
                            backdropURL: model.backdropURL(imdb: item.tile.imdb),
                            posterURL: model.posterURL(imdb: item.tile.imdb),
                            progress: item.progress.fraction
                        )
                        .frame(width: 232)
                        Text(item.entry.episode.map { "\(item.tile.title) · \($0)" } ?? item.tile.title)
                            .font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                        Text(item.progress.durationMs > 0 ? timeLeftText(seconds: item.progress.remainingSeconds) : "Resume at \(clock(item.progress.positionMs))")
                            .font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim)
                    }
                    .frame(width: 232, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("library.continue.\(item.entry.key)")
            }
        }
    }

    private var spotlightLibraryVideo: LibraryTile? {
        model.catalog.moviesAndSeries.first(where: { !($0.imdb ?? "").isEmpty })
            ?? model.catalog.moviesAndSeries.first
            ?? model.catalog.clips.first
    }

    private func compactCinemaSpotlight(tile: LibraryTile) -> some View {
        let entry = model.primaryEntry(for: tile)
        return cinemaSpotlightCard(
            eyebrow: tile.kind == .show ? "SERIES IN LIBRARY" : (tile.kind == .clip ? "CLIP" : "FILM IN LIBRARY"),
            title: tile.title,
            subtitle: tile.lineText,
            backdropURL: model.backdropURL(imdb: tile.imdb) ?? model.posterURL(imdb: tile.imdb)
        ) {
            if let entry, !entry.locked {
                Button { model.playTile(tile, entry: entry) } label: { Label("Play", systemImage: "play.fill") }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.hero.watch.continue")
            }
            Button { onNavigate(.title(tile.key)) } label: { Label("Details", systemImage: "info.circle") }
                .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                .accessibilityIdentifier("home.hero.watch.details")
        }
    }

    private func compactDiscoverSpotlight(item: CatalogItem) -> some View {
        cinemaSpotlightCard(
            eyebrow: item.isSeries ? "TRENDING SERIES" : "FEATURED FILM",
            title: item.title,
            subtitle: item.subtitleText.isEmpty ? "Ready to stream" : item.subtitleText,
            backdropURL: model.backdropURL(imdb: item.imdbId) ?? model.discoverImageURL(item.backdrop) ?? model.discoverImageURL(item.poster)
        ) {
            Button {
                if item.isSeries {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                } else {
                    Task { await model.playAnyTitle(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) }
                }
            } label: {
                Label(item.isSeries ? "Episodes" : "Play", systemImage: item.isSeries ? "tv" : "play.fill")
            }
            .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
            .accessibilityIdentifier("home.hero.discover.play")

            Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: { Label("Details", systemImage: "info.circle") }
                .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                .accessibilityIdentifier("home.hero.discover.details")
        }
    }

    private func discoverCatalogRail(title: String, items: [CatalogItem]) -> some View {
        PTHorizontalRail(title: title, actionTitle: "Browse all", onAction: { model.room = .watch }) {
            ForEach(items.prefix(16)) { item in
                Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: {
                    VStack(alignment: .leading, spacing: 6) {
                        PosterView(
                            title: item.title,
                            year: item.year.map(String.init),
                            kind: item.isSeries ? .show : .movie,
                            url: model.discoverImageURL(item.poster),
                            cornerRadius: 10
                        )
                        .frame(width: 126)
                        Text(item.title).font(.caption.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                        if !item.subtitleText.isEmpty {
                            Text(item.subtitleText).font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                        }
                    }
                    .frame(width: 126, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("home.discover.\(item.imdbId)")
            }
        }
    }

    private var emptyLibrary: some View {
        VStack(alignment: .leading, spacing: 14) {
            if model.busy { PTInlineLoadingRow(text: "Connecting to your channels…") }
            Text("Nothing in your library yet.").font(.title2.weight(.bold)).foregroundStyle(PTColor.ink)
            Text(model.settings.hasSources
                 ? "Your followed channels share their catalog once peers connect. You can also search other relays."
                 : "Explore Watch, Listen, or Find, or paste a link to add to your library.")
                .font(.subheadline).foregroundStyle(PTColor.dim)
            PTWrapLayout(spacing: 10, rowSpacing: 10) {
                Button { model.openSearch() } label: { Label("Find media", systemImage: "magnifyingglass") }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: false))
                    .accessibilityIdentifier("home.searchRelays")
                Button("Add to library") { model.showAdd = true }
                    .buttonStyle(PTQuietButtonStyle())
                    .accessibilityIdentifier("library.addSource")
            }
            .padding(.top, 6)
        }
        .padding(.vertical, 32)
    }
}
