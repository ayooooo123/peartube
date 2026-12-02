import SwiftUI

private enum HomeScope: String, CaseIterable, Identifiable {
    case all = "All"
    case music = "Music"
    case liked = "Liked"
    case watch = "Watch"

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
        var tiles: [HomeQuickTile] = []
        var seen = Set<String>()

        // Slot 1: Liked Songs pinned first
        tiles.append(
            HomeQuickTile(
                id: "quick.liked",
                title: "Liked Songs",
                subtitle: model.likedSongs.isEmpty ? "Favorites" : plural(model.likedSongs.count, "song", "songs"),
                isLikedCollection: true,
                isPlaying: false,
                hue: 258,
                seed: 0,
                monogram: "",
                artUrl: "",
                action: { onNavigate(.likedSongs) }
            )
        )

        // Recent songs / albums next
        for song in model.recentSongs {
            if tiles.count >= 6 { break }
            let dedupe = !song.albumKey.isEmpty ? "alb:\(song.albumKey)" : "song:\(song.id)"
            guard seen.insert(dedupe).inserted else { continue }
            let playing = song.id == activeTrackId && music.isPlaying
            if !song.albumKey.isEmpty, let album = model.catalog.tile(forKey: song.albumKey) {
                tiles.append(
                    HomeQuickTile(
                        id: "quick.recAlb.\(album.key)",
                        title: album.displayName,
                        subtitle: album.artist.isEmpty ? "Album" : album.artist,
                        isLikedCollection: false,
                        isPlaying: playing,
                        hue: album.hue,
                        seed: album.seed,
                        monogram: album.monogramText,
                        artUrl: song.artUrl,
                        action: { onNavigate(.album(album.key)) }
                    )
                )
            } else {
                tiles.append(
                    HomeQuickTile(
                        id: "quick.recSong.\(song.id)",
                        title: song.title,
                        subtitle: song.artist.isEmpty ? "Recent" : song.artist,
                        isLikedCollection: false,
                        isPlaying: playing,
                        hue: song.hue,
                        seed: song.seed,
                        monogram: song.monogramText,
                        artUrl: song.artUrl,
                        action: {
                            model.playSavedSongs([song], startIndex: 0, sourceLabel: "Quick Access", shuffle: false)
                        }
                    )
                )
            }
        }

        // Fill remaining slots with library albums
        for album in model.catalog.albums {
            if tiles.count >= 6 { break }
            guard seen.insert("alb:\(album.key)").inserted else { continue }
            let playing = music.currentTrack?.albumKey == album.key && music.isPlaying
            tiles.append(
                HomeQuickTile(
                    id: "quick.alb.\(album.key)",
                    title: album.displayName,
                    subtitle: album.artist.isEmpty ? "Album" : album.artist,
                    isLikedCollection: false,
                    isPlaying: playing,
                    hue: album.hue,
                    seed: album.seed,
                    monogram: album.monogramText,
                    artUrl: "",
                    action: { onNavigate(.album(album.key)) }
                )
            )
        }

        return tiles
    }

    /// Wave 2 #4: The Porch — exactly one equal slot per followed channel with media in the catalog.
    /// Zero background per-file probes; painted strictly from local synced metadata.
    private var porchDrops: [PorchChannelDrop] {
        var bySource: [String: [LibraryTile]] = [:]
        for tile in model.catalog.tiles {
            let sourceKey = tile.firstEntry?.source ?? ""
            guard !sourceKey.isEmpty else { continue }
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
        !model.catalog.tiles.isEmpty
            || !model.likedSongs.isEmpty
            || !model.recentSongs.isEmpty
            || music.currentTrack != nil
            || !model.listenDiscoverTracks.isEmpty
            || !model.recentWatches.isEmpty
            || !model.becauseYouWatchedShelves.isEmpty
            || !model.homeCatalogShelves.isEmpty
            || !model.catalogMovies.isEmpty
            || !model.catalogSeries.isEmpty
    }

    private var hasVideoSections: Bool {
        showWatch && (
            !model.continueVideos.isEmpty
                || !model.recentWatches.isEmpty
                || !model.catalog.allVideos.isEmpty
                || !model.becauseYouWatchedShelves.isEmpty
                || !model.homeCatalogShelves.isEmpty
                || !model.catalogMovies.isEmpty
                || !model.catalogSeries.isEmpty
        )
    }

    private let quickGridColumns = [
        GridItem(.flexible(), spacing: 10),
        GridItem(.flexible(), spacing: 10)
    ]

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
                        emptyLibrary
                            .padding(.horizontal, 16)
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
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                // Band 1: Crisp All · Music · Liked · Watch scope pills
                homeScopeStrip

                // Band 2: Resume Music banner only when paused for video (never duplicates active dock)
                if showMusic, let curTrack = music.currentTrack, music.pausedForVideo {
                    resumeMusicBanner(track: curTrack)
                        .padding(.horizontal, 16)
                }

                // Band 3: 2-Column Quick Access Grid (Liked Songs pinned first + recent/albums)
                if showMusic && !quickGridTiles.isEmpty {
                    LazyVGrid(columns: quickGridColumns, spacing: 10) {
                        ForEach(quickGridTiles) { tile in
                            quickGridTileView(tile)
                        }
                    }
                    .padding(.horizontal, 16)
                }

                // Band 4: Wave 2 #3 — The Night Table (calm Cinema Seat; collapses cleanly when empty)
                if showWatch, let seat = model.continueVideos.first {
                    nightTableCinemaSeat(tile: seat.tile, entry: seat.entry, progress: seat.progress)
                        .padding(.horizontal, 16)
                }

                // Band 5: Wave 2 #4 — The Porch (From People You Follow — 1 equal slot per followed channel)
                if !porchDrops.isEmpty {
                    thePorchSection
                }

                // Band 6: Listen Again (from real listening history)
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
                            model.playSavedSongs(
                                Array(model.recentSongs.prefix(12)),
                                startIndex: idx,
                                sourceLabel: "Listen Again",
                                shuffle: false
                            )
                        }
                    )
                }

                // Band 7: Compact Quick Picks with Listen CTA (NO duplicate mood pills on Home)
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
                            model.playSavedSongs(
                                quickPickItems.map(\.record),
                                startIndex: idx,
                                sourceLabel: "Quick Picks",
                                shuffle: false
                            )
                        },
                        onPlayAll: {
                            model.playSavedSongs(
                                quickPickItems.map(\.record),
                                startIndex: 0,
                                sourceLabel: "Quick Picks",
                                shuffle: false
                            )
                        },
                        onToggleLike: { model.toggleLike(record: $0) }
                    )
                }

                // Band 8: Circular Artists Shelf
                if showMusic && !model.catalog.artists.isEmpty {
                    ArtistsShelf(
                        title: "Artists",
                        artists: model.catalog.artists,
                        actionTitle: "See all",
                        onAction: { model.room = .listen },
                        onOpenArtist: { onNavigate(.artist($0)) }
                    )
                }

                // Band 9: Library Albums Rail
                if showMusic && !model.catalog.albums.isEmpty {
                    albumsRail
                }

                // Clean 1px modality hairline crossing from Music to Cinema
                if showMusic && hasVideoSections {
                    PTDivider()
                        .padding(.horizontal, 16)
                }

                // Additional Continue Watching items (beyond The Night Table's primary Cinema Seat)
                if showWatch && model.continueVideos.count > 1 {
                    additionalContinueWatchingRail
                }

                // Compact Cinema Spotlight when Night Table is empty or user is in Watch scope
                if showWatch && (model.continueVideos.isEmpty || scope == .watch) {
                    if let spotlight = spotlightLibraryVideo {
                        compactCinemaSpotlight(tile: spotlight)
                            .padding(.horizontal, 16)
                    } else if let discoverSpot = model.catalogMovies.first ?? model.catalogSeries.first {
                        compactDiscoverSpotlight(item: discoverSpot)
                            .padding(.horizontal, 16)
                    }
                }

                // Recently Watched rail (catalog, library, and external videos)
                if showWatch && !model.recentWatches.isEmpty {
                    RecentWatchesRailView(
                        items: model.recentWatches,
                        model: model,
                        horizontalPadding: 16,
                        onNavigate: onNavigate
                    )
                }

                // Library Movies & TV (2:3 optical posters) or Clips
                if showWatch && !model.catalog.moviesAndSeries.isEmpty {
                    moviesAndSeriesRail
                } else if showWatch && !model.catalog.clips.isEmpty {
                    clipsRail
                }

                // Personalized "Because you watched" + 20 curated zero-duplicate cinema shelves
                if showWatch && !model.settings.privateRouting {
                    ForEach(model.becauseYouWatchedShelves) { shelf in
                        CatalogShelfRowView(
                            shelf: shelf,
                            model: model,
                            horizontalPadding: 16,
                            posterWidth: 126,
                            onLoadMore: { model.loadMoreBecauseYouWatchedShelf(shelf.id) },
                            onNavigate: onNavigate
                        )
                    }

                    if !model.homeCatalogShelves.isEmpty {
                        ForEach(model.homeCatalogShelves) { shelf in
                            CatalogShelfRowView(
                                shelf: shelf,
                                model: model,
                                horizontalPadding: 16,
                                posterWidth: 126,
                                onLoadMore: { model.loadMoreHomeCatalogShelf(shelf.id) },
                                onNavigate: onNavigate
                            )
                        }
                    } else {
                        if !model.catalogMovies.isEmpty {
                            discoverCatalogRail(title: "Trending Movies", items: model.catalogMovies)
                        }
                        if !model.catalogSeries.isEmpty {
                            discoverCatalogRail(title: "Popular TV Shows", items: model.catalogSeries)
                        }
                    }
                }
            }
            .padding(.top, 56)
            .padding(.bottom, 120)
        }
    }

    // MARK: - Band 1: Home Scope Strip

    private var homeScopeStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(HomeScope.allCases) { item in
                    let active = scope == item
                    let likedCount = model.likedSongs.count
                    let label = (item == .liked && likedCount > 0) ? "Liked · \(likedCount)" : item.rawValue
                    Button {
                        scope = item
                    } label: {
                        HStack(spacing: 5) {
                            if item == .liked {
                                Image(systemName: (active || likedCount > 0) ? "heart.fill" : "heart")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(active ? PTColor.pearlInk : (likedCount > 0 ? PTColor.brandHover : PTColor.dim))
                            }
                            Text(label)
                                .font(.subheadline.weight(active ? .semibold : .medium))
                                .foregroundStyle(active ? PTColor.pearlInk : PTColor.ink.opacity(0.84))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 14)
                        .frame(height: 32)
                        .background(active ? PTColor.pearl : Color.clear, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? PTColor.pearl : PTColor.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                    .accessibilityIdentifier("home.scope.\(item.rawValue.lowercased())")
                }
            }
            .padding(.horizontal, 16)
        }
    }

    // MARK: - Band 2: Paused-for-Video Resume Banner

    private func resumeMusicBanner(track: TrackRow) -> some View {
        let remaining = max(0, music.order.count - music.index - 1)
        let sub = [
            track.displayArtist,
            remaining > 0 ? "\(remaining) left in queue" : track.albumTitle
        ].filter { !$0.isEmpty }.joined(separator: " · ")

        return VStack(spacing: 0) {
            HStack(spacing: 12) {
                Button { model.showMusicPlayer = true } label: {
                    HStack(spacing: 12) {
                        SongArtworkThumbnail(
                            hue: track.hue,
                            seed: track.seed,
                            monogram: track.monogramText,
                            artURL: model.discoverImageURL(track.artURL),
                            cornerRadius: 8
                        )
                        .frame(width: 52, height: 52)

                        VStack(alignment: .leading, spacing: 2) {
                            Text("PAUSED FOR A VIDEO")
                                .font(.system(size: 10, weight: .semibold))
                                .tracking(1.1)
                                .foregroundStyle(PTColor.warn)
                            Text(track.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            Text(sub)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                LikeSongButton(
                    liked: model.isLiked(track: track),
                    touchSize: 40,
                    iconSize: 18,
                    onToggle: { _ = model.toggleLike(track: track) }
                )

                Button { music.togglePlayPause() } label: {
                    Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 38, height: 38)
                        .background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(music.isPlaying ? "Pause" : "Resume")
            }
            .padding(10)

            if music.progressFraction > 0 {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Rectangle().fill(PTColor.line.opacity(0.6))
                        Rectangle()
                            .fill(PTColor.pearl)
                            .frame(width: geo.size.width * music.progressFraction)
                    }
                }
                .frame(height: 2)
            }
        }
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous).strokeBorder(PTColor.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .accessibilityIdentifier("home.continue.music")
    }

    // MARK: - Band 3: 2-Column Quick Access Tile

    private func quickGridTileView(_ tile: HomeQuickTile) -> some View {
        Button(action: tile.action) {
            HStack(spacing: 10) {
                if tile.isLikedCollection {
                    LikedSongsEmblem(size: 54, cornerRadius: 8, iconSize: 21)
                } else {
                    SongArtworkThumbnail(
                        hue: tile.hue,
                        seed: tile.seed,
                        monogram: tile.monogram,
                        artURL: model.discoverImageURL(tile.artUrl),
                        cornerRadius: 8,
                        isActive: tile.isPlaying
                    )
                    .frame(width: 54, height: 54)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(tile.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tile.isPlaying ? PTColor.brandHover : PTColor.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Text(tile.subtitle)
                        .font(.caption2)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 2)
            }
            .padding(.trailing, 8)
            .frame(maxWidth: .infinity, minHeight: 54, alignment: .leading)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(tile.isPlaying ? PTColor.brand.opacity(0.45) : PTColor.line.opacity(0.8), lineWidth: 0.75)
            )
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(tile.id)
    }

    // MARK: - Band 4: Wave 2 #3 — The Night Table (Calm Cinema Seat)

    private func nightTableCinemaSeat(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress) -> some View {
        let epPrefix = entry.episode.map { "\($0) · " } ?? ""
        let remaining = progress.durationMs > 0
            ? timeLeftText(seconds: progress.remainingSeconds)
            : "Resume at \(clock(progress.positionMs))"
        let fallbackHue = Double(CatalogText.sleeveHash(tile.title) % 360)

        return ZStack(alignment: .bottomLeading) {
            // Backdrop melted cleanly via cubic scrim
            ZStack {
                PTHeroBackground(hue: fallbackHue, showOrb: false)
                if let url = model.backdropURL(imdb: tile.imdb) ?? model.posterURL(imdb: tile.imdb) {
                    AsyncImage(url: url) { phase in
                        if case .success(let image) = phase {
                            image.resizable().scaledToFill()
                        }
                    }
                }
            }
            .frame(height: 196)
            .clipped()

            CinemaHeroScrim()
                .frame(height: 160)

            VStack(alignment: .leading, spacing: 8) {
                Text("THE NIGHT TABLE · CONTINUE WATCHING")
                    .font(.system(size: 10, weight: .bold))
                    .tracking(1.3)
                    .foregroundStyle(PTColor.pearl.opacity(0.82))

                Text(tile.title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)

                Text(epPrefix + remaining)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(PTColor.ink.opacity(0.82))
                    .lineLimit(1)

                HStack(spacing: 10) {
                    Button {
                        if tile.kind == .show {
                            model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                        } else {
                            model.play(entry)
                        }
                    } label: {
                        Label("Resume", systemImage: "play.fill")
                    }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.nightTable.resume")

                    Button {
                        onNavigate(.title(tile.key))
                    } label: {
                        Label("Details", systemImage: "info.circle")
                    }
                    .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.nightTable.details")
                }
                .padding(.top, 2)
            }
            .padding(16)
            .padding(.bottom, 4)

            // 2pt Pearl progress wire
            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Color.white.opacity(0.18))
                    Rectangle()
                        .fill(PTColor.pearl)
                        .frame(width: geo.size.width * max(0.02, min(1, progress.fraction)))
                }
                .frame(height: 2)
                .frame(maxHeight: .infinity, alignment: .bottom)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: 196)
        .opticalFrame(cornerRadius: 16)
        .accessibilityIdentifier("library.continue.\(entry.key)")
    }

    // MARK: - Band 5: Wave 2 #4 — The Porch (From People You Follow)

    private var thePorchSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "From People You Follow")
                .padding(.horizontal, 16)

            VStack(spacing: 0) {
                ForEach(Array(porchDrops.enumerated()), id: \.element.id) { idx, drop in
                    Button {
                        if drop.tile.kind == .album {
                            onNavigate(.album(drop.tile.key))
                        } else {
                            onNavigate(.title(drop.tile.key))
                        }
                    } label: {
                        HStack(spacing: 14) {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(drop.channelName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                Text(drop.summary)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PTColor.brandRing)
                                    .lineLimit(1)
                                Text(drop.latestTitle)
                                    .font(.caption)
                                    .foregroundStyle(PTColor.dim)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)

                            // Constant 96x84 optical artwork slot so 1:1, 2:3, and 16:9 never collide
                            porchOpticalArtworkSlot(for: drop.tile)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("home.porch.\(drop.id)")

                    if idx < porchDrops.count - 1 {
                        PTDivider()
                            .padding(.horizontal, 16)
                    }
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

    // MARK: - Library & Cinema Rails

    private var albumsRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Albums", actionTitle: "See all", actionIdentifier: "home.allAlbums") {
                model.room = .listen
            }
            .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.albums.prefix(12)) { album in
                        AlbumTileCard(album: album, model: model, music: music, width: 138, onNavigate: onNavigate)
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private var additionalContinueWatchingRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Continue Watching")
                .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.continueVideos.dropFirst().prefix(8), id: \.entry.key) { item in
                        Button {
                            if item.tile.kind == .show {
                                model.startShowQueue(for: item.tile, startingAt: item.entry, shuffle: false)
                            } else {
                                model.play(item.entry)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 7) {
                                WideArtView(
                                    title: item.tile.title,
                                    kind: item.tile.kind,
                                    backdropURL: model.backdropURL(imdb: item.tile.imdb),
                                    posterURL: model.posterURL(imdb: item.tile.imdb),
                                    progress: item.progress.fraction
                                )
                                .frame(width: 232)
                                Text(item.entry.episode.map { "\(item.tile.title) · \($0)" } ?? item.tile.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                Text(item.progress.durationMs > 0 ? timeLeftText(seconds: item.progress.remainingSeconds) : "Resume at \(clock(item.progress.positionMs))")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PTColor.dim)
                            }
                            .frame(width: 232, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("library.continue.\(item.entry.key)")
                    }
                }
                .padding(.horizontal, 16)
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
        let fallbackHue = Double(CatalogText.sleeveHash(tile.title) % 360)
        return ZStack(alignment: .bottomLeading) {
            ZStack {
                PTHeroBackground(hue: fallbackHue, showOrb: false)
                if let url = model.backdropURL(imdb: tile.imdb) ?? model.posterURL(imdb: tile.imdb) {
                    AsyncImage(url: url) { phase in
                        if case .success(let image) = phase {
                            image.resizable().scaledToFill()
                        }
                    }
                }
            }
            .frame(height: 196)
            .clipped()

            CinemaHeroScrim()
                .frame(height: 160)

            VStack(alignment: .leading, spacing: 8) {
                Text(tile.kind == .show ? "SERIES IN LIBRARY" : (tile.kind == .clip ? "CLIP" : "FILM IN LIBRARY"))
                    .font(.system(size: 10, weight: .bold))
                    .tracking(1.3)
                    .foregroundStyle(PTColor.pearl.opacity(0.82))
                Text(tile.title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
                Text(tile.lineText)
                    .font(.caption)
                    .foregroundStyle(PTColor.ink.opacity(0.80))
                    .lineLimit(1)

                HStack(spacing: 10) {
                    if let entry, !entry.locked {
                        Button {
                            if tile.kind == .show {
                                model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                            } else {
                                model.play(entry)
                            }
                        } label: {
                            Label("Play", systemImage: "play.fill")
                        }
                        .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                        .accessibilityIdentifier("home.hero.watch.continue")
                    }
                    Button {
                        onNavigate(.title(tile.key))
                    } label: {
                        Label("Details", systemImage: "info.circle")
                    }
                    .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.hero.watch.details")
                }
                .padding(.top, 2)
            }
            .padding(16)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 196)
        .opticalFrame(cornerRadius: 16)
    }

    private func compactDiscoverSpotlight(item: CatalogItem) -> some View {
        let fallbackHue = Double(CatalogText.sleeveHash(item.title) % 360)
        return ZStack(alignment: .bottomLeading) {
            ZStack {
                PTHeroBackground(hue: fallbackHue, showOrb: false)
                if let url = model.backdropURL(imdb: item.imdbId) ?? model.discoverImageURL(item.backdrop) ?? model.discoverImageURL(item.poster) {
                    AsyncImage(url: url) { phase in
                        if case .success(let image) = phase {
                            image.resizable().scaledToFill()
                        }
                    }
                }
            }
            .frame(height: 196)
            .clipped()

            CinemaHeroScrim()
                .frame(height: 160)

            VStack(alignment: .leading, spacing: 8) {
                Text(item.isSeries ? "TRENDING SERIES" : "FEATURED FILM")
                    .font(.system(size: 10, weight: .bold))
                    .tracking(1.3)
                    .foregroundStyle(PTColor.pearl.opacity(0.82))
                Text(item.title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
                Text(item.subtitleText.isEmpty ? "Ready to stream" : item.subtitleText)
                    .font(.caption)
                    .foregroundStyle(PTColor.ink.opacity(0.80))
                    .lineLimit(1)

                HStack(spacing: 10) {
                    Button {
                        if item.isSeries {
                            onNavigate(.catalogTitle(item.imdbId, item.type))
                        } else {
                            Task {
                                await model.playAnyTitle(
                                    id: item.id,
                                    imdbId: item.imdbId,
                                    type: item.type,
                                    title: item.title,
                                    year: item.year
                                )
                            }
                        }
                    } label: {
                        Label(item.isSeries ? "Episodes" : "Play", systemImage: item.isSeries ? "tv" : "play.fill")
                    }
                    .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.hero.discover.play")

                    Button {
                        onNavigate(.catalogTitle(item.imdbId, item.type))
                    } label: {
                        Label("Details", systemImage: "info.circle")
                    }
                    .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
                    .accessibilityIdentifier("home.hero.discover.details")
                }
                .padding(.top, 2)
            }
            .padding(16)
        }
        .frame(maxWidth: .infinity)
        .frame(height: 196)
        .opticalFrame(cornerRadius: 16)
    }

    private var moviesAndSeriesRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Movies & TV", actionTitle: "See all", actionIdentifier: "home.allVideo") {
                model.room = .watch
            }
            .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.moviesAndSeries.prefix(14)) { tile in
                        VideoPosterCard(tile: tile, model: model, width: 128, onNavigate: onNavigate)
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private var clipsRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Videos", actionTitle: "See all", actionIdentifier: "home.allClips") {
                model.room = .watch
            }
            .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.clips.prefix(12)) { tile in
                        ClipWideCard(tile: tile, model: model, width: 224, onNavigate: onNavigate)
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private func discoverCatalogRail(title: String, items: [CatalogItem]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title, actionTitle: "Browse all") {
                model.room = .watch
            }
            .padding(.horizontal, 16)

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
                                .frame(width: 126)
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
                            .frame(width: 126, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("home.discover.\(item.imdbId)")
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }

    private var emptyLibrary: some View {
        VStack(alignment: .leading, spacing: 14) {
            if model.busy {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brand)
                    Text("Connecting to your channels…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
            }
            Text("Nothing in your library yet.")
                .font(.title2.weight(.bold))
                .foregroundStyle(PTColor.ink)
            Text(model.settings.hasSources
                 ? "Your followed channels share their catalog once peers connect. You can also search other relays."
                 : "Explore Watch, Listen, or Find, or paste a link to add to your library.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
            PTWrapLayout(spacing: 10, rowSpacing: 10) {
                Button { model.openSearch() } label: {
                    Label("Find media", systemImage: "magnifyingglass")
                }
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
