package com.peartube.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat

internal data class TransferNotificationPayload(
    val title: String,
    val detail: String,
    val progress: Int,
) {
    val key: String get() = "$title|$detail|$progress"
}

internal interface TransferForegroundBridge {
    fun startForegroundServiceSync(payload: TransferNotificationPayload): Boolean
    fun stopServiceDirect()
    fun promoteToForeground(payload: TransferNotificationPayload): Boolean
    fun promoteToForegroundFallback(): Boolean
    fun cleanupUnpromotedResources()
    fun updateNotification(payload: TransferNotificationPayload)
    fun stopForegroundAndSelf(wasForeground: Boolean)
}

/**
 * Pure lifecycle coordinator for [TransferService] enforcing Android's
 * `startForegroundService()` -> `startForeground()` promotion obligation before stopping.
 */
internal class TransferForegroundCoordinator {
    @Volatile
    var pendingPayload: TransferNotificationPayload? = null
        private set

    @Volatile
    var running: Boolean = false
        private set

    @Volatile
    var isForegroundStarted: Boolean = false
        private set

    @Volatile
    var foregroundStartPending: Boolean = false
        private set

    @Volatile
    var promotionFailed: Boolean = false
        private set

    @Volatile
    private var lastKey: String = ""

    @Volatile
    private var startGeneration: Long = 0L

    @Volatile
    private var activeInstanceToken: Any? = null

    @Volatile
    private var activeInstanceGeneration: Long = 0L

    fun onSync(payload: TransferNotificationPayload?, bridge: TransferForegroundBridge) {
        pendingPayload = payload
        if (payload == null) {
            lastKey = ""
            if (foregroundStartPending && !isForegroundStarted) {
                return
            }
            if (isForegroundStarted) {
                stopNow(bridge)
                return
            }
            if (promotionFailed) {
                promotionFailed = false
                bridge.cleanupUnpromotedResources()
                return
            }
            if (running) {
                running = false
                activeInstanceToken = null
                bridge.stopServiceDirect()
            }
            return
        }

        if (running && isForegroundStarted && !foregroundStartPending && payload.key == lastKey) {
            return
        }
        lastKey = payload.key

        if (isForegroundStarted && !foregroundStartPending) {
            bridge.updateNotification(payload)
            return
        }
        if (foregroundStartPending) {
            return
        }
        if (promotionFailed && activeInstanceToken != null) {
            val promoted = bridge.promoteToForeground(payload) || bridge.promoteToForegroundFallback()
            if (promoted) {
                promotionFailed = false
                isForegroundStarted = true
                running = true
                bridge.updateNotification(payload)
            } else {
                lastKey = ""
                bridge.cleanupUnpromotedResources()
            }
            return
        }
        promotionFailed = false

        val nextGeneration = startGeneration + 1L
        startGeneration = nextGeneration
        foregroundStartPending = true
        val started = bridge.startForegroundServiceSync(payload)
        if (started) {
            running = true
        } else {
            foregroundStartPending = false
            running = false
            lastKey = ""
        }
    }

    fun onServiceCreated(instanceToken: Any = this) {
        activeInstanceToken = instanceToken
        activeInstanceGeneration = startGeneration
        isForegroundStarted = false
        promotionFailed = false
    }

    fun onStartCommand(
        action: String?,
        intentPayload: TransferNotificationPayload,
        bridge: TransferForegroundBridge,
        instanceToken: Any = this,
    ) {
        if (activeInstanceToken !== instanceToken) {
            activeInstanceToken = instanceToken
            activeInstanceGeneration = startGeneration
        }
        val needsPromotion =
            foregroundStartPending || (!isForegroundStarted && action != TransferService.ACTION_STOP)
        if (needsPromotion) {
            val promoPayload = pendingPayload ?: intentPayload
            val promoted =
                bridge.promoteToForeground(promoPayload) || bridge.promoteToForegroundFallback()
            if (!promoted) {
                foregroundStartPending = false
                isForegroundStarted = false
                running = false
                promotionFailed = true
                lastKey = ""
                bridge.cleanupUnpromotedResources()
                return
            }
            promotionFailed = false
            foregroundStartPending = false
            isForegroundStarted = true
            running = true
        }

        val current = pendingPayload
        if (action == TransferService.ACTION_STOP || current == null) {
            stopNow(bridge)
            return
        }
        bridge.updateNotification(current)
    }

    fun onServiceDestroyed(instanceToken: Any = this) {
        if (activeInstanceToken !== instanceToken) {
            return
        }
        activeInstanceToken = null
        isForegroundStarted = false
        promotionFailed = false
        lastKey = ""
        if (startGeneration == activeInstanceGeneration) {
            running = false
            foregroundStartPending = false
        }
    }

    private fun stopNow(bridge: TransferForegroundBridge) {
        running = false
        promotionFailed = false
        lastKey = ""
        val wasFg = isForegroundStarted
        isForegroundStarted = false
        activeInstanceToken = null
        bridge.stopForegroundAndSelf(wasForeground = wasFg)
    }
}

/**
 * Lightweight `dataSync` foreground service kept alive strictly while Soulseek, ubit, or file
 * downloads are running. Keeps Android's Cached App Freezer from pausing sockets when the screen
 * locks or the user switches apps, and stops itself the instant the queue empties.
 */
class TransferService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        coordinator.onServiceCreated(this)
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val title = intent?.getStringExtra(EXTRA_TITLE).orEmpty().ifBlank { "Downloading to PearTube" }
        val detail = intent?.getStringExtra(EXTRA_DETAIL).orEmpty().ifBlank { "Keeping transfers active in background" }
        val progress = intent?.getIntExtra(EXTRA_PROGRESS, -1) ?: -1
        coordinator.onStartCommand(
            action = intent?.action,
            intentPayload = TransferNotificationPayload(title, detail, progress),
            bridge = createBridge(this, this),
            instanceToken = this,
        )
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        if (activeInstance === this) {
            activeInstance = null
        }
        coordinator.onServiceDestroyed(this)
        releaseWakeLock()
        super.onDestroy()
    }

    internal fun promoteToForeground(payload: TransferNotificationPayload): Boolean {
        acquireWakeLock()
        val notification = buildNotification(payload.title, payload.detail, payload.progress)
        return startForegroundWithNotification(notification, "primary")
    }

    internal fun promoteToForegroundFallback(): Boolean {
        acquireWakeLock()
        val minimal = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("PearTube")
            .setOngoing(true)
            .setSilent(true)
            .build()
        return startForegroundWithNotification(minimal, "fallback")
    }

    private fun startForegroundWithNotification(notification: Notification, kind: String): Boolean =
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (err: Exception) {
            Log.w(TAG, "startForeground ($kind) failed for transfer service", err)
            releaseWakeLock()
            false
        }

    internal fun cleanupUnpromotedResources() {
        releaseWakeLock()
    }

    internal fun updateNotification(payload: TransferNotificationPayload) {
        acquireWakeLock()
        val nm = getSystemService(NotificationManager::class.java) ?: return
        try {
            nm.notify(NOTIFICATION_ID, buildNotification(payload.title, payload.detail, payload.progress))
        } catch (err: Exception) {
            Log.w(TAG, "Transfer notification update failed", err)
        }
    }

    internal fun stopTransferForeground(wasForeground: Boolean) {
        releaseWakeLock()
        if (wasForeground) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (err: Exception) {
                Log.w(TAG, "stopForeground failed", err)
            }
        }
        stopSelf()
    }

    private fun acquireWakeLock() {
        val existing = wakeLock
        if (existing != null) {
            if (!existing.isHeld) {
                try {
                    existing.acquire(WAKE_LOCK_TIMEOUT_MS)
                } catch (err: Exception) {
                    Log.w(TAG, "Transfer WakeLock.acquire failed", err)
                }
            }
            return
        }
        val pm = getSystemService(PowerManager::class.java) ?: return
        val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PearTube:TransferWakeLock").apply {
            setReferenceCounted(false)
        }
        wakeLock = lock
        try {
            lock.acquire(WAKE_LOCK_TIMEOUT_MS)
        } catch (err: Exception) {
            Log.w(TAG, "Transfer WakeLock.acquire failed", err)
        }
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        wakeLock = null
        if (lock.isHeld) {
            try {
                lock.release()
            } catch (err: Exception) {
                Log.w(TAG, "Transfer WakeLock.release failed", err)
            }
        }
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Downloads",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Active Soulseek, media, and file downloads"
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }

    private fun buildNotification(title: String, detail: String, progress: Int): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent(this, MainActivity::class.java)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val openApp = PendingIntent.getActivity(this, 0, launchIntent, pendingFlags)

        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(detail)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(openApp)

        if (progress in 0..100) {
            builder.setProgress(100, progress, false)
        } else {
            builder.setProgress(0, 0, true)
        }
        return builder.build()
    }

    companion object {
        private const val TAG = "TransferService"
        private const val CHANNEL_ID = "peartube_transfers"
        private const val NOTIFICATION_ID = 4102
        private const val WAKE_LOCK_TIMEOUT_MS = 2 * 60 * 60_000L

        internal const val ACTION_SYNC = "com.peartube.app.action.TRANSFER_SYNC"
        internal const val ACTION_STOP = "com.peartube.app.action.TRANSFER_STOP"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_DETAIL = "detail"
        private const val EXTRA_PROGRESS = "progress"

        @Volatile
        private var activeInstance: TransferService? = null

        private val coordinator = TransferForegroundCoordinator()

        internal fun startServiceComponent(launch: () -> Any?): Boolean =
            try {
                launch() != null
            } catch (err: Exception) {
                Log.w(TAG, "startForegroundService failed for transfers", err)
                false
            }

        private fun createBridge(
            context: Context,
            service: TransferService?,
        ): TransferForegroundBridge = object : TransferForegroundBridge {
            override fun startForegroundServiceSync(payload: TransferNotificationPayload): Boolean {
                val intent = Intent(context, TransferService::class.java).apply {
                    action = ACTION_SYNC
                    putExtra(EXTRA_TITLE, payload.title)
                    putExtra(EXTRA_DETAIL, payload.detail)
                    putExtra(EXTRA_PROGRESS, payload.progress)
                }
                return startServiceComponent {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        context.startForegroundService(intent)
                    } else {
                        context.startService(intent)
                    }
                }
            }

            override fun stopServiceDirect() {
                try {
                    context.stopService(Intent(context, TransferService::class.java))
                } catch (err: Exception) {
                    Log.w(TAG, "stopService failed for transfers", err)
                }
            }

            override fun promoteToForeground(payload: TransferNotificationPayload): Boolean =
                service?.promoteToForeground(payload) ?: false

            override fun promoteToForegroundFallback(): Boolean =
                service?.promoteToForegroundFallback() ?: false

            override fun cleanupUnpromotedResources() {
                service?.cleanupUnpromotedResources()
            }

            override fun updateNotification(payload: TransferNotificationPayload) {
                service?.updateNotification(payload)
            }

            override fun stopForegroundAndSelf(wasForeground: Boolean) {
                service?.stopTransferForeground(wasForeground)
            }
        }

        fun sync(
            context: Context,
            jobs: List<AcquireJob>,
            localDownloads: Map<String, DownloadProgress>,
            pins: List<PinnedItem> = emptyList(),
        ) {
            coordinator.onSync(payload(jobs, localDownloads, pins), createBridge(context, activeInstance))
        }

        /** The notification for the active transfers, or null when none runs and the service should stop. */
        internal fun payload(
            jobs: List<AcquireJob>,
            localDownloads: Map<String, DownloadProgress>,
            pins: List<PinnedItem>,
        ): TransferNotificationPayload? {
            val activeJobs = jobs.filter { it.isActive }
            val activePins = downloadingPins(pins)
            val totalActive = activeJobs.size + localDownloads.size + activePins.size
            if (totalActive == 0) return null

            val lead = activeJobs.firstOrNull()
            val title = when {
                lead != null && totalActive > 1 -> "${lead.title.ifBlank { "Downloading" }} (+${totalActive - 1} more)"
                lead != null -> lead.title.ifBlank { "Downloading to PearTube" }
                activePins.isEmpty() && localDownloads.size == 1 -> "Saving to Downloads"
                activePins.isEmpty() -> "Saving ${localDownloads.size} files to Downloads"
                localDownloads.isEmpty() && activePins.size == 1 ->
                    activePins.single().title.ifBlank { "Downloading to this device" }
                else -> "Downloading $totalActive files to this device"
            }
            val detail = when {
                lead != null -> lead.note?.takeIf { it.isNotBlank() } ?: lead.statusLabel()
                else -> "Keeping transfers active in background"
            }
            val leadFraction = lead?.progressFraction
            val progress = when {
                leadFraction != null -> (leadFraction * 100f).toInt().coerceIn(0, 100)
                localDownloads.isNotEmpty() || activePins.isNotEmpty() -> {
                    val bytes = localDownloads.values.sumOf { it.bytes } + activePins.sumOf { it.localBytes }
                    val total = localDownloads.values.sumOf { it.total } + activePins.sumOf { it.size }
                    if (total > 0L) ((bytes * 100L) / total).toInt().coerceIn(0, 100) else -1
                }
                else -> -1
            }
            return TransferNotificationPayload(title, detail, progress)
        }
    }
}
