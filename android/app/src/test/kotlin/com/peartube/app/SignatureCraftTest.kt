package com.peartube.app

import com.peartube.app.ui.FineJogMode
import com.peartube.app.ui.applyScrubDelta
import com.peartube.app.ui.buildAlbumProvenance
import com.peartube.app.ui.buildExternalAlbumProvenance
import com.peartube.app.ui.PorchPersonRow
import com.peartube.app.ui.buildVideoProvenance
import com.peartube.app.ui.computeBufferedFraction
import com.peartube.app.ui.resolveFineJogMode
import com.peartube.app.ui.selectCinemaSeat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SignatureCraftTest {

    private fun sampleEntry(
        key: String,
        id: String,
        title: String,
        size: Long = 100_000_000L,
        local: Boolean = false,
        cachedBytes: Long = 0L,
        source: String = "own-channel",
        streamUrl: String = "http://127.0.0.1:8175/blob/$key",
        season: Int? = null,
        episode: Int? = null,
        seriesKey: String = "",
        music: MusicMeta? = null,
    ) = Entry(
        key = key,
        id = id,
        title = title,
        size = size,
        sha256 = "sha-$key",
        local = local,
        cachedBytes = cachedBytes,
        streamUrl = streamUrl,
        source = source,
        season = season,
        episode = episode,
        seriesKey = seriesKey,
        music = music,
    )

    @Test
    fun signalWeaveFineJogThresholdsAndPrecisionDelta() {
        assertEquals(FineJogMode.Normal, resolveFineJogMode(0f))
        assertEquals(FineJogMode.Normal, resolveFineJogMode(35.9f))
        assertEquals(FineJogMode.Half, resolveFineJogMode(36f))
        assertEquals(FineJogMode.Half, resolveFineJogMode(71.9f))
        assertEquals(FineJogMode.Quarter, resolveFineJogMode(72f))
        assertEquals(FineJogMode.Quarter, resolveFineJogMode(140f))

        assertEquals(0.60f, applyScrubDelta(0.50f, 100f, 1000f, FineJogMode.Normal), 0.0001f)
        assertEquals(0.55f, applyScrubDelta(0.50f, 100f, 1000f, FineJogMode.Half), 0.0001f)
        assertEquals(0.525f, applyScrubDelta(0.50f, 100f, 1000f, FineJogMode.Quarter), 0.0001f)
        assertEquals(1.0f, applyScrubDelta(0.98f, 200f, 1000f, FineJogMode.Normal), 0.0001f)
        assertEquals(0.0f, applyScrubDelta(0.02f, -200f, 1000f, FineJogMode.Normal), 0.0001f)
    }

    @Test
    fun signalWeaveBufferedFractionNeverFakesAheadForUncachedRemote() {
        val localEntry = sampleEntry("k1", "album:1:s01e01", "Track 1", local = true)
        assertEquals(1.0f, computeBufferedFraction(localEntry, 0.2f), 0.0001f)

        val partialEntry = sampleEntry("k2", "album:1:s01e02", "Track 2", size = 1000L, cachedBytes = 650L)
        assertEquals(0.65f, computeBufferedFraction(partialEntry, 0.2f), 0.0001f)

        val uncachedRemote = sampleEntry("k3", "album:1:s01e03", "Track 3", size = 1000L, cachedBytes = 0L)
        assertEquals(0.25f, computeBufferedFraction(uncachedRemote, 0.25f), 0.0001f)
    }

    @Test
    fun cinemaSeatPrioritizesUnfinishedFilmOverMoreRecentShortClip() {
        val movieEntry = sampleEntry("m1", "imdb:tt0133093", "The Matrix 1999")
        val clipEntry = sampleEntry("c1", "clip:demo1", "Quick Funny Clip")
        val catalog = LibraryCatalog.build(listOf(movieEntry, clipEntry))
        val movieTile = catalog.movies.first()
        val clipTile = catalog.clips.first()

        val started = listOf(
            VideoResumeInfo(
                tile = clipTile,
                entry = clipEntry,
                progress = WatchProgress("c1", clipEntry.id, 30_000L, 120_000L, updatedAt = 2_000L),
                fraction = 0.25f,
            ),
            VideoResumeInfo(
                tile = movieTile,
                entry = movieEntry,
                progress = WatchProgress("m1", movieEntry.id, 1_800_000L, 7_200_000L, updatedAt = 1_000L),
                fraction = 0.25f,
            ),
        )

        val seat = selectCinemaSeat(started)
        assertNotNull(seat)
        assertEquals(LibraryKind.Movie, seat?.tile?.kind)
        assertEquals("m1", seat?.entry?.key)
    }

    @Test
    fun porchGivesEachFollowedPersonExactlyOneEqualSlotOrderedByLatestDrop() {
        val ownEntry = sampleEntry("own1", "imdb:tt0000001", "Own Film 2024", source = "my-chan")
        val mayaAlb1 = sampleEntry(
            key = "m-a1",
            id = "album:m1:s01e01",
            title = "Miles Davis · Kind of Blue",
            source = "maya-key",
            season = 1,
            episode = 1,
            seriesKey = "album:m1",
            music = MusicMeta(title = "So What", artist = "Miles Davis"),
        )
        val mayaAlb2 = sampleEntry(
            key = "m-a2",
            id = "album:m2:s01e01",
            title = "Miles Davis · Bitches Brew",
            source = "maya-key",
            season = 1,
            episode = 1,
            seriesKey = "album:m2",
            music = MusicMeta(title = "Pharaoh's Dance", artist = "Miles Davis"),
        )
        val samFilm = sampleEntry("s-f1", "imdb:tt1856101", "Blade Runner 2049 2017", source = "sam-key")

        val entries = listOf(ownEntry, mayaAlb1, samFilm, mayaAlb2)
        val catalog = LibraryCatalog.build(entries)
        val status = Status(
            tracker = "my-chan",
            channel = "my-chan",
            writer = "w",
            blobs = "b",
            blobBytes = 0L,
            peers = 2L,
            lanPeers = 0L,
            routes = TrafficRoutes.Empty,
            lan = null,
            sources = listOf(
                SourceInfo(key = "my-chan", kind = "channel", alias = "Home", primary = true),
                SourceInfo(key = "maya-key", kind = "channel", alias = "Maya", primary = false),
                SourceInfo(key = "sam-key", kind = "channel", alias = "Sam", primary = false),
            ),
        )

        val rows = porchRows(catalog, entries, status)
        assertEquals(2, rows.size)
        // Maya's second album is last in entries -> Maya appears first, with exactly 1 slot summarizing 2 albums
        assertEquals("Maya", rows[0].name)
        assertEquals("Maya · 2 albums", rows[0].personSummary)
        assertEquals("Bitches Brew", rows[0].featuredTitle)
        assertEquals("Sam", rows[1].name)
        assertEquals("Sam · Film", rows[1].personSummary)
    }

    @Test
    fun provenanceNeverFabricatesBitDepthOnUnprobedRemoteAndFormatsMixedCopyTruthLine() {
        val remoteSaved = sampleEntry(
            key = "t1",
            id = "album:mix:s01e01",
            title = "Artist · Mixed Record",
            local = true,
            source = "maya-key",
            season = 1,
            episode = 1,
            seriesKey = "album:mix",
            music = MusicMeta(title = "Track One", artist = "Artist"),
        )
        val remoteYt = sampleEntry(
            key = "t2",
            id = "yt:abc123",
            title = "Artist · Mixed Record",
            local = false,
            source = "maya-key",
            season = 1,
            episode = 2,
            seriesKey = "album:mix",
            music = MusicMeta(title = "Track Two", artist = "Artist"),
        )
        val album = LibraryCatalog.build(listOf(remoteSaved, remoteYt)).albums.first()
        val mixedSummary = buildAlbumProvenance(album, status = null, mediaInfo = null, mediaDeferred = true)
        assertEquals("1 saved · 1 YouTube ▾", mixedSummary.truthLine)
        assertTrue(mixedSummary.mediaDeferred)
        assertFalse(mixedSummary.fitValue.contains("24-bit"))

        val remoteFilm = sampleEntry("f1", "imdb:tt1856101", "Blade Runner 2049 2017", size = 6_442_450_944L, source = "home-chan")
        val filmTile = LibraryCatalog.build(listOf(remoteFilm)).movies.first()
        val status = Status(
            tracker = "home-chan",
            channel = "home-chan",
            writer = "w",
            writable = true,
            blobs = "b",
            blobBytes = 0L,
            peers = 1L,
            lanPeers = 0L,
            routes = TrafficRoutes.Empty,
            lan = null,
        )
        val filmSummary = buildVideoProvenance(filmTile, remoteFilm, status, mediaInfo = null, mediaDeferred = true)
        assertTrue(filmSummary.truthLine.startsWith("Your library · "))
        assertTrue(filmSummary.mediaDeferred)
        assertEquals("Not checked yet · Not saved on this phone", filmSummary.fitValue)

        val extSummary = buildExternalAlbumProvenance("YouTube Music", totalTracks = 10, ownedCount = 3)
        assertEquals("3 saved · 7 YouTube ▾", extSummary.truthLine)
        assertFalse(extSummary.mediaDeferred)
    }

    /**
     * `buildPorchRows` for [status]'s follows. It takes the follow list on rooms branches and status plus settings on
     * main; it is called by name so this file compiles on both.
     */
    private fun porchRows(catalog: LibraryCatalog, entries: List<Entry>, status: Status): List<PorchPersonRow> {
        val build = Class.forName("com.peartube.app.ui.HomeScreenKt").declaredMethods
            .first { it.name == "buildPorchRows" }
            .apply { isAccessible = true }
        val args = if (build.parameterTypes[2] == Status::class.java) {
            arrayOf(catalog, entries, status, Settings())
        } else {
            val follows = Class.forName("com.peartube.app.FollowedChannels")
            val followed = follows.getMethod("of", Settings::class.java, Status::class.java, List::class.java)
                .invoke(follows.getField("INSTANCE").get(null), Settings(), status, emptyList<Any>())
            val any = build.parameterTypes[3].enumConstants.first { (it as Enum<*>).name == "Any" }
            arrayOf(catalog, entries, followed, any)
        }
        @Suppress("UNCHECKED_CAST")
        return build.invoke(null, *args) as List<PorchPersonRow>
    }
}
