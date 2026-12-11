package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MediaPlaybackServiceContractTest {
    private class FakeMediaBridge(
        var startFgsResult: Boolean = true,
        var promoteResult: Boolean = true,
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
    fun failedStartForegroundKeepsPendingAndDoesNotStopBeforePromotionSucceeds() {
        val coordinator = MediaForegroundCoordinator()
        val bridge = FakeMediaBridge(promoteResult = false)
        val instanceA = Any()

        coordinator.onSync(activeTrack, bridge)
        coordinator.onServiceCreated(instanceA)
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_SYNC,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceA,
        )

        assertEquals(
            listOf("startForegroundService", "startForeground:Track One"),
            bridge.events,
        )
        assertTrue(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertTrue(coordinator.running)

        // Inactive sync while promotion is still unfulfilled must still not call stopSelf/stopService.
        coordinator.onSync(inactiveTrack, bridge)
        assertEquals(
            listOf("startForegroundService", "startForeground:Track One"),
            bridge.events,
        )

        // Once a retry promotion succeeds, teardown proceeds cleanly with stopForeground + stopSelf.
        bridge.promoteResult = true
        coordinator.onStartCommand(
            MediaPlaybackService.ACTION_SYNC,
            isVideoNow = false,
            bridge = bridge,
            instanceToken = instanceA,
        )
        assertEquals(
            listOf(
                "startForegroundService",
                "startForeground:Track One",
                "startForeground:PearTube",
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

        // Failed promotion on Instance B must keep pending armed without stopping early.
        bridge.promoteResult = false
        coordinator.onServiceCreated(instanceB)
        coordinator.onStartCommand(TransferService.ACTION_SYNC, job, bridge, instanceB)
        assertTrue(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)

        // Retry promotion succeeds and handles pending cancel cleanly.
        bridge.promoteResult = true
        coordinator.onSync(null, bridge)
        coordinator.onStartCommand(TransferService.ACTION_SYNC, job, bridge, instanceB)
        assertFalse(coordinator.foregroundStartPending)
        assertFalse(coordinator.isForegroundStarted)
        assertFalse(coordinator.running)
        assertEquals("stopSelf", bridge.events.last())
        assertEquals("stopForeground", bridge.events[bridge.events.size - 2])
    }
}
