package com.peartube.receiver

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TvEngineStartTest {
    // Every start waits for the test to end it.
    private class Starts {
        val gates = mutableListOf<CompletableDeferred<Boolean>>()
        var open = 0
        var mostOpen = 0

        suspend fun run(): Boolean {
            val gate = CompletableDeferred<Boolean>().also(gates::add)
            open++
            mostOpen = maxOf(mostOpen, open)
            try {
                return gate.await()
            } finally {
                open--
            }
        }
    }

    private fun check(body: TestScope.(TvEngineStart, Starts) -> Unit) = runTest {
        val starts = Starts()
        val engine = TvEngineStart(backgroundScope) { starts.run() }
        engine.begin()
        runCurrent()
        body(engine, starts)
        assertEquals("never two starts at a time", 1, starts.mostOpen)
    }

    private val TvEngineStart.phase get() = state.value.phase

    @Test
    fun aStartWithoutAnAnswerIsSlowAfterFifteenSeconds() = check { engine, _ ->
        assertEquals(TvStartPhase.Starting, engine.phase)
        advanceTimeBy(15_000)
        assertEquals(TvStartPhase.Starting, engine.phase)
        runCurrent()
        assertEquals(TvStartPhase.Slow, engine.phase)
    }

    @Test
    fun anAnswerInTimeEndsTheWait() = check { engine, starts ->
        starts.gates[0].complete(true)
        runCurrent()
        assertEquals(TvStartPhase.Ready, engine.phase)
        advanceTimeBy(60_000)
        assertEquals("the timer of an answered start says nothing", TvStartPhase.Ready, engine.phase)
    }

    @Test
    fun tryAgainWhileAStartRunsWaitsForThatStart() = check { engine, starts ->
        advanceTimeBy(15_001)
        engine.retry()
        engine.request()
        runCurrent()
        assertEquals(1, starts.gates.size)
        assertEquals(TvStartState(TvStartPhase.Starting, retries = 1), engine.state.value)

        advanceTimeBy(14_999)
        assertEquals("Try again waits its own fifteen seconds", TvStartPhase.Starting, engine.phase)
        starts.gates[0].complete(true)
        runCurrent()
        assertEquals(TvStartPhase.Ready, engine.phase)
        assertEquals("a start that worked is not followed by another", 1, starts.gates.size)
    }

    @Test
    fun theLateFailureOfAnOldStartOnlyMakesPlaceForTheNext() = check { engine, starts ->
        advanceTimeBy(15_001)
        engine.retry()
        starts.gates[0].completeExceptionally(IllegalStateException("Peer state not started"))
        runCurrent()
        assertEquals("the person already asked again", TvStartPhase.Starting, engine.phase)
        assertEquals(2, starts.gates.size)

        starts.gates[1].complete(true)
        runCurrent()
        assertEquals(TvStartPhase.Ready, engine.phase)
    }

    @Test
    fun aFailedStartShowsAtOnceAndTryAgainStartsOnce() = check { engine, starts ->
        starts.gates[0].completeExceptionally(IllegalStateException("no"))
        runCurrent()
        assertEquals(TvStartPhase.Failed, engine.phase)
        advanceTimeBy(20_000)
        assertEquals(TvStartPhase.Failed, engine.phase)

        engine.retry()
        engine.retry()
        runCurrent()
        assertEquals(2, starts.gates.size)
        assertEquals(TvStartPhase.Starting, engine.phase)
    }

    @Test
    fun aFailureAfterTheEngineAnsweredChangesNothing() = check { engine, starts ->
        engine.answered()
        starts.gates[0].completeExceptionally(IllegalStateException("late"))
        runCurrent()
        assertEquals(TvStartPhase.Ready, engine.phase)
        engine.retry()
        runCurrent()
        assertEquals(1, starts.gates.size)
    }

    @Test
    fun aTimeoutInsideTheStartIsAFailure() = runTest {
        val engine = TvEngineStart(backgroundScope) { withTimeout(1_000) { awaitCancellation() } }
        engine.begin()
        advanceTimeBy(1_001)
        assertEquals(TvStartPhase.Failed, engine.phase)
    }
}
