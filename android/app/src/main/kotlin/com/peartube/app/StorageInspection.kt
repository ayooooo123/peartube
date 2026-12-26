package com.peartube.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Inspect Storage: runs [read] one at a time on the IO dispatcher and shows its result in [breakdown],
 * or its failure in [error]. [busy] is true while a read is in flight or queued. A request during a read
 * starts one more read after it, so the last result reads the disk after the last request. A clear drops
 * the shown totals at once, and a read that a clear overlapped never shows its result: the read that the
 * clear queued replaces it.
 */
class StorageInspection(
    private val scope: CoroutineScope,
    private val read: suspend () -> StorageBreakdown,
) {
    val breakdown = MutableStateFlow<StorageBreakdown?>(null)
    val busy = MutableStateFlow(false)
    val error = MutableStateFlow<String?>(null)
    private val lock = Any()
    private var again = false // guarded by lock
    private var clears = 0L // guarded by lock

    fun request() {
        // A request and the end of a read decide under one lock: the request either queues behind the read
        // in flight, which then starts exactly one more read, or starts a read itself. Nothing can run
        // between its check and its action, so two requests never start three reads.
        synchronized(lock) {
            if (busy.value) {
                again = true
                return
            }
            busy.value = true
        }
        error.value = null
        launchRead()
    }

    private fun launchRead() {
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
                val next = synchronized(lock) {
                    if (isActive && again) {
                        again = false // busy stays true: the queued read takes over this one
                        true
                    } else {
                        busy.value = false
                        false
                    }
                }
                if (next) {
                    error.value = null
                    launchRead()
                }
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
        synchronized(lock) {
            if (!busy.value && breakdown.value == null) return
            clears++
            breakdown.value = null
        }
        request()
    }
}
