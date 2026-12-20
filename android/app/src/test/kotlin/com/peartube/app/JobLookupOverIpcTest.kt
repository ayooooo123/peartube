package com.peartube.app

import com.peartube.shared.BareRpcWire
import com.peartube.shared.CompactDecoder
import com.peartube.shared.CompactEncoder
import com.peartube.shared.ControlReq
import com.peartube.shared.ControlRes
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.PearTubeIpcCommands
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections

/**
 * The TV asks the engine for one job (GET /v1/jobs/{id}) when no job list shows the job of a save. The engines of the
 * TV, the JS worklet and the Rust library, serve no HTTP there: the request must reach the engine as the HRPC call
 * jobs.get over the engine bridge. Each test runs a real [EngineBridge] and its bare-rpc session against an engine
 * that answers on the wire as both engines do: with the job, or with an error that has code "" and errno 0.
 */
class JobLookupOverIpcTest {
    /** How the engine answers a control call. */
    private sealed interface Answer {
        /** The job [json]. */
        data class Job(val json: JSONObject) : Answer

        /** The error [message]. */
        data class Error(val message: String) : Answer

        /** No answer. */
        data object Never : Answer

        /** The engine stops. */
        data object Stop : Answer
    }

    /** The engine end of the bridge. It records each control call as "method params" and answers it with [answer]. */
    private class Engine(private val answer: (method: String, params: JSONObject) -> Answer) : EngineTransport {
        override val supportsBinaryRpc: Boolean = true
        val calls: MutableList<String> = Collections.synchronizedList(mutableListOf())
        val connected = CompletableDeferred<(ByteArray) -> Unit>()
        private val stopped = CompletableDeferred<Unit>()

        override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
            connected.complete(onBytes)
            stopped.await()
        }

        override suspend fun sendBytes(data: ByteArray) {
            val dec = CompactDecoder(data, 4, data.size)
            if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
            val id = dec.uint()
            if (dec.uint() != PearTubeIpcCommands.CONTROL_CALL) return
            dec.uint() // stream
            val req = ControlReq.decode(dec.buffer())
            val params = JSONObject(req.paramsJson)
            calls += "${req.method} $params"
            val toClient = connected.await()
            when (val reply = answer(req.method, params)) {
                is Answer.Job -> toClient(jobFrame(id, ControlRes(reply.json.toString()).encode()))
                is Answer.Error -> toClient(errorFrame(id, reply.message))
                Answer.Never -> Unit
                Answer.Stop -> stop()
            }
        }

        fun stop() {
            stopped.complete(Unit)
        }
    }

    /** The engine holds no job j1, as after the user dismissed it: the lookup fails with 404, as over HTTP. */
    @Test fun aLookupOfAJobThatTheEngineDoesNotHoldIsNotFound() {
        val engine = Engine { _, _ -> Answer.Error("Job not found") }
        withEngine(engine) { api ->
            val failure = api.requestJson("GET", "/v1/jobs/j1").exceptionOrNull()
            assertEquals("the calls that reached the engine", listOf(LOOKUP_OF_J1), engine.calls.toList())
            assertEquals("the status of the failed lookup", 404, (failure as? LoopbackApiException)?.statusCode)
        }
    }

    /** The engine holds job j1: the lookup answers with the job. */
    @Test fun aLookupOfAJobThatTheEngineHoldsAnswersWithTheJob() {
        val engine = Engine { method, params ->
            if (method == "jobs.get" && params.optString("id") == "j1") {
                Answer.Job(JSONObject().put("jobId", "j1").put("status", "downloading"))
            } else {
                Answer.Error("Unknown method $method")
            }
        }
        withEngine(engine) { api ->
            val job = api.requestJson("GET", "/v1/jobs/j1").getOrNull()
            assertEquals("the job id of the answer", "j1", job?.optString("jobId"))
            assertEquals("the status of the answer", "downloading", job?.optString("status"))
        }
    }

    /** The engine fails the call for another reason, as before its peer starts: the lookup fails without a status. */
    @Test fun aLookupThatTheEngineFailsForAnotherReasonHasNoStatus() {
        val engine = Engine { _, _ -> Answer.Error("Peer state not started") }
        withEngine(engine) { api ->
            val result = api.requestJson("GET", "/v1/jobs/j1")
            assertEquals("the calls that reached the engine", listOf(LOOKUP_OF_J1), engine.calls.toList())
            assertNoStatus(result)
        }
    }

    /**
     * The engine fails the lookup with an error that only looks like the one for a job that it lacks: the lookup fails
     * without a status. Only the exact error of the engines shows that the engine holds no such job.
     */
    @Test fun aLookupThatFailsWithAnotherNotFoundErrorHasNoStatus() {
        for (message in listOf("Job not found.", "job not found", "Peer not found")) {
            val engine = Engine { _, _ -> Answer.Error(message) }
            withEngine(engine) { api ->
                val failure = api.requestJson("GET", "/v1/jobs/j1").exceptionOrNull()
                val calls = engine.calls.toList()
                assertEquals("the calls that reached the engine, for \"$message\"", listOf(LOOKUP_OF_J1), calls)
                assertTrue("the lookup fails, for \"$message\": $failure", failure is LoopbackApiException)
                val status = (failure as LoopbackApiException).statusCode
                assertNull("the status of the failed lookup, for \"$message\"", status)
            }
        }
    }

    /**
     * The engine answers "Job not found" to a call that is not a lookup: the dismissal of job j1 (DELETE /v1/jobs/{id},
     * the HRPC call jobs.delete) fails without a status. Only the answer to a lookup shows that the engine holds no
     * such job.
     */
    @Test fun aDismissalThatTheEngineAnswersWithJobNotFoundHasNoStatus() {
        val engine = Engine { _, _ -> Answer.Error("Job not found") }
        withEngine(engine) { api ->
            val result = api.requestJson("DELETE", "/v1/jobs/j1")
            assertEquals("the calls that reached the engine", listOf(DISMISSAL_OF_J1), engine.calls.toList())
            assertNoStatus(result)
        }
    }

    /** The engine does not answer: the lookup fails at its timeout, without a status. */
    @Test fun aLookupThatTheEngineDoesNotAnswerFailsAtItsTimeout() {
        val engine = Engine { _, _ -> Answer.Never }
        withEngine(engine) { api ->
            val result = withTimeout(5_000) { api.requestJson("GET", "/v1/jobs/j1", readTimeoutMs = 1_000) }
            assertEquals("the calls that reached the engine", listOf(LOOKUP_OF_J1), engine.calls.toList())
            assertNoStatus(result)
        }
    }

    /** The engine stops before it answers: the lookup fails without a status. */
    @Test fun aLookupFailsWithoutAStatusWhenTheEngineStops() {
        val engine = Engine { _, _ -> Answer.Stop }
        withEngine(engine) { api ->
            val result = api.requestJson("GET", "/v1/jobs/j1")
            assertEquals("the calls that reached the engine", listOf(LOOKUP_OF_J1), engine.calls.toList())
            assertNoStatus(result)
        }
    }

    /** [result] is a failure without a status: it does not show whether the engine holds the job. */
    private fun assertNoStatus(result: Result<JSONObject>) {
        val failure = result.exceptionOrNull()
        assertTrue("the lookup fails: $result", failure is LoopbackApiException)
        assertNull("the status of the failed lookup", (failure as LoopbackApiException).statusCode)
    }

    /**
     * Runs [block] with a LoopbackApi while the bridge to [engine] is the active engine bridge, as on a TV whose engine
     * runs. The LoopbackApi has no HTTP address: the engine serves none.
     */
    private fun withEngine(engine: Engine, block: suspend (LoopbackApi) -> Unit) = runBlocking {
        val bridge = EngineBridge(transport = engine, onEvent = { _, _ -> })
        val reader = launch(Dispatchers.IO) { bridge.read() }
        try {
            engine.connected.await()
            block(LoopbackApi { null })
        } finally {
            engine.stop()
            reader.join()
        }
    }

    private companion object {
        const val LOOKUP_OF_J1 = "jobs.get {\"id\":\"j1\"}"
        const val DISMISSAL_OF_J1 = "jobs.delete {\"id\":\"j1\"}"

        /** The bare-rpc response to request [id] with [data]. */
        fun jobFrame(id: Long, data: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + data.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(data)
            return BareRpcWire.frame(enc.toByteArray())
        }

        /** The bare-rpc error response to request [id]: [message], code "" and errno 0. */
        fun errorFrame(id: Long, message: String): ByteArray {
            val enc = CompactEncoder(32 + message.length)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(true)
            enc.uint(0L)
            enc.utf8(message)
            enc.utf8("")
            enc.int(0L)
            return BareRpcWire.frame(enc.toByteArray())
        }
    }
}
