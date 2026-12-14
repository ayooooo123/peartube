package com.peartube.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.drawable.Icon
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

enum class MediaAction {
    Play,
    Pause,
    TogglePlayPause,
    Next,
    Previous,
    SkipForward,
    SkipBack,
    SeekTo,
    Stop,
}

data class MediaSessionSnapshot(
    val active: Boolean = false,
    val isVideo: Boolean = false,
    val isCast: Boolean = false,
    val title: String = "",
    val subtitle: String = "",
    val album: String = "",
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val artworkUrl: String? = null,
) {
    val structuralKey: String
        get() = "$active|$isVideo|$isCast|$title|$subtitle|$album|$playing|$buffering|$durationMs|${artworkUrl.orEmpty()}"
}

/** What playback must do after an audio-focus request returned [result]; null keeps it as it is. */
internal fun actionAfterFocusRequest(result: Int): MediaAction? =
    if (result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) null else MediaAction.Pause

internal interface MediaForegroundBridge {
    fun startForegroundServiceSync(): Boolean
    fun stopServiceDirect()
    fun promoteToForeground(snapshot: MediaSessionSnapshot): Boolean
    fun promoteToForegroundFallback(): Boolean
    fun cleanupUnpromotedResources()
    fun applyActiveSnapshot(snapshot: MediaSessionSnapshot, forceNotification: Boolean)
    fun stopForegroundAndSelf(wasForeground: Boolean)
    fun dispatchMediaAction(action: MediaAction)
    fun currentAppSnapshot(): MediaSessionSnapshot?
    fun uptimeMillis(): Long
}

/**
 * Pure lifecycle state machine enforcing Android's `startForegroundService()` -> `startForeground()`
 * promotion contract: once a foreground service start is queued, the service is never stopped via
 * `stopService()` or `stopSelf()` before `onStartCommand()` satisfies `startForeground()`.
 */
internal class MediaForegroundCoordinator(
    private val positionSyncThrottleMs: Long = 2_500L,
) {
    @Volatile
    var pendingSnapshot: MediaSessionSnapshot? = null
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
    private var lastStructuralKey: String = ""

    @Volatile
    private var lastPositionSyncAt: Long = 0L

    @Volatile
    private var startGeneration: Long = 0L

    @Volatile
    private var activeInstanceToken: Any? = null

    @Volatile
    private var activeInstanceGeneration: Long = 0L

    fun onSync(snapshot: MediaSessionSnapshot, bridge: MediaForegroundBridge) {
        pendingSnapshot = snapshot
        if (!snapshot.active) {
            lastStructuralKey = ""
            lastPositionSyncAt = 0L
            if (foregroundStartPending && !isForegroundStarted) {
                // Keep pendingSnapshot=inactive; onStartCommand will promote first, then stop cleanly.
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

        val now = bridge.uptimeMillis()
        val structuralChanged = snapshot.structuralKey != lastStructuralKey
        if (!structuralChanged && running && isForegroundStarted && !foregroundStartPending &&
            (now - lastPositionSyncAt) < positionSyncThrottleMs
        ) {
            return
        }
        lastStructuralKey = snapshot.structuralKey
        lastPositionSyncAt = now

        if (isForegroundStarted && !foregroundStartPending) {
            bridge.applyActiveSnapshot(snapshot, forceNotification = structuralChanged)
            return
        }
        if (foregroundStartPending) {
            return
        }
        if (promotionFailed && activeInstanceToken != null) {
            val promoted = bridge.promoteToForeground(snapshot) || bridge.promoteToForegroundFallback()
            if (promoted) {
                promotionFailed = false
                isForegroundStarted = true
                running = true
                bridge.applyActiveSnapshot(snapshot, forceNotification = true)
            } else {
                lastStructuralKey = ""
                bridge.cleanupUnpromotedResources()
            }
            return
        }
        promotionFailed = false

        val nextGeneration = startGeneration + 1L
        startGeneration = nextGeneration
        foregroundStartPending = true
        val started = bridge.startForegroundServiceSync()
        if (started) {
            running = true
        } else {
            foregroundStartPending = false
            running = false
            lastStructuralKey = ""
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
        isVideoNow: Boolean,
        bridge: MediaForegroundBridge,
        instanceToken: Any = this,
    ) {
        if (activeInstanceToken !== instanceToken) {
            activeInstanceToken = instanceToken
            activeInstanceGeneration = startGeneration
        }
        val needsPromotion =
            foregroundStartPending || (!isForegroundStarted && action != MediaPlaybackService.ACTION_STOP)
        if (needsPromotion) {
            val current = pendingSnapshot ?: bridge.currentAppSnapshot() ?: MediaSessionSnapshot()
            val promoSnapshot = if (current.active) {
                current
            } else {
                MediaSessionSnapshot(active = true, title = "PearTube")
            }
            val promoted =
                bridge.promoteToForeground(promoSnapshot) || bridge.promoteToForegroundFallback()
            if (!promoted) {
                // Both primary and minimal fallback startForeground() failed. Clear pending so
                // future active/inactive syncs do not wedge waiting for a second onStartCommand(),
                // release local resources, and avoid stopSelf() while fgRequired may still be armed.
                foregroundStartPending = false
                isForegroundStarted = false
                running = false
                promotionFailed = true
                lastStructuralKey = ""
                bridge.cleanupUnpromotedResources()
                return
            }
            promotionFailed = false
            foregroundStartPending = false
            isForegroundStarted = true
            running = true
        }

        when (action) {
            MediaPlaybackService.ACTION_STOP -> {
                bridge.dispatchMediaAction(MediaAction.Stop)
                stopNow(bridge)
            }
            MediaPlaybackService.ACTION_PLAY_PAUSE -> {
                bridge.dispatchMediaAction(MediaAction.TogglePlayPause)
                if (needsPromotion && pendingSnapshot?.active != true) {
                    stopNow(bridge)
                }
            }
            MediaPlaybackService.ACTION_PREV -> {
                val act = if (isVideoNow) MediaAction.SkipBack else MediaAction.Previous
                bridge.dispatchMediaAction(act)
                if (needsPromotion && pendingSnapshot?.active != true) {
                    stopNow(bridge)
                }
            }
            MediaPlaybackService.ACTION_NEXT -> {
                val act = if (isVideoNow) MediaAction.SkipForward else MediaAction.Next
                bridge.dispatchMediaAction(act)
                if (needsPromotion && pendingSnapshot?.active != true) {
                    stopNow(bridge)
                }
            }
            else -> {
                val snapshot = pendingSnapshot ?: bridge.currentAppSnapshot() ?: MediaSessionSnapshot()
                if (!snapshot.active) {
                    stopNow(bridge)
                } else {
                    bridge.applyActiveSnapshot(snapshot, forceNotification = true)
                }
            }
        }
    }

    fun onExternalStop(bridge: MediaForegroundBridge) {
        pendingSnapshot = MediaSessionSnapshot(active = false)
        lastStructuralKey = ""
        lastPositionSyncAt = 0L
        if (foregroundStartPending && !isForegroundStarted) {
            return
        }
        stopNow(bridge)
    }

    fun onServiceDestroyed(instanceToken: Any = this) {
        if (activeInstanceToken !== instanceToken) {
            return
        }
        activeInstanceToken = null
        isForegroundStarted = false
        promotionFailed = false
        lastStructuralKey = ""
        if (startGeneration == activeInstanceGeneration) {
            running = false
            foregroundStartPending = false
        }
    }

    private fun stopNow(bridge: MediaForegroundBridge) {
        running = false
        promotionFailed = false
        lastStructuralKey = ""
        val wasForeground = isForegroundStarted
        isForegroundStarted = false
        activeInstanceToken = null
        bridge.stopForegroundAndSelf(wasForeground = wasForeground)
    }
}

/**
 * Dedicated `mediaPlayback` foreground service owning Android's native [MediaSession],
 * lockscreen / notification shade [Notification.MediaStyle] controls, [AudioFocusRequest],
 * headphone-disconnect (`ACTION_AUDIO_BECOMING_NOISY`) pause, and [PowerManager.PARTIAL_WAKE_LOCK]
 * so both music and video audio survive screen lock and app switching cleanly.
 */
class MediaPlaybackService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private var mediaSession: MediaSession? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var audioManager: AudioManager? = null
    private var focusRequest: AudioFocusRequest? = null
    private var hasAudioFocus = false
    private var focusContentType = AudioAttributes.CONTENT_TYPE_MUSIC
    private var pausedByTransientFocusLoss = false
    private var noisyReceiverRegistered = false

    private var lastSnapshot: MediaSessionSnapshot = MediaSessionSnapshot()
    private var lastArtworkUrl: String? = null
    private var loadedArtwork: Bitmap? = null
    private var artworkJob: Job? = null

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (!lastSnapshot.isCast && intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                pausedByTransientFocusLoss = false
                appModelOrNull()?.dispatchMediaAction(MediaAction.Pause)
            }
        }
    }

    private val focusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        if (lastSnapshot.isCast) return@OnAudioFocusChangeListener
        val model = appModelOrNull() ?: return@OnAudioFocusChangeListener
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS -> {
                hasAudioFocus = false
                pausedByTransientFocusLoss = false
                model.dispatchMediaAction(MediaAction.Pause)
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                val currentlyPlaying = lastSnapshot.playing
                if (currentlyPlaying) {
                    pausedByTransientFocusLoss = true
                    model.dispatchMediaAction(MediaAction.Pause)
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                hasAudioFocus = true
                if (pausedByTransientFocusLoss) {
                    pausedByTransientFocusLoss = false
                    model.dispatchMediaAction(MediaAction.Play)
                }
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        activeInstance = this
        coordinator.onServiceCreated(this)
        audioManager = getSystemService(AudioManager::class.java)
        ensureChannel()
        initMediaSession()
        registerNoisyReceiver()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        coordinator.onStartCommand(
            action = intent?.action,
            isVideoNow = lastSnapshot.isVideo,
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
        artworkJob?.cancel()
        unregisterNoisyReceiver()
        abandonAudioFocus()
        releaseWakeLock()
        try {
            mediaSession?.isActive = false
            mediaSession?.release()
        } catch (err: Exception) {
            Log.w(TAG, "MediaSession release failed", err)
        }
        mediaSession = null
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun appModelOrNull(): AppModel? = (application as? PearTubeApp)?.model

    private fun initMediaSession() {
        val session = MediaSession(this, "PearTubeMediaSession")
        session.setCallback(object : MediaSession.Callback() {
            override fun onPlay() {
                pausedByTransientFocusLoss = false
                appModelOrNull()?.dispatchMediaAction(MediaAction.Play)
            }

            override fun onPause() {
                pausedByTransientFocusLoss = false
                appModelOrNull()?.dispatchMediaAction(MediaAction.Pause)
            }

            override fun onSkipToNext() {
                val act = if (lastSnapshot.isVideo) MediaAction.SkipForward else MediaAction.Next
                appModelOrNull()?.dispatchMediaAction(act)
            }

            override fun onSkipToPrevious() {
                val act = if (lastSnapshot.isVideo) MediaAction.SkipBack else MediaAction.Previous
                appModelOrNull()?.dispatchMediaAction(act)
            }

            override fun onFastForward() {
                appModelOrNull()?.dispatchMediaAction(MediaAction.SkipForward)
            }

            override fun onRewind() {
                appModelOrNull()?.dispatchMediaAction(MediaAction.SkipBack)
            }

            override fun onSeekTo(pos: Long) {
                appModelOrNull()?.dispatchMediaAction(MediaAction.SeekTo, seekPositionMs = pos)
            }

            override fun onStop() {
                pausedByTransientFocusLoss = false
                appModelOrNull()?.dispatchMediaAction(MediaAction.Stop)
                coordinator.onExternalStop(createBridge(this@MediaPlaybackService, this@MediaPlaybackService))
            }
        })
        session.isActive = true
        mediaSession = session
    }

    private fun registerNoisyReceiver() {
        if (noisyReceiverRegistered) return
        val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                registerReceiver(noisyReceiver, filter)
            }
            noisyReceiverRegistered = true
        } catch (err: Exception) {
            Log.w(TAG, "registerReceiver(ACTION_AUDIO_BECOMING_NOISY) failed", err)
        }
    }

    private fun unregisterNoisyReceiver() {
        if (!noisyReceiverRegistered) return
        noisyReceiverRegistered = false
        try {
            unregisterReceiver(noisyReceiver)
        } catch (err: Exception) {
            Log.w(TAG, "unregisterReceiver(ACTION_AUDIO_BECOMING_NOISY) failed", err)
        }
    }

    internal fun applyActiveSnapshot(snapshot: MediaSessionSnapshot, forceNotification: Boolean = false) {
        val structureChanged = snapshot.structuralKey != lastSnapshot.structuralKey
        lastSnapshot = snapshot

        if (snapshot.isCast) {
            // Casting plays audio on the TV, never locally: never steal phone audio focus,
            // while holding the foreground service (and wake lock during playback/reconnect)
            // so Android's Cached App Freezer cannot freeze the cast control socket.
            pausedByTransientFocusLoss = false
            abandonAudioFocus()
            if (snapshot.playing || snapshot.buffering) {
                acquireWakeLock()
            } else {
                releaseWakeLock()
            }
        } else if (snapshot.playing || snapshot.buffering) {
            requestAudioFocus(snapshot.isVideo)
            acquireWakeLock()
        } else {
            releaseWakeLock()
            if (!pausedByTransientFocusLoss) {
                abandonAudioFocus()
            }
        }

        refreshArtworkIfNeeded(snapshot.artworkUrl)
        updateMediaSession(snapshot)

        if (forceNotification || structureChanged) {
            notifyUpdated(snapshot)
        }
    }

    internal fun promoteToForeground(snapshot: MediaSessionSnapshot): Boolean =
        startForegroundWithNotification(buildNotification(snapshot), "primary")

    internal fun promoteToForegroundFallback(): Boolean {
        val minimal = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("PearTube")
            .setOngoing(true)
            .build()
        return startForegroundWithNotification(minimal, "fallback")
    }

    private fun startForegroundWithNotification(notification: Notification, kind: String): Boolean =
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            true
        } catch (err: Exception) {
            Log.w(TAG, "startForeground ($kind) failed for media playback service", err)
            false
        }

    internal fun cleanupUnpromotedResources() {
        lastSnapshot = MediaSessionSnapshot()
        pausedByTransientFocusLoss = false
        abandonAudioFocus()
        releaseWakeLock()
        try {
            mediaSession?.isActive = false
        } catch (err: Exception) {
            Log.w(TAG, "MediaSession deactivate failed", err)
        }
    }

    private fun refreshArtworkIfNeeded(url: String?) {
        if (url == lastArtworkUrl) return
        lastArtworkUrl = url
        artworkJob?.cancel()
        if (url.isNullOrBlank()) {
            loadedArtwork = null
            return
        }
        val cached = ExternalImageCache.getCachedBitmap(url)
        if (cached != null) {
            loadedArtwork = cached
            return
        }
        loadedArtwork = null
        artworkJob = serviceScope.launch {
            val bmp = ExternalImageCache.loadBitmap(url)
            if (bmp != null && lastArtworkUrl == url && lastSnapshot.active) {
                loadedArtwork = bmp
                updateMediaSession(lastSnapshot)
                if (coordinator.isForegroundStarted) {
                    notifyUpdated(lastSnapshot)
                }
            }
        }
    }

    private fun updateMediaSession(snapshot: MediaSessionSnapshot) {
        val session = mediaSession ?: return
        val metaBuilder = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, snapshot.title.ifBlank { "PearTube" })
            .putString(MediaMetadata.METADATA_KEY_ARTIST, snapshot.subtitle)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, snapshot.album)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, snapshot.durationMs.coerceAtLeast(0L))
        loadedArtwork?.let { bmp ->
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, bmp)
            metaBuilder.putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, bmp)
        }
        session.setMetadata(metaBuilder.build())

        val pbState = when {
            snapshot.playing && snapshot.buffering -> PlaybackState.STATE_BUFFERING
            snapshot.playing -> PlaybackState.STATE_PLAYING
            else -> PlaybackState.STATE_PAUSED
        }
        val actions = PlaybackState.ACTION_PLAY or
            PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or
            PlaybackState.ACTION_SKIP_TO_PREVIOUS or
            PlaybackState.ACTION_SKIP_TO_NEXT or
            PlaybackState.ACTION_FAST_FORWARD or
            PlaybackState.ACTION_REWIND or
            PlaybackState.ACTION_SEEK_TO or
            PlaybackState.ACTION_STOP

        val stateBuilder = PlaybackState.Builder()
            .setActions(actions)
            .setState(
                pbState,
                snapshot.positionMs.coerceAtLeast(0L),
                if (snapshot.playing) 1.0f else 0.0f,
                SystemClock.elapsedRealtime(),
            )
        session.setPlaybackState(stateBuilder.build())
        if (!session.isActive) {
            session.isActive = true
        }
    }

    private fun notifyUpdated(snapshot: MediaSessionSnapshot) {
        val notification = buildNotification(snapshot)
        val nm = getSystemService(NotificationManager::class.java) ?: return
        try {
            nm.notify(NOTIFICATION_ID, notification)
        } catch (err: Exception) {
            Log.w(TAG, "NotificationManager.notify failed", err)
        }
    }

    private fun buildNotification(snapshot: MediaSessionSnapshot): Notification {
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent(this, MainActivity::class.java)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val pendingFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val openApp = PendingIntent.getActivity(this, 100, launchIntent, pendingFlags)

        val prevIconRes = if (snapshot.isVideo) android.R.drawable.ic_media_rew else android.R.drawable.ic_media_previous
        val prevLabel = if (snapshot.isVideo) "Back 10s" else "Previous"
        val playPauseIconRes = if (snapshot.playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play
        val playPauseLabel = if (snapshot.playing) "Pause" else "Play"
        val nextIconRes = if (snapshot.isVideo) android.R.drawable.ic_media_ff else android.R.drawable.ic_media_next
        val nextLabel = if (snapshot.isVideo) "Forward 10s" else "Next"

        val prevAction = Notification.Action.Builder(
            Icon.createWithResource(this, prevIconRes),
            prevLabel,
            servicePendingIntent(ACTION_PREV, 101),
        ).build()

        val playPauseAction = Notification.Action.Builder(
            Icon.createWithResource(this, playPauseIconRes),
            playPauseLabel,
            servicePendingIntent(ACTION_PLAY_PAUSE, 102),
        ).build()

        val nextAction = Notification.Action.Builder(
            Icon.createWithResource(this, nextIconRes),
            nextLabel,
            servicePendingIntent(ACTION_NEXT, 103),
        ).build()

        val stopAction = Notification.Action.Builder(
            Icon.createWithResource(this, android.R.drawable.ic_menu_close_clear_cancel),
            "Stop",
            servicePendingIntent(ACTION_STOP, 104),
        ).build()

        val style = Notification.MediaStyle()
            .setShowActionsInCompactView(0, 1, 2)
        mediaSession?.sessionToken?.let { style.setMediaSession(it) }

        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(snapshot.title.ifBlank { "PearTube" })
            .setContentText(
                snapshot.subtitle.ifBlank {
                    when {
                        snapshot.isCast -> "Casting to TV"
                        snapshot.isVideo -> "Playing video"
                        else -> "Playing audio"
                    }
                },
            )
            .setContentIntent(openApp)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setOngoing(snapshot.playing || snapshot.isCast)
            .setOnlyAlertOnce(true)
            .addAction(prevAction)
            .addAction(playPauseAction)
            .addAction(nextAction)
            .addAction(stopAction)
            .setStyle(style)

        if (snapshot.album.isNotBlank()) {
            builder.setSubText(snapshot.album)
        }
        loadedArtwork?.let { builder.setLargeIcon(it) }

        return builder.build()
    }

    private fun servicePendingIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, MediaPlaybackService::class.java).setAction(action)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        return PendingIntent.getService(this, requestCode, intent, flags)
    }

    private fun requestAudioFocus(isVideo: Boolean) {
        val am = audioManager ?: return
        val desiredType = if (isVideo) AudioAttributes.CONTENT_TYPE_MOVIE else AudioAttributes.CONTENT_TYPE_MUSIC
        if (hasAudioFocus && focusContentType == desiredType) return
        if (hasAudioFocus && focusContentType != desiredType) {
            abandonAudioFocus()
        }
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(desiredType)
            .build()
        val req = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
            .setAudioAttributes(attrs)
            .setAcceptsDelayedFocusGain(false)
            .setOnAudioFocusChangeListener(focusChangeListener)
            .build()
        focusRequest = req
        focusContentType = desiredType
        val result = try {
            am.requestAudioFocus(req)
        } catch (err: Exception) {
            Log.w(TAG, "requestAudioFocus failed", err)
            null
        }
        hasAudioFocus = result == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        val action = result?.let(::actionAfterFocusRequest) ?: return
        // A denied request (a call, or another app holding focus) must stop playback. Posted, so
        // this snapshot finishes applying before the paused one arrives.
        pausedByTransientFocusLoss = false
        serviceScope.launch(Dispatchers.Main) { appModelOrNull()?.dispatchMediaAction(action) }
    }

    private fun abandonAudioFocus() {
        val am = audioManager ?: return
        val req = focusRequest ?: return
        hasAudioFocus = false
        focusRequest = null
        try {
            am.abandonAudioFocusRequest(req)
        } catch (err: Exception) {
            Log.w(TAG, "abandonAudioFocusRequest failed", err)
        }
    }

    private fun acquireWakeLock() {
        val existing = wakeLock
        if (existing != null) {
            if (!existing.isHeld) {
                try {
                    existing.acquire(WAKE_LOCK_TIMEOUT_MS)
                } catch (err: Exception) {
                    Log.w(TAG, "WakeLock.acquire failed", err)
                }
            }
            return
        }
        val pm = getSystemService(PowerManager::class.java) ?: return
        val lock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PearTube:MediaPlaybackWakeLock").apply {
            setReferenceCounted(false)
        }
        wakeLock = lock
        try {
            lock.acquire(WAKE_LOCK_TIMEOUT_MS)
        } catch (err: Exception) {
            Log.w(TAG, "WakeLock.acquire failed", err)
        }
    }

    private fun releaseWakeLock() {
        val lock = wakeLock ?: return
        wakeLock = null
        if (lock.isHeld) {
            try {
                lock.release()
            } catch (err: Exception) {
                Log.w(TAG, "WakeLock.release failed", err)
            }
        }
    }

    internal fun stopPlaybackForeground(wasForeground: Boolean) {
        lastSnapshot = MediaSessionSnapshot()
        pausedByTransientFocusLoss = false
        abandonAudioFocus()
        releaseWakeLock()
        try {
            mediaSession?.isActive = false
        } catch (err: Exception) {
            Log.w(TAG, "MediaSession deactivate failed", err)
        }
        if (wasForeground) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } catch (err: Exception) {
                Log.w(TAG, "stopForeground failed", err)
            }
        }
        stopSelf()
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Media playback",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Lockscreen and background playback controls for music and video"
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            setShowBadge(false)
        }
        nm.createNotificationChannel(channel)
    }

    companion object {
        private const val TAG = "MediaPlaybackService"
        private const val CHANNEL_ID = "peartube_media_playback"
        private const val NOTIFICATION_ID = 4103
        private const val WAKE_LOCK_TIMEOUT_MS = 4 * 60 * 60_000L
        private const val POSITION_SYNC_THROTTLE_MS = 2_500L

        internal const val ACTION_SYNC = "com.peartube.app.action.MEDIA_SYNC"
        internal const val ACTION_PLAY_PAUSE = "com.peartube.app.action.MEDIA_PLAY_PAUSE"
        internal const val ACTION_PREV = "com.peartube.app.action.MEDIA_PREV"
        internal const val ACTION_NEXT = "com.peartube.app.action.MEDIA_NEXT"
        internal const val ACTION_STOP = "com.peartube.app.action.MEDIA_STOP"

        @Volatile
        private var activeInstance: MediaPlaybackService? = null

        private val coordinator = MediaForegroundCoordinator(POSITION_SYNC_THROTTLE_MS)

        internal fun startServiceComponent(launch: () -> Any?): Boolean =
            try {
                launch() != null
            } catch (err: Exception) {
                Log.w(TAG, "startForegroundService failed", err)
                false
            }

        private fun createBridge(
            context: Context,
            service: MediaPlaybackService?,
        ): MediaForegroundBridge = object : MediaForegroundBridge {
            override fun startForegroundServiceSync(): Boolean {
                val intent = Intent(context, MediaPlaybackService::class.java).setAction(ACTION_SYNC)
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
                    context.stopService(Intent(context, MediaPlaybackService::class.java))
                } catch (err: Exception) {
                    Log.w(TAG, "stopService failed", err)
                }
            }

            override fun promoteToForeground(snapshot: MediaSessionSnapshot): Boolean =
                service?.promoteToForeground(snapshot) ?: false

            override fun promoteToForegroundFallback(): Boolean =
                service?.promoteToForegroundFallback() ?: false

            override fun cleanupUnpromotedResources() {
                service?.cleanupUnpromotedResources()
            }

            override fun applyActiveSnapshot(snapshot: MediaSessionSnapshot, forceNotification: Boolean) {
                service?.applyActiveSnapshot(snapshot, forceNotification = forceNotification)
            }

            override fun stopForegroundAndSelf(wasForeground: Boolean) {
                service?.stopPlaybackForeground(wasForeground)
            }

            override fun dispatchMediaAction(action: MediaAction) {
                service?.appModelOrNull()?.dispatchMediaAction(action)
            }

            override fun currentAppSnapshot(): MediaSessionSnapshot? =
                service?.appModelOrNull()?.currentMediaSnapshot()

            override fun uptimeMillis(): Long = SystemClock.uptimeMillis()
        }

        fun sync(context: Context, snapshot: MediaSessionSnapshot) {
            coordinator.onSync(snapshot, createBridge(context, activeInstance))
        }
    }
}
