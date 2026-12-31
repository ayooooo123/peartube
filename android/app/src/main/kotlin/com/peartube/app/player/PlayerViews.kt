package com.peartube.app.player

import android.app.Activity
import android.app.UiModeManager
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Outline
import android.graphics.PixelFormat
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.view.Choreographer
import android.view.Display
import android.view.Gravity
import android.view.KeyEvent
import android.view.PixelCopy
import android.view.RoundedCorner
import android.view.Surface
import android.view.SurfaceControl
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.widget.FrameLayout
import android.widget.Toast
import com.peartube.app.VideoDisplayMode
import com.peartube.app.shouldAllowNonSeamlessFrameRate
import com.peartube.app.shouldApplyScreenEdgesForMode
import com.peartube.app.shouldSkipLetterboxSamplingForMode
import kotlinx.coroutines.flow.StateFlow
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.roundToLong

/** The longest surfaceDestroyed waits for the native side to let go of its Surface. */
private const val RELEASE_WAIT_MS = 1_000L

/**
 * How long the next film waits for the last one's decoder to let go of its Surface. It must end
 * well before the engine gives up on a film that has no Surface, which is after 5 s.
 */
private const val REPLACE_WAIT_MS = 2_000L

/** Read-backs of the shown frame are this many pixels square: bars are found to 1/256th. */
private const val SAMPLE = 256

/** The video layer's alpha for one transaction of an HDR refresh: one step below opaque. */
private const val HDR_REFRESH_ALPHA = 254f / 255f

/**
 * The surfaces the player draws on: video, and subtitles above it. They sit behind the
 * Compose UI, in the activity's content view rather than inside Compose, under the play
 * screen's slot, which the screen leaves clear and draws its controls over. Old views stay
 * attached until the native side proves it has let go of their surfaces, which can outlast
 * the screen; other screens cover them. The video view takes the picture's shape inside the
 * slot (black bars around it), less any bars encoded into the frame ([Letterbox]); the
 * subtitle view covers the whole slot. Ported from the Dioxus app's MainActivity. UI thread only.
 */
class PlayerHost(private val activity: Activity) {
    private val handler = Handler(Looper.getMainLooper())
    private var views: PlayerViews? = null
    private var wanted = false
    private var destroyed = false
    private val frame = IntArray(4)
    private var hasFrame = false
    private var aspect = 0f
    private var frameRate = 0f
    private var appliedModeId = 0
    private var closeStarted = 0L
    private val retirementPoll = Runnable { advance() }
    private val vsyncCallback = Choreographer.FrameCallback { frameTimeNanos -> onVsyncSample(frameTimeNanos) }
    private val vsyncPoll = Runnable { requestVsyncSample() }
    private val letterbox = Letterbox()
    private var crop: Crop? = null
    private var sample: Bitmap? = null
    private var samplePixels = IntArray(0)
    private var reading = false
    private var readPosition = Long.MIN_VALUE
    // Bumped whenever the picture changes, so a read-back of the last one is dropped.
    private var generation = 0
    private val drain = VideoDrain()
    private val hdrRefresh = HdrLayerRefresh()
    private val volumeKeys = HdrVolumeKeys(activity.getSystemService(AudioManager::class.java))
    private var backgroundAudioListener: ((Boolean) -> Unit)? = null
    private var pipMode = false
    private var miniMode = false
    private var miniCornerRadiusPx = 0f
    private var hiddenForBackgroundAudio = false
    private var subtitlesShown = false

    /**
     * Switches the native video container into or out of full-bleed PiP layout immediately when
     * `Activity.onPictureInPictureModeChanged` fires, before Compose recomposition completes.
     */
    fun setPipMode(enabled: Boolean) {
        if (destroyed || pipMode == enabled) return
        pipMode = enabled
        val current = views?.takeUnless { it.closing } ?: return
        current.setPipMode(enabled, if (hasFrame) frame else null)
    }

    /** Configures floating mini-player surface chrome (transparent backing, hardware corner clip, no screen-edge shrink). */
    fun setMiniMode(enabled: Boolean, cornerRadiusPx: Float = 0f) {
        if (destroyed) return
        val nextRadius = if (enabled) cornerRadiusPx.coerceAtLeast(0f) else 0f
        if (miniMode == enabled && abs(miniCornerRadiusPx - nextRadius) < 0.5f) return
        miniMode = enabled
        miniCornerRadiusPx = nextRadius
        views?.takeUnless { it.closing }?.setMiniMode(miniMode, miniCornerRadiusPx)
    }

    /** Hides or restores the native video surface for explicit audio-only background playback. */
    fun setBackgroundAudioHidden(hidden: Boolean) {
        if (destroyed || hiddenForBackgroundAudio == hidden) return
        hiddenForBackgroundAudio = hidden
        if (hidden) {
            publish(drain.hide())
        }
        views?.takeUnless { it.closing }?.setBackgroundAudioHidden(hidden, if (hasFrame) frame else null)
        if (!hidden) {
            publish(drain.reveal())
        }
    }

    /** Observes whether the video surface is absent in background audio mode; fires immediately with current state. */
    fun setBackgroundAudioListener(listener: ((Boolean) -> Unit)?) {
        backgroundAudioListener = listener
        listener?.invoke(drain.audioOnly)
    }

    internal fun setBackgroundAudio(enabled: Boolean) = publish(drain.set(enabled))

    internal fun videoSurfaceBound() {
        hdrRefresh.reset()
        publish(drain.surfaceBound())
    }

    /**
     * A playback state sample: the stream's dynamic range ("SDR", "HDR10", ...) and the native
     * `presentedFrames` count. Once HDR pictures have reached the screen, makes SurfaceFlinger
     * report the video layer to the display again ([HdrLayerRefresh]); otherwise HDR video can
     * stay at SDR brightness. Retries on later samples until the layer takes each refresh.
     */
    fun dynamicRange(range: String?, presentedFrames: Long) {
        if (!hdrRefresh.due(range, presentedFrames)) return
        if (views?.takeUnless { it.closing }?.refreshHdrLayer() == true) hdrRefresh.done()
    }

    /** The media volume to show after a volume key that [onKey] took; null until the first. */
    val volume: StateFlow<VolumeLevel?> get() = volumeKeys.level

    /** Takes the volume keys while HDR video is on screen ([HdrVolumeKeys]). True when the key was taken. */
    fun onKey(event: KeyEvent): Boolean {
        val hdrOnScreen = wanted && !destroyed && hdrRefresh.hdr && !hiddenForBackgroundAudio &&
            !pipMode && !activity.isInPictureInPictureMode
        return volumeKeys.onKey(event, hdrOnScreen)
    }

    internal fun videoSurfaceLost() = publish(drain.surfaceLost())

    private fun publish(changed: Boolean) {
        if (changed) backgroundAudioListener?.invoke(drain.audioOnly)
    }

    /** Requests fresh views; old ones stay attached until native retirement is proved. */
    fun open(hiddenForBackgroundAudio: Boolean = false) {
        if (destroyed) return
        wanted = true
        this.hiddenForBackgroundAudio = hiddenForBackgroundAudio
        aspect = 0f
        frameRate = 0f
        val interactive = runCatching {
            activity.getSystemService(PowerManager::class.java)?.isInteractive != false
        }.getOrDefault(true)
        publish(drain.reset(hidden = hiddenForBackgroundAudio, audioOnly = !interactive))
        hdrRefresh.reset()
        subtitlesShown = false
        forgetPicture()
        beginRetirement()
        advance()
        requestVsyncSample()
    }

    /**
     * Moves the views over [left, top, width, height] in window pixels. The edges grow out to
     * even pixels: a 4:2:0 video plane takes only even positions and sizes on the screen.
     */
    fun place(left: Int, top: Int, width: Int, height: Int) {
        val content = activity.findViewById<ViewGroup>(android.R.id.content)
        val origin = IntArray(2).also { content.getLocationInWindow(it) }
        val evenLeft = evenDown(left)
        val evenTop = evenDown(top)
        val evenWidth = evenUp(left + width) - evenLeft
        val evenHeight = evenUp(top + height) - evenTop
        val nextLeft = evenLeft - origin[0]
        val nextTop = evenTop - origin[1]
        // Never poke Android's layout pass unless the slot truly moved, so SurfaceFlinger stays locked on its hardware plane.
        if (hasFrame && frame[0] == nextLeft && frame[1] == nextTop && frame[2] == evenWidth && frame[3] == evenHeight) return
        frame[0] = nextLeft
        frame[1] = nextTop
        frame[2] = evenWidth
        frame[3] = evenHeight
        hasFrame = true
        if (!pipMode) {
            views?.takeUnless { it.closing }?.place(frame)
        }
    }

    /** The picture's width over its height. */
    fun fit(aspect: Float) {
        if (kotlin.math.abs(this.aspect - aspect) < 0.0005f) return
        this.aspect = aspect
        forgetPicture()
        views?.takeUnless { it.closing }?.let {
            it.crop(null)
            it.fit(aspect)
        }
    }

    /**
     * Shows the subtitle surface only while the stream draws subtitles on it. A shown surface is
     * one more layer on the screen above the video, even with nothing drawn.
     */
    fun showSubtitles(shown: Boolean) {
        if (subtitlesShown == shown) return
        subtitlesShown = shown
        views?.takeUnless { it.closing }?.showSubtitles(shown)
    }

    /**
     * Playback reached [positionMs], so a new frame may be on screen: read it back and look for
     * bars encoded into it. Frames drive this, never a clock; one read-back runs at a time, and
     * only one frame in [Letterbox.SPARSE] once [Letterbox.settled] ([Letterbox.wantsFrame]).
     */
    fun shown(positionMs: Long) {
        val currentMode = when {
            hiddenForBackgroundAudio -> VideoDisplayMode.BackgroundAudio
            pipMode || activity.isInPictureInPictureMode -> VideoDisplayMode.Pip
            miniMode -> VideoDisplayMode.Mini
            else -> VideoDisplayMode.Fullscreen
        }
        if (shouldSkipLetterboxSamplingForMode(currentMode, pipMode || activity.isInPictureInPictureMode)) return
        val current = views?.takeUnless { it.closing } ?: return
        if (positionMs == readPosition || reading || aspect <= 0f || !letterbox.wantsFrame()) return
        readPosition = positionMs
        val bitmap = sample ?: Bitmap.createBitmap(SAMPLE, SAMPLE, Bitmap.Config.ARGB_8888).also {
            sample = it
            samplePixels = IntArray(SAMPLE * SAMPLE)
        }
        val asked = generation
        reading = true
        reading = current.read(bitmap) { copied ->
            reading = false
            if (!copied || asked != generation || destroyed) return@read
            bitmap.getPixels(samplePixels, 0, SAMPLE, 0, 0, SAMPLE, SAMPLE)
            val next = letterbox.add(samplePixels, SAMPLE, SAMPLE)
            if (next != crop) {
                crop = next
                views?.takeUnless { it.closing }?.crop(next)
            }
        }
    }

    private fun forgetPicture() {
        generation++
        letterbox.reset()
        crop = null
        reading = false
        readPosition = Long.MIN_VALUE
    }

    /** Locks HDMI / panel VSYNC onto the stream's exact cadence (e.g. 3840x2160 @ 23.976 Hz) so 30 Hz never strobes 24p film. */
    fun matchFrameRate(fps: Float) {
        if (fps < 1f || fps > 240f || abs(this.frameRate - fps) < 0.005f) return
        this.frameRate = fps
        views?.takeUnless { it.closing }?.setSurfaceFrameRate(fps)
        val isTv = activity.getSystemService(UiModeManager::class.java)?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
        if (!isTv) return
        val display: Display = if (Build.VERSION.SDK_INT >= 30) (activity.display ?: return) else @Suppress("DEPRECATION") activity.windowManager.defaultDisplay
        val active = display.mode ?: return
        val modes = display.supportedModes ?: return
        val targetW = if (active.physicalWidth == 4096 && active.physicalHeight == 2160 && modes.any { it.physicalWidth == 3840 && it.physicalHeight == 2160 }) 3840 else active.physicalWidth
        val sameRes = modes.filter { it.physicalWidth == targetW && it.physicalHeight == active.physicalHeight }
        var best = sameRes.minByOrNull { m ->
            val r = m.refreshRate
            val k = (r / fps).roundToInt().coerceAtLeast(1)
            val multErr = abs(r - fps * k) / k
            if (abs(r - fps) <= 0.03f) abs(r - fps) else if (multErr <= 0.03f) 0.05f + multErr else 100f + abs(r - fps)
        }?.takeIf { m ->
            val k = (m.refreshRate / fps).roundToInt().coerceAtLeast(1)
            abs(m.refreshRate - fps * k) / k <= 0.03f
        }
        // If 4K HDMI only reaches 30 Hz (HDMI 1.4 / Pi 4 default) and a 50/60p stream arrives, step down to 1080p60 so motion stays silk.
        if (best == null && fps >= 47f && active.refreshRate < 47f) {
            best = modes
                .filter { it.physicalWidth == 1920 && it.physicalHeight == 1080 }
                .minByOrNull { abs(it.refreshRate - fps) }
                ?.takeIf { abs(it.refreshRate - fps) <= 0.5f }
        }
        if (best != null && best.modeId != active.modeId && best.modeId != appliedModeId) {
            appliedModeId = best.modeId
            activity.window.attributes = activity.window.attributes.apply { preferredDisplayModeId = best.modeId }
            handler.removeCallbacks(vsyncPoll)
            handler.postDelayed(vsyncPoll, 150L)
        }
    }

    private fun requestVsyncSample() {
        handler.removeCallbacks(vsyncPoll)
        if (!wanted || destroyed) return
        Choreographer.getInstance().removeFrameCallback(vsyncCallback)
        Choreographer.getInstance().postFrameCallback(vsyncCallback)
    }

    private fun onVsyncSample(frameTimeNanos: Long) {
        if (!wanted || destroyed) return
        val display: Display? = if (Build.VERSION.SDK_INT >= 30) {
            activity.display
        } else {
            @Suppress("DEPRECATION")
            activity.windowManager.defaultDisplay
        }
        val refreshHz = display?.mode?.refreshRate ?: display?.refreshRate ?: 0f
        if (refreshHz >= 10f && refreshHz <= 500f) {
            val periodNs = (1_000_000_000.0 / refreshHz.toDouble()).roundToLong()
            val appOffsetNs = display?.appVsyncOffsetNanos ?: 0L
            runCatching { NativePlayer.setDisplayVsync(frameTimeNanos - appOffsetNs, periodNs) }
        }
        handler.removeCallbacks(vsyncPoll)
        handler.postDelayed(vsyncPoll, 500L)
    }

    private fun stopVsyncSampling() {
        handler.removeCallbacks(vsyncPoll)
        Choreographer.getInstance().removeFrameCallback(vsyncCallback)
        runCatching { NativePlayer.setDisplayVsync(0L, 0L) }
    }

    private fun restoreDisplayMode() {
        frameRate = 0f
        if (appliedModeId != 0) {
            appliedModeId = 0
            runCatching {
                activity.window.attributes = activity.window.attributes.apply { preferredDisplayModeId = 0 }
            }
        }
    }

    /** Requests close without blocking the UI on native calls. */
    fun close() {
        wanted = false
        hasFrame = false
        miniMode = false
        miniCornerRadiusPx = 0f
        hiddenForBackgroundAudio = false
        publish(drain.reset(hidden = false, audioOnly = false))
        stopVsyncSampling()
        restoreDisplayMode()
        beginRetirement()
        advance()
    }

    fun destroy() {
        destroyed = true
        wanted = false
        stopVsyncSampling()
        restoreDisplayMode()
        handler.removeCallbacks(retirementPoll)
        // Framework destruction cannot wait for a stalled native call. Publish
        // invalidation and report pending cleanup; do not invent a receipt.
        views?.abandon()
        views = null
    }

    internal fun failure(message: String) {
        Log.e("PearTubePlayer", message)
        if (!destroyed) Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
    }

    private fun beginRetirement() {
        val current = views ?: return
        if (!current.closing) {
            closeStarted = SystemClock.uptimeMillis()
            current.beginRetirement()
        }
    }

    private fun advance() {
        handler.removeCallbacks(retirementPoll)
        if (destroyed) return
        val current = views
        if (current != null && current.closing) {
            val status = current.retirementStatus()
            if (status == 0 && SystemClock.uptimeMillis() - closeStarted < REPLACE_WAIT_MS) {
                // One coalesced observation, never another native owner.
                handler.postDelayed(retirementPoll, 50L)
                return
            }
            if (status == 1) {
                current.removeRetired()
            } else {
                // The native side keeps what it could not prove released, and counts it against its
                // fixed limits. The next film draws on a Surface of its own, so it need not wait.
                Log.e("PearTubePlayer", "Player Surface cleanup is ${if (status == 2) "unproved" else "still pending"}; replacing it.")
                current.abandon()
            }
            views = null
        }
        if (views == null && wanted) {
            views = PlayerViews(activity, this, handler).also {
                it.crop(crop)
                it.fit(aspect)
                it.showSubtitles(subtitlesShown)
                it.setMiniMode(miniMode, miniCornerRadiusPx)
                if (frameRate > 0f) it.setSurfaceFrameRate(frameRate)
                // Hide first, so PiP layout does not show views that open hidden.
                if (hiddenForBackgroundAudio) it.setBackgroundAudioHidden(true, null)
                if (pipMode) {
                    it.setPipMode(true, if (hasFrame) frame else null)
                } else if (hasFrame && !hiddenForBackgroundAudio) {
                    it.place(frame)
                }
            }
        }
    }
}

private class PlayerViews(private val activity: Activity, host: PlayerHost, private val handler: Handler) {
    private val root = FrameLayout(activity)
    private val video = SurfaceView(activity)
    private val videoCallback = SurfaceCallback(activity, host, handler, 1)
    private val subtitleCallback = SurfaceCallback(activity, host, handler, 2)
    private val subtitles = SurfaceView(activity)

    // The slot's size, the picture's width over its height (0: unknown, fill the slot), and
    // the part of the frame that is picture rather than encoded bars (null: all of it).
    private var slotWidth = 0
    private var slotHeight = 0
    private var aspect = 0f
    private var crop: Crop? = null
    private var appliedLeft = Int.MIN_VALUE
    private var appliedTop = Int.MIN_VALUE
    private val appliedVideo = IntArray(4) { Int.MIN_VALUE }
    private var pipMode = false
    private var miniMode = false
    private var miniCornerRadiusPx = 0f
    private var hiddenForBackgroundAudio = false
    var closing = false
        private set

    init {
        video.holder.addCallback(videoCallback)
        subtitles.setZOrderMediaOverlay(true)
        subtitles.holder.setFormat(PixelFormat.TRANSLUCENT)
        subtitles.holder.addCallback(subtitleCallback)
        val fill = FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT)
        root.setBackgroundColor(Color.BLACK)
        root.addView(video, FrameLayout.LayoutParams(fill))
        root.addView(subtitles, fill)
        root.keepScreenOn = true
        // Rotation and fullscreen move the rounded corners and the camera hole the picture avoids.
        root.setOnApplyWindowInsetsListener { _, insets ->
            if (!miniMode && !closing) layoutVideo()
            insets
        }
        // In PiP, root is MATCH_PARENT and tracks the OS PiP window bounds directly without waiting on Compose.
        root.addOnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
            if (!closing && (pipMode || activity.isInPictureInPictureMode)) {
                val w = right - left
                val h = bottom - top
                val oldW = oldRight - oldLeft
                val oldH = oldBottom - oldTop
                if (w > 0 && h > 0 && (w != slotWidth || h != slotHeight || w != oldW || h != oldH)) {
                    slotWidth = w
                    slotHeight = h
                    layoutVideo()
                }
            }
        }
        // Invisible views get no surface: none exists until the screen reports its slot.
        root.visibility = View.INVISIBLE
        activity.findViewById<ViewGroup>(android.R.id.content).addView(root, 0, FrameLayout.LayoutParams(0, 0))
    }

    private fun applyMiniSurfaceChrome() {
        val activeMini = miniMode && !pipMode && !hiddenForBackgroundAudio
        root.setBackgroundColor(if (activeMini) Color.TRANSPARENT else Color.BLACK)
        val radius = if (activeMini) miniCornerRadiusPx else 0f
        if (radius > 0f) {
            val provider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, radius)
                }
            }
            root.outlineProvider = provider
            root.clipToOutline = true
            if (Build.VERSION.SDK_INT >= 33) {
                video.outlineProvider = provider
                video.clipToOutline = true
            }
        } else {
            root.outlineProvider = ViewOutlineProvider.BACKGROUND
            root.clipToOutline = false
            if (Build.VERSION.SDK_INT >= 33) {
                video.outlineProvider = ViewOutlineProvider.BACKGROUND
                video.clipToOutline = false
            }
        }
    }

    fun setMiniMode(enabled: Boolean, cornerRadiusPx: Float) {
        if (closing) return
        if (miniMode == enabled && abs(miniCornerRadiusPx - cornerRadiusPx) < 0.5f) return
        miniMode = enabled
        miniCornerRadiusPx = cornerRadiusPx
        applyMiniSurfaceChrome()
        layoutVideo()
    }

    fun setBackgroundAudioHidden(hidden: Boolean, savedFrame: IntArray?) {
        if (closing || hiddenForBackgroundAudio == hidden) return
        hiddenForBackgroundAudio = hidden
        if (hidden) {
            root.keepScreenOn = false
            root.visibility = View.INVISIBLE
        } else {
            root.keepScreenOn = true
            applyMiniSurfaceChrome()
            if (pipMode) {
                root.visibility = View.VISIBLE
                layoutVideo()
            } else if (savedFrame != null) {
                place(savedFrame)
            }
        }
    }

    fun setPipMode(enabled: Boolean, savedFrame: IntArray?) {
        if (closing || pipMode == enabled) return
        pipMode = enabled
        applyMiniSurfaceChrome()
        if (enabled) {
            appliedLeft = 0
            appliedTop = 0
            root.translationX = 0f
            root.translationY = 0f
            root.layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
            if (!hiddenForBackgroundAudio && root.visibility != View.VISIBLE) root.visibility = View.VISIBLE
            val parent = root.parent as? View
            val w = root.width.takeIf { it > 0 } ?: parent?.width ?: 0
            val h = root.height.takeIf { it > 0 } ?: parent?.height ?: 0
            if (w > 0 && h > 0) {
                slotWidth = w
                slotHeight = h
            }
            layoutVideo()
        } else {
            appliedLeft = Int.MIN_VALUE
            appliedTop = Int.MIN_VALUE
            slotWidth = 0
            slotHeight = 0
            if (!hiddenForBackgroundAudio && savedFrame != null) {
                place(savedFrame)
            } else {
                layoutVideo()
            }
        }
    }

    fun place(rect: IntArray) {
        if (closing || pipMode) return
        val sizeChanged = slotWidth != rect[2] || slotHeight != rect[3]
        val posChanged = appliedLeft != rect[0] || appliedTop != rect[1]
        if (sizeChanged) {
            slotWidth = rect[2]
            slotHeight = rect[3]
            root.layoutParams = FrameLayout.LayoutParams(rect[2], rect[3])
        }
        if (posChanged) {
            appliedLeft = rect[0]
            appliedTop = rect[1]
            root.translationX = rect[0].toFloat()
            root.translationY = rect[1].toFloat()
        }
        if (sizeChanged || (posChanged && !miniMode)) {
            layoutVideo()
        }
        if (!hiddenForBackgroundAudio && root.visibility != View.VISIBLE) root.visibility = View.VISIBLE
    }

    fun fit(aspect: Float) {
        if (closing || abs(this.aspect - aspect) < 0.0005f) return
        this.aspect = aspect
        layoutVideo()
    }

    /** A gone surface view has no surface, so no layer on the screen. */
    fun showSubtitles(shown: Boolean) {
        if (closing) return
        subtitles.visibility = if (shown) View.VISIBLE else View.GONE
    }

    fun crop(crop: Crop?) {
        if (closing || this.crop == crop) return
        this.crop = crop
        layoutVideo()
    }

    fun setSurfaceFrameRate(fps: Float) {
        if (closing) return
        videoCallback.setDesiredFrameRate(fps)
    }

    /**
     * Makes one visible-region change on the video layer without a visible change: alpha one step
     * down, then opaque again. SurfaceFlinger then reports the layer's HDR frames to the display.
     * The video view sits below its window, so SurfaceView never sets this layer's alpha itself.
     * Returns false when no shown layer took the change.
     */
    fun refreshHdrLayer(): Boolean {
        if (closing || hiddenForBackgroundAudio) return false
        val layer = video.surfaceControl?.takeIf { it.isValid } ?: return false
        SurfaceControl.Transaction().use { it.setAlpha(layer, HDR_REFRESH_ALPHA).apply() }
        SurfaceControl.Transaction().use { it.setAlpha(layer, 1f).apply() }
        return true
    }

    /** Copies the video surface's latest frame, whatever the view's size, scaled into [into]. */
    fun read(into: Bitmap, done: (Boolean) -> Unit): Boolean {
        if (closing || !video.holder.surface.isValid) return false
        return runCatching {
            PixelCopy.request(video, into, { done(it == PixelCopy.SUCCESS) }, handler)
        }.isSuccess
    }

    // The picture, less its encoded bars, as large as the slot allows, with every pixel of it on
    // the screen: clear of the rounded corners and the camera hole ([visibleFit]). The view holds
    // the whole frame at that scale, so the encoded bars fall around it, off the screen where the
    // picture spans it. Resizing the view keeps its surface; only surfaceChanged follows. The
    // view's edges grow out to even pixels, like the slot's in [PlayerHost.place], so the 4:2:0
    // video plane gets an even position and size on the screen.
    private fun layoutVideo() {
        val (w, h) = slotWidth to slotHeight
        val next = if (aspect <= 0f || w <= 0 || h <= 0) {
            intArrayOf(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT, 0, 0)
        } else {
            val c = crop ?: FULL_FRAME
            val (corners, holes) = screenEdges()
            val picture = visibleFit(w.toFloat(), h.toFloat(), aspect * c.width / c.height, corners, holes)
            val frameW = picture.width / c.width
            val frameH = picture.height / c.height
            val left = evenDown(floor(picture.left - c.left * frameW).toInt())
            val top = evenDown(floor(picture.top - c.top * frameH).toInt())
            intArrayOf(
                evenUp(ceil(picture.left - c.left * frameW + frameW).toInt()) - left,
                evenUp(ceil(picture.top - c.top * frameH + frameH).toInt()) - top,
                left,
                top,
            )
        }
        if (next.contentEquals(appliedVideo)) return
        next.copyInto(appliedVideo)
        video.layoutParams = FrameLayout.LayoutParams(next[0], next[1], Gravity.TOP or Gravity.LEFT).apply {
            leftMargin = next[2]
            topMargin = next[3]
        }
    }

    /** The window's rounded corners and camera holes, in the slot's pixels. */
    private fun screenEdges(): Pair<List<Corner>, List<Box>> {
        val inPip = pipMode || activity.isInPictureInPictureMode
        val mode = when {
            inPip -> VideoDisplayMode.Pip
            miniMode -> VideoDisplayMode.Mini
            else -> VideoDisplayMode.Fullscreen
        }
        if (!shouldApplyScreenEdgesForMode(mode, inPip)) {
            return emptyList<Corner>() to emptyList()
        }
        val insets = root.rootWindowInsets ?: return emptyList<Corner>() to emptyList()
        val origin = IntArray(2)
        (root.parent as? View)?.getLocationInWindow(origin)
        val x = (origin[0] + appliedLeft).toFloat()
        val y = (origin[1] + appliedTop).toFloat()
        val corners = if (Build.VERSION.SDK_INT < 31) emptyList() else listOf(
            RoundedCorner.POSITION_TOP_LEFT to (-1 to -1),
            RoundedCorner.POSITION_TOP_RIGHT to (1 to -1),
            RoundedCorner.POSITION_BOTTOM_RIGHT to (1 to 1),
            RoundedCorner.POSITION_BOTTOM_LEFT to (-1 to 1),
        ).mapNotNull { (position, way) ->
            insets.getRoundedCorner(position)?.takeIf { it.radius > 0 }?.let {
                Corner(it.center.x - x, it.center.y - y, it.radius.toFloat(), way.first, way.second)
            }
        }
        val holes = insets.displayCutout?.boundingRects.orEmpty().filter { !it.isEmpty }.map {
            Box(it.left - x, it.top - y, it.right - x, it.bottom - y)
        }
        return corners to holes
    }

    fun beginRetirement() {
        if (closing) return
        closing = true
        root.keepScreenOn = false
        videoCallback.close()
        subtitleCallback.close()
    }

    fun retirementStatus(): Int {
        val video = videoCallback.retirementStatus()
        val subtitles = subtitleCallback.retirementStatus()
        return if (video == 2 || subtitles == 2) 2 else if (video == 1 && subtitles == 1) 1 else 0
    }

    fun removeRetired() {
        (root.parent as? ViewGroup)?.removeView(root)
    }

    /** Lets go of the views without a receipt for the native cleanup. */
    fun abandon() {
        closing = true
        videoCallback.close(abandonReceipt = true)
        subtitleCallback.close(abandonReceipt = true)
        (root.parent as? ViewGroup)?.removeView(root)
    }
}

private val FULL_FRAME = Crop(0f, 0f, 1f, 1f)

/** [v] or the even pixel below it. */
private fun evenDown(v: Int) = v and -2

/** [v] or the even pixel above it. */
private fun evenUp(v: Int) = (v + 1) and -2

private class SurfaceCallback(
    private val activity: Activity,
    private val host: PlayerHost,
    private val handler: Handler,
    private val role: Int,
) : SurfaceHolder.Callback {
    private var holder: SurfaceHolder? = null
    private var bindingId = 0L
    private var retiring = false
    private var closed = false
    private var admissionDeadline = 0L
    private var admissionFailed = false
    private var cleanupDeadline = 0L
    private var cleanupReported = false
    private var admissionError = "Player Surface is unavailable"
    private var desiredFps = 0f
    private val retry = Runnable { admit() }
    private val bgFallbackCheck = Runnable {
        if (role == 1 && !closed && holder == null && bindingId == 0L) {
            host.setBackgroundAudio(true)
        }
    }

    init {
        if (role == 1) {
            val interactive = runCatching {
                activity.getSystemService(PowerManager::class.java)?.isInteractive != false
            }.getOrDefault(true)
            handler.postDelayed(bgFallbackCheck, if (interactive) 250L else 0L)
        }
    }

    fun setDesiredFrameRate(fps: Float) {
        desiredFps = fps
        applySurfaceFrameRate()
    }

    private fun applySurfaceFrameRate() {
        if (role != 1 || desiredFps <= 0f || Build.VERSION.SDK_INT < 30) return
        val surface = holder?.surface?.takeIf { it.isValid } ?: return
        val isTv = activity.getSystemService(UiModeManager::class.java)?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
        val inPip = activity.isInPictureInPictureMode
        runCatching {
            if (Build.VERSION.SDK_INT >= 31) {
                val strategy = if (shouldAllowNonSeamlessFrameRate(isTv, inPip)) {
                    Surface.CHANGE_FRAME_RATE_ALWAYS
                } else {
                    Surface.CHANGE_FRAME_RATE_ONLY_IF_SEAMLESS
                }
                surface.setFrameRate(desiredFps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE, strategy)
            } else {
                surface.setFrameRate(desiredFps, Surface.FRAME_RATE_COMPATIBILITY_FIXED_SOURCE)
            }
        }
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        if (closed) return
        handler.removeCallbacks(bgFallbackCheck)
        this.holder = holder
        applySurfaceFrameRate()
        admissionDeadline = 0L
        admissionFailed = false
        admit()
    }
    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {}

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        if (this.holder !== holder) return
        this.holder = null
        handler.removeCallbacks(retry)
        // Switch the native player into background audio-only drain mode BEFORE retiring the
        // SurfaceView so MediaCodec releases cleanly while AAudio plays with zero buffering.
        if (role == 1 && !closed) {
            host.videoSurfaceLost()
        }
        retire(abandonReceipt = false, forced = true)
    }

    private fun admit() {
        handler.removeCallbacks(retry)
        val source = holder ?: return
        if (closed) return
        if (retiring && viewRetirementStatus() != 1) {
            if (!cleanupReported && SystemClock.uptimeMillis() >= cleanupDeadline) {
                cleanupReported = true
                host.failure("Previous player Surface has not retired")
            }
            // Cleanup does not spend the replacement's admission budget.
            // Retain one observer even after the deadline has been reported.
            handler.postDelayed(retry, if (cleanupReported) 1_000L else 50L)
            return
        }
        if (bindingId != 0L || admissionFailed) return
        if (admissionDeadline == 0L) {
            admissionDeadline = SystemClock.uptimeMillis() + 5_000L
        }
        if (source.surface.isValid) {
            try {
                val id = NativePlayer.registerSurface(source.surface, role)
                if (id > 0) {
                    // Save ownership before querying an error or doing anything
                    // else that can throw. Failed binds still own a receipt.
                    bindingId = id
                    val error = NativePlayer.surfaceRegistrationError(id)
                    if (error == null) {
                        if (role == 1) {
                            host.videoSurfaceBound()
                        }
                        return
                    }
                    admissionError = error
                } else {
                    admissionError = "Player Surface admission returned no registration"
                }
            } catch (error: Exception) {
                admissionError = error.message ?: error.javaClass.simpleName
            }
        }
        if (bindingId != 0L) {
            admissionFailed = true
            host.failure(admissionError)
            retire(abandonReceipt = false)
            handler.postDelayed(retry, 50L)
        } else if (SystemClock.uptimeMillis() < admissionDeadline) {
            handler.postDelayed(retry, 50L)
        } else {
            admissionFailed = true
            host.failure(admissionError)
        }
    }

    private fun retire(abandonReceipt: Boolean, forced: Boolean = abandonReceipt) {
        if (bindingId == 0L) return
        if (!retiring) {
            cleanupDeadline = SystemClock.uptimeMillis() + 5_000L
            cleanupReported = false
        }
        admissionDeadline = 0L
        retiring = true
        var status = try {
            NativePlayer.retireSurface(bindingId, !abandonReceipt)
        } catch (error: Exception) {
            host.failure("Cannot retire player Surface: ${error.message}")
            2
        }
        // The framework tears the Surface down as soon as surfaceDestroyed returns. A
        // platform decoder still stopping on it then fails, its cleanup can never be
        // proved, and every later Surface is held. The native owner lets go within a few
        // milliseconds, so give it a bounded moment while the Surface still exists.
        if (forced && !abandonReceipt) {
            val until = SystemClock.uptimeMillis() + RELEASE_WAIT_MS
            while (status == 0 && SystemClock.uptimeMillis() < until) {
                Thread.sleep(2)
                status = viewRetirementStatus()
            }
        }
        if (status == 1 || abandonReceipt) {
            bindingId = 0L
            retiring = false
        }
        if (forced && status != 1) {
            Log.w("PearTubePlayer", "Framework removed Surface role $role before native cleanup completed (status=$status)")
        }
    }

    private fun viewRetirementStatus(): Int {
        if (bindingId == 0L) return 1
        return try {
            val status = NativePlayer.surfaceRetirementStatus(bindingId)
            if (status == 1) {
                bindingId = 0L
                retiring = false
            }
            status
        } catch (error: Exception) {
            Log.e("PearTubePlayer", "Cannot observe Surface retirement", error)
            2
        }
    }

    fun retirementStatus(): Int = viewRetirementStatus()

    fun close(abandonReceipt: Boolean = false) {
        closed = true
        handler.removeCallbacks(retry)
        handler.removeCallbacks(bgFallbackCheck)
        holder = null
        retire(abandonReceipt)
    }
}
