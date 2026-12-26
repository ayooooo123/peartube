package com.peartube.app

import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

// Inspect Storage without a clear that overlaps it: one read per request, errors, retries and cancellation.
class StorageInspectionTest {
    /** Read n waits for [gate] when n is in [held], and fails when n is in [failing]. */
    private class Harness(val held: Set<Int> = emptySet(), val failing: Set<Int> = emptySet()) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val disk = AtomicLong(900L)
        val reads = AtomicInteger(0)
        private val gates = ConcurrentHashMap<Int, CompletableDeferred<Unit>>()
        private val starts = ConcurrentHashMap<Int, CompletableDeferred<Unit>>()
        fun gate(n: Int) = gates.computeIfAbsent(n) { CompletableDeferred() }
        fun started(n: Int) = starts.computeIfAbsent(n) { CompletableDeferred() }
        val inspection = StorageInspection(scope) {
            val n = reads.incrementAndGet()
            val bytes = disk.get()
            started(n).complete(Unit)
            if (n in held) gate(n).await()
            if (n in failing) throw IOException("disk read failed")
            StorageBreakdown(corestoreDiskBytes = bytes)
        }

        suspend fun shows(bytes: Long) =
            withTimeoutOrNull(5_000) { inspection.breakdown.first { it?.corestoreDiskBytes == bytes } }

        suspend fun idle() = withTimeoutOrNull(5_000) { inspection.busy.first { !it } }

        /** Waits until no read runs: a read that ends launches the next one before it completes. */
        suspend fun settled() = withTimeoutOrNull(5_000) {
            while (true) {
                val running = scope.coroutineContext.job.children.toList()
                if (running.isEmpty()) break
                running.joinAll()
            }
        }

        /** After [scope] is cancelled: waits until none of its coroutines, reads included, is left. */
        suspend fun ended() = withTimeoutOrNull(5_000) { scope.coroutineContext.job.join() }
    }

    @Test
    fun inspectionShowsTotalsAndIsBusyMeanwhile() = runBlocking {
        val h = Harness(held = setOf(1))
        try {
            h.inspection.request()
            withTimeoutOrNull(5_000) { h.started(1).await() }
            assertEquals("busy while the read is in flight", true, h.inspection.busy.value)
            h.gate(1).complete(Unit)
            h.shows(900L)
            h.idle()
            assertNotNull("every read ends", h.settled())
            assertEquals(900L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(null, h.inspection.error.value)
            assertEquals(1, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearBeforeAnyInspectionStartsNone() = runBlocking {
        val h = Harness()
        try {
            h.inspection.refreshIfShown()
            assertNotNull("every read ends", h.settled())
            assertEquals(0, h.reads.get())
            assertEquals(null, h.inspection.breakdown.value)
            assertEquals(false, h.inspection.busy.value)
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearAfterInspectionShowsFreedTotals() = runBlocking {
        val h = Harness()
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            h.disk.set(100L)
            h.inspection.refreshIfShown()
            h.shows(100L)
            assertEquals(100L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun failedFirstInspectionShowsTheErrorAlone() = runBlocking {
        val h = Harness(failing = setOf(1))
        try {
            h.inspection.request()
            withTimeoutOrNull(5_000) { h.inspection.error.first { it != null } }
            h.idle()
            assertEquals("disk read failed", h.inspection.error.value)
            assertEquals(null, h.inspection.breakdown.value)
            assertEquals(false, h.inspection.busy.value)
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun retryAfterFailureShowsTotalsAndClearsTheError() = runBlocking {
        val h = Harness(failing = setOf(1))
        try {
            h.inspection.request()
            withTimeoutOrNull(5_000) { h.inspection.error.first { it != null } }
            h.idle()
            h.inspection.request()
            h.shows(900L)
            assertEquals(900L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(null, h.inspection.error.value)
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun cancelledInspectionKeepsShownTotalsAndEndsIdle() = runBlocking {
        val h = Harness(held = setOf(2))
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            h.disk.set(100L)
            h.inspection.request()
            withTimeoutOrNull(5_000) { h.started(2).await() }
            h.inspection.request() // user taps again while the read is in flight, which queues one more read
            h.scope.cancel() // the app's scope ends during the read
            h.idle()
            assertNotNull("the app's scope ends", h.ended())
            assertEquals(false, h.inspection.busy.value)
            assertEquals(900L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun requestDuringReadStartsOneMoreRead() = runBlocking {
        val h = Harness(held = setOf(1))
        try {
            h.inspection.request()
            assertNotNull("read 1 starts", withTimeoutOrNull(5_000) { h.started(1).await() })
            h.disk.set(100L)
            h.inspection.request() // user taps again while read 1 holds the older totals
            h.gate(1).complete(Unit)
            assertNotNull(
                "the tap during read 1 starts read 2 after it",
                withTimeoutOrNull(5_000) { h.started(2).await() },
            )
            h.shows(100L)
            h.idle()
            assertEquals(100L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }
}
