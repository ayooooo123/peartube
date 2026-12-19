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

    @Test fun settledWithoutConnectedPeersCountsTheSavedCopy() {
        assertEquals("Ripe · 1 copy | Ripe. 1 copy to play from.", of(song(local = true, swarm = "settled")))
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

    @Test fun everyPlayableSongSavedMakesTheAlbumHereEvenWhileChecking() {
        val saved = song(local = true)
        assertEquals("Here | On this phone.", ofAlbum(listOf(saved, saved.copy(swarmState = "settled"))))
        assertEquals("Here | On this phone.", ofAlbum(listOf(saved.copy(swarmState = "settled"))))
        assertEquals("Checking | Still checking who has a copy.", ofAlbum(listOf(saved, song(swarm = "settled"))))
    }
}
