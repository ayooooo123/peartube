package com.peartube.app

import android.app.PendingIntent
import android.app.RemoteAction
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.drawable.Icon

internal const val ACTION_PIP_PLAY = "com.peartube.app.action.PIP_PLAY"
internal const val ACTION_PIP_PAUSE = "com.peartube.app.action.PIP_PAUSE"
internal const val ACTION_PIP_BACKGROUND = "com.peartube.app.action.PIP_BACKGROUND"

/** The broadcasts that the System PiP buttons send; MainActivity registers its receiver for exactly these. */
internal fun pipActionFilter(): IntentFilter = IntentFilter().apply {
    addAction(ACTION_PIP_PLAY)
    addAction(ACTION_PIP_PAUSE)
    addAction(ACTION_PIP_BACKGROUND)
}

/**
 * Renders the System PiP buttons for the device's [maxActions] budget (see [selectPipActionKinds]).
 * As in Grayjay, the play button sends Pause while [playing] and Play while paused: each tap sends the command its icon
 * shows, so a button drawn before the state changed cannot invert playback the way a toggle can.
 */
internal fun buildPipRemoteActions(context: Context, playing: Boolean, maxActions: Int): List<RemoteAction> =
    selectPipActionKinds(maxActions).map { kind ->
        when (kind) {
            PipActionKind.BackgroundAudio -> RemoteAction(
                Icon.createWithResource(context, R.drawable.ic_pip_headphones),
                "Background",
                "Play audio in background",
                pipPendingIntent(context, ACTION_PIP_BACKGROUND, 204),
            )
            PipActionKind.PlayPause -> if (playing) {
                RemoteAction(
                    Icon.createWithResource(context, android.R.drawable.ic_media_pause),
                    "Pause",
                    "Pause video",
                    pipPendingIntent(context, ACTION_PIP_PAUSE, 202),
                )
            } else {
                RemoteAction(
                    Icon.createWithResource(context, android.R.drawable.ic_media_play),
                    "Play",
                    "Play video",
                    pipPendingIntent(context, ACTION_PIP_PLAY, 205),
                )
            }
        }
    }

/**
 * Sends a System PiP button's broadcast to its callback: Play and Pause to [onMediaAction], Background to
 * [onBackgroundAudio]. Returns false for any other action.
 */
internal fun routePipAction(
    action: String?,
    onMediaAction: (MediaAction) -> Unit,
    onBackgroundAudio: () -> Unit,
): Boolean {
    when (action) {
        ACTION_PIP_PLAY -> onMediaAction(MediaAction.Play)
        ACTION_PIP_PAUSE -> onMediaAction(MediaAction.Pause)
        ACTION_PIP_BACKGROUND -> onBackgroundAudio()
        else -> return false
    }
    return true
}

private fun pipPendingIntent(context: Context, action: String, requestCode: Int): PendingIntent {
    val intent = Intent(action).setPackage(context.packageName)
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    return PendingIntent.getBroadcast(context, requestCode, intent, flags)
}
