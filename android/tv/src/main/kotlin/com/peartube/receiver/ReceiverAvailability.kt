package com.peartube.receiver

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Activity, preference and foreground-service callbacks are serialized on the main thread. */
internal class ReceiverAvailability(
    enabled: Boolean,
    private val startService: () -> Unit,
    private val stopService: () -> Unit,
    private val onActiveChanged: (Boolean) -> Unit,
) {
    private val preference = MutableStateFlow(enabled)
    val keepReceiverAvailable = preference.asStateFlow()
    private var visibleActivities = 0

    // Requesting a service is not permission to keep working. Promotion can be delayed or refused.
    var backgroundAllowed = false
        private set
    @Volatile var active = false
        private set

    fun activityStarted() {
        if (++visibleActivities != 1) return
        if (preference.value && !backgroundAllowed) startService()
        reconcile()
    }

    fun activityStopped() {
        if (--visibleActivities == 0) reconcile()
    }

    fun setEnabled(enabled: Boolean) {
        if (preference.value == enabled) return
        preference.value = enabled
        if (enabled) {
            if (visibleActivities > 0) startService()
        } else if (backgroundAllowed) {
            // Never stop an unpromoted boot start. Android requires foreground delivery first.
            serviceStopped()
            stopService()
        }
    }

    fun serviceStarted() {
        if (!preference.value) {
            stopService()
            return
        }
        backgroundAllowed = true
        reconcile()
    }

    fun serviceStopped() {
        backgroundAllowed = false
        reconcile()
    }

    private fun reconcile() {
        val needed = visibleActivities > 0 || backgroundAllowed
        if (needed == active) return
        active = needed
        onActiveChanged(needed)
    }
}
