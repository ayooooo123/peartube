import SwiftUI

// MARK: - Adaptive Liquid Glass (iOS 26+) with iOS 17-18 Material Fallback

struct AdaptiveGlassContainer<Content: View>: View {
    var spacing: CGFloat = 12
    @ViewBuilder var content: () -> Content

    var body: some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            GlassEffectContainer(spacing: spacing) { content() }
        } else {
            content()
        }
        #else
        content()
        #endif
    }
}

extension View {
    @ViewBuilder
    func adaptiveGlass<S: InsettableShape>(
        in shape: S = Capsule(),
        tint: Color? = nil,
        interactive: Bool = false
    ) -> some View {
        #if compiler(>=6.2)
        if #available(iOS 26.0, *) {
            let base: Glass = tint.map { .regular.tint($0) } ?? .regular
            self.glassEffect(interactive ? base.interactive() : base, in: shape)
        } else {
            self
                .background(shape.fill(.ultraThinMaterial))
                .background(shape.fill(PTColor.surface.opacity(0.62)))
                .overlay(shape.strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5))
        }
        #else
        self
            .background(shape.fill(.ultraThinMaterial))
            .background(shape.fill(PTColor.surface.opacity(0.62)))
            .overlay(shape.strokeBorder(Color.white.opacity(0.14), lineWidth: 0.5))
        #endif
    }
}

// MARK: - 13-Stop Cubic OLED Hero Scrim

struct CinemaHeroScrim: View {
    var body: some View {
        PTColor.heroBottomScrim
            .drawingGroup(opaque: false, colorMode: .extendedLinear)
            .allowsHitTesting(false)
    }
}

// MARK: - ClearLogo PNG with Dark-Ink Rescue & Typographic Fallback

struct ClearLogoView: View {
    let logoURL: URL?
    let title: String
    var maxWidth: CGFloat = 260
    var maxHeight: CGFloat = 76

    var body: some View {
        if let logoURL {
            AsyncImage(url: logoURL) { phase in
                switch phase {
                case .success(let image):
                    logoImage(image)
                        .frame(maxWidth: maxWidth, maxHeight: maxHeight, alignment: .bottomLeading)
                        .accessibilityLabel(title)
                case .failure, .empty:
                    titleFallback
                @unknown default:
                    titleFallback
                }
            }
        } else {
            titleFallback
        }
    }

    private func logoImage(_ image: Image) -> some View {
        let base = image.resizable().scaledToFit()
        return base
            .background(
                base
                    .colorMultiply(.white)
                    .blur(radius: 1.5)
                    .opacity(0.28)
            )
            .shadow(color: .black.opacity(0.82), radius: 3, y: 1)
            .shadow(color: .black.opacity(0.56), radius: 14, y: 6)
    }

    private var titleFallback: some View {
        Text(title)
            .font(.system(size: 30, weight: .heavy, design: .default))
            .tracking(-0.5)
            .foregroundStyle(PTColor.ink)
            .lineLimit(2)
            .shadow(color: .black.opacity(0.75), radius: 8, y: 2)
    }
}

// MARK: - Edge-to-Edge Cinema Backdrop Hero

struct CinemaBackdropHero<Actions: View>: View {
    let eyebrow: String
    let title: String
    let facts: String
    let backdropURL: URL?
    let posterURL: URL?
    let logoURL: URL?
    let fallbackHue: Double
    var progress: Double? = nil
    var height: CGFloat = 410
    @ViewBuilder var actions: () -> Actions

    var body: some View {
        Color.clear
            .containerRelativeFrame(.horizontal)
            .frame(height: height)
            .overlay {
                backdropLayer
            }
            .clipped()
            .visualEffect { effect, proxy in
                let minY = max(0, proxy.frame(in: .scrollView).minY)
                let scale = (proxy.size.height + minY) / max(proxy.size.height, 1)
                return effect.scaleEffect(x: scale, y: scale, anchor: .bottom)
            }
            .overlay(alignment: .top) {
                LinearGradient(
                    stops: [
                        .init(color: PTColor.bg.opacity(0.68), location: 0.0),
                        .init(color: PTColor.bg.opacity(0.26), location: 0.45),
                        .init(color: PTColor.bg.opacity(0.0), location: 1.0)
                    ],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 112)
                .allowsHitTesting(false)
            }
            .overlay(alignment: .bottom) {
                CinemaHeroScrim()
                    .frame(height: height * 0.78)
            }
            .overlay(alignment: .bottomLeading) {
                VStack(alignment: .leading, spacing: 10) {
                    Text(eyebrow)
                        .font(.caption2.weight(.bold))
                        .tracking(1.5)
                        .textCase(.uppercase)
                        .foregroundStyle(PTColor.pearl.opacity(0.84))

                    ClearLogoView(logoURL: logoURL, title: title)

                    Text(facts)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PTColor.ink.opacity(0.86))
                        .lineLimit(2)

                    if let progress, progress > 0 {
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(Color.white.opacity(0.26))
                                Capsule()
                                    .fill(PTColor.brandHover)
                                    .frame(width: geo.size.width * max(0.03, min(1, progress)))
                            }
                        }
                        .frame(height: 3.5)
                        .frame(maxWidth: 320)
                    }

                    PTWrapLayout(spacing: 10, rowSpacing: 8) {
                        actions()
                    }
                    .padding(.top, 2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 18)
                .padding(.bottom, 18)
            }
    }

    @ViewBuilder
    private var backdropLayer: some View {
        ZStack {
            PTHeroBackground(hue: fallbackHue, showOrb: false)
            if let primary = backdropURL ?? posterURL {
                AsyncImage(url: primary) { phase in
                    switch phase {
                    case .success(let image):
                        image.resizable().scaledToFill()
                    case .failure:
                        if let fallback = posterURL, fallback != primary {
                            AsyncImage(url: fallback) { p2 in
                                if case .success(let img2) = p2 {
                                    img2.resizable().scaledToFill()
                                }
                            }
                        }
                    default:
                        EmptyView()
                    }
                }
            }
        }
    }
}

// MARK: - Single Floating Status Pill (Music or Cast — Never Triple-Stacked)

@MainActor
struct FloatingStatusPill: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController

    @State private var dismissDragY: CGFloat = 0

    private var hasCast: Bool { !model.session.isEmpty }
    private var hasMusic: Bool { music.hasQueue && music.currentTrack != nil }

    var body: some View {
        if hasMusic, let track = music.currentTrack {
            musicPill(track: track)
        } else if hasCast {
            castPill
        }
    }

    private func dismissMusicDock() {
        #if canImport(UIKit)
        let generator = UIImpactFeedbackGenerator(style: .light)
        generator.impactOccurred()
        #endif
        withAnimation(.spring(response: 0.24, dampingFraction: 0.85)) {
            dismissDragY = 0
            music.stop()
        }
    }

    private func musicPill(track: TrackRow) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button { model.showMusicPlayer = true } label: {
                    HStack(spacing: 9) {
                        SongArtworkThumbnail(
                            hue: track.hue,
                            seed: track.seed,
                            monogram: track.monogramText,
                            artURL: model.discoverImageURL(track.artURL),
                            cornerRadius: 8
                        )
                        .frame(width: 38, height: 38)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(track.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            Text(musicSubtitle(for: track))
                                .font(.caption)
                                .foregroundStyle(music.pausedForVideo ? PTColor.warn : PTColor.dim)
                                .lineLimit(1)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open player, \(track.title)")
                .accessibilityIdentifier("music.dock.open")

                if hasCast {
                    Button { model.showRemote = true } label: {
                        Image(systemName: "tv.fill")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ok)
                            .frame(width: 30, height: 36)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("TV remote")
                    .accessibilityIdentifier(PTContractID.castRemote)
                }

                LikeSongButton(
                    liked: model.isLiked(track: track),
                    touchSize: 34,
                    iconSize: 16,
                    unlikedTint: PTColor.dim.opacity(0.65),
                    identifier: "music.dock.like",
                    onToggle: { _ = model.toggleLike(track: track) }
                )

                Button { music.togglePlayPause() } label: {
                    Image(systemName: music.isPlaying ? "pause.fill" : "play.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .frame(width: 32, height: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(music.isPlaying ? "Pause" : "Play")
                .accessibilityIdentifier("music.dock.play")

                Button { music.next() } label: {
                    Image(systemName: "forward.fill")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .frame(width: 28, height: 36)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Next")
                .accessibilityIdentifier("music.dock.next")

                Button { dismissMusicDock() } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.dim)
                        .frame(width: 28, height: 36)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close player")
                .accessibilityIdentifier("music.dock.close")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)

            GeometryReader { geo in
                ZStack(alignment: .leading) {
                    Rectangle().fill(Color.white.opacity(0.08))
                    Rectangle()
                        .fill(PTColor.brand)
                        .frame(width: geo.size.width * max(0, min(1, music.progressFraction)))
                }
            }
            .frame(height: 2)
        }
        .clipShape(RoundedRectangle(cornerRadius: PTRadius.panel))
        .adaptiveGlass(in: RoundedRectangle(cornerRadius: PTRadius.panel))
        .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
        .offset(y: dismissDragY)
        .opacity(max(0.25, 1.0 - Double(dismissDragY) / 110.0))
        .gesture(
            DragGesture(minimumDistance: 10)
                .onChanged { value in
                    guard value.translation.height > 0,
                          abs(value.translation.height) > abs(value.translation.width) else { return }
                    dismissDragY = value.translation.height
                }
                .onEnded { value in
                    if value.translation.height > 44 || value.predictedEndTranslation.height > 90 {
                        dismissMusicDock()
                    } else {
                        withAnimation(.spring(response: 0.28, dampingFraction: 0.78)) {
                            dismissDragY = 0
                        }
                    }
                }
        )
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("music.dock")
    }

    private var castPill: some View {
        let state = model.remoteState
        let receiverName = model.session.string("receiverName")
        let rawTitle = model.session.object("state").object("entry").string("title")
        let title = rawTitle.isEmpty ? "Playing on TV" : rawTitle
        return HStack(spacing: 10) {
            Button { model.showRemote = true } label: {
                HStack(spacing: 10) {
                    Image(systemName: "tv.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ok)
                        .frame(width: 32, height: 32)
                        .background(PTColor.ok.opacity(0.16), in: Circle())
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        Text(receiverName.isEmpty ? "Connected to TV" : "\(receiverName) · \(clock(state.positionMs))")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open TV remote")
            .accessibilityIdentifier(PTContractID.castRemote)

            Button { Task { await model.control("togglePlay") } } label: {
                Image(systemName: state.playing ? "pause.fill" : "play.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .frame(width: 36, height: 36)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(state.playing ? "Pause on TV" : "Play on TV")
            .accessibilityIdentifier("remote.bar.pause")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .adaptiveGlass(in: Capsule())
        .shadow(color: .black.opacity(0.35), radius: 14, y: 6)
    }

    private func musicSubtitle(for track: TrackRow) -> String {
        if music.pausedForVideo { return "Paused for a video" }
        if let err = music.errorMessage { return err }
        if music.isBuffering && music.isPlaying { return "Loading…" }
        return "\(track.displayArtist) · \(track.albumTitle)"
    }
}

// MARK: - Compact P2P Status Dot Button

@MainActor
struct PTStatusDotButton: View {
    @ObservedObject var model: AppModel

    var body: some View {
        let snap = model.networkSnapshot
        Button { model.showDiagnostics = true } label: {
            ZStack {
                if model.busy {
                    ProgressView()
                        .controlSize(.mini)
                        .tint(PTColor.brandHover)
                } else {
                    Circle()
                        .fill(snap.totalPeers > 0 ? PTColor.ok : PTColor.dim.opacity(0.55))
                        .frame(width: 8, height: 8)
                }
            }
            .frame(width: 34, height: 34)
            .background(PTColor.surface, in: Circle())
            .overlay(Circle().strokeBorder(PTColor.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Network status, \(plural(snap.totalPeers, "peer", "peers"))")
        .accessibilityIdentifier(PTContractID.libraryHood)
    }
}

// MARK: - Unified Hamburger Menu Sheet (≡)

@MainActor
struct CinemaMenuSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    private var snap: NetworkSnapshot { model.networkSnapshot }
    private var hasCast: Bool { !model.session.isEmpty }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    menuRow(
                        icon: "safari",
                        tint: PTColor.brand,
                        title: "Discover Catalogs",
                        subtitle: "Trending movies, series and shared shelves",
                        id: "menu.discover"
                    ) {
                        dismiss()
                        model.room = .discover
                    }

                    menuRow(
                        icon: "plus.circle.fill",
                        tint: PTColor.pearl,
                        title: "Add Link",
                        subtitle: model.hasActiveJobs ? "\(model.activeJobs.count) active job(s)" : "Paste a channel, magnet, video, or page link",
                        id: "menu.add"
                    ) {
                        dismiss()
                        model.showAdd = true
                    }
                } header: {
                    Text("Explore & Add")
                }

                Section {
                    menuRow(
                        icon: "tv",
                        tint: hasCast ? PTColor.ok : PTColor.ink,
                        title: "TVs & Cast",
                        subtitle: hasCast ? "Connected to \(model.session.string("receiverName"))" : "Find or pair a TV receiver",
                        id: "menu.cast"
                    ) {
                        dismiss()
                        model.chooseCast()
                    }

                    menuRow(
                        icon: "qrcode",
                        tint: PTColor.ink,
                        title: "Devices & Pairing",
                        subtitle: "Link a phone, tablet, or TV via QR code",
                        id: "menu.devices"
                    ) {
                        dismiss()
                        model.showAddDevice = true
                    }

                    menuRow(
                        icon: "network",
                        tint: snap.totalPeers > 0 ? PTColor.ok : PTColor.dim,
                        title: "Under the Hood",
                        subtitle: model.discovered.isEmpty
                            ? networkSummary
                            : "\(networkSummary) · \(plural(model.discovered.count, "nearby channel", "nearby channels"))",
                        id: "menu.hood"
                    ) {
                        dismiss()
                        model.showDiagnostics = true
                    }

                    menuRow(
                        icon: "gearshape.fill",
                        tint: PTColor.ink,
                        title: "Settings & Vault",
                        subtitle: "Sources, private routing, vault, and storage",
                        id: PTContractID.librarySettings
                    ) {
                        dismiss()
                        model.showSettings = true
                    }
                } header: {
                    Text("Devices & System")
                }
            }
            .scrollContentBackground(.hidden)
            .background(PTColor.bg)
            .navigationTitle("Menu")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("menu.close")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private var networkSummary: String {
        let peers = plural(snap.totalPeers, "peer", "peers")
        let totalRate = snap.downBps + snap.upBps
        if totalRate >= 1024 {
            return "\(peers) · \(rateText(totalRate))"
        }
        return peers
    }

    private func menuRow(
        icon: String,
        tint: Color,
        title: String,
        subtitle: String,
        id: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 14) {
                Image(systemName: icon)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(tint)
                    .frame(width: 34, height: 34)
                    .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 9))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                    Text(subtitle)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.dim.opacity(0.7))
            }
            .padding(.vertical, 3)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(PTColor.surface)
        .accessibilityIdentifier(id)
    }
}
