package com.peartube.app

import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Test

// Inspect Storage while Clear Cache runs: the clear's refresh lands during the inspection and must not be lost.
class StorageInspectRefreshTest {
    private class Harness {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val busy = MutableStateFlow(false)
        val diskBytes = AtomicLong(900L)
        val shown = MutableStateFlow<Long?>(null)
        val runs = AtomicInteger(0)
        val firstRead = CompletableDeferred<Unit>()
        val releaseFirst = CompletableDeferred<Unit>()
        val inspection = LatestRefresh(scope, busy) {
            val read = diskBytes.get()
            if (runs.incrementAndGet() == 1) {
                firstRead.complete(Unit)
                releaseFirst.await()
            }
            shown.value = read
        }
    }

    @Test
    fun clearThatEndsDuringInspectionShowsFreedTotals() = runBlocking {
        val h = Harness()
        try {
            h.inspection.request() // user taps Inspect Storage
            h.firstRead.await() // the inspection has read the totals from before the clear
            h.diskBytes.set(100L) // Clear Cache frees space
            h.inspection.request() // Clear Cache asks for a fresh breakdown
            h.releaseFirst.complete(Unit)

            val fresh = withTimeoutOrNull(5_000) { h.shown.first { it == 100L } }
            assertEquals("Inspect Storage shows the totals after the clear", 100L, fresh ?: h.shown.value)
            withTimeoutOrNull(5_000) { h.busy.first { !it } }
            assertEquals("one rerun after the in-flight inspection", 2, h.runs.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun singleRequestRunsOnce() = runBlocking {
        val h = Harness()
        h.releaseFirst.complete(Unit)
        try {
            h.inspection.request()
            withTimeoutOrNull(5_000) { h.shown.first { it != null } }
            delay(200) // a stray rerun would start within this window
            assertEquals(900L, h.shown.value)
            assertEquals(1, h.runs.get())
            assertEquals(false, h.busy.value)
        } finally {
            h.scope.cancel()
        }
    }
}
