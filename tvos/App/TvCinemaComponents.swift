import SwiftUI
import TVPlayerUI
import UIKit

// MARK: - Async Cached Image View

struct TvAsyncImageView: View {
    let urlString: String
    let fallbackTitle: String
    let seed: Int
    var contentMode: ContentMode = .fill
    /// For cards with no title next to them, so missing art still says what the card is.
    var showsFullTitle: Bool = false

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
                if showsFullTitle {
                    Text(fallbackTitle)
                        .font(.system(size: 22, weight: .bold))
                        .foregroundStyle(TvColor.ink)
                        .multilineTextAlignment(.center)
                        .lineLimit(4)
                        .padding(12)
                } else {
                    Text(String(fallbackTitle.prefix(2)).uppercased())
                        .font(.system(size: 32, weight: .heavy))
                        .foregroundStyle(Color.white.opacity(0.45))
                }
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

// MARK: - Top Navigation Bar

struct TvNowPlayingButton: View {
    var body: some View {
        TVNowPlayingButton()
            .buttonStyle(TvActionPillButtonStyle(compact: true))
    }
}

struct TvTopNavBar: View {
    let activeTab: TvTab
    let onSelectTab: (TvTab) -> Void
    var musicState = TvMusicPlayerState()
    var onOpenMusicPlayer: () -> Void = {}
    let onOpenCastHelp: () -> Void

    @FocusState private var focusedTab: TvTab?

    /// The item that Up lands on. Account and Providers are both behind the account icon.
    private var selected: TvTab { TvTab.bar.contains(activeTab) ? activeTab : .account }

    var body: some View {
        HStack(spacing: 0) {
            HStack(spacing: 16) {
                Image(systemName: "play.fill")
                    .font(.system(size: 25, weight: .black))
                    .foregroundStyle(TvColor.bg)
                    .frame(width: 50, height: 50)
                    .background(TvColor.brand, in: RoundedRectangle(cornerRadius: 13, style: .continuous))
                Text("PearTube")
                    .font(.system(size: 36, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                    .lineLimit(1)
                    .fixedSize()
            }
            .frame(width: 394, alignment: .leading)

            HStack(spacing: 20) {
                ForEach(TvTab.bar) { tab in
                    TvTopNavItem(
                        label: tab.label,
                        selected: selected == tab,
                        isFocused: focusedTab == tab,
                        onSelect: { onSelectTab(tab) }
                    )
                    .focused($focusedTab, equals: tab)
                    .modifier(TVPlayerReturnTarget(selected: selected == tab))
                    .accessibilityIdentifier("nav.\(tab.label.lowercased())")
                }
            }

            Spacer(minLength: 16)

            HStack(spacing: 28) {
                TvNowPlayingButton()
                if musicState.isActive && !musicState.expanded {
                    TvMusicTopNavPill(state: musicState, onOpenPlayer: onOpenMusicPlayer)
                }
                TvTopNavIcon(
                    symbol: "tv.badge.wifi",
                    label: musicState.isActive && musicState.isCast ? "Casting" : "Cast",
                    onSelect: onOpenCastHelp
                )
                .accessibilityIdentifier("nav.cast")
                TvTopNavIcon(
                    symbol: "person",
                    label: "Account",
                    selected: selected == .account,
                    onSelect: { onSelectTab(.account) }
                )
                .focused($focusedTab, equals: .account)
                .modifier(TVPlayerReturnTarget(selected: selected == .account))
                .accessibilityIdentifier("nav.account")
            }
        }
        .padding(.horizontal, TvLayout.gutter)
        .padding(.top, 50)
        .padding(.bottom, 8)
        .focusSection()
        .defaultFocus($focusedTab, selected, priority: .userInitiated)
    }
}

private struct TvTopNavItem: View {
    let label: String
    let selected: Bool
    let isFocused: Bool
    let onSelect: () -> Void

    var body: some View {
        Button(action: onSelect) {
            Text(label)
                .font(.system(size: 32, weight: .semibold))
                .foregroundStyle(isFocused ? TvColor.pearlInk : (selected ? .white : TvColor.ink.opacity(0.78)))
                .lineLimit(1)
                .fixedSize()
                .padding(.horizontal, 24)
                .frame(height: 60)
                .background(isFocused ? TvColor.pearl : .clear, in: Capsule())
                .overlay(alignment: .bottom) {
                    if selected && !isFocused {
                        Capsule()
                            .fill(TvColor.brand)
                            .frame(height: 5)
                            .padding(.horizontal, 24)
                            .offset(y: 4)
                    }
                }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Icon button whose name shows below it while it has focus.
private struct TvTopNavIcon: View {
    let symbol: String
    let label: String
    var selected: Bool = false
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            Image(systemName: symbol)
                .font(.system(size: 30, weight: .semibold))
                .foregroundStyle(isFocused ? TvColor.pearlInk : TvColor.ink)
                .frame(width: 66, height: 66)
                .background(isFocused ? TvColor.pearl : TvColor.raised.opacity(0.86), in: Circle())
                .overlay(
                    Circle().strokeBorder(selected && !isFocused ? TvColor.brand : .clear, lineWidth: TvStroke.tvFocus)
                )
                .overlay(alignment: .bottom) {
                    if isFocused {
                        Text(label)
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(TvColor.ink)
                            .fixedSize()
                            .offset(y: 30)
                    }
                }
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .accessibilityLabel(label)
        .accessibilityAddTraits(selected ? .isSelected : [])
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

/// Title, facts and description of the focused card. Its height never changes, so the rows below
/// stay where they are.
struct TvFocusStageHeader: View {
    static let height: CGFloat = 238

    let stage: TvStagePreview

    private var facts: String {
        var parts: [String] = []
        if !stage.subtitle.isEmpty { parts.append(stage.subtitle) }
        if let year = stage.year, year > 0 { parts.append(String(year)) }
        if !stage.genres.isEmpty { parts.append(stage.genres.prefix(2).joined(separator: ", ")) }
        if let remaining = stage.remainingMs, remaining > 0 {
            parts.append("\(TvClockLogic.formatDurationShort(remaining)) left")
        } else if let runtime = stage.runtimeMs, runtime > 0 {
            parts.append(TvClockLogic.formatDurationShort(runtime))
        }
        if !stage.badge.isEmpty { parts.append(stage.badge) }
        return parts.joined(separator: "  ·  ")
    }

    var body: some View {
        // One large line when the title fits, else one smaller line, else two.
        ViewThatFits(in: .horizontal) {
            ForEach([88, 60], id: \.self) { (size: CGFloat) in
                details(descriptionLines: 2) {
                    Text(stage.title)
                        .font(.system(size: size, weight: .bold))
                        .lineLimit(1)
                        .fixedSize()
                }
            }
            details(descriptionLines: 1) {
                Text(stage.title)
                    .font(.system(size: 60, weight: .bold))
                    .lineLimit(2)
                    .frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(maxWidth: 960, minHeight: Self.height, maxHeight: Self.height, alignment: .topLeading)
    }

    private func details(descriptionLines: Int, @ViewBuilder title: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            title().foregroundStyle(.white)
            HStack(spacing: 28) {
                if !stage.rating.isEmpty {
                    HStack(spacing: 10) {
                        Image(systemName: "star.fill").font(.system(size: 24))
                        Text("IMDb \(stage.rating)")
                    }
                    .foregroundStyle(TvColor.warn)
                }
                Text(facts).foregroundStyle(TvColor.ink)
            }
            .font(.system(size: 29, weight: .semibold))
            .lineLimit(1)
            Text(stage.description)
                .font(.system(size: 28, weight: .medium))
                .foregroundStyle(TvColor.ink)
                .lineLimit(descriptionLines)
                .frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// Wide art in the top right corner that fades into the background before the rows start.
struct TvStageBackdrop: View {
    let backdropUrl: String
    let fallbackPosterUrl: String

    @State private var image: UIImage?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack(alignment: .topTrailing) {
            TvColor.bg
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .frame(width: 1240, height: 480, alignment: .top)
                    .clipped()
                    .mask(LinearGradient(stops: [.init(color: .clear, location: 0), .init(color: .black, location: 0.45)], startPoint: .leading, endPoint: .trailing))
                    .mask(LinearGradient(stops: [.init(color: .black, location: 0.55), .init(color: .clear, location: 1)], startPoint: .top, endPoint: .bottom))
                    .id(ObjectIdentifier(image))
                    .transition(.opacity)
                // Bright art must not hide the top bar.
                LinearGradient(
                    stops: [
                        .init(color: TvColor.bg.opacity(0.72), location: 0),
                        .init(color: TvColor.bg.opacity(0.62), location: 0.6),
                        .init(color: .clear, location: 1)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 200)
            }
        }
        .ignoresSafeArea()
        .accessibilityHidden(true)
        .task(id: "\(backdropUrl)|\(fallbackPosterUrl)") {
            var loaded = await TvArtworkCache.shared.load(backdropUrl)
            if loaded == nil { loaded = await TvArtworkCache.shared.load(fallbackPosterUrl) }
            guard !Task.isCancelled else { return }
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.3)) { image = loaded }
        }
    }
}

/// One line about the focused card of a grid, with its place in the list.
struct TvFocusLine: View {
    let title: String
    let meta: String
    var position: (index: Int, count: Int)?

    var body: some View {
        HStack(spacing: 18) {
            Text(title)
                .font(.system(size: 30, weight: .bold))
                .foregroundStyle(.white)
            Text(meta)
                .font(.system(size: 24, weight: .semibold))
                .foregroundStyle(TvColor.ink.opacity(0.88))
            Spacer(minLength: 16)
            if let position {
                TvPositionCounter(currentIndex: position.index, totalCount: position.count)
            }
        }
        .lineLimit(1)
        .frame(height: 44)
        .padding(.horizontal, TvLayout.gutter)
    }
}

// MARK: - Row End Card

struct TvSeeAllPosterCard: View {
    let label: String
    let detail: String
    let width: CGFloat
    let height: CGFloat
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    var body: some View {
        Button(action: onSelect) {
            VStack(spacing: 10) {
                Text(label)
                    .font(.system(size: 24, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                Text(detail)
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(TvColor.dim)
            }
            .lineLimit(3)
            .multilineTextAlignment(.center)
            .padding(12)
            .frame(width: width, height: height)
            .background(TvColor.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 22, style: .continuous)
                    .strokeBorder(isFocused ? TvColor.brandRing : .clear, lineWidth: TvStroke.tvFocus + 1)
                    .padding(-10)
            )
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .accessibilityLabel("\(label), \(detail)")
    }
}

// MARK: - Position Counter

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

