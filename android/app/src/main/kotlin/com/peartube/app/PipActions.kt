package com.peartube.app

import android.content.IntentFilter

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
