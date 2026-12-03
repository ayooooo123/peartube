import SwiftUI

// MARK: - Discover Room

@MainActor
struct DiscoverScreen: View {
    @ObservedObject var model: AppModel
    let onNavigate: (AppRoute) -> Void

    @State private var followInput = ""
    @State private var catalogTab = "movie"

    private let topics = ["Music", "Tech", "Science", "Podcasts", "Gaming", "Documentary"]
    private let sourceOptions: [(id: String, label: String)] = [
        ("", "All"),
        ("youtube", "YouTube"),
        ("soundcloud", "SoundCloud"),
        ("rumble", "Rumble")
    ]

    private var isBrowsingTopic: Bool { !model.discoverActiveTopic.isEmpty }

    private var displayedItems: [DiscoverItem] {
        if isBrowsingTopic {
            let items = model.discoverBrowse?.items ?? []
            if model.discoverSourceFilter.isEmpty { return items }
            return items.filter { $0.source.lowercased() == model.discoverSourceFilter.lowercased() }
        }
        return model.discoverFeed?.items ?? []
    }

    private var displayedErrors: [DiscoverFeedError] {
        if isBrowsingTopic {
            return model.discoverBrowse?.errors ?? []
        }
        return model.discoverFeed?.errors ?? []
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                // Movies & TV Cinema Catalog
                cinemaCatalogSection

                // Follow a creator
                followCreatorSection

                // Explore topics
                exploreTopicsSection

                // Creators you follow + Source filter
                creatorsAndSourceSection

                // Non-blocking error banners
                discoverErrorBanners

                // Feed / Browse cards
                discoverCardsSection

                // Shelves you visited (persisted in visited-shelves.json)
                if !model.visitedShelves.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Shelves you visited")
                        VStack(spacing: 0) {
                            ForEach(model.visitedShelves) { shelf in
                                HStack(spacing: 12) {
                                    Button {
                                        onNavigate(.shelf(shelf.peer))
                                    } label: {
                                        HStack(spacing: 12) {
                                            Image(systemName: "opticaldisc")
                                                .font(.title3)
                                                .foregroundStyle(PTColor.brandRing)
                                                .frame(width: 38, height: 38)
                                                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: 8))
                                                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(PTColor.line, lineWidth: 1))
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(shelf.peer)
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(PTColor.ink)
                                                    .lineLimit(1)
                                                Text(shelfSubtitle(shelf))
                                                    .font(.caption)
                                                    .foregroundStyle(PTColor.dim)
                                                    .lineLimit(1)
                                            }
                                            Spacer()
                                            Image(systemName: "chevron.right")
                                                .font(.caption)
                                                .foregroundStyle(PTColor.dim)
                                        }
                                        .padding(.vertical, 10)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .accessibilityIdentifier("discover.shelf.\(shelf.peer)")
                                    .contextMenu {
                                        Button("Browse shelf", systemImage: "folder") {
                                            onNavigate(.shelf(shelf.peer))
                                        }
                                        Button("Remove from history", systemImage: "trash", role: .destructive) {
                                            model.removeVisitedShelf(peer: shelf.peer)
                                        }
                                    }
                                }
                                PTDivider()
                            }
                        }
                    }
                }

                // Channels on your network
                VStack(alignment: .leading, spacing: 12) {
                    PTSectionHeader(title: "Channels on your network")
                    if model.discovered.isEmpty {
                        Text("No channels found on your network right now. Nearby channels appear here automatically.")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    } else {
                        VStack(spacing: 0) {
                            ForEach(model.discovered, id: \.selfKey) { found in
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(found.string("title").isEmpty ? "Channel \(found.string("key").prefix(8))" : found.string("title"))
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(PTColor.ink)
                                        Text("Found on your network")
                                            .font(.caption)
                                            .foregroundStyle(PTColor.dim)
                                    }
                                    Spacer()
                                    Button("Follow") {
                                        Task {
                                            await model.addSource(SourceSpec(
                                                key: found.string("key"),
                                                kind: found.string("kind"),
                                                alias: found.string("title")
                                            ))
                                        }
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

                // More from artists you have
                if !model.catalog.artists.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "More from artists you have")
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 8)], alignment: .leading, spacing: 8) {
                            ForEach(model.catalog.artists.prefix(24)) { artist in
                                Button {
                                    model.openSearch(query: artist.name, askRelays: true)
                                } label: {
                                    Text(artist.name)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PTColor.ink)
                                        .lineLimit(1)
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 8)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(PTColor.surface, in: Capsule())
                                        .overlay(Capsule().strokeBorder(PTColor.line, lineWidth: 1))
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("discover.artist.\(artist.id)")
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
            if model.discoverFeed == nil && !model.discoverLoading {
                await model.loadDiscoverFeed(refresh: false)
            }
        }
        .refreshable {
            await model.refresh()
            await model.loadCatalogShelves(force: true)
            if isBrowsingTopic {
                await model.browseDiscoverTopic(model.discoverActiveTopic)
            } else {
                await model.loadDiscoverFeed(refresh: true)
            }
        }
    }

    private var cinemaCatalogSection: some View {
        let isSeries = catalogTab == "series"
        let shelves = isSeries ? model.watchSeriesShelves : model.watchMovieShelves
        let fallbackItems = isSeries ? model.catalogSeries : model.catalogMovies
        return VStack(alignment: .leading, spacing: 16) {
            PTSectionHeader(
                title: "Movies & TV",
                actionTitle: model.catalogBusy ? nil : "Refresh",
                actionIdentifier: "discover.catalog.refresh",
                action: model.catalogBusy ? nil : {
                    Task {
                        await model.loadWatchCatalogShelves(type: catalogTab, force: true)
                    }
                }
            )

            HStack(spacing: 8) {
                PTChipButton(
                    title: "Movies",
                    count: model.watchMovieShelves.isEmpty ? (model.catalogMovies.isEmpty ? nil : model.catalogMovies.count) : model.watchMovieShelves.count,
                    selected: catalogTab == "movie",
                    identifier: "discover.catalog.movies"
                ) {
                    catalogTab = "movie"
                    Task { await model.loadWatchCatalogShelves(type: "movie", force: false) }
                }
                PTChipButton(
                    title: "TV Shows",
                    count: model.watchSeriesShelves.isEmpty ? (model.catalogSeries.isEmpty ? nil : model.catalogSeries.count) : model.watchSeriesShelves.count,
                    selected: catalogTab == "series",
                    identifier: "discover.catalog.series"
                ) {
                    catalogTab = "series"
                    Task { await model.loadWatchCatalogShelves(type: "series", force: false) }
                }
                Spacer(minLength: 0)
            }

            if !shelves.isEmpty {
                VStack(alignment: .leading, spacing: 22) {
                    ForEach(shelves) { shelf in
                        CatalogShelfRowView(
                            shelf: shelf,
                            model: model,
                            horizontalPadding: 0,
                            posterWidth: 128,
                            onLoadMore: { model.loadMoreWatchCatalogShelf(type: catalogTab, shelfId: shelf.id) },
                            onNavigate: onNavigate
                        )
                    }
                }
            } else if model.catalogBusy && fallbackItems.isEmpty {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brand)
                    Text("Loading catalog…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 12)
            } else if fallbackItems.isEmpty {
                Text(model.catalogError ?? "No catalog titles available right now.")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(alignment: .top, spacing: 12) {
                        ForEach(fallbackItems.prefix(24)) { item in
                            CatalogPosterCard(item: item, model: model, width: 128, onNavigate: onNavigate)
                        }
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
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(PTColor.ink)
                    .submitLabel(.go)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                    .accessibilityIdentifier("discover.followInput")
                    .onSubmit { submitFollow() }

                Button {
                    submitFollow()
                } label: {
                    if model.discoverFollowBusy {
                        ProgressView().controlSize(.mini)
                    } else {
                        Text("Follow")
                    }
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
        Task {
            let ok = await model.followDiscoverCreator(url: target)
            if ok { followInput = "" }
        }
    }

    private var exploreTopicsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            PTSectionHeader(
                title: "Explore topics",
                actionTitle: isBrowsingTopic ? "Clear" : nil,
                actionIdentifier: "discover.topics.clear",
                action: isBrowsingTopic ? { model.clearDiscoverBrowse() } : nil
            )
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(topics, id: \.self) { topic in
                        let selected = model.discoverActiveTopic.caseInsensitiveCompare(topic) == .orderedSame
                        PTChipButton(
                            title: topic,
                            selected: selected,
                            identifier: "discover.topic.\(topic.lowercased())"
                        ) {
                            if selected {
                                model.clearDiscoverBrowse()
                            } else {
                                Task { await model.browseDiscoverTopic(topic) }
                            }
                        }
                    }
                }
            }
        }
    }

    private var creatorsAndSourceSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            PTSectionHeader(
                title: "Creators you follow",
                actionTitle: model.discoverLoading ? nil : "Refresh",
                actionIdentifier: "discover.feed.refresh",
                action: model.discoverLoading ? nil : {
                    Task {
                        if isBrowsingTopic {
                            await model.browseDiscoverTopic(model.discoverActiveTopic)
                        } else {
                            await model.loadDiscoverFeed(refresh: true)
                        }
                    }
                }
            )

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    PTChipButton(
                        title: "All",
                        count: model.discoverCreators.isEmpty ? nil : model.discoverCreators.count,
                        selected: !isBrowsingTopic && model.discoverCreatorFilter.isEmpty,
                        identifier: "discover.creator.all"
                    ) {
                        model.clearDiscoverBrowse()
                        model.discoverCreatorFilter = ""
                        Task { await model.loadDiscoverFeed(refresh: false) }
                    }

                    ForEach(model.discoverCreators) { creator in
                        let selected = !isBrowsingTopic && model.discoverCreatorFilter == creator.id
                        HStack(spacing: 4) {
                            Button {
                                model.clearDiscoverBrowse()
                                model.discoverCreatorFilter = selected ? "" : creator.id
                                Task { await model.loadDiscoverFeed(refresh: false) }
                            } label: {
                                HStack(spacing: 6) {
                                    if let avatarURL = model.discoverImageURL(creator.avatar) {
                                        AsyncImage(url: avatarURL) { phase in
                                            if case .success(let img) = phase {
                                                img.resizable().scaledToFill()
                                            } else {
                                                PTColor.raised
                                            }
                                        }
                                        .frame(width: 18, height: 18)
                                        .clipShape(Circle())
                                    }
                                    Text(creator.displayName)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(selected ? PTColor.ink : PTColor.dim)
                                        .lineLimit(1)
                                }
                            }
                            .buttonStyle(.plain)

                            Button {
                                Task { await model.unfollowDiscoverCreator(id: creator.id) }
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(PTColor.dim)
                                    .padding(4)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Unfollow \(creator.displayName)")
                            .accessibilityIdentifier("discover.creator.unfollow.\(creator.id)")
                        }
                        .padding(.leading, 11)
                        .padding(.trailing, 7)
                        .padding(.vertical, 6)
                        .background(selected ? PTColor.brand.opacity(0.22) : PTColor.surface, in: Capsule())
                        .overlay(Capsule().strokeBorder(selected ? PTColor.brand : PTColor.line, lineWidth: 1))
                        .accessibilityIdentifier("discover.creator.\(creator.id)")
                        .contextMenu {
                            Button("Unfollow \(creator.displayName)", systemImage: "person.badge.minus", role: .destructive) {
                                Task { await model.unfollowDiscoverCreator(id: creator.id) }
                            }
                        }
                    }
                }
            }

            // Source filter pills
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(sourceOptions, id: \.id) { opt in
                        let selected = model.discoverSourceFilter == opt.id
                        PTChipButton(
                            title: opt.label,
                            selected: selected,
                            identifier: "discover.source.\(opt.id.isEmpty ? "all" : opt.id)"
                        ) {
                            model.discoverSourceFilter = opt.id
                            Task {
                                if isBrowsingTopic {
                                    await model.browseDiscoverTopic(model.discoverActiveTopic)
                                } else {
                                    await model.loadDiscoverFeed(refresh: false)
                                }
                            }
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
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.bad)
                Text(err)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
                Spacer(minLength: 8)
                Button {
                    model.discoverError = nil
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.dim)
                }
                .buttonStyle(.plain)
            }
            .padding(12)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.bad.opacity(0.45), lineWidth: 1))
            .accessibilityIdentifier("discover.errorBanner")
            .task(id: err) {
                try? await Task.sleep(nanoseconds: PlaybackContinuity.errorAutoDismissNs)
                if !Task.isCancelled && model.discoverError == err {
                    model.discoverError = nil
                }
            }
        }

        if !displayedErrors.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(displayedErrors) { feedErr in
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "exclamationmark.circle")
                            .font(.caption)
                            .foregroundStyle(PTColor.warn)
                            .padding(.top, 1)
                        Text("\(feedErr.displayLabel): \(feedErr.message)")
                            .font(.caption)
                            .foregroundStyle(PTColor.warn)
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
                PTSectionHeader(
                    title: "Browse · \(model.discoverActiveTopic)",
                    actionTitle: "Back to feed",
                    actionIdentifier: "discover.browse.back",
                    action: { model.clearDiscoverBrowse() }
                )
            } else {
                PTSectionHeader(title: "Latest uploads")
            }

            if model.discoverLoading && displayedItems.isEmpty {
                HStack(spacing: 10) {
                    ProgressView().tint(PTColor.brand)
                    Text(isBrowsingTopic ? "Browsing \(model.discoverActiveTopic)…" : "Loading creator feed…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 12)
            } else if displayedItems.isEmpty {
                Text(emptyDiscoverMessage)
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                    .padding(.vertical, 4)
            } else {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(displayedItems) { item in
                        discoverItemCard(item)
                    }
                }
            }
        }
    }

    private var emptyDiscoverMessage: String {
        if isBrowsingTopic {
            return "No results found for \"\(model.discoverActiveTopic)\" right now."
        }
        if model.discoverCreators.isEmpty {
            return "Follow a YouTube, SoundCloud, or Rumble creator above, or pick a topic to browse."
        }
        return "No recent uploads match the current filter."
    }

    private func discoverItemCard(_ item: DiscoverItem) -> some View {
        let primaryKey = model.discoverStateKey(for: item, audioOverride: false)
        let audioKey = model.discoverStateKey(for: item, audioOverride: true)
        let primaryState = model.saveStates[primaryKey] ?? .idle
        let audioState = model.saveStates[audioKey] ?? .idle
        let inLibrary = model.isDiscoverItemInLibrary(item)
        let primaryAdding = model.isDiscoverItemAdding(item, audioOverride: false)
        let audioAdding = model.isDiscoverItemAdding(item, audioOverride: true)
        let creatorFollowed = model.isDiscoverCreatorFollowed(item)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 12) {
                discoverThumbnail(item)

                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(item.sourceBadge)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(PTColor.brandRing)
                            .padding(.horizontal, 7)
                            .padding(.vertical, 2)
                            .background(PTColor.brand.opacity(0.18), in: Capsule())

                        if item.audioOnly {
                            Text("Audio")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(PTColor.dim)
                        }
                        Spacer(minLength: 0)
                    }

                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(2)

                    HStack(spacing: 6) {
                        Text(item.creatorName)
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)

                        if isBrowsingTopic && !item.creatorUrl.isEmpty {
                            if creatorFollowed {
                                Text("Following")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(PTColor.ok)
                            } else {
                                Button("Follow") {
                                    Task {
                                        await model.followDiscoverCreator(url: item.creatorUrl, name: item.creatorName)
                                    }
                                }
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(PTColor.brandRing)
                                .disabled(model.discoverFollowBusy)
                                .accessibilityIdentifier("discover.item.follow.\(item.id)")
                            }
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                if inLibrary {
                    Label("In library", systemImage: "checkmark.circle.fill")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(PTColor.ok)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(PTColor.raised, in: RoundedRectangle(cornerRadius: PTRadius.control))
                        .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                        .accessibilityIdentifier("discover.item.inLibrary.\(item.id)")
                } else {
                    Button {
                        Task { await model.addDiscoverItem(item, audioOverride: false) }
                    } label: {
                        discoverAddButtonLabel(primaryState: primaryState, isAdding: primaryAdding)
                    }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    .disabled(primaryAdding)
                    .accessibilityIdentifier("discover.item.add.\(item.id)")

                    if !item.audioOnly {
                        Button {
                            Task { await model.addDiscoverItem(item, audioOverride: true) }
                        } label: {
                            switch audioState {
                            case .saving:
                                HStack(spacing: 4) {
                                    ProgressView().controlSize(.mini)
                                    Text("Audio…")
                                }
                            case .saved:
                                Label("Audio", systemImage: "checkmark")
                            case .idle, .failed:
                                Label("Audio", systemImage: "waveform")
                            }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                        .disabled(audioAdding)
                        .accessibilityIdentifier("discover.item.audio.\(item.id)")
                    }
                }
                Spacer(minLength: 0)
            }

            if case .failed(let message) = primaryState {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }
            if case .failed(let message) = audioState {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }
        }
        .padding(12)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
        .accessibilityIdentifier("discover.item.\(item.id)")
    }

    @ViewBuilder
    private func discoverThumbnail(_ item: DiscoverItem) -> some View {
        ZStack(alignment: .bottomTrailing) {
            if let url = model.discoverImageURL(item.thumbnail) {
                AsyncImage(url: url) { phase in
                    switch phase {
                    case .success(let img):
                        img.resizable().scaledToFill()
                    default:
                        discoverPlaceholderIcon(for: item)
                    }
                }
            } else {
                discoverPlaceholderIcon(for: item)
            }

            if let dur = item.durationText {
                Text(dur)
                    .font(.caption2.monospacedDigit().weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(PTColor.bg.opacity(0.82), in: RoundedRectangle(cornerRadius: 4))
                    .padding(4)
            }
        }
        .frame(width: 112, height: 64)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(PTColor.line, lineWidth: 1))
    }

    private func discoverPlaceholderIcon(for item: DiscoverItem) -> some View {
        ZStack {
            PTColor.raised
            Image(systemName: item.audioOnly ? "waveform" : "play.rectangle")
                .font(.title3)
                .foregroundStyle(PTColor.dim)
        }
    }

    @ViewBuilder
    private func discoverAddButtonLabel(primaryState: InlineSaveState, isAdding: Bool) -> some View {
        if isAdding {
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Adding…")
            }
        } else if case .saved(let msg) = primaryState {
            Label(msg, systemImage: "checkmark")
        } else {
            Text("Add to PearTube")
        }
    }

    private func shelfSubtitle(_ shelf: VisitedShelf) -> String {
        var parts: [String] = []
        if let folders = shelf.folderCount, folders > 0 {
            parts.append(plural(folders, "album", "albums"))
        }
        if let tracks = shelf.trackCount, tracks > 0 {
            parts.append(plural(tracks, "track", "tracks"))
        }
        return parts.isEmpty ? "Soulseek peer shelf" : parts.joined(separator: " · ")
    }
}

// MARK: - Search Room

private enum SearchScope: String, CaseIterable, Identifiable {
    case all
    case moviesAndTV
    case videos
    case music
    case library
    case streams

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

    var uniqueKey: String {
        switch self {
        case .libraryVideo(let tile): return "libv:\(tile.key)"
        case .libraryAlbum(let album): return "liba:\(album.key)"
        case .libraryTrack(let row, _, _): return "libt:\(row.entry.key)"
        case .catalog(let item): return "cat:\(item.imdbId)"
        case .creator(let c): return "cr:\(c.id)"
        case .source(let src, let item): return "src:\(src.rawValue):\(item.id)"
        }
    }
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

    private var trimmedQuery: String {
        model.query.trimmingCharacters(in: .whitespacesAndNewlines)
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
                            .font(.callout.weight(.semibold))
                            .foregroundStyle(PTColor.pearlInk)
                            .padding(14)
                            .background(PTColor.pearl, in: RoundedRectangle(cornerRadius: PTRadius.control))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("search.open")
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
        .onChange(of: model.focusSearchTrigger) { _, _ in
            Task {
                try? await Task.sleep(nanoseconds: 90_000_000)
                fieldFocused = true
            }
        }
        .task(id: model.searchAutoFocus) {
            guard model.searchAutoFocus else { return }
            try? await Task.sleep(nanoseconds: 90_000_000)
            fieldFocused = true
            model.searchAutoFocus = false
        }
        .onAppear {
            if model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Task {
                    try? await Task.sleep(nanoseconds: 90_000_000)
                    fieldFocused = true
                    model.searchAutoFocus = false
                }
            }
        }
        .onChange(of: model.query) { _, next in
            debounceTask?.cancel()
            let cleaned = next.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleaned.isEmpty {
                scope = .all
                return
            }
            guard !model.contextualQuery, cleaned.count >= 2 else { return }
            debounceTask = Task {
                try? await Task.sleep(nanoseconds: 360_000_000)
                guard !Task.isCancelled else { return }
                let latest = model.query.trimmingCharacters(in: .whitespacesAndNewlines)
                guard latest == cleaned, !model.contextualQuery else { return }
                if model.sourceSearchQuery != latest || model.catalogSearchQuery != latest {
                    await model.searchAll(latest)
                }
            }
        }
        .onDisappear {
            debounceTask?.cancel()
        }
    }

    private let quickTopics = ["Music", "Tech", "Science", "Podcasts", "Gaming", "Documentary"]
    private let threePosterCols = [
        GridItem(.flexible(), spacing: 12),
        GridItem(.flexible(), spacing: 12),
        GridItem(.flexible(), spacing: 12)
    ]

    private var emptyFindContent: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(quickTopics, id: \.self) { topic in
                            PTChipButton(title: topic, selected: false, identifier: "find.topic.\(topic.lowercased())") {
                                model.query = topic
                                Task { await model.searchAll(topic) }
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }

                if !model.catalogMovies.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Trending Movies")
                        LazyVGrid(columns: threePosterCols, spacing: 16) {
                            ForEach(model.catalogMovies.prefix(12)) { item in
                                findPosterTile(item)
                            }
                        }
                    }
                    .padding(.horizontal, 16)
                }

                if !model.catalogSeries.isEmpty {
                    VStack(alignment: .leading, spacing: 12) {
                        PTSectionHeader(title: "Popular TV Shows")
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(alignment: .top, spacing: 12) {
                                ForEach(model.catalogSeries.prefix(14)) { item in
                                    findPosterTile(item)
                                        .frame(width: 118)
                                }
                            }
                            .padding(.horizontal, 16)
                        }
                    }
                    .padding(.horizontal, 0)
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 120)
        }
        .scrollDismissesKeyboard(.interactively)
        .background(PTColor.bg)
        .task(id: model.apiBaseURL) {
            guard model.apiBaseURL != nil else { return }
            await model.loadCatalogShelves(force: false)
        }
    }

    private func findPosterTile(_ item: CatalogItem) -> some View {
        Button {
            onNavigate(.catalogTitle(item.imdbId, item.type))
        } label: {
            VStack(alignment: .leading, spacing: 5) {
                PosterView(
                    title: item.title,
                    year: item.year.map(String.init),
                    kind: item.isSeries ? .show : .movie,
                    url: model.discoverImageURL(item.poster),
                    cornerRadius: 10
                )
                Text(item.title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.ink)
                    .lineLimit(1)
                if let yr = item.year {
                    Text(item.rating.isEmpty ? "\(yr)" : "\(yr) · ★ \(item.rating)")
                        .font(.caption2)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(1)
                }
            }
        }
        .buttonStyle(.plain)
        .contextMenu {
            if !item.isSeries {
                Button("Play now", systemImage: "play.fill") {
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
        .accessibilityIdentifier("find.poster.\(item.imdbId)")
    }

    private var searchBar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .foregroundStyle(PTColor.dim)
                TextField("Search movies, music, or links", text: $model.query)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .foregroundStyle(PTColor.ink)
                    .submitLabel(model.contextualQuery ? .go : .search)
                    .focused($fieldFocused)
                    .accessibilityIdentifier("search.field")
                    .onSubmit {
                        debounceTask?.cancel()
                        Task {
                            if model.contextualQuery { await model.openURI(model.query) }
                            else { await model.searchAll(model.query) }
                        }
                    }
                if !model.query.isEmpty {
                    IconButton(title: "Clear search", icon: "xmark.circle.fill", identifier: "search.clear") {
                        debounceTask?.cancel()
                        model.query = ""
                        scope = .all
                    }
                    .foregroundStyle(PTColor.dim)
                }
                IconButton(title: "Scan QR code", icon: "qrcode.viewfinder", identifier: "search.scan") {
                    model.showScanner = true
                }
                .foregroundStyle(PTColor.dim)
            }
            .padding(.leading, 12)
            .padding(.trailing, 2)
            .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
            .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(fieldFocused ? PTColor.brand : PTColor.line, lineWidth: 1))

            PTStatusDotButton(model: model)
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 8)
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
                        let badge: Int? = {
                            switch tab {
                            case .all: return nil
                            case .moviesAndTV: return catalogCount > 0 ? catalogCount : nil
                            case .videos: return videoCount > 0 ? videoCount : nil
                            case .music: return musicCount > 0 ? musicCount : nil
                            case .library: return localCount > 0 ? localCount : nil
                            case .streams: return streamsCount > 0 ? streamsCount : nil
                            }
                        }()
                        PTChipButton(
                            title: tab.label,
                            count: badge,
                            selected: scope == tab,
                            identifier: "search.scope.\(tab.rawValue)"
                        ) {
                            scope = tab
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
            if model.searchAnyBusy {
                ProgressView()
                    .controlSize(.mini)
                    .tint(PTColor.brandRing)
                    .padding(.trailing, 14)
            }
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
                let qual = SearchRanking.mediaQualityBonus(
                    title: item.title,
                    author: item.displayAuthor,
                    durationSeconds: item.length,
                    query: trimmedQuery
                )
                let posDecay = Double(min(idx, 12)) * 0.8
                out.append(RankedSourceHit(source: kind, item: item, score: rel + qual - posDecay))
            }
        }
        return out.sorted { $0.score > $1.score }
    }

    private var activeCreators: [DiscoverCreator] {
        guard model.searchCreatorsQuery == trimmedQuery else { return [] }
        return model.searchCreators
    }

    private func isCreatorFollowed(_ creator: DiscoverCreator) -> Bool {
        if creator.followed == true { return true }
        let target = creator.url.lowercased()
        return model.discoverCreators.contains { $0.url.lowercased() == target || $0.id == creator.id }
    }

    private func bestTopMatch(local: LibrarySearchResults) -> TopSearchMatch? {
        var best: (match: TopSearchMatch, score: Double)?
        func consider(_ match: TopSearchMatch, _ score: Double) {
            guard score >= 42.0 else { return }
            if let current = best, current.score >= score { return }
            best = (match, score)
        }

        if let tile = local.moviesAndSeries.first ?? local.clips.first {
            let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: tile.title, secondary: tile.lineText)
            consider(.libraryVideo(tile), rel + 18.0)
        }
        if let album = local.albums.first {
            let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: album.displayName, secondary: album.artist)
            consider(.libraryAlbum(album), rel + 16.0)
        }
        if let track = local.tracks.first {
            let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: track.title, secondary: track.displayArtist)
            consider(.libraryTrack(track, local.tracks, 0), rel + 14.0)
        }

        if model.catalogSearchQuery == trimmedQuery {
            for (idx, item) in model.catalogSearchItems.prefix(6).enumerated() {
                let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: item.title, secondary: item.subtitleText)
                if rel >= 65.0 {
                    let pop = SearchRanking.catalogPopularityBonus(item: item, inLibrary: item.inLibrary)
                    consider(.catalog(item), rel + pop - Double(idx) * 2.0)
                }
            }
        }

        for creator in activeCreators.prefix(5) {
            let rel = SearchRanking.relevanceScore(query: trimmedQuery, primary: creator.displayName, secondary: creator.handle)
            if rel >= 72.0 {
                let bonus = SearchRanking.creatorPopularityBonus(
                    creator: creator,
                    followed: isCreatorFollowed(creator),
                    query: trimmedQuery
                )
                consider(.creator(creator), rel + bonus)
            }
        }

        let playableSources: [MediaSourceKind] = [.youtube, .soundcloud, .rumble]
        for hit in sourceItems(for: playableSources).prefix(12) {
            let sourceBoost: Double = hit.source == .youtube ? 5.0 : (hit.source == .soundcloud ? 4.0 : 2.0)
            consider(.source(hit.source, hit.item), hit.score + sourceBoost)
        }

        return best?.match
    }

    private func searchResultsBody(local: LibrarySearchResults) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 18) {
                switch scope {
                case .all:
                    allResultsContent(local: local)
                case .moviesAndTV:
                    catalogSearchSection(showAll: true, excludeImdbId: nil)
                case .videos:
                    sourceScopeSection(title: "Videos", kinds: [.youtube, .rumble])
                case .music:
                    sourceScopeSection(title: "Music", kinds: [.soundcloud, .soulseek])
                case .library:
                    inYourLibrarySection(local, showEmptyMessage: true)
                case .streams:
                    unifiedSearchSection(forceVisible: true)
                    onOtherRelaysSection(forceVisible: true)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 120)
        }
        .scrollDismissesKeyboard(.interactively)
        .clipped()
        .background(PTColor.bg)
    }

    @ViewBuilder
    private func allResultsContent(local: LibrarySearchResults) -> some View {
        let top = bestTopMatch(local: local)
        let catalogItems = model.catalogSearchQuery == trimmedQuery ? model.catalogSearchItems : []
        let creators = activeCreators
        let rankedPlayables = sourceItems(for: [.youtube, .soundcloud, .rumble])
        let soulseekItems = model.sourceSearchQuery == trimmedQuery ? (model.sourceSearchResponse?.results(for: .soulseek) ?? []) : []
        let hasStreams = unifiedHitCount > 0 || (model.globalQuery == trimmedQuery && !model.globalRows.isEmpty)
        let hasAnyHit = top != nil
            || !local.isEmpty
            || !catalogItems.isEmpty
            || !creators.isEmpty
            || !rankedPlayables.isEmpty
            || !soulseekItems.isEmpty
            || hasStreams

        let libraryBest: Double = local.isEmpty ? 0 : 90
        let catalogBest: Double = catalogItems.first.map {
            SearchRanking.relevanceScore(query: trimmedQuery, primary: $0.title, secondary: $0.subtitleText)
                + SearchRanking.catalogPopularityBonus(item: $0, inLibrary: $0.inLibrary)
        } ?? 0
        let creatorsBest: Double = creators.first.map {
            SearchRanking.relevanceScore(query: trimmedQuery, primary: $0.displayName, secondary: $0.handle)
                + SearchRanking.creatorPopularityBonus(creator: $0, followed: isCreatorFollowed($0), query: trimmedQuery)
        } ?? 0
        let mediaBest: Double = rankedPlayables.first?.score ?? (soulseekItems.isEmpty ? 0 : 60)
        let streamsBest: Double = hasStreams ? 55 : 0

        let orderedSections = SearchRanking.rankSections(
            libraryBest: libraryBest,
            catalogBest: catalogBest,
            creatorsBest: creatorsBest,
            mediaBest: mediaBest,
            streamsBest: streamsBest
        )

        let excludedImdb: String? = {
            if case .catalog(let item) = top { return item.imdbId }
            return nil
        }()
        let excludedCreatorId: String? = {
            if case .creator(let c) = top { return c.id }
            return nil
        }()
        let excludedSourceKey: String? = {
            if case .source(let src, let item) = top { return "\(src.rawValue):\(item.id)" }
            return nil
        }()

        if let top {
            topResultCard(top)
        }

        ForEach(orderedSections, id: \.self) { sec in
            switch sec {
            case .library:
                if !local.isEmpty {
                    inYourLibrarySection(local, showEmptyMessage: false)
                }
            case .catalog:
                if !catalogItems.isEmpty {
                    catalogSearchSection(showAll: false, excludeImdbId: excludedImdb)
                }
            case .creators:
                let remainingCreators = creators.filter { $0.id != excludedCreatorId }
                if !remainingCreators.isEmpty {
                    creatorsSearchSection(remainingCreators)
                }
            case .media:
                let remainingPlayables = rankedPlayables.filter { $0.id != excludedSourceKey }
                if !remainingPlayables.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("Videos & Music")
                                .font(.title3.weight(.bold))
                                .foregroundStyle(PTColor.ink)
                            Spacer()
                            if remainingPlayables.count > 10 {
                                Button("See all") { scope = .videos }
                                    .buttonStyle(PTQuietButtonStyle(compact: true))
                            }
                        }
                        ForEach(remainingPlayables.prefix(10)) { hit in
                            sourceCard(source: hit.source, item: hit.item)
                        }
                    }
                }
                if !soulseekItems.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("Soulseek Albums")
                                .font(.title3.weight(.bold))
                                .foregroundStyle(PTColor.ink)
                            Spacer()
                            Button("See all") { scope = .music }
                                .buttonStyle(PTQuietButtonStyle(compact: true))
                        }
                        ForEach(SoulseekAlbumGroup.group(soulseekItems).prefix(4)) { group in
                            soulseekGroupCard(group)
                        }
                    }
                }
            case .streams:
                if unifiedHitCount > 0 {
                    unifiedSearchSection(forceVisible: false)
                }
                if model.globalQuery == trimmedQuery && !model.globalRows.isEmpty {
                    onOtherRelaysSection(forceVisible: false)
                }
            }
        }

        if !hasAnyHit {
            if model.searchAnyBusy || trimmedQuery.count < 2 {
                HStack(spacing: 10) {
                    if model.searchAnyBusy {
                        ProgressView().tint(PTColor.brand)
                    }
                    Text(trimmedQuery.count < 2 ? "Type at least 2 characters to search." : "Finding best matches for \"\(trimmedQuery)\"…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 24)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    Text("No matches for \"\(trimmedQuery)\"")
                        .font(.headline)
                        .foregroundStyle(PTColor.ink)
                    Text("Try a different title, artist, or paste a direct link.")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 16)
            }
        }

        quietSourceNoticesFooter
    }

    // MARK: - Top Result Hero Card

    @ViewBuilder
    private func topResultCard(_ match: TopSearchMatch) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("TOP RESULT")
                .font(.caption2.weight(.bold))
                .tracking(1.0)
                .foregroundStyle(PTColor.brandRing)

            switch match {
            case .libraryVideo(let tile):
                let entry = tile.kind == .show ? model.seriesNext(tile.items.map(\.entry)) : tile.firstEntry
                HStack(spacing: 14) {
                    PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb), cornerRadius: 8)
                        .frame(width: 64)
                    VStack(alignment: .leading, spacing: 5) {
                        badgePill("In your library", tint: PTColor.ok)
                        Text(tile.title)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        Text(tile.lineText)
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                        HStack(spacing: 8) {
                            if let entry, !entry.locked {
                                Button { model.play(entry) } label: {
                                    Label("Play", systemImage: "play.fill")
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            }
                            Button("Details") { onNavigate(.title(tile.key)) }
                                .buttonStyle(PTQuietButtonStyle(compact: true))
                        }
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))

            case .libraryAlbum(let album):
                HStack(spacing: 14) {
                    SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 10)
                        .frame(width: 68, height: 68)
                    VStack(alignment: .leading, spacing: 5) {
                        badgePill("Album · In your library", tint: PTColor.ok)
                        Text(album.displayName)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        Text(album.artist.isEmpty ? album.lineText : "\(album.artist) · \(album.lineText)")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                        Button { onNavigate(.album(album.key)) } label: {
                            Label("Open Album", systemImage: "play.fill")
                        }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))

            case .libraryTrack(let row, let list, let idx):
                HStack(spacing: 14) {
                    SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 10)
                        .frame(width: 64, height: 64)
                    VStack(alignment: .leading, spacing: 5) {
                        badgePill("Track · In your library", tint: PTColor.ok)
                        Text(row.title)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        Text("\(row.displayArtist) · \(row.albumTitle)")
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                        Button {
                            music.playTrackList(list, startIndex: idx, sourceLabel: "Search · \(model.query)")
                        } label: {
                            Label("Play", systemImage: "play.fill")
                        }
                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))

            case .catalog(let item):
                HStack(spacing: 14) {
                    PosterView(
                        title: item.title,
                        year: item.year.map(String.init),
                        kind: item.isSeries ? .show : .movie,
                        url: model.discoverImageURL(item.poster),
                        cornerRadius: 8
                    )
                    .frame(width: 68)
                    VStack(alignment: .leading, spacing: 5) {
                        badgePill(item.isSeries ? "Series" : "Movie", tint: PTColor.brandRing)
                        Text(item.title)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        if !item.subtitleText.isEmpty {
                            Text(item.subtitleText)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        HStack(spacing: 8) {
                            if item.isSeries {
                                Button {
                                    onNavigate(.catalogTitle(item.imdbId, item.type))
                                } label: {
                                    Label("Episodes", systemImage: "tv")
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            } else {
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
                                    Label("Play", systemImage: "play.fill")
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .disabled(model.externalPlayBusy)

                                Button("Sources") {
                                    model.openExternalSources(
                                        id: item.id,
                                        imdbId: item.imdbId,
                                        type: item.type,
                                        title: item.title,
                                        year: item.year
                                    )
                                }
                                .buttonStyle(PTQuietButtonStyle(compact: true))
                            }
                        }
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .onTapGesture {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                }

            case .creator(let creator):
                let followed = isCreatorFollowed(creator)
                HStack(spacing: 14) {
                    creatorAvatar(creator, size: 62)
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            badgePill(creator.sourceBadge, tint: PTColor.brandRing)
                            if creator.verified {
                                Image(systemName: "checkmark.seal.fill")
                                    .font(.caption)
                                    .foregroundStyle(PTColor.ok)
                            }
                        }
                        Text(creator.displayName)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(1)
                        let subLine = [creator.handle.isEmpty ? nil : creator.handle, creator.subscriberText.isEmpty ? nil : creator.subscriberText]
                            .compactMap { $0 }
                            .joined(separator: " · ")
                        if !subLine.isEmpty {
                            Text(subLine)
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        HStack(spacing: 8) {
                            Button("Browse") {
                                onNavigate(.creatorChannel(
                                    url: creator.url,
                                    source: creator.source,
                                    name: creator.displayName,
                                    creatorId: creator.id
                                ))
                            }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))

                            Button(followed ? "Following" : "Follow") {
                                Task {
                                    if followed {
                                        await model.unfollowDiscoverCreator(id: creator.id)
                                    } else {
                                        _ = await model.followDiscoverCreator(url: creator.url, name: creator.displayName)
                                    }
                                }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                        }
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                .onTapGesture {
                    onNavigate(.creatorChannel(
                        url: creator.url,
                        source: creator.source,
                        name: creator.displayName,
                        creatorId: creator.id
                    ))
                }

            case .source(let source, let item):
                let audioOnly = source == .soundcloud
                let stateKey = source == .rumble ? "\(item.id):video" : item.id
                let saveState = model.saveStates[stateKey] ?? .idle
                HStack(spacing: 14) {
                    sourceThumb(item.thumbnail, width: 96, height: 64)
                    VStack(alignment: .leading, spacing: 5) {
                        badgePill(source.label, tint: sourceTint(source))
                        Text(item.title)
                            .font(.headline.weight(.bold))
                            .foregroundStyle(PTColor.ink)
                            .lineLimit(2)
                        Text(mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: ""))
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                        HStack(spacing: 8) {
                            Button {
                                Task { await model.playSourceCandidate(item, source: source, audioOnly: audioOnly) }
                            } label: {
                                Label("Play", systemImage: "play.fill")
                            }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            .disabled(model.externalPlayBusy)

                            Button {
                                Task {
                                    switch source {
                                    case .youtube: await model.mirrorYouTubeTrack(item)
                                    case .soundcloud: await model.mirrorSoundCloudTrack(item)
                                    case .rumble: await model.mirrorRumbleItem(item, audio: false)
                                    case .soulseek: break
                                    }
                                }
                            } label: {
                                saveButtonLabel("Save", state: saveState)
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .disabled(saveState == .saving)
                        }
                        .padding(.top, 2)
                    }
                    Spacer(minLength: 0)
                }
                .padding(14)
                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
            }
        }
        .accessibilityIdentifier("search.topResult")
    }

    private func creatorsSearchSection(_ creators: [DiscoverCreator]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Creators & Channels")
                .font(.title3.weight(.bold))
                .foregroundStyle(PTColor.ink)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 12) {
                    ForEach(creators.prefix(8)) { creator in
                        let followed = isCreatorFollowed(creator)
                        VStack(alignment: .leading, spacing: 8) {
                            Button {
                                onNavigate(.creatorChannel(
                                    url: creator.url,
                                    source: creator.source,
                                    name: creator.displayName,
                                    creatorId: creator.id
                                ))
                            } label: {
                                HStack(spacing: 10) {
                                    creatorAvatar(creator, size: 42)
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 4) {
                                            Text(creator.displayName)
                                                .font(.subheadline.weight(.semibold))
                                                .foregroundStyle(PTColor.ink)
                                                .lineLimit(1)
                                            if creator.verified {
                                                Image(systemName: "checkmark.seal.fill")
                                                    .font(.caption2)
                                                    .foregroundStyle(PTColor.ok)
                                            }
                                        }
                                        Text(creator.subscriberText.isEmpty ? creator.sourceBadge : "\(creator.sourceBadge) · \(creator.subscriberText)")
                                            .font(.caption2)
                                            .foregroundStyle(PTColor.dim)
                                            .lineLimit(1)
                                    }
                                    Spacer(minLength: 0)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            Button(followed ? "Following" : "Follow") {
                                Task {
                                    if followed {
                                        await model.unfollowDiscoverCreator(id: creator.id)
                                    } else {
                                        _ = await model.followDiscoverCreator(url: creator.url, name: creator.displayName)
                                    }
                                }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                        }
                        .padding(12)
                        .frame(width: 210, alignment: .leading)
                        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func creatorAvatar(_ creator: DiscoverCreator, size: CGFloat) -> some View {
        if let url = model.discoverImageURL(creator.avatar) {
            AsyncImage(url: url) { phase in
                if case .success(let img) = phase {
                    img.resizable().scaledToFill()
                } else {
                    creatorAvatarFallback(creator)
                }
            }
            .frame(width: size, height: size)
            .clipShape(Circle())
        } else {
            creatorAvatarFallback(creator)
                .frame(width: size, height: size)
                .clipShape(Circle())
        }
    }

    private func creatorAvatarFallback(_ creator: DiscoverCreator) -> some View {
        ZStack {
            PTColor.raised
            Text(String(creator.displayName.prefix(1)).uppercased())
                .font(.headline.weight(.bold))
                .foregroundStyle(PTColor.brandRing)
        }
    }

    private func badgePill(_ text: String, tint: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(tint.opacity(0.14), in: Capsule())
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
                Image(systemName: "info.circle")
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
                if needsSoulseekSetup && otherCount == 0 {
                    Text("Soulseek is not set up on this device.")
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                } else {
                    Text("\(plural(resp.errors.count, "source", "sources")) could not be reached.")
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                }
                Spacer()
                if needsSoulseekSetup {
                    Button("Settings") { model.showSettings = true }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(PTColor.brandRing)
                }
            }
            .padding(.top, 4)
        }
    }

    // MARK: - Scoped Videos / Music Views

    @ViewBuilder
    private func sourceScopeSection(title: String, kinds: [MediaSourceKind]) -> some View {
        let items = sourceItems(for: kinds)
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                ForEach(kinds) { src in
                    let count: Int? = {
                        guard model.sourceSearchQuery == trimmedQuery, let resp = model.sourceSearchResponse else { return nil }
                        let n = resp.results(for: src).count
                        return n > 0 ? n : nil
                    }()
                    PTChipButton(
                        title: src.label,
                        count: count,
                        selected: model.enabledSources.contains(src),
                        identifier: "search.source.\(src.rawValue)"
                    ) {
                        model.toggleSource(src)
                        if model.enabledSources.contains(src), trimmedQuery.count >= 2 {
                            Task { await model.searchSources(trimmedQuery) }
                        }
                    }
                }
                Spacer()
            }

            if kinds.contains(.soulseek),
               model.sourceSearchQuery == trimmedQuery,
               let slsk = model.sourceSearchResponse?.results(for: .soulseek),
               !slsk.isEmpty {
                ForEach(SoulseekAlbumGroup.group(slsk).prefix(20)) { group in
                    soulseekGroupCard(group)
                }
            }

            let nonSoulseek = items.filter { $0.source != .soulseek }
            if !nonSoulseek.isEmpty {
                ForEach(nonSoulseek.prefix(30)) { hit in
                    sourceCard(source: hit.source, item: hit.item)
                }
            } else if model.sourceSearchBusy {
                HStack(spacing: 8) {
                    ProgressView().tint(PTColor.brand)
                    Text("Searching \(title.lowercased())…")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
                .padding(.vertical, 12)
            } else if items.isEmpty {
                Text("No \(title.lowercased()) matched \"\(trimmedQuery)\".")
                    .font(.subheadline)
                    .foregroundStyle(PTColor.dim)
                    .padding(.vertical, 8)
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
                    Text("Nothing in your library matches \"\(trimmedQuery)\".")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                } else {
                    if !results.albums.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Albums").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.albums) { album in
                                Button { onNavigate(.album(album.key)) } label: {
                                    HStack(spacing: 12) {
                                        SleeveView(hue: album.hue, seed: album.seed, monogram: album.monogramText, cornerRadius: 8)
                                            .frame(width: 46, height: 46)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(album.displayName).font(.subheadline.weight(.semibold)).foregroundStyle(PTColor.ink).lineLimit(1)
                                            Text("\(album.artist.isEmpty ? "Unknown artist" : album.artist) · \(album.lineText)")
                                                .font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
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
                                        if isCurrent { music.togglePlayPause() }
                                        else { music.playTrackList(results.tracks, startIndex: idx, sourceLabel: "Search · \(model.query)") }
                                    } label: {
                                        HStack(spacing: 12) {
                                            SleeveView(hue: row.hue, seed: row.seed, monogram: row.monogramText, cornerRadius: 6)
                                                .frame(width: 40, height: 40)
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(row.title)
                                                    .font(.subheadline.weight(isCurrent ? .semibold : .regular))
                                                    .foregroundStyle(isCurrent ? PTColor.brandRing : PTColor.ink)
                                                    .lineLimit(1)
                                                Text("\(row.displayArtist) · \(row.albumTitle)")
                                                    .font(.caption).foregroundStyle(PTColor.dim).lineLimit(1)
                                            }
                                            Spacer()
                                            if isCurrent {
                                                Image(systemName: music.isPlaying ? "waveform" : "pause.fill")
                                                    .font(.caption).foregroundStyle(PTColor.brand)
                                            }
                                        }
                                        .padding(.vertical, 8)
                                    }
                                    .buttonStyle(.plain)
                                    Menu {
                                        Button("Play next", systemImage: "text.insert") { music.playNext([row], sourceLabel: row.albumTitle) }
                                        Button("Play last", systemImage: "text.append") { music.playLast([row], sourceLabel: row.albumTitle) }
                                        Button("Open album", systemImage: "square.stack") { onNavigate(.album(row.albumKey)) }
                                    } label: {
                                        Image(systemName: "ellipsis").foregroundStyle(PTColor.dim).frame(width: 34, height: 40)
                                    }
                                }
                                PTDivider()
                            }
                        }
                    }

                    if !results.moviesAndSeries.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Movies and series").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.moviesAndSeries) { tile in
                                searchVideoRow(tile)
                                PTDivider()
                            }
                        }
                    }

                    if !results.clips.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Clips").font(.caption.weight(.semibold)).foregroundStyle(PTColor.dim)
                            ForEach(results.clips) { tile in
                                searchVideoRow(tile)
                                PTDivider()
                            }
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
                        WideArtView(title: tile.title, kind: tile.kind, backdropURL: nil, posterURL: nil, cornerRadius: 6)
                            .frame(width: 64)
                    } else {
                        PosterView(title: tile.title, year: tile.year, kind: tile.kind, url: model.posterURL(imdb: tile.imdb), cornerRadius: 6)
                            .frame(width: 38)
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
                    Button("Sources") {
                        model.openSourcesForEntry(entry, tile: tile)
                    }
                    .buttonStyle(PTQuietButtonStyle(compact: true))
                    .accessibilityIdentifier("library.sources.\(entry.key)")
                }
                Button("Play") { model.play(entry) }
                    .buttonStyle(PTPrimaryButtonStyle(compact: true))
                    .accessibilityIdentifier("library.entry.\(entry.key)")
            }
        }
    }

    // MARK: - Movies & TV Catalog Search

    @ViewBuilder
    private func catalogSearchSection(showAll: Bool, excludeImdbId: String?) -> some View {
        let asked = model.catalogSearchQuery == trimmedQuery
        let filtered = asked ? model.catalogSearchItems.filter { $0.imdbId != excludeImdbId } : []
        let shown = showAll ? filtered : Array(filtered.prefix(4))

        if !shown.isEmpty || showAll {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Movies & TV")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer()
                    if !showAll && filtered.count > 4 {
                        Button("See all") { scope = .moviesAndTV }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                }

                if !shown.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(shown) { item in
                            catalogSearchRow(item)
                            PTDivider()
                        }
                    }
                } else if model.catalogSearchBusy {
                    HStack(spacing: 8) {
                        ProgressView().tint(PTColor.brand)
                        Text("Searching movies & series…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.vertical, 8)
                } else {
                    Text("No movies or series matched \"\(trimmedQuery)\".")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                }
            }
        }
    }

    private func catalogSearchRow(_ item: CatalogItem) -> some View {
        HStack(spacing: 12) {
            Button {
                onNavigate(.catalogTitle(item.imdbId, item.type))
            } label: {
                HStack(spacing: 12) {
                    PosterView(
                        title: item.title,
                        year: item.year.map(String.init),
                        kind: item.isSeries ? .show : .movie,
                        url: model.discoverImageURL(item.poster),
                        cornerRadius: 6
                    )
                    .frame(width: 40)

                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            if item.inLibrary {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.caption)
                                    .foregroundStyle(PTColor.ok)
                            }
                        }
                        let kindText = item.isSeries ? "Series" : "Movie"
                        let line = item.subtitleText.isEmpty ? kindText : "\(kindText) · \(item.subtitleText)"
                        Text(line)
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                }
                .padding(.vertical, 8)
            }
            .buttonStyle(.plain)

            Menu {
                if item.isSeries {
                    Button("Browse episodes", systemImage: "tv") {
                        onNavigate(.catalogTitle(item.imdbId, item.type))
                    }
                    Button("Play from S01E01", systemImage: "play.fill") {
                        Task {
                            await model.startCatalogSeriesQueue(
                                imdbId: item.imdbId,
                                title: item.title,
                                year: item.year,
                                shuffle: false
                            )
                        }
                    }
                } else {
                    Button("Play now", systemImage: "play.fill") {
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
                }
                Button("Choose source", systemImage: "list.bullet") {
                    model.openExternalSources(
                        id: item.id,
                        imdbId: item.imdbId,
                        type: item.type,
                        title: item.title,
                        year: item.year
                    )
                }
            } label: {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
                    .frame(width: 34, height: 40)
            }
            .accessibilityLabel("Options for \(item.title)")
            .accessibilityIdentifier(item.isSeries ? "search.catalog.episodes.\(item.imdbId)" : "search.catalog.play.\(item.imdbId)")
        }
        .contextMenu {
            if item.isSeries {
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
                Button("Sources", systemImage: "list.bullet") {
                    model.openExternalSources(
                        id: item.id,
                        imdbId: item.imdbId,
                        type: item.type,
                        title: item.title,
                        year: item.year
                    )
                }
                Button("Browse episodes", systemImage: "tv") {
                    onNavigate(.catalogTitle(item.imdbId, item.type))
                }
            } else {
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

    // MARK: - Unified Streams & Magnets

    @ViewBuilder
    private func unifiedSearchSection(forceVisible: Bool) -> some View {
        let typed = trimmedQuery
        let asked = model.unifiedSearchQuery == typed
        let hasUnifiedHits: Bool = {
            guard asked, let res = model.unifiedSearchResult else { return false }
            return !res.peartubeHits.isEmpty || !res.candidates.isEmpty
        }()

        if forceVisible || hasUnifiedHits {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Streams & Magnets")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer()
                    if typed.count >= 2 && !model.unifiedSearchBusy {
                        Button("Refresh") {
                            Task { await model.searchUnifiedStreams(typed) }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                        .accessibilityIdentifier("search.askUnified")
                    }
                }

                if model.unifiedSearchBusy && model.unifiedSearchResult == nil {
                    HStack(spacing: 8) {
                        ProgressView().tint(PTColor.brand)
                        Text("Searching streams & magnets…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.vertical, 6)
                } else if let err = model.unifiedSearchError, !err.isEmpty {
                    Text(err)
                        .font(.subheadline)
                        .foregroundStyle(PTColor.bad)
                } else if let res = model.unifiedSearchResult, asked {
                    if res.peartubeHits.isEmpty && res.candidates.isEmpty {
                        Text("No PearTube streams or magnet links matched \"\(typed)\".")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    } else {
                        ForEach(res.peartubeHits.prefix(8)) { hit in
                            if let entry = hit.entry {
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        HStack(spacing: 6) {
                                            badgePill("PearTube", tint: PTColor.ok)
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
                                    Button("Play") { model.play(entry) }
                                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                        .accessibilityIdentifier("search.unified.peartube.play.\(entry.key)")
                                }
                                .padding(12)
                                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                            } else if let gHit = hit.globalHit {
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 3) {
                                        badgePill("PearTube P2P", tint: PTColor.brandRing)
                                        Text(gHit.title)
                                            .font(.subheadline.weight(.semibold))
                                            .foregroundStyle(PTColor.ink)
                                            .lineLimit(2)
                                        Text("\(bytes(gHit.size)) · \(plural(max(1, gHit.relays), "relay", "relays"))")
                                            .font(.caption)
                                            .foregroundStyle(PTColor.dim)
                                    }
                                    Spacer(minLength: 8)
                                    Button("Play") { Task { await model.openURI(gHit.magnetUrl) } }
                                        .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                        .disabled(gHit.magnetUrl.isEmpty)
                                        .accessibilityIdentifier("search.unified.global.play.\(gHit.id)")
                                }
                                .padding(12)
                                .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
                            }
                        }

                        ForEach(res.candidates.prefix(15)) { candidate in
                            let meta = ExternalSourcesRequest(
                                mediaId: res.id.isEmpty ? nil : res.id,
                                imdbId: res.imdbId.isEmpty ? nil : res.imdbId,
                                type: res.type.isEmpty ? "movie" : res.type,
                                title: candidate.title,
                                year: nil,
                                season: res.season,
                                episode: res.episode,
                                query: typed
                            )
                            ExternalCandidateCardView(
                                candidate: candidate,
                                homeRelayConfigured: res.homeRelayConfigured,
                                meta: meta,
                                model: model,
                                identifierPrefix: "search.unified.candidate"
                            )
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
        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(group.folderName)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(2)
                    Text(soulseekMetaLine(group))
                        .font(.caption)
                        .foregroundStyle(PTColor.dim)
                        .lineLimit(2)
                }
                Spacer(minLength: 8)
                Text(group.slots && group.queue == 0 ? "Ready" : (group.queue > 0 ? "Queue \(group.queue)" : "Peer"))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(group.slots && group.queue == 0 ? PTColor.ok : PTColor.dim)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(PTColor.raised, in: Capsule())
            }

            HStack(spacing: 8) {
                Button {
                    let filePayloads: [[String: Any]] = group.files.compactMap { f in
                        guard let name = f.filename else { return nil }
                        var d: [String: Any] = ["filename": name]
                        if let sz = f.size, sz > 0 { d["size"] = Int64(sz) }
                        return d
                    }
                    Task {
                        await model.mirrorSoulseekAlbum(
                            stateKey: stateKey,
                            peer: group.peer,
                            files: filePayloads,
                            title: group.folderName
                        )
                    }
                } label: {
                    saveButtonLabel("Save album", state: state)
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(state == .saving)
                .accessibilityIdentifier("source.soulseek.save.\(group.peer)")

                Button("Browse shelf") {
                    onNavigate(.shelf(group.peer))
                }
                .buttonStyle(PTQuietButtonStyle(compact: true))
                .accessibilityIdentifier("source.soulseek.browse.\(group.peer)")

                Spacer()
            }

            inlineErrorView(state)
        }
        .padding(12)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
    }

    private func soulseekMetaLine(_ group: SoulseekAlbumGroup) -> String {
        var parts: [String] = [group.peer, plural(group.files.count, "track", "tracks")]
        if !group.qualityLabel.isEmpty { parts.append(group.qualityLabel) }
        if group.totalSize > 0 { parts.append(bytes(group.totalSize)) }
        return parts.joined(separator: " · ")
    }

    private func youtubeCard(_ item: SourceCandidate) -> some View {
        let state = model.saveStates[item.id] ?? .idle
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Button {
                    Task { await model.playSourceCandidate(item, source: .youtube, audioOnly: false) }
                } label: {
                    HStack(spacing: 12) {
                        sourceThumb(item.thumbnail)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Text(mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: "YouTube"))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("source.youtube.play.\(item.videoId ?? item.id)")

                Menu {
                    Button("Play now", systemImage: "play.fill") {
                        Task { await model.playSourceCandidate(item, source: .youtube, audioOnly: false) }
                    }
                    Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") {
                        Task { await model.mirrorYouTubeTrack(item) }
                    }
                    .disabled(state == .saving)
                } label: {
                    rowTrailingIcon(state: state)
                }
                .accessibilityLabel("Options for \(item.title)")
                .accessibilityIdentifier("source.youtube.save.\(item.videoId ?? item.id)")
            }
            inlineErrorView(state)
            PTDivider()
        }
    }

    private func soundcloudCard(_ item: SourceCandidate) -> some View {
        let state = model.saveStates[item.id] ?? .idle
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Button {
                    Task { await model.playSourceCandidate(item, source: .soundcloud, audioOnly: true) }
                } label: {
                    HStack(spacing: 12) {
                        sourceThumb(item.thumbnail)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Text(mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: "SoundCloud"))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("source.soundcloud.play.\(item.trackId ?? item.id)")

                Menu {
                    Button("Play now", systemImage: "play.fill") {
                        Task { await model.playSourceCandidate(item, source: .soundcloud, audioOnly: true) }
                    }
                    Button(state == .saving ? "Saving…" : "Save to library", systemImage: "arrow.down.circle") {
                        Task { await model.mirrorSoundCloudTrack(item) }
                    }
                    .disabled(state == .saving)
                } label: {
                    rowTrailingIcon(state: state)
                }
                .accessibilityLabel("Options for \(item.title)")
                .accessibilityIdentifier("source.soundcloud.save.\(item.trackId ?? item.id)")
            }
            inlineErrorView(state)
            PTDivider()
        }
    }

    private func rumbleCard(_ item: SourceCandidate) -> some View {
        let videoState = model.saveStates["\(item.id):video"] ?? .idle
        let audioState = model.saveStates["\(item.id):audio"] ?? .idle
        let displayState: InlineSaveState = videoState != .idle ? videoState : audioState
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 12) {
                Button {
                    Task { await model.playSourceCandidate(item, source: .rumble, audioOnly: false) }
                } label: {
                    HStack(spacing: 12) {
                        sourceThumb(item.thumbnail)
                        VStack(alignment: .leading, spacing: 3) {
                            Text(item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Text(mediaMetaLine(author: item.displayAuthor, duration: item.length, extra: "Rumble"))
                                .font(.caption)
                                .foregroundStyle(PTColor.dim)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(model.externalPlayBusy)
                .accessibilityIdentifier("source.rumble.play.\(item.rumbleId ?? item.id)")

                Menu {
                    Button("Play now", systemImage: "play.fill") {
                        Task { await model.playSourceCandidate(item, source: .rumble, audioOnly: false) }
                    }
                    Button("Save video", systemImage: "film") {
                        Task { await model.mirrorRumbleItem(item, audio: false) }
                    }
                    .disabled(videoState == .saving)
                    Button("Save audio", systemImage: "music.note") {
                        Task { await model.mirrorRumbleItem(item, audio: true) }
                    }
                    .disabled(audioState == .saving)
                } label: {
                    rowTrailingIcon(state: displayState)
                }
                .accessibilityLabel("Options for \(item.title)")
                .accessibilityIdentifier("source.rumble.saveVideo.\(item.rumbleId ?? item.id)")
            }
            inlineErrorView(videoState)
            inlineErrorView(audioState)
            PTDivider()
        }
    }

    @ViewBuilder
    private func rowTrailingIcon(state: InlineSaveState) -> some View {
        Group {
            if state == .saving {
                ProgressView().controlSize(.mini).tint(PTColor.brandHover)
            } else if case .saved = state {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(PTColor.ok)
            } else {
                Image(systemName: "ellipsis")
                    .foregroundStyle(PTColor.dim)
            }
        }
        .frame(width: 34, height: 40)
    }

    @ViewBuilder
    private func sourceThumb(_ raw: String?, width: CGFloat = 56, height: CGFloat = 42) -> some View {
        let resolvedURL: URL? = {
            guard let raw, !raw.isEmpty else { return nil }
            if raw.hasPrefix("/") {
                return model.apiBaseURL?.appendingPathComponent(String(raw.dropFirst()))
            }
            return URL(string: raw)
        }()
        if let resolvedURL {
            AsyncImage(url: resolvedURL) { phase in
                if case .success(let img) = phase {
                    img.resizable().scaledToFill()
                } else {
                    PTColor.raised
                }
            }
            .frame(width: width, height: height)
            .clipShape(RoundedRectangle(cornerRadius: 6))
        } else {
            RoundedRectangle(cornerRadius: 6)
                .fill(PTColor.raised)
                .frame(width: width, height: height)
                .overlay(Image(systemName: "play.rectangle").font(.caption).foregroundStyle(PTColor.dim))
        }
    }

    private func mediaMetaLine(author: String, duration: Double?, extra: String) -> String {
        var parts: [String] = []
        if !author.isEmpty { parts.append(author) }
        if let duration, duration > 0 { parts.append(clock(duration * 1000)) }
        if !extra.isEmpty { parts.append(extra) }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private func saveButtonLabel(_ title: String, state: InlineSaveState) -> some View {
        switch state {
        case .saving:
            HStack(spacing: 6) {
                ProgressView().controlSize(.mini)
                Text("Saving…")
            }
        case .saved(let msg):
            Label(msg, systemImage: "checkmark")
        case .idle, .failed:
            Text(title)
        }
    }

    @ViewBuilder
    private func inlineErrorView(_ state: InlineSaveState) -> some View {
        if case .failed(let message) = state {
            Text(message)
                .font(.caption)
                .foregroundStyle(PTColor.bad)
        }
    }

    // MARK: - On other relays

    @ViewBuilder
    private func onOtherRelaysSection(forceVisible: Bool) -> some View {
        let typed = trimmedQuery
        let asked = model.globalQuery == typed
        if forceVisible || (asked && !model.globalRows.isEmpty) {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("On other relays")
                        .font(.title3.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    Spacer()
                    if typed.count >= 2 && (!asked || !model.globalBusy) {
                        Button(asked ? "Ask again" : "Ask other relays") {
                            Task { await model.searchGlobal(typed) }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                        .accessibilityIdentifier("search.askRelays")
                    }
                }

                if let err = model.globalError {
                    Text(err).font(.subheadline).foregroundStyle(PTColor.bad)
                } else if asked && model.globalRows.isEmpty {
                    HStack(spacing: 8) {
                        if model.globalBusy { ProgressView().tint(PTColor.brand) }
                        Text(model.globalBusy ? "Asking relays…" : "No relay has it yet.")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                } else if asked {
                    VStack(spacing: 0) {
                        ForEach(model.globalRows, id: \.selfKey) { row in
                            let relays = Int(row.number("relays"))
                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(row.string("title"))
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(PTColor.ink)
                                        .lineLimit(2)
                                    Text("\(bytes(row.number("size"))) · \(plural(relays, "relay", "relays"))")
                                        .font(.caption)
                                        .foregroundStyle(PTColor.dim)
                                }
                                Spacer()
                                Button("Play") {
                                    Task { await model.openURI(row.string("magnetUrl")) }
                                }
                                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                                .accessibilityIdentifier("global.play.\(row.selfKey)")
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
        return shelf.folders.filter { folder in
            folder.name.localizedCaseInsensitiveContains(q)
                || folder.path.localizedCaseInsensitiveContains(q)
                || folder.files.contains { $0.leafName.localizedCaseInsensitiveContains(q) }
        }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    Text(peer)
                        .font(.title2.weight(.bold))
                        .foregroundStyle(PTColor.ink)
                    if let shelf {
                        Text("\(plural(shelf.folders.count, "album", "albums")) · \(plural(shelf.tracks, "track", "tracks")) · \(bytes(shelf.size))")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    } else {
                        Text("Soulseek peer shelf")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                }

                if shelf != nil {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(PTColor.dim)
                        TextField("Filter shelf…", text: $filterText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .foregroundStyle(PTColor.ink)
                            .accessibilityIdentifier("shelf.filter")
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 10)
                    .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.control))
                    .overlay(RoundedRectangle(cornerRadius: PTRadius.control).strokeBorder(PTColor.line, lineWidth: 1))
                }

                if loading {
                    HStack(spacing: 10) {
                        ProgressView().tint(PTColor.brand)
                        Text("Browsing \(peer)'s shelf…")
                            .font(.subheadline)
                            .foregroundStyle(PTColor.dim)
                    }
                    .padding(.vertical, 24)
                } else if let error {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(error)
                            .font(.subheadline)
                            .foregroundStyle(PTColor.bad)
                        Button("Try again") {
                            Task { await load(refresh: true) }
                        }
                        .buttonStyle(PTQuietButtonStyle(compact: true))
                    }
                    .padding(.vertical, 12)
                } else if filteredFolders.isEmpty {
                    Text(filterText.isEmpty ? "\(peer) has no shared audio files right now." : "No folders match \"\(filterText)\".")
                        .font(.subheadline)
                        .foregroundStyle(PTColor.dim)
                        .padding(.vertical, 16)
                } else {
                    ForEach(filteredFolders) { folder in
                        shelfFolderCard(folder)
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 120)
        }
        .background(PTColor.bg)
        .navigationTitle("Shelf")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    Task { await load(refresh: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(loading)
                .accessibilityIdentifier("shelf.refresh")
            }
        }
        .task(id: peer) {
            await load(refresh: false)
        }
    }

    private func shelfFolderCard(_ folder: SoulseekFolder) -> some View {
        let stateKey = "shelf:\(peer)|\(folder.id)"
        let state = model.saveStates[stateKey] ?? .idle
        let expanded = expandedFolders.contains(folder.id)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                Button {
                    if expanded { expandedFolders.remove(folder.id) }
                    else { expandedFolders.insert(folder.id) }
                } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(folder.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(PTColor.ink)
                            .multilineTextAlignment(.leading)
                        Text(folderMetaLine(folder))
                            .font(.caption)
                            .foregroundStyle(PTColor.dim)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .buttonStyle(.plain)

                Button {
                    let payloads: [[String: Any]] = folder.files.map { f in
                        var d: [String: Any] = ["filename": f.filename]
                        if f.size > 0 { d["size"] = Int64(f.size) }
                        return d
                    }
                    Task {
                        await model.mirrorSoulseekAlbum(
                            stateKey: stateKey,
                            peer: peer,
                            files: payloads,
                            title: folder.name
                        )
                    }
                } label: {
                    switch state {
                    case .saving:
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text("Saving…")
                        }
                    case .saved(let msg):
                        Label(msg, systemImage: "checkmark")
                    case .idle, .failed:
                        Text("Save album")
                    }
                }
                .buttonStyle(PTPrimaryButtonStyle(compact: true))
                .disabled(state == .saving)
                .accessibilityIdentifier("shelf.save.\(folder.name)")
            }

            if case .failed(let message) = state {
                Text(message)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            }

            if expanded {
                PTDivider()
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(folder.files) { file in
                        HStack(spacing: 8) {
                            Text(file.leafName)
                                .font(.caption)
                                .foregroundStyle(PTColor.ink)
                                .lineLimit(1)
                            Spacer()
                            if file.size > 0 {
                                Text(bytes(file.size))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(PTColor.dim)
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(PTColor.surface, in: RoundedRectangle(cornerRadius: PTRadius.card))
        .overlay(RoundedRectangle(cornerRadius: PTRadius.card).strokeBorder(PTColor.line, lineWidth: 1))
    }

    private func folderMetaLine(_ folder: SoulseekFolder) -> String {
        var parts: [String] = [plural(folder.files.count, "track", "tracks")]
        if !folder.qualityLabel.isEmpty { parts.append(folder.qualityLabel) }
        if folder.totalSize > 0 { parts.append(bytes(folder.totalSize)) }
        return parts.joined(separator: " · ")
    }

    private func load(refresh: Bool) async {
        loading = true
        error = nil
        do {
            shelf = try await model.browseSoulseekShelf(peer: peer, refresh: refresh)
        } catch {
            self.error = error.localizedDescription
        }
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

    private var extractedInput: String? {
        extractSharedURL(from: link)
    }

    private var looksLikeWebURL: Bool {
        guard let extractedInput else { return false }
        return isHTTPURL(extractedInput)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("SoundCloud, YouTube, Rumble, peartube://… or 64-hex key", text: $link, axis: .vertical)
                        .lineLimit(1...4)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .accessibilityIdentifier("add.linkField")

                    HStack(spacing: 12) {
                        if looksLikeWebURL {
                            Button {
                                guard let target = extractedInput else { return }
                                Task { await model.identifyURL(target) }
                            } label: {
                                if model.identifyBusy {
                                    HStack(spacing: 6) {
                                        ProgressView().controlSize(.mini)
                                        Text("Identifying…")
                                    }
                                } else {
                                    Text("Identify link")
                                }
                            }
                            .buttonStyle(PTQuietButtonStyle(compact: true))
                            .disabled(model.identifyBusy)
                            .accessibilityIdentifier("add.identify")
                        } else {
                            Button("Open link") {
                                let target = extractedInput ?? link
                                Task { await model.openURI(target) }
                            }
                            .buttonStyle(PTPrimaryButtonStyle(compact: true))
                            .disabled(link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy)
                            .accessibilityIdentifier("add.open")
                        }

                        Spacer()

                        Button {
                            dismiss()
                            model.showScanner = true
                        } label: {
                            Label("Scan QR", systemImage: "qrcode.viewfinder")
                        }
                        .accessibilityIdentifier("add.scan")
                    }
                } header: {
                    Text("Paste a link or channel key")
                } footer: {
                    Text("Share links from SoundCloud, YouTube, Rumble, or direct media files to save them directly on this device.")
                }

                // Identify preview card for http(s) links
                if looksLikeWebURL {
                    if model.identifyBusy {
                        Section("Preview") {
                            HStack(spacing: 10) {
                                ProgressView().tint(PTColor.brand)
                                Text("Reading link details…")
                                    .font(.subheadline)
                                    .foregroundStyle(PTColor.dim)
                            }
                            .padding(.vertical, 4)
                        }
                    } else if let err = model.identifyError {
                        Section("Preview") {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(err)
                                    .font(.subheadline)
                                    .foregroundStyle(PTColor.bad)
                                Button("Retry") {
                                    if let target = extractedInput {
                                        Task { await model.identifyURL(target) }
                                    }
                                }
                                .buttonStyle(PTQuietButtonStyle(compact: true))
                            }
                        }
                    } else if let preview = model.identifyResult {
                        Section("Preview") {
                            HStack(spacing: 8) {
                                Text(preview.siteBadge)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(PTColor.brandRing)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 4)
                                    .background(PTColor.brand.opacity(0.18), in: Capsule())
                                if let dur = preview.duration, dur > 0 {
                                    Text(clock(dur * 1000))
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(PTColor.dim)
                                }
                                if let sz = preview.size, sz > 0 {
                                    Text(bytes(sz))
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(PTColor.dim)
                                }
                                Spacer()
                            }

                            TextField("Title", text: $editTitle)
                                .accessibilityIdentifier("add.preview.title")
                            TextField("Artist (optional)", text: $editArtist)
                                .accessibilityIdentifier("add.preview.artist")
                            Toggle("Audio only", isOn: $audioOnly)
                                .accessibilityIdentifier("add.preview.audioOnly")

                            Button {
                                guard let target = extractedInput else { return }
                                saving = true
                                Task {
                                    let ok = await model.acquireURL(
                                        url: target,
                                        id: preview.match?.id ?? preview.id,
                                        title: editTitle.isEmpty ? preview.title : editTitle,
                                        page: preview.isPage,
                                        audioOnly: audioOnly,
                                        artist: editArtist
                                    )
                                    saving = false
                                    if ok {
                                        link = ""
                                        editTitle = ""
                                        editArtist = ""
                                        model.resetIdentify()
                                    }
                                }
                            } label: {
                                HStack {
                                    Spacer()
                                    if saving { ProgressView().controlSize(.small) }
                                    Text(saving ? "Adding…" : "Save to library").bold()
                                    Spacer()
                                }
                            }
                            .buttonStyle(PTPrimaryButtonStyle())
                            .disabled(saving || editTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            .accessibilityIdentifier("add.save")
                        }
                    }
                }

                // Active & recent jobs
                if !model.jobs.isEmpty {
                    Section("Downloads & saves") {
                        ForEach(model.jobs) { job in
                            jobRow(job)
                        }
                    }
                }

                Section("More") {
                    Button {
                        dismiss()
                        model.showSettings = true
                    } label: {
                        Label("Channels & network settings", systemImage: "gearshape")
                    }
                    .accessibilityIdentifier("add.openSettings")
                }
            }
            .navigationTitle("Add to library")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("add.close")
                }
            }
        }
        .presentationDetents([.large])
        .onAppear {
            consumePendingURL()
            if let existing = model.identifyResult {
                applyPreview(existing)
            }
            Task { await model.refreshJobs(silent: true) }
        }
        .onChange(of: model.pendingAddURL) { _, _ in
            consumePendingURL()
        }
        .onChange(of: model.identifyResult) { _, next in
            if let next { applyPreview(next) }
        }
        .task(id: link) {
            guard let target = extractedInput, isHTTPURL(target) else {
                if !looksLikeWebURL && !model.identifyURLString.isEmpty {
                    model.resetIdentify()
                }
                return
            }
            if model.identifyURLString == target && (model.identifyBusy || model.identifyResult != nil) {
                return
            }
            try? await Task.sleep(for: .milliseconds(450))
            guard !Task.isCancelled else { return }
            await model.identifyURL(target)
        }
    }

    private func consumePendingURL() {
        guard let pending = model.pendingAddURL, !pending.isEmpty else { return }
        link = pending
        model.pendingAddURL = nil
    }

    private func applyPreview(_ preview: IdentifyResult) {
        let matchedTitle = preview.match.flatMap { $0.title.isEmpty ? nil : $0.title }
        editTitle = matchedTitle ?? preview.music?.title ?? preview.title
        editArtist = preview.music?.artist ?? preview.author
        audioOnly = preview.audioOnly
    }

    private func jobRow(_ job: AcquireJob) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(job.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(PTColor.ink)
                        .lineLimit(2)
                    Text(jobMetaLine(job))
                        .font(.caption)
                        .foregroundStyle(job.isFailed ? PTColor.bad : (job.isDone ? PTColor.ok : PTColor.dim))
                }
                Spacer(minLength: 8)
                if job.isFailed && (job.retryable || job.plugin.lowercased() == "soulseek") {
                    Button("Retry") {
                        Task { await model.retryJob(job.jobId) }
                    }
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(PTColor.brand)
                    .accessibilityIdentifier("job.retry.\(job.jobId)")
                }
                Button(job.isActive ? "Cancel" : "Dismiss", role: job.isActive ? .destructive : nil) {
                    Task { await model.cancelOrDismissJob(job.jobId) }
                }
                .font(.caption.weight(.medium))
                .accessibilityIdentifier("job.action.\(job.jobId)")
            }

            if job.isActive {
                if let progress = job.progress {
                    ProgressView(value: progress)
                        .tint(PTColor.brand)
                } else {
                    ProgressView()
                        .tint(PTColor.brand)
                }
            }

            if let err = job.error, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(PTColor.bad)
            } else if let note = job.note, !note.isEmpty {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(PTColor.dim)
            }
        }
        .padding(.vertical, 4)
    }

    private func jobMetaLine(_ job: AcquireJob) -> String {
        var parts: [String] = [job.sourceBadge, job.statusLabel]
        if let count = job.fileCount, count > 1, let idx = job.fileIndex {
            parts.append("Track \(idx)/\(count)")
        }
        if let total = job.total, total > 0 {
            parts.append("\(bytes(job.bytes)) / \(bytes(total))")
        } else if job.bytes > 0 {
            parts.append(bytes(job.bytes))
        }
        if job.speed > 0 && job.isActive {
            parts.append("\(bytes(job.speed))/s")
        }
        return parts.joined(separator: " · ")
    }
}
