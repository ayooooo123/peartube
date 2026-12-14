package com.peartube.app

import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Inspect Storage: runs [read] one at a time on the IO dispatcher and shows its result in [breakdown],
 * or its failure in [error]. [busy] is true while a read is in flight. A request during a read starts
 * one more read after it, so the last result reads the disk after the last request. A clear drops the
 * shown totals at once, and a read that a clear overlapped never shows its result: the read that the
 * clear queued replaces it.
 */
class StorageInspection(
    private val scope: CoroutineScope,
    private val read: suspend () -> StorageBreakdown,
) {
    val breakdown = MutableStateFlow<StorageBreakdown?>(null)
    val busy = MutableStateFlow(false)
    val error = MutableStateFlow<String?>(null)
    private val again = AtomicBoolean(false)
    private val lock = Any()
    private var clears = 0L // guarded by lock

    fun request() {
        // Mark before the busy check: a read that ends after a failed check still sees the mark.
        again.set(true)
        start()
    }

    /**
     * Starts a read unless one is in flight. Only [request] marks [again]: a read that ends and finds
     * the mark starts the next read through here, so it cannot leave a fresh mark behind after a
     * request that won the busy check has cleared it, which would start a third read for two requests.
     */
    private fun start() {
        if (!busy.compareAndSet(false, true)) return
        again.set(false)
        error.value = null
        scope.launch(Dispatchers.IO) {
            val clearsBefore = synchronized(lock) { clears }
            try {
                val result = read()
                synchronized(lock) { if (clears == clearsBefore) breakdown.value = result }
            } catch (e: Exception) {
                // A failed replacement read must not leave older totals beside its error. Only a read
                // whose own scope ended keeps them; a timeout inside the read still fails it.
                if (isActive) breakdown.value = null
                error.value = e.message ?: "Failed to inspect storage"
            } finally {
                busy.value = false
                if (isActive && again.get()) start()
            }
        }
    }

    /**
     * Clear Cache or a drop of staged copies: runs [mutation], then drops the shown totals and inspects
     * again before [followUp] starts, so a follow-up that waits or fails cannot leave totals from before
     * the mutation on screen. A mutation that fails can still have changed the disk part way, so it drops
     * and inspects too; [followUp] does not run, and the caller gets the failure. Once [scope] has ended,
     * neither exit asks for a read.
     */
    suspend fun <T> mutate(mutation: suspend () -> T, followUp: suspend (T) -> Unit) {
        val result = try {
            mutation()
        } finally {
            if (scope.isActive) refreshIfShown()
        }
        followUp(result)
    }

    /** After Clear Cache or a drop of staged copies: inspects again while a breakdown is shown or loading. */
    fun refreshIfShown() {
        if (!busy.value && breakdown.value == null) return
        synchronized(lock) {
            clears++
            breakdown.value = null
        }
        request()
    }
}
