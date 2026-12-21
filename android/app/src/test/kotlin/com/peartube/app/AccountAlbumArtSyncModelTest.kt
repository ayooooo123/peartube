package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/** Stands in for the engine. Like the engine, its account merge plan lists every album-art record each time. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowAccountArtEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method != "accountMergePlan") throw WorkerException("not in this test: $method")
        val art = JSONObject()
        for ((album, url) in albums) {
            val record = JSONObject().put("artist", "Artist A").put("album", album).put("url", url)
            art.put("artist a::${album.lowercase()}", record)
        }
        return JSONObject().put("albumArt", art)
    }

    companion object {
        /** The art URL of each album by Artist A in the account. */
        @Volatile var albums: Map<String, String> = emptyMap()
    }
}

/**
 * The art cache folder. The art cache creates it before each file it writes, so it notes the thread of each
 * write and the most writes in progress at one time. The first write waits up to [holdFirstMs] for a second
 * one, so two merges that can overlap do.
 */
private class ArtDir(parent: File, private val holdFirstMs: Long = 0) : File(parent, "lumen-art") {
    val writers = CopyOnWriteArrayList<Thread>()
    val mostAtOnce = AtomicInteger()
    private val active = AtomicInteger()

    override fun mkdirs(): Boolean {
        writers += Thread.currentThread()
        mostAtOnce.accumulateAndGet(active.incrementAndGet(), ::maxOf)
        try {
            if (writers.size == 1) {
                val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(holdFirstMs)
                while (active.get() < 2 && System.nanoTime() < deadline) Thread.sleep(5)
            }
            return super.mkdirs()
        } finally {
            active.decrementAndGet()
        }
    }
}

/** Account syncs and the album art that the account holds. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowAccountArtEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class AccountAlbumArtSyncModelTest {
    @get:Rule val tmp = TemporaryFolder()

    @Before fun clearArtUrls() = ExternalDiscoveryApi.clearAlbumArtMemoryCacheForTesting()

    @After
    fun resetArtCache() {
        ShadowAccountArtEngineBridge.albums = emptyMap()
        ExternalImageCache.setDiskDirectoryForTesting(null)
        ExternalDiscoveryApi.clearAlbumArtMemoryCacheForTesting()
    }

    // Each account change starts a sync of the whole merge plan. When every sync wrote the art of every record
    // on the main thread, a Pixel 5a skipped about 250 frames (4 s) per sync.
    @Test
    fun accountSyncWritesOnlyNewOrChangedAlbumArtAndOffTheMainThread() {
        val engine = ShadowAccountArtEngineBridge
        val artDir = ArtDir(tmp.root)
        withModel(artDir) { model ->
            engine.albums = mapOf("Album A" to ART_A, "Album B" to ART_B)
            runBlocking { model.syncFromAccount() }
            assertEquals(ART_A, ExternalDiscoveryApi.cachedAlbumArtUrl("Artist A", "Album A"))
            assertEquals(ART_B, ExternalDiscoveryApi.cachedAlbumArtUrl("Artist A", "Album B"))
            assertEquals("one write per record", 2, artDir.writers.size)
            val main = Looper.getMainLooper().thread
            assertTrue("no art write runs on the main thread", artDir.writers.none { it === main })

            repeat(3) { runBlocking { model.syncFromAccount() } }
            assertEquals("syncs of unchanged records write nothing", 2, artDir.writers.size)

            engine.albums = mapOf("Album A" to ART_A, "Album B" to ART_B2)
            runBlocking { model.syncFromAccount() }
            assertEquals("a sync writes only the changed record", 3, artDir.writers.size)
            assertEquals(ART_B2, ExternalDiscoveryApi.cachedAlbumArtUrl("Artist A", "Album B"))
        }
    }

    // Account syncs can overlap: on a Pixel 5a cold start, two syncs merged album art at the same time. If two
    // merges wrote at once, the older sync could write its URL last while the record of merged art keeps the
    // newer URL, and every later sync would skip that record.
    @Test
    fun overlappingAccountSyncsMergeAlbumArtOneAtATime() {
        ShadowAccountArtEngineBridge.albums = mapOf("Album A" to ART_A, "Album B" to ART_B)
        val artDir = ArtDir(tmp.root, holdFirstMs = 2_000)
        withModel(artDir) { model ->
            runBlocking { List(2) { async { model.syncFromAccount() } }.awaitAll() }
            assertEquals("one write per record", 2, artDir.writers.size)
            assertEquals("one merge writes at a time", 1, artDir.mostAtOnce.get())
        }
    }

    // A failed art write must not count as merged. Each later sync skipped such a record, so its art file stayed
    // missing until the app started again.
    @Test
    fun aSyncWritesTheAlbumArtThatAnEarlierSyncFailedToWrite() {
        ShadowAccountArtEngineBridge.albums = mapOf("Album A" to ART_A)
        val artDir = ArtDir(tmp.root)
        withModel(artDir) { model ->
            // A file in place of the art folder makes every art write fail.
            assertTrue(artDir.createNewFile())
            runBlocking { model.syncFromAccount() }
            assertTrue(artDir.delete())

            runBlocking { model.syncFromAccount() }
            val names = artDir.list().orEmpty().toList()
            assertEquals("no temp file is left: $names", emptyList<String>(), names.filter { it.endsWith(".tmp") })
            val artFiles = artDir.listFiles { f -> f.name.endsWith(".url") }.orEmpty()
            assertEquals("the art URL is on disk", listOf(ART_A), artFiles.map { it.readText(Charsets.UTF_8) })
        }
    }

    /** Runs [block] with a new model whose art cache is [artDir], then shuts the model down. */
    private fun withModel(artDir: ArtDir, block: (AppModel) -> Unit) {
        val model = AppModel(RuntimeEnvironment.getApplication())
        ExternalImageCache.setDiskDirectoryForTesting(artDir)
        artDir.writers.clear()
        var failure: Throwable? = null
        try {
            block(model)
        } catch (t: Throwable) {
            failure = t
            throw t
        } finally {
            // A cleanup failure must not hide the test's own failure.
            try {
                shutDown(model)
            } catch (t: Throwable) {
                failure?.addSuppressed(t) ?: throw t
            }
        }
    }

    /**
     * onCleared() leaves the scopes and the worklet thread that AppModel, Worker and EngineBridge own. This
     * ends each of them and checks that each one ended within a bound. Shared dispatchers stay untouched.
     */
    private fun shutDown(model: AppModel) {
        model.onCleared()
        val worker = model.worker
        val bridge = privateField(worker, "bridge")
        val jobs = listOf(
            "AppModel.scope" to (privateField(model, "scope") as CoroutineScope).coroutineContext.job,
            "Worker.scope" to (privateField(worker, "scope") as CoroutineScope).coroutineContext.job,
            "EngineBridge.writerScope" to (privateField(bridge, "writerScope") as CoroutineScope).coroutineContext.job,
        )
        jobs.forEach { it.second.cancel() }
        val lifecycle = privateField(worker, "lifecycle") as ExecutorCoroutineDispatcher
        lifecycle.close()
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (jobs.any { !it.second.isCompleted } && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle() // children on Dispatchers.Main finish cancelling here
            Thread.sleep(10)
        }
        jobs.forEach { (name, job) -> assertTrue("$name ended", job.isCompleted) }
        assertTrue(
            "the Worker.lifecycle thread ended",
            (lifecycle.executor as ExecutorService).awaitTermination(10, TimeUnit.SECONDS),
        )
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!

    private companion object {
        const val ART_A = "https://coverartarchive.org/release/a/front-500.jpg"
        const val ART_B = "https://coverartarchive.org/release/b/front-500.jpg"
        const val ART_B2 = "https://coverartarchive.org/release/b2/front-500.jpg"
    }
}
