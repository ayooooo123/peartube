import SwiftUI

private enum LikedSortOption: String, CaseIterable, Identifiable {
    case recent = "Recently liked"
    case title = "Title"
    case artist = "Artist"
    case album = "Album"

    var id: String { rawValue }
}

private enum LikedFacetOption: String, CaseIterable, Identifiable {
    case all = "All"
    case library = "In library"
    case streaming = "Streaming"

    var id: String { rawValue }
}

@MainActor
struct LikedSongsScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack(alignment: .top) {
            PTColor.bg.ignoresSafeArea()
            LinearGradient(
                stops: [
                    .init(color: PTColor.brand.opacity(0.16), location: 0.0),
                    .init(color: PTColor.brand.opacity(0.04), location: 0.55),
                    .init(color: .clear, location: 1.0)
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 260)
            .ignoresSafeArea(edges: .top)
            .allowsHitTesting(false)

            LikedSongsContent(
                model: model,
                music: music,
                onNavigate: onNavigate,
                isStandaloneScreen: true,
                onBack: { dismiss() },
                onExploreMusic: {
                    dismiss()
                    model.room = .listen
                }
            )
        }
        .toolbar(.hidden, for: .navigationBar)
    }
}

/// Reusable Liked Songs view used by `LikedSongsScreen`, Home's `Liked` scope, and Listen's `Liked` tab.
@MainActor
struct LikedSongsContent: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void
    var isStandaloneScreen: Bool = false
    var onBack: (() -> Void)? = nil
    var onExploreMusic: (() -> Void)? = nil

    @State private var filterQuery = ""
    @State private var sortOption: LikedSortOption = .recent
    @State private var facet: LikedFacetOption = .all
    @State private var selectedArtist: String? = nil
    @State private var undoRemoved: SavedSongRecord? = nil
    @State private var undoTask: Task<Void, Never>? = nil

    private var libraryKeys: Set<String> {
        Set(model.catalog.tracks.map(\.entry.key))
    }

    private var librarySigs: Set<String> {
        Set(model.catalog.tracks.map { "\(CatalogText.fold($0.artist))|\(CatalogText.fold($0.title))" })
    }

    private func isInLibrary(_ song: SavedSongRecord) -> Bool {
        if !song.entryKey.isEmpty && libraryKeys.contains(song.entryKey) {
            return true
        }
        let sig = "\(CatalogText.fold(song.artist))|\(CatalogText.fold(song.title))"
        return sig != "|" && librarySigs.contains(sig)
    }

    private var inLibraryCount: Int {
        model.likedSongs.filter { isInLibrary($0) }.count
    }

    private var topArtists: [String] {
        var counts: [String: Int] = [:]
        for song in model.likedSongs {
            let trimmed = song.artist.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { counts[trimmed, default: 0] += 1 }
        }
        return counts.sorted { a, b in
            if a.value != b.value { return a.value > b.value }
            return a.key.localizedCaseInsensitiveCompare(b.key) == .orderedAscending
        }
        .prefix(5)
        .map(\.key)
    }

    private var visibleSongs: [SavedSongRecord] {
        let needle = CatalogText.fold(filterQuery)
        let filtered = model.likedSongs.filter { song in
            let matchesFacet: Bool = {
                switch facet {
                case .all: return true
                case .library: return isInLibrary(song)
                case .streaming: return !isInLibrary(song)
                }
            }()
            let matchesArtist = selectedArtist == nil || song.artist.caseInsensitiveCompare(selectedArtist ?? "") == .orderedSame
            let matchesQuery = needle.isEmpty
                || CatalogText.fold(song.title).contains(needle)
                || CatalogText.fold(song.artist).contains(needle)
                || CatalogText.fold(song.album).contains(needle)
            return matchesFacet && matchesArtist && matchesQuery
        }

        switch sortOption {
        case .recent:
            return filtered.sorted { $0.timestampMs > $1.timestampMs }
        case .title:
            return filtered.sorted { $0.title.localizedCaseInsensitiveCompare($1.title) == .orderedAscending }
        case .artist:
            return filtered.sorted { a, b in
                let cmp = a.artist.localizedCaseInsensitiveCompare(b.artist)
                if cmp != .orderedSame { return cmp == .orderedAscending }
                return a.title.localizedCaseInsensitiveCompare(b.title) == .orderedAscending
            }
        case .album:
            return filtered.sorted { a, b in
                let cmp = a.album.localizedCaseInsensitiveCompare(b.album)
                if cmp != .orderedSame { return cmp == .orderedAscending }
                return a.title.localizedCaseInsensitiveCompare(b.title) == .orderedAscending
            }
        }
    }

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

    var body: some View {
        ZStack(alignment: .bottom) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    headerSection
                        .padding(.horizontal, 16)
                        .padding(.top, isStandaloneScreen ? 6 : 4)
                        .padding(.bottom, 14)

                    if model.likedSongs.count >= 4 {
                        filterAndFacetsSection
                            .padding(.bottom, 10)
                    }

                    if model.likedSongs.isEmpty {
                        emptyStateView
                            .padding(.horizontal, 28)
                            .padding(.vertical, 36)
                    } else if visibleSongs.isEmpty {
                        noMatchView
                            .padding(.horizontal, 28)
                            .padding(.vertical, 32)
                    } else {
                        let list = visibleSongs
                        ForEach(Array(list.enumerated()), id: \.element.id) { idx, song in
                            likedSongRow(song: song, index: idx, list: list)
                            PTDivider()
                                .padding(.horizontal, 16)
                        }
                    }
                }
                .padding(.bottom, undoRemoved != nil ? 176 : 120)
            }

            if let removed = undoRemoved {
                undoToast(removed)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy(duration: 0.22), value: undoRemoved?.id)
        .onDisappear {
            undoTask?.cancel()
        }
    }

    private var headerSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let onBack {
                HStack {
                    Button(action: onBack) {
                        Image(systemName: "chevron.left")
                            .font(.headline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(width: 40, height: 40)
                            .background(PTColor.surface, in: Circle())
                            .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Back")
                    .accessibilityIdentifier("liked.back")

                    Spacer()

                    if model.likedSongs.count > 1 {
                        sortMenuPill
                    }
                }
            }

            HStack(spacing: 14) {
                LikedSongsEmblem(
                    size: isStandaloneScreen ? 84 : 68,
                    cornerRadius: 16,
                    iconSize: isStandaloneScreen ? 34 : 28
                )
                VStack(alignment: .leading, spacing: 3) {
                    Text("COLLECTION")
                        .font(.system(size: 10.5, weight: .semibold))
                        .tracking(1.3)
                        .foregroundStyle(PTColor.brandHover)
                    Text("Liked Songs")
                        .font(isStandaloneScreen ? .title.weight(.bold) : .title2.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    Text(factsLine)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
            }

            if !model.likedSongs.isEmpty {
                HStack(spacing: 10) {
                    Button {
                        model.playSavedSongs(visibleSongs, startIndex: 0, sourceLabel: "Liked Songs", shuffle: false)
                    } label: {
                        Label("Play", systemImage: "play.fill")
                            .font(.subheadline.weight(.bold))
                            .foregroundStyle(PTColor.pearlInk)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.pearl, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(visibleSongs.isEmpty)
                    .accessibilityIdentifier("liked.play")

                    Button {
                        model.playSavedSongs(visibleSongs, startIndex: nil, sourceLabel: "Liked Songs", shuffle: true)
                    } label: {
                        Label("Shuffle", systemImage: "shuffle")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.raised, in: Capsule())
                            .overlay(Capsule().strokeBorder(PTColor.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(visibleSongs.isEmpty)
                    .accessibilityIdentifier("liked.shuffle")

                    if onBack == nil && model.likedSongs.count > 1 {
                        sortMenuCircle
                    }
                }
            }
        }
    }

    private var factsLine: String {
        let total = model.likedSongs.count
        let streamingCount = max(0, total - inLibraryCount)
        var parts = [plural(total, "song", "songs")]
        if inLibraryCount > 0 { parts.append("\(inLibraryCount) in library") }
        if streamingCount > 0 && inLibraryCount > 0 { parts.append("\(streamingCount) streaming") }
        return parts.joined(separator: " · ")
    }

    private var sortMenuPill: some View {
        Menu {
            ForEach(LikedSortOption.allCases) { option in
                Button {
                    sortOption = option
                } label: {
                    if sortOption == option {
                        Label(option.rawValue, systemImage: "checkmark")
                    } else {
                        Text(option.rawValue)
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.up.arrow.down")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                Text(sortOption.rawValue)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PTColor.ink)
            }
            .padding(.horizontal, 12)
            .frame(height: 34)
            .background(PTColor.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(PTColor.line, lineWidth: 1))
        }
        .accessibilityLabel("Sort liked songs")
        .accessibilityIdentifier("liked.sort")
    }

    private var sortMenuCircle: some View {
        Menu {
            ForEach(LikedSortOption.allCases) { option in
                Button {
                    sortOption = option
                } label: {
                    if sortOption == option {
                        Label(option.rawValue, systemImage: "checkmark")
                    } else {
                        Text(option.rawValue)
                    }
                }
            }
        } label: {
            Image(systemName: "arrow.up.arrow.down")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(PTColor.ink)
                .frame(width: 44, height: 44)
                .background(PTColor.raised, in: Circle())
                .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
        }
        .accessibilityLabel("Sort liked songs")
        .accessibilityIdentifier("liked.sort")
    }

    private var filterAndFacetsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                TextField("Filter liked songs…", text: $filterQuery)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(PTColor.ink)
                    .accessibilityIdentifier("liked.filter")
                if !filterQuery.isEmpty {
                    Button { filterQuery = "" } label: {
                        Image(systemName: "xmark.circle.fill")
                            .foregroundStyle(PTColor.dim)
                    }
                    .accessibilityLabel("Clear filter")
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 40)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control, style: .continuous).strokeBorder(PTColor.line, lineWidth: 1))
            .padding(.horizontal, 16)

            let showSourceFacets = inLibraryCount > 0 && inLibraryCount < model.likedSongs.count
            if showSourceFacets || topArtists.count >= 2 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if showSourceFacets {
                            ForEach(LikedFacetOption.allCases) { f in
                                let active = facet == f && selectedArtist == nil
                                likedFacetPill(label: f.rawValue, selected: active) {
                                    facet = f
                                    selectedArtist = nil
                                }
                            }
                        }
                        ForEach(topArtists, id: \.self) { artist in
                            let active = selectedArtist?.caseInsensitiveCompare(artist) == .orderedSame
                            likedFacetPill(label: active ? "\(artist) ×" : artist, selected: active) {
                                selectedArtist = active ? nil : artist
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }
        }
    }

    private func likedFacetPill(label: String, selected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.caption.weight(selected ? .semibold : .medium))
                .foregroundStyle(selected ? PTColor.pearlInk : PTColor.dim)
                .padding(.horizontal, 12)
                .frame(height: 30)
                .background(selected ? PTColor.pearl : Color.clear, in: Capsule())
                .overlay(Capsule().strokeBorder(selected ? PTColor.pearl : PTColor.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private func likedSongRow(song: SavedSongRecord, index: Int, list: [SavedSongRecord]) -> some View {
        let isPlaying = song.id == activeTrackId
        let inLib = isInLibrary(song)
        let subParts = [
            song.artist.isEmpty ? nil : song.artist,
            (!song.album.isEmpty && song.album.caseInsensitiveCompare(song.title) != .orderedSame) ? song.album : nil,
            inLib ? nil : "Streaming"
        ].compactMap { $0 }

        return HStack(spacing: 10) {
            Button {
                model.playSavedSongs(list, startIndex: index, sourceLabel: "Liked Songs", shuffle: false)
            } label: {
                HStack(spacing: 12) {
                    ZStack {
                        SongArtworkThumbnail(
                            hue: song.hue,
                            seed: song.seed,
                            monogram: song.monogramText,
                            artURL: model.discoverImageURL(song.artUrl),
                            cornerRadius: 8,
                            isActive: isPlaying
                        )
                        .frame(width: 46, height: 46)

                        if isPlaying {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(PTColor.bg.opacity(0.56))
                                .frame(width: 46, height: 46)
                            Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.brandHover)
                        }
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        Text(song.title)
                            .font(.subheadline.weight(isPlaying ? .semibold : .medium))
                            .foregroundStyle(isPlaying ? PTColor.brandHover : PTColor.ink)
                            .lineLimit(1)
                        if !subParts.isEmpty {
                            Text(subParts.joined(separator: " · "))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 9)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("liked.song.\(song.id)")

            LikeSongButton(
                liked: true,
                touchSize: 44,
                iconSize: 19,
                identifier: "liked.song.unlike.\(song.id)"
            ) {
                let nowLiked = model.toggleLike(record: song)
                if !nowLiked {
                    scheduleUndoToast(for: song)
                }
            }

            Menu {
                if let localRow = song.resolvePlayableTrack(in: model.catalog) {
                    Button("Play next", systemImage: "text.insert") {
                        music.playNext([localRow], sourceLabel: song.album.isEmpty ? song.title : song.album)
                    }
                    Button("Play last", systemImage: "text.append") {
                        music.playLast([localRow], sourceLabel: song.album.isEmpty ? song.title : song.album)
                    }
                }
                if !song.albumKey.isEmpty, model.catalog.tile(forKey: song.albumKey) != nil {
                    Button("Open album", systemImage: "square.stack") {
                        onNavigate(.album(song.albumKey))
                    }
                }
                if !song.artist.isEmpty, model.catalog.artist(named: song.artist) != nil {
                    Button("Open artist", systemImage: "person") {
                        onNavigate(.artist(song.artist))
                    }
                }
                if !inLib, let ext = song.toSourceCandidate() {
                    Button("Save to library", systemImage: "arrow.down.circle") {
                        Task {
                            if ext.source == .soundcloud {
                                await model.mirrorSoundCloudTrack(ext.candidate)
                            } else {
                                await model.mirrorYouTubeTrack(ext.candidate)
                            }
                        }
                    }
                }
                Button("Remove from Liked Songs", systemImage: "heart.slash", role: .destructive) {
                    let nowLiked = model.toggleLike(record: song)
                    if !nowLiked {
                        scheduleUndoToast(for: song)
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 32, height: 44)
            }
            .accessibilityLabel("More actions for \(song.title)")
        }
        .padding(.leading, 16)
        .padding(.trailing, 8)
    }

    private func scheduleUndoToast(for song: SavedSongRecord) {
        undoTask?.cancel()
        undoRemoved = song
        undoTask = Task {
            try? await Task.sleep(for: .seconds(6))
            guard !Task.isCancelled else { return }
            await MainActor.run {
                if undoRemoved?.id == song.id {
                    undoRemoved = nil
                }
            }
        }
    }

    private func undoToast(_ removed: SavedSongRecord) -> some View {
        HStack(spacing: 12) {
            Text("Removed \"\(removed.title)\"")
                .font(.subheadline)
                .foregroundStyle(PTColor.ink)
                .lineLimit(1)
            Spacer(minLength: 8)
            Button("Undo") {
                undoTask?.cancel()
                model.restoreLikedSong(removed)
                undoRemoved = nil
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(PTColor.brandHover)
            .accessibilityIdentifier("liked.undo")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(PTColor.line, lineWidth: 1)
        )
        .shadow(color: .black.opacity(0.36), radius: 12, y: 6)
    }

    private var emptyStateView: some View {
        VStack(spacing: 12) {
            LikedSongsEmblem(size: 72, cornerRadius: 18, iconSize: 32)
            Text("No liked songs yet")
                .font(.headline.weight(.semibold))
                .foregroundStyle(PTColor.ink)
            Text("Tap the heart on any track while listening or browsing to collect your favorites here.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
                .multilineTextAlignment(.center)
            Button {
                if let onExploreMusic {
                    onExploreMusic()
                } else {
                    model.room = .listen
                }
            } label: {
                Label("Explore music", systemImage: "music.note.list")
                    .font(.subheadline.weight(.bold))
                    .foregroundStyle(PTColor.pearlInk)
                    .padding(.horizontal, 18)
                    .frame(height: 44)
                    .background(PTColor.pearl, in: Capsule())
            }
            .buttonStyle(.plain)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
    }

    private var noMatchView: some View {
        VStack(spacing: 12) {
            Text("No liked songs match this filter.")
                .font(.subheadline)
                .foregroundStyle(PTColor.dim)
            Button("Clear filter") {
                filterQuery = ""
                facet = .all
                selectedArtist = nil
            }
            .buttonStyle(PTQuietButtonStyle(compact: true))
        }
        .frame(maxWidth: .infinity)
    }
}
