package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

// Reached by name, so this file also compiles where the four rooms do not exist yet.
private val roomNav: Any? = runCatching { Class.forName("com.peartube.app.RoomNav").getField("INSTANCE").get(null) }.getOrNull()

private fun nav(name: String, vararg args: Any?): Any? {
    assertNotNull("the rooms have their navigation rules", roomNav)
    return roomNav!!.javaClass.methods.single { it.name == name }.invoke(roomNav, *args)
}

private fun room(name: String): Room {
    val room = Room.entries.firstOrNull { it.name == name }
    assertNotNull("there is a $name room", room)
    return room!!
}

/** The four rooms, the room saved by an older app, each room's tabs, and Back inside a room. */
class RoomNavTest {
    @Test fun theBarHasFourRoomsWithMusicFirst() {
        assertEquals(
            listOf("Music" to "Music", "Watch" to "Watch", "Creators" to "Creators", "Search" to "Search"),
            Room.entries.map { it.name to it.label },
        )
    }

    @Test fun aRoomSavedByAnOlderAppOpensItsNewHome() {
        val opens = listOf("Home", "Listen", "Library", "Discover", "Watch", "Search", "Music", "Creators", "listen", "Lounge", "", null)
            .associateWith { (nav("savedRoom", it) as Enum<*>).name }
        assertEquals(
            mapOf(
                "Home" to "Music",
                "Listen" to "Music",
                "Library" to "Music",
                "Discover" to "Watch",
                "Watch" to "Watch",
                "Search" to "Search",
                "Music" to "Music",
                "Creators" to "Creators",
                "listen" to "Music",
                "Lounge" to "Music",
                "" to "Music",
                null to "Music",
            ),
            opens,
        )
    }

    @Test fun eachRoomHasItsTwoTabsAndSearchHasNone() {
        val tabs = listOf("Music", "Watch", "Creators", "Search").associateWith { nav("tabs", room(it)) }
        assertEquals(
            mapOf(
                "Music" to listOf("Home", "Library"),
                "Watch" to listOf("Home", "My list"),
                "Creators" to listOf("Feed", "Following"),
                "Search" to emptyList<String>(),
            ),
            tabs,
        )
    }

    @Test fun backReturnsToTheFirstTabThenToMusicThenLeaves() {
        fun back(name: String, tab: Int) = (nav("back", room(name), tab) as Enum<*>).name
        assertEquals("Watch › My list goes back to Watch › Home", "FirstTab", back("Watch", 1))
        assertEquals("Music › Library goes back to Music › Home", "FirstTab", back("Music", 1))
        assertEquals("Creators › Following goes back to Creators › Feed", "FirstTab", back("Creators", 1))
        assertEquals("Watch › Home goes back to Music", "DefaultRoom", back("Watch", 0))
        assertEquals("Creators › Feed goes back to Music", "DefaultRoom", back("Creators", 0))
        assertEquals("Search goes back to Music", "DefaultRoom", back("Search", 0))
        assertEquals("Music › Home leaves, as Home did", "Leave", back("Music", 0))
    }
}
