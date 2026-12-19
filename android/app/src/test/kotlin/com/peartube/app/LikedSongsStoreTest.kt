package com.peartube.app

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Keeps only non-obvious cross-source contracts that are hard to isolate deterministically in
 * device E2E tests (unifying stream + local FLAC identities and preferring local copies on play).
 */
class LikedSongsStoreTest {

    @Test
    fun canonicalSongIdUnifiesLibraryAndExternalCopies() {
        val streamId = canonicalSongId(
            title = "So What",
            artist = "Miles Davis",
            entryKey = "ext:ytm:ylXk1LBvIqU",
            externalVideoId = "ylXk1LBvIqU",
        )
        val flacId = canonicalSongId(
            title = "  So   What ",
            artist = "miles davis",
            entryKey = "k:album:kindofblue:s01e01",
        )
        assertEquals(streamId, flacId)
        assertTrue(streamId.startsWith("sig:"))
    }

    @Test
    fun playableResolutionPrefersLocalLibraryCopyOverStream() {
        val localEntry = Entry(
            key = "k:local:sowhat",
            id = "album:kob:s01e01",
            title = "Kind of Blue",
            size = 45_000_000L,
            sha256 = "abc",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob/k:local:sowhat",
            music = MusicMeta(title = "So What", artist = "Miles Davis"),
            season = 1,
            episode = 1,
        )
        val catalog = LibraryCatalog.build(listOf(localEntry))
        val likedStream = SavedSongRecord(
            id = canonicalSongId("So What", "Miles Davis", externalVideoId = "ylXk1LBvIqU"),
            title = "So What",
            artist = "Miles Davis",
            album = "Kind of Blue",
            artUrl = "https://example.com/kob.jpg",
            externalVideoId = "ylXk1LBvIqU",
            externalStreamSource = "Streaming",
        )
        val playable = likedStream.toPlayableTrackItem(catalog)
        assertFalse(playable.isExternalStream)
        assertEquals("k:local:sowhat", playable.key)
        assertEquals("https://example.com/kob.jpg", playable.artUrl)
    }

    @Test
    fun favoriteArtistsPersistAndBlendIntoLikedSongsWithoutDuplicates() {
        val songA = SavedSongRecord(
            id = canonicalSongId("Payback", "Delete", externalVideoId = "vidPayback01"),
            title = "Payback",
            artist = "Delete",
            externalVideoId = "vidPayback01",
            timestampMs = 100L,
        )
        val songB = SavedSongRecord(
            id = canonicalSongId("Formula", "Delete", externalVideoId = "vidFormula02"),
            title = "Formula",
            artist = "Delete",
            externalVideoId = "vidFormula02",
            timestampMs = 90L,
        )
        val deleteArtist = FavoriteArtistRecord(
            browseId = "UCA2FXEWJelEn11VtIVlpnJA",
            name = "Delete",
            subscribers = "2.31K subscribers",
            songs = listOf(songA, songB),
        )

        val (followed, nowFav) = FavoriteArtistReducer.toggleFavorite(emptyList(), deleteArtist, nowMs = 500L)
        assertTrue(nowFav)
        assertEquals(1, followed.size)
        assertTrue(FavoriteArtistReducer.isFavorited(followed, "UCA2FXEWJelEn11VtIVlpnJA", "Delete"))

        val roundTrip = FavoriteArtistReducer.decode(FavoriteArtistReducer.encode(followed))
        assertEquals(1, roundTrip.size)
        assertEquals(listOf(songA.id, songB.id), roundTrip[0].songs.map { it.id })

        // Off: only individually liked songs appear.
        val likedOnly = FavoriteArtistReducer.mergeLikedWithFollowedArtists(listOf(songA), roundTrip, includeFollowed = false)
        assertEquals(listOf(songA.id), likedOnly.map { it.id })

        // On: followed artist's remaining songs blend in with zero duplicates.
        val blended = FavoriteArtistReducer.mergeLikedWithFollowedArtists(listOf(songA), roundTrip, includeFollowed = true)
        assertEquals(listOf(songA.id, songB.id), blended.map { it.id })

        val (unfollowed, afterToggle) = FavoriteArtistReducer.toggleFavorite(roundTrip, deleteArtist)
        assertFalse(afterToggle)
        assertTrue(unfollowed.isEmpty())
    }

    @Test
    fun accountLikePlanAddsAnotherDevicesLikeAndDropsItsUnlike() {
        val held = SavedSongRecord(id = "sig:delete|payback", title = "Payback", artist = "Delete", hue = 7, seed = 7L, timestampMs = 100L)
        val unliked = SavedSongRecord(id = "sig:delete|formula", title = "Formula", artist = "Delete", timestampMs = 90L)
        val fromPhone = SavedSongRecord(id = "sig:delete|orbit", title = "Orbit", artist = "Delete", album = "Lift", timestampMs = 300L)
        val planJson = JSONObject()
            .put("likedSongs", JSONObject()
                .put("put", JSONArray()
                    .put(fromPhone.toLikeAccountJson())
                    .put(held.copy(album = "Lift", timestampMs = 200L).toLikeAccountJson()))
                .put("remove", JSONArray().put(unliked.id))
                .put("upload", JSONArray().put("sig:delete|local")))
        val plan = AccountMergePlan.from(planJson)

        val next = LibrarySyncReducer.applyLiked(listOf(held, unliked), plan.likedSongs)

        assertEquals(listOf(fromPhone.id, held.id), next.map { it.id })
        assertEquals("Lift", next[0].album)
        assertEquals(300L, next[0].timestampMs)
        assertEquals(7, next[1].hue)
        assertEquals("Lift", next[1].album)
        assertEquals(listOf("sig:delete|local"), plan.likedSongs.upload)
    }

    @Test
    fun accountArtistPlanKeepsCachedSongsAndMatchesByNameAfterBrowseIdBackfill() {
        val song = SavedSongRecord(id = "sig:delete|payback", title = "Payback", artist = "Delete")
        val nameOnly = FavoriteArtistRecord(browseId = "", name = "Délete", favoritedAtMs = 10L, songs = listOf(song))
        val withBrowseId = nameOnly.copy(browseId = "UCA2FXEWJelEn11VtIVlpnJA")
        assertEquals(nameOnly.accountId, withBrowseId.accountId)

        val followedElsewhere = FavoriteArtistRecord(browseId = "UCA2FXEWJelEn11VtIVlpnJA", name = "Delete", favoritedAtMs = 50L)
        val other = FavoriteArtistRecord(browseId = "UCother", name = "Other", favoritedAtMs = 20L)
        val plan = AccountLibrarySetPlan(put = listOf(followedElsewhere.toAccountJson()), remove = listOf(other.accountId))

        val next = LibrarySyncReducer.applyArtists(listOf(nameOnly, other), plan)

        assertEquals(1, next.size)
        assertEquals("UCA2FXEWJelEn11VtIVlpnJA", next[0].browseId)
        assertEquals(50L, next[0].favoritedAtMs)
        assertEquals(listOf(song.id), next[0].songs.map { it.id })
    }

    /** The song id rule every client shares, read from the checkout's spec/song-id-vectors.json. */
    private fun songIdVectors(): JSONObject {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        while (dir != null && !File(dir, "spec/song-id-vectors.json").isFile) dir = dir.parentFile
        return JSONObject(File(dir ?: error("spec/song-id-vectors.json not found"), "spec/song-id-vectors.json").readText())
    }

    @Test
    fun songIdsMatchTheSharedVectors() {
        val ids = songIdVectors().getJSONArray("ids")
        for (i in 0 until ids.length()) {
            val v = ids.getJSONObject(i)
            assertEquals(
                v.getString("case"),
                v.getString("id"),
                canonicalSongId(v.getString("title"), v.getString("artist"), v.getString("entryKey"), v.getString("videoId")),
            )
        }
    }

    @Test
    fun likesStoredUnderAnOlderIdRuleMoveToTheCurrentId() {
        val migrations = songIdVectors().getJSONArray("migrations")
        for (i in 0 until migrations.length()) {
            val m = migrations.getJSONObject(i)
            val items = JSONArray().put(m.getJSONObject("stored"))
            val decoded = SongCollectionReducer.decode(JSONObject().put("items", items).toString())
            assertEquals(m.getString("case"), listOf(m.getString("id")), decoded.map { it.id })
        }
    }
}
