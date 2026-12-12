package com.peartube.app

import com.peartube.app.ui.buildAlbumProvenance
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.json.JSONObject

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
        playable: Boolean? = null,
        seeders: Int = 0,
        swarmState: String = "discovering",
        healthOpen: Boolean = false,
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
        playable = playable,
        seeders = seeders,
        swarmState = swarmState,
        healthOpen = healthOpen,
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

    @Test
    fun hidesSettledUnseededSwarmAlbumsAndNeverBadgesThemSwarm() {
        val deadSettled = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadtox:s01e01",
            id = "mb:soadtox:s01e01",
            album = "Toxicity",
            trackTitle = "Prison Song",
            trackNo = 1,
            size = 32_000_000L,
            local = false,
            cachedBytes = 0L,
            playable = false,
            seeders = 0,
            swarmState = "settled",
            healthOpen = true,
        )
        val partialCacheSettled = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadmez:s01e01",
            id = "mb:soadmez:s01e01",
            album = "Mezmerize",
            trackTitle = "B.Y.O.B.",
            trackNo = 1,
            size = 28_000_000L,
            local = false,
            cachedBytes = 8_000_000L,
            playable = false,
            seeders = 0,
            swarmState = "settled",
            healthOpen = true,
        )

        val catalog = LibraryCatalog.build(listOf(deadSettled, partialCacheSettled))
        val albumNames = catalog.albums.map { it.album }
        assertFalse("Settled 0-seeder album must not appear in library albums", "Toxicity" in albumNames)
        assertFalse("Settled partial-cache 0-seeder album must not appear", "Mezmerize" in albumNames)
        assertTrue(catalog.allTracks.none { it.item.entry.id == deadSettled.id })
        assertTrue(catalog.allTracks.none { it.item.entry.id == partialCacheSettled.id })

        val deadTile = LibraryTile(
            key = "album:mb:soadtox",
            kind = LibraryKind.Album,
            title = "System of a Down · Toxicity",
            artist = "System of a Down",
            album = "Toxicity",
            items = listOf(TileItem(entry = deadSettled, season = 1, episode = 1)),
        )
        val (state, saved) = tileStateLabel(deadTile)
        assertEquals("Unavailable", state)
        assertFalse(saved)
    }

    @Test
    fun keepsDiscoveringSwarmAlbumsVisibleOnColdBoot() {
        val discovering = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadsteal:s01e01",
            id = "mb:soadsteal:s01e01",
            album = "Steal This Album!",
            trackTitle = "Chic 'N' Stu",
            trackNo = 1,
            size = 24_000_000L,
            local = false,
            cachedBytes = 0L,
            playable = false,
            seeders = 0,
            swarmState = "discovering",
            healthOpen = false,
        )
        val catalog = LibraryCatalog.build(listOf(discovering))
        assertTrue(
            "Discovering swarm album must stay visible on cold boot",
            "Steal This Album!" in catalog.albums.map { it.album },
        )
        val tile = catalog.albums.first { it.album == "Steal This Album!" }
        assertEquals("Streams over swarm" to false, tileStateLabel(tile))
    }

    @Test
    fun keepsSettledPlayableSwarmAlbumsVisible() {
        val localComplete = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadlocal:s01e01",
            id = "mb:soadlocal:s01e01",
            album = "Local Album",
            trackTitle = "Local Track",
            trackNo = 1,
            size = 28_000_000L,
            local = true,
            cachedBytes = 28_000_000L,
            playable = true,
            seeders = 0,
            swarmState = "settled",
            healthOpen = false,
        )
        val seededRemote = albumEntry(
            key = "channel:${"a".repeat(64)}/mb:soadseed:s01e01",
            id = "mb:soadseed:s01e01",
            album = "Seeded Album",
            trackTitle = "Seeded Track",
            trackNo = 1,
            size = 28_000_000L,
            local = false,
            cachedBytes = 0L,
            playable = true,
            seeders = 3,
            swarmState = "settled",
            healthOpen = true,
        )
        val catalog = LibraryCatalog.build(listOf(localComplete, seededRemote))
        val names = catalog.albums.map { it.album }
        assertTrue("Local complete album must stay visible", "Local Album" in names)
        assertTrue("Settled seeded album must stay visible", "Seeded Album" in names)
        assertEquals(
            "Saved on device" to true,
            tileStateLabel(catalog.albums.first { it.album == "Local Album" }),
        )
        assertEquals(
            "Streams over swarm" to false,
            tileStateLabel(catalog.albums.first { it.album == "Seeded Album" }),
        )
    }

    @Test
    fun backwardCompatPayloadOmittingAvailabilityFieldsBehavesLikeStructuralRule() {
        val legacy = JSONObject().apply {
            put("key", "channel:${"a".repeat(64)}/mb:soadsteal:s01e01")
            put("id", "mb:soadsteal:s01e01")
            put("title", "System of a Down · Steal This Album!")
            put("size", 24_000_000L)
            put("sha256", "b".repeat(64))
            put("local", false)
            put("cachedBytes", 0L)
            put("locked", false)
            put("streamUrl", "")
            put("source", "a".repeat(64))
            put("sourceKind", "channel")
            put("season", 1)
            put("episode", 1)
            put("seriesKey", "mb:soadsteal")
        }
        val e = Entry.from(legacy)
        assertNull(e.playable)
        assertEquals(0, e.seeders)
        assertEquals("discovering", e.swarmState)
        assertFalse(e.healthOpen)
        assertTrue(
            "Remote uncached P2P entry from an older engine stays streamable",
            isStreamableLibraryEntry(e),
        )

        val settled = JSONObject().apply {
            put("key", "channel:${"a".repeat(64)}/mb:soadtox:s01e01")
            put("id", "mb:soadtox:s01e01")
            put("title", "System of a Down · Toxicity")
            put("size", 32_000_000L)
            put("sha256", "c".repeat(64))
            put("local", false)
            put("cachedBytes", 0L)
            put("locked", false)
            put("streamUrl", "")
            put("source", "a".repeat(64))
            put("sourceKind", "channel")
            put("season", 1)
            put("episode", 1)
            put("seriesKey", "mb:soadtox")
            put("playable", false)
            put("seeders", 0)
            put("swarmState", "settled")
            put("open", true)
        }
        val settledEntry = Entry.from(settled)
        assertEquals(false, settledEntry.playable)
        assertEquals(0, settledEntry.seeders)
        assertEquals("settled", settledEntry.swarmState)
        assertTrue(settledEntry.healthOpen)
        assertFalse("Settled 0-seeder entry must not be streamable", isStreamableLibraryEntry(settledEntry))
    }
}
