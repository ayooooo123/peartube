package com.peartube.app

import java.io.File
import java.lang.reflect.Method
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Keeps only non-obvious cross-source contracts that are hard to isolate deterministically in
 * device E2E tests (unifying stream + local FLAC identities and preferring local copies on play).
 */
class LikedSongsStoreTest {
    /**
     * The Account Sync library API, loaded by name: CI proof runs this file against the base revision too,
     * where it is missing, and only an assertion failure there proves the regression.
     */
    @Suppress("UNCHECKED_CAST")
    private object Library {
        private fun type(name: String): Class<*> {
            val type = runCatching { Class.forName("com.peartube.app.$name") }.getOrNull()
            assertNotNull("Account Sync merges Liked Songs and followed artists per item ($name)", type)
            return type!!
        }

        private fun method(type: Class<*>, name: String, vararg params: Class<*>): Method {
            val method = runCatching { type.getMethod(name, *params) }.getOrNull()
            assertNotNull("Account Sync merges Liked Songs and followed artists per item (${type.simpleName}.$name)", method)
            return method!!
        }

        private fun reducer(name: String, current: List<*>, plan: Any): Any {
            val reducer = type("LibrarySyncReducer")
            return method(reducer, name, List::class.java, type("AccountLibrarySetPlan"))
                .invoke(reducer.getField("INSTANCE").get(null), current, plan)
        }

        fun likeJson(song: SavedSongRecord): JSONObject =
            method(SavedSongRecord::class.java, "toLikeAccountJson").invoke(song) as JSONObject

        fun artistJson(artist: FavoriteArtistRecord): JSONObject =
            method(FavoriteArtistRecord::class.java, "toAccountJson").invoke(artist) as JSONObject

        fun accountId(artist: FavoriteArtistRecord): String =
            method(FavoriteArtistRecord::class.java, "getAccountId").invoke(artist) as String

        fun likedPlan(plan: AccountMergePlan): Any = method(AccountMergePlan::class.java, "getLikedSongs").invoke(plan)

        fun setPlan(put: List<JSONObject>, remove: List<String>): Any =
            type("AccountLibrarySetPlan").getConstructor(List::class.java, List::class.java, List::class.java)
                .newInstance(put, remove, emptyList<String>())

        fun upload(plan: Any): List<String> = method(plan.javaClass, "getUpload").invoke(plan) as List<String>

        fun applyLiked(current: List<SavedSongRecord>, plan: Any): List<SavedSongRecord> =
            reducer("applyLiked", current, plan) as List<SavedSongRecord>

        fun withoutPending(plan: Any, prefix: String, pending: Set<String>): Any {
            val reducer = type("LibrarySyncReducer")
            return method(reducer, "withoutPending", type("AccountLibrarySetPlan"), String::class.java, Set::class.java)
                .invoke(reducer.getField("INSTANCE").get(null), plan, prefix, pending)
        }

        /** The device's queue of library account writes, kept in [file]. */
        class Writes(private val target: Any) {
            fun enqueue(key: String, value: JSONObject?) {
                method(target.javaClass, "enqueue", String::class.java, JSONObject::class.java).invoke(target, key, value)
            }

            fun flush(): Boolean = method(target.javaClass, "flush").invoke(target) as Boolean

            fun pending(): Set<String> = method(target.javaClass, "pendingKeys").invoke(target) as Set<String>
        }

        fun writes(file: File, send: (String, JSONObject?) -> Boolean): Writes =
            Writes(
                type("LibraryAccountWrites").getConstructor(File::class.java, Function2::class.java)
                    .newInstance(file, send),
            )

        fun applyArtists(current: List<FavoriteArtistRecord>, plan: Any): List<FavoriteArtistRecord> =
            (reducer("applyArtists", current, plan) as Pair<List<FavoriteArtistRecord>, List<String>>).first
    }

    @Test
    fun desktopDiscoverRequiresAMatchedYouTubeVideoBeforeSaving() {
        val catalog = LibraryCatalog.build(emptyList())
        val youtube = "ylXk1LBvIqU"
        for ((source, raw) in listOf(
            "Discover" to "12345678901", "Discover" to "dz:123", "Discover" to "123",
            "iTunes" to "", "Deezer" to "", null to "12345678901", null to "dz:123", "Streaming" to youtube,
        )) {
            val saved = SavedSongRecord.fromJson(
                JSONObject().put("id", "sig:miles davis|so what").put("artist", "Miles Davis")
                    .put("title", "So What").put("externalStreamSource", source).put("externalVideoId", raw),
            )!!
            val track = saved.toPlayableTrackItem(catalog)
            val direct = source == "Streaming"
            assertEquals(if (direct) youtube else "", track.externalVideoId)
            assertEquals(if (direct) "https://www.youtube.com/watch?v=$youtube" else null, track.externalSaveUrl)
            val resolver = Class.forName("com.peartube.app.LikedSongsStoreKt")
                .getMethod("resolveSaveVideoId", TrackItem::class.java, Function2::class.java)
            var searches = 0
            val lookup: (String, String) -> String = { artist, title ->
                searches++
                assertEquals("Miles Davis", artist)
                assertEquals("So What", title)
                youtube
            }
            assertEquals(youtube, resolver.invoke(null, track, lookup))
            assertEquals(if (direct) 0 else 1, searches)
            val otherService = track.copy(externalStreamSource = "SoundCloud", externalSaveKind = "soundcloud", externalVideoId = "12345678901")
            assertEquals(youtube, resolver.invoke(null, otherService, lookup))
            val missing: (String, String) -> String = { _, _ -> "dz:123" }
            assertEquals(if (direct) youtube else "", resolver.invoke(null, track, missing))
        }
    }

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
                    .put(Library.likeJson(fromPhone))
                    .put(Library.likeJson(held.copy(album = "Lift", timestampMs = 200L))))
                .put("remove", JSONArray().put(unliked.id))
                .put("upload", JSONArray().put("sig:delete|local")))
        val plan = Library.likedPlan(AccountMergePlan.from(planJson))

        val next = Library.applyLiked(listOf(held, unliked), plan)

        assertEquals(listOf(fromPhone.id, held.id), next.map { it.id })
        assertEquals("Lift", next[0].album)
        assertEquals(300L, next[0].timestampMs)
        assertEquals(7, next[1].hue)
        assertEquals("Lift", next[1].album)
        assertEquals(listOf("sig:delete|local"), Library.upload(plan))
    }

    @Test
    fun accountArtistPlanKeepsCachedSongsAndMatchesByNameAfterBrowseIdBackfill() {
        val song = SavedSongRecord(id = "sig:delete|payback", title = "Payback", artist = "Delete")
        val nameOnly = FavoriteArtistRecord(browseId = "", name = "Délete", favoritedAtMs = 10L, songs = listOf(song))
        val withBrowseId = FavoriteArtistRecord(name = nameOnly.name, browseId = "UCA2FXEWJelEn11VtIVlpnJA")
        val local = FavoriteArtistRecord(name = nameOnly.name, source = FollowSource.Library)
        val namesake = FavoriteArtistRecord(name = nameOnly.name, browseId = withBrowseId.browseId.lowercase())
        assertEquals(Library.accountId(nameOnly), Library.accountId(nameOnly.copy(browseId = withBrowseId.browseId)))
        assertEquals(4, listOf(nameOnly, withBrowseId, local, namesake).map(Library::accountId).toSet().size)
        val separate = Library.setPlan(listOf(Library.artistJson(local), Library.artistJson(namesake)), emptyList())
        val merged = Library.applyArtists(listOf(withBrowseId), separate)
        assertEquals(setOf(local.stableKey, withBrowseId.stableKey, namesake.stableKey), merged.map { it.stableKey }.toSet())

        val followedElsewhere = FavoriteArtistRecord(browseId = "UCA2FXEWJelEn11VtIVlpnJA", name = "Delete", favoritedAtMs = 50L)
        val other = FavoriteArtistRecord(browseId = "UCother", name = "Other", favoritedAtMs = 20L)
        val plan = Library.setPlan(listOf(Library.artistJson(followedElsewhere)), listOf(Library.accountId(other)))

        val next = Library.applyArtists(listOf(nameOnly, other), plan)

        assertEquals(1, next.size)
        assertEquals("UCA2FXEWJelEn11VtIVlpnJA", next[0].browseId)
        assertEquals(Library.accountId(followedElsewhere), Library.accountId(next[0]))
        val received = Library.applyArtists(emptyList(), Library.setPlan(listOf(Library.artistJson(next[0])), emptyList()))
        assertEquals(Library.accountId(followedElsewhere), Library.accountId(received.single()))
        val second = Library.applyArtists(next, plan)
        assertEquals(next, second)
        val removal = Library.setPlan(emptyList(), listOf(Library.accountId(followedElsewhere)))
        assertTrue(Library.applyArtists(second, removal).isEmpty())
        val ambiguous = Library.applyArtists(listOf(nameOnly), Library.setPlan(
            listOf(Library.artistJson(withBrowseId), Library.artistJson(namesake)), emptyList(),
        ))
        assertEquals(setOf(nameOnly, withBrowseId, namesake).map(Library::accountId).toSet(), ambiguous.map(Library::accountId).toSet())
        assertEquals(50L, next[0].favoritedAtMs)
        assertEquals(listOf(song.id), next[0].songs.map { it.id })
    }

    private fun writesFile(): File = File.createTempFile("library-writes", ".json").apply {
        delete()
        deleteOnExit()
    }

    // Exercise the key an actual pre-upgrade local item supplies to the queue.
    private fun upgradedId(title: String): String {
        val old = JSONObject().put("id", "song:test band|${title.lowercase()}")
            .put("artist", "Test Band").put("title", title)
        val id = SavedSongRecord.fromJson(old)?.id
        assertEquals("sig:test band|${title.lowercase()}", id)
        return requireNotNull(id)
    }

    @Test
    fun anArtistlessLikeSyncedWithoutItsVideoIdKeepsItsIdAfterAReload() {
        val stored = JSONObject()
            .put("id", "vid:AbC_12-xyz9")
            .put("title", "Dawn")
            .put("artist", "")
            .put("entryKey", "k:dawn")
            .put("externalVideoId", "")
        val reloaded = SongCollectionReducer.decode(JSONObject().put("items", JSONArray().put(stored)).toString())
        assertEquals(listOf("vid:AbC_12-xyz9"), reloaded.map { it.id })
    }

    @Test
    fun aRejectedLikeCannotStarveAnotherSong() {
        val bad = "like:${upgradedId("Dawn")}"
        val good = "like:${upgradedId("Dusk")}"
        val sent = mutableListOf<String>()
        val writes = Library.writes(writesFile()) { key, _ ->
            if (key != bad) sent += key
            key != bad
        }
        writes.enqueue(bad, null)
        writes.enqueue(good, null)
        repeat(3) { assertFalse(writes.flush()) }
        assertEquals(listOf(good), sent)
        assertEquals(setOf(bad), writes.pending())
    }

    @Test
    fun anUnlikeWhoseDeleteFailedStaysUnlikedAcrossAReloadUntilTheAccountTakesIt() {
        val dawn = "like:${upgradedId("Dawn")}"
        val file = writesFile()
        val first = Library.writes(file) { _, _ -> error("relay unreachable") }
        first.enqueue(dawn, null)
        assertFalse(first.flush())

        val sent = mutableListOf<String>()
        val reloaded = Library.writes(file) { key, value ->
            sent += (if (value == null) "del " else "put ") + key
            true
        }
        assertEquals(setOf(dawn), reloaded.pending())
        val fromAccount = JSONObject().put("id", "sig:test band|dawn").put("title", "Dawn").put("artist", "Test Band")
        val plan = Library.withoutPending(Library.setPlan(listOf(fromAccount), emptyList()), "like:", reloaded.pending())
        assertEquals(
            "the account still holding the like does not bring it back",
            emptyList<String>(),
            Library.applyLiked(emptyList(), plan).map { it.id },
        )
        assertTrue(reloaded.flush())
        assertEquals(listOf("del $dawn"), sent)
        assertTrue(reloaded.pending().isEmpty())
    }

    @Test
    fun twoUnlikesMadeTogetherBothReachTheAccountWhenTheFirstDeleteFails() {
        val dawn = "like:${upgradedId("Dawn")}"
        val dusk = "like:${upgradedId("Dusk")}"
        val inFlight = CountDownLatch(1)
        val release = CountDownLatch(1)
        val calls = AtomicInteger()
        val sent = Collections.synchronizedList(mutableListOf<String>())
        val writes = Library.writes(writesFile()) { key, _ ->
            if (calls.getAndIncrement() == 0) {
                inFlight.countDown()
                assertTrue(release.await(10, TimeUnit.SECONDS))
                false
            } else {
                sent += key
                true
            }
        }
        writes.enqueue(dawn, null)
        val first = thread { writes.flush() }
        assertTrue(inFlight.await(10, TimeUnit.SECONDS))
        writes.enqueue(dusk, null)
        val second = thread { writes.flush() }
        release.countDown()
        first.join(10_000)
        second.join(10_000)
        assertEquals("neither delete is lost", listOf(dawn, dusk), sent.toList())
        assertTrue(writes.pending().isEmpty())
    }

    @Test
    fun aLikeMadeWhileItsUnlikeIsGoingOutGoesOutAfterIt() {
        val dawn = "like:${upgradedId("Dawn")}"
        val inFlight = CountDownLatch(1)
        val release = CountDownLatch(1)
        val sent = Collections.synchronizedList(mutableListOf<String>())
        val writes = Library.writes(writesFile()) { key, value ->
            if (value == null) {
                inFlight.countDown()
                assertTrue(release.await(10, TimeUnit.SECONDS))
            }
            sent += (if (value == null) "del " else "put ") + key
            true
        }
        writes.enqueue(dawn, null)
        val flushing = thread { writes.flush() }
        assertTrue(inFlight.await(10, TimeUnit.SECONDS))
        writes.enqueue(dawn, JSONObject().put("id", "sig:test band|dawn").put("title", "Dawn"))
        release.countDown()
        flushing.join(10_000)
        assertTrue(writes.flush())
        assertEquals(listOf("del $dawn", "put $dawn"), sent.toList())
        assertTrue(writes.pending().isEmpty())
    }

    /** The song id rule every client shares, read from the checkout's spec/song-id-vectors.json. */
    private fun songIdVectors(): JSONObject {
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        while (dir != null && !File(dir, "spec/song-id-vectors.json").isFile) dir = dir.parentFile
        assertNotNull("spec/song-id-vectors.json holds the cases every client reads", dir)
        return JSONObject(File(dir!!, "spec/song-id-vectors.json").readText())
    }

    @Test
    fun songIdsMatchTheSharedVectors() {
        assertEquals(upgradedId("Dawn"), canonicalSongId("Dawn", "Test Band"))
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
        assertEquals(upgradedId("Dawn"), canonicalSongId("Dawn (feat. Guest)", "Test Band"))
        val migrations = songIdVectors().getJSONArray("migrations")
        for (i in 0 until migrations.length()) {
            val m = migrations.getJSONObject(i)
            val items = JSONArray().put(m.getJSONObject("stored"))
            val decoded = SongCollectionReducer.decode(JSONObject().put("items", items).toString())
            assertEquals(m.getString("case"), listOf(m.getString("id")), decoded.map { it.id })
        }
    }
}
