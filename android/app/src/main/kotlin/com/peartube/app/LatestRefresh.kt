package com.peartube.app

import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch

/**
 * Runs [run] one at a time and never drops a request. A request that arrives while a run is in flight
 * starts one more run after it, so the last result always reads state from after the last request.
 * [busy] is true while a run is in flight.
 */
class LatestRefresh(
    private val scope: CoroutineScope,
    private val busy: MutableStateFlow<Boolean>,
    private val run: suspend () -> Unit,
) {
    private val again = AtomicBoolean(false)
    private val started = AtomicBoolean(false)

    /** Refreshes only after a first request: one still in flight counts, so its rerun reads the new state. */
    fun refreshIfStarted() {
        if (started.get()) request()
    }

    fun request() {
        started.set(true)
        // Mark before the busy check: a run that ends after a failed check still sees the mark.
        again.set(true)
        if (!busy.compareAndSet(false, true)) return
        again.set(false)
        scope.launch {
            try {
                run()
            } finally {
                busy.value = false
                if (again.get()) request()
            }
        }
    }
}
