package com.peartube.app

import com.peartube.app.ui.buildAlbumProvenance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SwarmAlbumPlayabilityTest {
    private fun albumEntry(
        key: String,
        id: String,
        album: String,
        trackTitle: String,
        trackNo: Int,
        size: Long = 28_000_000L,
        local: Boolean = false,
        cachedBytes: Long = 0L,
        locked: Boolean = false,
        source: String = "a".repeat(64),
        sourceKind: String = "channel",
        streamUrl: String = "",
    ): Entry = Entry(
        key = key,
        id = id,
        title = "System of a Down · $album",
        size = size,
        sha256 = "b".repeat(64),
        local = local,
        cachedBytes = cachedBytes,
        isPrivate = locked,
        locked = locked,
        streamUrl = streamUrl,
        source = source,
        sourceKind = sourceKind,
        season = 1,
        episode = trackNo,
        seriesKey = id.substringBeforeLast(":s"),
        baseTitle = "System of a Down · $album",
        music = MusicMeta(title = trackTitle, artist = "System of a Down"),
    )

    @Test
    fun hidesUnplayableLockedAndZeroByteSwarmAlbumsWhileKeepingUncachedRemoteP2pAndExternalTracks() {
        val lockedToxicity = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadtox:s01e01",
            id = "mb:soadtox:s01e01",
            album = "Toxicity",
            trackTitle = "Prison Song",
            trackNo = 1,
            size = 32_000_000L,
            local = false,
            cachedBytes = 0L,
            locked = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob?key=locked",
        )
        val zeroByteMezmerize = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadmez:s01e01",
            id = "mb:soadmez:s01e01",
            album = "Mezmerize",
            trackTitle = "B.Y.O.B.",
            trackNo = 1,
            size = 0L,
            local = false,
            cachedBytes = 0L,
            locked = false,
            streamUrl = "",
        )
        val zeroByteWithUrl = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadhyp:s01e01",
            id = "mb:soadhyp:s01e01",
            album = "Hypnotize",
            trackTitle = "Attack",
            trackNo = 1,
            size = 0L,
            local = false,
            cachedBytes = 0L,
            locked = false,
            streamUrl = "http://127.0.0.1:8174/v1/blob?key=empty",
        )
        val unresolvedExternalStub = albumEntry(
            key = "ext:ytm:stub1234567",
            id = "yt:stub1234567:s01e01",
            album = "Stub Album",
            trackTitle = "Stub Track",
            trackNo = 1,
            size = 0L,
            local = false,
            cachedBytes = 0L,
            locked = false,
            source = "",
            sourceKind = "external",
            streamUrl = "",
        )
        // Positive control 1: genuine remote uncached P2P album over HRPC (empty streamUrl, local=false, cachedBytes=0).
        val remoteUncachedP2pAlbum = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadsteal:s01e01",
            id = "mb:soadsteal:s01e01",
            album = "Steal This Album!",
            trackTitle = "Chic 'N' Stu",
            trackNo = 1,
            size = 24_000_000L,
            local = false,
            cachedBytes = 0L,
            locked = false,
            streamUrl = "",
        )
        // Positive control 2: genuine remote uncached P2P movie (local=false, cachedBytes=0).
        val remoteUncachedMovie = Entry(
            key = "channel:${"a".repeat(64)}/imdb:tt0133093",
            id = "imdb:tt0133093",
            title = "The Matrix (1999)",
            size = 4_200_000_000L,
            sha256 = "c".repeat(64),
            local = false,
            cachedBytes = 0L,
            streamUrl = "",
            source = "a".repeat(64),
            sourceKind = "channel",
            baseTitle = "The Matrix",
            year = "1999",
        )
        // Positive control 3: valid external stream (TorBox / YouTube / SoundCloud) with unknown size=0 but live streamUrl.
        val validExternalTrack = albumEntry(
            key = "ext:ytm:CSvFpBOe8eY",
            id = "yt:CSvFpBOe8eY:s01e01",
            album = "Toxicity (Stream)",
            trackTitle = "Chop Suey!",
            trackNo = 1,
            size = 0L,
            local = false,
            cachedBytes = 0L,
            locked = false,
            source = "",
            sourceKind = "external",
            streamUrl = "http://127.0.0.1:8174/v1/external/stream/tok123",
        )

        val catalog = LibraryCatalog.build(
            listOf(
                lockedToxicity,
                zeroByteMezmerize,
                zeroByteWithUrl,
                unresolvedExternalStub,
                remoteUncachedP2pAlbum,
                remoteUncachedMovie,
                validExternalTrack,
            ),
        )

        val albumNames = catalog.albums.map { it.album }
        assertFalse("Locked album must not appear in library albums", "Toxicity" in albumNames)
        assertFalse("Zero-byte channel album must not appear in library albums", "Mezmerize" in albumNames)
        assertFalse("Zero-byte channel album with URL must not appear", "Hypnotize" in albumNames)
        assertFalse("Unresolved external stub must not appear", "Stub Album" in albumNames)

        assertTrue("Genuine remote uncached P2P album MUST stay visible", "Steal This Album!" in albumNames)
        assertTrue("Valid external stream track MUST stay visible", "Toxicity (Stream)" in albumNames)
        assertEquals(1, catalog.movies.size)
        assertEquals("The Matrix", catalog.movies[0].title)

        val remoteAlbumTile = catalog.albums.first { it.album == "Steal This Album!" }
        assertEquals("Streams over swarm" to false, tileStateLabel(remoteAlbumTile))

        // Saved song lookup must NOT bind to excluded locked/unplayable Toxicity track.
        val savedSong = SavedSongRecord(
            id = canonicalSongId("Prison Song", "System of a Down", externalVideoId = "yndfqN1VKhY"),
            title = "Prison Song",
            artist = "System of a Down",
            album = "Toxicity",
            externalVideoId = "yndfqN1VKhY",
        )
        val playable = savedSong.toPlayableTrackItem(catalog)
        assertTrue("Must fall back to external streaming when library copy is unplayable", playable.isExternalStream)
    }

    @Test
    fun tileStateLabelAndProvenanceNeverClaimSwarmForLockedOrUnplayableAlbums() {
        val lockedEntry = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadtox:s01e01",
            id = "mb:soadtox:s01e01",
            album = "Toxicity",
            trackTitle = "Prison Song",
            trackNo = 1,
            locked = true,
        )
        val lockedTile = LibraryTile(
            key = "album:mb:soadtox",
            kind = LibraryKind.Album,
            title = "System of a Down · Toxicity",
            artist = "System of a Down",
            album = "Toxicity",
            items = listOf(TileItem(entry = lockedEntry, season = 1, episode = 1)),
        )
        val (lockedState, lockedSaved) = tileStateLabel(lockedTile)
        assertEquals("Subscriber pass needed", lockedState)
        assertFalse(lockedSaved)
        val lockedProv = buildAlbumProvenance(lockedTile, status = null, mediaInfo = null, mediaDeferred = true)
        assertFalse(lockedProv.truthLine.contains("swarm", ignoreCase = true))
        assertFalse(lockedProv.fitValue.contains("swarm", ignoreCase = true))
        assertFalse(lockedProv.mediaDeferred)
        assertEquals("Subscriber pass needed ▾", lockedProv.truthLine)

        val zeroEntry = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadmez:s01e01",
            id = "mb:soadmez:s01e01",
            album = "Mezmerize",
            trackTitle = "B.Y.O.B.",
            trackNo = 1,
            size = 0L,
            locked = false,
        )
        val zeroTile = LibraryTile(
            key = "album:mb:soadmez",
            kind = LibraryKind.Album,
            title = "System of a Down · Mezmerize",
            artist = "System of a Down",
            album = "Mezmerize",
            items = listOf(TileItem(entry = zeroEntry, season = 1, episode = 1)),
        )
        val (zeroState, zeroSaved) = tileStateLabel(zeroTile)
        assertEquals("Unavailable", zeroState)
        assertFalse(zeroSaved)
        val zeroProv = buildAlbumProvenance(zeroTile, status = null, mediaInfo = null, mediaDeferred = true)
        assertFalse(zeroProv.truthLine.contains("swarm", ignoreCase = true))
        assertFalse(zeroProv.fitValue.contains("swarm", ignoreCase = true))
        assertFalse(zeroProv.mediaDeferred)
        assertEquals("Unavailable ▾", zeroProv.truthLine)
    }
}
