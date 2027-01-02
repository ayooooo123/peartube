import SwiftUI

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

struct CinemaHeroScrim: View {
    var body: some View {
        PTColor.heroBottomScrim
            .drawingGroup(opaque: false, colorMode: .extendedLinear)
            .allowsHitTesting(false)
    }
}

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

func ptInlineSaveLabel(_ title: String, state: InlineSaveState, savingText: String = "Saving…") -> some View {
    Group {
        switch state {
        case .saving:
            HStack(spacing: 6) { ProgressView().controlSize(.mini); Text(savingText) }
        case .saved(let msg):
            Label(msg, systemImage: "checkmark")
        case .idle, .failed:
            Text(title)
        }
    }
}

func ptBadgePill(_ text: String, tint: Color) -> some View {
    Text(text).font(.caption2.weight(.semibold)).foregroundStyle(tint)
        .padding(.horizontal, 8).padding(.vertical, 2)
        .background(tint.opacity(0.14), in: Capsule())
}

@MainActor
struct PTInlineLoadingRow: View {
    let text: String
    var tint: Color = PTColor.brand
    var body: some View {
        HStack(spacing: 10) {
            ProgressView().tint(tint)
            Text(text).font(.subheadline).foregroundStyle(PTColor.dim)
        }
    }
}

@MainActor
struct CatalogInfiniteGridView: View {
    let items: [CatalogItem]
    let busy: Bool
    let loadingMore: Bool
    let hasMore: Bool
    let loadingText: String
    let emptyText: String
    @ObservedObject var model: AppModel
    let onLoadMore: () -> Void
    let onNavigate: (AppRoute) -> Void

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var columns: [GridItem] {
        Array(repeating: GridItem(.flexible(), spacing: 14), count: horizontalSizeClass == .regular ? 3 : 2)
    }

    var body: some View {
        if busy && items.isEmpty {
            PTInlineLoadingRow(text: loadingText).padding(.vertical, 24)
        } else if items.isEmpty {
            Text(emptyText).font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 20)
        } else {
            LazyVGrid(columns: columns, spacing: 18) {
                ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
                    CatalogPosterCard(item: item, model: model, width: nil, onNavigate: onNavigate)
                        .onAppear { if idx >= items.count - 6 { onLoadMore() } }
                }
            }
            if loadingMore {
                HStack { Spacer(); ProgressView().tint(PTColor.brand); Spacer() }.padding(.vertical, 16)
            } else if hasMore {
                Color.clear.frame(height: 1).onAppear { onLoadMore() }
            }
        }
    }
}

@MainActor
struct CatalogPosterCard: View {
    let item: CatalogItem
    @ObservedObject var model: AppModel
    var width: CGFloat? = 128
    let onNavigate: (AppRoute) -> Void

    private func playItem() {
        Task { await model.playAnyTitle(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) }
    }

    private func openSources() {
        model.openExternalSources(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ZStack {
                Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: {
                    PosterView(title: item.title, year: item.year.map(String.init), kind: item.isSeries ? .show : .movie, url: model.discoverImageURL(item.poster))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.title)
                .accessibilityIdentifier("catalog.item.\(item.imdbId)")

                if item.inLibrary {
                    VStack {
                        HStack {
                            Text(item.savedLocally ? "Saved" : "In library")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PTColor.bg)
                                .padding(.horizontal, 6).padding(.vertical, 2)
                                .background(PTColor.ok, in: Capsule())
                            Spacer(minLength: 0)
                        }
                        Spacer(minLength: 0)
                    }
                    .padding(6)
                    .allowsHitTesting(false)
                }

                if !item.isSeries {
                    VStack {
                        Spacer(minLength: 0)
                        HStack {
                            Spacer(minLength: 0)
                            Button(action: playItem) {
                                Image(systemName: "play.fill")
                                    .font(.caption.weight(.bold))
                                    .foregroundStyle(PTColor.bg)
                                    .frame(width: 32, height: 32)
                                    .background(PTColor.ink, in: Circle())
                            }
                            .disabled(model.externalPlayBusy)
                            .accessibilityLabel("Play \(item.title)")
                            .accessibilityIdentifier("catalog.play.\(item.imdbId)")
                        }
                    }
                    .padding(8)
                }
            }

            Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                    if !item.subtitleText.isEmpty {
                        Text(item.subtitleText).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if !item.isSeries {
                Button("Play", systemImage: "play.fill", action: playItem)
                Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(VideoQueueItem.fromCatalogItem(item), playNext: true) }
                Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(VideoQueueItem.fromCatalogItem(item), playNext: false) }
            } else {
                Button("Play", systemImage: "play.fill") {
                    Task { await model.startCatalogSeriesQueue(imdbId: item.imdbId, title: item.title, year: item.year, shuffle: false) }
                }
                Button("Shuffle", systemImage: "shuffle") {
                    Task { await model.startCatalogSeriesQueue(imdbId: item.imdbId, title: item.title, year: item.year, shuffle: true) }
                }
                Button("Browse episodes", systemImage: "tv") { onNavigate(.catalogTitle(item.imdbId, item.type)) }
            }
            Button("Sources", systemImage: "list.bullet", action: openSources)
        }
    }
}

@MainActor
struct SimilarTitlesShelfView: View {
    let isSeries: Bool
    let items: [CatalogItem]
    let loading: Bool
    @ObservedObject var model: AppModel
    var horizontalPadding: CGFloat = 20
    let onNavigate: (AppRoute) -> Void

    var body: some View {
        if (loading && items.isEmpty) || !items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                PTSectionHeader(title: isSeries ? "Similar Shows" : "Similar Movies")
                    .padding(.horizontal, horizontalPadding)
                if loading && items.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small).tint(PTColor.brand)
                        Text("Finding similar titles…").font(.subheadline).foregroundStyle(PTColor.dim)
                    }
                    .padding(.horizontal, horizontalPadding)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) {
                        LazyHStack(alignment: .top, spacing: 12) {
                            ForEach(items) { item in
                                CatalogPosterCard(item: item, model: model, width: 120, onNavigate: onNavigate)
                            }
                        }
                        .padding(.horizontal, horizontalPadding)
                    }
                }
            }
            .padding(.top, 22)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier(items.isEmpty ? "" : "similar.shelf")
        }
    }
}

@MainActor
struct CatalogShelfRowView: View {
    let shelf: CatalogShelf
    @ObservedObject var model: AppModel
    var horizontalPadding: CGFloat = 16
    var posterWidth: CGFloat = 128
    let onLoadMore: () -> Void
    let onNavigate: (AppRoute) -> Void

    private func openSeeAll() {
        model.openCatalogShelfBrowse(shelf)
        onNavigate(.catalogShelf(id: shelf.id, title: shelf.title, type: shelf.type, list: shelf.list, genre: shelf.genre))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: shelf.title, actionTitle: "See all", actionIdentifier: "shelf.seeAll.\(shelf.id)", action: openSeeAll)
                .padding(.horizontal, horizontalPadding)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(Array(shelf.items.enumerated()), id: \.element.id) { idx, item in
                        CatalogPosterCard(item: item, model: model, width: posterWidth, onNavigate: onNavigate)
                            .onAppear { if idx >= shelf.items.count - 4 { onLoadMore() } }
                    }
                    if shelf.loadingMore {
                        VStack { ProgressView().tint(PTColor.brand) }.frame(width: 72, height: posterWidth * 1.5).ptCard()
                    }
                    Button(action: openSeeAll) {
                        VStack(spacing: 10) {
                            Image(systemName: "square.grid.2x2").font(.title2.weight(.semibold)).foregroundStyle(PTColor.pearl)
                            Text("See All").font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink)
                            Image(systemName: "chevron.right").font(.caption.weight(.bold)).foregroundStyle(PTColor.dim)
                        }
                        .frame(width: posterWidth, height: posterWidth * 1.5).ptCard()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("See all \(shelf.title)")
                    .accessibilityIdentifier("shelf.seeAllCard.\(shelf.id)")
                }
                .padding(.horizontal, horizontalPadding).padding(.vertical, 2)
            }
        }
    }
}

@MainActor
struct RecentWatchesRailView: View {
    var title: String = "Recently Watched"
    let items: [RecentWatchItem]
    @ObservedObject var model: AppModel
    var horizontalPadding: CGFloat = 16
    let onNavigate: (AppRoute) -> Void

    private func artworkURLs(for item: RecentWatchItem) -> (backdrop: URL?, poster: URL?) {
        let cleanImdb = RecentWatchLogic.normalizeImdbId(item.imdbId)
        return (
            model.discoverImageURL(item.backdropUrl) ?? (cleanImdb.isEmpty ? nil : model.backdropURL(imdb: cleanImdb)),
            model.discoverImageURL(item.thumbnailUrl) ?? (cleanImdb.isEmpty ? nil : model.posterURL(imdb: cleanImdb))
        )
    }

    private func subtitleLine(for item: RecentWatchItem) -> String {
        var parts: [String] = []
        if let tag = item.episodeTag { parts.append(tag) }
        else if !item.subtitle.isEmpty { parts.append(item.subtitle) }
        if let rem = item.remainingMs { parts.append(timeLeftText(seconds: Double(rem) / 1000.0)) }
        else if item.positionMs >= 5_000 { parts.append("Resume at \(clock(Double(item.positionMs)))") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title).padding(.horizontal, horizontalPadding)
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 12) {
                    ForEach(items.prefix(20)) { item in
                        let art = artworkURLs(for: item)
                        Button { model.playRecentWatch(item, onNavigate: onNavigate) } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                WideArtView(title: item.title, kind: item.isExternalVideo ? .clip : (item.isSeries ? .show : .movie), backdropURL: art.backdrop, posterURL: art.poster, progress: item.progressFraction > 0 ? item.progressFraction : nil)
                                    .frame(width: 224)
                                Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                let sub = subtitleLine(for: item)
                                if !sub.isEmpty { Text(sub).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1) }
                            }
                            .frame(width: 224, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("recentWatch.\(item.id)")
                        .contextMenu {
                            Button("Play", systemImage: "play.fill") { model.playRecentWatch(item, onNavigate: onNavigate) }
                            if !item.imdbId.isEmpty {
                                Button("Details", systemImage: "info.circle") { onNavigate(.catalogTitle(RecentWatchLogic.normalizeImdbId(item.imdbId), item.mediaType)) }
                            }
                            Button("Remove from Recently Watched", systemImage: "trash", role: .destructive) { model.removeRecentWatch(id: item.id) }
                        }
                    }
                }
                .padding(.horizontal, horizontalPadding)
            }
        }
    }
}

@MainActor
struct CatalogShelfBrowseScreen: View {
    let shelfId: String
    let title: String
    let mediaType: String
    let initialList: String
    let genre: String
    @ObservedObject var model: AppModel
    let onNavigate: (AppRoute) -> Void

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                    PTChipButton(title: "Top", selected: model.shelfBrowseSortList == "top", identifier: "shelfBrowse.sort.top") {
                        model.setCatalogShelfBrowseSort("top")
                    }
                    PTChipButton(title: "Top Rated", selected: model.shelfBrowseSortList == "imdbRating", identifier: "shelfBrowse.sort.imdbRating") {
                        model.setCatalogShelfBrowseSort("imdbRating")
                    }
                    Spacer(minLength: 0)
                }

                CatalogInfiniteGridView(
                    items: model.shelfBrowseItems, busy: model.shelfBrowseBusy,
                    loadingMore: model.shelfBrowseLoadingMore, hasMore: model.shelfBrowseHasMore,
                    loadingText: "Loading titles…", emptyText: "No titles available right now.",
                    model: model, onLoadMore: { model.loadMoreCatalogShelfBrowse() }, onNavigate: onNavigate
                )
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle(model.shelfBrowseTitle.isEmpty ? title : model.shelfBrowseTitle)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: shelfId) {
            model.ensureCatalogShelfBrowseLoaded(id: shelfId, title: title, type: mediaType, list: initialList, genre: genre)
        }
    }
}
