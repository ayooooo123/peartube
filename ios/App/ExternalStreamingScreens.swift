import SwiftUI

// MARK: - Catalog Poster Card (Movies & TV Shelves)

@MainActor
struct CatalogPosterCard: View {
    let item: CatalogItem
    @ObservedObject var model: AppModel
    var width: CGFloat? = 128
    let onNavigate: (AppRoute) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 7) {
            ZStack {
                Button {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                } label: {
                    PosterView(
                        title: item.title,
                        year: item.year.map(String.init),
                        kind: item.isSeries ? .show : .movie,
                        url: model.discoverImageURL(item.poster)
                    )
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
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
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
                            Button {
                                Task {
                                    await model.playAnyTitle(
                                        id: item.id,
                                        imdbId: item.imdbId,
                                        type: item.type,
                                        title: item.title,
                                        year: item.year
                                    )
                                }
                            } label: {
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

            Button {
                onNavigate(.catalogTitle(item.imdbId, item.type))
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(1)
                    if !item.subtitleText.isEmpty {
                        Text(item.subtitleText)
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
        }
        .frame(width: width, alignment: .leading)
        .contextMenu {
            if !item.isSeries {
                Button("Play", systemImage: "play.fill") {
                    Task {
                        await model.playAnyTitle(
                            id: item.id,
                            imdbId: item.imdbId,
                            type: item.type,
                            title: item.title,
                            year: item.year
                        )
                    }
                }
                Button("Play Next", systemImage: "text.insert") {
                    model.enqueueVideo(VideoQueueItem.fromCatalogItem(item), playNext: true)
                }
                Button("Add to Queue", systemImage: "text.append") {
                    model.enqueueVideo(VideoQueueItem.fromCatalogItem(item), playNext: false)
                }
                Button("Sources", systemImage: "list.bullet") {
                    model.openExternalSources(
                        id: item.id,
                        imdbId: item.imdbId,
                        type: item.type,
                        title: item.title,
                        year: item.year
                    )
                }
            } else {
                Button("Play", systemImage: "play.fill") {
                    Task {
                        await model.startCatalogSeriesQueue(
                            imdbId: item.imdbId,
                            title: item.title,
                            year: item.year,
                            shuffle: false
                        )
                    }
                }
                Button("Shuffle", systemImage: "shuffle") {
                    Task {
                        await model.startCatalogSeriesQueue(
                            imdbId: item.imdbId,
                            title: item.title,
                            year: item.year,
                            shuffle: true
                        )
                    }
                }
                Button("Browse episodes", systemImage: "tv") {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                }
                Button("Sources", systemImage: "list.bullet") {
                    model.openExternalSources(
                        id: item.id,
                        imdbId: item.imdbId,
                        type: item.type,
                        title: item.title,
                        year: item.year
                    )
                }
            }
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
        if loading && items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                PTSectionHeader(title: isSeries ? "Similar Shows" : "Similar Movies")
                    .padding(.horizontal, horizontalPadding)
                HStack(spacing: 10) {
                    ProgressView().controlSize(.small).tint(PTColor.brand)
                    Text("Finding similar titles…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.horizontal, horizontalPadding)
            }
            .padding(.top, 22)
        } else if !items.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                PTSectionHeader(title: isSeries ? "Similar Shows" : "Similar Movies")
                    .padding(.horizontal, horizontalPadding)
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 12) {
                        ForEach(items) { item in
                            CatalogPosterCard(
                                item: item,
                                model: model,
                                width: 120,
                                onNavigate: onNavigate
                            )
                        }
                    }
                    .padding(.horizontal, horizontalPadding)
                }
            }
            .padding(.top, 22)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("similar.shelf")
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
    @State private var atmosphere: PTShowAtmosphere = .defaultValue
    @State private var similarItems: [CatalogItem] = []
    @State private var similarLoading = false

    private var seasons: [Int] {
        guard let detail else { return [] }
        let unique = Set(detail.episodes.map(\.season))
        return unique.sorted { a, b in
            if a == 0 { return false }
            if b == 0 { return true }
            return a < b
        }
    }

    private var activeSeason: Int {
        selectedSeason ?? seasons.first ?? 1
    }

    private func orderedEpisodes(for detail: CatalogTitleDetail, startingSeason: Int? = nil) -> [CatalogEpisode] {
        PlaybackContinuity.orderedSeriesEpisodes(
            detail.episodes,
            startingSeason: startingSeason,
            seasonOf: \.season,
            episodeOf: \.episode
        )
    }

    private var seasonEpisodes: [CatalogEpisode] {
        guard let detail else { return [] }
        return detail.episodes
            .filter { $0.season == activeSeason }
            .sorted { $0.episode < $1.episode }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if loading && detail == nil {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brand)
                        Text("Loading title details…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(24)
                } else if let loadError, detail == nil {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(loadError)
                            .font(.subheadline)
                            .foregroundStyle(PTColor.bad)
                        Button("Retry") {
                            Task { await loadDetail() }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(20)
                } else if let detail {
                    screeningRoomHero(detail)
                    actionDeck(detail)
                    editorialMetaSection(detail)
                    if detail.isSeries && !detail.episodes.isEmpty {
                        episodesSection(detail)
                    }
                    if !model.settings.privateRouting {
                        SimilarTitlesShelfView(
                            isSeries: detail.isSeries,
                            items: similarItems,
                            loading: similarLoading,
                            model: model,
                            horizontalPadding: 20,
                            onNavigate: onNavigate
                        )
                    }
                }
            }
            .padding(.bottom, 96)
        }
        .background(atmosphere.tintedCanvas.ignoresSafeArea())
        .navigationTitle(detail?.title ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(imdbId)|\(mediaType)") {
            await loadDetail()
        }
        .sheet(isPresented: $showSeasonSheet) {
            if let detail {
                seasonPickerSheet(detail)
            }
        }
    }

    @ViewBuilder
    private func screeningRoomHero(_ detail: CatalogTitleDetail) -> some View {
        let heroURL = model.discoverImageURL(detail.backdrop)
            ?? model.backdropURL(imdb: detail.imdbId)
            ?? model.discoverImageURL(detail.poster)
        let logoURL = model.logoURL(imdb: detail.imdbId)

        ZStack(alignment: .bottomLeading) {
            if let heroURL {
                AsyncImage(url: heroURL) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .aspectRatio(contentMode: .fill)
                    default:
                        LinearGradient(
                            colors: [atmosphere.ambientGlow, PTColor.bg],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    }
                }
                .frame(height: 360)
                .frame(maxWidth: .infinity)
                .clipped()
            } else {
                LinearGradient(
                    colors: [atmosphere.ambientGlow, PTColor.bg],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 320)
            }

            // Multi-stop cinema scrim melting smoothly into the OLED canvas
            LinearGradient(
                stops: [
                    .init(color: PTColor.bg.opacity(0.05), location: 0.0),
                    .init(color: atmosphere.tintedCanvas.opacity(0.35), location: 0.45),
                    .init(color: atmosphere.tintedCanvas.opacity(0.88), location: 0.80),
                    .init(color: atmosphere.tintedCanvas, location: 1.0)
                ],
                startPoint: .top,
                endPoint: .bottom
            )

            VStack(alignment: .leading, spacing: 8) {
                ClearLogoView(logoURL: logoURL, title: detail.title)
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
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
        }
    }

    @ViewBuilder
    private func actionDeck(_ detail: CatalogTitleDetail) -> some View {
        let primaryEpisode = detail.isSeries ? (seasonEpisodes.first ?? orderedEpisodes(for: detail).first) : nil
        let allOrdered = detail.isSeries ? orderedEpisodes(for: detail, startingSeason: primaryEpisode?.season) : []

        VStack(spacing: 14) {
            Button {
                if detail.isSeries, let ep = primaryEpisode, !allOrdered.isEmpty {
                    let items = allOrdered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
                    let startIdx = allOrdered.firstIndex(of: ep) ?? 0
                    model.startVideoQueue(items, startIndex: startIdx, shuffle: false, label: detail.title)
                } else {
                    Task {
                        if let ep = primaryEpisode {
                            await model.playAnyTitle(
                                id: ep.id,
                                imdbId: detail.imdbId,
                                type: "series",
                                title: detail.title,
                                year: detail.year,
                                season: ep.season,
                                episode: ep.episode
                            )
                        } else {
                            await model.playAnyTitle(
                                id: detail.id,
                                imdbId: detail.imdbId,
                                type: detail.isSeries ? "series" : "movie",
                                title: detail.title,
                                year: detail.year
                            )
                        }
                    }
                }
            } label: {
                HStack(spacing: 8) {
                    if model.externalPlayBusy {
                        ProgressView().controlSize(.mini).tint(PTColor.pearlInk)
                        Text("Starting…")
                    } else if let ep = primaryEpisode {
                        Image(systemName: "play.fill")
                        Text("Play \(ep.code)")
                    } else {
                        Image(systemName: "play.fill")
                        Text("Play")
                    }
                }
                .font(.system(size: 15.5, weight: .bold))
                .foregroundStyle(PTColor.pearlInk)
                .frame(maxWidth: .infinity)
                .frame(height: 48)
                .background(PTColor.pearl, in: Capsule())
            }
            .buttonStyle(PTTactileButtonStyle())
            .disabled(model.externalPlayBusy)
            .accessibilityIdentifier("catalog.detail.play")

            // Bare monochrome secondary action strip
            HStack(spacing: 0) {
                detailGlyphAction(icon: "globe", label: "Sources", id: "catalog.detail.sources") {
                    if let ep = primaryEpisode {
                        model.openExternalSources(
                            id: ep.id,
                            imdbId: detail.imdbId,
                            type: "series",
                            title: detail.title,
                            year: detail.year,
                            season: ep.season,
                            episode: ep.episode
                        )
                    } else {
                        model.openExternalSources(
                            id: detail.id,
                            imdbId: detail.imdbId,
                            type: detail.isSeries ? "series" : "movie",
                            title: detail.title,
                            year: detail.year
                        )
                    }
                }

                if detail.isSeries && allOrdered.count > 1 {
                    detailGlyphAction(icon: "shuffle", label: "Shuffle", id: "catalog.detail.shuffle") {
                        let items = allOrdered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
                        model.startVideoQueue(items, startIndex: 0, shuffle: true, label: detail.title)
                    }
                } else if !detail.isSeries {
                    detailGlyphAction(icon: "text.append", label: "Queue", id: "catalog.detail.queue") {
                        model.enqueueVideo(VideoQueueItem.fromCatalogMovie(detail: detail), playNext: false)
                    }
                }

                detailGlyphAction(icon: "tv", label: "Cast", id: "catalog.detail.cast") {
                    model.showCast = true
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .padding(.bottom, 18)
    }

    private func detailGlyphAction(icon: String, label: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 18, weight: .medium))
                    .foregroundStyle(PTColor.ink)
                Text(label)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(PTColor.dim)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 6)
            .contentShape(Rectangle())
        }
        .buttonStyle(PTTactileButtonStyle())
        .accessibilityIdentifier(id)
    }

    @ViewBuilder
    private func editorialMetaSection(_ detail: CatalogTitleDetail) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !detail.description.isEmpty {
                Text(detail.description)
                    .font(.system(size: 14))
                    .lineSpacing(3.5)
                    .foregroundStyle(PTColor.ink.opacity(0.84))
                    .lineLimit(expandSynopsis ? nil : 3)
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            expandSynopsis.toggle()
                        }
                    }
            }
            if !detail.genres.isEmpty {
                Text(detail.genres.prefix(4).joined(separator: "  ·  "))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(PTColor.dim)
            }
            if !detail.cast.isEmpty {
                Text("Starring \(detail.cast.prefix(5).joined(separator: ", "))")
                    .font(.system(size: 12))
                    .foregroundStyle(PTColor.dim.opacity(0.85))
                    .lineLimit(2)
            }
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 20)
    }

    @ViewBuilder
    private func episodesSection(_ detail: CatalogTitleDetail) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            // Season selector pill + Spoiler Shield toggle
            HStack(spacing: 10) {
                Button {
                    if seasons.count > 1 { showSeasonSheet = true }
                } label: {
                    HStack(spacing: 6) {
                        Text(activeSeason == 0 ? "Specials" : "Season \(activeSeason)")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                        Text("· \(seasonEpisodes.count)")
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(PTColor.dim)
                        if seasons.count > 1 {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(PTColor.pearl)
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(PTColor.raised, in: Capsule())
                }
                .buttonStyle(PTTactileButtonStyle())
                .accessibilityIdentifier("catalog.season.\(activeSeason)")

                Spacer()

                Button {
                    withAnimation(.easeInOut(duration: 0.2)) {
                        hideSpoilers.toggle()
                    }
                } label: {
                    HStack(spacing: 5) {
                        Circle()
                            .fill(hideSpoilers ? PTColor.pearlInk : PTColor.dim)
                            .frame(width: 6, height: 6)
                        Text(hideSpoilers ? "Spoilers hidden" : "Hide spoilers")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(hideSpoilers ? PTColor.pearlInk : PTColor.dim)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(hideSpoilers ? PTColor.pearl : PTColor.raised, in: Capsule())
                }
                .buttonStyle(PTTactileButtonStyle())
            }
            .padding(.horizontal, 20)

            PTDivider(inset: 20)

            LazyVStack(spacing: 0) {
                ForEach(Array(seasonEpisodes.enumerated()), id: \.element.id) { idx, ep in
                    if idx > 0 {
                        PTDivider(inset: 20)
                    }
                    screeningRoomEpisodeRow(detail: detail, ep: ep)
                        .padding(.horizontal, 20)
                }
            }
        }
    }

    @ViewBuilder
    private func screeningRoomEpisodeRow(detail: CatalogTitleDetail, ep: CatalogEpisode) -> some View {
        let shield = hideSpoilers && !ep.inLibrary
        let playEpisode = {
            let ordered = orderedEpisodes(for: detail, startingSeason: ep.season)
            let items = ordered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
            let startIdx = ordered.firstIndex(of: ep) ?? 0
            model.startVideoQueue(items, startIndex: startIdx, shuffle: false, label: detail.title)
        }
        let stillURL = model.discoverImageURL(ep.thumbnail) ?? model.discoverImageURL(detail.backdrop)

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 14) {
                Button(action: playEpisode) {
                    ZStack {
                        if let stillURL {
                            AsyncImage(url: stillURL) { phase in
                                switch phase {
                                case .success(let img):
                                    img.resizable().aspectRatio(contentMode: .fill)
                                default:
                                    PTColor.raised
                                }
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
                            .overlay(
                                Image(systemName: "play.fill")
                                    .font(.system(size: 13, weight: .bold))
                                    .foregroundStyle(PTColor.pearl)
                            )
                        VStack {
                            Spacer()
                            HStack {
                                Text(ep.code)
                                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                                    .foregroundStyle(PTColor.ink)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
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
                        Text("\(ep.episode). \(ep.title)")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        if ep.inLibrary {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.caption)
                                .foregroundStyle(PTColor.ok)
                        }
                    }
                    let metaLine = [detail.runtime.isEmpty ? nil : detail.runtime, ep.released.prefix(10).isEmpty ? nil : String(ep.released.prefix(10))]
                        .compactMap { $0 }
                        .joined(separator: " · ")
                    if !metaLine.isEmpty {
                        Text(metaLine)
                            .font(.system(size: 11.5))
                            .foregroundStyle(PTColor.dim)
                    }
                    HStack(spacing: 8) {
                        Button {
                            model.openExternalSources(
                                id: ep.id,
                                imdbId: detail.imdbId,
                                type: "series",
                                title: detail.title,
                                year: detail.year,
                                season: ep.season,
                                episode: ep.episode
                            )
                        } label: {
                            Text("Sources")
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(PTColor.ink)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(PTColor.raised, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityIdentifier("catalog.episode.sources.\(ep.code)")

                        Button {
                            model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: false)
                        } label: {
                            Image(systemName: "text.append")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(PTColor.dim)
                                .frame(width: 28, height: 26)
                                .background(PTColor.raised, in: Capsule())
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
                    .font(.system(size: 12.5))
                    .lineSpacing(2.5)
                    .foregroundStyle(shield ? PTColor.dim.opacity(0.6) : PTColor.dim)
                    .italic(shield)
                    .lineLimit(3)
            }
        }
        .padding(.vertical, 14)
        .contextMenu {
            Button("Play", systemImage: "play.fill", action: playEpisode)
            Button("Play Next", systemImage: "text.insert") {
                model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: true)
            }
            Button("Add to Queue", systemImage: "text.append") {
                model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: false)
            }
            Button("Sources", systemImage: "list.bullet") {
                model.openExternalSources(
                    id: ep.id,
                    imdbId: detail.imdbId,
                    type: "series",
                    title: detail.title,
                    year: detail.year,
                    season: ep.season,
                    episode: ep.episode
                )
            }
        }
    }

    private func seasonPickerSheet(_ detail: CatalogTitleDetail) -> some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 10) {
                    PTEngravedSectionHeader(
                        index: "SEASONS",
                        title: detail.title,
                        statusText: "\(seasons.count) AVAILABLE",
                        statusColor: PTColor.pearl
                    )
                    ForEach(seasons, id: \.self) { seasonNum in
                        let eps = detail.episodes.filter { $0.season == seasonNum }
                        let saved = eps.filter(\.inLibrary).count
                        let isSel = seasonNum == activeSeason
                        Button {
                            selectedSeason = seasonNum
                            showSeasonSheet = false
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(seasonNum == 0 ? "Specials" : "Season \(seasonNum)")
                                        .font(.system(size: 15, weight: .semibold))
                                        .foregroundStyle(isSel ? PTColor.pearlInk : PTColor.ink)
                                    Text("\(plural(eps.count, "episode", "episodes"))\(saved > 0 ? " · \(saved) in library" : "")")
                                        .font(.system(size: 12))
                                        .foregroundStyle(isSel ? PTColor.pearlInk.opacity(0.72) : PTColor.dim)
                                }
                                Spacer()
                                if isSel {
                                    Image(systemName: "checkmark")
                                        .font(.system(size: 14, weight: .bold))
                                        .foregroundStyle(PTColor.pearlInk)
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 14)
                            .background(isSel ? PTColor.pearl : PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .accessibilityIdentifier("catalog.season.\(seasonNum)")
                    }
                }
                .padding(18)
            }
            .background(PTColor.bg)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showSeasonSheet = false }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func loadDetail() async {
        loading = true
        loadError = nil
        similarItems = []
        similarLoading = false
        var loadedDetail: CatalogTitleDetail?
        do {
            let loaded = try await model.loadCatalogTitleDetail(imdbId: imdbId, type: mediaType)
            detail = loaded
            loadedDetail = loaded
            if selectedSeason == nil {
                selectedSeason = loaded.episodes.first(where: { $0.season > 0 })?.season ?? loaded.episodes.first?.season
            }
        } catch {
            loadError = error.localizedDescription
        }
        loading = false

        guard let loaded = loadedDetail, !model.settings.privateRouting, !Task.isCancelled else { return }
        similarLoading = true
        let similar = await model.loadSimilarTitles(
            imdbId: loaded.imdbId.isEmpty ? imdbId : loaded.imdbId,
            mediaType: loaded.isSeries ? "series" : "movie",
            title: loaded.title,
            genres: loaded.genres,
            year: loaded.year
        )
        if !Task.isCancelled {
            similarItems = similar
            similarLoading = false
        }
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
                        Text("VIEWING EDITIONS")
                            .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                            .tracking(1.1)
                            .foregroundStyle(PTColor.dim)
                        Text(target.title)
                            .font(.title3.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                        if !target.subtitle.isEmpty {
                            Text(target.subtitle)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        }
                    }

                    if model.externalSourcesBusy {
                        HStack(spacing: 10) {
                            ProgressView().tint(PTColor.brand)
                            Text("Searching PearTube & external indexers…")
                                .font(.subheadline)
                                .foregroundStyle(PTColor.dim)
                        }
                        .padding(.vertical, 12)
                    }

                    if let err = model.externalSourcesError, !err.isEmpty {
                        Text(err)
                            .font(.subheadline)
                            .foregroundStyle(PTColor.bad)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.bad.opacity(0.45), lineWidth: 1))
                    }

                    if let res = model.externalSourcesResult {
                        let extraWarnings = res.warnings.filter { w in
                            !w.isEmpty && !res.errors.contains { !$0.message.isEmpty && w.contains($0.message) }
                        }
                        if !res.errors.isEmpty || !extraWarnings.isEmpty {
                            VStack(alignment: .leading, spacing: 6) {
                                ForEach(res.errors) { ixErr in
                                    Text("\(ixErr.indexer): \(ixErr.message)")
                                        .font(.caption)
                                        .foregroundStyle(PTColor.warn)
                                }
                                ForEach(extraWarnings, id: \.self) { warning in
                                    Text(warning)
                                        .font(.caption)
                                        .foregroundStyle(PTColor.warn)
                                }
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.warn.opacity(0.4), lineWidth: 1))
                        }

                        if !res.peartube.library.isEmpty || !res.peartube.global.isEmpty {
                            peartubeHitsSection(res.peartube)
                        }

                        if !res.candidates.isEmpty {
                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 7) {
                                    ForEach(filterOptions, id: \.self) { opt in
                                        let sel = filter == opt
                                        Button {
                                            filter = opt
                                        } label: {
                                            Text(opt)
                                                .font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(sel ? PTColor.pearlInk : PTColor.dim)
                                                .padding(.horizontal, 12)
                                                .padding(.vertical, 6)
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
                    Button {
                        Task { await model.refreshExternalSources() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                    }
                    .disabled(model.externalSourcesBusy)
                    .accessibilityIdentifier("external.sources.refresh")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("external.sources.close")
                }
            }
        }
        .presentationDetents([.large])
    }

    @ViewBuilder
    private func peartubeHitsSection(_ hits: ExternalPearTubeHits) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "On PearTube")
            ForEach(hits.library) { entry in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            badgePill("PearTube", foreground: PTColor.bg, background: PTColor.ok)
                            Text(whereLabel(for: entry))
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PTColor.dim)
                        }
                        Text(entry.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        if entry.size > 0 {
                            Text(bytes(entry.size))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        }
                    }
                    Spacer(minLength: 8)
                    Button("Play") {
                        dismiss()
                        model.play(entry)
                    }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("external.peartube.play.\(entry.key)")
                }
                .padding(12)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.ok.opacity(0.45), lineWidth: 1))
            }

            ForEach(hits.global) { hit in
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 3) {
                        badgePill("PearTube P2P", foreground: PTColor.brandRing, background: PTColor.brand.opacity(0.22))
                        Text(hit.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        Text("\(bytes(hit.size)) · \(plural(max(1, hit.relays), "relay", "relays"))")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                    }
                    Spacer(minLength: 8)
                    Button("Play") {
                        dismiss()
                        Task { await model.openURI(hit.magnetUrl) }
                    }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    .disabled(hit.magnetUrl.isEmpty)
                    .accessibilityIdentifier("external.global.play.\(hit.id)")
                }
                .padding(12)
                .ptCard()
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
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                    if !anyReady {
                        Button("Open Streaming Settings") {
                            dismiss()
                            model.showSettings = true
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                        .accessibilityIdentifier("external.sources.openSettings")
                    }
                }
                .padding(.vertical, 6)
            } else {
                let visible = res.candidates.filter(matchesFilter)
                let recommendedId = visible.first(where: { !$0.rejected && ($0.cached || $0.kind == "direct") })?.id
                if visible.isEmpty {
                    Text("No releases match \"\(filter)\".")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                        .padding(.vertical, 8)
                } else {
                    ForEach(visible) { candidate in
                        ExternalCandidateCardView(
                            candidate: candidate,
                            homeRelayConfigured: res.homeRelayConfigured,
                            meta: target,
                            model: model,
                            identifierPrefix: "external.candidate",
                            recommended: candidate.id == recommendedId
                        )
                    }
                }
            }
        }
    }

    private func badgePill(_ text: String, foreground: Color, background: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(foreground)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(background, in: Capsule())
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

    private var hasActiveDebrid: Bool {
        model.externalConfig.debrid.contains { $0.enabled && $0.hasApiKey }
    }

    private var canRelaySave: Bool {
        homeRelayConfigured && (candidate.providerType.lowercased() != "torrent" || candidate.cached || hasActiveDebrid)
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
        if low.contains("hdr") { return "HDR" }
        return nil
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
        if parts.isEmpty {
            return candidate.badges.prefix(2).joined(separator: " · ").isEmpty
                ? (candidate.cached ? "Instant Stream" : "Release")
                : candidate.badges.prefix(2).joined(separator: " · ")
        }
        return parts.joined(separator: " · ")
    }

    private var deliverySignal: (String, Color) {
        if candidate.rejected { return ("Filtered", PTColor.dim) }
        if candidate.cached {
            let prov = candidate.cachedProviders.first ?? ""
            return (prov.isEmpty ? "Instant" : "Instant · \(prov)", PTColor.ok)
        }
        if candidate.kind == "direct" { return ("Direct", PTColor.ok) }
        if candidate.sourceKind == "p2p-magnet" {
            return (candidate.relays > 0 ? "\(candidate.relays) relays" : "PearTube P2P", PTColor.brandHover)
        }
        if candidate.kind == "nzb" { return ("Usenet", PTColor.brandHover) }
        if candidate.seeders > 0 { return ("\(candidate.seeders) peers", PTColor.dim) }
        return ("Stream", PTColor.dim)
    }

    var body: some View {
        let stateKey = "ext:\(candidate.id)"
        let saveState = model.saveStates[stateKey] ?? .idle
        let delivery = deliverySignal

        VStack(alignment: .leading, spacing: 10) {
            if recommended {
                Text("RECOMMENDED EDITION")
                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                    .tracking(1.0)
                    .foregroundStyle(PTColor.ok)
            }

            HStack(spacing: 12) {
                // Engraved 54x54pt architectural quality pillar
                VStack(spacing: 2) {
                    Text(resShort)
                        .font(.system(size: resShort.count <= 2 ? 15 : 12, weight: .bold, design: .monospaced))
                        .foregroundStyle(candidate.rejected ? PTColor.dim : PTColor.ink)
                    if let hdr = hdrTag {
                        Text(hdr)
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundStyle(PTColor.warn)
                    }
                }
                .frame(width: 54, height: 54)
                .ptCard(fill: PTColor.bg, cornerRadius: 12)
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(resShort == "4K" ? PTColor.pearl.opacity(0.3) : Color.clear, lineWidth: PTStroke.hairline)
                )

                VStack(alignment: .leading, spacing: 3) {
                    Text(editionHeadline)
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(candidate.rejected ? PTColor.dim : PTColor.ink)
                        .lineLimit(1)

                    HStack(spacing: 6) {
                        Circle().fill(delivery.1).frame(width: 5, height: 5)
                        Text(delivery.0)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(delivery.1)
                            .lineLimit(1)
                        if candidate.sizeBytes > 0 {
                            Text("· \(bytes(candidate.sizeBytes))")
                                .font(.system(size: 11.5))
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                    }

                    Text(candidate.title)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(PTColor.dim.opacity(0.72))
                        .lineLimit(1)

                    if candidate.rejected && !candidate.rejectedReason.isEmpty {
                        Text("Filtered: \(candidate.rejectedReason)")
                            .font(.caption2)
                            .foregroundStyle(PTColor.warn)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Button {
                    Task { await model.playExternalCandidate(candidate, meta: meta) }
                } label: {
                    ZStack {
                        Circle().fill(recommended ? PTColor.pearl : PTColor.surface)
                        if model.externalPlayBusy {
                            ProgressView().controlSize(.mini).tint(recommended ? PTColor.pearlInk : PTColor.pearl)
                        } else {
                            Image(systemName: "play.fill")
                                .font(.system(size: 13.5, weight: .bold))
                                .foregroundStyle(recommended ? PTColor.pearlInk : PTColor.pearl)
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
                        Button("Save to Home Relay", systemImage: "server.rack") {
                            Task { await model.saveExternalCandidate(candidate, meta: meta, target: "relay") }
                        }
                        Button("Save on this device", systemImage: "arrow.down.circle") {
                            Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") }
                        }
                    } label: {
                        candidateSaveLabel(defaultTitle: "Save to Relay", state: saveState)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(PTColor.surface, in: Capsule())
                    }
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                } else {
                    Button {
                        Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") }
                    } label: {
                        candidateSaveLabel(defaultTitle: "Save", state: saveState)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 11)
                            .padding(.vertical, 6)
                            .background(PTColor.surface, in: Capsule())
                    }
                    .buttonStyle(PTTactileButtonStyle())
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                }
                if let idx = candidate.indexers.first, !idx.isEmpty {
                    Text(idx)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(PTColor.dim)
                }
                Spacer(minLength: 0)
            }

            if case .failed(let msg) = saveState {
                Text(msg)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }
        }
        .padding(13)
        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(alignment: .leading) {
            if recommended {
                Rectangle().fill(PTColor.ok).frame(width: 3)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(recommended ? PTColor.pearl.opacity(0.32) : Color.clear, lineWidth: PTStroke.hairline)
        )
        .opacity(candidate.rejected ? 0.68 : 1.0)
    }

    @ViewBuilder
    private func candidateSaveLabel(defaultTitle: String, state: InlineSaveState) -> some View {
        switch state {
        case .saving:
            HStack(spacing: 5) {
                ProgressView().controlSize(.mini)
                Text("Saving…")
            }
        case .saved(let msg):
            Label(msg, systemImage: "checkmark")
        case .idle, .failed:
            Label(defaultTitle, systemImage: "arrow.down.to.line")
        }
    }

    private func candidateMetaLine(_ c: ExternalStreamCandidate) -> String {
        var parts: [String] = []
        if c.sizeBytes > 0 { parts.append(bytes(c.sizeBytes)) }
        if c.seeders > 0 { parts.append(plural(c.seeders, "seeder", "seeders")) }
        if c.relays > 0 { parts.append(plural(c.relays, "relay", "relays")) }
        if let fileIdx = c.fileIdx, fileIdx >= 0 { parts.append("File #\(fileIdx)") }
        if !c.indexers.isEmpty { parts.append(c.indexers.joined(separator: ", ")) }
        if !c.cachedProviders.isEmpty { parts.append(c.cachedProviders.joined(separator: ", ")) }
        return parts.joined(separator: " · ")
    }

    private func badgePill(_ text: String, foreground: Color, background: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(foreground)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(background, in: Capsule())
    }
}

// MARK: - Settings: Streaming Providers & Indexers

@MainActor
struct ExternalProvidersSettingsSection: View {
    @ObservedObject var model: AppModel
    var privateRoutingDraft: Bool? = nil

    @State private var showAddDebrid = false
    @State private var showAddIndexer = false
    @State private var showAddUsenet = false
    @State private var showUsenetPanel = false
    @State private var selectedDebridAction: DebridProviderConfig?
    @State private var selectedIndexerAction: IndexerConfig?
    @State private var testFeedback: [String: ExternalTestResult] = [:]
    @State private var testingKeys: Set<String> = []

    // Editable fields synced from model.externalConfig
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

    private var isPrivateRouting: Bool {
        (privateRoutingDraft ?? false) || model.settings.privateRouting || model.status.flag("privateRouting")
    }

    private var torrentModeLabel: String {
        switch cfg.capabilities.torrent.mode {
        case "embedded": return "Embedded"
        case "http-engine": return "HTTP Engine"
        case "disabled": return "Disabled"
        default: return cfg.capabilities.torrent.available ? "Embedded" : "Disabled"
        }
    }

    private var torrentStatusSummary: String {
        let t = cfg.capabilities.torrent
        var parts = [torrentModeLabel]
        if t.activeTorrents > 0 {
            parts.append(plural(t.activeTorrents, "active torrent", "active torrents"))
        }
        if t.cacheMaxBytes > 0 {
            parts.append("Cache \(bytes(t.cacheBytes)) / \(bytes(t.cacheMaxBytes))")
        }
        parts.append(t.seedingEnabled ? "Seeding On" : "Seeding Off")
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 26) {
            if let msg = model.externalConfigMessage, !msg.isEmpty {
                Text(msg)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PTColor.ok)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PTColor.ok.opacity(0.12), in: RoundedRectangle(cornerRadius: PTRadius.control))
            }
            if let err = model.externalConfigError, !err.isEmpty {
                Text(err)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(PTColor.bad)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(PTColor.bad.opacity(0.14), in: RoundedRectangle(cornerRadius: PTRadius.control))
            }

            // 01 · DEBRID (Calm 1-card prompt when empty -> Illuminated Rack Modules + Header Add when populated)
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "01",
                    title: "Debrid",
                    statusText: cfg.debrid.isEmpty ? nil : "\(cfg.debrid.count) ACTIVE",
                    statusColor: PTColor.ok
                ) {
                    if !cfg.debrid.isEmpty {
                        Button("+ Add") { showAddDebrid = true }
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(PTColor.raised, in: Capsule())
                            .disabled(model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.addDebrid")
                    }
                }

                if cfg.debrid.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Connect a Debrid Service")
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(PTColor.ink)
                            Text("Instant 4K cached playback via Real-Debrid, TorBox, AllDebrid, and more.")
                                .font(.system(size: 12.5))
                                .foregroundStyle(PTColor.dim)
                        }
                        Button {
                            showAddDebrid = true
                        } label: {
                            Label("Connect Service", systemImage: "plus")
                                .font(.system(size: 14, weight: .bold))
                                .foregroundStyle(PTColor.pearlInk)
                                .frame(maxWidth: .infinity)
                                .frame(height: 42)
                                .background(PTColor.pearl, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .disabled(model.externalConfigBusy)
                        .accessibilityIdentifier("settings.external.addDebrid")
                    }
                    .padding(16)
                    .ptCard()
                } else {
                    VStack(spacing: 10) {
                        ForEach(Array(cfg.debrid.enumerated()), id: \.element.id) { idx, provider in
                            let key = "debrid:\(provider.id)"
                            let res = testFeedback[key]
                            PTActiveRackModule(
                                index: idx,
                                code: ptDebridMonogram(provider.type),
                                accent: ptDebridAccent(provider.type),
                                title: provider.name,
                                monoDetail: "\(provider.kindLabel)\(provider.apiKeyPreview.isEmpty ? "" : " · \(provider.apiKeyPreview)")",
                                testDetail: res?.detail,
                                testOk: res?.ok,
                                testing: testingKeys.contains(key),
                                onTest: { Task { await runTest(key: key, kind: "debrid", id: provider.id) } },
                                onConfigure: { selectedDebridAction = provider }
                            )
                            .contextMenu {
                                Button("Test Connection", systemImage: "arrow.clockwise") {
                                    Task { await runTest(key: key, kind: "debrid", id: provider.id) }
                                }
                                Button("Remove \(provider.name)", systemImage: "trash", role: .destructive) {
                                    Task { await removeDebrid(provider.id) }
                                }
                            }
                        }
                    }
                }
            }
            .accessibilityIdentifier("settings.external.status")

            // 02 · INDEXERS
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "02",
                    title: "Indexers",
                    statusText: cfg.indexers.isEmpty ? "P2P" : "\(cfg.indexers.count) + P2P",
                    statusColor: PTColor.ok
                ) {
                    if !cfg.indexers.isEmpty {
                        Button("+ Add") { showAddIndexer = true }
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(PTColor.raised, in: Capsule())
                            .disabled(model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.addIndexer")
                    }
                }

                HStack(spacing: 12) {
                    PTProviderMonogramBadge(code: "P2P", tint: isPrivateRouting ? PTColor.warn : PTColor.ok)
                    VStack(alignment: .leading, spacing: 2) {
                        Text("PearTube P2P Index")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                        Text(isPrivateRouting ? "Paused by 2-Hop Interlock" : "Built-in swarm magnet index")
                            .font(.system(size: 12))
                            .foregroundStyle(isPrivateRouting ? PTColor.warn : PTColor.dim)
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
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .ptCard()

                if cfg.indexers.isEmpty {
                    Button {
                        showAddIndexer = true
                    } label: {
                        Label("Add Indexer", systemImage: "plus")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .frame(maxWidth: .infinity)
                            .frame(height: 44)
                            .background(PTColor.raised, in: Capsule())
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
                                index: idx,
                                code: ptIndexerMonogram(indexer.type),
                                accent: ptIndexerAccent(indexer.type),
                                title: indexer.name,
                                monoDetail: indexer.url.isEmpty ? indexer.kindLabel : indexer.url,
                                testDetail: res?.detail,
                                testOk: res?.ok,
                                testing: testingKeys.contains(key),
                                onTest: { Task { await runTest(key: key, kind: "indexer", id: indexer.id) } },
                                onConfigure: { selectedIndexerAction = indexer }
                            )
                            .contextMenu {
                                Button("Test Indexer", systemImage: "arrow.clockwise") {
                                    Task { await runTest(key: key, kind: "indexer", id: indexer.id) }
                                }
                                Button("Remove \(indexer.name)", systemImage: "trash", role: .destructive) {
                                    Task { await removeIndexer(indexer.id) }
                                }
                            }
                        }
                    }
                }
            }

            // 03 · ENGINES & HANDOFF
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "03",
                    title: "Engines & Handoff",
                    statusText: cfg.capabilities.torrent.available ? "READY" : "STANDBY",
                    statusColor: cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim
                )

                HStack(spacing: 10) {
                    // BitTorrent Hardware Tile
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            PTProviderMonogramBadge(code: "BT", tint: cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim, size: 32)
                            Spacer()
                            PTHardwareSwitch(
                                isOn: Binding(
                                    get: { torrentEnabled },
                                    set: { next in
                                        torrentEnabled = next
                                        Task { await saveTorrentConfig() }
                                    }
                                ),
                                disabled: model.externalConfigBusy,
                                activeColor: PTColor.ok
                            )
                            .accessibilityIdentifier("settings.external.torrent.enabled")
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text("BitTorrent")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(PTColor.ink)
                            Text("\(cfg.capabilities.torrent.activeTorrents) active · \(torrentCacheMaxMb)M")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(cfg.capabilities.torrent.available ? PTColor.ok : PTColor.dim)
                                .accessibilityIdentifier("settings.external.torrent.status")
                            Button(showTorrentAdvanced ? "Hide tuning" : "Tune ›") {
                                withAnimation(.easeInOut(duration: 0.2)) { showTorrentAdvanced.toggle() }
                            }
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("settings.external.torrent.advanced")
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .ptCard()

                    // Usenet Hardware Tile
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            PTProviderMonogramBadge(code: "NZB", tint: (!cfg.usenet.servers.isEmpty || bridgeEnabled) ? PTColor.brandHover : PTColor.dim, size: 32)
                            Spacer()
                            Button("+ Add") {
                                showAddUsenet = true
                            }
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(PTColor.surface, in: Capsule())
                            .disabled(model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.addUsenet")
                        }
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Usenet")
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(PTColor.ink)
                            Text(cfg.usenet.servers.isEmpty ? (bridgeEnabled ? bridgeType.label : "Off") : "\(cfg.usenet.servers.count) NNTP\(bridgeEnabled ? " + Bridge" : "")")
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle((!cfg.usenet.servers.isEmpty || bridgeEnabled) ? PTColor.brandHover : PTColor.dim)
                            Button(showUsenetPanel ? "Hide tuning" : "Tune ›") {
                                withAnimation(.easeInOut(duration: 0.2)) { showUsenetPanel.toggle() }
                            }
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(PTColor.dim)
                            .accessibilityIdentifier("settings.external.usenet.advanced")
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .ptCard()
                }

                if showUsenetPanel {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("NNTP Servers")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                            Spacer()
                            Button("+ Add NNTP") {
                                showAddUsenet = true
                            }
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(PTColor.pearl)
                            .disabled(model.externalConfigBusy)
                        }

                        if cfg.usenet.servers.isEmpty {
                            Text("No NNTP servers configured yet.")
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        } else {
                            ForEach(cfg.usenet.servers) { server in
                                usenetRow(server)
                            }
                        }

                        PTDivider()

                        PTHardwareToggleLine(
                            title: "Usenet HTTP Bridge",
                            subtitle: bridgeEnabled ? bridgeType.label : "Optional nzbdav / SABnzbd / NZBGet bridge",
                            isOn: $bridgeEnabled,
                            disabled: model.externalConfigBusy
                        )
                        .accessibilityIdentifier("settings.external.usenet.bridge.enabled")

                        if bridgeEnabled || !bridgeUrl.isEmpty {
                            Picker("Bridge type", selection: $bridgeType) {
                                ForEach(UsenetBridgeKind.allCases) { kind in
                                    Text(kind.label).tag(kind)
                                }
                            }
                            .pickerStyle(.segmented)
                            .accessibilityIdentifier("settings.external.usenet.bridge.type")

                            TextField("Bridge URL (http(s)://…)", text: $bridgeUrl)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(10)
                                .ptFieldChrome(fill: PTColor.bg)
                                .accessibilityIdentifier("settings.external.usenet.bridge.url")

                            SecureField(cfg.usenet.bridge.hasApiKey ? "API key (saved)" : "API key (optional)", text: $bridgeApiKey)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .padding(10)
                                .ptFieldChrome(fill: PTColor.bg)
                                .accessibilityIdentifier("settings.external.usenet.bridge.apiKey")

                            Button {
                                Task { await saveUsenetBridge() }
                            } label: {
                                Text("Save Usenet Bridge")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PTColor.pearlInk)
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 40)
                                    .background(PTColor.pearl, in: Capsule())
                            }
                            .buttonStyle(PTTactileButtonStyle())
                            .disabled(model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.usenet.bridge.save")
                        }
                    }
                    .padding(16)
                    .ptCard()
                }

                if showTorrentAdvanced {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("Cache ceiling (MB)").font(.subheadline).foregroundStyle(PTColor.ink)
                            Spacer()
                            TextField("512", text: $torrentCacheMaxMb)
                                .keyboardType(.numberPad)
                                .multilineTextAlignment(.trailing)
                                .frame(width: 84)
                                .padding(6)
                                .ptFieldChrome(fill: PTColor.bg, cornerRadius: 8)
                                .accessibilityIdentifier("settings.external.torrent.cacheMaxMb")
                        }
                        PTHardwareToggleLine(title: "Seed while streaming", isOn: $torrentSeedingEnabled, disabled: model.externalConfigBusy)
                            .accessibilityIdentifier("settings.external.torrent.seedingEnabled")
                        PTHardwareToggleLine(
                            title: isPrivateRouting ? "BitTorrent DHT (Locked)" : "BitTorrent DHT",
                            isOn: $torrentDhtEnabled,
                            disabled: model.externalConfigBusy || isPrivateRouting
                        )
                        .accessibilityIdentifier("settings.external.torrent.dhtEnabled")
                        Button {
                            Task { await saveTorrentConfig() }
                        } label: {
                            Text("Save BitTorrent")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.pearlInk)
                                .frame(maxWidth: .infinity)
                                .frame(height: 40)
                                .background(PTColor.pearl, in: Capsule())
                        }
                        .buttonStyle(PTTactileButtonStyle())
                        .disabled(model.externalConfigBusy)
                        .accessibilityIdentifier("settings.external.torrent.save")
                    }
                    .padding(16)
                    .ptCard()
                }

                // Home Relay Handoff Strip
                VStack(alignment: .leading, spacing: 10) {
                    PTHardwareToggleLine(
                        title: "Home Relay Handoff",
                        subtitle: homeRelayEnabled && !homeRelayUrl.isEmpty ? homeRelayUrl : "Save downloads directly on this device",
                        isOn: $homeRelayEnabled,
                        disabled: model.externalConfigBusy
                    )
                    .accessibilityIdentifier("settings.external.homeRelay.enabled")

                    if homeRelayEnabled || !homeRelayUrl.isEmpty {
                        TextField("Home Relay URL (http(s)://…)", text: $homeRelayUrl)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(10)
                            .ptFieldChrome(fill: PTColor.bg)
                            .accessibilityIdentifier("settings.external.homeRelay.url")
                        Text("With a URL set, this device also connects directly to that relay when both are at home.")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                        SecureField(cfg.homeRelay.hasApiToken ? "Bearer token (saved)" : "Owner bearer token (optional)", text: $homeRelayToken)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(10)
                            .ptFieldChrome(fill: PTColor.bg)
                            .accessibilityIdentifier("settings.external.homeRelay.token")
                        HStack(spacing: 10) {
                            Button("Save Home Relay") {
                                Task { await saveHomeRelayConfig() }
                            }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            .disabled(model.externalConfigBusy || model.accountCopyBusy)
                            Spacer()
                            testButton(key: "homeRelay", kind: "homeRelay", config: homeRelayTestConfig())
                        }
                        testResultLine("homeRelay")
                    }
                    if cfg.homeRelay.showsAccountCopy { accountCopyRow }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 6)
                .ptCard()
            }

            // 04 · PLAYBACK RANKING
            VStack(alignment: .leading, spacing: 12) {
                PTEngravedSectionHeader(
                    index: "04",
                    title: "Playback Ranking",
                    statusText: maxResolution.label.uppercased(),
                    statusColor: PTColor.dim
                )
                let allRes = ExternalResolutionCeiling.allCases
                PTGlidingSegmentedRail(
                    labels: allRes.map(\.label),
                    selectedIndex: allRes.firstIndex(of: maxResolution) ?? 0,
                    subtle: true,
                    onSelect: { idx in
                        if allRes.indices.contains(idx) {
                            maxResolution = allRes[idx]
                            Task { await saveRankingConfig() }
                        }
                    }
                )
                .accessibilityIdentifier("settings.external.maxResolution")

                VStack(spacing: 0) {
                    PTHardwareToggleLine(
                        title: "Prefer instant cached releases",
                        isOn: Binding(
                            get: { preferCached },
                            set: { preferCached = $0; Task { await saveRankingConfig() } }
                        ),
                        disabled: model.externalConfigBusy
                    )
                    PTDivider()
                    PTHardwareToggleLine(
                        title: "Prefer HDR / Dolby Vision",
                        isOn: Binding(
                            get: { preferHdr },
                            set: { preferHdr = $0; Task { await saveRankingConfig() } }
                        ),
                        disabled: model.externalConfigBusy
                    )
                    PTDivider()
                    PTHardwareToggleLine(
                        title: "Exclude CAM / TS releases",
                        isOn: Binding(
                            get: { excludeCam },
                            set: { excludeCam = $0; Task { await saveRankingConfig() } }
                        ),
                        disabled: model.externalConfigBusy
                    )
                    if isPrivateRouting || allowExternalOverClearnet {
                        PTDivider()
                        PTHardwareToggleLine(
                            title: "Allow external calls on Private Routing",
                            isOn: Binding(
                                get: { allowExternalOverClearnet },
                                set: { next in
                                    allowExternalOverClearnet = next
                                    Task { _ = await model.updateExternalConfig(["allowExternalOverClearnet": next]) }
                                }
                            ),
                            disabled: model.externalConfigBusy
                        )
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
                .ptCard()
            }
        }
        .onAppear { syncFromModel() }
        .onChange(of: model.externalConfig) { old, new in
            // A timer read can bring any change, so unsaved text stays unless its own saved value changed.
            homeRelayUrl = new.homeRelay.addressDraft(homeRelayUrl, after: old.homeRelay)
            if homeRelayEnabled == old.homeRelay.enabled { homeRelayEnabled = new.homeRelay.enabled }
            if old.usenet.bridge != new.usenet.bridge { syncBridge() }
            if old.torrent != new.torrent { syncTorrent() }
            syncToggles()
        }
        .sheet(isPresented: $showAddDebrid) {
            AddDebridProviderSheet(model: model)
        }
        .sheet(isPresented: $showAddIndexer) {
            AddIndexerSheet(model: model)
        }
        .sheet(isPresented: $showAddUsenet) {
            AddUsenetServerSheet(model: model)
        }
        .confirmationDialog(
            selectedDebridAction?.name ?? "Debrid Provider",
            isPresented: Binding(get: { selectedDebridAction != nil }, set: { if !$0 { selectedDebridAction = nil } }),
            titleVisibility: .visible
        ) {
            if let provider = selectedDebridAction {
                Button("Test Connection") {
                    let key = "debrid:\(provider.id)"
                    selectedDebridAction = nil
                    Task { await runTest(key: key, kind: "debrid", id: provider.id) }
                }
                Button("Remove \(provider.name)", role: .destructive) {
                    let id = provider.id
                    selectedDebridAction = nil
                    Task { await removeDebrid(id) }
                }
            }
            Button("Cancel", role: .cancel) { selectedDebridAction = nil }
        } message: {
            if let provider = selectedDebridAction {
                Text("\(provider.kindLabel)\(provider.apiKeyPreview.isEmpty ? "" : " · \(provider.apiKeyPreview)")")
            }
        }
        .confirmationDialog(
            selectedIndexerAction?.name ?? "Indexer",
            isPresented: Binding(get: { selectedIndexerAction != nil }, set: { if !$0 { selectedIndexerAction = nil } }),
            titleVisibility: .visible
        ) {
            if let indexer = selectedIndexerAction {
                Button("Test Indexer") {
                    let key = "indexer:\(indexer.id)"
                    selectedIndexerAction = nil
                    Task { await runTest(key: key, kind: "indexer", id: indexer.id) }
                }
                Button("Remove \(indexer.name)", role: .destructive) {
                    let id = indexer.id
                    selectedIndexerAction = nil
                    Task { await removeIndexer(id) }
                }
            }
            Button("Cancel", role: .cancel) { selectedIndexerAction = nil }
        } message: {
            if let indexer = selectedIndexerAction {
                Text(indexer.url.isEmpty ? indexer.kindLabel : indexer.url)
            }
        }
    }

    private func debridRow(_ provider: DebridProviderConfig) -> some View {
        let key = "debrid:\(provider.id)"
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(provider.name)
                        .font(.subheadline.weight(.semibold))
                    Text("\(provider.kindLabel)\(provider.apiKeyPreview.isEmpty ? "" : " · \(provider.apiKeyPreview)")")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                testButton(key: key, kind: "debrid", id: provider.id)
                Button("Remove", role: .destructive) {
                    Task { await removeDebrid(provider.id) }
                }
                .font(.caption)
                .disabled(model.externalConfigBusy)
            }
            testResultLine(key)
        }
        .padding(.vertical, 2)
    }

    private func indexerRow(_ indexer: IndexerConfig) -> some View {
        let key = "indexer:\(indexer.id)"
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(indexer.name)
                        .font(.subheadline.weight(.semibold))
                    Text("\(indexer.kindLabel) · \(indexer.url)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer()
                testButton(key: key, kind: "indexer", id: indexer.id)
                Button("Remove", role: .destructive) {
                    Task { await removeIndexer(indexer.id) }
                }
                .font(.caption)
                .disabled(model.externalConfigBusy)
            }
            testResultLine(key)
        }
        .padding(.vertical, 2)
    }

    private func usenetRow(_ server: UsenetServerConfig) -> some View {
        let key = "usenet:\(server.id)"
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(server.name)
                        .font(.subheadline.weight(.semibold))
                    Text("\(server.host):\(server.port)\(server.tls ? " (TLS)" : "")")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                testButton(key: key, kind: "usenet", id: server.id)
                Button("Remove", role: .destructive) {
                    Task { await removeUsenetServer(server.id) }
                }
                .font(.caption)
                .disabled(model.externalConfigBusy)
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
        Button {
            Task {
                testingKeys.insert(key)
                let res = await model.testExternalTarget(kind: kind, id: id, config: config)
                testingKeys.remove(key)
                testFeedback[key] = res
            }
        } label: {
            if testingKeys.contains(key) {
                ProgressView().controlSize(.mini)
            } else {
                Text("Test")
                    .font(.caption.weight(.semibold))
            }
        }
        .disabled(testingKeys.contains(key))
    }

    @ViewBuilder
    private func testResultLine(_ key: String) -> some View {
        if let res = testFeedback[key] {
            Text(res.detail.isEmpty ? (res.ok ? "Connected" : "Connection failed") : res.detail)
                .font(.caption2)
                .foregroundStyle(res.ok ? PTColor.ok : PTColor.bad)
        }
    }

    private var accountCopyRow: some View {
        VStack(alignment: .leading, spacing: 0) {
            PTHardwareToggleLine(
                title: "Keep my account in sync through this relay",
                subtitle: cfg.homeRelay.accountCopyHelp,
                isOn: Binding(
                    get: { cfg.homeRelay.accountCopyIsOn },
                    set: { next in Task { await model.setAccountCopy(next) } }
                ),
                disabled: model.accountCopyBusy || model.externalConfigBusy
                    || !cfg.homeRelay.canChangeAccountCopy(draft: homeRelayUrl)
            )
            .accessibilityIdentifier("settings.external.homeRelay.accountCopy")
            if let message = model.accountCopyError {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }
        }
        .task { await model.watchAccountCopy() }
    }

    private func homeRelayTestConfig() -> [String: Any] {
        var out: [String: Any] = ["url": homeRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines)]
        let tok = homeRelayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tok.isEmpty { out["apiToken"] = tok }
        return out
    }

    private func syncFromModel() {
        syncBridge()
        syncTorrent()
        syncToggles()
        homeRelayEnabled = cfg.homeRelay.enabled
        homeRelayUrl = cfg.homeRelay.url
    }

    private func syncBridge() {
        bridgeEnabled = cfg.usenet.bridge.enabled
        bridgeType = UsenetBridgeKind(rawValue: cfg.usenet.bridge.type.lowercased()) ?? .nzbdav
        bridgeUrl = cfg.usenet.bridge.url
    }

    private func syncTorrent() {
        torrentEnabled = cfg.torrent.enabled
        torrentEngineUrl = cfg.torrent.engineUrl
        torrentCacheMaxMb = String(max(64, min(32768, cfg.torrent.cacheMaxMb)))
        torrentMaxConnections = max(8, min(256, cfg.torrent.maxConnections))
        torrentSeedingEnabled = cfg.torrent.seedingEnabled
        torrentMaxUploadKbps = String(max(0, min(1_000_000, cfg.torrent.maxUploadKbps)))
        torrentSeedRatioLimit = String(format: "%.1f", max(0.0, min(100.0, cfg.torrent.seedRatioLimit)))
        torrentDhtEnabled = isPrivateRouting ? false : cfg.torrent.dhtEnabled
    }

    /// These save on each tap, so they hold no draft.
    private func syncToggles() {
        shareMagnetIndex = isPrivateRouting ? false : cfg.shareMagnetIndex
        maxResolution = ExternalResolutionCeiling(rawValue: cfg.ranking.maxResolution) ?? .r2160p
        preferCached = cfg.ranking.preferCached
        preferHdr = cfg.ranking.preferHdr
        excludeCam = cfg.ranking.excludeCam
        allowExternalOverClearnet = cfg.allowExternalOverClearnet
    }

    private func removeDebrid(_ id: String) async {
        let next = cfg.debrid.filter { $0.id != id }.map { $0.toPayload() }
        _ = await model.updateExternalConfig(["debrid": next], successMessage: "Debrid provider removed.")
    }

    private func removeIndexer(_ id: String) async {
        let next = cfg.indexers.filter { $0.id != id }.map { $0.toPayload() }
        _ = await model.updateExternalConfig(["indexers": next], successMessage: "Indexer removed.")
    }

    private func removeUsenetServer(_ id: String) async {
        let servers = cfg.usenet.servers.filter { $0.id != id }.map { $0.toPayload() }
        _ = await model.updateExternalConfig(
            ["usenet": ["servers": servers, "bridge": cfg.usenet.bridge.toPayload()]],
            successMessage: "Usenet server removed."
        )
    }

    private func saveUsenetBridge() async {
        let trimmedKey = bridgeApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let bridgePayload = UsenetBridgeConfig(
            enabled: bridgeEnabled,
            type: bridgeType.rawValue,
            url: bridgeUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            hasApiKey: cfg.usenet.bridge.hasApiKey
        ).toPayload(apiKeyOverride: trimmedKey.isEmpty ? nil : trimmedKey)
        let servers = cfg.usenet.servers.map { $0.toPayload() }
        let ok = await model.updateExternalConfig(
            ["usenet": ["servers": servers, "bridge": bridgePayload]],
            successMessage: "Usenet bridge saved."
        )
        if ok {
            bridgeApiKey = ""
            if model.externalConfigError == nil { syncBridge() }
        }
    }

    private func saveTorrentConfig() async {
        let parsedCacheMb = Int(torrentCacheMaxMb.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.cacheMaxMb
        let parsedUpload = Int(torrentMaxUploadKbps.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.maxUploadKbps
        let parsedRatio = Double(torrentSeedRatioLimit.trimmingCharacters(in: .whitespacesAndNewlines)) ?? cfg.torrent.seedRatioLimit
        let payload = TorrentEngineConfig(
            enabled: torrentEnabled,
            engineUrl: torrentEngineUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            cacheMaxMb: max(64, min(32768, parsedCacheMb)),
            maxConnections: max(8, min(256, torrentMaxConnections)),
            seedingEnabled: torrentSeedingEnabled,
            maxUploadKbps: max(0, min(1_000_000, parsedUpload)),
            seedRatioLimit: max(0.0, min(100.0, parsedRatio)),
            dhtEnabled: isPrivateRouting ? false : torrentDhtEnabled
        ).toPayload()
        let ok = await model.updateExternalConfig(["torrent": payload], successMessage: "BitTorrent settings saved.")
        if ok, model.externalConfigError == nil { syncTorrent() }
    }

    private func saveHomeRelayConfig() async {
        let trimmedToken = homeRelayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = HomeRelayConfig(
            enabled: homeRelayEnabled,
            url: homeRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            hasApiToken: cfg.homeRelay.hasApiToken
        ).toPayload(apiTokenOverride: trimmedToken.isEmpty ? nil : trimmedToken)
        let sent = homeRelayUrl
        let ok = await model.updateExternalConfig(["homeRelay": payload], successMessage: "Home relay settings saved.")
        if ok {
            homeRelayToken = ""
            // The engine can store the address in another form. Text typed during the save is a new draft.
            if homeRelayUrl == sent, model.externalConfigError == nil { homeRelayUrl = cfg.homeRelay.url }
        }
    }

    private func saveRankingConfig() async {
        if cfg.ranking.maxResolution == maxResolution.rawValue,
           cfg.ranking.preferCached == preferCached,
           cfg.ranking.preferHdr == preferHdr,
           cfg.ranking.excludeCam == excludeCam {
            return
        }
        var next = cfg.ranking
        next.maxResolution = maxResolution.rawValue
        next.preferCached = preferCached
        next.preferHdr = preferHdr
        next.excludeCam = excludeCam
        _ = await model.updateExternalConfig(["ranking": next.toPayload()])
    }
}

// MARK: - Add Provider / Indexer / Usenet Sheets

@MainActor
private struct AddDebridProviderSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var kind: DebridProviderKind = .realdebrid
    @State private var name = ""
    @State private var apiKey = ""
    @State private var baseUrl = ""
    @State private var testing = false
    @State private var testResult: ExternalTestResult?

    var body: some View {
        NavigationStack {
            Form {
                Section("Provider") {
                    Picker("Service", selection: $kind) {
                        ForEach(DebridProviderKind.allCases) { k in
                            Text(k.label).tag(k)
                        }
                    }
                    TextField("Display name (optional)", text: $name)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    SecureField("API key / token", text: $apiKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    TextField("Custom base URL (optional)", text: $baseUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                }

                Section {
                    Button {
                        Task {
                            testing = true
                            testResult = await model.testExternalTarget(
                                kind: "debrid",
                                config: [
                                    "type": kind.rawValue,
                                    "apiKey": apiKey.trimmingCharacters(in: .whitespacesAndNewlines),
                                    "baseUrl": baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                                ]
                            )
                            testing = false
                        }
                    } label: {
                        HStack {
                            if testing { ProgressView().controlSize(.small) }
                            Text("Test Account")
                        }
                    }
                    .disabled(testing || apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    if let testResult {
                        Text(testResult.detail.isEmpty ? (testResult.ok ? "Account verified" : "Verification failed") : testResult.detail)
                            .font(.caption)
                            .foregroundStyle(testResult.ok ? PTColor.ok : PTColor.bad)
                    }
                }
            }
            .navigationTitle("Add Debrid Provider")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            var list = model.externalConfig.debrid.map { $0.toPayload() }
                            let item = DebridProviderConfig(
                                type: kind.rawValue,
                                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                                enabled: true,
                                priority: list.count,
                                baseUrl: baseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                            ).toPayload(apiKeyOverride: apiKey.trimmingCharacters(in: .whitespacesAndNewlines))
                            list.append(item)
                            let ok = await model.updateExternalConfig(["debrid": list], successMessage: "\(kind.label) added.")
                            if ok { dismiss() }
                        }
                    }
                    .disabled(model.externalConfigBusy || apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

@MainActor
private struct AddIndexerSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var kind: IndexerKind = .stremio
    @State private var name = ""
    @State private var url = ""
    @State private var apiKey = ""
    @State private var categories = ""
    @State private var testing = false
    @State private var testResult: ExternalTestResult?

    private var canSubmit: Bool {
        let trimmed = url.trimmingCharacters(in: .whitespacesAndNewlines)
        return kind == .nyaa || !trimmed.isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Indexer") {
                    Picker("Type", selection: $kind) {
                        ForEach(IndexerKind.allCases) { k in
                            Text(k.label).tag(k)
                        }
                    }
                    TextField("Display name (optional)", text: $name)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    TextField(kind.urlPlaceholder, text: $url)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    if kind.needsApiKey || !apiKey.isEmpty {
                        SecureField("API key", text: $apiKey)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .ptFieldChrome(fill: PTColor.bg)
                    }
                    if kind == .torznab || kind == .newznab {
                        TextField("Categories (optional, e.g. 2000,5000)", text: $categories)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                            .ptFieldChrome(fill: PTColor.bg)
                    }
                }

                Section {
                    Button {
                        Task {
                            testing = true
                            testResult = await model.testExternalTarget(
                                kind: "indexer",
                                config: [
                                    "type": kind.rawValue,
                                    "url": url.trimmingCharacters(in: .whitespacesAndNewlines),
                                    "apiKey": apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
                                ]
                            )
                            testing = false
                        }
                    } label: {
                        HStack {
                            if testing { ProgressView().controlSize(.small) }
                            Text("Test Indexer")
                        }
                    }
                    .disabled(testing || !canSubmit)

                    if let testResult {
                        Text(testResult.detail.isEmpty ? (testResult.ok ? "Indexer reachable" : "Test failed") : testResult.detail)
                            .font(.caption)
                            .foregroundStyle(testResult.ok ? PTColor.ok : PTColor.bad)
                    }
                }
            }
            .navigationTitle("Add Indexer")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            var list = model.externalConfig.indexers.map { $0.toPayload() }
                            let trimmedUrl = url.trimmingCharacters(in: .whitespacesAndNewlines)
                            let trimmedKey = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
                            let item = IndexerConfig(
                                type: kind.rawValue,
                                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                                enabled: true,
                                priority: list.count,
                                url: trimmedUrl.isEmpty && kind == .nyaa ? "https://nyaa.si" : trimmedUrl,
                                categories: categories.trimmingCharacters(in: .whitespacesAndNewlines)
                            ).toPayload(apiKeyOverride: trimmedKey.isEmpty ? nil : trimmedKey)
                            list.append(item)
                            let ok = await model.updateExternalConfig(["indexers": list], successMessage: "\(kind.label) added.")
                            if ok { dismiss() }
                        }
                    }
                    .disabled(model.externalConfigBusy || !canSubmit)
                }
            }
        }
    }
}

@MainActor
private struct AddUsenetServerSheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var name = ""
    @State private var host = ""
    @State private var port = "563"
    @State private var tls = true
    @State private var username = ""
    @State private var password = ""
    @State private var connections = 4
    @State private var testing = false
    @State private var testResult: ExternalTestResult?

    private var parsedPort: Int {
        Int(port.trimmingCharacters(in: .whitespacesAndNewlines)) ?? (tls ? 563 : 119)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("NNTP Server") {
                    TextField("Name (optional)", text: $name)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    TextField("Host (e.g. news.provider.com)", text: $host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    TextField("Port", text: $port)
                        .keyboardType(.numberPad)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    Toggle("Use TLS", isOn: $tls)
                        .onChange(of: tls) { _, next in
                            if port == "563" && !next { port = "119" }
                            else if port == "119" && next { port = "563" }
                        }
                    TextField("Username", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    SecureField("Password", text: $password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .ptFieldChrome(fill: PTColor.bg)
                    Stepper("Connections: \(connections)", value: $connections, in: 1...16)
                }

                Section {
                    Button {
                        Task {
                            testing = true
                            testResult = await model.testExternalTarget(
                                kind: "usenet",
                                config: [
                                    "host": host.trimmingCharacters(in: .whitespacesAndNewlines),
                                    "port": parsedPort,
                                    "tls": tls,
                                    "username": username.trimmingCharacters(in: .whitespacesAndNewlines),
                                    "password": password
                                ]
                            )
                            testing = false
                        }
                    } label: {
                        HStack {
                            if testing { ProgressView().controlSize(.small) }
                            Text("Test Connection")
                        }
                    }
                    .disabled(testing || host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                    if let testResult {
                        Text(testResult.detail.isEmpty ? (testResult.ok ? "NNTP ready" : "Connection failed") : testResult.detail)
                            .font(.caption)
                            .foregroundStyle(testResult.ok ? PTColor.ok : PTColor.bad)
                    }
                }
            }
            .navigationTitle("Add Usenet Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            var servers = model.externalConfig.usenet.servers.map { $0.toPayload() }
                            let item = UsenetServerConfig(
                                name: name.trimmingCharacters(in: .whitespacesAndNewlines),
                                enabled: true,
                                host: host.trimmingCharacters(in: .whitespacesAndNewlines),
                                port: parsedPort,
                                tls: tls,
                                username: username.trimmingCharacters(in: .whitespacesAndNewlines),
                                connections: connections
                            ).toPayload(passwordOverride: password.isEmpty ? nil : password)
                            servers.append(item)
                            let bridge = model.externalConfig.usenet.bridge.toPayload()
                            let ok = await model.updateExternalConfig(
                                ["usenet": ["servers": servers, "bridge": bridge]],
                                successMessage: "Usenet server added."
                            )
                            if ok { dismiss() }
                        }
                    }
                    .disabled(model.externalConfigBusy || host.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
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
            PTSectionHeader(
                title: shelf.title,
                actionTitle: "See all",
                actionIdentifier: "shelf.seeAll.\(shelf.id)"
            ) {
                openSeeAll()
            }
            .padding(.horizontal, horizontalPadding)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 14) {
                    ForEach(Array(shelf.items.enumerated()), id: \.element.id) { idx, item in
                        CatalogPosterCard(item: item, model: model, width: posterWidth, onNavigate: onNavigate)
                            .onAppear {
                                if idx >= shelf.items.count - 4 {
                                    onLoadMore()
                                }
                            }
                    }

                    if shelf.loadingMore {
                        VStack {
                            ProgressView()
                                .tint(PTColor.brand)
                        }
                        .frame(width: 72, height: posterWidth * 1.5)
                        .ptCard()
                    }

                    Button {
                        openSeeAll()
                    } label: {
                        VStack(spacing: 10) {
                            Image(systemName: "square.grid.2x2")
                                .font(.title2.weight(.semibold))
                                .foregroundStyle(PTColor.pearl)
                            Text("See All")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(PTColor.dim)
                        }
                        .frame(width: posterWidth, height: posterWidth * 1.5)
                        .ptCard()
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("See all \(shelf.title)")
                    .accessibilityIdentifier("shelf.seeAllCard.\(shelf.id)")
                }
                .padding(.horizontal, horizontalPadding)
                .padding(.vertical, 2)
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
        let explicitBackdrop = model.discoverImageURL(item.backdropUrl)
        let explicitPoster = model.discoverImageURL(item.thumbnailUrl)
        let fallbackBackdrop = cleanImdb.isEmpty ? nil : model.backdropURL(imdb: cleanImdb)
        let fallbackPoster = cleanImdb.isEmpty ? nil : model.posterURL(imdb: cleanImdb)
        return (explicitBackdrop ?? fallbackBackdrop, explicitPoster ?? fallbackPoster)
    }

    private func subtitleLine(for item: RecentWatchItem) -> String {
        var parts: [String] = []
        if let tag = item.episodeTag {
            parts.append(tag)
        } else if !item.subtitle.isEmpty {
            parts.append(item.subtitle)
        }
        if let rem = item.remainingMs {
            parts.append(timeLeftText(seconds: Double(rem) / 1000.0))
        } else if item.positionMs >= 5_000 {
            parts.append("Resume at \(clock(Double(item.positionMs)))")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: title)
                .padding(.horizontal, horizontalPadding)

            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 12) {
                    ForEach(items.prefix(20)) { item in
                        let art = artworkURLs(for: item)
                        let tileKind: TileKind = item.isExternalVideo ? .clip : (item.isSeries ? .show : .movie)
                        Button {
                            model.playRecentWatch(item, onNavigate: onNavigate)
                        } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                WideArtView(
                                    title: item.title,
                                    kind: tileKind,
                                    backdropURL: art.backdrop,
                                    posterURL: art.poster,
                                    progress: item.progressFraction > 0 ? item.progressFraction : nil
                                )
                                .frame(width: 224)

                                Text(item.title)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(PTColor.ink)
                                    .lineLimit(1)

                                let sub = subtitleLine(for: item)
                                if !sub.isEmpty {
                                    Text(sub)
                                        .font(.caption)
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(1)
                                }
                            }
                            .frame(width: 224, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("recentWatch.\(item.id)")
                        .contextMenu {
                            Button("Play", systemImage: "play.fill") {
                                model.playRecentWatch(item, onNavigate: onNavigate)
                            }
                            if !item.imdbId.isEmpty {
                                Button("Details", systemImage: "info.circle") {
                                    onNavigate(.catalogTitle(RecentWatchLogic.normalizeImdbId(item.imdbId), item.mediaType))
                                }
                            }
                            Button("Remove from Recently Watched", systemImage: "trash", role: .destructive) {
                                model.removeRecentWatch(id: item.id)
                            }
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

    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var gridColumns: [GridItem] {
        let count = horizontalSizeClass == .regular ? 3 : 2
        return Array(repeating: GridItem(.flexible(), spacing: 14), count: count)
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                HStack(spacing: 8) {
                    PTChipButton(
                        title: "Top",
                        selected: model.shelfBrowseSortList == "top",
                        identifier: "shelfBrowse.sort.top"
                    ) {
                        model.setCatalogShelfBrowseSort("top")
                    }
                    PTChipButton(
                        title: "Top Rated",
                        selected: model.shelfBrowseSortList == "imdbRating",
                        identifier: "shelfBrowse.sort.imdbRating"
                    ) {
                        model.setCatalogShelfBrowseSort("imdbRating")
                    }
                    Spacer(minLength: 0)
                }

                if model.shelfBrowseBusy && model.shelfBrowseItems.isEmpty {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brand)
                        Text("Loading titles…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.vertical, 28)
                } else if model.shelfBrowseItems.isEmpty {
                    Text("No titles available right now.")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                        .padding(.vertical, 24)
                } else {
                    LazyVGrid(columns: gridColumns, spacing: 18) {
                        ForEach(Array(model.shelfBrowseItems.enumerated()), id: \.element.id) { idx, item in
                            CatalogPosterCard(item: item, model: model, width: nil, onNavigate: onNavigate)
                                .onAppear {
                                    if idx >= model.shelfBrowseItems.count - 6 {
                                        model.loadMoreCatalogShelfBrowse()
                                    }
                                }
                        }
                    }

                    if model.shelfBrowseLoadingMore {
                        HStack {
                            Spacer()
                            ProgressView().tint(PTColor.brand)
                            Spacer()
                        }
                        .padding(.vertical, 16)
                    } else if model.shelfBrowseHasMore {
                        Color.clear
                            .frame(height: 1)
                            .onAppear {
                                model.loadMoreCatalogShelfBrowse()
                            }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle(model.shelfBrowseTitle.isEmpty ? title : model.shelfBrowseTitle)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: shelfId) {
            model.ensureCatalogShelfBrowseLoaded(
                id: shelfId,
                title: title,
                type: mediaType,
                list: initialList,
                genre: genre
            )
        }
    }
}
