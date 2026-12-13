package com.peartube.app.player

/**
 * Decides when the native player decodes audio only. The video Surface ends the drain: a bound
 * Surface turns it off, a lost one turns it on. UI thread only.
 */
internal class VideoDrain {
    /** True while the native player decodes audio only. */
    var audioOnly = false
        private set

    /** Each call returns true when [audioOnly] changed. */
    fun set(enabled: Boolean): Boolean {
        if (audioOnly == enabled) return false
        audioOnly = enabled
        return true
    }

    /** New or closed views. */
    fun reset(audioOnly: Boolean): Boolean = set(audioOnly)

    fun surfaceBound(): Boolean = set(false)

    fun surfaceLost(): Boolean = set(true)

    fun hide(): Boolean = set(true)

    /** Showing the player again leaves the drain to the next Surface rebind. */
    fun reveal(): Boolean = false
}
