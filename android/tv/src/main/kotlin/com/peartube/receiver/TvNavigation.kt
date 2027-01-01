package com.peartube.receiver

import com.peartube.app.CatalogBrowseItem

enum class TvTab(val label: String) {
    Home("Home"),
    Library("Watch"),
    Listen("Listen"),
    Discover("Discover"),
    Search("Search"),
    Account("Account"),
    Providers("Providers"),
}

enum class TvLibraryFilter(val label: String) {
    Movies("Movies"),
    Shows("TV Shows"),
    Clips("Clips"),
    History("History"),
}

sealed interface TvRoute {
    data object Main : TvRoute
    data object WatchHistory : TvRoute
    data class TitleDetail(
        val imdbId: String,
        val type: String = "movie",
        val fallbackTitle: String = "",
        val year: Int? = null,
        val posterUrl: String = "",
        val backdropUrl: String = "",
        val localTileKey: String? = null,
        val initialSeason: Int? = null,
        val initialEpisode: Int? = null,
    ) : TvRoute
    data class LibraryShowDetail(val tileKey: String) : TvRoute
    data class LibraryVideoDetail(val tileKey: String) : TvRoute
    data class AlbumDetail(val tileKey: String) : TvRoute
    data class ExternalVideo(
        val url: String,
        val source: String = "",
        val fallbackTitle: String = "",
    ) : TvRoute
    data class CreatorChannel(
        val url: String,
        val source: String = "",
        val fallbackName: String = "",
        val creatorId: String = "",
    ) : TvRoute
    data class ShelfBrowse(
        val shelfId: String,
        val title: String,
        val type: String,
        val list: String = "top",
        val genre: String = "",
    ) : TvRoute
}

data class TvShelfBrowseState(
    val route: TvRoute.ShelfBrowse? = null,
    val items: List<CatalogBrowseItem> = emptyList(),
    val busy: Boolean = false,
    val loadingMore: Boolean = false,
    val hasMore: Boolean = true,
    val nextSkip: Int = 0,
    val error: String? = null,
)

sealed interface TvOverlay {
    data object None : TvOverlay
    data object CastQr : TvOverlay
    data object SourcesPicker : TvOverlay
    data object VideoQueue : TvOverlay
    data object PairApprove : TvOverlay
    data object VaultUnlock : TvOverlay
}

data class TvNavState(
    val activeTab: TvTab = TvTab.Home,
    val backStack: List<TvRoute> = listOf(TvRoute.Main),
    val overlay: TvOverlay = TvOverlay.None,
) {
    val currentRoute: TvRoute get() = backStack.lastOrNull() ?: TvRoute.Main
}
