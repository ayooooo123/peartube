import SwiftUI

enum ListenSection: String, CaseIterable, Identifiable {
    case forYou = "For You"
    case liked = "Liked"
    case albums = "Albums"
    case artists = "Artists"
    case tracks = "Tracks"

    var id: String { rawValue }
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

    private var filteredAlbums: [LibraryTile] {
        savedOnly ? model.catalog.albums.filter(\.isFullySaved) : model.catalog.albums
    }

    private var filteredArtists: [ArtistGroup] {
        guard savedOnly else { return model.catalog.artists }
        return model.catalog.artists.compactMap { artist in
            let savedAlbums = artist.albums.filter(\.isFullySaved)
            guard !savedAlbums.isEmpty else { return nil }
            let keys = Set(savedAlbums.map(\.key))
            return ArtistGroup(id: artist.id, name: artist.name, albums: savedAlbums, tracks: artist.tracks.filter { keys.contains($0.albumKey) })
        }
    }

    private var filteredTracks: [TrackRow] {
        model.catalog.sortedTracks(filter: trackFilter, sortBy: sortField, ascending: sortAscending, savedOnly: savedOnly)
    }

    private var quickPickItems: [QuickPickItem] {
        buildQuickPickItems(
            catalog: model.catalog,
            discoverTracks: model.listenDiscoverTracks,
            selectedMood: model.listenDiscoverGenre
        )
    }

    private var activePlayList: [TrackRow] {
        switch section {
        case .forYou, .albums:
            return filteredAlbums.flatMap { model.catalog.tracks(forAlbum: $0) }
        case .liked:
            return model.likedSongs.compactMap { $0.resolvePlayableTrack(in: model.catalog) }
        case .artists:
            return filteredArtists.flatMap(\.tracks)
        case .tracks:
            return filteredTracks
        }
    }

    private var activeSourceLabel: String {
        switch section {
        case .forYou, .albums, .artists:
            return "Library"
        case .liked:
            return "Liked Songs"
        case .tracks:
            return trackFilter.isEmpty ? "Tracks" : "Tracks · \(trackFilter)"
        }
    }

    private var waitingPausedTrack: TrackRow? {
        guard let cur = music.currentTrack, !music.isPlaying else { return nil }
        return cur
    }

    private let twoColumns = [GridItem(.flexible(), spacing: 14), GridItem(.flexible(), spacing: 14)]

    private var hasLibraryMusic: Bool {
        !model.catalog.albums.isEmpty || !model.catalog.tracks.isEmpty
    }

    private var hasAnyMusic: Bool {
        hasLibraryMusic
            || !model.likedSongs.isEmpty
            || !model.recentSongs.isEmpty
            || (!model.settings.privateRouting && (!model.listenDiscoverTracks.isEmpty || model.listenDiscoverBusy))
    }

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 10) {
                HStack(alignment: .center, spacing: 10) {
                    Text("Listen")
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer(minLength: 8)
                    if hasLibraryMusic {
                        Button {
                            if waitingPausedTrack != nil {
                                music.togglePlayPause()
                            } else {
                                music.playTrackList(activePlayList, startIndex: 0, sourceLabel: activeSourceLabel, shuffleOn: false)
                            }
                        } label: {
                            Image(systemName: "play.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.pearlInk)
                                .frame(width: 34, height: 34)
                                .background(PTColor.pearl, in: Circle())
                        }
                        .buttonStyle(.plain)
                        .disabled(activePlayList.isEmpty && waitingPausedTrack == nil)
                        .accessibilityLabel(waitingPausedTrack != nil ? "Resume" : "Play all")
                        .accessibilityIdentifier("listen.playAll")

                        Button {
                            music.playTrackList(activePlayList, startIndex: nil, sourceLabel: activeSourceLabel, shuffleOn: true)
                        } label: {
                            Image(systemName: "shuffle")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .frame(width: 34, height: 34)
                                .background(PTColor.surface, in: Circle())
                                .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(activePlayList.isEmpty)
                        .accessibilityLabel("Shuffle")
                        .accessibilityIdentifier("listen.shuffle")

                        Button {
                            savedOnly.toggle()
                        } label: {
                            Image(systemName: savedOnly ? "arrow.down.circle.fill" : "arrow.down.circle")
                                .font(.body)
                                .foregroundStyle(savedOnly ? PTColor.brandRing : PTColor.dim)
                                .frame(width: 34, height: 34)
                                .background(PTColor.surface, in: Circle())
                                .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Saved on this device")
                        .accessibilityIdentifier("listen.saved")
                    }
                    PTStatusDotButton(model: model)
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)

                // Symmetrical top pill strip: For You · Liked · Albums · Artists · Tracks
                listenScopeStrip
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

    private var listenScopeStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(ListenSection.allCases) { item in
                    let active = section == item
                    let likedCount = model.likedSongs.count
                    let label = (item == .liked && likedCount > 0) ? "Liked · \(likedCount)" : item.rawValue
                    Button {
                        section = item
                    } label: {
                        HStack(spacing: 4) {
                            if item == .liked {
                                Image(systemName: (active || likedCount > 0) ? "heart.fill" : "heart")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(active ? PTColor.pearlInk : (likedCount > 0 ? PTColor.brandHover : PTColor.dim))
                            }
                            Text(label)
                                .font(.system(size: 13, weight: active ? .semibold : .medium))
                                .foregroundStyle(active ? PTColor.pearlInk : PTColor.ink.opacity(0.84))
                                .lineLimit(1)
                        }
                        .padding(.horizontal, 11)
                        .frame(height: 32)
                        .background(active ? PTColor.pearl : Color.clear, in: Capsule())
                        .overlay(Capsule().strokeBorder(active ? PTColor.pearl : PTColor.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                    .accessibilityIdentifier("listen.section.\(item.rawValue.lowercased().replacingOccurrences(of: " ", with: ""))")
                }
            }
            .padding(.horizontal, 14)
        }
    }

    @ViewBuilder
    private var sectionBody: some View {
        switch section {
        case .forYou:
            forYouBody
        case .liked:
            LikedSongsContent(
                model: model,
                music: music,
                onNavigate: onNavigate,
                isStandaloneScreen: false,
                onExploreMusic: { section = .forYou }
            )
        case .albums:
            albumsBody
        case .artists:
            artistsBody
        case .tracks:
            tracksBody
        }
    }

    // MARK: - For You Hub

    private var forYouBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                LikedSongsQuickHeroCard(
                    count: model.likedSongs.count,
                    onOpen: { onNavigate(.likedSongs) },
                    onPlay: {
                        model.playSavedSongs(model.likedSongs, startIndex: 0, sourceLabel: "Liked Songs", shuffle: false)
                    },
                    onShuffle: {
                        model.playSavedSongs(model.likedSongs, startIndex: nil, sourceLabel: "Liked Songs", shuffle: true)
                    }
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
                        onSelectMood: { mood in
                            Task { await model.loadListenDiscover(genre: mood, force: true) }
                        },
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

                if !model.recentSongs.isEmpty {
                    ListenAgainShelf(
                        title: "Listen Again",
                        songs: model.recentSongs,
                        likedIds: likedIds,
                        activeTrackId: activeTrackId,
                        model: model,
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
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Albums", actionTitle: "See all") {
                            section = .albums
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
            }
            .padding(.top, 14)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .refreshable {
            await model.refresh()
            await model.loadListenDiscover(force: true)
        }
    }

    // MARK: - Albums Tab

    private var albumsBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if !model.catalog.albums.isEmpty {
                    HStack {
                        PTChipButton(title: "Saved on device", selected: savedOnly) {
                            savedOnly.toggle()
                        }
                        Spacer()
                        Text(plural(filteredAlbums.count, "album", "albums"))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(PTColor.dim)
                    }
                }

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
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .refreshable { await model.refresh() }
    }

    // MARK: - Artists Tab

    private var artistsBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                if filteredArtists.isEmpty {
                    emptyListenState(savedOnly ? "No artists with saved albums yet." : "No artists in your library yet.")
                } else {
                    LazyVGrid(columns: twoColumns, spacing: 18) {
                        ForEach(filteredArtists) { artist in
                            Button { onNavigate(.artist(artist.name)) } label: {
                                VStack(alignment: .leading, spacing: 8) {
                                    ArtistSleeveStack(albums: artist.albums)
                                    Text(artist.name)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PTColor.ink)
                                        .lineLimit(1)
                                    Text(plural(artist.albums.count, "album", "albums"))
                                        .font(.caption)
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("listen.artist.\(artist.id)")
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .refreshable { await model.refresh() }
    }

    // MARK: - Tracks Tab

    private var tracksBody: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if !model.catalog.tracks.isEmpty {
                    tracksToolbar
                    if filteredTracks.isEmpty {
                        emptyListenState(trackFilter.isEmpty ? "No tracks in your library yet." : "No tracks match \"\(trackFilter)\".")
                    } else {
                        let list = filteredTracks
                        LazyVStack(spacing: 0) {
                            ForEach(Array(list.enumerated()), id: \.element.id) { idx, row in
                                ListenTrackRow(
                                    row: row,
                                    index: idx,
                                    list: list,
                                    sourceLabel: trackFilter.isEmpty ? "All tracks" : "Tracks · \(trackFilter)",
                                    model: model,
                                    music: music,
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
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .refreshable {
            await model.refresh()
            await model.loadListenDiscover(force: true)
        }
    }

    private func listenDiscoverRow(_ track: SourceCandidate) -> some View {
        let isSoundCloud = track.source.lowercased() == "soundcloud"
        let sourceKind: MediaSourceKind = isSoundCloud ? .soundcloud : .youtube
        let state = model.saveStates[track.id] ?? .idle
        let liked = model.isLiked(candidate: track, source: sourceKind)
        let seed = CatalogText.sleeveHash("\(track.displayAuthor)|\(track.title)|\(track.id)")

        return HStack(spacing: 10) {
            Button {
                Task { await model.playSourceCandidate(track, source: sourceKind, audioOnly: true) }
            } label: {
                HStack(spacing: 12) {
                    SongArtworkThumbnail(
                        hue: Int(seed % 360),
                        seed: seed,
                        monogram: CatalogText.monogram(track.title),
                        artURL: track.thumbnail.flatMap { model.discoverImageURL($0) },
                        cornerRadius: 8
                    )
                    .frame(width: 46, height: 46)

                    VStack(alignment: .leading, spacing: 3) {
                        Text(track.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        let parts = [
                            track.displayAuthor.isEmpty ? nil : track.displayAuthor,
                            track.length.flatMap { $0 > 0 ? clock($0 * 1000) : nil }
                        ].compactMap { $0 }
                        Text(parts.isEmpty ? sourceKind.label : parts.joined(separator: " · "))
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

            LikeSongButton(liked: liked, touchSize: 44, iconSize: 18) {
                _ = model.toggleLike(candidate: track, source: sourceKind)
            }

            Menu {
                Button("Play now", systemImage: "play.fill") {
                    Task { await model.playSourceCandidate(track, source: sourceKind, audioOnly: true) }
                }
                Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") {
                    Task {
                        if isSoundCloud {
                            await model.mirrorSoundCloudTrack(track)
                        } else {
                            await model.mirrorYouTubeTrack(track)
                        }
                    }
                }
                .disabled(state == .saving)
            } label: {
                Group {
                    if state == .saving {
                        ProgressView().controlSize(.mini).tint(PTColor.brandHover)
                    } else if case .saved = state {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(PTColor.ok)
                    } else {
                        Image(systemName: "ellipsis").foregroundStyle(PTColor.dim)
                    }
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
                Image(systemName: "line.3.horizontal.decrease")
                    .foregroundStyle(PTColor.dim)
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
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))

            Menu {
                ForEach(TrackSortField.allCases) { field in
                    Button {
                        if sortField == field {
                            sortAscending.toggle()
                        } else {
                            sortField = field
                            sortAscending = (field != .size && field != .quality)
                        }
                    } label: {
                        if sortField == field {
                            Label(field.rawValue, systemImage: "checkmark")
                        } else {
                            Text(field.rawValue)
                        }
                    }
                }
            } label: {
                HStack(spacing: 4) {
                    Text(sortField == .library ? "Order" : sortField.rawValue)
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down").font(.caption2)
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(PTColor.ink)
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
            }
            .accessibilityLabel("Sort tracks: \(sortField.rawValue)")
            .accessibilityIdentifier("listen.tracks.sort")

            Button {
                sortAscending.toggle()
            } label: {
                Image(systemName: sortAscending ? "arrow.up" : "arrow.down")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .frame(width: 38, height: 38)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .accessibilityLabel(sortAscending ? "Ascending order" : "Descending order")
            .accessibilityIdentifier("listen.tracks.sortDirection")
        }
    }

    private func emptyListenState(_ message: String) -> some View {
        VStack(spacing: 12) {
            ZStack {
                RoundedRectangle(cornerRadius: 22)
                    .fill(PTColor.raised)
                    .frame(width: 68, height: 68)
                Image(systemName: "music.note.list")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
            }
            Text(message)
                .font(.callout)
                .foregroundStyle(PTColor.dim)
                .multilineTextAlignment(.center)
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

/// Reusable borderless optical-framed album sleeve tile (zero corner play overlays — Craft Constitution Law 1).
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
                    hue: album.hue,
                    seed: album.seed,
                    monogram: album.monogramText,
                    cornerRadius: 10,
                    isActive: isPlayingThisAlbum
                )

                VStack(alignment: .leading, spacing: 2) {
                    Text(album.displayName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(music.currentTrack?.albumKey == album.key ? PTColor.brandHover : PTColor.ink)
                        .lineLimit(1)
                    Text(album.artist.isEmpty ? "Unknown artist" : album.artist)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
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
                let tracks = model.catalog.tracks(forAlbum: album)
                if music.currentTrack?.albumKey == album.key {
                    music.togglePlayPause()
                } else {
                    music.playTrackList(tracks, startIndex: 0, sourceLabel: album.displayName)
                }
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
private struct ListenTrackRow: View {
    let row: TrackRow
    let index: Int
    let list: [TrackRow]
    let sourceLabel: String
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onOpenAlbum: () -> Void

    private var isCurrent: Bool { music.isCurrentTrack(row.entry.key) }

    var body: some View {
        HStack(spacing: 8) {
            Button {
                if isCurrent {
                    music.togglePlayPause()
                } else {
                    music.playTrackList(list, startIndex: index, sourceLabel: sourceLabel)
                }
            } label: {
                HStack(spacing: 12) {
                    SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 6, isActive: isCurrent)
                        .frame(width: 42, height: 42)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.title)
                            .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                            .foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink)
                            .lineLimit(1)
                        Text("\(row.displayArtist) · \(row.albumTitle)")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    VStack(alignment: .trailing, spacing: 2) {
                        if isCurrent {
                            Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                                .font(.caption)
                                .foregroundStyle(PTColor.brand)
                        }
                        if let quality = row.qualityLabel {
                            Text(quality)
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(row.entry.isYouTube ? PTColor.warn : PTColor.dim)
                                .lineLimit(1)
                        }
                    }
                }
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("listen.track.\(row.entry.key)")

            LikeSongButton(
                liked: model.isLiked(track: row),
                touchSize: 44,
                iconSize: 18,
                identifier: "listen.track.like.\(row.entry.key)",
                onToggle: { _ = model.toggleLike(track: row) }
            )

            Menu {
                Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: row.albumTitle) }
                Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: row.albumTitle) }
                Button("Open album", systemImage: "square.stack") { onOpenAlbum() }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 32, height: 44)
            }
            .accessibilityLabel("More actions for \(row.title)")
        }
    }
}

// MARK: - Album Detail Screen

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
                    // Header
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(alignment: .top, spacing: 16) {
                            SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 12)
                                .frame(width: 128, height: 128)

                            VStack(alignment: .leading, spacing: 6) {
                                Text("Album")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.dim)
                                Text(album.displayName)
                                    .font(.title3.weight(.bold))
                                    .foregroundStyle(PTColor.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                                if !album.artist.isEmpty {
                                    Button(album.artist) { onNavigate(.artist(album.artist)) }
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PTColor.brandRing)
                                        .accessibilityIdentifier("album.artistLink")
                                }
                                Text(album.lineText)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(PTColor.dim)
                            }
                        }

                        // Primary actions
                        HStack(spacing: 10) {
                            Button {
                                music.playTrackList(tracks, startIndex: 0, sourceLabel: album.displayName, shuffleOn: false)
                            } label: {
                                Label("Play", systemImage: "play.fill")
                            }
                            .buttonStyle(PTHeroPrimaryButtonStyle(compact: false))
                            .accessibilityIdentifier("album.play")

                            Button {
                                music.playTrackList(tracks, startIndex: nil, sourceLabel: album.displayName, shuffleOn: true)
                            } label: {
                                Label("Shuffle", systemImage: "shuffle")
                            }
                            .buttonStyle(PTQuietButtonStyle())
                            .accessibilityIdentifier("album.shuffle")

                            Menu {
                                Button("Play next", systemImage: "text.insert") { music.playNext(tracks, sourceLabel: album.displayName) }
                                Button("Play last", systemImage: "text.append") { music.playLast(tracks, sourceLabel: album.displayName) }
                                if let uri = album.firstEntry?.magnetURL, !uri.isEmpty {
                                    ShareLink("Share link", item: uri)
                                    Button("Show sharing QR", systemImage: "qrcode") { model.shareURI = uri }
                                }
                                if let first = album.firstEntry, model.canDelete(first) {
                                    Button("Delete album from channel", systemImage: "trash", role: .destructive) {
                                        Task {
                                            for key in album.keys { await model.removeChannelEntry(key) }
                                        }
                                    }
                                }
                            } label: {
                                Image(systemName: "ellipsis")
                                    .foregroundStyle(PTColor.ink)
                                    .frame(width: 42, height: 42)
                                    .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                            }
                            .accessibilityLabel("More")
                            .accessibilityIdentifier("album.more")
                        }

                        // Wave 1 #1: Calm Provenance Truth Line under primary CTA
                        CalmProvenanceLine(
                            summary: albumProvenanceSummary(for: album),
                            accent: album.isAllYouTube ? PTColor.warn : (album.isFullySaved ? PTColor.ok : PTColor.dim),
                            identifier: "album.provenance"
                        ) {
                            showProvenanceSheet = true
                        }
                    }

                    PTDivider()

                    // Tracklist
                    let discs = Array(Set(tracks.map(\.disc))).sorted()
                    LazyVStack(alignment: .leading, spacing: 0) {
                        if discs.count > 1 {
                            ForEach(discs, id: \.self) { disc in
                                Text("Disc \(disc)")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.dim)
                                    .padding(.top, 12)
                                    .padding(.bottom, 6)
                                let discTracks = tracks.filter { $0.disc == disc }
                                ForEach(discTracks) { row in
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

                    // More by artist
                    if !moreByArtist.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            PTSectionHeader(title: "More by \(album.artist)")
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(alignment: .top, spacing: 14) {
                                    ForEach(moreByArtist) { sibling in
                                        AlbumTileCard(album: sibling, model: model, music: music, width: 136, onNavigate: onNavigate)
                                    }
                                }
                            }
                        }
                        .padding(.top, 8)
                    }
                }
                .padding(16)
                .padding(.bottom, 100)
            } else {
                Text("This album is no longer in your library.")
                    .foregroundStyle(PTColor.dim)
                    .padding(24)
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
        if album.isAllYouTube {
            let loc = album.isFullySaved ? "On device" : "YouTube · AAC 128"
            return album.isFullySaved ? "YouTube · On device" : loc
        }
        if ytCount > 0 && nonYtCount > 0 {
            return "\(nonYtCount) library · \(ytCount) YouTube"
        }
        let tier = "Lossless"
        let location = album.isFullySaved ? "On device" : (album.saved > 0 ? "\(album.saved) of \(album.items.count) on device" : "On the network")
        if !album.isFullySaved && album.totalSize > 0 {
            return "\(location) · \(bytes(album.totalSize))"
        }
        return "\(tier) · \(location)"
    }

    private func albumProvenanceRows(for album: LibraryTile) -> [ProvenanceFactRow] {
        let ytCount = album.items.filter { $0.entry.isYouTube }.count
        let qualityValue: String = {
            if album.isAllYouTube { return "YouTube · AAC 128 kbps" }
            if ytCount > 0 { return "Mixed · \(album.items.count - ytCount) library, \(ytCount) YouTube" }
            return "Lossless / Library master"
        }()
        let availabilityValue = album.isFullySaved ? "On device" : album.stateLabel
        let sizeDetail = album.totalSize > 0 ? "\(plural(album.items.count, "track", "tracks")) · \(bytes(album.totalSize))" : plural(album.items.count, "track", "tracks")
        let originName = album.firstEntry.map { model.sourceName(forKey: $0.source) } ?? "Your library"
        let releasesDetail = album.releases > 1 ? "\(album.releases) releases merged" : "Single release"
        return [
            ProvenanceFactRow(label: "Quality", value: qualityValue, detail: nil),
            ProvenanceFactRow(label: "Availability", value: availabilityValue, detail: sizeDetail),
            ProvenanceFactRow(label: "Origin", value: originName, detail: releasesDetail)
        ]
    }

    private func albumTrackRow(row: TrackRow, index: Int, allTracks: [TrackRow], album: LibraryTile) -> some View {
        let isCurrent = music.isCurrentTrack(row.entry.key)
        let diffArtist = !row.artist.isEmpty && row.artist != album.artist ? row.artist : nil
        let notSaved = row.entry.saved ? nil : whereLabel(for: row.entry)
        let copiesNote = row.copies > 1 ? "\(row.copies) copies" : nil
        let subtitle = [diffArtist, notSaved, copiesNote].compactMap { $0 }.joined(separator: " · ")

        return HStack(spacing: 8) {
            Button {
                if isCurrent {
                    music.togglePlayPause()
                } else {
                    music.playTrackList(allTracks, startIndex: index, sourceLabel: album.displayName)
                }
            } label: {
                HStack(spacing: 12) {
                    Group {
                        if isCurrent {
                            Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.brand)
                        } else {
                            Text(row.track > 0 ? "\(row.track)" : row.number)
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(PTColor.dim)
                        }
                    }
                    .frame(width: 28, alignment: .trailing)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.title)
                            .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                            .foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                    }
                    Spacer(minLength: 8)
                }
                .padding(.vertical, 12)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("album.track.\(row.entry.key)")

            LikeSongButton(
                liked: model.isLiked(track: row),
                touchSize: 44,
                iconSize: 18,
                identifier: "listen.track.like.\(row.entry.key)",
                onToggle: { _ = model.toggleLike(track: row) }
            )

            Menu {
                Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: album.displayName) }
                Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: album.displayName) }
                if !row.entry.locked {
                    if model.downloads[row.entry.key] != nil {
                        Button("Cancel download", systemImage: "xmark.circle", role: .destructive) { model.cancelDownload(row.entry.key) }
                    } else {
                        Button("Download", systemImage: "arrow.down.circle") { model.download(row.entry) }
                    }
                }
                if !row.entry.magnetURL.isEmpty {
                    ShareLink("Share link", item: row.entry.magnetURL)
                }
                if model.canDelete(row.entry) {
                    Button("Delete from channel", systemImage: "trash", role: .destructive) {
                        Task { await model.removeChannelEntry(row.entry.key) }
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 32, height: 44)
            }
            .accessibilityLabel("More actions for \(row.title)")
        }
    }
}

// MARK: - Artist Detail Screen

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
                        Text("Artist")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.dim)
                        Text(artist.name)
                            .font(.title.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                        Text("\(plural(artist.albums.count, "album", "albums")) · \(plural(artist.tracks.count, "track", "tracks"))")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)

                        HStack(spacing: 10) {
                            Button {
                                music.playTrackList(artist.tracks, startIndex: 0, sourceLabel: artist.name, shuffleOn: false)
                            } label: {
                                Label("Play", systemImage: "play.fill")
                            }
                            .buttonStyle(PTHeroPrimaryButtonStyle(compact: false))
                            .accessibilityIdentifier("artist.play")

                            Button {
                                music.playTrackList(artist.tracks, startIndex: nil, sourceLabel: artist.name, shuffleOn: true)
                            } label: {
                                Label("Shuffle", systemImage: "shuffle")
                            }
                            .buttonStyle(PTQuietButtonStyle())
                            .accessibilityIdentifier("artist.shuffle")

                            Menu {
                                Button("Play next", systemImage: "text.insert") { music.playNext(artist.tracks, sourceLabel: artist.name) }
                                Button("Play last", systemImage: "text.append") { music.playLast(artist.tracks, sourceLabel: artist.name) }
                                Button("Search other relays", systemImage: "magnifyingglass") {
                                    model.openSearch(query: artist.name, askRelays: true)
                                }
                            } label: {
                                Image(systemName: "ellipsis")
                                    .foregroundStyle(PTColor.ink)
                                    .frame(width: 42, height: 42)
                                    .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                            }
                            .accessibilityLabel("More")
                        }
                        .padding(.top, 6)
                    }

                    // Albums
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Albums")
                        LazyVGrid(columns: twoColumns, spacing: 18) {
                            ForEach(artist.albums) { album in
                                AlbumTileCard(album: album, model: model, music: music, width: nil, onNavigate: onNavigate)
                            }
                        }
                    }

                    // Tracks (first 8 + Show all N)
                    if !artist.tracks.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            PTSectionHeader(title: "Tracks")
                            let displayed = showAllTracks ? artist.tracks : Array(artist.tracks.prefix(8))
                            LazyVStack(spacing: 0) {
                                ForEach(Array(displayed.enumerated()), id: \.element.id) { idx, row in
                                    ListenTrackRow(
                                        row: row,
                                        index: idx,
                                        list: artist.tracks,
                                        sourceLabel: artist.name,
                                        model: model,
                                        music: music,
                                        onOpenAlbum: { onNavigate(.album(row.albumKey)) }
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
                Text("This artist is no longer in your library.")
                    .foregroundStyle(PTColor.dim)
                    .padding(24)
            }
        }
        .background(PTColor.bg)
        .navigationTitle(artistName)
        .navigationBarTitleDisplayMode(.inline)
    }
}
