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
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.Continuation

/** Stands in for the engine behind Worker: every storage read answers the same totals at once. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowTotalsGuardEngineBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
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
    @Before fun resetEngine() = ShadowTotalsGuardEngineBridge.reads.set(0)

    @Test
    fun inspectShowsTheTotalsThatTheEngineReports() = withTestModel { model ->
        model.inspectStorageBreakdown()
        val idle = runBlocking { withTimeoutOrNull(10_000) { model.storageBreakdownBusy.first { !it } } }
        assertNotNull("the inspection ended", idle)
        assertEquals("reads for one request", 1, ShadowTotalsGuardEngineBridge.reads.get())
        assertNull("no inspection error", model.storageBreakdownError.value)
        val shown = model.storageBreakdown.value
        assertNotNull("totals are shown", shown)
        assertEquals("disk bytes shown", 900L, shown!!.corestoreDiskBytes)
        assertEquals("live bytes shown", 400L, shown.rocksdbLiveBytes)
    }
}
