package com.peartube.app.ui

import com.peartube.app.Entry
import com.peartube.app.LibraryCatalog
import com.peartube.app.MusicMeta
import com.peartube.app.SourceInfo
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Every device of one account shares the account's channel, so an entry from the own channel can be whole on this
 * phone, in part on it, or not on it at all. The provenance line must say which, from the bytes this phone holds.
 */
class ProvenancePlaceTest {

    private val status = Status(
        tracker = OWN,
        channel = OWN,
        writer = "w",
        blobs = "b",
        blobBytes = 0L,
        peers = 0L,
        lanPeers = 0L,
        routes = TrafficRoutes.Empty,
        lan = null,
        sources = listOf(
            SourceInfo(key = OWN, kind = "channel", primary = true, writable = true),
            SourceInfo(key = ALICE, kind = "channel", alias = "Alice"),
        ),
    )

    private fun song(track: Int, held: Long, local: Boolean = false, pinned: Boolean = false, source: String = OWN) = Entry(
        key = "song-$track",
        id = "album:made-up:s01e0$track",
        title = "Made Up Band · Made Up Record",
        size = SIZE,
        sha256 = "sha-$track",
        local = local,
        cachedBytes = held,
        pinned = pinned,
        streamUrl = "http://127.0.0.1:8175/blob/song-$track",
        source = source,
        season = 1,
        episode = track,
        seriesKey = "album:made-up",
        music = MusicMeta(title = "Song $track", artist = "Made Up Band"),
    )

    private fun album(vararg songs: Entry) = buildAlbumProvenance(
        LibraryCatalog.build(songs.toList()).albums.single(),
        status,
        mediaInfo = null,
        mediaDeferred = true,
    )

    private fun film(held: Long, local: Boolean = false): ProvenanceSummary {
        val entry = song(1, held, local).copy(id = "imdb:tt0000001", season = null, episode = null, seriesKey = "", music = null)
        val tile = LibraryCatalog.build(listOf(entry)).movies.single()
        return buildVideoProvenance(tile, entry, status, mediaInfo = null, mediaDeferred = true)
    }

    @Test
    fun ownAlbumWithNoBytesHereStreams() {
        val summary = album(song(1, 0L), song(2, 0L))
        assertEquals("Streams over swarm · 20.0 MB ▾", summary.truthLine)
        assertEquals("Your channel", summary.originValue)
        assertEquals("20.0 MB · Streams on demand", summary.storageValue)
    }

    @Test
    fun ownAlbumWithPartOfItsBytesHereIsPartlyCached() {
        val summary = album(song(1, SIZE), song(2, SIZE / 2))
        assertEquals("Partly cached · 20.0 MB ▾", summary.truthLine)
        assertEquals("Your channel", summary.originValue)
        assertEquals("15.0 MB of 20.0 MB cached", summary.storageValue)
    }

    @Test
    fun ownAlbumWithEveryByteHereIsOnDevice() {
        val cached = album(song(1, SIZE), song(2, SIZE))
        assertEquals("On device · 20.0 MB ▾", cached.truthLine)
        assertEquals("20.0 MB of 20.0 MB cached", cached.storageValue)
        assertFalse("a cached copy is not marked as saved", cached.onDeviceDot)

        val saved = album(song(1, SIZE, local = true), song(2, SIZE, local = true))
        assertEquals("On device · 20.0 MB ▾", saved.truthLine)
        assertEquals("20.0 MB · Saved on device", saved.storageValue)
        assertTrue(saved.onDeviceDot)
    }

    @Test
    fun ownAlbumWithOneSavedSongDoesNotSayTheAlbumIsOnDevice() {
        val savedFlac = song(1, SIZE, local = true).copy(streamUrl = "http://127.0.0.1:8175/blob/song-1.flac")
        val summary = album(savedFlac, song(2, 0L))
        assertEquals("1 of 2 on device ▾", summary.truthLine)
        assertEquals("Your channel (1 of 2 saved)", summary.originValue)
        assertEquals("Lossless audio", summary.fitValue)
    }

    @Test
    fun ownFilmSaysWhereItsBytesAre() {
        assertEquals("Streams over swarm · 10.0 MB ▾", film(0L).truthLine)
        assertEquals("Partly cached · 10.0 MB ▾", film(SIZE / 2).truthLine)
        assertEquals("On device · 10.0 MB ▾", film(SIZE).truthLine)
        assertEquals("On device · 10.0 MB ▾", film(SIZE, local = true).truthLine)
        assertEquals("Your channel", film(0L).originValue)
    }

    @Test
    fun otherLinesStay() {
        assertEquals("Downloading… 25% ▾", album(song(1, SIZE / 2, pinned = true), song(2, 0L, pinned = true)).truthLine)
        assertEquals("Alice's library · 20.0 MB ▾", album(song(1, 0L, source = ALICE), song(2, 0L, source = ALICE)).truthLine)
    }

    private companion object {
        const val SIZE = 10L * 1024 * 1024
        val OWN = "a".repeat(64)
        val ALICE = "b".repeat(64)
    }
}
