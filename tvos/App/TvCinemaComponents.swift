import SwiftUI
import TVPlayerUI
import UIKit

// MARK: - Async Cached Image View

struct TvAsyncImageView: View {
    let urlString: String
    let fallbackTitle: String
    let seed: Int
    var contentMode: ContentMode = .fill

    @State private var image: UIImage?

    var body: some View {
        ZStack {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else {
                LinearGradient(
                    colors: [TvColor.sleeveColor(seed: seed), TvColor.surface],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                Text(String(fallbackTitle.prefix(2)).uppercased())
                    .font(.system(size: 32, weight: .heavy))
                    .foregroundStyle(Color.white.opacity(0.45))
            }
        }
        .task(id: urlString) {
            if let hit = TvArtworkCache.shared.cached(urlString) {
                image = hit
            } else {
                image = await TvArtworkCache.shared.load(urlString)
            }
        }
    }
}

// MARK: - Floating Frosted-Glass Top Navigation Bar (Apple TV+ / Velvet Style)

struct TvNowPlayingButton: View {
    var body: some View {
        TVNowPlayingButton()
            .buttonStyle(TvActionPillButtonStyle(compact: true))
    }
}

struct TvTopNavBar: View {
    let activeTab: TvTab
    let relayConnected: Bool
    let peerCount: Int
    let onSelectTab: (TvTab) -> Void
    @ObservedObject var clock: TvClockTicker
    var musicState: TvMusicPlayerState = TvMusicPlayerState()
    var onOpenMusicPlayer: () -> Void = {}

    var body: some View {
        HStack(spacing: 16) {
            HStack(spacing: 10) {
                Circle()
                    .fill(TvColor.brand)
                    .frame(width: 14, height: 14)
                Text("peartube")
                    .font(.system(size: 28, weight: .heavy, design: .rounded))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }

            Spacer(minLength: 8)

            HStack(spacing: 6) {
                ForEach(TvTab.allCases) { tab in
                    TvTopNavPill(
                        label: tab.label,
                        selected: activeTab == tab,
                        onSelect: { onSelectTab(tab) }
                    )
                }
            }
            .padding(6)
            .background(.ultraThinMaterial, in: Capsule())

            Spacer(minLength: 8)

            HStack(spacing: 12) {
                TvNowPlayingButton()
                if musicState.isActive && !musicState.expanded {
                    TvMusicTopNavPill(
                        state: musicState,
                        onOpenPlayer: onOpenMusicPlayer
                    )
                }

                HStack(spacing: 8) {
                    Circle()
                        .fill(relayConnected ? TvColor.ok : TvColor.dim)
                        .frame(width: 10, height: 10)
                    Text(relayConnected ? (peerCount > 0 ? "\(peerCount) peers" : "Relay") : "Catalog")
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(TvColor.ink.opacity(0.85))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(TvColor.raised.opacity(0.76), in: Capsule())

                Text(clock.wallClockText)
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(TvColor.ink.opacity(0.92))
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
        }
        .padding(.horizontal, 60)
        .padding(.top, 26)
        .padding(.bottom, 12)
        .focusSection()
    }
}

private struct TvTopNavPill: View {
    let label: String
    let selected: Bool
    let onSelect: () -> Void

    var body: some View {
        Button(label, action: onSelect)
            .buttonStyle(TvTabStyle(selected: selected))
            .modifier(TVPlayerReturnTarget(selected: selected))
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("nav.\(label.lowercased())")
    }
}

private struct TvTabStyle: ButtonStyle {
    let selected: Bool
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 20, weight: (isFocused || selected) ? .bold : .medium))
            .foregroundStyle(isFocused ? TvColor.pearlInk : (selected ? .white : TvColor.ink.opacity(0.76)))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 18)
            .padding(.vertical, 9)
            .background(
                isFocused ? TvColor.pearl : (selected ? Color.white.opacity(0.16) : Color.clear),
                in: Capsule()
            )
            .scaleEffect(configuration.isPressed ? 0.97 : (isFocused ? 1.05 : 1.0))
            .animation(.easeOut(duration: 0.14), value: isFocused)
            .animation(.easeOut(duration: 0.10), value: configuration.isPressed)
    }
}

// MARK: - Full-Bleed Crossfading Backdrop

struct TvFullBleedBackdrop: View {
    let backdropUrl: String
    let fallbackPosterUrl: String
    let fallbackTitle: String
    let seed: Int
    var bottomScrimAlpha: Double = 0.96

    @State private var loadedImage: UIImage?

    var body: some View {
        ZStack {
            TvColor.bg
            Group {
                if let loadedImage {
                    Image(uiImage: loadedImage)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .transition(.opacity.animation(.easeInOut(duration: 0.32)))
                } else {
                    RadialGradient(
                        colors: [TvColor.sleeveColor(seed: seed).opacity(0.65), TvColor.bg],
                        center: .topTrailing,
                        startRadius: 80,
                        endRadius: 1100
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()

            TvColor.topScrim
            TvColor.heroSideScrim
            VStack {
                Spacer()
                TvColor.bottomScrim(maxAlpha: bottomScrimAlpha)
                    .frame(height: 680)
            }
        }
        .ignoresSafeArea()
        .task(id: "\(backdropUrl)|\(fallbackPosterUrl)") {
            if let hit = TvArtworkCache.shared.cached(backdropUrl) {
                loadedImage = hit
                return
            }
            if let img = await TvArtworkCache.shared.load(backdropUrl) {
                loadedImage = img
                return
            }
            if !fallbackPosterUrl.isEmpty, let fb = await TvArtworkCache.shared.load(fallbackPosterUrl) {
                loadedImage = fb
                return
            }
            loadedImage = nil
        }
    }
}

// MARK: - ClearLogo & Focus Stage Header

struct TvClearLogo: View {
    let logoUrl: String
    let fallbackTitle: String
    var compact: Bool = false

    @State private var logoImage: UIImage?

    var body: some View {
        Group {
            if let logoImage {
                Image(uiImage: logoImage)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: compact ? 460 : 560, maxHeight: compact ? 84 : 118, alignment: .leading)
            } else {
                Text(fallbackTitle)
                    .font(.system(size: compact ? 44 : 54, weight: .heavy))
                    .foregroundStyle(.white)
                    .lineLimit(2)
                    .minimumScaleFactor(0.8)
            }
        }
        .task(id: logoUrl) {
            if logoUrl.isEmpty {
                logoImage = nil
                return
            }
            if let hit = TvArtworkCache.shared.cached(logoUrl) {
                logoImage = hit
            } else {
                logoImage = await TvArtworkCache.shared.load(logoUrl)
            }
        }
    }
}

struct TvFocusStageHeader: View {
    let stage: TvStagePreview
    @ObservedObject var clock: TvClockTicker
    var maxDescriptionLines: Int = 2
    var compact: Bool = false

    private var factsLine: String {
        var parts: [String] = []
        if let year = stage.year, year > 0 { parts.append(String(year)) }
        if let runtimeMs = stage.runtimeMs, runtimeMs > 0 {
            parts.append(TvClockLogic.formatDurationShort(runtimeMs))
        }
        if let rem = stage.remainingMs, rem > 0, rem != stage.runtimeMs {
            parts.append("\(TvClockLogic.formatDurationShort(rem)) left")
        }
        if !stage.rating.isEmpty { parts.append("★ \(stage.rating)") }
        if !stage.badge.isEmpty { parts.append(stage.badge) }
        return parts.joined(separator: "  ·  ")
    }

    var body: some View {
        let effectiveRem = stage.remainingMs ?? stage.runtimeMs
        let endsAt = clock.endsAtText(remainingMs: effectiveRem)

        VStack(alignment: .leading, spacing: compact ? 8 : 12) {
            if !stage.eyebrow.isEmpty {
                Text(stage.eyebrow)
                    .font(.system(size: 18, weight: .bold))
                    .tracking(1.6)
                    .foregroundStyle(TvColor.brandHover)
            }

            TvClearLogo(logoUrl: stage.logoUrl, fallbackTitle: stage.title, compact: compact)

            if !stage.subtitle.isEmpty {
                Text(stage.subtitle)
                    .font(.system(size: 24, weight: .semibold))
                    .foregroundStyle(TvColor.ink.opacity(0.92))
                    .lineLimit(1)
            }

            if !factsLine.isEmpty || endsAt != nil {
                HStack(spacing: 10) {
                    if !factsLine.isEmpty {
                        Text(factsLine)
                            .font(.system(size: 21, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                    }
                    if let endsAt {
                        if !factsLine.isEmpty {
                            Text("·")
                                .font(.system(size: 21, weight: .medium))
                                .foregroundStyle(TvColor.dim)
                        }
                        Text(endsAt)
                            .font(.system(size: 21, weight: .bold))
                            .foregroundStyle(TvColor.ink)
                    }
                }
                .lineLimit(1)
            }

            if !stage.genres.isEmpty {
                Text(stage.genres.prefix(3).joined(separator: " · "))
                    .font(.system(size: 19, weight: .medium))
                    .foregroundStyle(TvColor.dim.opacity(0.88))
                    .lineLimit(1)
            }

            if !stage.description.isEmpty && maxDescriptionLines > 0 {
                Text(stage.description)
                    .font(.system(size: 21, weight: .regular))
                    .foregroundStyle(TvColor.ink.opacity(0.84))
                    .lineLimit(maxDescriptionLines)
                    .frame(maxWidth: 960, alignment: .leading)
            }
        }
        .frame(maxWidth: 1040, alignment: .leading)
    }
}

// MARK: - Editorial Cards (2:3 Poster, 16:9 Recently Watched, Trailing See All)

struct TvPosterCard: View {
    let item: TvCatalogItem
    var width: CGFloat = 216
    var showLabels: Bool = false
    let onFocus: () -> Void
    let onSelect: () -> Void
    var onContextAction: (() -> Void)? = nil

    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 10) {
                ZStack(alignment: .topTrailing) {
                    TvAsyncImageView(
                        urlString: item.poster,
                        fallbackTitle: item.title,
                        seed: item.imdbId.hashValue
                    )
                    .frame(width: width, height: width * 1.5)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 14, style: .continuous)
                            .strokeBorder(isFocused ? Color.white : TvColor.artEdge, lineWidth: isFocused ? TvStroke.tvFocus : TvStroke.hairline)
                    )

                    if item.libraryCopies > 0 {
                        Text(item.savedLocally ? "Saved" : "Library")
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(TvColor.bg.opacity(0.82), in: RoundedRectangle(cornerRadius: 8))
                            .padding(10)
                    }
                }
                .shadow(color: Color.black.opacity(isFocused ? 0.65 : 0.25), radius: isFocused ? 24 : 8, y: isFocused ? 12 : 4)

                if showLabels {
                    Text(item.title)
                        .font(.system(size: 20, weight: isFocused ? .bold : .semibold))
                        .foregroundStyle(isFocused ? .white : TvColor.ink.opacity(0.90))
                        .lineLimit(1)
                        .frame(width: width, alignment: .leading)

                    let meta = [item.year.map(String.init), item.rating.isEmpty ? nil : "★ \(item.rating)"]
                        .compactMap { $0 }
                        .joined(separator: " · ")
                    if !meta.isEmpty {
                        Text(meta)
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(TvColor.dim)
                            .lineLimit(1)
                            .frame(width: width, alignment: .leading)
                    }
                }
            }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .scaleEffect(isFocused ? 1.06 : 1.0)
        .animation(.easeOut(duration: 0.16), value: isFocused)
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus() }
        }
        .contextMenu {
            if let onContextAction {
                Button("Quick Actions", action: onContextAction)
            }
        }
    }
}

struct TvRecentWatchCard: View {
    let item: TvRecentWatchItem
    let relayUrl: String?
    var width: CGFloat = 390
    var metaLine: String = ""
    let onFocus: () -> Void
    let onSelect: () -> Void
    var onContextAction: (() -> Void)? = nil

    @FocusState private var isFocused: Bool

    private var badgeText: String {
        if let rem = item.remainingMs {
            return "\(TvClockLogic.formatDurationShort(rem)) left"
        }
        if let s = item.season, let e = item.episode {
            return String(format: "S%02dE%02d", s, e)
        }
        return item.source.isEmpty ? "Watched" : item.source
    }

    var body: some View {
        let imageUrl: String = {
            if !item.thumbnailUrl.isEmpty {
                return TvArtworkURL.resolveLoopbackURL(item.thumbnailUrl, relayUrl: relayUrl)
            }
            return TvArtworkURL.backdropURL(rawUrl: item.backdropUrl, imdbOrId: item.imdbId, relayUrl: relayUrl)
        }()

        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 10) {
                ZStack(alignment: .bottomLeading) {
                    TvAsyncImageView(
                        urlString: imageUrl,
                        fallbackTitle: item.title,
                        seed: item.id.hashValue
                    )
                    .frame(width: width, height: width * 9.0 / 16.0)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))

                    VStack {
                        HStack {
                            Spacer()
                            Text(badgeText)
                                .font(.system(size: 16, weight: .bold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 5)
                                .background(TvColor.bg.opacity(0.82), in: RoundedRectangle(cornerRadius: 8))
                                .padding(12)
                        }
                        Spacer()
                    }

                    if item.progressFraction > 0.01 {
                        ZStack(alignment: .leading) {
                            Rectangle()
                                .fill(Color.black.opacity(0.55))
                                .frame(width: width, height: 6)
                            Rectangle()
                                .fill(TvColor.brand)
                                .frame(width: max(12, width * item.progressFraction), height: 6)
                        }
                        .clipShape(RoundedRectangle(cornerRadius: 3))
                    }
                }
                .frame(width: width, height: width * 9.0 / 16.0)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(isFocused ? Color.white : TvColor.artEdge, lineWidth: isFocused ? TvStroke.tvFocus : TvStroke.hairline)
                )
                .shadow(color: Color.black.opacity(isFocused ? 0.65 : 0.25), radius: isFocused ? 22 : 8, y: isFocused ? 10 : 4)

                Text(item.title)
                    .font(.system(size: 21, weight: isFocused ? .bold : .semibold))
                    .foregroundStyle(isFocused ? .white : TvColor.ink.opacity(0.92))
                    .lineLimit(1)
                    .frame(width: width, alignment: .leading)

                if !metaLine.isEmpty {
                    Text(metaLine)
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(TvColor.dim)
                        .lineLimit(1)
                        .frame(width: width, alignment: .leading)
                }
            }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .scaleEffect(isFocused ? 1.05 : 1.0)
        .animation(.easeOut(duration: 0.16), value: isFocused)
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus() }
        }
        .contextMenu {
            if let onContextAction {
                Button("Quick Actions", action: onContextAction)
            }
        }
    }
}

struct TvSeeAllPosterCard: View {
    let shelfTitle: String
    var width: CGFloat = 216
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            VStack(spacing: 12) {
                Image(systemName: "square.grid.2x2")
                    .font(.system(size: 36, weight: .semibold))
                    .foregroundStyle(isFocused ? TvColor.pearlInk : .white)
                Text("See All")
                    .font(.system(size: 24, weight: .bold))
                    .foregroundStyle(isFocused ? TvColor.pearlInk : .white)
                Text(shelfTitle)
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(isFocused ? TvColor.pearlInk.opacity(0.75) : TvColor.dim)
                    .multilineTextAlignment(.center)
                    .lineLimit(2)
                    .padding(.horizontal, 14)
            }
            .frame(width: width, height: width * 1.5)
            .background(isFocused ? TvColor.pearl : TvColor.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(isFocused ? Color.white : .clear, lineWidth: isFocused ? TvStroke.tvFocus : 0)
            )
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .scaleEffect(isFocused ? 1.06 : 1.0)
        .animation(.easeOut(duration: 0.16), value: isFocused)
    }
}

struct TvWatchHistorySeeAllCard: View {
    let totalCount: Int
    var width: CGFloat = 320
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 10) {
                VStack(spacing: 8) {
                    Text("Watch History")
                        .font(.system(size: 25, weight: .bold))
                        .foregroundStyle(isFocused ? TvColor.pearlInk : .white)
                    Text("\(totalCount) watched ›")
                        .font(.system(size: 19, weight: .medium))
                        .foregroundStyle(isFocused ? TvColor.pearlInk.opacity(0.75) : TvColor.dim)
                }
                .frame(width: width, height: width * 9.0 / 16.0)
                .background(isFocused ? TvColor.pearl : TvColor.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .strokeBorder(isFocused ? Color.white : .clear, lineWidth: isFocused ? TvStroke.tvFocus : 0)
                )

                Text("See Full History")
                    .font(.system(size: 21, weight: isFocused ? .bold : .medium))
                    .foregroundStyle(isFocused ? .white : TvColor.dim)
            }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .scaleEffect(isFocused ? 1.05 : 1.0)
        .animation(.easeOut(duration: 0.16), value: isFocused)
    }
}

// MARK: - Position Counter & Quick Actions Dialog

struct TvPositionCounter: View {
    let currentIndex: Int
    let totalCount: Int

    var body: some View {
        Text("\(min(max(1, currentIndex + 1), max(1, totalCount))) / \(totalCount)")
            .font(.system(size: 20, weight: .bold, design: .rounded))
            .foregroundStyle(TvColor.ink)
            .padding(.horizontal, 18)
            .padding(.vertical, 8)
            .background(TvColor.raised.opacity(0.88), in: Capsule())
    }
}

struct TvQuickActionOverlay: View {
    let menu: TvQuickActionMenu
    let onDismiss: () -> Void

    var body: some View {
        ZStack {
            Color.black.opacity(0.72)
                .ignoresSafeArea()

            VStack(alignment: .leading, spacing: 20) {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(menu.title)
                            .font(.system(size: 32, weight: .bold))
                            .foregroundStyle(.white)
                            .lineLimit(2)
                        if !menu.subtitle.isEmpty {
                            Text(menu.subtitle)
                                .font(.system(size: 21, weight: .medium))
                                .foregroundStyle(TvColor.dim)
                                .lineLimit(1)
                        }
                    }
                    Spacer()
                    Button("Close", action: onDismiss)
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                }

                VStack(spacing: 14) {
                    ForEach(menu.actions) { item in
                        Button {
                            onDismiss()
                            item.action()
                        } label: {
                            Text(item.label)
                                .frame(maxWidth: .infinity)
                        }
                        .buttonStyle(TvActionPillButtonStyle(primary: item.primary))
                    }
                }
            }
            .padding(40)
            .frame(maxWidth: 740)
            .tvPanel(cornerRadius: 28)
        }
        .onExitCommand(perform: onDismiss)
    }
}
