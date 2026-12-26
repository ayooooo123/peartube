package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/** Stands in for the engine: Clear Cache frees what the test says, and the old store folder's reclaim reports 5 GB. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowClearCacheEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? = when (method) {
        "clearCache" -> JSONObject().put("clearedBytes", cleared).put("reclaimedBytes", reclaimed)
        "reclaimLegacyStorage" -> {
            reclaims.incrementAndGet()
            JSONObject().put("removed", 1).put("freedBytes", 5L shl 30)
        }
        else -> throw WorkerException("not in this test: $method")
    }

    companion object {
        @Volatile var cleared = 0L
        @Volatile var reclaimed = 0L
        val reclaims = AtomicInteger()
    }
}

/** Clear Cache tells the user the bytes that the cache freed, and never those of an old store folder. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowClearCacheEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class ClearCacheResultTest {
    @Before fun resetEngine() = ShadowClearCacheEngineBridge.reclaims.set(0)

    @Test fun namesTheBytesThatTheCacheFreed() =
        assertEquals("Cleared the cache. Freed 2.0 MB.", noticeAfterClear(cleared = 9L shl 20, reclaimed = 2L shl 20))

    @Test fun saysWhenNoSpaceWasFreedYet() =
        assertEquals("Cleared the cache. No space was freed yet.", noticeAfterClear(cleared = 9L shl 20, reclaimed = 0L))

    @Test fun saysWhenThereWasNothingToClear() =
        assertEquals("Nothing to clear. No space was freed.", noticeAfterClear(cleared = 0L, reclaimed = 0L))

    private fun noticeAfterClear(cleared: Long, reclaimed: Long): String? {
        val app = RuntimeEnvironment.getApplication()
        assertTrue(File(app.noBackupFilesDir, "trackers/default/corestore").mkdirs())
        ShadowClearCacheEngineBridge.cleared = cleared
        ShadowClearCacheEngineBridge.reclaimed = reclaimed
        val model = AppModel(app)
        try {
            model.clearCache()
            // Not model.error: a unit test has no worklet, so the model always reports a failed start there.
            waitUntil { model.notice.value?.startsWith("Clearing") == false }
            assertTrue("the old store folder was offered to the engine", ShadowClearCacheEngineBridge.reclaims.get() > 0)
            return model.notice.value
        } finally {
            shutDown(model)
        }
    }

    /** onCleared() leaves the scopes and the worklet thread that AppModel, Worker and EngineBridge own. */
    private fun shutDown(model: AppModel) {
        model.onCleared()
        val bridge = privateField(model.worker, "bridge")
        val jobs = listOf(model to "scope", model.worker to "scope", bridge to "writerScope")
            .map { (owner, name) -> (privateField(owner, name) as CoroutineScope).coroutineContext.job }
        jobs.forEach { it.cancel() }
        (privateField(model.worker, "lifecycle") as ExecutorCoroutineDispatcher).close()
        waitUntil { jobs.all { it.isCompleted } }
    }

    private fun waitUntil(done: () -> Boolean) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!done() && System.nanoTime() < deadline) {
            shadowOf(Looper.getMainLooper()).idle() // work on Dispatchers.Main runs here
            Thread.sleep(10)
        }
        assertTrue("finished within 10 s", done())
    }

    private fun privateField(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
