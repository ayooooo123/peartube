package com.peartube.receiver

/** What the TV does after its engine stopped for good. */
internal enum class EngineRecovery {
    /** Keep the "engine stopped" banner and restart nothing. */
    Banner,

    /** Start the visible screen again in a new process, which starts a new engine. */
    RelaunchScreen,

    /** End the process; the sticky ReceiverService brings it back with a new engine. */
    RestartProcess,
}

internal object EngineRestartPolicy {
    /** An engine that stops sooner than this after the process started fails at startup, so a restart would loop. */
    const val MIN_UPTIME_MS = 60_000L

    fun afterExit(uptimeMs: Long, screenVisible: Boolean): EngineRecovery = when {
        uptimeMs < MIN_UPTIME_MS -> EngineRecovery.Banner
        screenVisible -> EngineRecovery.RelaunchScreen
        else -> EngineRecovery.RestartProcess
    }
}
