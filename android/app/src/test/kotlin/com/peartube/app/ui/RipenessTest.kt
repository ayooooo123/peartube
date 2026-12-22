package com.peartube.app.ui

import com.peartube.app.Entry
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.TileItem
import com.peartube.app.tileStateLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Design B · Ripeness, the pure rules: the word and the TalkBack line for every swarm state the engine reports today.
 * On main this fails only because the rules do not exist; MusicRoomTest and RoomsCaptureTest are the behaviour checks.
 */
class RipenessTest {
    // By name, so this file compiles on main, where neither the rules nor the Ripeness type exist.
    private fun rule(file: String, name: String, vararg args: Any): Any? {
        val method = runCatching { Class.forName("com.peartube.app.ui.$file") }.getOrNull()?.methods?.firstOrNull { m ->
            m.name == name && m.parameterCount == args.size && m.parameterTypes.zip(args).all { (type, arg) -> type.isInstance(arg) }
        }
        assertNotNull("the $name rule exists", method)
        return method!!.invoke(null, *args)
    }

    private fun said(state: Any?): String? = state?.let {
        fun get(name: String) = it.javaClass.getMethod(name).invoke(it)
        "${get("getWord")} | ${get("getSpoken")}"
    }

    private fun of(entry: Entry) = said(rule("RipenessKt", "ripenessOf", entry))
    private fun ofAlbum(entries: List<Entry>) = said(rule("RipenessKt", "ripenessOf", entries))
    private fun musicRipeness(entry: Entry) = rule("ListenScreensKt", "musicRipeness", entry)
    private fun albumRipeness(album: LibraryTile) =
        rule("ListenScreensKt", "albumRipeness", album, tileStateLabel(album).first)

    // Neutral test inputs: one song, 100 bytes.
    private fun song(
        local: Boolean = false,
        cached: Long = 0,
        seeders: Int = 0,
        swarm: String = "discovering",
        open: Boolean = true,
    ) = Entry(
        key = "k", id = "", title = "Song 1", size = 100, sha256 = "sha", local = local, cachedBytes = cached,
        streamUrl = "", seeders = seeders, swarmState = swarm, healthOpen = open,
    )

    @Test fun aTitleWithNoRunningLookupMakesNoClaim() {
        // Engines without the 'idle' state report 'discovering' for a closed file, which has no lookup.
        assertNull("a closed file", of(song(open = false)))
        for (state in listOf("idle", "", "later")) {
            assertNull("state '$state'", of(song(seeders = 3, swarm = state)))
            assertEquals("saved, state '$state'", "Here | On this phone.", of(song(local = true, seeders = 3, swarm = state)))
        }
        val ripe = song(seeders = 4, swarm = "settled")
        assertNull("an album with a resting song", ofAlbum(listOf(ripe, song(open = false))))
        assertEquals("a saved album", "Here | On this phone.", ofAlbum(listOf(song(local = true, open = false))))
    }

    @Test fun aRustEngineThatSendsNoSeedersStillSaysChecking() {
        assertEquals("Checking | Still checking who has a copy.", of(song()))
        assertEquals("Checking | Still checking who has a copy.", of(song(seeders = 3)))
    }

    @Test fun aWholeCopyHereBeforeTheSwarmSettlesIsJustHere() {
        val line = "Here | On this phone."
        assertEquals(line, of(song(local = true)))
        // A cache can be evicted: only a saved copy is here.
        assertEquals("a fully cached copy is not here", "Checking | Still checking who has a copy.", of(song(cached = 100)))
        assertEquals("a part cached copy is not here", "Checking | Still checking who has a copy.", of(song(cached = 99)))
    }

    @Test fun aSavedSongReadsHereNotRipe() {
        // Ripe · 1 copy would mean both "one peer, not here" and "here, no peers".
        assertEquals("Here · none seen | On this phone. No other copies seen right now.", of(song(local = true, swarm = "settled")))
        assertEquals("Here · ripe | On this phone. 1 other copy seen.", of(song(local = true, seeders = 1, swarm = "settled")))
        assertEquals("Here · ripe | On this phone. 2 other copies seen.", of(song(local = true, seeders = 2, swarm = "settled")))
    }

    @Test fun settledCopiesCountPeers() {
        assertEquals("Ripe · 1 copy | Ripe. 1 copy to play from.", of(song(seeders = 1, swarm = "settled")))
        assertEquals("Ripe · 3 copies | Ripe. 3 copies to play from.", of(song(seeders = 3, swarm = "settled")))
    }

    @Test fun aSettledSwarmWithNoCopyIsNoneSeen() {
        assertEquals("None seen | No copies seen right now.", of(song(swarm = "settled")))
    }

    @Test fun anAlbumIsAsRipeAsItsLeastSharedSong() {
        val ripe = song(seeders = 4, swarm = "settled")
        assertEquals("Ripe · 2 copies | Ripe. 2 copies to play from.", ofAlbum(listOf(ripe, song(seeders = 2, swarm = "settled"))))
        assertEquals("Ripe · 1 copy | Ripe. 1 copy to play from.", ofAlbum(listOf(ripe, song(local = true, swarm = "settled"))))
        assertEquals("None seen | No copies seen right now.", ofAlbum(listOf(ripe, song(swarm = "settled"))))
        assertEquals("Checking | Still checking who has a copy.", ofAlbum(listOf(ripe, song())))
    }

    private fun album(vararg entries: Entry) =
        LibraryTile(key = "album:a", kind = LibraryKind.Album, title = "Album A", items = entries.map { TileItem(it) })

    @Test fun everyMusicSurfaceUsesOnePearRule() {
        val open = song(seeders = 3, swarm = "settled").copy(sourceKind = "channel")
        val locked = open.copy(key = "locked", locked = true)
        assertEquals("an open song has a pear", "Ripe · 3 copies | Ripe. 3 copies to play from.", musicRipeness(open)?.let(::said))
        assertNull("a locked song has no pear", musicRipeness(locked))
        assertNull("a locked album has no pear", albumRipeness(album(locked)))
        assertNull("an unavailable album has no pear", albumRipeness(album(open.copy(size = 0))))
        assertEquals(
            "a partly locked album counts its playable songs",
            "Ripe · 3 copies | Ripe. 3 copies to play from.",
            albumRipeness(album(open, locked))?.let(::said),
        )
    }

    @Test fun youtubeChannelBlobsHaveAPearButDirectStreamsDoNot() {
        val blob = song(seeders = 2, swarm = "settled").copy(id = "yt:release", sourceKind = "channel")
        assertEquals("Ripe · 2 copies | Ripe. 2 copies to play from.", musicRipeness(blob)?.let(::said))
        assertEquals("Ripe · 2 copies | Ripe. 2 copies to play from.", albumRipeness(album(blob))?.let(::said))
        assertNull(musicRipeness(blob.copy(sourceKind = "external", streamUrl = "https://example.invalid/a")))
    }

    @Test fun songsAndTheirAlbumAgreeOnWhatIsHere() {
        val noneSeen = "Here · none seen | On this phone. No other copies seen right now."
        val alone = song(local = true, swarm = "settled")
        val shared = song(local = true, seeders = 3, swarm = "settled")
        val checking = song(local = true)

        // All saved, no peers: every song and the album read the same.
        assertEquals(listOf(noneSeen, noneSeen), listOf(of(alone), of(alone)))
        assertEquals("all saved, no peers", noneSeen, albumRipeness(album(alone, alone))?.let(::said))

        // All saved, mixed: the album takes its weakest Here state.
        assertEquals("Here · ripe | On this phone. 3 other copies seen.", of(shared))
        assertEquals("saved with and without peers", noneSeen, ofAlbum(listOf(alone, shared)))
        assertEquals(
            "saved with 1 and 3 peers",
            "Here · ripe | On this phone. 1 other copy seen.",
            ofAlbum(listOf(song(local = true, seeders = 1, swarm = "settled"), shared)),
        )
        assertEquals(
            "a saved song not settled",
            "Here | On this phone.",
            ofAlbum(listOf(alone, shared, checking)),
        )

        // Partly saved: the album is not here, so it counts copies of its least shared song.
        val streamed = song(seeders = 2, swarm = "settled")
        assertEquals("Ripe · 2 copies | Ripe. 2 copies to play from.", of(streamed))
        assertEquals("partly saved", "Ripe · 2 copies | Ripe. 2 copies to play from.", ofAlbum(listOf(shared, streamed)))
        assertEquals("our copy counts", "Ripe · 1 copy | Ripe. 1 copy to play from.", ofAlbum(listOf(alone, streamed)))
        assertEquals("Checking | Still checking who has a copy.", ofAlbum(listOf(checking, streamed)))
    }
}
