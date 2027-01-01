package com.peartube.app

enum class Room(val label: String) {
    Music("Music"),
    Watch("Watch"),
    Creators("Creators"),
    Search("Search"),
}

enum class HomeScope(val label: String) {
    All("All"),
    Music("Music"),
    Watch("Watch"),
}

enum class LibrarySubTab(val label: String) {
    Movies("Movies"),
    Series("TV Shows"),
    Videos("Videos"),
}

enum class WatchFilter(val label: String) {
    All("All"),
    Movies("Movies"),
    Series("TV Shows"),
    Clips("Clips"),
}

enum class ListenTab(val label: String) {
    ForYou("For You"),
    Liked("Liked"),
    Albums("Albums"),
    Artists("Artists"),
    Tracks("Tracks"),
}

enum class SearchScope(val label: String) {
    Top("All"),
    MoviesTv("Movies & TV"),
    Videos("Videos"),
    Music("Music"),
    Lossless("Lossless"),
    Creators("Creators"),
    Library("Library"),
    Sources("Sources"),
    Relays("Relays"),
    ;

    companion object {
        val primaryTabs: List<SearchScope> = listOf(Top, MoviesTv, Videos, Music, Lossless, Creators, Library)
    }
}

sealed interface Screen {
    data object Main : Screen
    data class AlbumDetail(val albumKey: String) : Screen
    data class ArtistDetail(val artistKey: String) : Screen
    data class ExternalArtistDetail(
        val browseId: String,
        val name: String,
        val artUrl: String = "",
    ) : Screen
    data class ExternalAlbumDetail(
        val browseId: String,
        val title: String,
        val artist: String = "",
        val artUrl: String = "",
    ) : Screen
    data class TitleDetail(val titleKey: String) : Screen
    data class WatchSeeAll(val kind: LibraryKind) : Screen
    data class ShelfDetail(val peer: String) : Screen
    data class SoulseekBrowser(val initialQuery: String = "") : Screen
    data class ExternalVideo(
        val url: String,
        val source: String = "",
        val title: String = "",
    ) : Screen
    data class CreatorChannel(
        val url: String,
        val source: String = "",
        val name: String = "",
        val creatorId: String = "",
    ) : Screen
    data class CatalogShelfBrowse(
        val shelfId: String,
        val title: String,
        val type: String,
        val list: String = "top",
        val genre: String = "",
    ) : Screen
    data object MusicPlayerFull : Screen
    data object LikedSongs : Screen
    data object Network : Screen
    data object Settings : Screen
    data class Play(val entry: Entry, val startPositionMs: Long? = null) : Screen
}

sealed interface PeekTarget {
    data class LibraryTitle(val tile: LibraryTile) : PeekTarget
    data class LibraryAlbum(val album: LibraryTile) : PeekTarget
    data class DiscoverCinema(val item: CinemaDiscoverItem) : PeekTarget
    data class DiscoverVideo(val video: ExternalVideoPick) : PeekTarget
    data class DiscoverAlbum(val album: SuggestedAlbum) : PeekTarget
}

data class TrackMenuTarget(
    val title: String,
    val artist: String,
    val artistBrowseId: String = "",
    val album: String = "",
    val albumBrowseId: String = "",
    val albumKey: String = "",
    val videoId: String = "",
    val entryKey: String = "",
    val durationText: String = "",
    val playsText: String = "",
    val artUrl: String = "",
    val inLibrary: Boolean = false,
    val isExternal: Boolean = true,
    val savedRecord: SavedSongRecord? = null,
    val ytmSong: YtmSongItem? = null,
    val localTrack: TrackItem? = null,
)
