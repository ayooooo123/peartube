package com.peartube.receiver

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

internal const val TV_START_TIMEOUT_MS = 15_000L

internal enum class TvStartPhase {
    Starting,

    /** The start still runs, but gave no answer in time. */
    Slow,

    /** The start ended without an engine to talk to. */
    Failed,
    Ready,
}

/** [retries] counts the presses of Try again. */
internal data class TvStartState(val phase: TvStartPhase = TvStartPhase.Starting, val retries: Int = 0)

/**
 * Starts the engine, one start at a time, and says how long the person has waited for it. [start] returns whether the
 * engine answers now, and throws when the start failed. Call everything on the thread of [scope].
 */
internal class TvEngineStart(
    private val scope: CoroutineScope,
    private val timeoutMs: Long = TV_START_TIMEOUT_MS,
    private val start: suspend () -> Boolean,
) {
    private val _state = MutableStateFlow(TvStartState())
    val state: StateFlow<TvStartState> = _state.asStateFlow()
    private var running: Job? = null
    private var timer: Job? = null
    private var again = false

    /** The app came to the front: waits for the engine from now, and starts it if no start runs. */
    fun begin() {
        waitFromNow()
        request()
    }

    /** Starts the engine, or reads its storage again. A running start goes on instead. */
    fun request() {
        if (running?.isActive == true) return
        running = scope.launch { run() }
    }

    /**
     * Waits again. A start that still runs is kept: its answer counts, but its failure is old news and only makes
     * place for the next start.
     */
    fun retry() {
        if (_state.value.phase == TvStartPhase.Ready) return
        _state.value = _state.value.copy(retries = _state.value.retries + 1)
        waitFromNow()
        if (running?.isActive == true) again = true else request()
    }

    /** The engine answers, by whichever path that became known. */
    fun answered() = settle(TvStartPhase.Ready)

    /** The engine is gone. */
    fun stopped() {
        if (_state.value.phase != TvStartPhase.Ready) settle(TvStartPhase.Failed)
    }

    private suspend fun run() {
        do {
            again = false
            val failed = try {
                if (start()) answered()
                false
            } catch (_: Exception) {
                // A timeout inside the start is a failure, not the end of this scope.
                currentCoroutineContext().ensureActive()
                true
            }
            if (failed && !again) stopped()
        } while (again && _state.value.phase != TvStartPhase.Ready)
    }

    private fun settle(phase: TvStartPhase) {
        timer?.cancel()
        _state.value = _state.value.copy(phase = phase)
    }

    private fun waitFromNow() {
        if (_state.value.phase == TvStartPhase.Ready) return
        settle(TvStartPhase.Starting)
        timer = scope.launch {
            delay(timeoutMs)
            _state.value = _state.value.copy(phase = TvStartPhase.Slow)
        }
    }
}

/**
 * What a screen shows in place of its content until the engine answers: "Starting" at once, then a plain message with
 * Try again and Account. [search] is for the search screen, whose words stay. Show it while the model has no API URL.
 */
@Composable
fun TvStartupPanel(
    model: TvModel,
    modifier: Modifier = Modifier,
    search: Boolean = false,
) {
    val state by model.engineStart.state.collectAsState()
    val waiting = state.phase == TvStartPhase.Starting || state.phase == TvStartPhase.Ready
    if (waiting && state.retries == 0) {
        Row(
            modifier = modifier.fillMaxWidth().tvPanel(RoundedCornerShape(14.dp), TvSurface).padding(22.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            CircularProgressIndicator(color = TvBrand, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text("Starting", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text(
                    if (search) "You can type now. Results come when PearTube is ready." else "PearTube is getting ready.",
                    color = TvDim,
                    fontSize = 14.sp,
                )
            }
        }
        return
    }
    Column(
        modifier = modifier.fillMaxWidth().tvPanel(RoundedCornerShape(14.dp), TvSurface).padding(22.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = if (waiting) "STARTING" else if (search) "SEARCH UNAVAILABLE" else "NOT READY YET",
            color = if (waiting) TvBrandHover else TvWarn,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = if (waiting) "Trying again" else "PearTube didn’t finish starting",
            color = TvInk,
            fontSize = 25.sp,
            fontWeight = FontWeight.Bold,
        )
        Text(
            text = listOfNotNull(
                when {
                    waiting -> "This can take a few seconds."
                    state.phase == TvStartPhase.Slow -> "No response after 15 seconds."
                    else -> "Something stopped it before it was ready."
                },
                "Your search is still here.".takeIf { search },
            ).joinToString(" "),
            color = TvDim,
            fontSize = 16.sp,
        )
        Row(Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(14.dp)) {
            TvActionButton(
                label = "Try again",
                glyph = TvGlyph.Refresh,
                // Busy, not gone: the button keeps the focus while the start runs.
                busy = waiting,
                onClick = model::retryEngineStart,
            )
            TvActionButton(label = "Account", onClick = { model.selectTab(TvTab.Account) })
        }
    }
}
