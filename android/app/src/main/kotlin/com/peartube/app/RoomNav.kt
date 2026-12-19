package com.peartube.app

/** What Back does inside the rooms, once no sheet, overlay or pushed screen is open. */
enum class RoomBack {
    /** On a room's second tab: return to its first tab. */
    FirstTab,

    /** On another room's first tab: go to the default room. */
    DefaultRoom,

    /** On the default room's first tab: leave the app, as the system does. */
    Leave,
}

/** The four rooms' tabs, the saved-room migration and Back between rooms. */
object RoomNav {
    val DEFAULT_ROOM = Room.Music

    /** The tab labels under a room's header, in order; Search has none. */
    fun tabs(room: Room): List<String> = when (room) {
        Room.Music -> listOf("Home", "Library")
        Room.Watch -> listOf("Home", "My list")
        Room.Creators -> listOf("Feed", "Following")
        Room.Search -> emptyList()
    }

    /**
     * The room to open from the name saved in ui-prefs. Saved names from before the four rooms move to their
     * new home: Home, Listen and Library open Music; Discover opens Watch. Anything unknown opens Music.
     */
    fun savedRoom(name: String?): Room = when (name?.trim()?.lowercase()) {
        "music", "home", "listen", "library" -> Room.Music
        "watch", "discover" -> Room.Watch
        "creators" -> Room.Creators
        "search" -> Room.Search
        else -> DEFAULT_ROOM
    }

    fun back(room: Room, tab: Int): RoomBack = when {
        tab > 0 -> RoomBack.FirstTab
        room != DEFAULT_ROOM -> RoomBack.DefaultRoom
        else -> RoomBack.Leave
    }
}
