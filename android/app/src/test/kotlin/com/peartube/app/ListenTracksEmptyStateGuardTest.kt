package com.peartube.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

// The Tracks tab lists only the library. With no songs it shows an empty state, never Discover suggestions,
// which once filled it with built-in "Essential" picks that looked like the user's own songs. The tab is
// Compose code and JVM unit tests have no Compose runtime, so this guard reads the tab's branch in the source.
class ListenTracksEmptyStateGuardTest {
    private fun tracksTabSource(): String {
        val file = listOf(
            "src/main/kotlin/com/peartube/app/ui/ListenScreens.kt",
            "app/src/main/kotlin/com/peartube/app/ui/ListenScreens.kt",
            "android/app/src/main/kotlin/com/peartube/app/ui/ListenScreens.kt",
        ).map(::File).firstOrNull { it.isFile } ?: error("Could not locate ListenScreens.kt from ${File(".").absolutePath}")
        val src = file.readText()
        val start = src.indexOf("ListenTab.Tracks -> {")
        assertTrue("ListenScreens.kt must have a ListenTab.Tracks branch", start >= 0)
        // The branch is the last one in the tab switch; the next top-level declaration ends it.
        val end = Regex("\n@").find(src, start)?.range?.first ?: src.length
        return src.substring(start, end)
    }

    @Test
    fun tracksTabNeverListsDiscoverSuggestions() {
        val tracks = tracksTabSource()
        for (suggestion in listOf("musicDiscover", "SuggestedSong", "playSuggestedSongsList")) {
            assertFalse("The Tracks tab must not read Discover suggestions ($suggestion)", tracks.contains(suggestion))
        }
    }

    @Test
    fun emptyTracksTabOffersExploreMusic() {
        val tracks = tracksTabSource()
        assertTrue("The Tracks tab needs its empty state", tracks.contains("\"No songs in your library yet\""))
        assertTrue("The empty state must offer Explore music", tracks.contains("\"Explore music\""))
        assertTrue("Explore music must open For You", tracks.contains("model.listenTab.value = ListenTab.ForYou"))
    }
}
