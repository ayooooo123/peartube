package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/** Stands in for the engine behind Worker: every storage read answers the same totals at once. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowTotalsGuardEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method == "unlistedFiles") {
            return files ?: throw WorkerException("not in this test: $method")
        }
        if (method != "storageBreakdown") throw WorkerException("not in this test: $method")
        reads.incrementAndGet()
        return JSONObject().put(
            "summary",
            JSONObject().put("corestoreDiskBytes", DISK_BYTES).put("rocksdbLiveBytes", LIVE_BYTES),
        )
    }

    companion object {
        const val DISK_BYTES = 900L
        const val LIVE_BYTES = 400L
        val reads = AtomicInteger()
        @Volatile var files: JSONArray? = null
    }
}

/** Inspect Storage through AppModel shows the totals that the engine reports. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowTotalsGuardEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class StorageInspectTotalsGuardTest {
    @Before fun resetEngine() {
        ShadowTotalsGuardEngineBridge.reads.set(0)
        ShadowTotalsGuardEngineBridge.files = null
    }

    @Test
    fun inspectNamesUnlistedFilesAndKeepsTheirLinksOutOfTheSharedReport() {
        val link = "peartube://watch/" + "a".repeat(64) + ":0:3:0:1700?id=x"
        ShadowTotalsGuardEngineBridge.files = JSONArray()
            .put(JSONObject().put("title", JSONObject.NULL).put("size", 1700L).put("localBytes", 1700L)
                .put("lastUsedAt", 5L).put("link", link))
            .put(JSONObject().put("title", "Saved").put("size", 900L).put("localBytes", 300L)
                .put("lastUsedAt", 0L).put("link", JSONObject.NULL))
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            model.inspectStorageBreakdown()
            assertNotNull(
                "the inspection ended",
                runBlocking { withTimeoutOrNull(10_000) { model.storageBreakdownBusy.first { !it } } },
            )
            val shown = model.storageBreakdown.value!!
            assertEquals(
                listOf(UnlistedFile(null, 1700L, 1700L, 5L, link), UnlistedFile("Saved", 900L, 300L, 0L, null)),
                shown.unlistedFiles,
            )
            assertTrue("the report that Copy shares has no file key", "a".repeat(64) !in shown.rawJson)
        } finally {
            shutDown(model)
        }
    }

    @Test
    fun inspectShowsTheTotalsThatTheEngineReports() {
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            model.inspectStorageBreakdown()
            // Busy turns true before the read starts, so its end means the read finished.
            val idle = runBlocking { withTimeoutOrNull(10_000) { model.storageBreakdownBusy.first { !it } } }
            assertNotNull("the inspection ended", idle)
            assertEquals("reads for one request", 1, ShadowTotalsGuardEngineBridge.reads.get())
            assertNull("no inspection error", model.storageBreakdownError.value)
            val shown = model.storageBreakdown.value
            assertNotNull("totals are shown", shown)
            assertEquals("disk bytes shown", 900L, shown!!.corestoreDiskBytes)
            assertEquals("live bytes shown", 400L, shown.rocksdbLiveBytes)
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
}
