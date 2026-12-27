import SwiftUI

// MARK: - No answer in time

/// Says plainly that nothing answered, with a way to try again and a way to the relay settings.
struct TvNoAnswerPanel: View {
    let eyebrow: String
    let title: String
    let message: String
    var takesFocus = false
    let onRetry: () -> Void
    let onAccount: () -> Void
    @FocusState private var retryFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text(eyebrow.uppercased())
                .font(.system(size: 24, weight: .bold))
                .foregroundStyle(TvColor.warn)
            Text(title)
                .font(.system(size: 46, weight: .bold))
                .foregroundStyle(TvColor.ink)
            Text(message)
                .font(.system(size: 28))
                .foregroundStyle(TvColor.dim)
            HStack(spacing: 22) {
                Button(action: onRetry) {
                    Label("Try again", systemImage: "arrow.clockwise")
                }
                .buttonStyle(TvActionPillButtonStyle())
                .focused($retryFocused)
                Button("Account", action: onAccount)
                    .buttonStyle(TvActionPillButtonStyle())
            }
            .padding(.top, 10)
        }
        .padding(40)
        .frame(maxWidth: .infinity, alignment: .leading)
        .tvPanel(fill: TvColor.surface, cornerRadius: 24)
        .focusSection()
        .onAppear {
            if takesFocus { retryFocused = true }
        }
    }
}

extension TvAppModel {
    /// Names what did not answer: the viewer's relay, or the public catalog when no relay is set.
    var noAnswerTitle: String {
        effectiveRelayUrl == nil ? "The catalog didn’t answer" : "Your relay didn’t answer"
    }

    var noAnswerAdvice: String {
        effectiveRelayUrl == nil
            ? "Check this Apple TV’s internet connection."
            : "Check that your relay is on and connected."
    }
}

// MARK: - Search Screen

struct TvSearchView: View {
    @ObservedObject var model: TvAppModel
    @ObservedObject var clock: TvClockTicker
    @FocusState private var fieldFocused: Bool

    private let quickQueries = ["Sci-Fi", "Action", "Comedy", "Thriller", "Documentary", "Animation", "4K"]

    private var matchingHistory: [TvSearchHistoryEntry] {
        TvSearchHistoryLogic.matchingSuggestions(existing: model.searchHistory, prefix: model.searchQuery)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 30) {
            searchField
                .padding(.horizontal, TvLayout.gutter)
                .padding(.top, 118)

            ScrollView(.vertical, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 36) {
                    if model.searchQuery.isEmpty {
                        recentSearches(model.searchHistory, advice: nil)
                        quickSearch
                        trending
                    } else if model.searchBusy {
                        ProgressView("Searching “\(model.searchedQuery)”…")
                            .frame(maxWidth: .infinity)
                            .padding(.top, 80)
                    } else if model.searchUnanswered {
                        TvNoAnswerPanel(
                            eyebrow: "Search unavailable",
                            title: model.noAnswerTitle,
                            message: "\(model.noAnswerAdvice) Your search is still here.",
                            takesFocus: true,
                            onRetry: { model.submitSearch() },
                            onAccount: { model.selectTab(.account) }
                        )
                        .padding(.horizontal, TvLayout.gutter)
                        recentSearches(model.searchHistory, advice: "Choose a past search or edit your words while you wait.")
                    } else {
                        if model.searchQuery != model.searchedQuery {
                            recentSearches(matchingHistory, advice: nil)
                        }
                        if !model.searchedQuery.isEmpty { results }
                    }
                }
                .padding(.bottom, 48)
            }
        }
        .ignoresSafeArea(edges: .horizontal)
    }

    private var searchField: some View {
        HStack(spacing: 18) {
            HStack(spacing: 20) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 32, weight: .medium))
                    .foregroundStyle(TvColor.dim)
                TextField("Search movies, shows, or genres…", text: $model.searchQuery)
                    .font(.system(size: 34, weight: .semibold))
                    .focused($fieldFocused)
                    .submitLabel(.search)
                    .onSubmit { model.submitSearch() }
            }
            .padding(.horizontal, 30)
            .padding(.vertical, 14)
            .tvPanel(cornerRadius: 24)

            if !model.searchQuery.isEmpty {
                Button("Search") { model.submitSearch() }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
                Button("Clear") {
                    // The button goes away. With nothing in focus, Menu would leave the app.
                    fieldFocused = true
                    model.clearSearchQuery()
                }
                    .buttonStyle(TvActionPillButtonStyle(compact: true))
            }
        }
        .focusSection()
    }

    @ViewBuilder
    private func recentSearches(_ entries: [TvSearchHistoryEntry], advice: String?) -> some View {
        if !entries.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("Recent searches on this TV")
                        .font(.system(size: 34, weight: .bold))
                        .foregroundStyle(TvColor.ink)
                    Spacer()
                    Button("Clear history", action: clearHistory)
                        .buttonStyle(TvChipButtonStyle())
                }
                .padding(.horizontal, TvLayout.gutter)
                .focusSection()
                if let advice {
                    Text(advice)
                        .font(.system(size: 28))
                        .foregroundStyle(TvColor.dim)
                        .padding(.horizontal, TvLayout.gutter)
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 24) {
                        ForEach(entries.prefix(16)) { entry in
                            Button(entry.query) { model.submitSearch(entry.query) }
                                .buttonStyle(TvActionPillButtonStyle())
                                .contextMenu {
                                    Button("Search again") { model.submitSearch(entry.query) }
                                    Button("Remove from search history") { model.removeSearchHistory(entry.query) }
                                    Button("Clear all search history", action: clearHistory)
                                }
                        }
                    }
                    .padding(.horizontal, TvLayout.gutter)
                    .padding(.vertical, 16)
                }
                .focusSection()
            }
        }
    }

    private func clearHistory() {
        fieldFocused = true
        model.clearSearchHistory()
    }

    private var quickSearch: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Quick Search")
                .font(.system(size: 34, weight: .bold))
                .foregroundStyle(TvColor.ink)
                .padding(.horizontal, TvLayout.gutter)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 14) {
                    ForEach(quickQueries, id: \.self) { term in
                        Button(term) { model.submitSearch(term) }
                            .buttonStyle(TvChipButtonStyle())
                    }
                }
                .padding(.horizontal, TvLayout.gutter)
                .padding(.vertical, 10)
            }
            .focusSection()
        }
    }

    @ViewBuilder
    private var trending: some View {
        if let shelf = model.homeShelves.first, !shelf.items.isEmpty {
            posterRow(id: "search-trending", title: "Trending Now", items: Array(shelf.items.prefix(16)))
        }
    }

    @ViewBuilder
    private var results: some View {
        let movies = model.searchResults.filter { !$0.isSeries }
        let shows = model.searchResults.filter(\.isSeries)
        if model.searchResults.isEmpty {
            VStack(spacing: 12) {
                Text("No results for “\(model.searchedQuery)”")
                    .font(.system(size: 34, weight: .bold))
                    .foregroundStyle(TvColor.ink)
                Text("Try another title, actor, or genre.")
                    .font(.system(size: 28))
                    .foregroundStyle(TvColor.dim)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 80)
        } else {
            // The words are part of the row id: a new search starts at its first card.
            if !movies.isEmpty {
                posterRow(id: "search-movies:\(model.searchedQuery)", title: "Movies", items: movies)
            }
            if !shows.isEmpty {
                posterRow(id: "search-shows:\(model.searchedQuery)", title: "TV Shows", items: shows)
            }
        }
    }

    private func posterRow(id: String, title: String, items: [TvCatalogItem]) -> some View {
        let watched = TvBrowseLogic.watchedMovieIds(model.recentlyWatched)
        let relayUrl = model.effectiveRelayUrl
        return TvPosterRow(
            id: id,
            title: title,
            items: items.map { TvPosterRowItem(catalog: $0, watched: watched, relayUrl: relayUrl) },
            size: .browse,
            captions: .below,
            onSelect: { card in
                if let item = items.first(where: { $0.id == card.id }) { model.openTitleDetail(item: item) }
            },
            actions: { card in
                items.first { $0.id == card.id }.map { model.catalogActions($0) } ?? []
            }
        )
        .id(id)
    }
}
