import SwiftUI

// MARK: - Shared Catalog & Loading Helpers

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

// MARK: - Catalog Poster Card (Movies & TV Shelves)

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

// MARK: - Similar Titles Shelf ("More Like This")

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

// MARK: - Catalog Title Detail Screen

@MainActor
struct CatalogTitleDetailScreen: View {
    let imdbId: String
    let mediaType: String
    @ObservedObject var model: AppModel
    var onNavigate: (AppRoute) -> Void = { _ in }

    @State private var detail: CatalogTitleDetail?
    @State private var loading = true
    @State private var loadError: String?
    @State private var selectedSeason: Int?
    @State private var hideSpoilers = false
    @State private var showSeasonSheet = false
    @State private var expandSynopsis = false
    @State private var similarItems: [CatalogItem] = []
    @State private var similarLoading = false

    private var seasons: [Int] {
        guard let detail else { return [] }
        return Set(detail.episodes.map(\.season)).sorted { $0 == 0 ? false : ($1 == 0 ? true : $0 < $1) }
    }

    private var activeSeason: Int { selectedSeason ?? seasons.first ?? 1 }

    private func orderedEpisodes(for detail: CatalogTitleDetail, startingSeason: Int? = nil) -> [CatalogEpisode] {
        PlaybackContinuity.orderedSeriesEpisodes(detail.episodes, startingSeason: startingSeason, seasonOf: \.season, episodeOf: \.episode)
    }

    private var seasonEpisodes: [CatalogEpisode] {
        (detail?.episodes ?? []).filter { $0.season == activeSeason }.sorted { $0.episode < $1.episode }
    }

    private func openSources(for detail: CatalogTitleDetail, episode: CatalogEpisode? = nil) {
        if let ep = episode {
            model.openExternalSources(id: ep.id, imdbId: detail.imdbId, type: "series", title: detail.title, year: detail.year, season: ep.season, episode: ep.episode)
        } else {
            model.openExternalSources(id: detail.id, imdbId: detail.imdbId, type: detail.isSeries ? "series" : "movie", title: detail.title, year: detail.year)
        }
    }

    private func playEpisode(detail: CatalogTitleDetail, episode: CatalogEpisode) {
        let ordered = orderedEpisodes(for: detail, startingSeason: episode.season)
        let items = ordered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
        model.startVideoQueue(items, startIndex: ordered.firstIndex(of: episode) ?? 0, shuffle: false, label: detail.title)
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if loading && detail == nil {
                    PTInlineLoadingRow(text: "Loading title details…").padding(24)
                } else if let loadError, detail == nil {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(loadError).font(.subheadline).foregroundStyle(PTColor.bad)
                        Button("Retry") { Task { await loadDetail() } }.buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(20)
                } else if let detail {
                    screeningRoomHero(detail)
                    actionDeck(detail)
                    editorialMetaSection(detail)
                    if detail.isSeries && !detail.episodes.isEmpty { episodesSection(detail) }
                    if !model.settings.privateRouting {
                        SimilarTitlesShelfView(isSeries: detail.isSeries, items: similarItems, loading: similarLoading, model: model, horizontalPadding: 20, onNavigate: onNavigate)
                    }
                }
            }
            .padding(.bottom, 96)
        }
        .background(PTColor.bg.ignoresSafeArea())
        .navigationTitle(detail?.title ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(imdbId)|\(mediaType)") { await loadDetail() }
        .sheet(isPresented: $showSeasonSheet) {
            if let detail { seasonPickerSheet(detail) }
        }
    }

    @ViewBuilder
    private func screeningRoomHero(_ detail: CatalogTitleDetail) -> some View {
        let heroURL = model.discoverImageURL(detail.backdrop) ?? model.backdropURL(imdb: detail.imdbId) ?? model.discoverImageURL(detail.poster)
        let fallbackGradient = LinearGradient(colors: [PTColor.brand.opacity(0.18), PTColor.bg], startPoint: .top, endPoint: .bottom)

        ZStack(alignment: .bottomLeading) {
            if let heroURL {
                AsyncImage(url: heroURL) { phase in
                    if case .success(let image) = phase { image.resizable().aspectRatio(contentMode: .fill) } else { fallbackGradient }
                }
                .frame(height: 360).frame(maxWidth: .infinity).clipped()
            } else {
                fallbackGradient.frame(height: 320)
            }

            LinearGradient(
                stops: [
                    .init(color: PTColor.bg.opacity(0.05), location: 0.0),
                    .init(color: PTColor.bg.opacity(0.35), location: 0.45),
                    .init(color: PTColor.bg.opacity(0.88), location: 0.80),
                    .init(color: PTColor.bg, location: 1.0)
                ],
                startPoint: .top, endPoint: .bottom
            )

            VStack(alignment: .leading, spacing: 8) {
                ClearLogoView(logoURL: model.logoURL(imdb: detail.imdbId), title: detail.title)
                    .frame(maxHeight: 72, alignment: .leading)

                let metaParts = [
                    detail.year.map(String.init),
                    detail.runtime.isEmpty ? nil : detail.runtime,
                    detail.rating.isEmpty ? nil : "★ \(detail.rating)",
                    detail.isSeries && !seasons.isEmpty ? plural(seasons.count, "Season", "Seasons") : nil
                ].compactMap { $0 }
                if !metaParts.isEmpty {
                    Text(metaParts.joined(separator: "  ·  "))
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(PTColor.ink.opacity(0.82))
                }
                if detail.inLibrary {
                    HStack(spacing: 5) {
                        Circle().fill(PTColor.ok).frame(width: 6, height: 6)
                        Text(detail.savedLocally ? "Saved on device" : "In PearTube library")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(PTColor.ok)
                    }
                }
            }
            .padding(.horizontal, 20).padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func actionDeck(_ detail: CatalogTitleDetail) -> some View {
        let primaryEpisode = detail.isSeries ? (seasonEpisodes.first ?? orderedEpisodes(for: detail).first) : nil
        let allOrdered = detail.isSeries ? orderedEpisodes(for: detail, startingSeason: primaryEpisode?.season) : []

        VStack(spacing: 14) {
            Button {
                if detail.isSeries, let ep = primaryEpisode, !allOrdered.isEmpty {
                    playEpisode(detail: detail, episode: ep)
                } else {
                    Task {
                        if let ep = primaryEpisode {
                            await model.playAnyTitle(id: ep.id, imdbId: detail.imdbId, type: "series", title: detail.title, year: detail.year, season: ep.season, episode: ep.episode)
                        } else {
                            await model.playAnyTitle(id: detail.id, imdbId: detail.imdbId, type: detail.isSeries ? "series" : "movie", title: detail.title, year: detail.year)
                        }
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if model.externalPlayBusy {
                        ProgressView().controlSize(.mini).tint(PTColor.pearlInk)
                        Text("Starting…")
                    } else {
                        Image(systemName: "play.fill")
                        Text(primaryEpisode.map { "Play \($0.code)" } ?? "Play")
                    }
                }
                .font(.system(size: 15.5, weight: .bold))
                .foregroundStyle(PTColor.pearlInk)
                .frame(maxWidth: .infinity).frame(height: 48)
                .background(PTColor.pearl, in: Capsule())
            }
            .buttonStyle(PTTactileButtonStyle())
            .disabled(model.externalPlayBusy)
            .accessibilityIdentifier("catalog.detail.play")

            HStack(spacing: 0) {
                detailGlyphAction(icon: "globe", label: "Sources", id: "catalog.detail.sources") { openSources(for: detail, episode: primaryEpisode) }
                if detail.isSeries && allOrdered.count > 1 {
                    detailGlyphAction(icon: "shuffle", label: "Shuffle", id: "catalog.detail.shuffle") {
                        model.startVideoQueue(allOrdered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }, startIndex: 0, shuffle: true, label: detail.title)
                    }
                } else if !detail.isSeries {
                    detailGlyphAction(icon: "text.append", label: "Queue", id: "catalog.detail.queue") {
                        model.enqueueVideo(VideoQueueItem.fromCatalogMovie(detail: detail), playNext: false)
                    }
                }
                detailGlyphAction(icon: "tv", label: "Cast", id: "catalog.detail.cast") { model.showCast = true }
            }
        }
        .padding(.horizontal, 20).padding(.top, 4).padding(.bottom, 18)
    }

    private func detailGlyphAction(icon: String, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon).font(.system(size: 18, weight: .medium)).foregroundStyle(PTColor.ink)
                Text(label).font(.system(size: 11.5, weight: .medium)).foregroundStyle(PTColor.dim)
            }
            .frame(maxWidth: .infinity).padding(.vertical, 6).contentShape(Rectangle())
        }
        .buttonStyle(PTTactileButtonStyle())
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func editorialMetaSection(_ detail: CatalogTitleDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !detail.description.isEmpty {
                Text(detail.description)
                    .font(.system(size: 14)).lineSpacing(3.5).foregroundStyle(PTColor.ink.opacity(0.84))
                    .lineLimit(expandSynopsis ? nil : 3)
                    .onTapGesture { withAnimation(.easeInOut(duration: 0.2)) { expandSynopsis.toggle() } }
            }
            if !detail.genres.isEmpty {
                Text(detail.genres.prefix(4).joined(separator: "  ·  ")).font(.system(size: 12, weight: .medium)).foregroundStyle(PTColor.dim)
            }
            if !detail.cast.isEmpty {
                Text("Starring \(detail.cast.prefix(5).joined(separator: ", "))").font(.system(size: 12)).foregroundStyle(PTColor.dim.opacity(0.85)).lineLimit(2)
            }
        }
        .padding(.horizontal, 20).padding(.bottom, 20)
    }

    @ViewBuilder
    private func episodesSection(_ detail: CatalogTitleDetail) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Button { if seasons.count > 1 { showSeasonSheet = true } } label: {
                    HStack(spacing: 6) {
                        Text(activeSeason == 0 ? "Specials" : "Season \(activeSeason)").font(.system(size: 14, weight: .semibold)).foregroundStyle(PTColor.ink)
                        Text("· \(seasonEpisodes.count)").font(.system(size: 12.5, design: .monospaced)).foregroundStyle(PTColor.dim)
                        if seasons.count > 1 { Image(systemName: "chevron.down").font(.system(size: 11, weight: .semibold)).foregroundStyle(PTColor.pearl) }
                    }
                    .padding(.horizontal, 14).padding(.vertical, 8).background(PTColor.raised, in: Capsule())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityIdentifier("catalog.season.\(activeSeason)")

                Spacer()

                Button { withAnimation(.easeInOut(duration: 0.2)) { hideSpoilers.toggle() } } label: {
                    HStack(spacing: 5) {
                        Circle().fill(hideSpoilers ? PTColor.pearlInk : PTColor.dim).frame(width: 6, height: 6)
                        Text(hideSpoilers ? "Spoilers hidden" : "Hide spoilers")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(hideSpoilers ? PTColor.pearlInk : PTColor.dim)
                    }
                    .padding(.horizontal, 12).padding(.vertical, 7)
                    .background(hideSpoilers ? PTColor.pearl : PTColor.raised, in: Capsule())
                }
                .buttonStyle(PTTactileButtonStyle())
            }
            .padding(.horizontal, 20)

            PTDivider(inset: 20)

            LazyVStack(spacing: 0) {
                ForEach(Array(seasonEpisodes.enumerated()), id: \.element.id) { idx, ep in
                    if idx > 0 { PTDivider(inset: 20) }
                    screeningRoomEpisodeRow(detail: detail, ep: ep).padding(.horizontal, 20)
                }
            }
        }
    }

    @ViewBuilder
    private func screeningRoomEpisodeRow(detail: CatalogTitleDetail, ep: CatalogEpisode) -> some View {
        let shield = hideSpoilers && !ep.inLibrary
        let stillURL = model.discoverImageURL(ep.thumbnail) ?? model.discoverImageURL(detail.backdrop)

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 14) {
                Button { playEpisode(detail: detail, episode: ep) } label: {
                    ZStack {
                        if let stillURL {
                            AsyncImage(url: stillURL) { phase in
                                if case .success(let img) = phase { img.resizable().aspectRatio(contentMode: .fill) } else { PTColor.raised }
                            }
                            .blur(radius: shield ? 14 : 0)
                        } else {
                            PTColor.raised
                        }
                        PTColor.bg.opacity(0.28)
                        Circle()
                            .fill(PTColor.bg.opacity(0.62))
                            .overlay(Circle().strokeBorder(PTColor.pearl.opacity(0.82), lineWidth: 1))
                            .frame(width: 34, height: 34)
                            .overlay(Image(systemName: "play.fill").font(.system(size: 13, weight: .bold)).foregroundStyle(PTColor.pearl))
                        VStack {
                            Spacer()
                            HStack {
                                Text(ep.code)
                                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(PTColor.ink)
                                    .padding(.horizontal, 6).padding(.vertical, 2)
                                    .background(PTColor.bg.opacity(0.78), in: RoundedRectangle(cornerRadius: 4))
                                Spacer()
                            }
                            .padding(6)
                        }
                    }
                    .frame(width: 144, height: 81)
                    .opticalFrame(cornerRadius: 10)
                }
                .buttonStyle(PTTactileButtonStyle())
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("catalog.episode.play.\(ep.code)")

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 5) {
                        Text("\(ep.episode). \(ep.title)").font(.system(size: 14.5, weight: .semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                        if ep.inLibrary { Image(systemName: "checkmark.circle.fill").font(.caption).foregroundStyle(PTColor.ok) }
                    }
                    let metaLine = [detail.runtime.isEmpty ? nil : detail.runtime, ep.released.prefix(10).isEmpty ? nil : String(ep.released.prefix(10))].compactMap { $0 }.joined(separator: " · ")
                    if !metaLine.isEmpty { Text(metaLine).font(.system(size: 11.5)).foregroundStyle(PTColor.dim) }
                    HStack(spacing: 8) {
                        Button { openSources(for: detail, episode: ep) } label: {
                            Text("Sources").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 10).padding(.vertical, 5).background(PTColor.raised, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityIdentifier("catalog.episode.sources.\(ep.code)")

                        Button { model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: false) } label: {
                            Image(systemName: "text.append").font(.system(size: 12, weight: .semibold)).foregroundStyle(PTColor.dim)
                                .frame(width: 28, height: 26).background(PTColor.raised, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityLabel("Add \(ep.code) to Queue")
                        .accessibilityIdentifier("catalog.episode.queue.\(ep.code)")
                    }
                    .padding(.top, 2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if !ep.overview.isEmpty {
                Text(shield ? "Spoiler hidden · Toggle off Hide spoilers to read synopsis" : ep.overview)
                    .font(.system(size: 12.5)).lineSpacing(2.5)
                    .foregroundStyle(shield ? PTColor.dim.opacity(0.6) : PTColor.dim)
                    .italic(shield).lineLimit(3)
            }
        }
        .padding(.vertical, 14)
        .contextMenu {
            Button("Play", systemImage: "play.fill") { playEpisode(detail: detail, episode: ep) }
            Button("Play Next", systemImage: "text.insert") { model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: true) }
            Button("Add to Queue", systemImage: "text.append") { model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: false) }
            Button("Sources", systemImage: "list.bullet") { openSources(for: detail, episode: ep) }
        }
    }

    private func seasonPickerSheet(_ detail: CatalogTitleDetail) -> some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 10) {
                    PTEngravedSectionHeader(index: "SEASONS", title: detail.title, statusText: "\(seasons.count) AVAILABLE", statusColor: PTColor.pearl)
                    ForEach(seasons, id: \.self) { seasonNum in
                        let eps = detail.episodes.filter { $0.season == seasonNum }
                        let saved = eps.filter(\.inLibrary).count
                        let isSel = seasonNum == activeSeason
                        Button { selectedSeason = seasonNum; showSeasonSheet = false } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(seasonNum == 0 ? "Specials" : "Season \(seasonNum)").font(.system(size: 15, weight: .semibold)).foregroundStyle(isSel ? PTColor.pearlInk : PTColor.ink)
                                    Text("\(plural(eps.count, "episode", "episodes"))\(saved > 0 ? " · \(saved) in library" : "")").font(.system(size: 12)).foregroundStyle(isSel ? PTColor.pearlInk.opacity(0.72) : PTColor.dim)
                                }
                                Spacer()
                                if isSel { Image(systemName: "checkmark").font(.system(size: 14, weight: .bold)).foregroundStyle(PTColor.pearlInk) }
                            }
                            .padding(.horizontal, 16).padding(.vertical, 14)
                            .background(isSel ? PTColor.pearl : PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityIdentifier("catalog.season.\(seasonNum)")
                    }
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showSeasonSheet = false } } }
        }
        .presentationDetents([.medium, .large])
    }

    private func loadDetail() async {
        loading = true; loadError = nil; similarItems = []; similarLoading = false
        var loadedDetail: CatalogTitleDetail?
        do {
            let loaded = try await model.loadCatalogTitleDetail(imdbId: imdbId, type: mediaType)
            detail = loaded; loadedDetail = loaded
            if selectedSeason == nil {
                selectedSeason = loaded.episodes.first(where: { $0.season > 0 })?.season ?? loaded.episodes.first?.season
            }
        } catch {
            loadError = error.localizedDescription
        }
        loading = false
        guard let loaded = loadedDetail, !model.settings.privateRouting, !Task.isCancelled else { return }
        similarLoading = true
        let similar = await model.loadSimilarTitles(imdbId: loaded.imdbId.isEmpty ? imdbId : loaded.imdbId, mediaType: loaded.isSeries ? "series" : "movie", title: loaded.title, genres: loaded.genres, year: loaded.year)
        if !Task.isCancelled { similarItems = similar; similarLoading = false }
    }
}

// MARK: - External Sources Sheet

@MainActor
struct ExternalSourcesSheet: View {
    @ObservedObject var model: AppModel
    let target: ExternalSourcesRequest
    @Environment(\.dismiss) private var dismiss
    @State private var filter: String = "All"

    private let filterOptions = ["All", "Instant", "4K", "1080p", "HDR", "P2P"]

    private func matchesFilter(_ c: ExternalStreamCandidate) -> Bool {
        let low = "\(c.title) \(c.resolution) \(c.quality) \(c.badges.joined(separator: " "))".lowercased()
        switch filter {
        case "Instant": return c.cached || c.kind == "direct"
        case "4K": return low.contains("2160") || low.contains("4k") || low.contains("uhd")
        case "1080p": return low.contains("1080")
        case "HDR": return low.contains("hdr") || low.contains("dolby vision") || low.contains("dv")
        case "P2P": return c.sourceKind == "p2p-magnet" || c.providerType.lowercased() == "torrent"
        default: return true
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("VIEWING EDITIONS").font(.system(size: 10.5, weight: .bold, design: .monospaced)).tracking(1.1).foregroundStyle(PTColor.dim)
                        Text(target.title).font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                        if !target.subtitle.isEmpty { Text(target.subtitle).font(.caption).foregroundStyle(PTColor.dim) }
                    }

                    if model.externalSourcesBusy {
                        PTInlineLoadingRow(text: "Searching PearTube & external indexers…").padding(.vertical, 12)
                    }

                    if let err = model.externalSourcesError, !err.isEmpty {
                        Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                            .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.bad.opacity(0.45), lineWidth: 1))
                    }

                    if let res = model.externalSourcesResult {
                        let extraWarnings = res.warnings.filter { w in !w.isEmpty && !res.errors.contains { !$0.message.isEmpty && w.contains($0.message) } }
                        if !res.errors.isEmpty || !extraWarnings.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(res.errors) { Text("\($0.indexer): \($0.message)").font(.caption).foregroundStyle(PTColor.warn) }
                                ForEach(extraWarnings, id: \.self) { Text($0).font(.caption).foregroundStyle(PTColor.warn) }
                            }
                            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.warn.opacity(0.4), lineWidth: 1))
                        }

                        if !res.peartube.library.isEmpty || !res.peartube.global.isEmpty { peartubeHitsSection(res.peartube) }

                        if !res.candidates.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 7) {
                                    ForEach(filterOptions, id: \.self) { opt in
                                        let sel = filter == opt
                                        Button { filter = opt } label: {
                                            Text(opt).font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(sel ? PTColor.pearlInk : PTColor.dim)
                                                .padding(.horizontal, 12).padding(.vertical, 6)
                                                .background(sel ? PTColor.pearl : PTColor.surface, in: Capsule())
                                        }
                                        .buttonStyle(PTTactileButtonStyle())
                                    }
                                }
                            }
                        }

                        externalCandidatesSection(res)
                    }
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .navigationTitle("Sources")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { Task { await model.refreshExternalSources() } } label: { Image(systemName: "arrow.clockwise") }
                        .disabled(model.externalSourcesBusy)
                        .accessibilityIdentifier("external.sources.refresh")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }.accessibilityIdentifier("external.sources.close")
                }
            }
        }
        .presentationDetents([.large])
    }

    @ViewBuilder
    private func peartubeHitRow(
        badge: String, badgeFg: Color, badgeBg: Color, tagDetail: String? = nil,
        title: String, meta: String?, disabled: Bool = false, identifier: String,
        accentBorder: Color? = nil, action: @escaping () -> Void
    ) -> some View {
        let base = HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    Text(badge).font(.caption2.weight(.semibold)).foregroundStyle(badgeFg)
                        .padding(.horizontal, 7).padding(.vertical, 3).background(badgeBg, in: Capsule())
                    if let tagDetail { Text(tagDetail).font(.caption2.weight(.medium)).foregroundStyle(PTColor.dim) }
                }
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                if let meta, !meta.isEmpty { Text(meta).font(.caption).foregroundStyle(PTColor.dim) }
            }
            Spacer(minLength: 8)
            Button("Play", action: action).buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(disabled).accessibilityIdentifier(identifier)
        }
        .padding(12)

        if let accentBorder {
            base.background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(accentBorder, lineWidth: 1))
        } else {
            base.ptCard()
        }
    }

    @ViewBuilder
    private func peartubeHitsSection(_ hits: ExternalPearTubeHits) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "On PearTube")
            ForEach(hits.library) { entry in
                peartubeHitRow(
                    badge: "PearTube", badgeFg: PTColor.bg, badgeBg: PTColor.ok, tagDetail: whereLabel(for: entry),
                    title: entry.title, meta: entry.size > 0 ? bytes(entry.size) : nil,
                    identifier: "external.peartube.play.\(entry.key)", accentBorder: PTColor.ok.opacity(0.45)
                ) { dismiss(); model.play(entry) }
            }
            ForEach(hits.global) { hit in
                peartubeHitRow(
                    badge: "PearTube P2P", badgeFg: PTColor.brandRing, badgeBg: PTColor.brand.opacity(0.22),
                    title: hit.title, meta: "\(bytes(hit.size)) · \(plural(max(1, hit.relays), "relay", "relays"))",
                    disabled: hit.magnetUrl.isEmpty, identifier: "external.global.play.\(hit.id)"
                ) { dismiss(); Task { await model.openURI(hit.magnetUrl) } }
            }
        }
    }

    @ViewBuilder
    private func externalCandidatesSection(_ res: ExternalSearchResult) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "External releases & magnets")
            if res.candidates.isEmpty {
                let anyReady = model.externalConfig.capabilities.ready || model.externalConfig.capabilities.p2pMagnetIndex
                VStack(alignment: .leading, spacing: 10) {
                    Text(anyReady
                         ? "No PearTube P2P magnets or external releases were found for this title."
                         : "Enable embedded BitTorrent or configure an indexer, debrid provider, or Usenet server in Settings to search and stream external releases.")
                        .font(.subheadline).foregroundStyle(PTColor.dim)
                    if !anyReady {
                        Button("Open Streaming Settings") { dismiss(); model.showSettings = true }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .accessibilityIdentifier("external.sources.openSettings")
                    }
                }
                .padding(.vertical, 6)
            } else {
                let visible = res.candidates.filter(matchesFilter)
                let recommendedId = visible.first(where: { !$0.rejected && ($0.cached || $0.kind == "direct") })?.id
                if visible.isEmpty {
                    Text("No releases match \"\(filter)\".").font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 8)
                } else {
                    ForEach(visible) { candidate in
                        ExternalCandidateCardView(candidate: candidate, homeRelayConfigured: res.homeRelayConfigured, meta: target, model: model, identifierPrefix: "external.candidate", recommended: candidate.id == recommendedId)
                    }
                }
            }
        }
    }
}

@MainActor
struct ExternalCandidateCardView: View {
    let candidate: ExternalStreamCandidate
    let homeRelayConfigured: Bool
    let meta: ExternalSourcesRequest
    @ObservedObject var model: AppModel
    var identifierPrefix: String = "external.candidate"
    var recommended: Bool = false

    private var canRelaySave: Bool {
        homeRelayConfigured && (candidate.providerType.lowercased() != "torrent" || candidate.cached || model.externalConfig.debrid.contains { $0.enabled && $0.hasApiKey })
    }

    private var resShort: String {
        let low = "\(candidate.resolution) \(candidate.quality) \(candidate.title)".lowercased()
        if low.contains("2160") || low.contains("4k") || low.contains("uhd") { return "4K" }
        if low.contains("1080") { return "1080p" }
        if low.contains("720") { return "720p" }
        if low.contains("480") { return "480p" }
        return candidate.sourceKind == "p2p-magnet" ? "P2P" : "HD"
    }

    private var hdrTag: String? {
        let low = "\(candidate.badges.joined(separator: " ")) \(candidate.title)".lowercased()
        if low.contains("dolby vision") || low.contains("dovi") || low.contains(".dv.") { return "DV" }
        if low.contains("hdr10+") { return "HDR+" }
        return low.contains("hdr") ? "HDR" : nil
    }

    private var editionHeadline: String {
        let low = "\(candidate.badges.joined(separator: " ")) \(candidate.title)".lowercased()
        var parts: [String] = []
        if low.contains("remux") { parts.append("Remux") }
        else if low.contains("bluray") || low.contains("blu-ray") { parts.append("Blu-Ray") }
        else if low.contains("web-dl") || low.contains("webdl") { parts.append("WEB-DL") }
        else if low.contains("webrip") { parts.append("WEBRip") }
        if low.contains("atmos") { parts.append("Atmos") }
        else if low.contains("truehd") { parts.append("TrueHD") }
        else if low.contains("ddp") || low.contains("eac3") { parts.append("DDP 5.1") }
        else if low.contains("dts") { parts.append("DTS") }
        if !parts.isEmpty { return parts.joined(separator: " · ") }
        let badges = candidate.badges.prefix(2).joined(separator: " · ")
        return badges.isEmpty ? (candidate.cached ? "Instant Stream" : "Release") : badges
    }

    private var deliverySignal: (String, Color) {
        if candidate.rejected { return ("Filtered", PTColor.dim) }
        if candidate.cached {
            let prov = candidate.cachedProviders.first ?? ""
            return (prov.isEmpty ? "Instant" : "Instant · \(prov)", PTColor.ok)
        }
        if candidate.kind == "direct" { return ("Direct", PTColor.ok) }
        if candidate.sourceKind == "p2p-magnet" { return (candidate.relays > 0 ? "\(candidate.relays) relays" : "PearTube P2P", PTColor.brandHover) }
        if candidate.kind == "nzb" { return ("Usenet", PTColor.brandHover) }
        if candidate.seeders > 0 { return ("\(candidate.seeders) peers", PTColor.dim) }
        return ("Stream", PTColor.dim)
    }

    var body: some View {
        let saveState = model.saveStates["ext:\(candidate.id)"] ?? .idle
        let delivery = deliverySignal

        VStack(alignment: .leading, spacing: 10) {
            if recommended {
                Text("RECOMMENDED EDITION").font(.system(size: 10, weight: .bold, design: .monospaced)).tracking(1.0).foregroundStyle(PTColor.ok)
            }

            HStack(spacing: 12) {
                VStack(spacing: 2) {
                    Text(resShort).font(.system(size: resShort.count <= 2 ? 15 : 12, weight: .bold, design: .monospaced)).foregroundStyle(candidate.rejected ? PTColor.dim : PTColor.ink)
                    if let hdr = hdrTag { Text(hdr).font(.system(size: 9.5, weight: .bold, design: .monospaced)).foregroundStyle(PTColor.warn) }
                }
                .frame(width: 54, height: 54)
                .ptCard(fill: PTColor.bg, cornerRadius: 12)
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(resShort == "4K" ? PTColor.pearl.opacity(0.3) : Color.clear, lineWidth: PTStroke.hairline))

                VStack(alignment: .leading, spacing: 3) {
                    Text(editionHeadline).font(.system(size: 14.5, weight: .semibold)).foregroundStyle(candidate.rejected ? PTColor.dim : PTColor.ink).lineLimit(1)
                    HStack(spacing: 6) {
                        Circle().fill(delivery.1).frame(width: 5, height: 5)
                        Text(delivery.0).font(.system(size: 12, weight: .semibold)).foregroundStyle(delivery.1).lineLimit(1)
                        if candidate.sizeBytes > 0 { Text("· \(bytes(candidate.sizeBytes))").font(.system(size: 11.5)).foregroundStyle(PTColor.dim).lineLimit(1) }
                    }
                    Text(candidate.title).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(PTColor.dim.opacity(0.72)).lineLimit(1)
                    if candidate.rejected && !candidate.rejectedReason.isEmpty {
                        Text("Filtered: \(candidate.rejectedReason)").font(.caption2).foregroundStyle(PTColor.warn)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button { Task { await model.playExternalCandidate(candidate, meta: meta) } } label: {
                    ZStack {
                        Circle().fill(recommended ? PTColor.pearl : PTColor.surface)
                        if model.externalPlayBusy {
                            ProgressView().controlSize(.mini).tint(recommended ? PTColor.pearlInk : PTColor.pearl)
                        } else {
                            Image(systemName: "play.fill").font(.system(size: 13.5, weight: .bold)).foregroundStyle(recommended ? PTColor.pearlInk : PTColor.pearl)
                        }
                    }
                    .frame(width: 36, height: 36)
                }
                .buttonStyle(PTTactileButtonStyle())
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("\(identifierPrefix).play.\(candidate.id)")
            }

            HStack(spacing: 8) {
                if canRelaySave {
                    Menu {
                        Button("Save to Home Relay", systemImage: "server.rack") { Task { await model.saveExternalCandidate(candidate, meta: meta, target: "relay") } }
                        Button("Save on this device", systemImage: "arrow.down.circle") { Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") } }
                    } label: {
                        saveCapsuleLabel(defaultTitle: "Save to Relay", state: saveState)
                    }
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                } else {
                    Button { Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") } } label: {
                        saveCapsuleLabel(defaultTitle: "Save", state: saveState)
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                }
                if let idx = candidate.indexers.first, !idx.isEmpty {
                    Text(idx).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(PTColor.dim)
                }
                Spacer(minLength: 0)
            }

            if case .failed(let msg) = saveState { Text(msg).font(.caption).foregroundStyle(PTColor.bad) }
        }
        .padding(13)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(alignment: .leading) { if recommended { Rectangle().fill(PTColor.ok).frame(width: 3) } }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(recommended ? PTColor.pearl.opacity(0.32) : Color.clear, lineWidth: PTStroke.hairline))
        .opacity(candidate.rejected ? 0.68 : 1.0)
    }

    private func saveCapsuleLabel(defaultTitle: String, state: InlineSaveState) -> some View {
        Group {
            switch state {
            case .saving: HStack(spacing: 5) { ProgressView().controlSize(.mini); Text("Saving…") }
            case .saved(let msg): Label(msg, systemImage: "checkmark")
            case .idle, .failed: Label(defaultTitle, systemImage: "arrow.down.to.line")
            }
        }
        .font(.caption.weight(.semibold))
        .foregroundStyle(PTColor.ink)
        .padding(.horizontal, 11).padding(.vertical, 6)
        .background(PTColor.surface, in: Capsule())
    }
}

// MARK: - Settings: Streaming Providers & Indexers

@MainActor
struct ExternalProvidersSettingsSection: View {
    @ObservedObject var model: AppModel
    var privateRoutingDraft: Bool? = nil

    private enum ProviderAction {
        case debrid(DebridProviderConfig)
        case indexer(IndexerConfig)

        var title: String {
            switch self {
            case .debrid(let p): return p.name
            case .indexer(let i): return i.name
            }
        }
        var message: String {
            switch self {
            case .debrid(let p): return "\(p.kindLabel)\(p.apiKeyPreview.isEmpty ? "" : " · \(p.apiKeyPreview)")"
            case .indexer(let i): return i.url.isEmpty ? i.kindLabel : i.url
            }
        }
        var testLabel: String {
            switch self {
            case .debrid: return "Test Connection"
            case .indexer: return "Test Indexer"
            }
        }
    }

    @State private var showAddDebrid = false
    @State private var showAddIndexer = false
    @State private var showAddUsenet = false
    @State private var showUsenetPanel = false
    @State private var selectedAction: ProviderAction?
    @State private var testFeedback: [String: ExternalTestResult] = [:]
    @State private var testingKeys: Set<String> = []

    @State private var bridgeEnabled = false
    @State private var bridgeType = UsenetBridgeKind.nzbdav
    @State private var bridgeUrl = ""
    @State private var bridgeApiKey = ""

    @State private var torrentEnabled = true
    @State private var torrentEngineUrl = ""
    @State private var torrentCacheMaxMb = "512"
    @State private var torrentMaxConnections = 64
    @State private var torrentSeedingEnabled = false
    @State private var torrentMaxUploadKbps = "0"
    @State private var torrentSeedRatioLimit = "1.0"
    @State private var torrentDhtEnabled = true
    @State private var showTorrentAdvanced = false

    @State private var shareMagnetIndex = true

    @State private var homeRelayEnabled = false
    @State private var homeRelayUrl = ""
    @State private var homeRelayToken = ""

    @State private var maxResolution = ExternalResolutionCeiling.r2160p
    @State private var preferCached = true
    @State private var preferHdr = true
    @State private var excludeCam = true
    @State private var allowExternalOverClearnet = false

    private var cfg: ExternalStreamingConfig { model.externalConfig }
    private var isPrivateRouting: Bool { (privateRoutingDraft ?? false) || model.settings.privateRouting || model.status.flag("privateRouting") }

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            if let msg = model.externalConfigMessage, !msg.isEmpty { statusBanner(msg, tint: PTColor.ok, bgOpacity: 0.12) }
            if let err = model.externalConfigError, !err.isEmpty { statusBanner(err, tint: PTColor.bad, bgOpacity: 0.14) }

            // 01 · DEBRID
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(index: "01", title: "Debrid", statusText: cfg.debrid.isEmpty ? nil : "\(cfg.debrid.count) ACTIVE", statusColor: PTColor.ok) {
                    if !cfg.debrid.isEmpty { headerAddButton("settings.external.addDebrid") { showAddDebrid = true } }
                }

                if cfg.debrid.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Connect a Debrid Service").font(.system(size: 15, weight: .semibold)).foregroundStyle(PTColor.ink)
                            Text("Instant 4K cached playback via Real-Debrid, TorBox, AllDebrid, and more.").font(.system(size: 12.5)).foregroundStyle(PTColor.dim)
                        }
                        Button { showAddDebrid = true } label: {
                            Label("Connect Service", systemImage: "plus")
                                .font(.system(size: 14, weight: .bold)).foregroundStyle(PTColor.pearlInk)
                                .frame(maxWidth: .infinity).frame(height: 42).background(PTColor.pearl, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .disabled(model.externalConfigBusy)
                        .accessibilityIdentifier("settings.external.addDebrid")
                    }
                    .padding(16).ptCard()
                } else {
                    VStack(spacing: 10) {
                        ForEach(Array(cfg.debrid.enumerated()), id: \.element.id) { idx, provider in
                            let key = "debrid:\(provider.id)"
                            let res = testFeedback[key]
                            PTActiveRackModule(
                                index: idx, code: ptDebridMonogram(provider.type), accent: ptDebridAccent(provider.type),
                                title: provider.name, monoDetail: "\(provider.kindLabel)\(provider.apiKeyPreview.isEmpty ? "" : " · \(provider.apiKeyPreview)")",
                                testDetail: res?.detail, testOk: res?.ok, testing: testingKeys.contains(key),
                                onTest: { Task { await runTest(key: key, kind: "debrid", id: provider.id) } },
                                onConfigure: { selectedAction = .debrid(provider) }
                            )
                            .contextMenu {
                                Button("Test Connection", systemImage: "arrow.clockwise") { Task { await runTest(key: key, kind: "debrid", id: provider.id) } }
                                Button("Remove \(provider.name)", systemImage: "trash", role: .destructive) { Task { await removeDebrid(provider.id) } }
                            }
                        }
                    }
                }
            }
            .accessibilityIdentifier("settings.external.status")

            // 02 · INDEXERS
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(index: "02", title: "Indexers", statusText: cfg.indexers.isEmpty ? "P2P" : "\(cfg.indexers.count) + P2P", statusColor: PTColor.ok) {
                    if !cfg.indexers.isEmpty { headerAddButton("settings.external.addIndexer") { showAddIndexer = true } }
                }

                HStack(spacing: 12) {
                    PTProviderMonogramBadge(code: "P2P", tint: isPrivateRouting ? PTColor.warn : PTColor.ok)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("PearTube P2P Index").font(.system(size: 14.5, weight: .semibold)).foregroundStyle(PTColor.ink)
                        Text(isPrivateRouting ? "Paused by 2-Hop Interlock" : "Built-in swarm magnet index")
                            .font(.system(size: 12)).foregroundStyle(isPrivateRouting ? PTColor.warn : PTColor.dim)
                            .accessibilityIdentifier("settings.external.p2pMagnetIndex.status")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    PTHardwareSwitch(
                        isOn: Binding(
                            get: { isPrivateRouting ? false : shareMagnetIndex },
                            set: { next in
                                shareMagnetIndex = next
                                guard !isPrivateRouting, next != cfg.shareMagnetIndex else { return }
                                Task { _ = await model.updateExternalConfig(["shareMagnetIndex": next]) }
                            }
                        ),
                        disabled: model.externalConfigBusy || isPrivateRouting
                    )
                    .accessibilityIdentifier("settings.external.shareMagnetIndex")
                }
                .padding(.horizontal, 16).padding(.vertical, 14).ptCard()

                if cfg.indexers.isEmpty {
                    Button { showAddIndexer = true } label: {
                        Label("Add Indexer", systemImage: "plus")
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity).frame(height: 44).background(PTColor.raised, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(model.externalConfigBusy)
                    .accessibilityIdentifier("settings.external.addIndexer")
                } else {
                    VStack(spacing: 10) {
                        ForEach(Array(cfg.indexers.enumerated()), id: \.element.id) { idx, indexer in
                            let key = "indexer:\(indexer.id)"
                            let res = testFeedback[key]
                            PTActiveRackModule(
                                index: idx, code: ptIndexerMonogram(indexer.type), accent: ptIndexerAccent(indexer.type),
                                title: indexer.name, monoDetail: indexer.url.isEmpty ? indexer.kindLabel : indexer.url,
                                testDetail: res?.detail, testOk: res?.ok, testing: testingKeys.contains(key),
                                onTest: { Task { await runTest(key: key, kind: "indexer", id: indexer.id) } },
                                onConfigure: { selectedAction = .indexer(indexer) }
                            )
                            .contextMenu {
                                Button("Test Indexer", systemImage: "arrow.clockwise") { Task { await runTest(key: key, kind: "indexer", id: indexer.id) } }
                                Button("Remove \(indexer.name)", systemImage: "trash", role: .destructive) { Task { await removeIndexer(indexer.id) } }
                            }
                        }
                    }
                }
            }

            // 03 · ENGINES & HANDOFF
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(index: "03", title: "Engines & Handoff", statusText: cfg.capabilities.torrent.available ? "READY" : "STANDBY", statusColor: cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim)

                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            PTProviderMonogramBadge(code: "BT", tint: cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim, size: 32)
                            Spacer()
                            PTHardwareSwitch(
                                isOn: Binding(get: { torrentEnabled }, set: { torrentEnabled = $0; Task { await saveTorrentConfig() } }),
                                disabled: model.externalConfigBusy, activeColor: PTColor.ok
                            )
                            .accessibilityIdentifier("settings.external.torrent.enabled")
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text("BitTorrent").font(.system(size: 14.5, weight: .semibold)).foregroundStyle(PTColor.ink)
                            Text("\(cfg.capabilities.torrent.activeTorrents) active · \(torrentCacheMaxMb)M")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim)
                                .accessibilityIdentifier("settings.external.torrent.status")
                            Button(showTorrentAdvanced ? "Hide tuning" : "Tune ›") {
                                withAnimation(.easeInOut(duration: 0.2)) { showTorrentAdvanced.toggle() }
                            }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("settings.external.torrent.advanced")
                        }
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading).ptCard()

                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            PTProviderMonogramBadge(code: "NZB", tint: (!cfg.usenet.servers.isEmpty || bridgeEnabled) ? PTColor.brandHover : PTColor.dim, size: 32)
                            Spacer()
                            Button("+ Add") { showAddUsenet = true }
                                .font(.system(size: 11, weight: .semibold)).foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 9).padding(.vertical, 4).background(PTColor.surface, in: Capsule())
                                .disabled(model.externalConfigBusy)
                                .accessibilityIdentifier("settings.external.addUsenet")
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Usenet").font(.system(size: 14.5, weight: .semibold)).foregroundStyle(PTColor.ink)
                            Text(cfg.usenet.servers.isEmpty ? (bridgeEnabled ? bridgeType.label : "Off") : "\(cfg.usenet.servers.count) NNTP\(bridgeEnabled ? " + Bridge" : "")")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle((!cfg.usenet.servers.isEmpty || bridgeEnabled) ? PTColor.brandHover : PTColor.dim)
                            Button(showUsenetPanel ? "Hide tuning" : "Tune ›") {
                                withAnimation(.easeInOut(duration: 0.2)) { showUsenetPanel.toggle() }
                            }
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("settings.external.usenet.advanced")
                        }
                    }
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading).ptCard()
                }

                if showUsenetPanel {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("NNTP Servers").font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink)
                            Spacer()
                            Button("+ Add NNTP") { showAddUsenet = true }.font(.caption.weight(.semibold)).foregroundStyle(PTColor.pearl).disabled(model.externalConfigBusy)
                        }
                        if cfg.usenet.servers.isEmpty {
                            Text("No NNTP servers configured yet.").font(.caption).foregroundStyle(PTColor.dim)
                        } else {
                            ForEach(cfg.usenet.servers) { usenetRow($0) }
                        }
                        PTDivider()
                        PTHardwareToggleLine(title: "Usenet HTTP Bridge", subtitle: bridgeEnabled ? bridgeType.label : "Optional nzbdav / SABnzbd / NZBGet bridge", isOn: $bridgeEnabled, disabled: model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.usenet.bridge.enabled")

                        if bridgeEnabled || !bridgeUrl.isEmpty {
                            Picker("Bridge type", selection: $bridgeType) {
                                ForEach(UsenetBridgeKind.allCases) { Text($0.label).tag($0) }
                            }
                            .pickerStyle(.segmented)
                            .accessibilityIdentifier("settings.external.usenet.bridge.type")

                            TextField("Bridge URL (http(s)://…)", text: $bridgeUrl)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .padding(10).ptFieldChrome(fill: PTColor.bg)
                                .accessibilityIdentifier("settings.external.usenet.bridge.url")

                            SecureField(cfg.usenet.bridge.hasApiKey ? "API key (saved)" : "API key (optional)", text: $bridgeApiKey)
                                .textInputAutocapitalization(.never).autocorrectionDisabled()
                                .padding(10).ptFieldChrome(fill: PTColor.bg)
                                .accessibilityIdentifier("settings.external.usenet.bridge.apiKey")

                            pearlSaveButton("Save Usenet Bridge", id: "settings.external.usenet.bridge.save") { Task { await saveUsenetBridge() } }
                        }
                    }
                    .padding(16).ptCard()
                }

                if showTorrentAdvanced {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("Cache ceiling (MB)").font(.subheadline).foregroundStyle(PTColor.ink)
                            Spacer()
                            TextField("512", text: $torrentCacheMaxMb)
                                .keyboardType(.numberPad).multilineTextAlignment(.trailing)
                                .frame(width: 84).padding(6).ptFieldChrome(fill: PTColor.bg, cornerRadius: 8)
                                .accessibilityIdentifier("settings.external.torrent.cacheMaxMb")
                        }
                        PTHardwareToggleLine(title: "Seed while streaming", isOn: $torrentSeedingEnabled, disabled: model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.torrent.seedingEnabled")
                        PTHardwareToggleLine(title: isPrivateRouting ? "BitTorrent DHT (Locked)" : "BitTorrent DHT", isOn: $torrentDhtEnabled, disabled: model.externalConfigBusy || isPrivateRouting)
                            .accessibilityIdentifier("settings.external.torrent.dhtEnabled")
                        pearlSaveButton("Save BitTorrent", id: "settings.external.torrent.save") { Task { await saveTorrentConfig() } }
                    }
                    .padding(16).ptCard()
                }

                VStack(alignment: .leading, spacing: 10) {
                    PTHardwareToggleLine(
                        title: "Home Relay Handoff",
                        subtitle: homeRelayEnabled && !homeRelayUrl.isEmpty ? homeRelayUrl : "Save downloads directly on this device",
                        isOn: $homeRelayEnabled, disabled: model.externalConfigBusy
                    )
                    .accessibilityIdentifier("settings.external.homeRelay.enabled")

                    if homeRelayEnabled || !homeRelayUrl.isEmpty {
                        TextField("Home Relay URL (http(s)://…)", text: $homeRelayUrl)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .padding(10).ptFieldChrome(fill: PTColor.bg)
                            .accessibilityIdentifier("settings.external.homeRelay.url")
                        Text("With a URL set, this device also connects directly to that relay when both are at home.").font(.caption).foregroundStyle(PTColor.dim)
                        SecureField(cfg.homeRelay.hasApiToken ? "Bearer token (saved)" : "Owner bearer token (optional)", text: $homeRelayToken)
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .padding(10).ptFieldChrome(fill: PTColor.bg)
                            .accessibilityIdentifier("settings.external.homeRelay.token")
                        HStack(spacing: 10) {
                            Button("Save Home Relay") { Task { await saveHomeRelayConfig() } }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .disabled(model.externalConfigBusy)
                            Spacer()
                            testButton(key: "homeRelay", kind: "homeRelay", config: homeRelayTestConfig())
                        }
                        testResultLine("homeRelay")
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 6).ptCard()
            }

            // 04 · PLAYBACK RANKING
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(index: "04", title: "Playback Ranking", statusText: maxResolution.label.uppercased(), statusColor: PTColor.dim)
                let allRes = ExternalResolutionCeiling.allCases
                PTGlidingSegmentedRail(labels: allRes.map(\.label), selectedIndex: allRes.firstIndex(of: maxResolution) ?? 0, subtle: true) { idx in
                    if allRes.indices.contains(idx) { maxResolution = allRes[idx]; Task { await saveRankingConfig() } }
                }
                .accessibilityIdentifier("settings.external.maxResolution")

                VStack(spacing: 0) {
                    rankingToggle("Prefer instant cached releases", value: $preferCached)
                    PTDivider()
                    rankingToggle("Prefer HDR / Dolby Vision", value: $preferHdr)
                    PTDivider()
                    rankingToggle("Exclude CAM / TS releases", value: $excludeCam)
                    if isPrivateRouting || allowExternalOverClearnet {
                        PTDivider()
                        PTHardwareToggleLine(
                            title: "Allow external calls on Private Routing",
                            isOn: Binding(get: { allowExternalOverClearnet }, set: { next in
                                allowExternalOverClearnet = next
                                Task { _ = await model.updateExternalConfig(["allowExternalOverClearnet": next]) }
                            }),
                            disabled: model.externalConfigBusy
                        )
                    }
                }
                .padding(.horizontal, 16).padding(.vertical, 4).ptCard()
            }
        }
        .onAppear { syncFromModel() }
        .onChange(of: model.externalConfig) { _, _ in syncFromModel() }
        .sheet(isPresented: $showAddDebrid) { AddDebridProviderSheet(model: model) }
        .sheet(isPresented: $showAddIndexer) { AddIndexerSheet(model: model) }
        .sheet(isPresented: $showAddUsenet) { AddUsenetServerSheet(model: model) }
        .confirmationDialog(
            selectedAction?.title ?? "Provider",
            isPresented: Binding(get: { selectedAction != nil }, set: { if !$0 { selectedAction = nil } }),
            titleVisibility: .visible
        ) {
            if let action = selectedAction {
                Button(action.testLabel) {
                    selectedAction = nil
                    switch action {
                    case .debrid(let p): Task { await runTest(key: "debrid:\(p.id)", kind: "debrid", id: p.id) }
                    case .indexer(let i): Task { await runTest(key: "indexer:\(i.id)", kind: "indexer", id: i.id) }
                    }
                }
                Button("Remove \(action.title)", role: .destructive) {
                    selectedAction = nil
                    switch action {
                    case .debrid(let p): Task { await removeDebrid(p.id) }
                    case .indexer(let i): Task { await removeIndexer(i.id) }
                    }
                }
            }
            Button("Cancel", role: .cancel) { selectedAction = nil }
        } message: {
            if let action = selectedAction { Text(action.message) }
        }
    }

    private func statusBanner(_ text: String, tint: Color, bgOpacity: Double) -> some View {
        Text(text).font(.caption.weight(.medium)).foregroundStyle(tint)
            .padding(.horizontal, 14).padding(.vertical, 10).frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.opacity(bgOpacity), in: RoundedRectangle(cornerRadius: PTRadius.control))
    }

    private func headerAddButton(_ id: String, action: @escaping () -> Void) -> some View {
        Button("+ Add", action: action)
            .font(.system(size: 11, weight: .semibold)).foregroundStyle(PTColor.ink)
            .padding(.horizontal, 10).padding(.vertical, 4).background(PTColor.raised, in: Capsule())
            .disabled(model.externalConfigBusy).accessibilityIdentifier(id)
    }

    private func pearlSaveButton(_ title: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.pearlInk)
                .frame(maxWidth: .infinity).frame(height: 40).background(PTColor.pearl, in: Capsule())
        }
        .buttonStyle(PTTactileButtonStyle()).disabled(model.externalConfigBusy).accessibilityIdentifier(id)
    }

    private func rankingToggle(_ title: String, value: Binding<Bool>) -> some View {
        PTHardwareToggleLine(
            title: title,
            isOn: Binding(get: { value.wrappedValue }, set: { value.wrappedValue = $0; Task { await saveRankingConfig() } }),
            disabled: model.externalConfigBusy
        )
    }

    private func usenetRow(_ server: UsenetServerConfig) -> some View {
        let key = "usenet:\(server.id)"
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name).font(.subheadline.weight(.semibold))
                    Text("\(server.host):\(server.port)\(server.tls ? " (TLS)" : "")").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                testButton(key: key, kind: "usenet", id: server.id)
                Button("Remove", role: .destructive) { Task { await removeUsenetServer(server.id) } }.font(.caption).disabled(model.externalConfigBusy)
            }
            testResultLine(key)
        }
        .padding(.vertical, 2)
    }

    private func runTest(key: String, kind: String, id: String? = nil, config: [String: Any]? = nil) async {
        testingKeys.insert(key)
        let res = await model.testExternalTarget(kind: kind, id: id, config: config)
        testingKeys.remove(key)
        testFeedback[key] = res
    }

    private func testButton(key: String, kind: String, id: String? = nil, config: [String: Any]? = nil) -> some View {
        Button { Task { await runTest(key: key, kind: kind, id: id, config: config) } } label: {
            if testingKeys.contains(key) { ProgressView().controlSize(.mini) } else { Text("Test").font(.caption.weight(.semibold)) }
        }
        .disabled(testingKeys.contains(key))
    }

    @ViewBuilder
    private func testResultLine(_ key: String) -> some View {
        if let res = testFeedback[key] {
            Text(res.detail.isEmpty ? (res.ok ? "Connected" : "Connection failed") : res.detail)
                .font(.caption2).foregroundStyle(res.ok ? PTColor.ok : PTColor.bad)
        }
    }

    private func homeRelayTestConfig() -> [String: Any] {
        var out: [String: Any] = ["url": homeRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines)]
        let tok = homeRelayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tok.isEmpty { out["apiToken"] = tok }
        return out
    }

    private func syncFromModel() {
        bridgeEnabled = cfg.usenet.bridge.enabled
        bridgeType = UsenetBridgeKind(rawValue: cfg.usenet.bridge.type.lowercased()) ?? .nzbdav
        bridgeUrl = cfg.usenet.bridge.url
        torrentEnabled = cfg.torrent.enabled
        torrentEngineUrl = cfg.torrent.engineUrl
        torrentCacheMaxMb = String(max(64, min(32768, cfg.torrent.cacheMaxMb)))
        torrentMaxConnections = max(8, min(256, cfg.torrent.maxConnections))
        torrentSeedingEnabled = cfg.torrent.seedingEnabled
        torrentMaxUploadKbps = String(max(0, min(1_000_000, cfg.torrent.maxUploadKbps)))
        torrentSeedRatioLimit = String(format: "%.1f", max(0.0, min(100.0, cfg.torrent.seedRatioLimit)))
        torrentDhtEnabled = isPrivateRouting ? false : cfg.torrent.dhtEnabled
        shareMagnetIndex = isPrivateRouting ? false : cfg.shareMagnetIndex
        homeRelayEnabled = cfg.homeRelay.enabled
        homeRelayUrl = cfg.homeRelay.url
        maxResolution = ExternalResolutionCeiling(rawValue: cfg.ranking.maxResolution) ?? .r2160p
        preferCached = cfg.ranking.preferCached
        preferHdr = cfg.ranking.preferHdr
        excludeCam = cfg.ranking.excludeCam
        allowExternalOverClearnet = cfg.allowExternalOverClearnet
    }

    private func removeDebrid(_ id: String) async {
        _ = await model.updateExternalConfig(["debrid": cfg.debrid.filter { $0.id != id }.map { $0.toPayload() }], successMessage: "Debrid provider removed.")
    }

    private func removeIndexer(_ id: String) async {
        _ = await model.updateExternalConfig(["indexers": cfg.indexers.filter { $0.id != id }.map { $0.toPayload() }], successMessage: "Indexer removed.")
    }

    private func removeUsenetServer(_ id: String) async {
        let servers = cfg.usenet.servers.filter { $0.id != id }.map { $0.toPayload() }
        _ = await model.updateExternalConfig(["usenet": ["servers": servers, "bridge": cfg.usenet.bridge.toPayload()]], successMessage: "Usenet server removed.")
    }

    private func saveUsenetBridge() async {
        let trimmedKey = bridgeApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let bridgePayload = UsenetBridgeConfig(enabled: bridgeEnabled, type: bridgeType.rawValue, url: bridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines), hasApiKey: cfg.usenet.bridge.hasApiKey)
            .toPayload(apiKeyOverride: trimmedKey.isEmpty ? nil : trimmedKey)
        if await model.updateExternalConfig(["usenet": ["servers": cfg.usenet.servers.map { $0.toPayload() }, "bridge": bridgePayload]], successMessage: "Usenet bridge saved.") {
            bridgeApiKey = ""
        }
    }

    private func saveTorrentConfig() async {
        let payload = TorrentEngineConfig(
            enabled: torrentEnabled,
            engineUrl: torrentEngineUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            cacheMaxMb: max(64, min(32768, Int(torrentCacheMaxMb.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.cacheMaxMb)),
            maxConnections: max(8, min(256, torrentMaxConnections)),
            seedingEnabled: torrentSeedingEnabled,
            maxUploadKbps: max(0, min(1_000_000, Int(torrentMaxUploadKbps.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.maxUploadKbps)),
            seedRatioLimit: max(0.0, min(100.0, Double(torrentSeedRatioLimit.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.seedRatioLimit)),
            dhtEnabled: isPrivateRouting ? false : torrentDhtEnabled
        ).toPayload()
        _ = await model.updateExternalConfig(["torrent": payload], successMessage: "BitTorrent settings saved.")
    }

    private func saveHomeRelayConfig() async {
        let trimmedToken = homeRelayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = HomeRelayConfig(enabled: homeRelayEnabled, url: homeRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines), hasApiToken: cfg.homeRelay.hasApiToken)
            .toPayload(apiTokenOverride: trimmedToken.isEmpty ? nil : trimmedToken)
        if await model.updateExternalConfig(["homeRelay": payload], successMessage: "Home relay settings saved.") { homeRelayToken = "" }
    }

    private func saveRankingConfig() async {
        if cfg.ranking.maxResolution == maxResolution.rawValue, cfg.ranking.preferCached == preferCached,
           cfg.ranking.preferHdr == preferHdr, cfg.ranking.excludeCam == excludeCam { return }
        var next = cfg.ranking
        next.maxResolution = maxResolution.rawValue; next.preferCached = preferCached; next.preferHdr = preferHdr; next.excludeCam = excludeCam
        _ = await model.updateExternalConfig(["ranking": next.toPayload()])
    }
}

// MARK: - Add Provider / Indexer / Usenet Sheets

@MainActor
private struct ExternalProviderFormSheet<Fields: View>: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss
    let navigationTitle: String
    let sectionTitle: String
    let testLabel: String
    let okFallback: String
    let failFallback: String
    let canSubmit: Bool
    let onTest: () async -> ExternalTestResult
    let onSave: () async -> Bool
    @ViewBuilder let fields: () -> Fields

    @State private var testing = false
    @State private var testResult: ExternalTestResult?

    var body: some View {
        NavigationStack {
            Form {
                Section(sectionTitle) { fields() }
                Section {
                    Button {
                        Task { testing = true; testResult = await onTest(); testing = false }
                    } label: {
                        HStack { if testing { ProgressView().controlSize(.small) }; Text(testLabel) }
                    }
                    .disabled(testing || !canSubmit)

                    if let testResult {
                        Text(testResult.detail.isEmpty ? (testResult.ok ? okFallback : failFallback) : testResult.detail)
                            .font(.caption).foregroundStyle(testResult.ok ? PTColor.ok : PTColor.bad)
                    }
                }
            }
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { if await onSave() { dismiss() } } }
                        .disabled(model.externalConfigBusy || !canSubmit)
                }
            }
        }
    }
}

@MainActor
private struct AddDebridProviderSheet: View {
    @ObservedObject var model: AppModel
    @State private var kind: DebridProviderKind = .realdebrid
    @State private var name = ""
    @State private var apiKey = ""
    @State private var baseUrl = ""

    private var trimmedKey: String { apiKey.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        ExternalProviderFormSheet(
            model: model, navigationTitle: "Add Debrid Provider", sectionTitle: "Provider",
            testLabel: "Test Account", okFallback: "Account verified", failFallback: "Verification failed",
            canSubmit: !trimmedKey.isEmpty,
            onTest: { await model.testExternalTarget(kind: "debrid", config: ["type": kind.rawValue, "apiKey": trimmedKey, "baseUrl": baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)]) },
            onSave: {
                var list = model.externalConfig.debrid.map { $0.toPayload() }
                list.append(DebridProviderConfig(type: kind.rawValue, name: name.trimmingCharacters(in: .whitespacesAndNewlines), enabled: true, priority: list.count, baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)).toPayload(apiKeyOverride: trimmedKey))
                return await model.updateExternalConfig(["debrid": list], successMessage: "\(kind.label) added.")
            }
        ) {
            Picker("Service", selection: $kind) { ForEach(DebridProviderKind.allCases) { Text($0.label).tag($0) } }
            TextField("Display name (optional)", text: $name).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            SecureField("API key / token", text: $apiKey).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            TextField("Custom base URL (optional)", text: $baseUrl).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
        }
    }
}

@MainActor
private struct AddIndexerSheet: View {
    @ObservedObject var model: AppModel
    @State private var kind: IndexerKind = .stremio
    @State private var name = ""
    @State private var url = ""
    @State private var apiKey = ""
    @State private var categories = ""

    private var trimmedUrl: String { url.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSubmit: Bool { kind == .nyaa || !trimmedUrl.isEmpty }

    var body: some View {
        ExternalProviderFormSheet(
            model: model, navigationTitle: "Add Indexer", sectionTitle: "Indexer",
            testLabel: "Test Indexer", okFallback: "Indexer reachable", failFallback: "Test failed",
            canSubmit: canSubmit,
            onTest: { await model.testExternalTarget(kind: "indexer", config: ["type": kind.rawValue, "url": trimmedUrl, "apiKey": apiKey.trimmingCharacters(in: .whitespacesAndNewlines)]) },
            onSave: {
                var list = model.externalConfig.indexers.map { $0.toPayload() }
                let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
                list.append(IndexerConfig(type: kind.rawValue, name: name.trimmingCharacters(in: .whitespacesAndNewlines), enabled: true, priority: list.count, url: trimmedUrl.isEmpty && kind == .nyaa ? "https://nyaa.si" : trimmedUrl, categories: categories.trimmingCharacters(in: .whitespacesAndNewlines)).toPayload(apiKeyOverride: trimmedKey.isEmpty ? nil : trimmedKey))
                return await model.updateExternalConfig(["indexers": list], successMessage: "\(kind.label) added.")
            }
        ) {
            Picker("Type", selection: $kind) { ForEach(IndexerKind.allCases) { Text($0.label).tag($0) } }
            TextField("Display name (optional)", text: $name).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            TextField(kind.urlPlaceholder, text: $url).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            if kind.needsApiKey || !apiKey.isEmpty {
                SecureField("API key", text: $apiKey).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            }
            if kind == .torznab || kind == .newznab {
                TextField("Categories (optional, e.g. 2000,5000)", text: $categories).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            }
        }
    }
}

@MainActor
private struct AddUsenetServerSheet: View {
    @ObservedObject var model: AppModel
    @State private var name = ""
    @State private var host = ""
    @State private var port = "563"
    @State private var tls = true
    @State private var username = ""
    @State private var password = ""
    @State private var connections = 4

    private var trimmedHost: String { host.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var parsedPort: Int { Int(port.trimmingCharacters(in: .whitespacesAndNewlines)) ?? (tls ? 563 : 119) }

    var body: some View {
        ExternalProviderFormSheet(
            model: model, navigationTitle: "Add Usenet Server", sectionTitle: "NNTP Server",
            testLabel: "Test Connection", okFallback: "NNTP ready", failFallback: "Connection failed",
            canSubmit: !trimmedHost.isEmpty,
            onTest: { await model.testExternalTarget(kind: "usenet", config: ["host": trimmedHost, "port": parsedPort, "tls": tls, "username": username.trimmingCharacters(in: .whitespacesAndNewlines), "password": password]) },
            onSave: {
                var servers = model.externalConfig.usenet.servers.map { $0.toPayload() }
                servers.append(UsenetServerConfig(name: name.trimmingCharacters(in: .whitespacesAndNewlines), enabled: true, host: trimmedHost, port: parsedPort, tls: tls, username: username.trimmingCharacters(in: .whitespacesAndNewlines), connections: connections).toPayload(passwordOverride: password.isEmpty ? nil : password))
                return await model.updateExternalConfig(["usenet": ["servers": servers, "bridge": model.externalConfig.usenet.bridge.toPayload()]], successMessage: "Usenet server added.")
            }
        ) {
            TextField("Name (optional)", text: $name).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            TextField("Host (e.g. news.provider.com)", text: $host).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            TextField("Port", text: $port).keyboardType(.numberPad).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            Toggle("Use TLS", isOn: $tls).onChange(of: tls) { _, next in
                if port == "563" && !next { port = "119" } else if port == "119" && next { port = "563" }
            }
            TextField("Username", text: $username).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            SecureField("Password", text: $password).textInputAutocapitalization(.never).autocorrectionDisabled().padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
            Stepper("Connections: \(connections)", value: $connections, in: 1...16)
        }
    }
}

// MARK: - Reusable Curated Catalog Shelf Row (Horizontal Infinite Pagination + See All)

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

// MARK: - Recently Watched Horizontal Rail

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

// MARK: - Catalog Shelf "See All" Infinite Browse Screen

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
