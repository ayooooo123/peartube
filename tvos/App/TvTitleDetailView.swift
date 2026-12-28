import SwiftUI
import TVPlayerUI

/// The main action. Its fill shows how much has been watched.
private struct TvMainActionButtonStyle: ButtonStyle {
    let progress: Double
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 30, weight: .bold))
            .foregroundStyle(TvColor.pearlInk)
            .padding(.horizontal, 36)
            .padding(.vertical, 20)
            .background {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        TvColor.pearl
                        TvColor.brandRing.frame(width: geo.size.width * progress)
                    }
                }
                .clipShape(Capsule())
            }
            .opacity(isFocused ? 1 : 0.86)
            .overlay {
                if isFocused {
                    Capsule()
                        .strokeBorder(TvColor.brandRing, lineWidth: TvStroke.tvFocus)
                        .padding(-(TvStroke.tvFocus + 4))
                }
            }
            .scaleEffect(configuration.isPressed ? 0.97 : 1)
            .animation(.easeOut(duration: 0.12), value: isFocused)
    }
}

/// A season name with an underline for the open season.
private struct TvSeasonTabStyle: ButtonStyle {
    let selected: Bool
    @Environment(\.isFocused) private var isFocused

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 28, weight: selected ? .bold : .semibold))
            .foregroundStyle(isFocused ? TvColor.pearlInk : (selected ? TvColor.ink : TvColor.dim))
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .background(isFocused ? TvColor.pearl : .clear, in: Capsule())
            .overlay(alignment: .bottom) {
                if selected && !isFocused {
                    Capsule()
                        .fill(TvColor.brand)
                        .frame(height: 5)
                        .padding(.horizontal, 20)
                }
            }
    }
}

struct TvTitleDetailView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker

    let imdbId: String
    let type: String
    let fallbackTitle: String
    let year: Int?
    let posterUrl: String
    let backdropUrl: String
    let initialSeason: Int?
    let initialEpisode: Int?

    private enum Spot: Hashable {
        case back, main, sources, shuffle, season(Int), credits
    }

    @FocusState private var focus: Spot?
    @State private var selectedSeason: Int = 1
    @State private var focusedEpisode: TvCatalogEpisode?
    @State private var didApplyInitialSeason = false
    /// The remote is in the rows under the title.
    @State private var isBelow = false

    private var detail: TvCatalogDetail? { model.detailData }
    private var isSeries: Bool { (detail?.type ?? type).lowercased() == "series" }
    private var displayTitle: String { detail?.title ?? fallbackTitle }
    private var displayYear: Int? { detail?.year ?? year }
    private var mediaType: String { isSeries ? "series" : "movie" }

    private var latestWatch: TvRecentWatchItem? {
        TvRecentWatchLogic.latestWatchedForImdb(model.recentlyWatched, imdbId: imdbId)
    }

    private var startEpisode: TvCatalogEpisode? {
        TvDetailLogic.startEpisode(
            in: detail?.episodes ?? [],
            asked: (initialSeason, initialEpisode),
            latest: latestWatch
        )
    }

    private var seasons: [Int] {
        let raw = Array(Set((detail?.episodes ?? []).map(\.season))).sorted()
        return raw.filter { $0 > 0 } + raw.filter { $0 == 0 }
    }

    private var seasonEpisodes: [TvCatalogEpisode] {
        (detail?.episodes ?? []).filter { $0.season == selectedSeason }
    }

    /// The episode the page describes and the main action plays.
    private var stageEpisode: TvCatalogEpisode? {
        if let focusedEpisode { return focusedEpisode }
        if let startEpisode, startEpisode.season == selectedSeason { return startEpisode }
        return seasonEpisodes.first
    }

    private var playSeason: Int? {
        isSeries ? stageEpisode?.season ?? initialSeason ?? latestWatch?.season ?? selectedSeason : nil
    }

    private var playEpisode: Int? {
        isSeries ? stageEpisode?.episode ?? initialEpisode ?? latestWatch?.episode ?? 1 : nil
    }

    private var resumeMs: Int64 {
        TvRecentWatchLogic.resumePositionMs(
            items: model.recentlyWatched,
            imdbId: imdbId,
            season: playSeason,
            episode: playEpisode
        )
    }

    private var resumeFraction: Double {
        guard resumeMs > 0 else { return 0 }
        return model.recentlyWatched.first {
            TvRecentWatchLogic.normalizeImdbId($0.imdbId) == TvRecentWatchLogic.normalizeImdbId(imdbId)
                && (!isSeries || ($0.season == playSeason && $0.episode == playEpisode))
        }?.progressFraction ?? 0
    }

    private var backdrop: String {
        if let art = detail?.backdrop, !art.isEmpty { return art }
        return backdropUrl.isEmpty
            ? TvArtworkURL.backdropURL(rawUrl: nil, imdbOrId: imdbId, relayUrl: model.effectiveRelayUrl)
            : backdropUrl
    }

    /// Your own copies of this film, or of the episode on show.
    private var libraryCopies: [TvLibraryEntry] {
        guard let title = TvArtworkURL.extractImdbId(imdbId) else { return [] }
        return model.libraryEntries.filter {
            !$0.isAudio && TvArtworkURL.extractImdbId($0.mediaId) == title
                && (!isSeries || ($0.season == playSeason && $0.episode == playEpisode))
        }
    }

    private var isInLibrary: Bool {
        detail?.inLibrary == true || !libraryCopies.isEmpty
    }

    private var hasCredits: Bool {
        guard let detail else { return false }
        return !(detail.cast.isEmpty && detail.writer.isEmpty && detail.awards.isEmpty
            && detail.director.isEmpty && detail.country.isEmpty)
    }

    private var previousPlace: String {
        guard model.routeStack.count > 1 else { return model.activeTab.label }
        switch model.routeStack[model.routeStack.count - 2] {
        case let .titleDetail(_, _, title, _, _, _, _, _): return title
        case let .shelfBrowse(_, title, _, _, _): return title
        case .watchHistory: return "History"
        case let .collection(id):
            return TvBrowseLogic.collection(id: id, in: model.libraryEntries)?.title ?? model.activeTab.label
        }
    }

    private func applyInitialSeasonIfNeeded() {
        guard !didApplyInitialSeason, !seasons.isEmpty else { return }
        didApplyInitialSeason = true
        selectedSeason = startEpisode?.season ?? seasons[0]
    }

    private func returnToTop() {
        isBelow = false
        focus = .main
    }

    private func play(
        season: Int?,
        episode: Int?,
        backdropUrl: String,
        candidate: TvStreamCandidate? = nil
    ) {
        model.playCatalogTitle(
            imdbId: imdbId,
            type: mediaType,
            title: displayTitle,
            year: displayYear,
            season: season,
            episode: episode,
            backdropUrl: backdropUrl,
            candidateId: candidate?.id,
            directStreamUrl: candidate.flatMap { $0.streamUrl.isEmpty ? nil : $0.streamUrl },
            providerOverride: candidate?.provider
        )
    }

    private func openSources() {
        model.openSourcesPicker(
            imdbId: imdbId,
            type: mediaType,
            title: displayTitle,
            year: displayYear,
            season: playSeason,
            episode: playEpisode
        )
    }

    private func loadDetail() {
        model.ensureTitleDetailLoaded(imdbId: imdbId, type: type, fallbackTitle: fallbackTitle, year: year)
    }

    var body: some View {
        ZStack {
            page
                .disabled(model.showSourcesSheet)
                .accessibilityHidden(model.showSourcesSheet)
                .onExitCommand(perform: isBelow ? { returnToTop() } : nil)

            if model.showSourcesSheet {
                TvSourcesOverlay(
                    model: model,
                    title: displayTitle,
                    libraryCopies: libraryCopies,
                    onSelect: { play(season: playSeason, episode: playEpisode, backdropUrl: backdrop, candidate: $0) },
                    onRetry: openSources,
                    onDismiss: { model.showSourcesSheet = false }
                )
            }
        }
        .ignoresSafeArea(edges: .horizontal)
        // A background, because full-screen art inside the stack makes the page taller than the safe area.
        .background {
            ZStack {
                TvFullBleedBackdrop(
                    backdropUrl: backdrop,
                    fallbackPosterUrl: detail?.poster ?? posterUrl,
                    fallbackTitle: displayTitle,
                    seed: imdbId.hashValue,
                    bottomScrimAlpha: 0.96
                )
                TvColor.bg
                    .opacity(isBelow ? 0.6 : 0)
                    .ignoresSafeArea()
                    .animation(.easeOut(duration: 0.2), value: isBelow)
            }
        }
        .defaultFocus($focus, .main, priority: .userInitiated)
        .task(id: "\(imdbId)|\(type)") { loadDetail() }
        .onAppear {
            applyInitialSeasonIfNeeded()
            // The screen below gives up focus in this same update, and tvOS then picks Back.
            guard !model.titlesLeftForSimilar.contains(imdbId) else { return }
            Task { @MainActor in
                if focus == nil || focus == .back { focus = .main }
            }
        }
        .onChange(of: detail?.episodes.count ?? 0) { _, _ in applyInitialSeasonIfNeeded() }
        .onChange(of: focus) { _, spot in
            switch spot {
            case nil, .back: break
            case .credits: isBelow = true
            default: isBelow = false
            }
        }
        .onChange(of: model.showSourcesSheet) { _, shown in
            if !shown { focus = .sources }
        }
    }

    // MARK: Parts

    private var page: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            GeometryReader { geo in
                ScrollView(.vertical, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        Group {
                            if isSeries { showHero } else { movieHero }
                        }
                        .frame(minHeight: geo.size.height, alignment: isSeries ? .top : .bottom)
                        // Left out under the sources sheet: the row would take focus when the sheet closes.
                        if !model.showSourcesSheet && (hasCredits || !model.similarItems.isEmpty) {
                            rowsBelow
                                .frame(minHeight: geo.size.height, alignment: .top)
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned)
            }
        }
    }

    private var header: some View {
        HStack {
            Button {
                if isBelow { returnToTop() } else { _ = model.navigateBack() }
            } label: {
                Label(isBelow ? displayTitle : previousPlace, systemImage: "arrow.left")
                    .lineLimit(1)
            }
            .buttonStyle(TvActionPillButtonStyle(compact: true, fill: .clear))
            .focused($focus, equals: .back)
            .padding(.leading, -24)
            .accessibilityLabel(isBelow ? "Back to \(displayTitle)" : "Back to \(previousPlace)")
            .modifier(TVPlayerReturnTarget())
            Spacer()
            TvNowPlayingButton()
        }
        .padding(.horizontal, TvLayout.gutter)
        .padding(.top, 12)
        .padding(.bottom, 8)
        .focusSection()
    }

    private func factsLine(size: CGFloat) -> some View {
        HStack(spacing: 26) {
            if let rating = detail?.rating, !rating.isEmpty {
                Label("IMDb \(rating)", systemImage: "star.fill")
                    .foregroundStyle(TvColor.warn)
            }
            Text(TvDetailLogic.facts(detail: detail, isSeries: isSeries, fallbackYear: year).joined(separator: "   ·   "))
                .foregroundStyle(TvColor.ink)
        }
        .font(.system(size: size, weight: .semibold))
        .lineLimit(1)
    }

    private var movieHero: some View {
        VStack(alignment: .leading, spacing: 24) {
            Text(isInLibrary ? "MOVIE   /   YOUR LIBRARY" : "MOVIE")
                .font(.system(size: 26, weight: .bold))
                .foregroundStyle(TvColor.brandHover)
            Text(displayTitle)
                .font(.system(size: 96, weight: .heavy))
                .foregroundStyle(TvColor.ink)
                .lineLimit(2)
                .minimumScaleFactor(0.6)
                .frame(maxWidth: 1180, alignment: .leading)
            factsLine(size: 29)
            detailNotice
            if let description = detail?.description, !description.isEmpty {
                Text(description)
                    .font(.system(size: 32))
                    .lineSpacing(6)
                    .foregroundStyle(TvColor.ink)
                    .lineLimit(3)
                    .frame(maxWidth: 960, alignment: .leading)
            }
            if let detail, !(detail.director.isEmpty && detail.cast.isEmpty) {
                VStack(alignment: .leading, spacing: 14) {
                    TvCreditLine(label: "Directed by", names: detail.director.prefix(3).joined(separator: ", "))
                    TvCreditLine(label: "Starring", names: detail.cast.prefix(3).joined(separator: ", "))
                }
                .lineLimit(1)
                .frame(maxWidth: 1180, alignment: .leading)
            }
            actions
            availability
            if hasCredits || !model.similarItems.isEmpty {
                Label(
                    model.similarItems.isEmpty ? "Credits" : (hasCredits ? "Credits & more like this" : "More like this"),
                    systemImage: "chevron.down"
                )
                .font(.system(size: 26, weight: .semibold))
                .foregroundStyle(TvColor.brandHover)
            }
        }
        .padding(.horizontal, TvLayout.gutter)
        .padding(.bottom, 24)
        .frame(maxWidth: .infinity, alignment: .leading)
        .focusSection()
    }

    private var showHero: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 14) {
                Text(displayTitle)
                    .font(.system(size: 74, weight: .heavy))
                    .foregroundStyle(TvColor.ink)
                    .lineLimit(1)
                    .minimumScaleFactor(0.6)
                    .frame(maxWidth: 1400, alignment: .leading)
                factsLine(size: 28)
                detailNotice
                if let episode = stageEpisode {
                    episodeSummary(episode)
                        .padding(.top, 18)
                }
                HStack(spacing: 48) {
                    actions
                    availability
                }
                .padding(.top, 14)
            }
            .padding(.horizontal, TvLayout.gutter)
            .focusSection()

            if !seasonEpisodes.isEmpty {
                seasonTabs
                    .padding(.top, 26)
                episodeRow
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// Fixed height, so moving along the episodes never shifts the page.
    private func episodeSummary(_ episode: TvCatalogEpisode) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 40) {
                Text(TvDetailLogic.shortCode(season: episode.season, episode: episode.episode))
                    .font(.system(size: 42, weight: .bold))
                Text(episode.title)
                    .font(.system(size: 42, weight: .bold))
                HStack(spacing: 26) {
                    if !episode.rating.isEmpty {
                        Label("\(episode.rating) / 10", systemImage: "star.fill")
                            .foregroundStyle(TvColor.warn)
                    }
                    Text(TvDetailLogic.releaseDate(episode.released))
                }
                .font(.system(size: 28, weight: .semibold))
                .layoutPriority(1)
            }
            .lineLimit(1)
            .foregroundStyle(TvColor.ink)
            .frame(maxWidth: 1400, alignment: .leading)
            Text(episode.overview)
                .font(.system(size: 30))
                .foregroundStyle(TvColor.ink)
                .lineLimit(2, reservesSpace: true)
                .frame(maxWidth: 960, alignment: .leading)
        }
    }

    @ViewBuilder
    private var detailNotice: some View {
        if model.detailUnanswered {
            TvNoAnswerPanel(
                eyebrow: "Details unavailable",
                title: model.noAnswerTitle,
                message: model.noAnswerAdvice,
                onRetry: loadDetail,
                onAccount: { model.selectTab(.account) }
            )
            .frame(maxWidth: 1100)
        }
    }

    private var actions: some View {
        HStack(spacing: 26) {
            Button {
                play(season: playSeason, episode: playEpisode, backdropUrl: backdrop)
            } label: {
                HStack(spacing: 18) {
                    Image(systemName: "play.fill")
                    Text(mainActionWords)
                    if resumeMs > 0 { Text(TvClockLogic.formatClock(resumeMs)).monospacedDigit() }
                }
            }
            .buttonStyle(TvMainActionButtonStyle(progress: resumeFraction))
            .focused($focus, equals: .main)

            Button("Sources", action: openSources)
                .buttonStyle(TvActionPillButtonStyle())
                .focused($focus, equals: .sources)

            if isSeries && (detail?.episodes.count ?? 0) > 1 {
                Button {
                    model.shuffleSeries(imdbId: imdbId, title: displayTitle, year: displayYear, backdropUrl: backdrop)
                } label: {
                    Label("Shuffle", systemImage: "shuffle")
                }
                .buttonStyle(TvActionPillButtonStyle())
                .focused($focus, equals: .shuffle)
            }
        }
    }

    private var mainActionWords: String {
        let verb = resumeMs > 0 ? "Resume" : "Play"
        guard let playSeason, let playEpisode else { return verb }
        return "\(verb) \(TvDetailLogic.shortCode(season: playSeason, episode: playEpisode))"
    }

    @ViewBuilder
    private var availability: some View {
        if isInLibrary {
            let saved = detail?.savedLocally == true
            Label {
                Text(saved ? "Saved on your relay" : "In your library")
            } icon: {
                Image(systemName: saved ? "arrow.down.to.line" : "checkmark")
                    .foregroundStyle(TvColor.ok)
            }
            .font(.system(size: 28, weight: .semibold))
            .foregroundStyle(TvColor.ink)
        }
    }

    private var seasonTabs: some View {
        HStack(spacing: 24) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 16) {
                    ForEach(seasons, id: \.self) { season in
                        Button(season == 0 ? "Specials" : "Season \(season)") {
                            selectedSeason = season
                            focusedEpisode = nil
                        }
                        .buttonStyle(TvSeasonTabStyle(selected: selectedSeason == season))
                        .focused($focus, equals: .season(season))
                    }
                }
                .padding(.leading, TvLayout.gutter - 20)
            }
            Text(seasonEpisodes.count == 1 ? "1 episode" : "\(seasonEpisodes.count) episodes")
                .font(.system(size: 26, weight: .semibold))
                .foregroundStyle(TvColor.ink)
                .shadow(color: .black.opacity(0.8), radius: 6)
                .padding(.trailing, TvLayout.gutter)
        }
        .focusSection()
    }

    private var episodeRow: some View {
        let upNextId = TvDetailLogic.nextEpisode(after: latestWatch, in: detail?.episodes ?? [])?.id
        return ScrollViewReader { proxy in
            ScrollView(.horizontal, showsIndicators: false) {
                LazyHStack(alignment: .top, spacing: 31) {
                    ForEach(seasonEpisodes) { episode in
                        TvEpisodeCard(
                            episode: episode,
                            mark: TvDetailLogic.mark(
                                for: episode,
                                history: model.recentlyWatched,
                                imdbId: imdbId,
                                upNextId: upNextId
                            ),
                            fallbackBackdrop: backdrop,
                            onFocus: {
                                focusedEpisode = episode
                                isBelow = false
                            },
                            onSelect: {
                                play(
                                    season: episode.season,
                                    episode: episode.episode,
                                    backdropUrl: episode.thumbnail.isEmpty ? backdrop : episode.thumbnail
                                )
                            }
                        )
                        .id(episode.id)
                    }
                }
                .padding(.horizontal, TvLayout.gutter)
                .padding(.vertical, 20)
            }
            .focusSection()
            .onChange(of: selectedSeason, initial: true) { _, _ in
                if let stageEpisode { proxy.scrollTo(stageEpisode.id, anchor: .center) }
            }
        }
    }

    private var rowsBelow: some View {
        VStack(alignment: .leading, spacing: 32) {
            if !model.similarItems.isEmpty {
                let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)
                let relayUrl = model.effectiveRelayUrl
                TvPosterRow(
                    id: "similar:\(imdbId)",
                    title: "More like this",
                    items: model.similarItems.map { TvPosterRowItem(catalog: $0, watched: watched, relayUrl: relayUrl) },
                    size: .large,
                    captions: .below,
                    // Back from a similar title lands on the card that opened it.
                    focusesOnAppear: model.titlesLeftForSimilar.contains(imdbId),
                    onFocus: { _ in isBelow = true },
                    onSelect: { card in
                        if let item = model.similarItems.first(where: { $0.id == card.id }) {
                            model.openSimilarTitle(item, from: imdbId)
                        }
                    },
                    actions: { card in
                        model.similarItems.first { $0.id == card.id }.map { model.catalogActions($0) } ?? []
                    }
                )
            }
            if let detail, hasCredits {
                credits(detail)
            }
        }
        .padding(.top, 24)
        .padding(.bottom, 50)
    }

    private func credits(_ detail: TvCatalogDetail) -> some View {
        VStack(alignment: .leading, spacing: 32) {
            TvColor.divider.frame(height: 2)
            HStack(alignment: .top, spacing: 60) {
                VStack(alignment: .leading, spacing: 20) {
                    TvCreditLine(label: "Cast", names: detail.cast.prefix(12).joined(separator: ", "))
                    TvCreditLine(label: "Writers", names: detail.writer.joined(separator: ", "))
                    TvCreditLine(label: "Awards", names: detail.awards)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 20) {
                    TvCreditLine(label: "Director", names: detail.director.joined(separator: ", "))
                    TvCreditLine(label: detail.country.contains(",") ? "Countries" : "Country", names: detail.country)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(20)
        .background(
            TvColor.surface.opacity(focus == .credits ? 0.9 : 0),
            in: RoundedRectangle(cornerRadius: 20, style: .continuous)
        )
        .padding(.horizontal, TvLayout.gutter - 20)
        .focusable()
        .focused($focus, equals: .credits)
    }
}

/// One credit, hidden when the title has no such fact.
private struct TvCreditLine: View {
    let label: String
    let names: String

    var body: some View {
        if !names.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 18) {
                Text(label)
                    .foregroundStyle(TvColor.dim)
                Text(names)
                    .fontWeight(.semibold)
                    .foregroundStyle(TvColor.ink)
            }
            .font(.system(size: 28))
        }
    }
}

private struct TvEpisodeCard: View {
    let episode: TvCatalogEpisode
    let mark: TvEpisodeMark
    let fallbackBackdrop: String
    let onFocus: () -> Void
    let onSelect: () -> Void
    @FocusState private var isFocused: Bool

    private static let width: CGFloat = 316
    private static let height: CGFloat = 178

    private var meta: String {
        [
            TvDetailLogic.releaseDate(episode.released),
            episode.rating.isEmpty ? "" : "\(episode.rating) / 10"
        ].filter { !$0.isEmpty }.joined(separator: "   ·   ")
    }

    var body: some View {
        Button(action: onSelect) {
            VStack(alignment: .leading, spacing: 8) {
                still
                Text("\(episode.episode). \(episode.title)")
                    .font(.system(size: 26, weight: .semibold))
                    .foregroundStyle(isFocused ? TvColor.ink : TvColor.ink.opacity(0.84))
                    .padding(.top, 10)
                Text(meta)
                    .font(.system(size: 24, weight: .medium))
                    .foregroundStyle(TvColor.dim)
            }
            .lineLimit(1)
            .frame(width: Self.width, alignment: .leading)
        }
        .buttonStyle(TvPlainCardButtonStyle())
        .focused($isFocused)
        .onChange(of: isFocused) { _, focused in
            if focused { onFocus() }
        }
    }

    private var still: some View {
        TvAsyncImageView(
            urlString: episode.thumbnail.isEmpty ? fallbackBackdrop : episode.thumbnail,
            fallbackTitle: String(episode.episode),
            seed: episode.id.hashValue
        )
        .frame(width: Self.width, height: Self.height)
        .overlay(alignment: .topLeading) { badge.padding(12) }
        .overlay(alignment: .bottom) {
            if case let .resume(_, fraction) = mark {
                ZStack(alignment: .leading) {
                    Capsule().fill(TvColor.ink.opacity(0.5))
                    Capsule().fill(TvColor.brand).frame(width: (Self.width - 32) * fraction)
                }
                .frame(height: 8)
                .padding(.horizontal, 16)
                .padding(.bottom, 14)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay {
            if isFocused {
                RoundedRectangle(cornerRadius: 23, style: .continuous)
                    .strokeBorder(TvColor.brandRing, lineWidth: TvStroke.tvFocus)
                    .padding(-(TvStroke.tvFocus + 4))
            }
        }
    }

    @ViewBuilder
    private var badge: some View {
        switch mark {
        case .none: EmptyView()
        case .watched: badgeLabel("Watched", icon: "checkmark")
        case let .resume(positionMs, _): badgeLabel(TvClockLogic.formatClock(positionMs), icon: "play.fill")
        case .upNext: badgeLabel("Up next", icon: nil)
        }
    }

    private func badgeLabel(_ words: String, icon: String?) -> some View {
        HStack(spacing: 8) {
            if let icon { Image(systemName: icon).font(.system(size: 16, weight: .bold)) }
            Text(words)
        }
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(TvColor.ink)
        .padding(.horizontal, 14)
        .padding(.vertical, 6)
        .background(TvColor.bg.opacity(0.84), in: Capsule())
    }
}

private struct TvSourcesOverlay: View {
    @ObservedObject var model: TvAppModel
    let title: String
    let libraryCopies: [TvLibraryEntry]
    let onSelect: (TvStreamCandidate) -> Void
    let onRetry: () -> Void
    let onDismiss: () -> Void
    @FocusState private var focusedRow: String?

    var body: some View {
        ZStack {
            Color.black.opacity(0.76).ignoresSafeArea()

            VStack(alignment: .leading, spacing: 22) {
                HStack {
                    Text("Sources · \(title)")
                        .font(.system(size: 36, weight: .bold))
                        .foregroundStyle(TvColor.ink)
                        .lineLimit(1)
                    Spacer()
                    Button("Close", action: onDismiss)
                        .buttonStyle(TvActionPillButtonStyle(compact: true))
                }
                .focusSection()

                if !libraryCopies.isEmpty || !model.sourcesCandidates.isEmpty {
                    ScrollView(.vertical) { sourceRows }
                        .frame(maxHeight: 560)
                        .focusSection()
                }
                status
            }
            .padding(42)
            .frame(maxWidth: 1240)
            .tvPanel(fill: TvColor.surface, cornerRadius: 28)
        }
        .onExitCommand(perform: onDismiss)
        .onChange(of: model.sourcesCandidates.first?.id, initial: true) { _, first in
            if focusedRow == nil { focusedRow = libraryCopies.first.map { "library:\($0.key)" } ?? first }
        }
    }

    private var sourceRows: some View {
        VStack(spacing: 14) {
            ForEach(libraryCopies) { entry in
                sourceRow(
                    id: "library:\(entry.key)",
                    headline: "Your library",
                    facts: [
                        "Ready to play",
                        entry.sizeBytes > 0
                            ? ByteCountFormatter.string(fromByteCount: entry.sizeBytes, countStyle: .binary)
                            : ""
                    ],
                    release: entry.title
                ) { model.playLibraryEntry(entry) }
            }
            ForEach(model.sourcesCandidates) { source in
                sourceRow(
                    id: source.id,
                    headline: source.quality.isEmpty ? "Quality not stated" : source.quality,
                    facts: [source.language, source.availability, source.sizeText, source.provider],
                    release: source.title
                ) { onSelect(source) }
            }
        }
        .padding(16)
    }

    @ViewBuilder
    private var status: some View {
        if model.sourcesBusy {
            ProgressView("Looking for sources…")
                .frame(maxWidth: .infinity)
                .padding(.vertical, libraryCopies.isEmpty ? 60 : 10)
        } else if model.sourcesUnanswered {
            TvNoAnswerPanel(
                eyebrow: "Sources unavailable",
                title: "Your relay didn’t answer",
                message: "Check that your relay is on and connected.",
                takesFocus: libraryCopies.isEmpty,
                onRetry: onRetry,
                onAccount: openAccount
            )
        } else if model.sourcesCandidates.isEmpty && libraryCopies.isEmpty {
            VStack(spacing: 16) {
                Text("No sources found")
                    .font(.system(size: 34, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                Text(model.effectiveRelayUrl == nil
                     ? "Connect a PearTube relay to find sources."
                     : "Your relay has no source for this title. Check its providers in Account.")
                    .font(.system(size: 26))
                    .foregroundStyle(TvColor.dim)
                Button("Account", action: openAccount)
                    .buttonStyle(TvActionPillButtonStyle())
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 60)
        }
    }

    private func openAccount() {
        onDismiss()
        model.selectTab(.account)
    }

    private func sourceRow(
        id: String,
        headline: String,
        facts: [String],
        release: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 24) {
                    Text(headline)
                        .font(.system(size: 28, weight: .bold))
                    Text(facts.filter { !$0.isEmpty }.joined(separator: "  ·  "))
                        .font(.system(size: 24, weight: .medium))
                }
                Text(release)
                    .font(.system(size: 20))
                    .opacity(0.7)
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .buttonStyle(TvActionPillButtonStyle(compact: true, fill: TvColor.raised))
        .focused($focusedRow, equals: id)
    }
}
