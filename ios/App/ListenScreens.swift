import SwiftUI

enum ListenSection: String, CaseIterable, Identifiable {
    case forYou = "For You", liked = "Liked", albums = "Albums", artists = "Artists", tracks = "Tracks"
    var id: String { rawValue }
}

extension LibraryCatalog {
    func listedAlbums(savedOnly: Bool) -> [LibraryTile] {
        savedOnly ? albums.filter(\.isFullySaved) : albums
    }

    func listedArtists(savedOnly: Bool) -> [ArtistGroup] {
        guard savedOnly else { return artists }
        return artists.compactMap { artist in
            let savedAlbums = artist.albums.filter(\.isFullySaved)
            guard !savedAlbums.isEmpty else { return nil }
            let keys = Set(savedAlbums.map(\.key))
            return ArtistGroup(id: artist.id, name: artist.name, albums: savedAlbums, tracks: artist.tracks.filter { keys.contains($0.albumKey) })
        }
    }

    func shufflePool(for section: ListenSection, filter: String, savedOnly: Bool) -> [TrackRow] {
        let listed: [TrackRow]
        switch section {
        case .forYou: listed = tracks
        case .liked: listed = []
        case .albums: listed = listedAlbums(savedOnly: savedOnly).flatMap { tracks(forAlbum: $0) }
        case .artists: listed = listedArtists(savedOnly: savedOnly).flatMap(\.tracks)
        case .tracks: listed = sortedTracks(filter: filter, sortBy: .library, ascending: true, savedOnly: savedOnly)
        }
        return listed.filter(\.entry.playable)
    }
}

@MainActor
struct ListenScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @State private var savedOnly = false
    @State private var trackFilter = ""
    @State private var sortField: TrackSortField = .library
    @State private var sortAscending = true

    private var section: ListenSection {
        get { model.listenSection }
        nonmutating set { model.listenSection = newValue }
    }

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

    private var filteredAlbums: [LibraryTile] { model.catalog.listedAlbums(savedOnly: savedOnly) }
    private var filteredArtists: [ArtistGroup] { model.catalog.listedArtists(savedOnly: savedOnly) }
    private var filteredTracks: [TrackRow] {
        model.catalog.sortedTracks(filter: trackFilter, sortBy: sortField, ascending: sortAscending, savedOnly: savedOnly)
    }
    private var quickPickItems: [QuickPickItem] {
        buildQuickPickItems(catalog: model.catalog, discoverTracks: model.listenDiscoverTracks, selectedMood: model.listenDiscoverGenre)
    }

    private let twoColumns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]

    private var hasAnyMusic: Bool {
        !model.catalog.albums.isEmpty || !model.catalog.tracks.isEmpty
            || !model.likedSongs.isEmpty || !model.recentSongs.isEmpty
            || (!model.settings.privateRouting && (!model.listenDiscoverTracks.isEmpty || model.listenDiscoverBusy))
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("Listen").font(.title2.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer(minLength: 8)
                    PTStatusDotButton(model: model)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                PTScopePillStrip(
                    selected: section,
                    likedScope: .liked,
                    likedCount: model.likedSongs.count,
                    spacing: 6,
                    itemHorizontalPadding: 11,
                    stripHorizontalPadding: 14,
                    fontSize: 13,
                    heartSize: 11,
                    identifierFor: { "listen.section.\($0.rawValue.lowercased().replacingOccurrences(of: " ", with: ""))" },
                    onSelect: { section = $0 }
                )
                .padding(.bottom, 10)
            }

            PTDivider()

            if !hasAnyMusic && model.settings.privateRouting {
                emptyListenState("No music in your library yet.")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .background(PTColor.bg)
            } else {
                sectionBody
            }
        }
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadListenDiscover(force: false)
        }
    }

    @ViewBuilder
    private var sectionBody: some View {
        switch section {
        case .forYou: forYouBody
        case .liked:
            LikedSongsContent(
                model: model, music: music, onNavigate: onNavigate,
                isStandaloneScreen: false, onExploreMusic: { section = .forYou }
            )
        case .albums: albumsBody
        case .artists: artistsBody
        case .tracks: tracksBody
        }
    }

    @ViewBuilder
    private var shuffleAllRow: some View {
        if !model.catalog.tracks.isEmpty {
            let pool = model.catalog.shufflePool(for: section, filter: trackFilter, savedOnly: savedOnly)
            // First layout fits 600pt+ screens (568pt between 16pt margins).
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    shuffleAllButton(pool, fullWidth: false)
                    savedChip
                    shuffleCount(pool)
                    Spacer(minLength: 0)
                }
                .frame(minWidth: 568)

                VStack(alignment: .leading, spacing: 12) {
                    HStack(spacing: 12) {
                        shuffleAllButton(pool, fullWidth: true)
                        shuffleCount(pool)
                    }
                    savedChip
                }
            }
        }
    }

    private func shuffleAllButton(_ pool: [TrackRow], fullWidth: Bool) -> some View {
        Button { music.playTrackList(pool, sourceLabel: "Library", shuffleOn: true) } label: {
            Label("Shuffle all", systemImage: "shuffle")
                .font(.callout.weight(.semibold))
                .foregroundStyle(PTColor.pearlInk)
                .padding(.horizontal, 22)
                .frame(maxWidth: fullWidth ? .infinity : nil)
                .frame(height: 48)
                .background(PTColor.pearl, in: Capsule())
        }
        .buttonStyle(.plain)
        .disabled(pool.isEmpty)
        .opacity(pool.isEmpty ? 0.4 : 1)
        .accessibilityIdentifier(PTContractID.libraryShuffleAll)
    }

    @ViewBuilder
    private var savedChip: some View {
        if section != .forYou {
            PTChipButton(title: "Saved on device", selected: savedOnly, identifier: "listen.saved") {
                savedOnly.toggle()
            }
        }
    }

    @ViewBuilder
    private func shuffleCount(_ pool: [TrackRow]) -> some View {
        let filtering = !trackFilter.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if (savedOnly && section != .forYou) || (filtering && section == .tracks) {
            Text(plural(pool.count, "track", "tracks"))
                .font(.caption.monospacedDigit())
                .foregroundStyle(PTColor.dim)
                .lineLimit(1)
                .frame(minWidth: 72, alignment: .leading)
                .accessibilityIdentifier("listen.shuffleCount")
        }
    }

    private func listenScrollPage<Content: View>(
        spacing: CGFloat = 14,
        horizontalPadding: CGFloat = 16,
        refreshDiscover: Bool = false,
        @ViewBuilder content: () -> Content
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: spacing, content: content)
                .padding(.horizontal, horizontalPadding)
                .padding(.top, 14)
                .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .refreshable {
            await model.refresh()
            if refreshDiscover { await model.loadListenDiscover(force: true) }
        }
    }

    private var forYouBody: some View {
        listenScrollPage(spacing: 24, horizontalPadding: 0, refreshDiscover: true) {
            shuffleAllRow.padding(.horizontal, 16)

            LikedSongsQuickHeroCard(
                count: model.likedSongs.count,
                onOpen: { onNavigate(.likedSongs) },
                onPlay: { model.playSavedSongs(model.likedSongs, startIndex: 0, sourceLabel: "Liked Songs", shuffle: false) },
                onShuffle: { model.playSavedSongs(model.likedSongs, startIndex: nil, sourceLabel: "Liked Songs", shuffle: true) }
            )
            .padding(.horizontal, 16)

            if !quickPickItems.isEmpty || (!model.settings.privateRouting && model.listenDiscoverBusy) {
                QuickPicksSection(
                    title: "Quick Picks",
                    items: quickPickItems,
                    activeTrackId: activeTrackId,
                    likedIds: likedIds,
                    loading: model.listenDiscoverBusy,
                    showMoodPills: true,
                    selectedMood: model.listenDiscoverGenre,
                    privateRouting: model.settings.privateRouting,
                    model: model,
                    onSelectMood: { mood in Task { await model.loadListenDiscover(genre: mood, force: true) } },
                    onPlayIndex: { idx in
                        model.playSavedSongs(quickPickItems.map(\.record), startIndex: idx, sourceLabel: "Quick Picks", shuffle: false)
                    },
                    onPlayAll: {
                        model.playSavedSongs(quickPickItems.map(\.record), startIndex: 0, sourceLabel: "Quick Picks", shuffle: false)
                    },
                    onToggleLike: { model.toggleLike(record: $0) }
                )
            }

            if !model.recentSongs.isEmpty {
                ListenAgainShelf(
                    title: "Listen Again",
                    songs: model.recentSongs,
                    likedIds: likedIds,
                    activeTrackId: activeTrackId,
                    model: model,
                    onPlayIndex: { idx in
                        model.playSavedSongs(Array(model.recentSongs.prefix(12)), startIndex: idx, sourceLabel: "Listen Again", shuffle: false)
                    }
                )
            }

            if !model.catalog.artists.isEmpty {
                ArtistsShelf(
                    title: "Artists",
                    artists: model.catalog.artists,
                    actionTitle: "See all",
                    onAction: { section = .artists },
                    onOpenArtist: { onNavigate(.artist($0)) }
                )
            }

            if !model.catalog.albums.isEmpty {
                PTHorizontalRail(title: "Albums", actionTitle: "See all", onAction: { section = .albums }) {
                    ForEach(model.catalog.albums.prefix(12)) { album in
                        AlbumTileCard(album: album, model: model, music: music, width: 138, onNavigate: onNavigate)
                    }
                }
            }
        }
    }

    private var albumsBody: some View {
        listenScrollPage {
            shuffleAllRow
            if filteredAlbums.isEmpty {
                emptyListenState(savedOnly ? "No albums are saved on this device yet." : "No albums in your library yet.")
            } else {
                LazyVGrid(columns: twoColumns, spacing: 18) {
                    ForEach(filteredAlbums) { album in
                        AlbumTileCard(album: album, model: model, music: music, width: nil, onNavigate: onNavigate)
                    }
                }
            }
        }
    }

    private var artistsBody: some View {
        listenScrollPage(spacing: 18) {
            shuffleAllRow
            if filteredArtists.isEmpty {
                emptyListenState(savedOnly ? "No artists with saved albums yet." : "No artists in your library yet.")
            } else {
                LazyVGrid(columns: twoColumns, spacing: 18) {
                    ForEach(filteredArtists) { artist in
                        Button { onNavigate(.artist(artist.name)) } label: {
                            VStack(alignment: .leading, spacing: 8) {
                                ArtistSleeveStack(albums: artist.albums)
                                Text(artist.name).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                Text(plural(artist.albums.count, "album", "albums")).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("listen.artist.\(artist.id)")
                    }
                }
            }
        }
    }

    private var tracksBody: some View {
        listenScrollPage(refreshDiscover: true) {
            if !model.catalog.tracks.isEmpty {
                shuffleAllRow
                tracksToolbar
                if filteredTracks.isEmpty {
                    emptyListenState(trackFilter.isEmpty ? "No tracks are saved on this device yet." : "No tracks match \"\(trackFilter)\".")
                } else {
                    let list = filteredTracks
                    LazyVStack(spacing: 0) {
                        ForEach(Array(list.enumerated()), id: \.element.id) { idx, row in
                            ListenTrackRow(
                                row: row, index: idx, list: list,
                                sourceLabel: trackFilter.isEmpty ? "All tracks" : "Tracks · \(trackFilter)",
                                model: model, music: music,
                                onOpenAlbum: { onNavigate(.album(row.albumKey)) }
                            )
                            PTDivider()
                        }
                    }
                }
            } else if !model.settings.privateRouting && !model.listenDiscoverTracks.isEmpty {
                LazyVStack(spacing: 0) {
                    ForEach(model.listenDiscoverTracks.prefix(20)) { track in
                        listenDiscoverRow(track)
                        PTDivider()
                    }
                }
            } else {
                emptyListenState("No tracks in your library yet.")
            }
        }
    }

    private func listenDiscoverRow(_ track: SourceCandidate) -> some View {
        let isSoundCloud = track.source.lowercased() == "soundcloud"
        let sourceKind: MediaSourceKind = isSoundCloud ? .soundcloud : .youtube
        let state = model.saveStates[track.id] ?? .idle
        let liked = model.isLiked(candidate: track, source: sourceKind)
        let seed = CatalogText.sleeveHash("\(track.displayAuthor)|\(track.title)|\(track.id)")
        let parts = [
            track.displayAuthor.isEmpty ? nil : track.displayAuthor,
            track.length.flatMap { $0 > 0 ? clock($0 * 1000) : nil }
        ].compactMap { $0 }

        return HStack(spacing: 10) {
            Button { Task { await model.playSourceCandidate(track, source: sourceKind, audioOnly: true) } } label: {
                HStack(spacing: 12) {
                    SongArtworkThumbnail(
                        hue: Int(seed % 360), seed: seed, monogram: CatalogText.monogram(track.title),
                        artURL: track.thumbnail.flatMap { model.discoverImageURL($0) }, cornerRadius: 8
                    )
                    .frame(width: 46, height: 46)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(track.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                        Text(parts.isEmpty ? sourceKind.label : parts.joined(separator: " · "))
                            .font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.externalPlayBusy)

            LikeSongButton(liked: liked, touchSize: 44, iconSize: 18) {
                _ = model.toggleLike(candidate: track, source: sourceKind)
            }

            Menu {
                Button("Play now", systemImage: "play.fill") {
                    Task { await model.playSourceCandidate(track, source: sourceKind, audioOnly: true) }
                }
                Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") {
                    Task {
                        if isSoundCloud { await model.mirrorSoundCloudTrack(track) }
                        else { await model.mirrorYouTubeTrack(track) }
                    }
                }
                .disabled(state == .saving)
            } label: {
                Group {
                    if state == .saving { ProgressView().controlSize(.mini).tint(PTColor.brandHover) }
                    else if case .saved = state { Image(systemName: "checkmark.circle.fill").foregroundStyle(PTColor.ok) }
                    else { Image(systemName: "ellipsis").foregroundStyle(PTColor.dim) }
                }
                .frame(width: 32, height: 40)
            }
            .accessibilityLabel("Options for \(track.title)")
        }
        .accessibilityIdentifier("listen.discover.\(track.id)")
    }

    private var tracksToolbar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "line.3.horizontal.decrease").foregroundStyle(PTColor.dim)
                TextField("Filter tracks", text: $trackFilter)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(PTColor.ink)
                    .accessibilityIdentifier("listen.tracks.filter")
                if !trackFilter.isEmpty {
                    Button { trackFilter = "" } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(PTColor.dim)
                    }
                    .accessibilityLabel("Clear track filter")
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .ptFieldChrome()

            Menu {
                ForEach(TrackSortField.allCases) { field in
                    Button {
                        if sortField == field { sortAscending.toggle() }
                        else { sortField = field; sortAscending = (field != .size && field != .quality) }
                    } label: {
                        if sortField == field { Label(field.rawValue, systemImage: "checkmark") }
                        else { Text(field.rawValue) }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(sortField == .library ? "Order" : sortField.rawValue).lineLimit(1)
                    Image(systemName: sortAscending ? "arrow.up" : "arrow.down").font(.caption2.weight(.semibold))
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(PTColor.ink)
                .padding(.horizontal, 10).padding(.vertical, 9)
                .ptCard(fill: PTColor.raised, cornerRadius: PTRadius.control)
            }
            .accessibilityLabel("Sort tracks: \(sortField.rawValue), \(sortAscending ? "ascending" : "descending")")
            .accessibilityIdentifier("listen.tracks.sort")
        }
    }

    private func emptyListenState(_ message: String) -> some View {
        VStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 22).fill(PTColor.raised).frame(width: 68, height: 68)
                Image(systemName: "music.note.list").font(.title2.weight(.semibold)).foregroundStyle(PTColor.dim)
            }
            Text(message).font(.callout).foregroundStyle(PTColor.dim).multilineTextAlignment(.center)
            if model.entries.isEmpty {
                Button("Add to library") { model.showSettings = true }
                    .buttonStyle(PTPrimaryButtonStyle())
                    .padding(.top, 4)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

@MainActor
struct AlbumTileCard: View {
    let album: LibraryTile
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let width: CGFloat?
    let onNavigate: (AppRoute) -> Void

    private var isPlayingThisAlbum: Bool {
        music.currentTrack?.albumKey == album.key && music.isPlaying
    }

    var body: some View {
        Button { onNavigate(.album(album.key)) } label: {
            VStack(alignment: .leading, spacing: 7) {
                SleeveView(
                    hue: album.hue, seed: album.seed, monogram: album.monogramText,
                    cornerRadius: 10, isActive: isPlayingThisAlbum
                )
                VStack(alignment: .leading, spacing: 2) {
                    Text(album.displayName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(music.currentTrack?.albumKey == album.key ? PTColor.brandHover : PTColor.ink)
                        .lineLimit(1)
                    Text(album.artist.isEmpty ? "Unknown artist" : album.artist)
                        .font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .buttonStyle(.plain)
        .frame(width: width, alignment: .leading)
        .accessibilityLabel("\(album.displayName) by \(album.artist.isEmpty ? "Unknown artist" : album.artist)")
        .accessibilityIdentifier("listen.album.\(album.key)")
        .contextMenu {
            Button(isPlayingThisAlbum ? "Pause" : "Play album", systemImage: isPlayingThisAlbum ? "pause.fill" : "play.fill") {
                if music.currentTrack?.albumKey == album.key { music.togglePlayPause() }
                else { music.playTrackList(model.catalog.tracks(forAlbum: album), startIndex: 0, sourceLabel: album.displayName) }
            }
            Button("Play next", systemImage: "text.insert") {
                music.playNext(model.catalog.tracks(forAlbum: album), sourceLabel: album.displayName)
            }
            Button("Play last", systemImage: "text.append") {
                music.playLast(model.catalog.tracks(forAlbum: album), sourceLabel: album.displayName)
            }
        }
    }
}

@MainActor
private struct MusicTrackRowShell<Main: View, MenuContent: View>: View {
    let row: TrackRow
    let index: Int
    let list: [TrackRow]
    let sourceLabel: String
    let rowIdentifier: String
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    @ViewBuilder let main: (Bool) -> Main
    @ViewBuilder let menuContent: () -> MenuContent

    private var isCurrent: Bool { music.isCurrentTrack(row.entry.key) }

    var body: some View {
        HStack(spacing: 8) {
            Button {
                if isCurrent { music.togglePlayPause() }
                else { music.playTrackList(list, startIndex: index, sourceLabel: sourceLabel) }
            } label: {
                main(isCurrent).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(rowIdentifier)

            LikeSongButton(
                liked: model.isLiked(track: row),
                touchSize: 44,
                iconSize: 18,
                identifier: "listen.track.like.\(row.entry.key)",
                onToggle: { _ = model.toggleLike(track: row) }
            )

            Menu(content: menuContent) {
                Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 32, height: 44)
            }
            .accessibilityLabel("More actions for \(row.title)")
        }
    }
}

@MainActor
private struct MusicCollectionActionRow<MenuContent: View>: View {
    let playId: String
    let shuffleId: String
    let moreId: String?
    let onPlay: () -> Void
    let onShuffle: () -> Void
    @ViewBuilder let menuContent: () -> MenuContent

    var body: some View {
        HStack(spacing: 10) {
            Button(action: onPlay) { Label("Play", systemImage: "play.fill") }
                .buttonStyle(PTHeroPrimaryButtonStyle(compact: false))
                .accessibilityIdentifier(playId)

            Button(action: onShuffle) { Label("Shuffle", systemImage: "shuffle") }
                .buttonStyle(PTQuietButtonStyle())
                .accessibilityIdentifier(shuffleId)

            let menu = Menu(content: menuContent) {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.ink)
                    .frame(width: 42, height: 42)
                    .ptCard(fill: PTColor.raised, cornerRadius: PTRadius.control)
            }
            .accessibilityLabel("More")

            if let moreId { menu.accessibilityIdentifier(moreId) } else { menu }
        }
    }
}

@MainActor
private struct ListenTrackRow: View {
    let row: TrackRow
    let index: Int
    let list: [TrackRow]
    let sourceLabel: String
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onOpenAlbum: () -> Void

    var body: some View {
        MusicTrackRowShell(
            row: row, index: index, list: list, sourceLabel: sourceLabel,
            rowIdentifier: "listen.track.\(row.entry.key)", model: model, music: music
        ) { isCurrent in
            HStack(spacing: 12) {
                SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 6, isActive: isCurrent)
                    .frame(width: 42, height: 42)
                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                        .foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink)
                        .lineLimit(1)
                    Text("\(row.displayArtist) · \(row.albumTitle)")
                        .font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                }
                Spacer(minLength: 8)
                if isCurrent {
                    Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                        .font(.caption).foregroundStyle(PTColor.brand)
                }
            }
            .padding(.vertical, 10)
        } menuContent: {
            Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: row.albumTitle) }
            Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: row.albumTitle) }
            Button("Open album", systemImage: "square.stack") { onOpenAlbum() }
        }
    }
}

@MainActor
struct AlbumScreen: View {
    let albumKey: String
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @State private var showProvenanceSheet = false

    private var album: LibraryTile? { model.catalog.tile(forKey: albumKey) }

    var body: some View {
        ScrollView {
            if let album {
                let tracks = model.catalog.tracks(forAlbum: album)
                let moreByArtist = model.catalog.albums.filter {
                    $0.key != album.key && !album.artist.isEmpty && CatalogText.fold($0.artist) == CatalogText.fold(album.artist)
                }

                VStack(alignment: .leading, spacing: 20) {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(alignment: .top, spacing: 16) {
                            SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 12)
                                .frame(width: 128, height: 128)
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Album").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                                Text(album.displayName).font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                if !album.artist.isEmpty {
                                    Button(album.artist) { onNavigate(.artist(album.artist)) }
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PTColor.brandRing)
                                        .accessibilityIdentifier("album.artistLink")
                                }
                                Text(album.lineText).font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim)
                            }
                        }

                        MusicCollectionActionRow(
                            playId: "album.play",
                            shuffleId: "album.shuffle",
                            moreId: "album.more",
                            onPlay: { music.playTrackList(tracks, startIndex: 0, sourceLabel: album.displayName, shuffleOn: false) },
                            onShuffle: { music.playTrackList(tracks, startIndex: nil, sourceLabel: album.displayName, shuffleOn: true) }
                        ) {
                            Button("Play next", systemImage: "text.insert") { music.playNext(tracks, sourceLabel: album.displayName) }
                            Button("Play last", systemImage: "text.append") { music.playLast(tracks, sourceLabel: album.displayName) }
                            if let uri = album.firstEntry?.magnetURL, !uri.isEmpty {
                                ShareLink("Share link", item: uri)
                                Button("Show sharing QR", systemImage: "qrcode") { model.shareURI = uri }
                            }
                            if let first = album.firstEntry, model.canDelete(first) {
                                Button("Delete album from channel", systemImage: "trash", role: .destructive) {
                                    Task { for key in album.keys { await model.removeChannelEntry(key) } }
                                }
                            }
                        }

                        CalmProvenanceLine(
                            summary: albumProvenanceSummary(for: album),
                            accent: album.isAllYouTube ? PTColor.warn : (album.isFullySaved ? PTColor.ok : PTColor.dim),
                            identifier: "album.provenance"
                        ) { showProvenanceSheet = true }
                    }

                    PTDivider()

                    let discs = Array(Set(tracks.map(\.disc))).sorted()
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if discs.count > 1 {
                            ForEach(discs, id: \.self) { disc in
                                Text("Disc \(disc)")
                                    .font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                                    .padding(.top, 12).padding(.bottom, 6)
                                ForEach(tracks.filter { $0.disc == disc }) { row in
                                    if let fullIdx = tracks.firstIndex(of: row) {
                                        albumTrackRow(row: row, index: fullIdx, allTracks: tracks, album: album)
                                        PTDivider()
                                    }
                                }
                            }
                        } else {
                            ForEach(Array(tracks.enumerated()), id: \.element.id) { idx, row in
                                albumTrackRow(row: row, index: idx, allTracks: tracks, album: album)
                                PTDivider()
                            }
                        }
                    }

                    if !moreByArtist.isEmpty {
                        PTHorizontalRail(title: "More by \(album.artist)", horizontalPadding: 0) {
                            ForEach(moreByArtist) { sibling in
                                AlbumTileCard(album: sibling, model: model, music: music, width: 136, onNavigate: onNavigate)
                            }
                        }
                        .padding(.top, 8)
                    }
                }
                .padding(16)
                .padding(.bottom, 100)
            } else {
                Text("This album is no longer in your library.").foregroundStyle(PTColor.dim).padding(24)
            }
        }
        .background(PTColor.bg)
        .navigationTitle(album?.displayName ?? "Album")
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showProvenanceSheet) {
            if let album {
                ProvenanceDetailSheet(title: "Source & Quality", rows: albumProvenanceRows(for: album))
            }
        }
    }

    private func albumProvenanceSummary(for album: LibraryTile) -> String {
        let ytCount = album.items.filter { $0.entry.isYouTube }.count
        let nonYtCount = album.items.count - ytCount
        if album.isAllYouTube { return album.isFullySaved ? "YouTube · On device" : "YouTube · AAC 128" }
        if ytCount > 0 && nonYtCount > 0 { return "\(nonYtCount) library · \(ytCount) YouTube" }
        let location = album.isFullySaved ? "On device" : (album.saved > 0 ? "\(album.saved) of \(album.items.count) on device" : "On the network")
        return (!album.isFullySaved && album.totalSize > 0) ? "\(location) · \(bytes(album.totalSize))" : "Lossless · \(location)"
    }

    private func albumProvenanceRows(for album: LibraryTile) -> [ProvenanceFactRow] {
        let ytCount = album.items.filter { $0.entry.isYouTube }.count
        let qualityValue = album.isAllYouTube
            ? "YouTube · AAC 128 kbps"
            : (ytCount > 0 ? "Mixed · \(album.items.count - ytCount) library, \(ytCount) YouTube" : "Lossless / Library master")
        let sizeDetail = album.totalSize > 0
            ? "\(plural(album.items.count, "track", "tracks")) · \(bytes(album.totalSize))"
            : plural(album.items.count, "track", "tracks")
        return [
            ProvenanceFactRow(label: "Quality", value: qualityValue, detail: nil),
            ProvenanceFactRow(label: "Availability", value: album.isFullySaved ? "On device" : album.stateLabel, detail: sizeDetail),
            ProvenanceFactRow(
                label: "Origin",
                value: album.firstEntry.map { model.sourceName(forKey: $0.source) } ?? "Your library",
                detail: album.releases > 1 ? "\(album.releases) releases merged" : "Single release"
            )
        ]
    }

    private func albumTrackRow(row: TrackRow, index: Int, allTracks: [TrackRow], album: LibraryTile) -> some View {
        let diffArtist = !row.artist.isEmpty && row.artist != album.artist ? row.artist : nil
        let notSaved = row.entry.saved ? nil : whereLabel(for: row.entry)
        let copiesNote = row.copies > 1 ? "\(row.copies) copies" : nil
        let subtitle = [diffArtist, notSaved, copiesNote].compactMap { $0 }.joined(separator: " · ")

        return MusicTrackRowShell(
            row: row, index: index, list: allTracks, sourceLabel: album.displayName,
            rowIdentifier: "album.track.\(row.entry.key)", model: model, music: music
        ) { isCurrent in
            HStack(spacing: 12) {
                Group {
                    if isCurrent {
                        Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                            .font(.caption.weight(.bold)).foregroundStyle(PTColor.brand)
                    } else {
                        Text(row.track > 0 ? "\(row.track)" : row.number)
                            .font(.subheadline.monospacedDigit()).foregroundStyle(PTColor.dim)
                    }
                }
                .frame(width: 28, alignment: .trailing)

                VStack(alignment: .leading, spacing: 2) {
                    Text(row.title)
                        .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                        .foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink)
                        .lineLimit(2).multilineTextAlignment(.leading)
                    if !subtitle.isEmpty {
                        Text(subtitle).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
            }
            .padding(.vertical, 12)
        } menuContent: {
            Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: album.displayName) }
            Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: album.displayName) }
            if !row.entry.locked {
                if model.downloads[row.entry.key] != nil {
                    Button("Cancel download", systemImage: "xmark.circle", role: .destructive) { model.cancelDownload(row.entry.key) }
                } else {
                    Button("Download", systemImage: "arrow.down.circle") { model.download(row.entry) }
                }
            }
            if !row.entry.magnetURL.isEmpty { ShareLink("Share link", item: row.entry.magnetURL) }
            if model.canDelete(row.entry) {
                Button("Delete from channel", systemImage: "trash", role: .destructive) {
                    Task { await model.removeChannelEntry(row.entry.key) }
                }
            }
        }
    }
}

@MainActor
struct ArtistScreen: View {
    let artistName: String
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @State private var showAllTracks = false
    private let twoColumns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]

    private var artist: ArtistGroup? { model.catalog.artist(named: artistName) }

    var body: some View {
        ScrollView {
            if let artist {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Artist").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                        Text(artist.name).font(.title.weight(.bold)).foregroundStyle(PTColor.ink)
                        Text("\(plural(artist.albums.count, "album", "albums")) · \(plural(artist.tracks.count, "track", "tracks"))")
                            .font(.subheadline).foregroundStyle(PTColor.dim)

                        MusicCollectionActionRow(
                            playId: "artist.play",
                            shuffleId: "artist.shuffle",
                            moreId: nil,
                            onPlay: { music.playTrackList(artist.tracks, startIndex: 0, sourceLabel: artist.name, shuffleOn: false) },
                            onShuffle: { music.playTrackList(artist.tracks, startIndex: nil, sourceLabel: artist.name, shuffleOn: true) }
                        ) {
                            Button("Play next", systemImage: "text.insert") { music.playNext(artist.tracks, sourceLabel: artist.name) }
                            Button("Play last", systemImage: "text.append") { music.playLast(artist.tracks, sourceLabel: artist.name) }
                            Button("Search other relays", systemImage: "magnifyingglass") {
                                model.openSearch(query: artist.name, askRelays: true)
                            }
                        }
                        .padding(.top, 6)
                    }

                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Albums")
                        LazyVGrid(columns: twoColumns, spacing: 18) {
                            ForEach(artist.albums) { album in
                                AlbumTileCard(album: album, model: model, music: music, width: nil, onNavigate: onNavigate)
                            }
                        }
                    }

                    if !artist.tracks.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            PTSectionHeader(title: "Tracks")
                            let displayed = showAllTracks ? artist.tracks : Array(artist.tracks.prefix(8))
                            LazyVStack(spacing: 0) {
                                ForEach(Array(displayed.enumerated()), id: \.element.id) { idx, row in
                                    ListenTrackRow(
                                        row: row, index: idx, list: artist.tracks, sourceLabel: artist.name,
                                        model: model, music: music, onOpenAlbum: { onNavigate(.album(row.albumKey)) }
                                    )
                                    PTDivider()
                                }
                            }
                            if !showAllTracks && artist.tracks.count > 8 {
                                Button("Show all \(artist.tracks.count)") { showAllTracks = true }
                                    .buttonStyle(PTQuietButtonStyle(compact: true))
                                    .padding(.top, 6)
                                    .accessibilityIdentifier("artist.showAllTracks")
                            }
                        }
                    }
                }
                .padding(16)
                .padding(.bottom, 100)
            } else {
                Text("This artist is no longer in your library.").foregroundStyle(PTColor.dim).padding(24)
            }
        }
        .background(PTColor.bg)
        .navigationTitle(artistName)
        .navigationBarTitleDisplayMode(.inline)
    }
}
