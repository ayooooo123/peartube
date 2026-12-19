package com.peartube.app.ui

import com.peartube.app.Entry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/** Design B · Ripeness: the word and the TalkBack line for every swarm state the engine reports today. */
class RipenessTest {
    // Reached by name, so this file also compiles where the Ripeness component does not exist yet.
    private val component = runCatching { Class.forName("com.peartube.app.ui.RipenessKt") }.getOrNull()

    private fun said(state: Any?): String {
        assertNotNull("there is a ripeness for this input", state)
        fun get(name: String) = state!!.javaClass.getMethod(name).invoke(state)
        return "${get("getWord")} | ${get("getSpoken")}"
    }

    private fun of(entry: Entry): String {
        assertNotNull("the Ripeness component exists", component)
        return said(component!!.getMethod("ripenessOf", Entry::class.java).invoke(null, entry))
    }

    private fun ofAlbum(entries: List<Entry>): String {
        assertNotNull("the Ripeness component exists", component)
        return said(component!!.getMethod("ripenessOf", List::class.java).invoke(null, entries))
    }

    // Neutral test inputs: one song, 100 bytes.
    private fun song(
        local: Boolean = false,
        cached: Long = 0,
        seeders: Int = 0,
        swarm: String = "discovering",
    ) = Entry(
        key = "k", id = "", title = "Song 1", size = 100, sha256 = "sha", local = local, cachedBytes = cached,
        streamUrl = "", seeders = seeders, swarmState = swarm,
    )

    @Test fun aRustEngineThatSendsNoSeedersStillSaysChecking() {
        assertEquals("Checking | Still checking who has a copy.", of(song()))
        assertEquals("Checking | Still checking who has a copy.", of(song(seeders = 3)))
    }

    @Test fun aWholeCopyHereBeforeTheSwarmSettlesIsHereChecking() {
        val line = "Here · checking | On this phone. Still checking who else has a copy."
        assertEquals(line, of(song(local = true)))
        // A cache can be evicted: only a saved copy is here.
        assertEquals("a fully cached copy is not here", "Checking | Still checking who has a copy.", of(song(cached = 100)))
        assertEquals("a part cached copy is not here", "Checking | Still checking who has a copy.", of(song(cached = 99)))
    }

    @Test fun theOnlySettledCopyHereIsTheLastPear() {
        assertEquals("Last pear | Last pear. Only copy, on this phone.", of(song(local = true, swarm = "settled")))
    }

    @Test fun settledCopiesCountPeersAndThisPhone() {
        assertEquals("Ripe · 1 copy | Ripe. 1 copy to play from.", of(song(seeders = 1, swarm = "settled")))
        assertEquals("Ripe · 3 copies | Ripe. 3 copies to play from.", of(song(local = true, seeders = 2, swarm = "settled")))
    }

    @Test fun aSettledSwarmWithNoCopyIsNoneSeen() {
        assertEquals("None seen | No copies seen right now.", of(song(swarm = "settled")))
    }

    @Test fun anAlbumIsAsRipeAsItsLeastSharedSong() {
        val ripe = song(seeders = 4, swarm = "settled")
        assertEquals("Ripe · 2 copies | Ripe. 2 copies to play from.", ofAlbum(listOf(ripe, song(seeders = 2, swarm = "settled"))))
        assertEquals("Last pear | Last pear. Only copy, on this phone.", ofAlbum(listOf(ripe, song(local = true, swarm = "settled"))))
        assertEquals("None seen | No copies seen right now.", ofAlbum(listOf(ripe, song(swarm = "settled"))))
        assertEquals("Checking | Still checking who has a copy.", ofAlbum(listOf(ripe, song())))
        assertEquals(
            "Here · checking | On this phone. Still checking who else has a copy.",
            ofAlbum(listOf(song(local = true), song(local = true, swarm = "settled"))),
        )
    }
}
