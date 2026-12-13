package com.peartube.app

import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * Inspect Storage: runs [read] one at a time on the IO dispatcher and shows its result in [breakdown],
 * or its failure in [error]. [busy] is true while a read is in flight. A request during a read starts
 * one more read after it, so the last result reads the disk after the last request.
 */
class StorageInspection(
    private val scope: CoroutineScope,
    private val read: suspend () -> StorageBreakdown,
) {
    val breakdown = MutableStateFlow<StorageBreakdown?>(null)
    val busy = MutableStateFlow(false)
    val error = MutableStateFlow<String?>(null)
    private val again = AtomicBoolean(false)

    fun request() {
        // Mark before the busy check: a read that ends after a failed check still sees the mark.
        again.set(true)
        if (!busy.compareAndSet(false, true)) return
        again.set(false)
        error.value = null
        scope.launch(Dispatchers.IO) {
            try {
                breakdown.value = read()
            } catch (e: Exception) {
                // A failed replacement read must not leave older totals beside its error. A cancelled
                // read keeps them: the scope ended, the disk did not fail.
                if (e !is CancellationException) breakdown.value = null
                error.value = e.message ?: "Failed to inspect storage"
            } finally {
                busy.value = false
                if (isActive && again.get()) request()
            }
        }
    }

    /** After Clear Cache or a drop of staged copies: inspects again while a breakdown is shown or loading. */
    fun refreshIfShown() {
        if (busy.value || breakdown.value != null) request()
    }
}
