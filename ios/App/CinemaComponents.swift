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
                .overlay(shape.strokeBorder(PTColor.overVideoEdge, lineWidth: 0.5))
        }
        #else
        self
            .background(shape.fill(.ultraThinMaterial))
            .background(shape.fill(PTColor.surface.opacity(0.62)))
            .overlay(shape.strokeBorder(PTColor.overVideoEdge, lineWidth: 0.5))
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
            .background(PTColor.raised, in: Circle())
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

// MARK: - Shared Stream Hit Row

struct PTStreamHitRow: View {
    let badge: String
    let badgeFg: Color
    let badgeBg: Color
    var tagDetail: String? = nil
    let title: String
    var meta: String? = nil
    var disabled: Bool = false
    let identifier: String
    var accentBorder: Color? = nil
    let action: () -> Void

    var body: some View {
        let base = HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(badge)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(badgeFg)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .background(badgeBg, in: Capsule())
                    if let tagDetail {
                        Text(tagDetail)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(PTColor.dim)
                    }
                }
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(2)
                if let meta, !meta.isEmpty {
                    Text(meta)
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                }
            }
            Spacer(minLength: 8)
            Button("Play", action: action)
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(disabled)
                .accessibilityIdentifier(identifier)
        }
        .padding(12)

        if let accentBorder {
            base
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(accentBorder, lineWidth: 1))
        } else {
            base.ptCard()
        }
    }
}
