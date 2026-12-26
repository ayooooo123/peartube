package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaPlaybackServiceContractTest {
    private class FakeMediaBridge(
        var startFgsResult: Boolean = true,
        var promoteResult: Boolean = true,
        var promoteFallbackResult: Boolean = false,
        var nowMs: Long = 10_000L,
    ) : MediaForegroundBridge {
        val events = mutableListOf<String>()

        override fun startForegroundServiceSync(): Boolean {
            events += "startForegroundService"
            return startFgsResult
        }

        override fun stopServiceDirect() {
            events += "stopService"
        }

        override fun promoteToForeground(snapshot: MediaSessionSnapshot): Boolean {
            events += "startForeground:${snapshot.title.ifBlank { "PearTube" }}"
            return promoteResult
        }

        override fun promoteToForegroundFallback(): Boolean {
            events += "startForeground:fallback"
            return promoteFallbackResult
        }

        override fun cleanupUnpromotedResources() {
            events += "cleanupUnpromoted"
        }

        override fun applyActiveSnapshot(snapshot: MediaSessionSnapshot, forceNotification: Boolean) {
            events += "apply:${snapshot.title}:$forceNotification"
        }

        override fun stopForegroundAndSelf(wasForeground: Boolean) {
            if (wasForeground) events += "stopForeground"
            events += "stopSelf"
        }

        override fun dispatchMediaAction(action: MediaAction) {
            events += "action:$action"
        }

        override fun currentAppSnapshot(): MediaSessionSnapshot? = null

        override fun uptimeMillis(): Long = nowMs
    }

    private class FakeTransferBridge(
        var startFgsResult: Boolean = true,
        var promoteResult: Boolean = true,
        var promoteFallbackResult: Boolean = false,
    ) : TransferForegroundBridge {
        val events = mutableListOf<String>()

        override fun startForegroundServiceSync(payload: TransferNotificationPayload): Boolean {
            events += "startForegroundService:${payload.title}"
            return startFgsResult
        }

        override fun stopServiceDirect() {
            events += "stopService"
        }

        override fun promoteToForeground(payload: TransferNotificationPayload): Boolean {
            events += "startForeground:${payload.title}"
            return promoteResult
        }

        override fun promoteToForegroundFallback(): Boolean {
            events += "startForeground:fallback"
            return promoteFallbackResult
        }

        override fun cleanupUnpromotedResources() {
            events += "cleanupUnpromoted"
        }

        override fun updateNotification(payload: TransferNotificationPayload) {
            events += "notify:${payload.title}"
        }

        override fun stopForegroundAndSelf(wasForeground: Boolean) {
            if (wasForeground) events += "stopForeground"
            events += "stopSelf"
        }
    }

    private val activeTrack = MediaSessionSnapshot(
        active = true,
        title = "Track One",
        playing = true,
    )
    private val inactiveTrack = MediaSessionSnapshot(active = false)

    @Test
    fun inactiveSyncBeforeOnCreateNeverCallsStopServiceAndPromotesBeforeStopping() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()

        // Race 1: Play starts FGS, instant stream error sends inactive before onCreate().
        coordinator.onSync(activeTrack, bridge)
        coordinator.onSync(inactiveTrack, bridge)

        assertEquals(listOf("startForegroundService"), bridge.events)
        assertTrue(coordinator.foregroundStartPending)

        // System creates service and delivers queued ACTION_SYNC.
        coordinator.onServiceCreated()
        coordinator.onStartCommand(MediaPlaybackService.ACTION_SYNC, isVideoNow = false, bridge = bridge)

        assertEquals(
            listOf("startForegroundService", "startForeground:PearTube", "stopForeground", "stopSelf"),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
    }

    @Test
    fun inactiveSyncBetweenOnCreateAndOnStartCommandPromotesBeforeStopping() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()

        // Race 2: Play -> onCreate() -> Stop before onStartCommand().
        coordinator.onSync(activeTrack, bridge)
        coordinator.onServiceCreated()
        coordinator.onSync(inactiveTrack, bridge)

        assertEquals(listOf("startForegroundService"), bridge.events)
        assertTrue(coordinator.foregroundStartPending)

        coordinator.onStartCommand(MediaPlaybackService.ACTION_SYNC, isVideoNow = false, bridge = bridge)

        assertEquals(
            listOf("startForegroundService", "startForeground:PearTube", "stopForeground", "stopSelf"),
            bridge.events,
        )
        assertFalse(coordinator.running)
    }

    @Test
    fun stopActionDuringPendingForegroundStartPromotesFirstThenStops() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()

        coordinator.onSync(activeTrack, bridge)
        coordinator.onServiceCreated()
        coordinator.onStartCommand(MediaPlaybackService.ACTION_STOP, isVideoNow = false, bridge = bridge)

        assertEquals(
            listOf("startForegroundService", "startForeground:Track One", "action:Stop", "stopForeground", "stopSelf"),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
    }

    @Test
    fun primaryPromotionFailureFallsBackToMinimalStartForegroundInSameOnStartCommand() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge(promoteResult = false, promoteFallbackResult = true)
        val instanceA = Any()

        coordinator.onSync(activeTrack, bridge)
        coordinator.onSync(inactiveTrack, bridge)
        coordinator.onServiceCreated(instanceA)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_SYNC,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceA,
        )

        // Minimal fallback startForeground() completes promotion inside the SAME onStartCommand(),
        // then stops cleanly without waiting for any second onStartCommand().
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:PearTube",
                "startForeground:fallback",
                "stopForeground",
                "stopSelf",
            ),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.promotionFailed)
        assertFalse(coordinator.running)
    }

    @Test
    fun definitivePromotionFailureCleansUpWithoutWedgingSubsequentActiveOrInactiveSyncs() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge(promoteResult = false, promoteFallbackResult = false)
        val instanceA = Any()

        coordinator.onSync(activeTrack, bridge)
        coordinator.onServiceCreated(instanceA)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_SYNC,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceA,
        )

        // Both primary and fallback failed: pending is cleared (not wedged), local resources cleaned,
        // and stopSelf is NOT called prematurely while fgRequired may still be armed.
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:Track One",
                "startForeground:fallback",
                "cleanupUnpromoted",
            ),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
        assertTrue(coordinator.promotionFailed)

        // Next active sync retries promotion directly on the live service instance without requiring
        // an unscheduled second onStartCommand() from Android.
        bridge.promoteResult = true
        coordinator.onSync(activeTrack, bridge)
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:Track One",
                "startForeground:fallback",
                "cleanupUnpromoted",
                "startForeground:Track One",
                "apply:Track One:true",
            ),
            bridge.events,
        )
        assertTrue(coordinator.isForegroundStarted)
        assertTrue(coordinator.running)
        assertFalse(coordinator.promotionFailed)

        // Subsequent inactive sync stops foreground cleanly.
        coordinator.onSync(inactiveTrack, bridge)
        assertEquals("stopSelf", bridge.events.last())
        assertEquals("stopForeground", bridge.events[bridge.events.size - 2])

        // Verify inactive sync after definitive failure + framework destroy does not wedge next start.
        val coord2 = MediaForegroundCoordinator()
        val bridge2 = FakeMediaBridge(promoteResult = false, promoteFallbackResult = false)
        val inst1 = Any()
        coord2.onSync(activeTrack, bridge2)
        coord2.onServiceCreated(inst1)
        coord2.onStartCommand(MediaPlaybackService.ACTION_SYNC, false, bridge2, inst1)
        coord2.onSync(inactiveTrack, bridge2)
        assertFalse(coord2.foregroundStartPending)
        assertFalse(coord2.promotionFailed)
        assertFalse(bridge2.events.contains("stopSelf"))
        assertFalse(bridge2.events.contains("stopService"))
        coord2.onServiceDestroyed(inst1)
        bridge2.promoteResult = true
        coord2.onSync(activeTrack, bridge2)
        assertTrue(coord2.foregroundStartPending)
        assertEquals("startForegroundService", bridge2.events.last())
    }

    @Test
    fun stopRestartInterleaveRetiredOnDestroyDoesNotClearNewInstancePendingStart() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()
        val instanceA = Any()
        val instanceB = Any()

        // Instance A starts, promotes, and stops.
        coordinator.onSync(activeTrack, bridge)
        coordinator.onServiceCreated(instanceA)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_SYNC,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceA,
        )
        coordinator.onSync(inactiveTrack, bridge)

        // Before Instance A's onDestroy() fires, Play queues a fresh foreground service start.
        coordinator.onSync(activeTrack, bridge)
        assertTrue(coordinator.foregroundStartPending)
        assertTrue(coordinator.running)

        // Retired Instance A's onDestroy() must NOT clear the new pending foreground start.
        coordinator.onServiceDestroyed(instanceA)
        assertTrue(coordinator.foregroundStartPending)
        assertTrue(coordinator.running)

        // Instance B boots and receives a non-ACTION_SYNC command (ACTION_STOP / ACTION_PLAY_PAUSE):
        // it must still promote first before stopping.
        coordinator.onServiceCreated(instanceB)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_STOP,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceB,
        )
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:Track One",
                "apply:Track One:true",
                "stopForeground",
                "stopSelf",
                "startForegroundService",
                "startForeground:Track One",
                "action:Stop",
                "stopForeground",
                "stopSelf",
            ),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
    }

    @Test
    fun nonSyncActionOnUnpromotedServicePromotesBeforeDispatching() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()
        val instance = Any()

        coordinator.onServiceCreated(instance)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_PLAY_PAUSE,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instance,
        )
        assertEquals(
            listOf(
                "startForeground:PearTube",
                "action:TogglePlayPause",
                "stopForeground",
                "stopSelf",
            ),
            bridge.events,
        )
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
    }

    @Test
    fun nullStartServiceBridgeReturnsFalseAndDoesNotLeavePendingStart() {
        assertFalse(MediaPlaybackService.startServiceComponent { null })
        assertTrue(MediaPlaybackService.startServiceComponent { Any() })
        assertFalse(TransferService.startServiceComponent { null })
        assertTrue(TransferService.startServiceComponent { Any() })

        val mediaCoord = MediaForegroundCoordinator()
        val mediaBridge = FakeMediaBridge(startFgsResult = false)
        mediaCoord.onSync(activeTrack, mediaBridge)
        assertFalse(mediaCoord.foregroundStartPending)
        assertFalse(mediaCoord.running)

        val transferCoord = TransferForegroundCoordinator()
        val transferBridge = FakeTransferBridge(startFgsResult = false)
        transferCoord.onSync(TransferNotificationPayload("Saving", "10%", 10), transferBridge)
        assertFalse(transferCoord.foregroundStartPending)
        assertFalse(transferCoord.running)
    }

    @Test
    fun activeInactiveActiveBeforeOnStartCommandPromotesAndStaysRunning() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge()
        val secondTrack = MediaSessionSnapshot(active = true, title = "Track Two", playing = true)

        coordinator.onSync(activeTrack, bridge)
        coordinator.onSync(inactiveTrack, bridge)
        coordinator.onSync(secondTrack, bridge)
        coordinator.onServiceCreated()
        coordinator.onStartCommand(MediaPlaybackService.ACTION_SYNC, isVideoNow = false, bridge = bridge)

        assertEquals(
            listOf("startForegroundService", "startForeground:Track Two", "apply:Track Two:true"),
            bridge.events,
        )
        assertTrue(coordinator.isForegroundStarted)
        assertTrue(coordinator.running)

        // Later stop once promoted removes foreground notification and stops cleanly.
        coordinator.onSync(inactiveTrack, bridge)
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:Track Two",
                "apply:Track Two:true",
                "stopForeground",
                "stopSelf",
            ),
            bridge.events,
        )
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
    }

    @Test
    fun transferServiceRapidCancelBeforeOnStartCommandPromotesBeforeStopping() {
        val coordinator = TransferForegroundCoordinator()
        val bridge = FakeTransferBridge()
        val job = TransferNotificationPayload("Saving file", "50%", 50)

        coordinator.onSync(job, bridge)
        coordinator.onSync(null, bridge)

        assertEquals(listOf("startForegroundService:Saving file"), bridge.events)
        assertTrue(coordinator.foregroundStartPending)

        coordinator.onServiceCreated()
        coordinator.onStartCommand(TransferService.ACTION_SYNC, job, bridge)

        assertEquals(
            listOf(
                "startForegroundService:Saving file",
                "startForeground:Saving file",
                "stopForeground",
                "stopSelf",
            ),
            bridge.events,
        )
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
    }

    @Test
    fun transferServiceStopRestartInterleaveAndFailedPromotion() {
        val coordinator = TransferForegroundCoordinator()
        val bridge = FakeTransferBridge()
        val job = TransferNotificationPayload("Saving file", "50%", 50)
        val instanceA = Any()
        val instanceB = Any()

        coordinator.onSync(job, bridge)
        coordinator.onServiceCreated(instanceA)
        coordinator.onStartCommand(TransferService.ACTION_SYNC, job, bridge, instanceA)
        coordinator.onSync(null, bridge)

        // New transfer starts before Instance A's onDestroy() fires.
        coordinator.onSync(job, bridge)
        coordinator.onServiceDestroyed(instanceA)
        assertTrue(coordinator.foregroundStartPending)
        assertTrue(coordinator.running)

        // Definitive promotion failure on Instance B clears pending and releases wake lock without
        // premature stopSelf, and next active sync retries directly on live instance B without needing
        // a second onStartCommand().
        bridge.promoteResult = false
        bridge.promoteFallbackResult = false
        coordinator.onServiceCreated(instanceB)
        coordinator.onStartCommand(TransferService.ACTION_SYNC, job, bridge, instanceB)
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertTrue(coordinator.promotionFailed)
        assertEquals("cleanupUnpromoted", bridge.events.last())

        // Retry succeeds on next active sync, then cancel stops cleanly.
        bridge.promoteResult = true
        coordinator.onSync(job, bridge)
        assertTrue(coordinator.isForegroundStarted)
        assertFalse(coordinator.promotionFailed)
        coordinator.onSync(null, bridge)
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
        assertEquals("stopSelf", bridge.events.last())
        assertEquals("stopForeground", bridge.events[bridge.events.size - 2])
    }
}
