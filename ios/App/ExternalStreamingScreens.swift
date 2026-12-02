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

// MARK: - Catalog Title Detail Screen

@MainActor
struct CatalogTitleDetailScreen: View {
    let imdbId: String
    let mediaType: String
    @ObservedObject var model: AppModel

    @State private var detail: CatalogTitleDetail?
    @State private var loading = true
    @State private var loadError: String?
    @State private var selectedSeason: Int?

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
            LazyVStack(alignment: .leading, spacing: 20) {
                if loading && detail == nil {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brand)
                        Text("Loading title details…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.vertical, 28)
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
                    .padding(.vertical, 16)
                } else if let detail {
                    headerSection(detail)
                    if !detail.description.isEmpty {
                        Text(detail.description)
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    if !detail.cast.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Cast")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(PTColor.dim)
                            Text(detail.cast.prefix(8).joined(separator: ", "))
                                .font(.caption)
                                .foregroundStyle(PTColor.ink)
                        }
                    }
                    if detail.isSeries && !detail.episodes.isEmpty {
                        episodesSection(detail)
                    }
                }
            }
            .padding(16)
        }
        .background(PTColor.bg)
        .navigationTitle(detail?.title ?? "Title")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(imdbId)|\(mediaType)") {
            await loadDetail()
        }
    }

    @ViewBuilder
    private func headerSection(_ detail: CatalogTitleDetail) -> some View {
        HStack(alignment: .top, spacing: 14) {
            PosterView(
                title: detail.title,
                year: detail.year.map(String.init),
                kind: detail.isSeries ? .show : .movie,
                url: model.discoverImageURL(detail.poster),
                cornerRadius: 10
            )
            .frame(width: 108)

            VStack(alignment: .leading, spacing: 6) {
                Text(detail.title)
                    .font(.title3.weight(.bold))
                    .foregroundStyle(PTColor.ink)

                let metaParts = [
                    detail.year.map(String.init),
                    detail.rating.isEmpty ? nil : "★ \(detail.rating)",
                    detail.runtime.isEmpty ? nil : detail.runtime
                ].compactMap { $0 }
                if !metaParts.isEmpty {
                    Text(metaParts.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                }

                if !detail.genres.isEmpty {
                    Text(detail.genres.prefix(4).joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(2)
                }

                if detail.inLibrary {
                    Label(detail.savedLocally ? "Saved in PearTube" : "In PearTube library", systemImage: "checkmark.circle.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.ok)
                        .padding(.top, 2)
                }
            }
            Spacer(minLength: 0)
        }

        let primaryEpisode = detail.isSeries ? (seasonEpisodes.first ?? orderedEpisodes(for: detail).first) : nil
        let allOrdered = detail.isSeries ? orderedEpisodes(for: detail, startingSeason: primaryEpisode?.season) : []

        PTWrapLayout(spacing: 10, rowSpacing: 8) {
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
                if model.externalPlayBusy {
                    HStack(spacing: 6) {
                        ProgressView().controlSize(.mini)
                        Text("Finding stream…")
                    }
                } else if let ep = primaryEpisode {
                    Label("Play \(ep.code)", systemImage: "play.fill")
                } else {
                    Label("Play", systemImage: "play.fill")
                }
            }
            .buttonStyle(PTPrimaryButtonStyle())
            .disabled(model.externalPlayBusy)
            .accessibilityIdentifier("catalog.detail.play")

            if detail.isSeries && allOrdered.count > 1 {
                Button {
                    let items = allOrdered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
                    model.startVideoQueue(items, startIndex: 0, shuffle: true, label: detail.title)
                } label: {
                    Label("Shuffle", systemImage: "shuffle")
                }
                .buttonStyle(PTQuietButtonStyle())
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("catalog.detail.shuffle")
            }

            if !detail.isSeries {
                Button {
                    model.enqueueVideo(VideoQueueItem.fromCatalogMovie(detail: detail), playNext: false)
                } label: {
                    Label("Add to Queue", systemImage: "text.append")
                }
                .buttonStyle(PTQuietButtonStyle())
                .accessibilityIdentifier("catalog.detail.queue")
                .contextMenu {
                    Button("Play Next", systemImage: "text.insert") {
                        model.enqueueVideo(VideoQueueItem.fromCatalogMovie(detail: detail), playNext: true)
                    }
                    Button("Add to Queue", systemImage: "text.append") {
                        model.enqueueVideo(VideoQueueItem.fromCatalogMovie(detail: detail), playNext: false)
                    }
                }
            }

            Button {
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
            } label: {
                Label("Sources", systemImage: "list.bullet")
            }
            .buttonStyle(PTQuietButtonStyle())
            .accessibilityIdentifier("catalog.detail.sources")
        }
    }

    @ViewBuilder
    private func episodesSection(_ detail: CatalogTitleDetail) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Episodes")

            if seasons.count > 1 {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(seasons, id: \.self) { season in
                            PTChipButton(
                                title: season == 0 ? "Specials" : "Season \(season)",
                                selected: activeSeason == season,
                                identifier: "catalog.season.\(season)"
                            ) {
                                selectedSeason = season
                            }
                        }
                    }
                }
            }

            LazyVStack(spacing: 0) {
                ForEach(seasonEpisodes) { ep in
                    let playEpisode = {
                        let ordered = orderedEpisodes(for: detail, startingSeason: ep.season)
                        let items = ordered.map { VideoQueueItem.fromCatalogEpisode(detail: detail, episode: $0) }
                        let startIdx = ordered.firstIndex(of: ep) ?? 0
                        model.startVideoQueue(items, startIndex: startIdx, shuffle: false, label: detail.title)
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(alignment: .top, spacing: 10) {
                            VStack(alignment: .leading, spacing: 3) {
                                HStack(spacing: 6) {
                                    Text("\(ep.code) · \(ep.title)")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(PTColor.ink)
                                        .lineLimit(2)
                                    if ep.inLibrary {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.caption)
                                            .foregroundStyle(PTColor.ok)
                                    }
                                }
                                if !ep.overview.isEmpty {
                                    Text(ep.overview)
                                        .font(.caption)
                                        .foregroundStyle(PTColor.dim)
                                        .lineLimit(2)
                                }
                            }
                            Spacer(minLength: 4)
                        }

                        HStack(spacing: 8) {
                            Button(action: playEpisode) {
                                Label("Play", systemImage: "play.fill")
                            }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            .disabled(model.externalPlayBusy)
                            .accessibilityIdentifier("catalog.episode.play.\(ep.code)")

                            Button {
                                model.enqueueVideo(VideoQueueItem.fromCatalogEpisode(detail: detail, episode: ep), playNext: false)
                            } label: {
                                Label("Queue", systemImage: "text.append")
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .accessibilityLabel("Add \(ep.code) to Queue")
                            .accessibilityIdentifier("catalog.episode.queue.\(ep.code)")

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
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .accessibilityIdentifier("catalog.episode.sources.\(ep.code)")

                            Spacer(minLength: 0)
                        }
                    }
                    .padding(.vertical, 12)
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
                    PTDivider()
                }
            }
        }
    }

    private func loadDetail() async {
        loading = true
        loadError = nil
        do {
            let loaded = try await model.loadCatalogTitleDetail(imdbId: imdbId, type: mediaType)
            detail = loaded
            if selectedSeason == nil {
                selectedSeason = loaded.episodes.first(where: { $0.season > 0 })?.season ?? loaded.episodes.first?.season
            }
        } catch {
            loadError = error.localizedDescription
        }
        loading = false
    }
}

// MARK: - External Sources Sheet

@MainActor
struct ExternalSourcesSheet: View {
    @ObservedObject var model: AppModel
    let target: ExternalSourcesRequest
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    VStack(alignment: .leading, spacing: 4) {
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

                        if res.counts.peartube > 0 || res.counts.p2pMagnets > 0 || res.counts.externalIndexers > 0 {
                            Text("\(plural(res.counts.peartube, "PearTube hit", "PearTube hits")) · \(plural(res.counts.p2pMagnets, "P2P magnet", "P2P magnets")) · \(plural(res.counts.externalIndexers, "indexer release", "indexer releases"))")
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                        }

                        if !res.peartube.library.isEmpty || !res.peartube.global.isEmpty {
                            peartubeHitsSection(res.peartube)
                        }

                        externalCandidatesSection(res)
                    }
                }
                .padding(16)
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
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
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
                ForEach(res.candidates) { candidate in
                    ExternalCandidateCardView(
                        candidate: candidate,
                        homeRelayConfigured: res.homeRelayConfigured,
                        meta: target,
                        model: model,
                        identifierPrefix: "external.candidate"
                    )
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

    private var hasActiveDebrid: Bool {
        model.externalConfig.debrid.contains { $0.enabled && $0.hasApiKey }
    }

    private var canRelaySave: Bool {
        homeRelayConfigured && (candidate.providerType.lowercased() != "torrent" || candidate.cached || hasActiveDebrid)
    }

    private var extraResolutionBadge: String? {
        let val = !candidate.resolution.isEmpty ? candidate.resolution : candidate.quality
        guard !val.isEmpty else { return nil }
        let alreadyListed = candidate.badges.contains { $0.caseInsensitiveCompare(val) == .orderedSame }
        return alreadyListed ? nil : val
    }

    var body: some View {
        let stateKey = "ext:\(candidate.id)"
        let saveState = model.saveStates[stateKey] ?? .idle

        VStack(alignment: .leading, spacing: 9) {
            PTWrapLayout(spacing: 6, rowSpacing: 6) {
                if candidate.cached {
                    badgePill("Cached", foreground: PTColor.bg, background: PTColor.ok)
                }
                if candidate.sourceKind == "p2p-magnet" {
                    badgePill("PearTube P2P", foreground: PTColor.brandRing, background: PTColor.brand.opacity(0.22))
                }
                if candidate.kind == "nzb" {
                    badgePill("Usenet", foreground: PTColor.brandRing, background: PTColor.brand.opacity(0.20))
                } else if candidate.kind == "direct" {
                    badgePill("Direct", foreground: PTColor.brandRing, background: PTColor.brand.opacity(0.20))
                }
                if let resBadge = extraResolutionBadge {
                    badgePill(resBadge, foreground: PTColor.ink, background: PTColor.raised)
                }
                ForEach(candidate.badges, id: \.self) { badge in
                    badgePill(badge, foreground: PTColor.ink, background: PTColor.raised)
                }
            }

            Text(candidate.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(candidate.rejected ? PTColor.dim : PTColor.ink)
                .lineLimit(3)

            let metaLine = candidateMetaLine(candidate)
            if !metaLine.isEmpty {
                Text(metaLine)
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                    .lineLimit(2)
            }

            if candidate.rejected && !candidate.rejectedReason.isEmpty {
                Text("Filtered: \(candidate.rejectedReason)")
                    .font(.caption2)
                    .foregroundStyle(PTColor.warn)
            }

            HStack(spacing: 8) {
                Button {
                    Task { await model.playExternalCandidate(candidate, meta: meta) }
                } label: {
                    if model.externalPlayBusy {
                        HStack(spacing: 5) {
                            ProgressView().controlSize(.mini)
                            Text("Opening…")
                        }
                    } else {
                        Label("Play", systemImage: "play.fill")
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("\(identifierPrefix).play.\(candidate.id)")

                if canRelaySave {
                    Menu {
                        Button("Save to Home Relay", systemImage: "server.rack") {
                            Task { await model.saveExternalCandidate(candidate, meta: meta, target: "relay") }
                        }
                        Button("Save on this device", systemImage: "arrow.down.circle") {
                            Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") }
                        }
                    } label: {
                        candidateSaveLabel(defaultTitle: "Save to Home Relay", state: saveState)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(PTColor.ink)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                    }
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                } else {
                    Button {
                        Task { await model.saveExternalCandidate(candidate, meta: meta, target: "local") }
                    } label: {
                        candidateSaveLabel(defaultTitle: "Save to PearTube", state: saveState)
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
                    .disabled(saveState == .saving)
                    .accessibilityIdentifier("\(identifierPrefix).save.\(candidate.id)")
                }

                Spacer(minLength: 0)
            }

            if case .failed(let msg) = saveState {
                Text(msg)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }
        }
        .padding(12)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
        .overlay(
            RoundedRectangle(cornerRadius: PTRadius.card)
                .strokeBorder(candidate.cached ? PTColor.ok.opacity(0.40) : PTColor.line, lineWidth: 1)
        )
        .opacity(candidate.rejected ? 0.72 : 1.0)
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
        Section {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Label(
                        "External Streaming",
                        systemImage: cfg.capabilities.ready ? "checkmark.circle.fill" : "play.tv"
                    )
                    Spacer()
                    Text(cfg.capabilities.ready ? "Ready" : "Not configured")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(cfg.capabilities.ready ? PTColor.ok : PTColor.dim)
                }
                Text("BitTorrent: \(torrentModeLabel) · P2P Magnets: \(cfg.capabilities.p2pMagnetIndex ? "Active" : "Off")")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("settings.external.status")

            if let msg = model.externalConfigMessage, !msg.isEmpty {
                Text(msg).font(.caption).foregroundStyle(PTColor.ok)
            }
            if let err = model.externalConfigError, !err.isEmpty {
                Text(err).font(.caption).foregroundStyle(PTColor.bad)
            }

            // Debrid providers
            VStack(alignment: .leading, spacing: 6) {
                Text("Debrid Providers")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
                if cfg.debrid.isEmpty {
                    Text("No debrid accounts added yet.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(cfg.debrid) { provider in
                debridRow(provider)
            }
            Button {
                showAddDebrid = true
            } label: {
                Label("Add Debrid Provider", systemImage: "plus.circle")
            }
            .disabled(model.externalConfigBusy)
            .accessibilityIdentifier("settings.external.addDebrid")

            // Indexers
            VStack(alignment: .leading, spacing: 6) {
                Text("Indexers")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
                if cfg.indexers.isEmpty {
                    Text("Add a Stremio addon, Torznab, Newznab, Zilean, or Nyaa indexer.")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(cfg.indexers) { indexer in
                indexerRow(indexer)
            }
            Button {
                showAddIndexer = true
            } label: {
                Label("Add Indexer", systemImage: "plus.circle")
            }
            .disabled(model.externalConfigBusy)
            .accessibilityIdentifier("settings.external.addIndexer")

            // Usenet NNTP servers & HTTP bridge
            VStack(alignment: .leading, spacing: 6) {
                Text("Usenet (NNTP & Bridge)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.dim)
            }
            ForEach(cfg.usenet.servers) { server in
                usenetRow(server)
            }
            Button {
                showAddUsenet = true
            } label: {
                Label("Add Usenet NNTP Server", systemImage: "plus.circle")
            }
            .disabled(model.externalConfigBusy)
            .accessibilityIdentifier("settings.external.addUsenet")

            Toggle("Usenet HTTP Bridge", isOn: $bridgeEnabled)
                .accessibilityIdentifier("settings.external.usenetBridge.enabled")
            if bridgeEnabled {
                Picker("Bridge Type", selection: $bridgeType) {
                    ForEach(UsenetBridgeKind.allCases) { kind in
                        Text(kind.label).tag(kind)
                    }
                }
                TextField("Bridge URL (http(s)://…)", text: $bridgeUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                SecureField(cfg.usenet.bridge.hasApiKey ? "API key (saved: \(cfg.usenet.bridge.apiKeyPreview))" : "API key (optional)", text: $bridgeApiKey)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Save Usenet Bridge") {
                    Task { await saveUsenetBridge() }
                }
                .disabled(model.externalConfigBusy)
            }

            // Embedded BitTorrent engine
            VStack(alignment: .leading, spacing: 4) {
                Toggle("Embedded BitTorrent Engine", isOn: $torrentEnabled)
                    .accessibilityIdentifier("settings.external.torrent.enabled")
                Text(torrentStatusSummary)
                    .font(.caption2)
                    .foregroundStyle(cfg.capabilities.torrent.available ? PTColor.ok : .secondary)
                    .accessibilityIdentifier("settings.external.torrent.status")
            }

            DisclosureGroup("BitTorrent Options & Limits", isExpanded: $showTorrentAdvanced) {
                HStack {
                    Text("Cache ceiling (MB)")
                    Spacer()
                    TextField("512", text: $torrentCacheMaxMb)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 90)
                        .accessibilityIdentifier("settings.external.torrent.cacheMaxMb")
                }
                Stepper("Max connections: \(torrentMaxConnections)", value: $torrentMaxConnections, in: 8...256, step: 8)
                    .accessibilityIdentifier("settings.external.torrent.maxConnections")
                Toggle("Seed while streaming & cached", isOn: $torrentSeedingEnabled)
                    .accessibilityIdentifier("settings.external.torrent.seedingEnabled")
                HStack {
                    Text("Max upload KB/s (0 = unlimited)")
                    Spacer()
                    TextField("0", text: $torrentMaxUploadKbps)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 90)
                        .accessibilityIdentifier("settings.external.torrent.maxUploadKbps")
                }
                HStack {
                    Text("Seed ratio limit (0 = unlimited)")
                    Spacer()
                    TextField("1.0", text: $torrentSeedRatioLimit)
                        .keyboardType(.decimalPad)
                        .multilineTextAlignment(.trailing)
                        .frame(width: 90)
                        .accessibilityIdentifier("settings.external.torrent.seedRatioLimit")
                }
                VStack(alignment: .leading, spacing: 3) {
                    Toggle("BitTorrent DHT", isOn: $torrentDhtEnabled)
                        .disabled(isPrivateRouting)
                        .accessibilityIdentifier("settings.external.torrent.dhtEnabled")
                    if isPrivateRouting {
                        Text("DHT is disabled while Private Routing is active.")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                TextField("Remote HTTP fallback URL (optional)", text: $torrentEngineUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("settings.external.torrent.url")
            }
            .accessibilityIdentifier("settings.external.torrent.advanced")

            HStack(spacing: 12) {
                Button("Save BitTorrent") {
                    Task { await saveTorrentConfig() }
                }
                .disabled(model.externalConfigBusy)
                .accessibilityIdentifier("settings.external.torrent.save")
                Spacer()
                testButton(
                    key: "torrent",
                    kind: "torrent",
                    config: [
                        "enabled": torrentEnabled,
                        "engineUrl": torrentEngineUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                    ]
                )
            }
            testResultLine("torrent")

            // Home Relay handoff
            Toggle("Home Relay Handoff", isOn: $homeRelayEnabled)
                .accessibilityIdentifier("settings.external.homeRelay.enabled")
            if homeRelayEnabled || !homeRelayUrl.isEmpty {
                TextField("Home Relay URL (http(s)://…)", text: $homeRelayUrl)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("settings.external.homeRelay.url")
                SecureField(cfg.homeRelay.hasApiToken ? "Bearer token (saved: \(cfg.homeRelay.apiTokenPreview))" : "Owner bearer token (optional)", text: $homeRelayToken)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("settings.external.homeRelay.token")
                HStack(spacing: 12) {
                    Button("Save Home Relay") {
                        Task { await saveHomeRelayConfig() }
                    }
                    .disabled(model.externalConfigBusy)
                    Spacer()
                    testButton(key: "homeRelay", kind: "homeRelay", config: homeRelayTestConfig())
                }
                testResultLine("homeRelay")
            }

            // Ranking & Max Resolution
            Picker("Max Resolution", selection: $maxResolution) {
                ForEach(ExternalResolutionCeiling.allCases) { res in
                    Text(res.label).tag(res)
                }
            }
            .accessibilityIdentifier("settings.external.maxResolution")
            .onChange(of: maxResolution) { _, _ in
                Task { await saveRankingConfig() }
            }

            Toggle("Prefer Cached Releases", isOn: $preferCached)
                .onChange(of: preferCached) { _, _ in Task { await saveRankingConfig() } }
            Toggle("Prefer HDR / Dolby Vision", isOn: $preferHdr)
                .onChange(of: preferHdr) { _, _ in Task { await saveRankingConfig() } }
            Toggle("Exclude CAM / TS Releases", isOn: $excludeCam)
                .onChange(of: excludeCam) { _, _ in Task { await saveRankingConfig() } }
            VStack(alignment: .leading, spacing: 3) {
                Toggle("Share P2P Magnet Index", isOn: $shareMagnetIndex)
                    .disabled(isPrivateRouting)
                    .accessibilityIdentifier("settings.external.shareMagnetIndex")
                    .onChange(of: shareMagnetIndex) { _, next in
                        guard !isPrivateRouting, next != cfg.shareMagnetIndex else { return }
                        Task { _ = await model.updateExternalConfig(["shareMagnetIndex": next]) }
                    }
                Text(
                    isPrivateRouting
                    ? "P2P magnet index sharing is disabled while Private Routing is active."
                    : (cfg.capabilities.p2pMagnetIndex
                       ? "Active — sharing and discovering public magnet records across PearTube peers."
                       : "Off — magnet lookups stay local unless an external indexer is queried.")
                )
                .font(.caption2)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("settings.external.p2pMagnetIndex.status")
            }

            Toggle("Allow external calls with Private Routing", isOn: $allowExternalOverClearnet)
                .onChange(of: allowExternalOverClearnet) { _, next in
                    guard next != cfg.allowExternalOverClearnet else { return }
                    Task { _ = await model.updateExternalConfig(["allowExternalOverClearnet": next]) }
                }
        } header: {
            Text("Streaming Providers & Indexers")
        } footer: {
            Text("PearTube checks your library and P2P magnet index first, streams magnets through the embedded BitTorrent engine, and queries configured indexers or debrid providers on demand.")
        }
        .onAppear { syncFromModel() }
        .onChange(of: model.externalConfig) { _, _ in syncFromModel() }
        .sheet(isPresented: $showAddDebrid) {
            AddDebridProviderSheet(model: model)
        }
        .sheet(isPresented: $showAddIndexer) {
            AddIndexerSheet(model: model)
        }
        .sheet(isPresented: $showAddUsenet) {
            AddUsenetServerSheet(model: model)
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
        if ok { bridgeApiKey = "" }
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
        _ = await model.updateExternalConfig(["torrent": payload], successMessage: "BitTorrent settings saved.")
    }

    private func saveHomeRelayConfig() async {
        let trimmedToken = homeRelayToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let payload = HomeRelayConfig(
            enabled: homeRelayEnabled,
            url: homeRelayUrl.trimmingCharacters(in: .whitespacesAndNewlines),
            hasApiToken: cfg.homeRelay.hasApiToken
        ).toPayload(apiTokenOverride: trimmedToken.isEmpty ? nil : trimmedToken)
        let ok = await model.updateExternalConfig(["homeRelay": payload], successMessage: "Home relay settings saved.")
        if ok { homeRelayToken = "" }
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
                    SecureField("API key / token", text: $apiKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Custom base URL (optional)", text: $baseUrl)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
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
                    TextField(kind.urlPlaceholder, text: $url)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if kind.needsApiKey || !apiKey.isEmpty {
                        SecureField("API key", text: $apiKey)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                    if kind == .torznab || kind == .newznab {
                        TextField("Categories (optional, e.g. 2000,5000)", text: $categories)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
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
                    TextField("Host (e.g. news.provider.com)", text: $host)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Port", text: $port)
                        .keyboardType(.numberPad)
                    Toggle("Use TLS", isOn: $tls)
                        .onChange(of: tls) { _, next in
                            if port == "563" && !next { port = "119" }
                            else if port == "119" && next { port = "563" }
                        }
                    TextField("Username", text: $username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    SecureField("Password", text: $password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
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
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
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
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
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
