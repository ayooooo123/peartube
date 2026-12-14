package com.peartube.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/**
 * Inspect Storage: runs [read] on the IO dispatcher and shows its result in [breakdown], or its failure
 * in [error]. [busy] is true while a read is in flight, and a request during a read starts none.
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

    /**
     * Clear Cache or a drop of staged copies: runs [mutation], then inspects again while a breakdown is
     * shown, then runs [followUp]. A failed mutation skips the rest and throws to the caller.
     */
    suspend fun <T> mutate(mutation: suspend () -> T, followUp: suspend (T) -> Unit) {
        val result = mutation()
        refreshIfShown()
        followUp(result)
    }

    /** After Clear Cache or a drop of staged copies: inspects again while a breakdown is shown. */
    fun refreshIfShown() {
        if (breakdown.value != null) request()
    }
}
