package com.peartube.app

import android.app.PictureInPictureParams
import android.content.BroadcastReceiver
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.util.Rational
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import com.peartube.app.player.PlayerHost
import com.peartube.app.ui.App
import com.peartube.app.ui.PearTubeTheme
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

class MainActivity : FragmentActivity() {
    private lateinit var player: PlayerHost
    private var pipReceiverRegistered = false

    private val pipActionReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            val model = (application as? PearTubeApp)?.model ?: return
            routePipAction(
                intent?.action,
                onMediaAction = { model.dispatchVideoMediaAction(it) },
                onBackgroundAudio = {
                    if (model.enterBackgroundAudioMode()) {
                        player.setBackgroundAudioHidden(true)
                        runCatching { setPictureInPictureParams(buildPipParams(model)) }
                            .onFailure { Log.w("PearTubePiP", "Failed to update PiP params for background audio", it) }
                        if (isInPictureInPictureMode) {
                            moveTaskToBack(true)
                        }
                    }
                },
            )
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        activeRef = WeakReference(this)
        val model = (application as PearTubeApp).model
        if (savedInstanceState == null) {
            handleIncomingIntent(intent, model)
        }
        player = PlayerHost(this)
        registerPipReceiver()
        observePipParams(model)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT),
        )
        setContent { PearTubeTheme { App(model, player) } }
    }

    override fun onResume() {
        super.onResume()
        activeRef = WeakReference(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val model = (application as PearTubeApp).model
        handleIncomingIntent(intent, model)
    }

    /** Runs a biometric/PIN prompt callback on the UI thread while this activity is alive. */
    fun withBiometricActivity(action: (FragmentActivity) -> Unit) {
        if (isFinishing || isDestroyed) return
        runOnUiThread {
            if (!isFinishing && !isDestroyed) action(this)
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        // Android 12+ (API 31+) uses setAutoEnterEnabled(true) for gesture-driven seamless PiP.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) return
        val model = (application as PearTubeApp).model
        if (model.hasActivePlayingVideo() && !isInPictureInPictureMode) {
            runCatching { enterPictureInPictureMode(buildPipParams(model)) }
        }
    }

    override fun onPictureInPictureModeChanged(
        isInPictureInPictureMode: Boolean,
        newConfig: Configuration,
    ) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        player.setPipMode(isInPictureInPictureMode)
        val model = (application as PearTubeApp).model
        val dismissed = !isInPictureInPictureMode && lifecycle.currentState == Lifecycle.State.CREATED
        model.onSystemPipChanged(inPip = isInPictureInPictureMode, isDismissed = dismissed)
        if (!dismissed) {
            runCatching { setPictureInPictureParams(buildPipParams(model)) }
        }
    }

    override fun onStop() {
        super.onStop()
        val model = (application as PearTubeApp).model
        if (!isInPictureInPictureMode) {
            model.previewPlayer.stop()
        }
    }

    private fun observePipParams(model: AppModel) {
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                combine(
                    model.activeVideo,
                    model.videoMode,
                    model.isVideoPlaying,
                    model.videoAspectRatio,
                    model.videoSourceRect,
                ) { _, _, _, _, _ -> Unit }.collect {
                    runCatching { setPictureInPictureParams(buildPipParams(model)) }
                }
            }
        }
    }

    private fun buildPipParams(model: AppModel): PictureInPictureParams {
        // Android PictureInPictureParams requires an aspect ratio between 1/2.39 and 2.39.
        val clamped = model.videoAspectRatio.value.coerceIn(0.42f, 2.38f)
        val numerator = (clamped * 1000f).roundToInt().coerceIn(420, 2380)
        val playing = model.isVideoPlaying.value
        val canAutoPip = model.hasActivePlayingVideo()

        val builder = PictureInPictureParams.Builder()
            .setAspectRatio(Rational(numerator, 1000))
            .setActions(buildPipRemoteActions(this, playing, maxNumPictureInPictureActions))

        if (shouldReportPipSourceRect(model.videoMode.value, isInPictureInPictureMode)) {
            model.videoSourceRect.value?.takeIf { !it.isEmpty }?.let { rect ->
                builder.setSourceRectHint(rect)
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setAutoEnterEnabled(canAutoPip)
            builder.setSeamlessResizeEnabled(true)
        }
        return builder.build()
    }

    private fun registerPipReceiver() {
        if (pipReceiverRegistered) return
        val filter = pipActionFilter()
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(pipActionReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                registerReceiver(pipActionReceiver, filter)
            }
            pipReceiverRegistered = true
        }
    }

    private fun unregisterPipReceiver() {
        if (!pipReceiverRegistered) return
        pipReceiverRegistered = false
        runCatching { unregisterReceiver(pipActionReceiver) }
    }

    private fun handleIncomingIntent(intent: Intent?, model: AppModel) {
        if (intent == null) return
        val action = intent.action.orEmpty()
        if (action.isNotEmpty() && model.handleAppShortcutAction(action)) {
            return
        }
        if (action == Intent.ACTION_SEND) {
            val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty()
            val sharedSubject = intent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty()
            val candidate = when {
                extractSharedUrl(sharedText) != null -> sharedText
                extractSharedUrl(sharedSubject) != null -> sharedSubject
                sharedText.isNotBlank() -> sharedText
                else -> sharedSubject
            }
            if (candidate.isNotBlank()) {
                model.handleSharedText(candidate)
            }
            return
        }
        intent.dataString?.takeIf { it.isNotBlank() }?.let { uri ->
            model.handleSharedText(uri)
        }
    }

    override fun onDestroy() {
        if (activeRef?.get() === this) {
            activeRef = null
        }
        unregisterPipReceiver()
        val model = (application as PearTubeApp).model
        model.previewPlayer.stop()
        player.destroy()
        super.onDestroy()
    }

    companion object {
        @Volatile
        private var activeRef: WeakReference<FragmentActivity>? = null

        fun currentActivity(): FragmentActivity? {
            val act = activeRef?.get() ?: return null
            return if (act.isFinishing || act.isDestroyed) null else act
        }
    }
}

tailrec fun Context.findFragmentActivity(): FragmentActivity? = when (this) {
    is FragmentActivity -> this
    is ContextWrapper -> baseContext.findFragmentActivity()
    else -> null
}
