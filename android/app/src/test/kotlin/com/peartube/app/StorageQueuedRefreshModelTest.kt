package com.peartube.app

import android.app.Application
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.flow.first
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
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/** Stands in for the engine behind Worker: the first storage read waits for the test, later reads answer at once. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowStorageEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        if (method != "storageBreakdown") throw WorkerException("not in this test: $method")
        if (reads.incrementAndGet() > 1) return totals(500L)
        started.countDown()
        check(release.await(10, TimeUnit.SECONDS)) { "the test never released the first read" }
        return totals(900L)
    }

    companion object {
        val reads = AtomicInteger()
        @Volatile var started = CountDownLatch(1)
        @Volatile var release = CountDownLatch(1)

        fun reset() {
            reads.set(0)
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
    fun inspectDuringReadShowsTotalsFromTheLaterRead() {
        val model = AppModel(RuntimeEnvironment.getApplication())
        try {
            model.inspectStorageBreakdown()
            assertTrue("the first read reached the engine", ShadowStorageEngineBridge.started.await(10, TimeUnit.SECONDS))
            model.inspectStorageBreakdown() // the user asks again while the first read is in flight
        } finally {
            ShadowStorageEngineBridge.release.countDown()
        }
        val idle = runBlocking { withTimeoutOrNull(10_000) { model.storageBreakdownBusy.first { !it } } }
        assertNotNull("the inspection ended", idle)
        assertEquals(
            "a request during a read shows the totals read after it",
            500L,
            model.storageBreakdown.value?.corestoreDiskBytes,
        )
    }
}
