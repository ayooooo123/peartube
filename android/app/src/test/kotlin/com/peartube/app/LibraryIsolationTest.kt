package com.peartube.app

import android.app.Application
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.Job
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.ConcurrentLinkedQueue
import kotlinx.coroutines.cancel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
class LibraryIsolationTest {
    private val app: Application get() = RuntimeEnvironment.getApplication()
    private val old = "a".repeat(64)
    private val next = "b".repeat(64)
    private val song = SavedSongRecord("sig:band|dawn", "Dawn", "Band")
    private val artist = FavoriteArtistRecord(name = "Band")
    private val models = mutableListOf<AppModel>()
    private fun Any.field(name: String): Any {
        val field = javaClass.declaredFields.firstOrNull { it.name == name }
            ?: throw AssertionError("${javaClass.simpleName} has no $name")
        field.isAccessible = true
        return field.get(this) ?: throw AssertionError("$name was not initialized")
    }
    private fun AppModel.call(name: String, vararg args: Any): Any? {
        val method = javaClass.declaredMethods.single { it.name == name }
        method.isAccessible = true
        return method.invoke(this, *args)
    }

    @After fun close() {
        models.forEach { model ->
            model.onCleared()
            (model.field("scope") as CoroutineScope).cancel()
            (model.worker.field("scope") as CoroutineScope).cancel()
            (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
            (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        }
        models.clear()
    }

    private fun AppModel.observe(channel: String) {
        call("recordStatus", Status.from(JSONObject().put("channel", channel)))
    }
    private fun start(channel: String) = AppModel(app).also { models += it; it.observe(channel) }
    private fun AppModel.snapshot() = call("buildAccountLocalSnapshot") as JSONObject
    private fun AppModel.keys(): Set<*> {
        val queue = field("libraryWrites")
        return queue.javaClass.getMethod("pendingKeys").invoke(queue) as Set<*>
    }
    private fun seed() {
        File(app.filesDir, "liked-songs.json").writeText(SongCollectionReducer.encode(listOf(song)))
        File(app.filesDir, "favorite-artists.json").writeText(FavoriteArtistReducer.encode(listOf(artist)))
        val queue = JSONArray().put(JSONObject().put("key", "like:old")).put(JSONObject().put("key", "artist:old"))
        File(app.filesDir, "library-writes.json").writeText(queue.toString())
    }

    @Test fun importPersistsTheWholeBatchOnceBeforeItsFirstSend() {
        val model = start(old)
        val queue = model.field("libraryWrites")
        val file = File(app.filesDir, "batch.json")
        val snapshots = linkedSetOf<String>()
        // Observe the last committed queue before each replacement, then the
        // final one at dispatch. Never expose a partially imported collection.
        val observed = object : File(file.path) {
            override fun getPath(): String {
                if (file.exists()) snapshots.add(file.readText())
                return super.getPath()
            }
        }
        queue.javaClass.getDeclaredField("file").apply { isAccessible = true }.set(queue, observed)
        val records = (1..20).map { song.copy(id = "key:$it", title = "Song $it") }
        val expected = records.map { "like:${it.id}" }
        val atSend = ConcurrentLinkedQueue<Pair<Int, List<String>>>()
        val writer: (String, JSONObject?) -> Boolean = { _, _ ->
            val persisted = file.readText()
            snapshots.add(persisted)
            val rows = JSONArray(persisted)
            atSend.add(snapshots.size to List(rows.length()) { rows.getJSONObject(it).getString("key") })
            false
        }
        queue.javaClass.getDeclaredField("send").apply { isAccessible = true }.set(queue, writer)
        model.likedSongs.value = records
        model.snapshot()
        val upload = JSONObject().put("upload", JSONArray(records.map { it.id }))
        model.call("uploadLocalLibraryItems", AccountMergePlan.from(JSONObject().put("likedSongs", upload)))
        queue.javaClass.getMethod("flush").invoke(queue)
        assertEquals(1 to expected, atSend.peek())
    }

    @Test fun batchLikesAndUnlikesQueueEveryChangedSongOnce() {
        val model = start(old)
        val queue = model.field("libraryWrites")
        val sent = ConcurrentLinkedQueue<Pair<String, String?>>()
        val writer: (String, JSONObject?) -> Boolean = { key, value ->
            sent.add(key to value?.getString("title"))
            true
        }
        queue.javaClass.getDeclaredField("send").apply { isAccessible = true }.set(queue, writer)
        val tracks = listOf(song, song.copy(id = "sig:band|dusk", title = "Dusk")).map {
            it.toPlayableTrackItem(LibraryCatalog.Empty)
        }
        val expected = mapOf("like:sig:band|dawn" to "Dawn", "like:sig:band|dusk" to "Dusk")
        for (liked in listOf(true, false)) {
            model.setTracksLiked(tracks + tracks.first(), liked)
            model.setTracksLiked(tracks, liked)
            queue.javaClass.getMethod("flush").invoke(queue)
            assertEquals(2, sent.size)
            assertEquals(if (liked) expected else expected.mapValues { null }, sent.toMap())
            sent.clear()
        }
    }

    @Test fun remoteUnfollowRemovesAnEnrichedQuickPickAfterRestart() = enrichedQuickPick(remote = true)
    @Test fun localUnfollowDeletesOnlyTheOriginalQuickPickKeyAfterRestart() = enrichedQuickPick(remote = false)

    private fun enrichedQuickPick(remote: Boolean) {
        val model = start(old)
        model.favoriteArtists.value = listOf(artist)
        fun snapshotId(): String {
            val follows = model.snapshot().optJSONArray("followedArtists")
            assertEquals(1, follows?.length())
            return follows!!.getJSONObject(0).getString("id")
        }
        val original = snapshotId()
        assertEquals("name:band", original)
        val browseId = "UCResolvedBand"
        model.updateFavoriteArtistDiscography(browseId, artist.name, emptyList(), artUrl = "https://example.org/band.jpg")
        val restored = FavoriteArtistReducer.decode(FavoriteArtistReducer.encode(model.favoriteArtists.value))
        assertEquals(browseId, restored.single().browseId)
        model.favoriteArtists.value = restored
        val enriched = snapshotId()
        if (remote) {
            val removal = JSONObject().put("remove", JSONArray().put(original))
            model.call("applyRemoteLibraryPlans", AccountMergePlan.from(JSONObject().put("followedArtists", removal)))
            assertTrue("the original tombstone removes the enriched artist", model.favoriteArtists.value.isEmpty())
            assertTrue(model.keys().isEmpty())
        } else {
            val queue = model.field("libraryWrites")
            val sent = ConcurrentLinkedQueue<Pair<String, JSONObject?>>()
            val writer: (String, JSONObject?) -> Boolean = { key, value ->
                sent.add(key to value)
                true
            }
            queue.javaClass.getDeclaredField("send").apply { isAccessible = true }.set(queue, writer)
            model.toggleFavoriteArtist(FollowSource.External, browseId, artist.name)
            queue.javaClass.getMethod("flush").invoke(queue)
            assertEquals(listOf("artist:$original" to null), sent.toList())
            assertTrue(model.keys().isEmpty())
        }
        assertEquals(original, enriched)
        assertEquals(0, model.snapshot().getJSONArray("followedArtists").length())
    }

    @Test fun localUnfollowAfterTwoDeviceFollowRetiresBothKeys() = reconcileFollows(remote = false)
    @Test fun remoteUnfollowAfterTwoDeviceFollowRetiresBothKeys() = reconcileFollows(remote = true)

    private fun reconcileFollows(remote: Boolean) {
        val model = start(old)
        model.settings.value = model.settings.value.copy(privateRouting = true)
        val queue = model.field("libraryWrites")
        val sent = ConcurrentLinkedQueue<Pair<String, JSONObject?>>()
        val writer: (String, JSONObject?) -> Boolean = { key, value -> sent.add(key to value); true }
        queue.javaClass.getDeclaredField("send").apply { isAccessible = true }.set(queue, writer)
        val name = "name:band"
        val strong = "external:554341"
        val other = "external:554342"
        fun record(id: String, browse: String) = JSONObject().put("id", id).put("name", "Band").put("browseId", browse)
        fun merge(put: List<JSONObject>, remove: List<String> = emptyList()) {
            model.snapshot()
            val changes = JSONObject().put("put", JSONArray(put)).put("remove", JSONArray(remove))
            val plan = AccountMergePlan.from(JSONObject().put("followedArtists", changes))
            model.call("applyRemoteLibraryPlans", plan)
            model.call("uploadLocalLibraryItems", plan)
            queue.javaClass.getMethod("flush").invoke(queue)
        }
        model.favoriteArtists.value = if (remote) listOf(FavoriteArtistRecord(name = "Band", browseId = "UCA")) else listOf(artist)
        merge(if (remote) listOf(record(name, "")) else listOf(record(strong, "UCA")))
        assertEquals(listOf("artist:$name" to null), sent.toList())
        sent.clear()
        model.favoriteArtists.value = FavoriteArtistReducer.decode(FavoriteArtistReducer.encode(model.favoriteArtists.value))
        merge(listOf(record(strong, "UCA"), record(other, "UCB")))
        assertEquals(setOf("UCA", "UCB"), model.favoriteArtists.value.map { it.browseId }.toSet())
        assertEquals(2, model.favoriteArtists.value.size)
        assertTrue(sent.isEmpty())
        if (remote) {
            merge(emptyList(), listOf(strong))
            assertTrue(sent.isEmpty())
        } else {
            model.toggleFavoriteArtist(FollowSource.External, "UCA", "Band")
            queue.javaClass.getMethod("flush").invoke(queue)
            assertEquals(listOf("artist:$strong" to null), sent.toList())
            sent.clear()
        }
        merge(listOf(record(other, "UCB")))
        assertEquals(listOf("UCB"), model.favoriteArtists.value.map { it.browseId })
        assertTrue(sent.isEmpty())
    }

    @Test fun failedBurstHasOneRetryAndSwitchCancelsIt() {
        val model = start(old)
        assertEquals(0, model.snapshot().optJSONArray("likedSongs")?.length())
        val parent = (model.field("scope") as CoroutineScope).coroutineContext[Job]!!
        val original = parent.children.toSet()
        val failed = CountDownLatch(1)
        val sent = ConcurrentLinkedQueue<String>()
        val keys = (1..24).map { "like:key:$it" }
        val delivered = CountDownLatch(keys.size)
        fun writer(accept: Boolean) {
            val queue = model.field("libraryWrites")
            val callback: (String, JSONObject?) -> Boolean = { key, _ ->
                if (accept) {
                    sent.add(key)
                    delivered.countDown()
                } else failed.countDown()
                accept
            }
            queue.javaClass.getDeclaredField("send").apply { isAccessible = true }.set(queue, callback)
        }
        writer(false)
        keys.forEach { model.call("writeLibraryItem", it, JSONObject().put("title", "Song")) }
        assertTrue(failed.await(5, TimeUnit.SECONDS))
        val retries = parent.children.filterNot { it in original }.toList()
        assertEquals(1, retries.size)
        assertEquals(keys.toSet(), model.keys())
        model.observe(next)
        assertTrue(retries.single().isCancelled)
        assertTrue(model.keys().isEmpty())
        model.observe(old)
        writer(true)
        model.call("flushLibraryWrites")
        assertTrue(delivered.await(5, TimeUnit.SECONDS))
        // flush serializes with the sender, including its last durable acknowledgment.
        val queue = model.field("libraryWrites")
        queue.javaClass.getMethod("flush").invoke(queue)
        assertEquals(keys, sent.toList())
        assertTrue(model.keys().isEmpty())
    }

    @Test fun replacementAndRestartNeverAdvertiseTheOtherLibrary() {
        seed()
        val model = start(old)
        assertEquals(1, model.likedSongs.value.size)
        assertEquals(1, model.favoriteArtists.value.size)
        model.observe(next)
        val snapshot = model.snapshot()
        assertEquals(0, snapshot.optJSONArray("likedSongs")?.length())
        assertEquals(0, snapshot.optJSONArray("followedArtists")?.length())
        assertTrue(model.keys().isEmpty())
        close()
        val restarted = start(next)
        assertTrue(restarted.likedSongs.value.isEmpty())
        assertTrue(restarted.favoriteArtists.value.isEmpty())
        assertTrue(restarted.keys().isEmpty())
        restarted.observe(old)
        assertEquals(listOf(song.id), restarted.likedSongs.value.map { it.id })
        assertEquals(listOf(artist.name), restarted.favoriteArtists.value.map { it.name })
        assertEquals(setOf("like:old", "artist:old"), restarted.keys())
    }

    @Test fun delayedOldPlanCannotCrossChannelsAndOnlyExplicitImportCopiesItems() {
        seed()
        val model = start(old)
        assertEquals(1, model.snapshot().optJSONArray("likedSongs")?.length())
        val oldPlan = AccountMergePlan.from(JSONObject()
            .put("likedSongs", JSONObject().put("put", JSONArray().put(song.toJson())))
            .put("followedArtists", JSONObject().put("put", JSONArray().put(artist.toJson()))))
        model.observe(next)
        model.call("applyRemoteLibraryPlans", oldPlan)
        assertTrue(model.likedSongs.value.isEmpty())
        assertTrue(model.favoriteArtists.value.isEmpty())
        model.observe(old)
        model.call("selectLibrary", next, true)
        close()
        val imported = start(next)
        assertEquals(listOf(song.id), imported.likedSongs.value.map { it.id })
        assertEquals(listOf(artist.name), imported.favoriteArtists.value.map { it.name })
        assertTrue(imported.keys().isEmpty())
    }

    @Test fun delayedMergeCannotRestoreAnAcknowledgedDelete() {
        seed()
        val model = start(old)
        assertEquals(1, model.snapshot().optJSONArray("likedSongs")?.length())
        // Finish a real queued unlike before returning the stale remote result.
        val queue = model.field("libraryWrites")
        val send = queue.javaClass.getDeclaredField("send").apply { isAccessible = true }
        val accept: (String, JSONObject?) -> Boolean = { _, _ -> true }
        send.set(queue, accept)
        model.toggleLikeSong(song)
        queue.javaClass.getMethod("flush").invoke(queue)
        assertTrue(model.keys().isEmpty())
        val puts = JSONArray().put(song.toJson()).put(song.copy(id = "sig:band|dusk", title = "Dusk").toJson())
        val plan = AccountMergePlan.from(JSONObject().put("likedSongs", JSONObject().put("put", puts)))
        model.call("applyRemoteLibraryPlans", plan)
        assertEquals(listOf("Dusk"), model.likedSongs.value.map { it.title })
    }
}
