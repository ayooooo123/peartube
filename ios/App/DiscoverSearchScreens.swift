import SwiftUI

private func ptInlineSaveLabel(_ title: String, state: InlineSaveState, savingText: String = "Saving…") -> some View {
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

private func ptBadgePill(_ text: String, tint: Color) -> some View {
    Text(text).font(.caption2.weight(.semibold)).foregroundStyle(tint)
        .padding(.horizontal, 8).padding(.vertical, 2)
        .background(tint.opacity(0.14), in: Capsule())
}

// MARK: - Discover Room

@MainActor
struct DiscoverScreen: View {
    @ObservedObject var model: AppModel
    let onNavigate: (AppRoute) -> Void

    @State private var followInput = ""
    @State private var catalogTab = "movie"

    private let topics = ["Music", "Tech", "Science", "Podcasts", "Gaming", "Documentary"]
    private let sourceOptions: [(id: String, label: String)] = [("", "All"), ("youtube", "YouTube"), ("soundcloud", "SoundCloud"), ("rumble", "Rumble")]

    private var isBrowsingTopic: Bool { !model.discoverActiveTopic.isEmpty }

    private var displayedItems: [DiscoverItem] {
        guard isBrowsingTopic else { return model.discoverFeed?.items ?? [] }
        let items = model.discoverBrowse?.items ?? []
        return model.discoverSourceFilter.isEmpty ? items : items.filter { $0.source.lowercased() == model.discoverSourceFilter.lowercased() }
    }

    private var displayedErrors: [DiscoverFeedError] {
        isBrowsingTopic ? (model.discoverBrowse?.errors ?? []) : (model.discoverFeed?.errors ?? [])
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                cinemaCatalogSection
                followCreatorSection
                exploreTopicsSection
                creatorsAndSourceSection
                discoverErrorBanners
                discoverCardsSection

                if !model.visitedShelves.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Shelves you visited")
                        VStack(spacing: 0) {
                            ForEach(model.visitedShelves) { shelf in
                                Button { onNavigate(.shelf(shelf.peer)) } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "opticaldisc").font(.title3).foregroundStyle(PTColor.brandRing)
                                            .frame(width: 38, height: 38).ptCard(fill: PTColor.raised, cornerRadius: 8)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(shelf.peer).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                            Text(shelfSubtitle(shelf)).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(PTColor.dim)
                                    }
                                    .padding(.vertical, 10).contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("discover.shelf.\(shelf.peer)")
                                .contextMenu {
                                    Button("Browse shelf", systemImage: "folder") { onNavigate(.shelf(shelf.peer)) }
                                    Button("Remove from history", systemImage: "trash", role: .destructive) { model.removeVisitedShelf(peer: shelf.peer) }
                                }
                                PTDivider()
                            }
                        }
                    }
                }

                VStack(alignment: .leading, spacing: 12) {
                    PTSectionHeader(title: "Channels on your network")
                    if model.discovered.isEmpty {
                        Text("No channels found on your network right now. Nearby channels appear here automatically.").font(.subheadline).foregroundStyle(PTColor.dim)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(model.discovered, id: \.selfKey) { found in
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        let t = found.string("title")
                                        Text(t.isEmpty ? "Channel \(found.string("key").prefix(8))" : t).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink)
                                        Text("Found on your network").font(.caption).foregroundStyle(PTColor.dim)
                                    }
                                    Spacer()
                                    Button("Follow") {
                                        Task { await model.addSource(SourceSpec(key: found.string("key"), kind: found.string("kind"), alias: found.string("title"))) }
                                    }
                                    .buttonStyle(PTQuietButtonStyle(compact: true))
                                    .accessibilityIdentifier("sources.follow.\(found.string("key"))")
                                }
                                .padding(.vertical, 12)
                                PTDivider()
                            }
                        }
                    }
                }

                if !model.catalog.artists.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "More from artists you have")
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 8)], alignment: .leading, spacing: 8) {
                            ForEach(model.catalog.artists.prefix(24)) { artist in
                                Button { model.openSearch(query: artist.name, askRelays: true) } label: {
                                    Text(artist.name).font(.subheadline.weight(.medium)).foregroundStyle(PTColor.ink).lineLimit(1)
                                        .padding(.horizontal, 12).padding(.vertical, 8)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(PTColor.raised, in: Capsule())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("discover.artist.\(artist.id)")
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
            if model.discoverFeed == nil && !model.discoverLoading { await model.loadDiscoverFeed(refresh: false) }
        }
        .refreshable {
            await model.refresh()
            await model.loadCatalogShelves(force: true)
            if isBrowsingTopic { await model.browseDiscoverTopic(model.discoverActiveTopic) }
            else { await model.loadDiscoverFeed(refresh: true) }
        }
    }

    private var cinemaCatalogSection: some View {
        let isSeries = catalogTab == "series"
        let shelves = isSeries ? model.watchSeriesShelves : model.watchMovieShelves
        let fallbackItems = isSeries ? model.catalogSeries : model.catalogMovies
        return VStack(alignment: .leading, spacing: 16) {
            PTSectionHeader(title: "Movies & TV", actionTitle: model.catalogBusy ? nil : "Refresh", actionIdentifier: "discover.catalog.refresh", action: model.catalogBusy ? nil : {
                Task { await model.loadWatchCatalogShelves(type: catalogTab, force: true) }
            })

            HStack(spacing: 8) {
                PTChipButton(title: "Movies", count: model.watchMovieShelves.isEmpty ? (model.catalogMovies.isEmpty ? nil : model.catalogMovies.count) : model.watchMovieShelves.count, selected: catalogTab == "movie", identifier: "discover.catalog.movies") {
                    catalogTab = "movie"; Task { await model.loadWatchCatalogShelves(type: "movie", force: false) }
                }
                PTChipButton(title: "TV Shows", count: model.watchSeriesShelves.isEmpty ? (model.catalogSeries.isEmpty ? nil : model.catalogSeries.count) : model.watchSeriesShelves.count, selected: catalogTab == "series", identifier: "discover.catalog.series") {
                    catalogTab = "series"; Task { await model.loadWatchCatalogShelves(type: "series", force: false) }
                }
                Spacer(minLength: 0)
            }

            if !shelves.isEmpty {
                VStack(alignment: .leading, spacing: 22) {
                    ForEach(shelves) { shelf in
                        CatalogShelfRowView(shelf: shelf, model: model, horizontalPadding: 0, posterWidth: 128, onLoadMore: { model.loadMoreWatchCatalogShelf(type: catalogTab, shelfId: shelf.id) }, onNavigate: onNavigate)
                    }
                }
            } else if model.catalogBusy && fallbackItems.isEmpty {
                PTInlineLoadingRow(text: "Loading catalog…").padding(.vertical, 12)
            } else if fallbackItems.isEmpty {
                Text(model.catalogError ?? "No catalog titles available right now.").font(.subheadline).foregroundStyle(PTColor.dim)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 12) {
                        ForEach(fallbackItems.prefix(24)) { CatalogPosterCard(item: $0, model: model, width: 128, onNavigate: onNavigate) }
                    }
                    .padding(.vertical, 2)
                }
            }
        }
        .task(id: "\(model.apiBaseURL?.absoluteString ?? "")|\(catalogTab)") {
            guard model.apiBaseURL != nil else { return }
            await model.loadWatchCatalogShelves(type: catalogTab, force: false)
        }
    }

    private var followCreatorSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "Follow a creator")
            HStack(spacing: 8) {
                TextField("@handle, YouTube, SoundCloud, or Rumble link", text: $followInput)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(PTColor.ink)
                    .submitLabel(.go).padding(.horizontal, 12).padding(.vertical, 10).ptFieldChrome()
                    .accessibilityIdentifier("discover.followInput")
                    .onSubmit { submitFollow() }

                Button { submitFollow() } label: {
                    if model.discoverFollowBusy { ProgressView().controlSize(.mini) } else { Text("Follow") }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(model.discoverFollowBusy || followInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("discover.followButton")
            }
        }
    }

    private func submitFollow() {
        let target = followInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !target.isEmpty, !model.discoverFollowBusy else { return }
        Task { if await model.followDiscoverCreator(url: target) { followInput = "" } }
    }

    private var exploreTopicsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(title: "Explore topics", actionTitle: isBrowsingTopic ? "Clear" : nil, actionIdentifier: "discover.topics.clear", action: isBrowsingTopic ? { model.clearDiscoverBrowse() } : nil)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(topics, id: \.self) { topic in
                        let selected = model.discoverActiveTopic.caseInsensitiveCompare(topic) == .orderedSame
                        PTChipButton(title: topic, selected: selected, identifier: "discover.topic.\(topic.lowercased())") {
                            if selected { model.clearDiscoverBrowse() } else { Task { await model.browseDiscoverTopic(topic) } }
                        }
                    }
                }
            }
        }
    }

    private var creatorsAndSourceSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(title: "Creators you follow", actionTitle: model.discoverLoading ? nil : "Refresh", actionIdentifier: "discover.feed.refresh", action: model.discoverLoading ? nil : {
                Task { if isBrowsingTopic { await model.browseDiscoverTopic(model.discoverActiveTopic) } else { await model.loadDiscoverFeed(refresh: true) } }
            })

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    PTChipButton(title: "All", count: model.discoverCreators.isEmpty ? nil : model.discoverCreators.count, selected: !isBrowsingTopic && model.discoverCreatorFilter.isEmpty, identifier: "discover.creator.all") {
                        model.clearDiscoverBrowse(); model.discoverCreatorFilter = ""; Task { await model.loadDiscoverFeed(refresh: false) }
                    }
                    ForEach(model.discoverCreators) { creator in
                        let selected = !isBrowsingTopic && model.discoverCreatorFilter == creator.id
                        HStack(spacing: 4) {
                            Button {
                                model.clearDiscoverBrowse(); model.discoverCreatorFilter = selected ? "" : creator.id
                                Task { await model.loadDiscoverFeed(refresh: false) }
                            } label: {
                                HStack(spacing: 6) {
                                    if let avatarURL = model.discoverImageURL(creator.avatar) {
                                        AsyncImage(url: avatarURL) { phase in
                                            if case .success(let img) = phase { img.resizable().scaledToFill() } else { PTColor.raised }
                                        }
                                        .frame(width: 18, height: 18).clipShape(Circle())
                                    }
                                    Text(creator.displayName).font(.subheadline.weight(.medium)).foregroundStyle(selected ? PTColor.ink : PTColor.dim).lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)

                            Button { Task { await model.unfollowDiscoverCreator(id: creator.id) } } label: {
                                Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(PTColor.dim).padding(4)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Unfollow \(creator.displayName)")
                            .accessibilityIdentifier("discover.creator.unfollow.\(creator.id)")
                        }
                        .padding(.leading, 11).padding(.trailing, 7).padding(.vertical, 6)
                        .background(selected ? PTColor.brand.opacity(0.22) : PTColor.raised, in: Capsule())
                        .overlay(Capsule().strokeBorder(selected ? PTColor.brand : Color.clear, lineWidth: PTStroke.hairline))
                        .accessibilityIdentifier("discover.creator.\(creator.id)")
                        .contextMenu {
                            Button("Unfollow \(creator.displayName)", systemImage: "person.badge.minus", role: .destructive) {
                                Task { await model.unfollowDiscoverCreator(id: creator.id) }
                            }
                        }
                    }
                }
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(sourceOptions, id: \.id) { opt in
                        PTChipButton(title: opt.label, selected: model.discoverSourceFilter == opt.id, identifier: "discover.source.\(opt.id.isEmpty ? "all" : opt.id)") {
                            model.discoverSourceFilter = opt.id
                            Task { if isBrowsingTopic { await model.browseDiscoverTopic(model.discoverActiveTopic) } else { await model.loadDiscoverFeed(refresh: false) } }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private var discoverErrorBanners: some View {
        if let err = model.discoverError, !err.isEmpty {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill").font(.subheadline).foregroundStyle(PTColor.bad)
                Text(err).font(.caption).foregroundStyle(PTColor.bad)
                Spacer(minLength: 8)
                Button { model.discoverError = nil } label: { Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim) }.buttonStyle(.plain)
            }
            .padding(12)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.bad.opacity(0.45), lineWidth: 1))
            .accessibilityIdentifier("discover.errorBanner")
            .task(id: err) {
                try? await Task.sleep(nanoseconds: PlaybackContinuity.errorAutoDismissNs)
                if !Task.isCancelled && model.discoverError == err { model.discoverError = nil }
            }
        }

        if !displayedErrors.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(displayedErrors) { feedErr in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle").font(.caption).foregroundStyle(PTColor.warn).padding(.top, 1)
                        Text("\(feedErr.displayLabel): \(feedErr.message)").font(.caption).foregroundStyle(PTColor.warn)
                        Spacer(minLength: 0)
                    }
                }
            }
            .padding(12)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.warn.opacity(0.45), lineWidth: 1))
            .accessibilityIdentifier("discover.sourceErrors")
        }
    }

    private var discoverCardsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            if isBrowsingTopic {
                PTSectionHeader(title: "Browse · \(model.discoverActiveTopic)", actionTitle: "Back to feed", actionIdentifier: "discover.browse.back", action: { model.clearDiscoverBrowse() })
            } else {
                PTSectionHeader(title: "Latest uploads")
            }

            if model.discoverLoading && displayedItems.isEmpty {
                PTInlineLoadingRow(text: isBrowsingTopic ? "Browsing \(model.discoverActiveTopic)…" : "Loading creator feed…").padding(.vertical, 12)
            } else if displayedItems.isEmpty {
                Text(isBrowsingTopic ? "No results found for \"\(model.discoverActiveTopic)\" right now." : (model.discoverCreators.isEmpty ? "Follow a YouTube, SoundCloud, or Rumble creator above, or pick a topic to browse." : "No recent uploads match the current filter."))
                    .font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 4)
            } else {
                LazyVStack(alignment: .leading, spacing: 12) { ForEach(displayedItems) { discoverItemCard($0) } }
            }
        }
    }

    private func discoverItemCard(_ item: DiscoverItem) -> some View {
        let primaryState = model.saveStates[model.discoverStateKey(for: item, audioOverride: false)] ?? .idle
        let audioState = model.saveStates[model.discoverStateKey(for: item, audioOverride: true)] ?? .idle
        let inLibrary = model.isDiscoverItemInLibrary(item)
        let primaryAdding = model.isDiscoverItemAdding(item, audioOverride: false)
        let audioAdding = model.isDiscoverItemAdding(item, audioOverride: true)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                discoverThumbnail(item)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        ptBadgePill(item.sourceBadge, tint: PTColor.brandRing)
                        if item.audioOnly { Text("Audio").font(.caption2.weight(.medium)).foregroundStyle(PTColor.dim) }
                        Spacer(minLength: 0)
                    }
                    Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                    HStack(spacing: 6) {
                        Text(item.creatorName).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                        if isBrowsingTopic && !item.creatorUrl.isEmpty {
                            if model.isDiscoverCreatorFollowed(item) {
                                Text("Following").font(.caption2.weight(.medium)).foregroundStyle(PTColor.ok)
                            } else {
                                Button("Follow") { Task { await model.followDiscoverCreator(url: item.creatorUrl, name: item.creatorName) } }
                                    .font(.caption2.weight(.semibold)).foregroundStyle(PTColor.brandRing)
                                    .disabled(model.discoverFollowBusy).accessibilityIdentifier("discover.item.follow.\(item.id)")
                            }
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                if inLibrary {
                    Label("In library", systemImage: "checkmark.circle.fill")
                        .font(.subheadline.weight(.medium)).foregroundStyle(PTColor.ok)
                        .padding(.horizontal, 12).padding(.vertical, 7)
                        .ptCard(fill: PTColor.surface, cornerRadius: PTRadius.control)
                        .accessibilityIdentifier("discover.item.inLibrary.\(item.id)")
                } else {
                    Button { Task { await model.addDiscoverItem(item, audioOverride: false) } } label: {
                        ptInlineSaveLabel("Add to PearTube", state: primaryAdding ? .saving : primaryState, savingText: "Adding…")
                    }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(primaryAdding)
                    .accessibilityIdentifier("discover.item.add.\(item.id)")

                    if !item.audioOnly {
                        Button { Task { await model.addDiscoverItem(item, audioOverride: true) } } label: {
                            switch audioState {
                            case .saving: HStack(spacing: 4) { ProgressView().controlSize(.mini); Text("Audio…") }
                            case .saved: Label("Audio", systemImage: "checkmark")
                            case .idle, .failed: Label("Audio", systemImage: "waveform")
                            }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface)).disabled(audioAdding)
                        .accessibilityIdentifier("discover.item.audio.\(item.id)")
                    }
                }
                Spacer(minLength: 0)
            }

            if case .failed(let message) = primaryState { Text(message).font(.caption).foregroundStyle(PTColor.bad) }
            if case .failed(let message) = audioState { Text(message).font(.caption).foregroundStyle(PTColor.bad) }
        }
        .padding(12).ptCard()
        .accessibilityIdentifier("discover.item.\(item.id)")
    }

    @ViewBuilder
    private func discoverThumbnail(_ item: DiscoverItem) -> some View {
        let placeholder = ZStack {
            PTColor.surface
            Image(systemName: item.audioOnly ? "waveform" : "play.rectangle").font(.title3).foregroundStyle(PTColor.dim)
        }
        ZStack(alignment: .bottomTrailing) {
            if let url = model.discoverImageURL(item.thumbnail) {
                AsyncImage(url: url) { phase in
                    if case .success(let img) = phase { img.resizable().scaledToFill() } else { placeholder }
                }
            } else { placeholder }

            if let dur = item.durationText {
                Text(dur).font(.caption2.monospacedDigit().weight(.semibold)).foregroundStyle(PTColor.ink)
                    .padding(.horizontal, 5).padding(.vertical, 2)
                    .background(PTColor.bg.opacity(0.82), in: RoundedRectangle(cornerRadius: 4)).padding(4)
            }
        }
        .frame(width: 112, height: 64).opticalFrame(cornerRadius: 8)
    }

    private func shelfSubtitle(_ shelf: VisitedShelf) -> String {
        let parts = [
            shelf.folderCount.flatMap { $0 > 0 ? plural($0, "album", "albums") : nil },
            shelf.trackCount.flatMap { $0 > 0 ? plural($0, "track", "tracks") : nil }
        ].compactMap { $0 }
        return parts.isEmpty ? "Soulseek peer shelf" : parts.joined(separator: " · ")
    }
}

// MARK: - Search Room

private enum SearchScope: String, CaseIterable, Identifiable {
    case all, moviesAndTV, videos, music, library, streams
    var id: String { rawValue }
    var label: String {
        switch self {
        case .all: return "All"
        case .moviesAndTV: return "Movies & TV"
        case .videos: return "Videos"
        case .music: return "Music"
        case .library: return "Library"
        case .streams: return "Streams"
        }
    }
}

private enum TopSearchMatch {
    case libraryVideo(LibraryTile)
    case libraryAlbum(LibraryTile)
    case libraryTrack(TrackRow, [TrackRow], Int)
    case catalog(CatalogItem)
    case creator(DiscoverCreator)
    case source(MediaSourceKind, SourceCandidate)
}

private struct RankedSourceHit: Identifiable {
    let source: MediaSourceKind
    let item: SourceCandidate
    let score: Double
    var id: String { "\(source.rawValue):\(item.id)" }
}

@MainActor
struct SearchScreen: View {
    @ObservedObject var model: AppModel
    @ObservedObject var music: MusicController
    let onNavigate: (AppRoute) -> Void

    @FocusState private var fieldFocused: Bool
    @State private var scope: SearchScope = .all
    @State private var debounceTask: Task<Void, Never>?

    private var trimmedQuery: String { model.query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func focusFieldSoon(clearAutoFocus: Bool = false) {
        Task {
            try? await Task.sleep(nanoseconds: 90_000_000)
            fieldFocused = true
            if clearAutoFocus { model.searchAutoFocus = false }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            searchBar
            if !model.contextualQuery && trimmedQuery.isEmpty {
                PTDivider()
                emptyFindContent
            } else if model.contextualQuery {
                PTDivider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Button { Task { await model.openURI(model.query) } } label: {
                            HStack {
                                Label(isHTTPURL(model.query) ? "Identify & add link" : "Open link", systemImage: "link")
                                Spacer()
                                Image(systemName: "arrow.right")
                            }
                            .font(.callout.weight(.semibold)).foregroundStyle(PTColor.pearlInk).padding(14)
                            .background(PTColor.pearl, in: RoundedRectangle(cornerRadius: PTRadius.control))
                        }
                        .buttonStyle(.plain).accessibilityIdentifier("search.open")
                    }
                    .padding(16)
                }
                .background(PTColor.bg)
            } else {
                let local = model.catalog.search(model.query)
                scopeFilterBar(local: local)
                PTDivider()
                searchResultsBody(local: local)
            }
        }
        .background(PTColor.bg)
        .onChange(of: model.focusSearchTrigger) { _, _ in focusFieldSoon() }
        .task(id: model.searchAutoFocus) {
            guard model.searchAutoFocus else { return }
            try? await Task.sleep(nanoseconds: 90_000_000)
            fieldFocused = true
            model.searchAutoFocus = false
        }
        .onAppear { if trimmedQuery.isEmpty { focusFieldSoon(clearAutoFocus: true) } }
        .onChange(of: model.query) { _, next in
            debounceTask?.cancel()
            let cleaned = next.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleaned.isEmpty { scope = .all; return }
            guard !model.contextualQuery, cleaned.count >= 2 else { return }
            debounceTask = Task {
                try? await Task.sleep(nanoseconds: 360_000_000)
                guard !Task.isCancelled else { return }
                let latest = model.query.trimmingCharacters(in: .whitespacesAndNewlines)
                guard latest == cleaned, !model.contextualQuery else { return }
                if model.sourceSearchQuery != latest || model.catalogSearchQuery != latest { await model.searchAll(latest) }
            }
        }
        .onDisappear { debounceTask?.cancel() }
    }

    private let quickTopics = ["Music", "Tech", "Science", "Podcasts", "Gaming", "Documentary"]
    private let threePosterCols = Array(repeating: GridItem(.flexible(), spacing: 12), count: 3)

    private var emptyFindContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(quickTopics, id: \.self) { topic in
                            PTChipButton(title: topic, selected: false, identifier: "find.topic.\(topic.lowercased())") {
                                model.query = topic; Task { await model.searchAll(topic) }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }

                if !model.catalogMovies.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Trending Movies")
                        LazyVGrid(columns: threePosterCols, spacing: 16) {
                            ForEach(model.catalogMovies.prefix(12)) { findPosterTile($0) }
                        }
                    }
                    .padding(.horizontal, 16)
                }

                if !model.catalogSeries.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Popular TV Shows")
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(alignment: .top, spacing: 12) {
                                ForEach(model.catalogSeries.prefix(14)) { findPosterTile($0).frame(width: 118) }
                            }
                            .padding(.horizontal, 16)
                        }
                    }
                }
            }
            .padding(.top, 12).padding(.bottom, 120)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
        }
    }

    private func findPosterTile(_ item: CatalogItem) -> some View {
        Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: {
            VStack(alignment: .leading, spacing: 5) {
                PosterView(title: item.title, year: item.year.map(String.init), kind: item.isSeries ? .show : .movie, url: model.discoverImageURL(item.poster), cornerRadius: 10)
                Text(item.title).font(.caption.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                if let yr = item.year {
                    Text(item.rating.isEmpty ? "\(yr)" : "\(yr) · ★ \(item.rating)").font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                }
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            if !item.isSeries {
                Button("Play now", systemImage: "play.fill") {
                    Task { await model.playAnyTitle(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) }
                }
            }
            Button("Sources", systemImage: "list.bullet") {
                model.openExternalSources(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year)
            }
        }
        .accessibilityIdentifier("find.poster.\(item.imdbId)")
    }

    private var searchBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(PTColor.dim)
                TextField("Search movies, music, or links", text: $model.query)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(PTColor.ink)
                    .submitLabel(model.contextualQuery ? .go : .search).focused($fieldFocused)
                    .accessibilityIdentifier("search.field")
                    .onSubmit {
                        debounceTask?.cancel()
                        Task { if model.contextualQuery { await model.openURI(model.query) } else { await model.searchAll(model.query) } }
                    }
                if !model.query.isEmpty {
                    IconButton(title: "Clear search", icon: "xmark.circle.fill", identifier: "search.clear") {
                        debounceTask?.cancel(); model.query = ""; scope = .all
                    }
                    .foregroundStyle(PTColor.dim)
                }
                IconButton(title: "Scan QR code", icon: "qrcode.viewfinder", identifier: "search.scan") { model.showScanner = true }
                    .foregroundStyle(PTColor.dim)
            }
            .padding(.leading, 12).padding(.trailing, 2).ptFieldChrome(focused: fieldFocused)

            PTStatusDotButton(model: model)
        }
        .padding(.horizontal, 16).padding(.vertical, 8)
    }

    private func scopeFilterBar(local: LibrarySearchResults) -> some View {
        let localCount = local.albums.count + local.tracks.count + local.moviesAndSeries.count + local.clips.count
        let catalogCount = model.catalogSearchQuery == trimmedQuery ? model.catalogSearchItems.count : 0
        let videoCount = sourceItems(for: [.youtube, .rumble]).count
        let musicCount = sourceItems(for: [.soundcloud, .soulseek]).count
        let streamsCount = unifiedHitCount + (model.globalQuery == trimmedQuery ? model.globalRows.count : 0)

        return HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(SearchScope.allCases) { tab in
                        let raw: Int = {
                            switch tab {
                            case .all: return 0
                            case .moviesAndTV: return catalogCount
                            case .videos: return videoCount
                            case .music: return musicCount
                            case .library: return localCount
                            case .streams: return streamsCount
                            }
                        }()
                        PTChipButton(title: tab.label, count: raw > 0 ? raw : nil, selected: scope == tab, identifier: "search.scope.\(tab.rawValue)") { scope = tab }
                    }
                }
                .padding(.horizontal, 16)
            }
            if model.searchAnyBusy { ProgressView().controlSize(.mini).tint(PTColor.brandRing).padding(.trailing, 14) }
        }
        .padding(.bottom, 8)
    }

    private var unifiedHitCount: Int {
        guard model.unifiedSearchQuery == trimmedQuery, let res = model.unifiedSearchResult else { return 0 }
        return res.peartubeHits.count + res.candidates.count
    }

    private func sourceItems(for kinds: [MediaSourceKind]) -> [RankedSourceHit] {
        guard model.sourceSearchQuery == trimmedQuery, let resp = model.sourceSearchResponse else { return [] }
        var out: [RankedSourceHit] = []
        for kind in kinds where model.enabledSources.contains(kind) {
            for (idx, item) in resp.results(for: kind).enumerated() {
                let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: item.title, secondary: item.displayAuthor)
                let qual = SearchRanking.mediaQualityBonus(title: item.title, author: item.displayAuthor, durationSeconds: item.length, query: trimmedQuery)
                out.append(RankedSourceHit(source: kind, item: item, score: rel + qual - Double(min(idx, 12)) * 0.8))
            }
        }
        return out.sorted { $0.score > $1.score }
    }

    private var activeCreators: [DiscoverCreator] { model.searchCreatorsQuery == trimmedQuery ? model.searchCreators : [] }

    private func isCreatorFollowed(_ creator: DiscoverCreator) -> Bool {
        if creator.followed == true { return true }
        let target = creator.url.lowercased()
        return model.discoverCreators.contains { $0.url.lowercased() == target || $0.id == creator.id }
    }

    private func bestTopMatch(local: LibrarySearchResults) -> TopSearchMatch? {
        var best: (match: TopSearchMatch, score: Double)?
        func consider(_ match: TopSearchMatch, _ score: Double) {
            guard score >= 42.0, (best?.score ?? -1) < score else { return }
            best = (match, score)
        }
        if let tile = local.moviesAndSeries.first ?? local.clips.first {
            consider(.libraryVideo(tile), SearchRanking.relevanceScore(query: trimmedQuery, primary: tile.title, secondary: tile.lineText) + 18.0)
        }
        if let album = local.albums.first {
            consider(.libraryAlbum(album), SearchRanking.relevanceScore(query: trimmedQuery, primary: album.displayName, secondary: album.artist) + 16.0)
        }
        if let track = local.tracks.first {
            consider(.libraryTrack(track, local.tracks, 0), SearchRanking.relevanceScore(query: trimmedQuery, primary: track.title, secondary: track.displayArtist) + 14.0)
        }
        if model.catalogSearchQuery == trimmedQuery {
            for (idx, item) in model.catalogSearchItems.prefix(6).enumerated() {
                let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: item.title, secondary: item.subtitleText)
                if rel >= 65.0 { consider(.catalog(item), rel + SearchRanking.catalogPopularityBonus(item: item, inLibrary: item.inLibrary) - Double(idx) * 2.0) }
            }
        }
        for creator in activeCreators.prefix(5) {
            let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: creator.displayName, secondary: creator.handle)
            if rel >= 72.0 { consider(.creator(creator), rel + SearchRanking.creatorPopularityBonus(creator: creator, followed: isCreatorFollowed(creator), query: trimmedQuery)) }
        }
        for hit in sourceItems(for: [.youtube, .soundcloud, .rumble]).prefix(12) {
            consider(.source(hit.source, hit.item), hit.score + (hit.source == .youtube ? 5.0 : (hit.source == .soundcloud ? 4.0 : 2.0)))
        }
        return best?.match
    }

    private func searchResultsBody(local: LibrarySearchResults) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                switch scope {
                case .all: allResultsContent(local: local)
                case .moviesAndTV: catalogSearchSection(showAll: true, excludeImdbId: nil)
                case .videos: sourceScopeSection(title: "Videos", kinds: [.youtube, .rumble])
                case .music: sourceScopeSection(title: "Music", kinds: [.soundcloud, .soulseek])
                case .library: inYourLibrarySection(local, showEmptyMessage: true)
                case .streams: unifiedSearchSection(forceVisible: true); onOtherRelaysSection(forceVisible: true)
                }
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 120)
        }
        .scrollDismissesKeyboard(.interactively).clipped().background(PTColor.bg)
    }

    @ViewBuilder
    private func allResultsContent(local: LibrarySearchResults) -> some View {
        let top = bestTopMatch(local: local)
        let catalogItems = model.catalogSearchQuery == trimmedQuery ? model.catalogSearchItems : []
        let creators = activeCreators
        let rankedPlayables = sourceItems(for: [.youtube, .soundcloud, .rumble])
        let soulseekItems = model.sourceSearchQuery == trimmedQuery ? (model.sourceSearchResponse?.results(for: .soulseek) ?? []) : []
        let hasStreams = unifiedHitCount > 0 || (model.globalQuery == trimmedQuery && !model.globalRows.isEmpty)
        let hasAnyHit = top != nil || !local.isEmpty || !catalogItems.isEmpty || !creators.isEmpty || !rankedPlayables.isEmpty || !soulseekItems.isEmpty || hasStreams

        let orderedSections = SearchRanking.rankSections(
            libraryBest: local.isEmpty ? 0 : 90,
            catalogBest: catalogItems.first.map { SearchRanking.relevanceScore(query: trimmedQuery, primary: $0.title, secondary: $0.subtitleText) + SearchRanking.catalogPopularityBonus(item: $0, inLibrary: $0.inLibrary) } ?? 0,
            creatorsBest: creators.first.map { SearchRanking.relevanceScore(query: trimmedQuery, primary: $0.displayName, secondary: $0.handle) + SearchRanking.creatorPopularityBonus(creator: $0, followed: isCreatorFollowed($0), query: trimmedQuery) } ?? 0,
            mediaBest: rankedPlayables.first?.score ?? (soulseekItems.isEmpty ? 0 : 60),
            streamsBest: hasStreams ? 55 : 0
        )

        let excludedImdb: String? = { if case .catalog(let item) = top { return item.imdbId }; return nil }()
        let excludedCreatorId: String? = { if case .creator(let c) = top { return c.id }; return nil }()
        let excludedSourceKey: String? = { if case .source(let src, let item) = top { return "\(src.rawValue):\(item.id)" }; return nil }()

        if let top { topResultCard(top) }

        ForEach(orderedSections, id: \.self) { sec in
            switch sec {
            case .library:
                if !local.isEmpty { inYourLibrarySection(local, showEmptyMessage: false) }
            case .catalog:
                if !catalogItems.isEmpty { catalogSearchSection(showAll: false, excludeImdbId: excludedImdb) }
            case .creators:
                let remaining = creators.filter { $0.id != excludedCreatorId }
                if !remaining.isEmpty { creatorsSearchSection(remaining) }
            case .media:
                let remaining = rankedPlayables.filter { $0.id != excludedSourceKey }
                if !remaining.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("Videos & Music").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                            Spacer()
                            if remaining.count > 10 { Button("See all") { scope = .videos }.buttonStyle(PTQuietButtonStyle(compact: true)) }
                        }
                        ForEach(remaining.prefix(10)) { sourceCard(source: $0.source, item: $0.item) }
                    }
                }
                if !soulseekItems.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("Soulseek Albums").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                            Spacer()
                            Button("See all") { scope = .music }.buttonStyle(PTQuietButtonStyle(compact: true))
                        }
                        ForEach(SoulseekAlbumGroup.group(soulseekItems).prefix(4)) { soulseekGroupCard($0) }
                    }
                }
            case .streams:
                if unifiedHitCount > 0 { unifiedSearchSection(forceVisible: false) }
                if model.globalQuery == trimmedQuery && !model.globalRows.isEmpty { onOtherRelaysSection(forceVisible: false) }
            }
        }

        if !hasAnyHit {
            if model.searchAnyBusy || trimmedQuery.count < 2 {
                HStack(spacing: 10) {
                    if model.searchAnyBusy { ProgressView().tint(PTColor.brand) }
                    Text(trimmedQuery.count < 2 ? "Type at least 2 characters to search." : "Finding best matches for \"\(trimmedQuery)\"…")
                        .font(.subheadline).foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 24)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No matches for \"\(trimmedQuery)\"").font(.headline).foregroundStyle(PTColor.ink)
                    Text("Try a different title, artist, or paste a direct link.").font(.subheadline).foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 16)
            }
        }

        quietSourceNoticesFooter
    }

    // MARK: - Top Result Hero Card

    private func topResultShell<Thumb: View, Actions: View>(
        badge: String, badgeTint: Color, verified: Bool = false, title: String, titleLines: Int = 2, subtitle: String,
        @ViewBuilder thumb: () -> Thumb, @ViewBuilder actions: () -> Actions
    ) -> some View {
        HStack(spacing: 14) {
            thumb()
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 6) {
                    ptBadgePill(badge, tint: badgeTint)
                    if verified { Image(systemName: "checkmark.seal.fill").font(.caption).foregroundStyle(PTColor.ok) }
                }
                Text(title).font(.headline.weight(.bold)).foregroundStyle(PTColor.ink).lineLimit(titleLines)
                if !subtitle.isEmpty { Text(subtitle).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1) }
                HStack(spacing: 8) { actions() }.padding(.top, 2)
            }
            Spacer(minLength: 0)
        }
        .padding(14).ptCard()
    }

    @ViewBuilder
    private func topResultCard(_ match: TopSearchMatch) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("TOP RESULT").font(.caption2.weight(.bold)).tracking(1.0).foregroundStyle(PTColor.brandRing)

            switch match {
            case .libraryVideo(let tile):
                let entry = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
                topResultShell(badge: "In your library", badgeTint: PTColor.ok, title: tile.title, subtitle: tile.lineText) {
                    PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb), cornerRadius: 8).frame(width: 64)
                } actions: {
                    if let entry, !entry.locked {
                        Button { model.play(entry) } label: { Label("Play", systemImage: "play.fill") }.buttonStyle(PTPrimaryButtonStyle(compact: true))
                    }
                    Button("Details") { onNavigate(.title(tile.key)) }.buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                }

            case .libraryAlbum(let album):
                topResultShell(badge: "Album · In your library", badgeTint: PTColor.ok, title: album.displayName, subtitle: album.artist.isEmpty ? album.lineText : "\(album.artist) · \(album.lineText)") {
                    SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 10).frame(width: 68, height: 68)
                } actions: {
                    Button { onNavigate(.album(album.key)) } label: { Label("Open Album", systemImage: "play.fill") }.buttonStyle(PTPrimaryButtonStyle(compact: true))
                }

            case .libraryTrack(let row, let list, let idx):
                topResultShell(badge: "Track · In your library", badgeTint: PTColor.ok, title: row.title, subtitle: "\(row.displayArtist) · \(row.albumTitle)") {
                    SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 10).frame(width: 64, height: 64)
                } actions: {
                    Button { music.playTrackList(list, startIndex: idx, sourceLabel: "Search · \(model.query)") } label: { Label("Play", systemImage: "play.fill") }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                }

            case .catalog(let item):
                topResultShell(badge: item.isSeries ? "Series" : "Movie", badgeTint: PTColor.brandRing, title: item.title, subtitle: item.subtitleText) {
                    PosterView(title: item.title, year: item.year.map(String.init), kind: item.isSeries ? .show : .movie, url: model.discoverImageURL(item.poster), cornerRadius: 8).frame(width: 68)
                } actions: {
                    if item.isSeries {
                        Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: { Label("Episodes", systemImage: "tv") }.buttonStyle(PTPrimaryButtonStyle(compact: true))
                    } else {
                        Button { Task { await model.playAnyTitle(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) } } label: { Label("Play", systemImage: "play.fill") }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(model.externalPlayBusy)
                        Button("Sources") { model.openExternalSources(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) }
                            .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                    }
                }
                .onTapGesture { onNavigate(.catalogTitle(item.imdbId, item.type)) }

            case .creator(let creator):
                let followed = isCreatorFollowed(creator)
                let subLine = [creator.handle.isEmpty ? nil : creator.handle, creator.subscriberText.isEmpty ? nil : creator.subscriberText].compactMap { $0 }.joined(separator: " · ")
                topResultShell(badge: creator.sourceBadge, badgeTint: PTColor.brandRing, verified: creator.verified, title: creator.displayName, titleLines: 1, subtitle: subLine) {
                    creatorAvatar(creator, size: 62)
                } actions: {
                    Button("Browse") { onNavigate(.creatorChannel(url: creator.url, source: creator.source, name: creator.displayName, creatorId: creator.id)) }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    Button(followed ? "Following" : "Follow") {
                        Task { if followed { await model.unfollowDiscoverCreator(id: creator.id) } else { _ = await model.followDiscoverCreator(url: creator.url, name: creator.displayName) } }
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                }
                .onTapGesture { onNavigate(.creatorChannel(url: creator.url, source: creator.source, name: creator.displayName, creatorId: creator.id)) }

            case .source(let source, let item):
                let audioOnly = source == .soundcloud
                let saveState = model.saveStates[source == .rumble ? "\(item.id):video" : item.id] ?? .idle
                topResultShell(badge: source.label, badgeTint: sourceTint(source), title: item.title, subtitle: mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: "")) {
                    sourceThumb(item.thumbnail, width: 96, height: 64)
                } actions: {
                    Button { Task { await model.playSourceCandidate(item, source: source, audioOnly: audioOnly) } } label: { Label("Play", systemImage: "play.fill") }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(model.externalPlayBusy)
                    Button {
                        Task {
                            switch source {
                            case .youtube: await model.mirrorYouTubeTrack(item)
                            case .soundcloud: await model.mirrorSoundCloudTrack(item)
                            case .rumble: await model.mirrorRumbleItem(item, audio: false)
                            case .soulseek: break
                            }
                        }
                    } label: { ptInlineSaveLabel("Save", state: saveState) }
                        .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface)).disabled(saveState == .saving)
                }
            }
        }
        .accessibilityIdentifier("search.topResult")
    }

    private func creatorsSearchSection(_ creators: [DiscoverCreator]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Creators & Channels").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(creators.prefix(8)) { creator in
                        let followed = isCreatorFollowed(creator)
                        VStack(alignment: .leading, spacing: 8) {
                            Button { onNavigate(.creatorChannel(url: creator.url, source: creator.source, name: creator.displayName, creatorId: creator.id)) } label: {
                                HStack(spacing: 10) {
                                    creatorAvatar(creator, size: 42)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 4) {
                                            Text(creator.displayName).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                            if creator.verified { Image(systemName: "checkmark.seal.fill").font(.caption2).foregroundStyle(PTColor.ok) }
                                        }
                                        Text(creator.subscriberText.isEmpty ? creator.sourceBadge : "\(creator.sourceBadge) · \(creator.subscriberText)").font(.caption2).foregroundStyle(PTColor.dim).lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button(followed ? "Following" : "Follow") {
                                Task { if followed { await model.unfollowDiscoverCreator(id: creator.id) } else { _ = await model.followDiscoverCreator(url: creator.url, name: creator.displayName) } }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                        }
                        .padding(12).frame(width: 210, alignment: .leading).ptCard()
                    }
                }
            }
        }
    }

    private func creatorAvatar(_ creator: DiscoverCreator, size: CGFloat) -> some View {
        let fallback = ZStack { PTColor.surface; Text(String(creator.displayName.prefix(1)).uppercased()).font(.headline.weight(.bold)).foregroundStyle(PTColor.brandRing) }
        return Group {
            if let url = model.discoverImageURL(creator.avatar) {
                AsyncImage(url: url) { phase in if case .success(let img) = phase { img.resizable().scaledToFill() } else { fallback } }
            } else { fallback }
        }
        .frame(width: size, height: size).clipShape(Circle())
    }

    private func sourceTint(_ source: MediaSourceKind) -> Color {
        switch source {
        case .youtube: return PTColor.sourceYoutube
        case .soundcloud: return PTColor.sourceSoundCloud
        case .rumble: return PTColor.sourceRumble
        case .soulseek: return PTColor.brandRing
        }
    }

    @ViewBuilder
    private var quietSourceNoticesFooter: some View {
        if model.sourceSearchQuery == trimmedQuery, let resp = model.sourceSearchResponse, !resp.errors.isEmpty {
            let needsSoulseekSetup = resp.errors[MediaSourceKind.soulseek.rawValue]?.localizedCaseInsensitiveContains("config") == true
            let otherCount = resp.errors.filter { $0.key != MediaSourceKind.soulseek.rawValue }.count
            HStack(spacing: 10) {
                Image(systemName: "info.circle").font(.caption).foregroundStyle(PTColor.dim)
                Text(needsSoulseekSetup && otherCount == 0 ? "Soulseek is not set up on this device." : "\(plural(resp.errors.count, "source", "sources")) could not be reached.")
                    .font(.caption).foregroundStyle(PTColor.dim)
                Spacer()
                if needsSoulseekSetup { Button("Settings") { model.showSettings = true }.font(.caption.weight(.semibold)).foregroundStyle(PTColor.brandRing) }
            }
            .padding(.top, 4)
        }
    }

    @ViewBuilder
    private func sourceScopeSection(title: String, kinds: [MediaSourceKind]) -> some View {
        let items = sourceItems(for: kinds)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                ForEach(kinds) { src in
                    let n = model.sourceSearchQuery == trimmedQuery ? (model.sourceSearchResponse?.results(for: src).count ?? 0) : 0
                    PTChipButton(title: src.label, count: n > 0 ? n : nil, selected: model.enabledSources.contains(src), identifier: "search.source.\(src.rawValue)") {
                        model.toggleSource(src)
                        if model.enabledSources.contains(src), trimmedQuery.count >= 2 { Task { await model.searchSources(trimmedQuery) } }
                    }
                }
                Spacer()
            }

            if kinds.contains(.soulseek), model.sourceSearchQuery == trimmedQuery, let slsk = model.sourceSearchResponse?.results(for: .soulseek), !slsk.isEmpty {
                ForEach(SoulseekAlbumGroup.group(slsk).prefix(20)) { soulseekGroupCard($0) }
            }

            let nonSoulseek = items.filter { $0.source != .soulseek }
            if !nonSoulseek.isEmpty {
                ForEach(nonSoulseek.prefix(30)) { sourceCard(source: $0.source, item: $0.item) }
            } else if model.sourceSearchBusy {
                PTInlineLoadingRow(text: "Searching \(title.lowercased())…").padding(.vertical, 12)
            } else if items.isEmpty {
                Text("No \(title.lowercased()) matched \"\(trimmedQuery)\".").font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 8)
            }
            quietSourceNoticesFooter
        }
    }

    @ViewBuilder
    private func sourceCard(source: MediaSourceKind, item: SourceCandidate) -> some View {
        switch source {
        case .youtube: youtubeCard(item)
        case .soundcloud: soundcloudCard(item)
        case .rumble: rumbleCard(item)
        case .soulseek: EmptyView()
        }
    }

    // MARK: - In your library

    @ViewBuilder
    private func inYourLibrarySection(_ results: LibrarySearchResults, showEmptyMessage: Bool) -> some View {
        if !results.isEmpty || showEmptyMessage {
            VStack(alignment: .leading, spacing: 14) {
                PTSectionHeader(title: "In your library")
                if results.isEmpty {
                    Text("Nothing in your library matches \"\(trimmedQuery)\".").font(.subheadline).foregroundStyle(PTColor.dim)
                } else {
                    if !results.albums.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Albums").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.albums) { album in
                                Button { onNavigate(.album(album.key)) } label: {
                                    HStack(spacing: 12) {
                                        SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 8).frame(width: 46, height: 46)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(album.displayName).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                            Text("\(album.artist.isEmpty ? "Unknown artist" : album.artist) · \(album.lineText)").font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                                        }
                                        Spacer()
                                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(PTColor.dim)
                                    }
                                    .padding(.vertical, 8)
                                }
                                .buttonStyle(.plain)
                                PTDivider()
                            }
                        }
                    }

                    if !results.tracks.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Tracks").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(Array(results.tracks.prefix(20).enumerated()), id: \.element.id) { idx, row in
                                let isCurrent = music.isCurrentTrack(row.entry.key)
                                HStack(spacing: 12) {
                                    Button {
                                        if isCurrent { music.togglePlayPause() } else { music.playTrackList(results.tracks, startIndex: idx, sourceLabel: "Search · \(model.query)") }
                                    } label: {
                                        HStack(spacing: 12) {
                                            SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 6).frame(width: 40, height: 40)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(row.title).font(.subheadline.weight(isCurrent ? .semibold : .regular)).foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink).lineLimit(1)
                                                Text("\(row.displayArtist) · \(row.albumTitle)").font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                                            }
                                            Spacer()
                                            if isCurrent { Image(systemName: music.isPlaying ? "waveform" : "pause.fill").font(.caption).foregroundStyle(PTColor.brand) }
                                        }
                                        .padding(.vertical, 8)
                                    }
                                    .buttonStyle(.plain)
                                    Menu {
                                        Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: row.albumTitle) }
                                        Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: row.albumTitle) }
                                        Button("Open album", systemImage: "square.stack") { onNavigate(.album(row.albumKey)) }
                                    } label: { Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 34, height: 40) }
                                }
                                PTDivider()
                            }
                        }
                    }

                    if !results.moviesAndSeries.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Movies and series").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.moviesAndSeries) { searchVideoRow($0); PTDivider() }
                        }
                    }
                    if !results.clips.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Clips").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.clips) { searchVideoRow($0); PTDivider() }
                        }
                    }
                }
            }
        }
    }

    private func searchVideoRow(_ tile: LibraryTile) -> some View {
        let entry = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
        return HStack(spacing: 12) {
            Button { onNavigate(.title(tile.key)) } label: {
                HStack(spacing: 12) {
                    if tile.kind == .clip {
                        WideArtView(title: tile.title, kind: tile.kind, backdropURL: nil, posterURL: nil, cornerRadius: 6).frame(width: 64)
                    } else {
                        PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb), cornerRadius: 6).frame(width: 38)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(tile.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                        Text("\(tile.lineText) · \(tile.stateLabel)").font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                    }
                    Spacer()
                }
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)

            if let entry, !entry.locked {
                if tile.kind == .movie || tile.kind == .show {
                    Button("Sources") { model.openSourcesForEntry(entry, tile: tile) }.buttonStyle(PTQuietButtonStyle(compact: true)).accessibilityIdentifier("library.sources.\(entry.key)")
                }
                Button("Play") { model.play(entry) }.buttonStyle(PTPrimaryButtonStyle(compact: true)).accessibilityIdentifier("library.entry.\(entry.key)")
            }
        }
    }

    // MARK: - Movies & TV Catalog Search

    @ViewBuilder
    private func catalogSearchSection(showAll: Bool, excludeImdbId: String?) -> some View {
        let filtered = model.catalogSearchQuery == trimmedQuery ? model.catalogSearchItems.filter { $0.imdbId != excludeImdbId } : []
        let shown = showAll ? filtered : Array(filtered.prefix(4))

        if !shown.isEmpty || showAll {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Movies & TV").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer()
                    if !showAll && filtered.count > 4 { Button("See all") { scope = .moviesAndTV }.buttonStyle(PTQuietButtonStyle(compact: true)) }
                }
                if !shown.isEmpty {
                    VStack(spacing: 0) { ForEach(shown) { catalogSearchRow($0); PTDivider() } }
                } else if model.catalogSearchBusy {
                    PTInlineLoadingRow(text: "Searching movies & series…").padding(.vertical, 8)
                } else {
                    Text("No movies or series matched \"\(trimmedQuery)\".").font(.subheadline).foregroundStyle(PTColor.dim)
                }
            }
        }
    }

    @ViewBuilder
    private func catalogItemActions(_ item: CatalogItem) -> some View {
        if item.isSeries {
            Button("Browse episodes", systemImage: "tv") { onNavigate(.catalogTitle(item.imdbId, item.type)) }
            Button("Play from S01E01", systemImage: "play.fill") {
                Task { await model.startCatalogSeriesQueue(imdbId: item.imdbId, title: item.title, year: item.year, shuffle: false) }
            }
        } else {
            Button("Play now", systemImage: "play.fill") {
                Task { await model.playAnyTitle(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year) }
            }
        }
        Button("Choose source", systemImage: "list.bullet") {
            model.openExternalSources(id: item.id, imdbId: item.imdbId, type: item.type, title: item.title, year: item.year)
        }
    }

    private func catalogSearchRow(_ item: CatalogItem) -> some View {
        HStack(spacing: 12) {
            Button { onNavigate(.catalogTitle(item.imdbId, item.type)) } label: {
                HStack(spacing: 12) {
                    PosterView(title: item.title, year: item.year.map(String.init), kind: item.isSeries ? .show : .movie, url: model.discoverImageURL(item.poster), cornerRadius: 6).frame(width: 40)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                            if item.inLibrary { Image(systemName: "checkmark.circle.fill").font(.caption).foregroundStyle(PTColor.ok) }
                        }
                        let kindText = item.isSeries ? "Series" : "Movie"
                        Text(item.subtitleText.isEmpty ? kindText : "\(kindText) · \(item.subtitleText)").font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)

            Menu { catalogItemActions(item) } label: {
                Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 34, height: 40)
            }
            .accessibilityLabel("Options for \(item.title)")
            .accessibilityIdentifier(item.isSeries ? "search.catalog.episodes.\(item.imdbId)" : "search.catalog.play.\(item.imdbId)")
        }
        .contextMenu { catalogItemActions(item) }
    }

    // MARK: - Unified Streams & Magnets

    private func unifiedHitRow(badge: String, tint: Color, tagDetail: String? = nil, title: String, meta: String?, disabled: Bool = false, identifier: String, action: @escaping () -> Void) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                    ptBadgePill(badge, tint: tint)
                    if let tagDetail { Text(tagDetail).font(.caption2.weight(.medium)).foregroundStyle(PTColor.dim) }
                }
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                if let meta, !meta.isEmpty { Text(meta).font(.caption).foregroundStyle(PTColor.dim) }
            }
            Spacer(minLength: 8)
            Button("Play", action: action).buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(disabled).accessibilityIdentifier(identifier)
        }
        .padding(12).ptCard()
    }

    @ViewBuilder
    private func unifiedSearchSection(forceVisible: Bool) -> some View {
        let typed = trimmedQuery
        let asked = model.unifiedSearchQuery == typed
        let hasUnifiedHits = asked && model.unifiedSearchResult.map { !$0.peartubeHits.isEmpty || !$0.candidates.isEmpty } ?? false

        if forceVisible || hasUnifiedHits {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Streams & Magnets").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer()
                    if typed.count >= 2 && !model.unifiedSearchBusy {
                        Button("Refresh") { Task { await model.searchUnifiedStreams(typed) } }.buttonStyle(PTQuietButtonStyle(compact: true)).accessibilityIdentifier("search.askUnified")
                    }
                }

                if model.unifiedSearchBusy && model.unifiedSearchResult == nil {
                    PTInlineLoadingRow(text: "Searching streams & magnets…").padding(.vertical, 6)
                } else if let err = model.unifiedSearchError, !err.isEmpty {
                    Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                } else if let res = model.unifiedSearchResult, asked {
                    if res.peartubeHits.isEmpty && res.candidates.isEmpty {
                        Text("No PearTube streams or magnet links matched \"\(typed)\".").font(.subheadline).foregroundStyle(PTColor.dim)
                    } else {
                        ForEach(res.peartubeHits.prefix(8)) { hit in
                            if let entry = hit.entry {
                                unifiedHitRow(badge: "PearTube", tint: PTColor.ok, tagDetail: whereLabel(for: entry), title: entry.title, meta: entry.size > 0 ? bytes(entry.size) : nil, identifier: "search.unified.peartube.play.\(entry.key)") { model.play(entry) }
                            } else if let gHit = hit.globalHit {
                                unifiedHitRow(badge: "PearTube P2P", tint: PTColor.brandRing, title: gHit.title, meta: "\(bytes(gHit.size)) · \(plural(max(1, gHit.relays), "relay", "relays"))", disabled: gHit.magnetUrl.isEmpty, identifier: "search.unified.global.play.\(gHit.id)") { Task { await model.openURI(gHit.magnetUrl) } }
                            }
                        }
                        ForEach(res.candidates.prefix(15)) { candidate in
                            let meta = ExternalSourcesRequest(mediaId: res.id.isEmpty ? nil : res.id, imdbId: res.imdbId.isEmpty ? nil : res.imdbId, type: res.type.isEmpty ? "movie" : res.type, title: candidate.title, year: nil, season: res.season, episode: res.episode, query: typed)
                            ExternalCandidateCardView(candidate: candidate, homeRelayConfigured: res.homeRelayConfigured, meta: meta, model: model, identifierPrefix: "search.unified.candidate")
                        }
                    }
                }
            }
        }
    }

    // MARK: - Source Cards

    private func soulseekGroupCard(_ group: SoulseekAlbumGroup) -> some View {
        let stateKey = "slsk:\(group.id)"
        let state = model.saveStates[stateKey] ?? .idle
        let meta = ([group.peer, plural(group.files.count, "track", "tracks"), group.qualityLabel.isEmpty ? nil : group.qualityLabel, group.totalSize > 0 ? bytes(group.totalSize) : nil] as [String?]).compactMap { $0 }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(group.folderName).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                    Text(meta).font(.caption).foregroundStyle(PTColor.dim).lineLimit(2)
                }
                Spacer(minLength: 8)
                Text(group.slots && group.queue == 0 ? "Ready" : (group.queue > 0 ? "Queue \(group.queue)" : "Peer"))
                    .font(.caption2.weight(.semibold)).foregroundStyle(group.slots && group.queue == 0 ? PTColor.ok : PTColor.dim)
                    .padding(.horizontal, 8).padding(.vertical, 3).background(PTColor.surface, in: Capsule())
            }

            HStack(spacing: 8) {
                Button {
                    let payloads: [[String: Any]] = group.files.compactMap { f in
                        guard let name = f.filename else { return nil }
                        var d: [String: Any] = ["filename": name]
                        if let sz = f.size, sz > 0 { d["size"] = Int64(sz) }
                        return d
                    }
                    Task { await model.mirrorSoulseekAlbum(stateKey: stateKey, peer: group.peer, files: payloads, title: group.folderName) }
                } label: { ptInlineSaveLabel("Save album", state: state) }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(state == .saving)
                    .accessibilityIdentifier("source.soulseek.save.\(group.peer)")

                Button("Browse shelf") { onNavigate(.shelf(group.peer)) }
                    .buttonStyle(PTQuietButtonStyle(compact: true, fill: PTColor.surface))
                    .accessibilityIdentifier("source.soulseek.browse.\(group.peer)")
                Spacer()
            }
            inlineErrorView(state)
        }
        .padding(12).ptCard()
    }

    private func mediaSourceCard<MenuContent: View>(
        _ item: SourceCandidate, source: MediaSourceKind, label: String, audioOnly: Bool,
        playId: String, saveId: String, state: InlineSaveState,
        @ViewBuilder menuItems: () -> MenuContent, @ViewBuilder errorLines: () -> some View
    ) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Button { Task { await model.playSourceCandidate(item, source: source, audioOnly: audioOnly) } } label: {
                    HStack(spacing: 12) {
                        sourceThumb(item.thumbnail)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2).multilineTextAlignment(.leading)
                            Text(mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: label)).font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 6).contentShape(Rectangle())
                }
                .buttonStyle(.plain).disabled(model.externalPlayBusy).accessibilityIdentifier(playId)

                Menu {
                    Button("Play now", systemImage: "play.fill") { Task { await model.playSourceCandidate(item, source: source, audioOnly: audioOnly) } }
                    menuItems()
                } label: {
                    Group {
                        if state == .saving { ProgressView().controlSize(.mini).tint(PTColor.brandHover) }
                        else if case .saved = state { Image(systemName: "checkmark.circle.fill").foregroundStyle(PTColor.ok) }
                        else { Image(systemName: "ellipsis").foregroundStyle(PTColor.dim) }
                    }
                    .frame(width: 34, height: 40)
                }
                .accessibilityLabel("Options for \(item.title)").accessibilityIdentifier(saveId)
            }
            errorLines()
            PTDivider()
        }
    }

    private func youtubeCard(_ item: SourceCandidate) -> some View {
        let state = model.saveStates[item.id] ?? .idle
        return mediaSourceCard(item, source: .youtube, label: "YouTube", audioOnly: false, playId: "source.youtube.play.\(item.videoId ?? item.id)", saveId: "source.youtube.save.\(item.videoId ?? item.id)", state: state, menuItems: {
            Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") { Task { await model.mirrorYouTubeTrack(item) } }.disabled(state == .saving)
        }, errorLines: { inlineErrorView(state) })
    }

    private func soundcloudCard(_ item: SourceCandidate) -> some View {
        let state = model.saveStates[item.id] ?? .idle
        return mediaSourceCard(item, source: .soundcloud, label: "SoundCloud", audioOnly: true, playId: "source.soundcloud.play.\(item.trackId ?? item.id)", saveId: "source.soundcloud.save.\(item.trackId ?? item.id)", state: state, menuItems: {
            Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") { Task { await model.mirrorSoundCloudTrack(item) } }.disabled(state == .saving)
        }, errorLines: { inlineErrorView(state) })
    }

    private func rumbleCard(_ item: SourceCandidate) -> some View {
        let videoState = model.saveStates["\(item.id):video"] ?? .idle
        let audioState = model.saveStates["\(item.id):audio"] ?? .idle
        return mediaSourceCard(item, source: .rumble, label: "Rumble", audioOnly: false, playId: "source.rumble.play.\(item.rumbleId ?? item.id)", saveId: "source.rumble.saveVideo.\(item.rumbleId ?? item.id)", state: videoState != .idle ? videoState : audioState, menuItems: {
            Button("Save video", systemImage: "film") { Task { await model.mirrorRumbleItem(item, audio: false) } }.disabled(videoState == .saving)
            Button("Save audio", systemImage: "music.note") { Task { await model.mirrorRumbleItem(item, audio: true) } }.disabled(audioState == .saving)
        }, errorLines: { inlineErrorView(videoState); inlineErrorView(audioState) })
    }

    @ViewBuilder
    private func sourceThumb(_ raw: String?, width: CGFloat = 56, height: CGFloat = 42) -> some View {
        let resolvedURL: URL? = raw.flatMap { !$0.isEmpty ? ($0.hasPrefix("/") ? model.apiBaseURL?.appendingPathComponent(String($0.dropFirst())) : URL(string: $0)) : nil }
        if let resolvedURL {
            AsyncImage(url: resolvedURL) { phase in
                if case .success(let img) = phase { img.resizable().scaledToFill() } else { PTColor.raised }
            }
            .frame(width: width, height: height).clipShape(RoundedRectangle(cornerRadius: 6))
        } else {
            RoundedRectangle(cornerRadius: 6).fill(PTColor.raised).frame(width: width, height: height)
                .overlay(Image(systemName: "play.rectangle").font(.caption).foregroundStyle(PTColor.dim))
        }
    }

    private func mediaMetaLine(author: String, duration: Double?, extra: String) -> String {
        [author.isEmpty ? nil : author, duration.flatMap { $0 > 0 ? clock($0 * 1000) : nil }, extra.isEmpty ? nil : extra].compactMap { $0 }.joined(separator: " · ")
    }

    @ViewBuilder
    private func inlineErrorView(_ state: InlineSaveState) -> some View {
        if case .failed(let message) = state { Text(message).font(.caption).foregroundStyle(PTColor.bad) }
    }

    // MARK: - On other relays

    @ViewBuilder
    private func onOtherRelaysSection(forceVisible: Bool) -> some View {
        let typed = trimmedQuery
        let asked = model.globalQuery == typed
        if forceVisible || (asked && !model.globalRows.isEmpty) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("On other relays").font(.title3.weight(.bold)).foregroundStyle(PTColor.ink)
                    Spacer()
                    if typed.count >= 2 && (!asked || !model.globalBusy) {
                        Button(asked ? "Ask again" : "Ask other relays") { Task { await model.searchGlobal(typed) } }
                            .buttonStyle(PTQuietButtonStyle(compact: true)).accessibilityIdentifier("search.askRelays")
                    }
                }
                if let err = model.globalError {
                    Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                } else if asked && model.globalRows.isEmpty {
                    HStack(spacing: 8) {
                        if model.globalBusy { ProgressView().tint(PTColor.brand) }
                        Text(model.globalBusy ? "Asking relays…" : "No relay has it yet.").font(.subheadline).foregroundStyle(PTColor.dim)
                    }
                } else if asked {
                    VStack(spacing: 0) {
                        ForEach(model.globalRows, id: \.selfKey) { row in
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(row.string("title")).font(.subheadline.weight(.medium)).foregroundStyle(PTColor.ink).lineLimit(2)
                                    Text("\(bytes(row.number("size"))) · \(plural(Int(row.number("relays")), "relay", "relays"))").font(.caption).foregroundStyle(PTColor.dim)
                                }
                                Spacer()
                                Button("Play") { Task { await model.openURI(row.string("magnetUrl")) } }
                                    .buttonStyle(PTPrimaryButtonStyle(compact: true)).accessibilityIdentifier("global.play.\(row.selfKey)")
                            }
                            .padding(.vertical, 10)
                            PTDivider()
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Soulseek Shelf Browser

@MainActor
struct ShelfScreen: View {
    let peer: String
    @ObservedObject var model: AppModel
    @State private var shelf: SoulseekShelf?
    @State private var loading = true
    @State private var error: String?
    @State private var filterText = ""
    @State private var expandedFolders: Set<String> = []

    private var filteredFolders: [SoulseekFolder] {
        guard let shelf else { return [] }
        let q = filterText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else { return shelf.folders }
        return shelf.folders.filter { $0.name.localizedCaseInsensitiveContains(q) || $0.path.localizedCaseInsensitiveContains(q) || $0.files.contains { $0.leafName.localizedCaseInsensitiveContains(q) } }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(peer).font(.title2.weight(.bold)).foregroundStyle(PTColor.ink)
                    Text(shelf.map { "\(plural($0.folders.count, "album", "albums")) · \(plural($0.tracks, "track", "tracks")) · \(bytes($0.size))" } ?? "Soulseek peer shelf")
                        .font(.subheadline).foregroundStyle(PTColor.dim)
                }

                if shelf != nil {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(PTColor.dim)
                        TextField("Filter shelf…", text: $filterText).textInputAutocapitalization(.never).autocorrectionDisabled().foregroundStyle(PTColor.ink).accessibilityIdentifier("shelf.filter")
                    }
                    .padding(.horizontal, 12).padding(.vertical, 10).ptFieldChrome()
                }

                if loading {
                    PTInlineLoadingRow(text: "Browsing \(peer)'s shelf…").padding(.vertical, 24)
                } else if let error {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(error).font(.subheadline).foregroundStyle(PTColor.bad)
                        Button("Try again") { Task { await load(refresh: true) } }.buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(.vertical, 12)
                } else if filteredFolders.isEmpty {
                    Text(filterText.isEmpty ? "\(peer) has no shared audio files right now." : "No folders match \"\(filterText)\".").font(.subheadline).foregroundStyle(PTColor.dim).padding(.vertical, 16)
                } else {
                    ForEach(filteredFolders) { shelfFolderCard($0) }
                }
            }
            .padding(.horizontal, 16).padding(.top, 12).padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle("Shelf").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { Task { await load(refresh: true) } } label: { Image(systemName: "arrow.clockwise") }.disabled(loading).accessibilityIdentifier("shelf.refresh")
            }
        }
        .task(id: peer) { await load(refresh: false) }
    }

    private func shelfFolderCard(_ folder: SoulseekFolder) -> some View {
        let stateKey = "shelf:\(peer)|\(folder.id)"
        let state = model.saveStates[stateKey] ?? .idle
        let expanded = expandedFolders.contains(folder.id)
        let meta = ([plural(folder.files.count, "track", "tracks"), folder.qualityLabel.isEmpty ? nil : folder.qualityLabel, folder.totalSize > 0 ? bytes(folder.totalSize) : nil] as [String?]).compactMap { $0 }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    if expanded { expandedFolders.remove(folder.id) } else { expandedFolders.insert(folder.id) }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(folder.name).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).multilineTextAlignment(.leading)
                        Text(meta).font(.caption).foregroundStyle(PTColor.dim)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                Button {
                    let payloads: [[String: Any]] = folder.files.map { f in
                        var d: [String: Any] = ["filename": f.filename]; if f.size > 0 { d["size"] = Int64(f.size) }; return d
                    }
                    Task { await model.mirrorSoulseekAlbum(stateKey: stateKey, peer: peer, files: payloads, title: folder.name) }
                } label: { ptInlineSaveLabel("Save album", state: state) }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true)).disabled(state == .saving)
                    .accessibilityIdentifier("shelf.save.\(folder.name)")
            }

            if case .failed(let message) = state { Text(message).font(.caption).foregroundStyle(PTColor.bad) }

            if expanded {
                PTDivider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(folder.files) { file in
                        HStack(spacing: 8) {
                            Text(file.leafName).font(.caption).foregroundStyle(PTColor.ink).lineLimit(1)
                            Spacer()
                            if file.size > 0 { Text(bytes(file.size)).font(.caption2.monospacedDigit()).foregroundStyle(PTColor.dim) }
                        }
                    }
                }
            }
        }
        .padding(12).ptCard()
    }

    private func load(refresh: Bool) async {
        loading = true; error = nil
        do { shelf = try await model.browseSoulseekShelf(peer: peer, refresh: refresh) } catch { self.error = error.localizedDescription }
        loading = false
    }
}

// MARK: - Add to Library Sheet

@MainActor
struct AddToLibrarySheet: View {
    @ObservedObject var model: AppModel
    @Environment(\.dismiss) private var dismiss

    @State private var link = ""
    @State private var editTitle = ""
    @State private var editArtist = ""
    @State private var audioOnly = false
    @State private var saving = false

    private var extractedInput: String? { extractSharedURL(from: link) }
    private var looksLikeWebURL: Bool { extractedInput.map(isHTTPURL) ?? false }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("SoundCloud, YouTube, Rumble, peartube://… or 64-hex key", text: $link, axis: .vertical)
                        .lineLimit(1...4).textInputAutocapitalization(.never).autocorrectionDisabled()
                        .padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg)
                        .accessibilityIdentifier("add.linkField")

                    HStack(spacing: 12) {
                        if looksLikeWebURL {
                            Button { guard let target = extractedInput else { return }; Task { await model.identifyURL(target) } } label: {
                                if model.identifyBusy { HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Identifying…") } } else { Text("Identify link") }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true)).disabled(model.identifyBusy).accessibilityIdentifier("add.identify")
                        } else {
                            Button("Open link") { Task { await model.openURI(extractedInput ?? link) } }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .disabled(link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy)
                                .accessibilityIdentifier("add.open")
                        }
                        Spacer()
                        Button { dismiss(); model.showScanner = true } label: { Label("Scan QR", systemImage: "qrcode.viewfinder") }
                            .accessibilityIdentifier("add.scan")
                    }
                } header: { Text("Paste a link or channel key") } footer: {
                    Text("Share links from SoundCloud, YouTube, Rumble, or direct media files to save them directly on this device.")
                }

                if looksLikeWebURL {
                    Section("Preview") {
                        if model.identifyBusy {
                            PTInlineLoadingRow(text: "Reading link details…").padding(.vertical, 4)
                        } else if let err = model.identifyError {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                                Button("Retry") { if let target = extractedInput { Task { await model.identifyURL(target) } } }
                                    .buttonStyle(PTQuietButtonStyle(compact: true))
                            }
                        } else if let preview = model.identifyResult {
                            HStack(spacing: 8) {
                                ptBadgePill(preview.siteBadge, tint: PTColor.brandRing)
                                if let dur = preview.duration, dur > 0 { Text(clock(dur * 1000)).font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim) }
                                if let sz = preview.size, sz > 0 { Text(bytes(sz)).font(.caption.monospacedDigit()).foregroundStyle(PTColor.dim) }
                                Spacer()
                            }
                            TextField("Title", text: $editTitle).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg).accessibilityIdentifier("add.preview.title")
                            TextField("Artist (optional)", text: $editArtist).padding(.horizontal, 10).padding(.vertical, 8).ptFieldChrome(fill: PTColor.bg).accessibilityIdentifier("add.preview.artist")
                            Toggle("Audio only", isOn: $audioOnly).accessibilityIdentifier("add.preview.audioOnly")

                            Button {
                                guard let target = extractedInput else { return }
                                saving = true
                                Task {
                                    let ok = await model.acquireURL(url: target, id: preview.match?.id ?? preview.id, title: editTitle.isEmpty ? preview.title : editTitle, page: preview.isPage, audioOnly: audioOnly, artist: editArtist)
                                    saving = false
                                    if ok { link = ""; editTitle = ""; editArtist = ""; model.resetIdentify() }
                                }
                            } label: {
                                HStack { Spacer(); if saving { ProgressView().controlSize(.small) }; Text(saving ? "Adding…" : "Save to library").bold(); Spacer() }
                            }
                            .buttonStyle(PTPrimaryButtonStyle())
                            .disabled(saving || editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("add.save")
                        }
                    }
                }

                if !model.jobs.isEmpty {
                    Section("Downloads & saves") { ForEach(model.jobs) { jobRow($0) } }
                }

                Section("More") {
                    Button { dismiss(); model.showSettings = true } label: { Label("Channels & network settings", systemImage: "gearshape") }
                        .accessibilityIdentifier("add.openSettings")
                }
            }
            .navigationTitle("Add to library").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() }.accessibilityIdentifier("add.close") } }
        }
        .presentationDetents([.large])
        .onAppear {
            consumePendingURL()
            if let existing = model.identifyResult { applyPreview(existing) }
            Task { await model.refreshJobs(silent: true) }
        }
        .onChange(of: model.pendingAddURL) { _, _ in consumePendingURL() }
        .onChange(of: model.identifyResult) { _, next in if let next { applyPreview(next) } }
        .task(id: link) {
            guard let target = extractedInput, isHTTPURL(target) else {
                if !looksLikeWebURL && !model.identifyURLString.isEmpty { model.resetIdentify() }
                return
            }
            if model.identifyURLString == target && (model.identifyBusy || model.identifyResult != nil) { return }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled else { return }
            await model.identifyURL(target)
        }
    }

    private func consumePendingURL() {
        guard let pending = model.pendingAddURL, !pending.isEmpty else { return }
        link = pending; model.pendingAddURL = nil
    }

    private func applyPreview(_ preview: IdentifyResult) {
        editTitle = preview.match.flatMap { $0.title.isEmpty ? nil : $0.title } ?? preview.music?.title ?? preview.title
        editArtist = preview.music?.artist ?? preview.author
        audioOnly = preview.audioOnly
    }

    private func jobRow(_ job: AcquireJob) -> some View {
        let meta = ([
            job.sourceBadge, job.statusLabel,
            (job.fileCount ?? 0) > 1 ? job.fileIndex.map { "Track \($0)/\(job.fileCount ?? 0)" } : nil,
            job.total.flatMap { $0 > 0 ? "\(bytes(job.bytes)) / \(bytes($0))" : nil } ?? (job.bytes > 0 ? bytes(job.bytes) : nil),
            job.speed > 0 && job.isActive ? "\(bytes(job.speed))/s" : nil
        ] as [String?]).compactMap { $0 }.joined(separator: " · ")

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(job.title).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(2)
                    Text(meta).font(.caption).foregroundStyle(job.isFailed ? PTColor.bad : (job.isDone ? PTColor.ok : PTColor.dim))
                }
                Spacer(minLength: 8)
                if job.canRetry {
                    Button("Retry") { Task { await model.retryJob(job.jobId) } }.font(.caption.weight(.semibold)).foregroundStyle(PTColor.brand).accessibilityIdentifier("job.retry.\(job.jobId)")
                }
                Button(job.isActive ? "Cancel" : "Dismiss", role: job.isActive ? .destructive : nil) { Task { await model.cancelOrDismissJob(job.jobId) } }
                    .font(.caption.weight(.medium)).accessibilityIdentifier("job.action.\(job.jobId)")
            }
            if job.isActive {
                if let progress = job.progress { ProgressView(value: progress).tint(PTColor.brand) } else { ProgressView().tint(PTColor.brand) }
            }
            if let err = job.error, !err.isEmpty { Text(err).font(.caption).foregroundStyle(PTColor.bad) }
            else if let note = job.note, !note.isEmpty { Text(note).font(.caption).foregroundStyle(PTColor.dim) }
        }
        .padding(.vertical, 4)
    }
}
