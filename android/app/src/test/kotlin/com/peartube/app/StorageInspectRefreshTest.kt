package com.peartube.app

import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertSame
import org.junit.Test

// Clear Cache ends while Inspect Storage reads the disk: the totals on screen must come from after the clear.
class StorageInspectRefreshTest {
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

        /** After [scope] is cancelled: waits until none of its coroutines, reads included, is left. */
        suspend fun ended() = withTimeoutOrNull(5_000) { scope.coroutineContext.job.join() }
    }

    @Test
    fun clearThatEndsDuringInspectionShowsFreedTotals() = runBlocking {
        val h = Harness(held = setOf(2, 3))
        try {
            h.inspection.request() // an earlier inspection is on screen
            h.shows(900L)
            h.idle()
            h.inspection.request() // user taps Inspect Storage again
            assertNotNull("read 2 starts", withTimeoutOrNull(5_000) { h.started(2).await() }) // it has read the totals from before the clear
            h.disk.set(100L) // Clear Cache frees space
            h.inspection.refreshIfShown() // and asks for a fresh breakdown
            assertEquals(
                "the totals from before the clear leave the screen when the clear ends",
                null,
                h.inspection.breakdown.value,
            )
            h.gate(2).complete(Unit)
            assertNotNull("replacement read 3 starts", withTimeoutOrNull(5_000) { h.started(3).await() }) // the replacement read is held
            assertEquals(
                "while the replacement read waits, no totals from before the clear show or copy",
                null,
                h.inspection.breakdown.value,
            )
            h.gate(3).complete(Unit)

            h.shows(100L)
            h.idle()
            assertEquals(
                "Inspect Storage shows the totals after the clear",
                100L,
                h.inspection.breakdown.value?.corestoreDiskBytes,
            )
            assertEquals(3, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearThatEndsDuringFirstInspectionShowsFreedTotals() = runBlocking {
        val h = Harness(held = setOf(1, 2))
        try {
            h.inspection.request() // first Inspect Storage tap: nothing is shown yet
            assertNotNull("read 1 starts", withTimeoutOrNull(5_000) { h.started(1).await() }) // it has read the totals from before the clear
            h.disk.set(100L)
            h.inspection.refreshIfShown() // Clear Cache ends while the first inspection is in flight
            h.gate(1).complete(Unit)
            assertNotNull("replacement read 2 starts", withTimeoutOrNull(5_000) { h.started(2).await() }) // the replacement read is held
            assertEquals(
                "while the replacement read waits, no totals from before the clear show or copy",
                null,
                h.inspection.breakdown.value,
            )
            h.gate(2).complete(Unit)

            h.shows(100L)
            h.idle()
            assertEquals(
                "the first inspection ends with the totals after the clear",
                100L,
                h.inspection.breakdown.value?.corestoreDiskBytes,
            )
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun failedReadAfterClearDropsOlderTotalsAndRetryRestoresThem() = runBlocking {
        val h = Harness(failing = setOf(2))
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            h.disk.set(100L)
            h.inspection.refreshIfShown() // Clear Cache asks again, and that read fails
            withTimeoutOrNull(5_000) { h.inspection.error.first { it != null } }
            h.idle()
            assertEquals("disk read failed", h.inspection.error.value)
            assertEquals(
                "totals from before the clear never show beside the error",
                null,
                h.inspection.breakdown.value?.corestoreDiskBytes,
            )

            h.inspection.request() // user taps Inspect Storage again, and the read succeeds
            h.shows(100L)
            assertEquals(100L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(null, h.inspection.error.value)
        } finally {
            h.scope.cancel()
        }
    }

    // Clear Cache and a drop of staged copies both run through mutate(). After the mutation, Clear Cache
    // refreshes the catalog and the drop reads the staged copies again; either follow-up can wait or fail.

    @Test
    fun heldFollowUpAfterClearDoesNotKeepOlderTotals() = runBlocking {
        val h = Harness(held = setOf(2))
        val inMutation = CompletableDeferred<Unit>()
        val mutation = CompletableDeferred<Unit>()
        val followUp = CompletableDeferred<Unit>()
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            val clear = launch {
                h.inspection.mutate(
                    mutation = {
                        inMutation.complete(Unit)
                        mutation.await()
                        h.disk.set(100L)
                    },
                    followUp = { followUp.await() },
                )
            }
            assertNotNull("the mutation starts", withTimeoutOrNull(5_000) { inMutation.await() })
            // request() sets busy before it returns, so a read asked for before the mutation shows here.
            assertEquals("no read is asked for while the mutation runs", false, h.inspection.busy.value)
            assertEquals("no read starts while the mutation runs", 1, h.reads.get())
            mutation.complete(Unit)
            assertNotNull("replacement read 2 starts", withTimeoutOrNull(5_000) { h.started(2).await() }) // the replacement read starts while the follow-up waits
            assertEquals(
                "the totals from before the clear leave the screen while the follow-up waits",
                null,
                h.inspection.breakdown.value,
            )
            h.gate(2).complete(Unit)
            h.shows(100L)
            assertEquals("the follow-up still waits", true, clear.isActive)
            assertEquals(100L, h.inspection.breakdown.value?.corestoreDiskBytes)

            followUp.complete(Unit)
            clear.join()
            assertEquals(2, h.reads.get())
        } finally {
            mutation.complete(Unit)
            followUp.complete(Unit)
            h.scope.cancel()
        }
    }

    @Test
    fun failedFollowUpAfterClearStillShowsFreedTotals() = runBlocking {
        val h = Harness()
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            val failure = runCatching {
                h.inspection.mutate(
                    mutation = { h.disk.set(100L) },
                    followUp = { throw IOException("refresh failed") },
                )
            }.exceptionOrNull()
            assertEquals("the caller still gets the follow-up's failure", "refresh failed", failure?.message)

            h.shows(100L)
            h.idle()
            assertEquals(
                "totals from after the clear replace the older ones",
                100L,
                h.inspection.breakdown.value?.corestoreDiskBytes,
            )
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearThatFailsPartWayDropsOlderTotals() = runBlocking {
        val h = Harness(held = setOf(2))
        val boom = IOException("clear failed part way")
        var followedUp = false
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            val failure = runCatching {
                h.inspection.mutate(
                    mutation = {
                        h.disk.set(100L) // some files are gone before the failure
                        throw boom
                    },
                    followUp = { followedUp = true },
                )
            }.exceptionOrNull()
            assertSame("the caller gets the clear's own failure", boom, failure)
            assertEquals("no follow-up runs after a failed clear", false, followedUp)
            assertEquals(
                "the totals from before the failed clear leave the screen",
                null,
                h.inspection.breakdown.value,
            )
            assertNotNull("replacement read 2 starts", withTimeoutOrNull(5_000) { h.started(2).await() }) // the replacement read is held
            assertEquals(
                "while the replacement read waits, no totals from before the clear show or copy",
                null,
                h.inspection.breakdown.value,
            )
            h.gate(2).complete(Unit)

            h.shows(100L)
            h.idle()
            assertEquals(100L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(2, h.reads.get())
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearCancelledWithTheAppStartsNoRead() = runBlocking {
        val h = Harness()
        val inMutation = CompletableDeferred<Unit>()
        var followedUp = false
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            val clear = h.scope.launch {
                h.inspection.mutate(
                    mutation = {
                        inMutation.complete(Unit)
                        awaitCancellation()
                    },
                    followUp = { followedUp = true },
                )
            }
            assertNotNull("the clear starts", withTimeoutOrNull(5_000) { inMutation.await() })
            h.scope.cancel() // the app's scope ends during the clear
            clear.join()
            assertNotNull("the app's scope ends", h.ended())
            assertEquals("no read starts after the app's scope ends", 1, h.reads.get())
            assertEquals(false, h.inspection.busy.value)
            assertEquals(900L, h.inspection.breakdown.value?.corestoreDiskBytes)
            assertEquals(false, followedUp)
        } finally {
            h.scope.cancel()
        }
    }

    @Test
    fun clearWhoseAppScopeEndsBeforeItReturnsStartsNoRead() = runBlocking {
        val h = Harness()
        try {
            h.inspection.request()
            h.shows(900L)
            h.idle()
            h.inspection.mutate(
                mutation = {
                    h.disk.set(100L)
                    h.scope.cancel() // the app's scope ends, and the clear still returns normally
                },
                followUp = {},
            )
            assertNotNull("the app's scope ends", h.ended())
            assertEquals("no read starts after the app's scope ends", 1, h.reads.get())
            assertEquals(false, h.inspection.busy.value)
            assertEquals(900L, h.inspection.breakdown.value?.corestoreDiskBytes)
        } finally {
            h.scope.cancel()
        }
    }
}
