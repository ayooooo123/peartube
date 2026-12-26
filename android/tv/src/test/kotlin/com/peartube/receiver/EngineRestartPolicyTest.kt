package com.peartube.receiver

import org.junit.Assert.assertEquals
import org.junit.Test

class EngineRestartPolicyTest {
    private val afterStartup = EngineRestartPolicy.MIN_UPTIME_MS
    private val duringStartup = EngineRestartPolicy.MIN_UPTIME_MS - 1

    @Test
    fun anEngineThatStopsWhileTheScreenIsVisibleRelaunchesTheScreen() {
        assertEquals(EngineRecovery.RelaunchScreen, EngineRestartPolicy.afterExit(afterStartup, screenVisible = true))
    }

    @Test
    fun anEngineThatStopsInTheBackgroundRestartsTheProcess() {
        assertEquals(EngineRecovery.RestartProcess, EngineRestartPolicy.afterExit(afterStartup, screenVisible = false))
    }

    @Test
    fun anEngineThatStopsDuringStartupKeepsTheBannerSoItCannotLoop() {
        assertEquals(EngineRecovery.Banner, EngineRestartPolicy.afterExit(duringStartup, screenVisible = true))
        assertEquals(EngineRecovery.Banner, EngineRestartPolicy.afterExit(duringStartup, screenVisible = false))
    }
}
