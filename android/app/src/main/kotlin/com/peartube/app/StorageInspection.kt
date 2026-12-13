package com.peartube.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/**
 * Inspect Storage: runs [read] one at a time on the IO dispatcher and shows its result in [breakdown],
 * or its failure in [error]. [busy] is true while a read is in flight. A request during a read is
 * dropped.
 */
class StorageInspection(
    private val scope: CoroutineScope,
    private val read: suspend () -> StorageBreakdown,
) {
    val breakdown = MutableStateFlow<StorageBreakdown?>(null)
    val busy = MutableStateFlow(false)
    val error = MutableStateFlow<String?>(null)

    fun request() {
        if (busy.value) return
        busy.value = true
        error.value = null
        scope.launch(Dispatchers.IO) {
            try {
                breakdown.value = read()
            } catch (e: Exception) {
                error.value = e.message ?: "Failed to inspect storage"
            } finally {
                busy.value = false
            }
        }
    }

    /** After Clear Cache or a drop of staged copies: inspects again while a breakdown is shown. */
    fun refreshIfShown() {
        if (breakdown.value != null) request()
    }
}
