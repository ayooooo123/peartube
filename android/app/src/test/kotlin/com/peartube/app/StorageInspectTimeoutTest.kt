package com.peartube.app

import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

// A read that times out inside itself throws a CancellationException while the inspection is still live.
// It is a failed read, not an ended app scope.
class StorageInspectTimeoutTest {
    @Test
    fun timedOutReadAfterClearDropsOlderTotalsAndRetryRestoresThem() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val disk = AtomicLong(900L)
        val reads = AtomicInteger(0)
        val inspection = StorageInspection(scope) {
            val bytes = disk.get()
            if (reads.incrementAndGet() == 2) withTimeout(50) { awaitCancellation() }
            StorageBreakdown(corestoreDiskBytes = bytes)
        }
        suspend fun shows(bytes: Long) =
            withTimeout(5_000) { inspection.breakdown.first { it?.corestoreDiskBytes == bytes } }
        suspend fun idle() = withTimeout(5_000) { inspection.busy.first { !it } }
        try {
            inspection.request()
            assertEquals(900L, shows(900L)?.corestoreDiskBytes)
            idle()
            disk.set(100L)
            inspection.refreshIfShown() // Clear Cache asks again, and that read times out
            withTimeout(5_000) { inspection.error.first { it != null } }
            idle()
            assertNotNull("the timeout shows as an error", inspection.error.value)
            assertEquals(
                "totals from before the clear never show beside the timeout",
                null,
                inspection.breakdown.value?.corestoreDiskBytes,
            )

            disk.set(75L)
            inspection.request() // user taps Inspect Storage again, and the read succeeds
            shows(75L)
            idle()
            assertEquals(3, reads.get())
            assertEquals(75L, inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(null, inspection.error.value)
        } finally {
            scope.cancel()
        }
    }
}
