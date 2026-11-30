import SwiftUI

@MainActor
struct HomeScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @Environment(\.horizontalSizeClass) private var sizeClass

    private struct ContinueItem: Identifiable {
        enum Payload {
            case video(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress)
            case music(track: TrackRow, pausedForVideo: Bool, progress: Double)
        }
        let id: String
        let updatedAt: Double
        let payload: Payload
    }

    private var continueItems: [ContinueItem] {
        var list: [ContinueItem] = model.continueVideos.map { item in
            ContinueItem(
                id: "v:\(item.entry.key)",
                updatedAt: item.progress.updatedAt,
                payload: .video(tile: item.tile, entry: item.entry, progress: item.progress)
            )
        }
        if music.canContinueOnHome, let track = music.currentTrack {
            list.append(ContinueItem(
                id: "m:\(track.entry.key)",
                updatedAt: music.updatedAt,
                payload: .music(track: track, pausedForVideo: music.pausedForVideo, progress: music.progressFraction)
            ))
        }
        return list.sorted { $0.updatedAt > $1.updatedAt }
    }

    private var hasAlbums: Bool { !model.catalog.albums.isEmpty }
    private var hasVideos: Bool { !model.catalog.allVideos.isEmpty }
    private var hasDiscoverCatalog: Bool { !model.catalogMovies.isEmpty || !model.catalogSeries.isEmpty }
    private var hasTopHero: Bool { (hasVideos && !model.entries.isEmpty) || (model.entries.isEmpty && hasDiscoverCatalog) }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 26) {
                if model.entries.isEmpty {
                    if hasDiscoverCatalog {
                        discoverCinemaHero
                        let remainingMovies = model.catalogMovies.count > 1
                            ? Array(model.catalogMovies.dropFirst())
                            : model.catalogMovies
                        VStack(alignment: .leading, spacing: 26) {
                            if !remainingMovies.isEmpty {
                                discoverCatalogRail(title: "Trending Movies", items: remainingMovies)
                            }
                            if !model.catalogSeries.isEmpty {
                                discoverCatalogRail(title: "Popular TV Shows", items: model.catalogSeries)
                            }
                            compactLibraryStarterCard
                        }
                        .padding(.horizontal, 16)
                    } else if model.catalogBusy || model.apiBaseURL == nil {
                        VStack(spacing: 14) {
                            ProgressView()
                                .controlSize(.regular)
                                .tint(PTColor.brandRing)
                            Text("Loading cinema…")
                                .font(.subheadline)
                                .foregroundStyle(PTColor.dim)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.top, 180)
                    } else {
                        emptyLibrary
                            .padding(.horizontal, 20)
                            .padding(.top, 68)
                    }
                } else {
                    if hasVideos {
                        cinemaWatchHero
                    }
                    VStack(alignment: .leading, spacing: 26) {
                        if hasAlbums {
                            listenHeroCard
                                .frame(maxWidth: .infinity)
                        }
                        if !continueItems.isEmpty {
                            keepPlayingSection
                        }
                        if !model.catalog.albums.isEmpty {
                            albumsRail
                        }
                        if !model.catalog.moviesAndSeries.isEmpty {
                            moviesAndSeriesRail
                        } else if !model.catalog.clips.isEmpty {
                            clipsRail
                        }
                        if !model.catalogMovies.isEmpty {
                            discoverCatalogRail(title: "Trending Movies", items: model.catalogMovies)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, hasVideos ? 0 : 68)
                }
            }
            .padding(.bottom, 120)
        }
        .ignoresSafeArea(edges: hasTopHero ? .top : [])
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
        }
        .refreshable {
            await model.refresh()
            await model.loadCatalogShelves(force: true)
        }
    }

    @ViewBuilder
    private var discoverCinemaHero: some View {
        if let item = model.catalogMovies.first ?? model.catalogSeries.first {
            let heroHue = Double(CatalogText.sleeveHash(item.title) % 360)
            let kindText = item.isSeries ? "Trending Series" : "Featured Film"
            let facts = item.subtitleText.isEmpty ? "Ready to stream" : item.subtitleText
            CinemaBackdropHero(
                eyebrow: kindText,
                title: item.title,
                facts: facts,
                backdropURL: model.backdropURL(imdb: item.imdbId) ?? model.discoverImageURL(item.backdrop),
                posterURL: model.discoverImageURL(item.poster),
                logoURL: model.logoURL(imdb: item.imdbId),
                fallbackHue: heroHue,
                progress: nil,
                height: 430
            ) {
                if item.isSeries {
                    heroActionButton(
                        title: "Episodes",
                        icon: "tv",
                        primary: true,
                        accessibilityLabel: "Episodes for \(item.title)",
                        identifier: "home.hero.discover.play"
                    ) {
                        onNavigate(.catalogTitle(item.imdbId, item.type))
                    }
                } else {
                    heroActionButton(
                        title: "Play",
                        icon: "play.fill",
                        primary: true,
                        accessibilityLabel: "Play \(item.title)",
                        identifier: "home.hero.discover.play"
                    ) {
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
                }
                heroActionButton(
                    title: "Details",
                    icon: "info.circle",
                    primary: false,
                    accessibilityLabel: "Details for \(item.title)",
                    identifier: "home.hero.discover.details"
                ) {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                }
            }
        }
    }

    private func discoverCatalogRail(title: String, items: [CatalogItem]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title, actionTitle: "Browse all") {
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
                        .accessibilityIdentifier("home.discover.\(item.imdbId)")
                    }
                }
            }
        }
    }

    private var compactLibraryStarterCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Your private library")
                .font(.headline)
                .foregroundStyle(PTColor.ink)
            Text("Save anything you stream, follow channels, or link another device to sync your library end-to-end.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
            HStack(spacing: 10) {
                Button("Add to library") { model.showAdd = true }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                Button("Settings") { model.showSettings = true }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
    }

    @ViewBuilder
    private var cinemaWatchHero: some View {
        let featured = model.continueVideos.first
        let fallbackTile = model.catalog.moviesAndSeries.first ?? model.catalog.allVideos.first
        let heroTile = featured?.tile ?? fallbackTile
        let heroEntry = featured?.entry ?? heroTile.flatMap { model.primaryEntry(for: $0) }
        let heroHue = heroTile.map { Double(CatalogText.sleeveHash($0.title) % 360) } ?? 258.0
        let facts: String = {
            if let f = featured {
                let epPrefix = f.entry.episode.map { "\($0) · " } ?? ""
                let remaining = f.progress.durationMs > 0
                    ? timeLeftText(seconds: f.progress.remainingSeconds)
                    : "Resume at \(clock(f.progress.positionMs))"
                return epPrefix + remaining
            }
            if let tile = heroTile {
                return tile.lineText
            }
            return "Films, series and clips"
        }()

        CinemaBackdropHero(
            eyebrow: featured != nil ? "Continue watching" : "Featured in library",
            title: heroTile?.title ?? plural(model.catalog.allVideos.count, "title", "titles"),
            facts: facts,
            backdropURL: model.backdropURL(imdb: heroTile?.imdb),
            posterURL: model.posterURL(imdb: heroTile?.imdb),
            logoURL: model.logoURL(imdb: heroTile?.imdb),
            fallbackHue: heroHue,
            progress: featured?.progress.fraction,
            height: 410
        ) {
            if let f = featured {
                heroActionButton(
                    title: "Continue",
                    icon: "play.fill",
                    primary: true,
                    accessibilityLabel: "Continue \(f.tile.title)",
                    identifier: "home.hero.watch.continue"
                ) {
                    model.play(f.entry)
                }
            } else if let tile = heroTile, let entry = heroEntry, !entry.locked {
                heroActionButton(
                    title: "Play",
                    icon: "play.fill",
                    primary: true,
                    accessibilityLabel: "Play \(tile.title)",
                    identifier: "home.hero.watch.continue"
                ) {
                    if tile.kind == .show {
                        model.startShowQueue(for: tile, startingAt: entry, shuffle: false)
                    } else {
                        model.play(entry)
                    }
                }
            }

            if let tile = heroTile {
                heroActionButton(
                    title: "Details",
                    icon: "info.circle",
                    primary: false,
                    accessibilityLabel: "Details for \(tile.title)",
                    identifier: "home.hero.watch.details"
                ) {
                    onNavigate(.title(tile.key))
                }
            }
        }
    }

    private var listenHeroCard: some View {
        let cur = music.currentTrack
        let collageAlbums = Array(model.catalog.albums.prefix(4))
        let heroHue = Double(cur?.hue ?? collageAlbums.first?.hue ?? 258)
        let headline = cur?.title ?? plural(model.catalog.tracks.count, "track", "tracks")
        let facts: String = {
            if let cur {
                return music.pausedForVideo ? "\(cur.displayArtist) · Paused for a video" : cur.displayArtist
            }
            return plural(model.catalog.albums.count, "album", "albums")
        }()

        return ZStack(alignment: .bottomLeading) {
            PTHeroBackground(hue: heroHue, showOrb: false)

            if !collageAlbums.isEmpty {
                VStack {
                    HStack {
                        Spacer(minLength: 0)
                        albumCollage(collageAlbums)
                            .rotationEffect(.degrees(6))
                            .padding(.top, 14)
                            .padding(.trailing, 14)
                    }
                    Spacer(minLength: 0)
                }
                .accessibilityHidden(true)

                // Readability scrim so the tilted sleeve collage never obscures the display text
                LinearGradient(
                    stops: [
                        .init(color: Color.black.opacity(0.56), location: 0.0),
                        .init(color: Color.black.opacity(0.28), location: 0.58),
                        .init(color: .clear, location: 1.0)
                    ],
                    startPoint: .bottomLeading,
                    endPoint: .topTrailing
                )
                .allowsHitTesting(false)
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("Listen")
                    .font(.caption2.weight(.bold))
                    .tracking(1.4)
                    .foregroundStyle(Color.white.opacity(0.80))
                    .textCase(.uppercase)

                Text(headline)
                    .font(.title2.weight(.heavy))
                    .tracking(-0.4)
                    .textCase(.uppercase)
                    .foregroundStyle(Color.white)
                    .lineLimit(2)
                    .padding(.trailing, collageAlbums.isEmpty ? 0 : 96)

                Text(facts)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(music.pausedForVideo ? PTColor.warn : Color.white.opacity(0.88))
                    .lineLimit(1)

                PTWrapLayout(spacing: 8, rowSpacing: 8) {
                    if let cur {
                        let playLabel = music.isPlaying ? "Pause" : "Resume"
                        let playIcon = music.isPlaying ? "pause.fill" : "play.fill"
                        heroActionButton(
                            title: playLabel,
                            icon: playIcon,
                            primary: true,
                            accessibilityLabel: "\(playLabel) \(cur.title)",
                            identifier: "home.hero.listen.play"
                        ) {
                            music.togglePlayPause()
                        }
                    } else {
                        heroActionButton(
                            title: "Play all",
                            icon: "play.fill",
                            primary: true,
                            accessibilityLabel: "Play all music",
                            identifier: "home.hero.listen.play"
                        ) {
                            music.playTrackList(model.catalog.tracks, startIndex: 0, sourceLabel: "Library", shuffleOn: false)
                        }
                    }

                    heroActionButton(
                        title: "Shuffle",
                        icon: "shuffle",
                        primary: false,
                        accessibilityLabel: "Shuffle library",
                        identifier: "home.hero.listen.shuffle"
                    ) {
                        music.playTrackList(model.catalog.tracks, startIndex: nil, sourceLabel: "Library", shuffleOn: true)
                    }
                }
                .padding(.top, 4)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(18)
        }
        .frame(maxWidth: .infinity, minHeight: 208, alignment: .bottomLeading)
        .clipShape(RoundedRectangle(cornerRadius: 20))
        .overlay(
            RoundedRectangle(cornerRadius: 20)
                .strokeBorder(Color.white.opacity(0.10), lineWidth: 1)
        )
    }

    @ViewBuilder
    private func albumCollage(_ albums: [LibraryTile]) -> some View {
        if albums.count == 1, let first = albums.first {
            SleeveView(hue: first.hue, seed: first.seed, monogram: first.monogramText, cornerRadius: 10)
                .frame(width: 82, height: 82)
                .shadow(color: .black.opacity(0.45), radius: 10, y: 6)
        } else {
            let tiles = Array(albums.prefix(4))
            let side: CGFloat = sizeClass == .regular ? 64 : 54
            VStack(spacing: 6) {
                HStack(spacing: 6) {
                    if tiles.indices.contains(0) {
                        SleeveView(hue: tiles[0].hue, seed: tiles[0].seed, monogram: tiles[0].monogramText, cornerRadius: 8)
                            .frame(width: side, height: side)
                            .shadow(color: .black.opacity(0.42), radius: 8, y: 5)
                    }
                    if tiles.indices.contains(1) {
                        SleeveView(hue: tiles[1].hue, seed: tiles[1].seed, monogram: tiles[1].monogramText, cornerRadius: 8)
                            .frame(width: side, height: side)
                            .shadow(color: .black.opacity(0.42), radius: 8, y: 5)
                    }
                }
                if tiles.count > 2 {
                    HStack(spacing: 6) {
                        if tiles.indices.contains(2) {
                            SleeveView(hue: tiles[2].hue, seed: tiles[2].seed, monogram: tiles[2].monogramText, cornerRadius: 8)
                                .frame(width: side, height: side)
                                .shadow(color: .black.opacity(0.42), radius: 8, y: 5)
                        }
                        if tiles.indices.contains(3) {
                            SleeveView(hue: tiles[3].hue, seed: tiles[3].seed, monogram: tiles[3].monogramText, cornerRadius: 8)
                                .frame(width: side, height: side)
                                .shadow(color: .black.opacity(0.42), radius: 8, y: 5)
                        } else {
                            Color.clear.frame(width: side, height: side)
                        }
                    }
                }
            }
            .opacity(0.94)
        }
    }

    @ViewBuilder
    private func heroActionButton(
        title: String,
        icon: String,
        primary: Bool,
        accessibilityLabel: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        if primary {
            Button(action: action) {
                Label(title, systemImage: icon)
            }
            .buttonStyle(PTHeroPrimaryButtonStyle(compact: true))
            .accessibilityLabel(accessibilityLabel)
            .accessibilityIdentifier(identifier)
        } else {
            Button(action: action) {
                Label(title, systemImage: icon)
            }
            .buttonStyle(PTHeroSecondaryButtonStyle(compact: true))
            .accessibilityLabel(accessibilityLabel)
            .accessibilityIdentifier(identifier)
        }
    }

    private var emptyLibrary: some View {
        VStack(alignment: .leading, spacing: 14) {
            if model.busy {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brand)
                    Text("Connecting to your sources…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
            }
            Text("Nothing in your library yet.")
                .font(.title2.weight(.bold))
                .foregroundStyle(PTColor.ink)
            Text(model.settings.hasSources
                 ? "Your followed channels share their catalog once peers connect. You can also search other relays."
                 : "Follow a channel, open a link, or search other relays to start watching and listening.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
            PTWrapLayout(spacing: 10, rowSpacing: 10) {
                Button { model.room = .discover } label: {
                    Label("Browse Discover", systemImage: "safari.fill")
                }
                .buttonStyle(PTHeroPrimaryButtonStyle(compact: false))
                .accessibilityIdentifier("home.browseDiscover")

                Button("Add to library") { model.showAdd = true }
                    .buttonStyle(PTQuietButtonStyle())
                    .accessibilityIdentifier("library.addSource")

                Button("Search other relays") { model.openSearch() }
                    .buttonStyle(PTQuietButtonStyle())
                    .accessibilityIdentifier("home.searchRelays")
            }
            .padding(.top, 6)
        }
        .padding(.vertical, 32)
    }

    private var keepPlayingSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Keep playing")
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 12) {
                    ForEach(continueItems.prefix(8)) { item in
                        switch item.payload {
                        case .video(let tile, let entry, let progress):
                            continueVideoCard(tile: tile, entry: entry, progress: progress)
                        case .music(let track, let pausedForVideo, let progress):
                            continueMusicCard(track: track, pausedForVideo: pausedForVideo, progress: progress)
                        }
                    }
                }
            }
        }
    }

    private func continueVideoCard(tile: LibraryTile, entry: MediaEntry, progress: WatchProgress) -> some View {
        Button { model.play(entry) } label: {
            VStack(alignment: .leading, spacing: 8) {
                WideArtView(
                    title: tile.title,
                    kind: tile.kind,
                    backdropURL: model.backdropURL(imdb: tile.imdb),
                    posterURL: model.posterURL(imdb: tile.imdb),
                    progress: progress.fraction
                )
                .frame(width: 240)
                Text(entry.episode.map { "\(tile.title) · \($0)" } ?? tile.title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
                Text(progress.durationMs > 0 ? timeLeftText(seconds: progress.remainingSeconds) : "Resume at \(clock(progress.positionMs))")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
            }
            .frame(width: 240, alignment: .leading)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("library.continue.\(entry.key)")
    }

    private func continueMusicCard(track: TrackRow, pausedForVideo: Bool, progress: Double) -> some View {
        Button {
            if pausedForVideo || !music.isPlaying {
                music.togglePlayPause()
            } else {
                model.showMusicPlayer = true
            }
        } label: {
            HStack(spacing: 12) {
                SleeveView(hue: track.hue, seed: track.seed, monogram: track.monogramText, cornerRadius: 8)
                    .frame(width: 68, height: 68)
                VStack(alignment: .leading, spacing: 4) {
                    Text(track.albumTitle)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    Text(track.title)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                    Text(pausedForVideo ? "Paused for a video" : (music.isPlaying ? "Playing now" : "Resume album"))
                        .font(.caption)
                        .foregroundStyle(pausedForVideo ? PTColor.warn : PTColor.brandRing)
                        .lineLimit(1)
                    if progress > 0 {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(PTColor.line)
                                Capsule().fill(PTColor.brand).frame(width: geo.size.width * progress)
                            }
                        }
                        .frame(height: 3)
                        .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(10)
            .frame(width: 248, alignment: .leading)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("home.continue.music")
    }

    private var albumsRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Albums", actionTitle: "All albums", actionIdentifier: "home.allAlbums") {
                model.room = .listen
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.albums.prefix(12)) { album in
                        AlbumTileCard(album: album, model: model, music: music, width: 146, onNavigate: onNavigate)
                    }
                }
            }
        }
    }

    private var moviesAndSeriesRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Movies and series", actionTitle: "All video", actionIdentifier: "home.allVideo") {
                model.room = .watch
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.moviesAndSeries.prefix(14)) { tile in
                        VideoPosterCard(tile: tile, model: model, width: 138, onNavigate: onNavigate)
                    }
                }
            }
        }
    }

    private var clipsRail: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Clips", actionTitle: "All clips", actionIdentifier: "home.allClips") {
                model.room = .watch
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(model.catalog.clips.prefix(12)) { tile in
                        ClipWideCard(tile: tile, model: model, width: 224, onNavigate: onNavigate)
                    }
                }
            }
        }
    }
}
