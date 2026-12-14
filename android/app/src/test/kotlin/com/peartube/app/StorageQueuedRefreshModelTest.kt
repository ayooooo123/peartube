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
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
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
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/**
 * Stands in for the engine behind Worker. The first storage read waits for the test; later reads answer at
 * once. It counts every read and the most reads in flight at one time.
 */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowStorageEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method != "storageBreakdown") throw WorkerException("not in this test: $method")
        val n = reads.incrementAndGet()
        maxActive.accumulateAndGet(active.incrementAndGet(), ::maxOf)
        try {
            if (n > 1) return totals(500L)
            started.countDown()
            check(release.await(10, TimeUnit.SECONDS)) { "the test never released the first read" }
            return totals(900L)
        } finally {
            active.decrementAndGet()
        }
    }

    companion object {
        val reads = AtomicInteger()
        val active = AtomicInteger()
        val maxActive = AtomicInteger()
        @Volatile var started = CountDownLatch(1)
        @Volatile var release = CountDownLatch(1)

        fun reset() {
            reads.set(0)
            active.set(0)
            maxActive.set(0)
            started = CountDownLatch(1)
            release = CountDownLatch(1)
        }

        private fun totals(bytes: Long): JSONObject =
            JSONObject().put("summary", JSONObject().put("corestoreDiskBytes", bytes))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [ShadowStorageEngineBridge::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class StorageQueuedRefreshModelTest {
    @Before fun resetEngine() = ShadowStorageEngineBridge.reset()

    @Test
    fun inspectDuringReadStartsExactlyOneMoreRead() {
        val engine = ShadowStorageEngineBridge
        val model = AppModel(RuntimeEnvironment.getApplication())
        var failure: Throwable? = null
        try {
            try {
                model.inspectStorageBreakdown()
                assertTrue("the first read reached the engine", engine.started.await(10, TimeUnit.SECONDS))
                model.inspectStorageBreakdown() // the user asks again while the first read is in flight
            } finally {
                engine.release.countDown() // a failed step must never leave the first read waiting
            }
            // Busy ends only after the last read returns, so no read is in flight or left to start here.
            val idle = runBlocking { withTimeoutOrNull(10_000) { model.storageBreakdownBusy.first { !it } } }
            assertNotNull("the inspection ended", idle)
            assertEquals("reads for one request plus one request during it", 2, engine.reads.get())
            assertEquals("reads in flight at one time, at most", 1, engine.maxActive.get())
            assertEquals("reads still in flight", 0, engine.active.get())
            assertEquals(
                "a request during a read shows the totals read after it",
                500L,
                model.storageBreakdown.value?.corestoreDiskBytes,
            )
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
