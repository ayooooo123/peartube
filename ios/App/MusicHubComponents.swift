import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

// MARK: - Tactile 1-Tap Heart Toggle

/// Tactile 1-tap heart button with bouncy spring pop and light haptic feedback.
/// Guaranteed 44x44 minimum hit target with filled violet heart when liked.
struct LikeSongButton: View {
    let liked: Bool
    var touchSize: CGFloat = 44
    var iconSize: CGFloat = 19
    var unlikedTint: Color = PTColor.dim.opacity(0.65)
    var identifier: String? = nil
    let onToggle: () -> Void

    @State private var popScale: CGFloat = 1.0

    var body: some View {
        Button {
            #if canImport(UIKit)
            let generator = UIImpactFeedbackGenerator(style: .light)
            generator.prepare()
            generator.impactOccurred()
            #endif
            let willLike = !liked
            onToggle()
            if willLike {
                popScale = 0.80
                withAnimation(.spring(response: 0.24, dampingFraction: 0.45)) {
                    popScale = 1.24
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.16) {
                    withAnimation(.spring(response: 0.22, dampingFraction: 0.72)) {
                        popScale = 1.0
                    }
                }
            } else {
                withAnimation(.easeOut(duration: 0.14)) {
                    popScale = 0.92
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.10) {
                    withAnimation(.easeOut(duration: 0.14)) {
                        popScale = 1.0
                    }
                }
            }
        } label: {
            Image(systemName: liked ? "heart.fill" : "heart")
                .font(.system(size: iconSize, weight: liked ? .semibold : .regular))
                .foregroundStyle(liked ? PTColor.brandHover : unlikedTint)
                .scaleEffect(popScale)
                .frame(width: touchSize, height: touchSize)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(liked ? "Remove from Liked Songs" : "Like song")
        .accessibilityAddTraits(liked ? .isSelected : [])
        .modifier(OptionalIdentifier(id: identifier))
    }
}

// MARK: - LUMEN Liked Songs Emblem

struct LikedSongsEmblem: View {
    var size: CGFloat = 56
    var cornerRadius: CGFloat = 10
    var iconSize: CGFloat = 24

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [
                    PTColor.brand.opacity(0.38),
                    PTColor.raised,
                    PTColor.surface
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Image(systemName: "heart.fill")
                .font(.system(size: iconSize, weight: .semibold))
                .foregroundStyle(PTColor.pearl)
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(PTColor.brand.opacity(0.42), lineWidth: 1)
        )
        .accessibilityHidden(true)
    }
}

// MARK: - Optical Framed Artwork Helpers

@MainActor
struct SongArtworkThumbnail: View {
    let hue: Int
    let seed: UInt32
    let monogram: String
    let artURL: URL?
    var cornerRadius: CGFloat = 8
    var isActive: Bool = false

    var body: some View {
        SleeveView(hue: hue, seed: seed, monogram: monogram, cornerRadius: cornerRadius, isActive: false)
            .overlay {
                if let artURL {
                    AsyncImage(url: artURL) { phase in
                        if case .success(let image) = phase {
                            image
                                .resizable()
                                .scaledToFill()
                        }
                    }
                }
            }
            .aspectRatio(1, contentMode: .fit)
            .clipped()
            .opticalFrame(cornerRadius: cornerRadius, isActive: isActive)
    }
}

struct ArtistPortraitCircle: View {
    let name: String
    let hue: Int
    var artURL: URL? = nil
    var size: CGFloat = 86

    private var monogram: String { CatalogText.monogram(name) }

    var body: some View {
        ZStack {
            LinearGradient(
                colors: [
                    Color.hsl(hue: Double(hue), saturation: 0.56, lightness: 0.42),
                    Color.hsl(hue: Double((hue + 48) % 360), saturation: 0.62, lightness: 0.18)
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            Text(monogram)
                .font(.system(size: max(16, size * 0.30), weight: .bold))
                .foregroundStyle(Color.white.opacity(0.92))
                .lineLimit(1)
        }
        .frame(width: size, height: size)
        .overlay {
            if let artURL {
                AsyncImage(url: artURL) { phase in
                    if case .success(let image) = phase {
                        image.resizable().scaledToFill()
                    }
                }
            }
        }
        .clipped()
        .opticalCircleFrame()
        .accessibilityHidden(true)
    }
}

// MARK: - Liked Songs Quick Hero Card (Listen For You)

struct LikedSongsQuickHeroCard: View {
    let count: Int
    let onOpen: () -> Void
    let onPlay: () -> Void
    let onShuffle: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: onOpen) {
                HStack(spacing: 12) {
                    LikedSongsEmblem(size: 48, cornerRadius: 10, iconSize: 21)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Liked Songs")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text(count > 0 ? plural(count, "song", "songs") : "Tap the heart on any song")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("listen.likedHero.open")

            if count > 0 {
                Button(action: onShuffle) {
                    Image(systemName: "shuffle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .frame(width: 36, height: 36)
                        .background(PTColor.raised, in: Circle())
                        .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Shuffle Liked Songs")
                .accessibilityIdentifier("listen.likedHero.shuffle")

                Button(action: onPlay) {
                    Image(systemName: "play.fill")
                        .font(.subheadline.weight(.bold))
                        .foregroundStyle(PTColor.pearlInk)
                        .frame(width: 36, height: 36)
                        .background(PTColor.pearl, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Play Liked Songs")
                .accessibilityIdentifier("listen.likedHero.play")
            } else {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: PTRadius.card, style: .continuous)
                .strokeBorder(PTColor.brand.opacity(0.34), lineWidth: 1)
        )
    }
}

// MARK: - Quick Picks 4-Row Snap-Scrolling Pager

let listenMusicMoods = ["Featured", "Rock", "Hip-Hop", "Electronic", "Jazz", "Lo-Fi", "Ambient"]

struct QuickPickItem: Identifiable, Hashable {
    let record: SavedSongRecord
    let sourceLabel: String
    let inLibrary: Bool

    var id: String { record.id }
}

func buildQuickPickItems(
    catalog: LibraryCatalog,
    discoverTracks: [SourceCandidate],
    selectedMood: String
) -> [QuickPickItem] {
    var result: [QuickPickItem] = []
    var seen = Set<String>()
    let librarySigs = Set(catalog.tracks.map { "\(CatalogText.fold($0.artist))|\(CatalogText.fold($0.title))" })

    if selectedMood == "Featured" && !catalog.tracks.isEmpty {
        for row in catalog.tracks.prefix(4) {
            guard let rec = SavedSongRecord.fromTrackRow(row) else { continue }
            if seen.insert(rec.id).inserted {
                result.append(QuickPickItem(record: rec, sourceLabel: "Library", inLibrary: true))
            }
        }
    }

    for candidate in discoverTracks {
        if result.count >= 12 { break }
        guard candidate.source.lowercased() == "soundcloud" else { continue }
        guard let rec = SavedSongRecord.fromCandidate(candidate, source: .soundcloud) else { continue }
        guard seen.insert(rec.id).inserted else { continue }
        let sig = "\(CatalogText.fold(rec.artist))|\(CatalogText.fold(rec.title))"
        let inLib = librarySigs.contains(sig)
        result.append(QuickPickItem(record: rec, sourceLabel: MediaSourceKind.soundcloud.label, inLibrary: inLib))
    }

    if result.count < 8 && !catalog.tracks.isEmpty {
        for row in catalog.tracks {
            if result.count >= 12 { break }
            guard let rec = SavedSongRecord.fromTrackRow(row) else { continue }
            if seen.insert(rec.id).inserted {
                result.append(QuickPickItem(record: rec, sourceLabel: "Library", inLibrary: true))
            }
        }
    }

    return result
}

@MainActor
struct QuickPicksSection: View {
    let title: String
    let items: [QuickPickItem]
    let activeTrackId: String?
    let likedIds: Set<String>
    let loading: Bool
    let showMoodPills: Bool
    let selectedMood: String
    let privateRouting: Bool
    @ObservedObject var model: AppModel
    var actionTitle: String? = nil
    var onAction: (() -> Void)? = nil
    let onSelectMood: (String) -> Void
    let onPlayIndex: (Int) -> Void
    let onPlayAll: () -> Void
    let onToggleLike: (SavedSongRecord) -> Void

    private var pages: [[QuickPickItem]] {
        stride(from: 0, to: items.count, by: 4).map { idx in
            Array(items[idx..<min(idx + 4, items.count)])
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                Text(title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PTColor.ink)
                Spacer(minLength: 8)
                if let actionTitle, let onAction {
                    Button(actionTitle, action: onAction)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PTColor.dim)
                }
                if !items.isEmpty {
                    Button(action: onPlayAll) {
                        HStack(spacing: 4) {
                            Image(systemName: "play.fill")
                                .font(.caption2.weight(.bold))
                                .foregroundStyle(PTColor.pearl)
                            Text("Play all")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                        }
                        .padding(.horizontal, 11)
                        .frame(height: 28)
                        .background(PTColor.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(PTColor.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("quickPicks.playAll")
                }
            }
            .padding(.horizontal, 16)

            if showMoodPills && !privateRouting {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(listenMusicMoods, id: \.self) { mood in
                            let active = mood == selectedMood
                            Button {
                                onSelectMood(mood)
                            } label: {
                                Text(mood)
                                    .font(.caption.weight(active ? .semibold : .medium))
                                    .foregroundStyle(active ? PTColor.pearlInk : PTColor.dim)
                                    .padding(.horizontal, 12)
                                    .frame(height: 30)
                                    .background(active ? PTColor.pearl : Color.clear, in: Capsule())
                                    .overlay(Capsule().strokeBorder(active ? PTColor.pearl : PTColor.line, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(active ? .isSelected : [])
                            .accessibilityIdentifier("listen.discover.genre.\(mood.lowercased())")
                        }
                    }
                    .padding(.horizontal, 16)
                }
            }

            if loading && items.isEmpty {
                HStack(spacing: 10) {
                    ProgressView()
                        .controlSize(.small)
                        .tint(PTColor.brandHover)
                    Text("Loading quick picks…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
            } else if !pages.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 14) {
                        ForEach(Array(pages.enumerated()), id: \.offset) { colIdx, colItems in
                            VStack(spacing: 4) {
                                ForEach(Array(colItems.enumerated()), id: \.element.id) { rowIdx, item in
                                    let flatIdx = colIdx * 4 + rowIdx
                                    let isPlaying = item.record.id == activeTrackId
                                    QuickPickRowView(
                                        item: item,
                                        isPlaying: isPlaying,
                                        liked: likedIds.contains(item.record.id),
                                        artURL: model.discoverImageURL(item.record.artUrl),
                                        onPlay: { onPlayIndex(flatIdx) },
                                        onToggleLike: { onToggleLike(item.record) }
                                    )
                                }
                            }
                            .frame(width: 304)
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, 16)
                }
                .scrollTargetBehavior(.viewAligned)
            }
        }
    }
}

@MainActor
private struct QuickPickRowView: View {
    let item: QuickPickItem
    let isPlaying: Bool
    let liked: Bool
    let artURL: URL?
    let onPlay: () -> Void
    let onToggleLike: () -> Void

    private var subtitle: String {
        let parts = [
            item.record.artist.isEmpty ? nil : item.record.artist,
            (!item.record.album.isEmpty && item.record.album.caseInsensitiveCompare(item.record.title) != .orderedSame)
                ? item.record.album
                : nil
        ].compactMap { $0 }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: 10) {
            Button(action: onPlay) {
                HStack(spacing: 10) {
                    ZStack {
                        SongArtworkThumbnail(
                            hue: item.record.hue,
                            seed: item.record.seed,
                            monogram: item.record.monogramText,
                            artURL: artURL,
                            cornerRadius: 8,
                            isActive: isPlaying
                        )
                        .frame(width: 46, height: 46)

                        if isPlaying {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(PTColor.bg.opacity(0.56))
                                .frame(width: 46, height: 46)
                            Image(systemName: "waveform")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.brandHover)
                        }
                    }

                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.record.title)
                            .font(.subheadline.weight(isPlaying ? .semibold : .medium))
                            .foregroundStyle(isPlaying ? PTColor.brandHover : PTColor.ink)
                            .lineLimit(1)
                        if !subtitle.isEmpty {
                            Text(subtitle)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            LikeSongButton(
                liked: liked,
                touchSize: 44,
                iconSize: 18,
                unlikedTint: PTColor.dim.opacity(0.50),
                onToggle: onToggleLike
            )
        }
        .frame(height: 56)
        .padding(.leading, 4)
        .background(
            isPlaying ? PTColor.brand.opacity(0.14) : Color.clear,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
    }
}

// MARK: - Listen Again Shelf

@MainActor
struct ListenAgainShelf: View {
    let title: String
    let songs: [SavedSongRecord]
    let likedIds: Set<String>
    let activeTrackId: String?
    @ObservedObject var model: AppModel
    var actionTitle: String? = nil
    var onAction: (() -> Void)? = nil
    let onPlayIndex: (Int) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title, actionTitle: actionTitle, action: onAction)
                .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 14) {
                    ForEach(Array(songs.prefix(12).enumerated()), id: \.element.id) { idx, song in
                        let isPlaying = song.id == activeTrackId
                        let isLiked = likedIds.contains(song.id)
                        Button { onPlayIndex(idx) } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                ZStack(alignment: .bottomTrailing) {
                                    SongArtworkThumbnail(
                                        hue: song.hue,
                                        seed: song.seed,
                                        monogram: song.monogramText,
                                        artURL: model.discoverImageURL(song.artUrl),
                                        cornerRadius: 10,
                                        isActive: isPlaying
                                    )
                                    .frame(width: 136, height: 136)

                                    if isLiked {
                                        Image(systemName: "heart.fill")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(PTColor.brandHover)
                                            .frame(width: 24, height: 24)
                                            .background(PTColor.bg.opacity(0.78), in: Circle())
                                            .padding(7)
                                    }
                                }
                                Text(song.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(isPlaying ? PTColor.brandHover : PTColor.ink)
                                    .lineLimit(1)
                                Text(song.artist.isEmpty ? song.album : song.artist)
                                    .font(.caption)
                                    .foregroundStyle(PTColor.dim)
                                    .lineLimit(1)
                            }
                            .frame(width: 136, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("listenAgain.\(song.id)")
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }
}

// MARK: - Circular Artists Shelf

@MainActor
struct ArtistsShelf: View {
    let title: String
    let artists: [ArtistGroup]
    var actionTitle: String? = nil
    var onAction: (() -> Void)? = nil
    let onOpenArtist: (String) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title, actionTitle: actionTitle, action: onAction)
                .padding(.horizontal, 16)

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(alignment: .top, spacing: 16) {
                    ForEach(artists.prefix(12)) { artist in
                        let seed = CatalogText.sleeveHash(artist.id)
                        let hue = Int(seed % 360)
                        Button { onOpenArtist(artist.name) } label: {
                            VStack(spacing: 7) {
                                ArtistPortraitCircle(name: artist.name, hue: hue, size: 86)
                                Text(artist.name)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(width: 92)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("artistsShelf.\(artist.id)")
                    }
                }
                .padding(.horizontal, 16)
            }
        }
    }
}

// MARK: - Wave 1 #1: Calm Provenance Truth Line & 3-Row Sheet

struct ProvenanceFactRow: Identifiable, Hashable {
    let id = UUID()
    let label: String
    let value: String
    let detail: String?
}

/// Single 12pt monospaced-digit Truth Line inside a 44pt touch target, zero card chrome.
struct CalmProvenanceLine: View {
    let summary: String
    var accent: Color = PTColor.dim
    var identifier: String? = nil
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 5) {
                Text(summary)
                    .font(.system(size: 12, weight: .medium).monospacedDigit())
                    .foregroundStyle(accent)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(accent.opacity(0.8))
            }
            .frame(minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Source details: \(summary)")
        .modifier(OptionalIdentifier(id: identifier))
    }
}

/// Clean 3-row Provenance Sheet opened by tapping the Calm Provenance Truth Line.
struct ProvenanceDetailSheet: View {
    let title: String
    let rows: [ProvenanceFactRow]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.prefix(3).enumerated()), id: \.element.id) { idx, row in
                    VStack(alignment: .leading, spacing: 4) {
                        Text(row.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.dim)
                            .textCase(.uppercase)
                            .tracking(0.8)
                        Text(row.value)
                            .font(.body.weight(.semibold).monospacedDigit())
                            .foregroundStyle(PTColor.ink)
                        if let detail = row.detail, !detail.isEmpty {
                            Text(detail)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, 14)

                    if idx < min(rows.count, 3) - 1 {
                        PTDivider()
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .background(PTColor.bg)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium])
        .presentationDragIndicator(.visible)
    }
}
