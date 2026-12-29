package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList

/** The film goes on when the engine suspended, or forgot the media handle, while the app was away. */
class IpcByteSourceLostHandleTest {
    /** Answers each read with one chunk whose bytes name the offset. */
    private class FakeEngine : EngineTransport {
        override val supportsBinaryRpc: Boolean = true
        val stop = CompletableDeferred<Unit>()
        private val client = CompletableDeferred<(ByteArray) -> Unit>()

        val opens = CopyOnWriteArrayList<Long>()
        val reads = CopyOnWriteArrayList<MediaReadReq>()
        val closes = MutableStateFlow(emptyList<Long>())

        /** How many reads have their answer. */
        val answeredReads = MutableStateFlow(0)

        /** The reply to the open with this number waits until the test calls [heldReply]. */
        @Volatile var heldOpen = 0
        val heldReply = CompletableDeferred<() -> Unit>()

        @Volatile var liveHandle = 0L

        @Volatile var forgetsEveryHandle = false

        @Volatile var suspended = false

        private fun response(id: Long, body: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + body.size)
            enc.uint(BareRpcWire.TYPE_RESPONSE)
            enc.uint(id)
            enc.bool(false)
            enc.uint(0L)
            enc.buffer(body)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun chunk(id: Long, bytes: ByteArray): ByteArray {
            val enc = CompactEncoder(16 + bytes.size)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DATA)
            enc.buffer(bytes)
            return BareRpcWire.frame(enc.toByteArray())
        }

        private fun error(id: Long, message: String, code: String): ByteArray {
            val enc = CompactEncoder(32 + message.length + code.length)
            enc.uint(BareRpcWire.TYPE_STREAM)
            enc.uint(id)
            enc.uint(BareRpcWire.STREAM_RESPONSE or BareRpcWire.STREAM_DESTROY or BareRpcWire.STREAM_ERROR)
            enc.buffer(message.toByteArray())
            enc.buffer(code.toByteArray())
            enc.int(0L)
            return BareRpcWire.frame(enc.toByteArray())
        }

        override suspend fun sendBytes(data: ByteArray) {
            val deliver = client.await()
            val dec = CompactDecoder(data, 4, data.size)
            if (dec.uint() != BareRpcWire.TYPE_REQUEST) return
            val id = dec.uint()
            val command = dec.uint()
            dec.uint() // stream
            val body = dec.buffer()
            when (command) {
                PearTubeIpcCommands.MEDIA_OPEN -> {
                    val handle = opens.size + 1L
                    opens += handle
                    if (!forgetsEveryHandle) liveHandle = handle
                    val res = MediaOpenRes(handle, FILM_BYTES, true, "video/x-matroska", "mkv", "film.mkv")
                    val reply = { deliver(response(id, res.encode())) }
                    if (opens.size == heldOpen) heldReply.complete(reply) else reply()
                }
                PearTubeIpcCommands.MEDIA_READ -> {
                    val req = MediaReadReq.decode(body)
                    reads += req
                    deliver(
                        when {
                            suspended -> error(id, "Media read stopped: the node is suspending", "MEDIA_SUSPENDED")
                            req.handle != liveHandle -> error(id, "Unknown media handle", "")
                            else -> chunk(id, ByteArray(CHUNK) { (req.offset / CHUNK).toByte() })
                        },
                    )
                    answeredReads.value += 1
                }
                PearTubeIpcCommands.MEDIA_CLOSE -> {
                    closes.value += MediaCloseReq.decode(body).handle
                    deliver(response(id, OkRes(true).encode()))
                }
            }
        }

        override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
            client.complete(onBytes)
            stop.await()
        }
    }

    private fun withSource(test: suspend (FakeEngine, EngineBridge, IpcByteSource) -> Unit) = runBlocking {
        val engine = FakeEngine()
        val bridge = EngineBridge(transport = engine, onEvent = { _, _ -> })
        val reader = launch(Dispatchers.IO) { bridge.read() }
        val source = IpcByteSource(bridge, "imdb:tt0000001")
        try {
            test(engine, bridge, source)
        } finally {
            bridge.resume()
            source.release()
            engine.stop.complete(Unit)
            reader.join()
        }
    }

    private val dest: ByteBuffer = ByteBuffer.allocateDirect(CHUNK)

    /** Reads one chunk at chunk number [at]: the number its bytes name, or the failure code. */
    private fun IpcByteSource.chunkAt(at: Int): Int {
        val n = readAt(at.toLong() * CHUNK, dest, CHUNK)
        return if (n > 0) dest.get(0).toInt() else n
    }

    @Test
    fun aHandleLostWhileAwayIsReopenedOnceAndTheFilmGoesOnAtTheSameOffset() = withSource { engine, _, source ->
        assertEquals(7, source.chunkAt(7))
        engine.liveHandle = 0L
        // Another offset, so that the read does not go on with the open stream.
        assertEquals("the read goes on at its own offset", 9, source.chunkAt(9))
        assertEquals("one reopen for one lost handle", 2, engine.opens.size)
        assertEquals(listOf(7L, 9L, 9L), engine.reads.map { it.offset / CHUNK })
        assertNull("a handle that came back is no failure", source.failure)
    }

    @Test
    fun aHandleLostAgainAndAgainEndsInOneErrorAndNoMoreRequests() = withSource { engine, _, source ->
        engine.forgetsEveryHandle = true
        // The player asks for the same bytes again after each error.
        repeat(20) { assertEquals(-1, source.chunkAt(5)) }
        assertEquals("the first open and three reopens", 4, engine.opens.size)
        assertEquals("one read per handle", 4, engine.reads.size)
        assertEquals("Unknown media handle", source.failure?.reason)

        // The viewer seeks: the source tries again.
        engine.forgetsEveryHandle = false
        assertEquals(6, source.chunkAt(6))
        assertNull(source.failure)
    }

    @Test
    fun aReadStoppedByTheSuspendWaitsForTheResumeAndKeepsItsHandle() = withSource { engine, bridge, source ->
        assertEquals(7, source.chunkAt(7))
        bridge.suspend()
        engine.suspended = true
        coroutineScope {
            val read = async(Dispatchers.IO) { source.chunkAt(9) }
            assertNull("no error while the app is away", withTimeoutOrNull(700) { read.await() })
            assertNull(source.failure)
            assertEquals("no polling while the app is away", 2, engine.reads.size)
            // The engine comes back a moment after the app does.
            bridge.resume()
            withTimeoutOrNull(GUARD_MS) { engine.answeredReads.first { it >= 3 } }
            engine.suspended = false
            assertEquals(9, read.await())
        }
        assertEquals(1, engine.opens.size)
        assertNull(source.failure)
    }

    @Test
    fun aReleasedSourceDoesNotReopen() = withSource { engine, bridge, source ->
        assertEquals(7, source.chunkAt(7))
        bridge.suspend()
        engine.suspended = true
        coroutineScope {
            val read = async(Dispatchers.IO) { source.chunkAt(9) }
            withTimeout(GUARD_MS) { engine.answeredReads.first { it >= 2 } }
            source.release()
            assertEquals("a released read ends as cancelled", -2, read.await())
        }
        engine.suspended = false
        engine.liveHandle = 0L
        bridge.resume()
        assertEquals(-2, source.chunkAt(9))
        bridge.mediaClose(LAST)
        assertEquals("no open after the release", 1, engine.opens.size)
        assertEquals("no read after the release", 2, engine.reads.size)
    }

    /** Cancels the read whose open [number] is still without a reply, then lets the reply come. */
    private suspend fun cancelDuringOpen(number: Int, engine: FakeEngine, bridge: EngineBridge, source: IpcByteSource) = coroutineScope {
        val read = async(Dispatchers.IO) { source.chunkAt(9) }
        val reply = withTimeoutOrNull(GUARD_MS) { engine.heldReply.await() }
            ?: throw AssertionError("the source did not send open $number")
        val cancel = async(Dispatchers.IO) { source.cancel() }
        val answer = withTimeoutOrNull(GUARD_MS) {
            cancel.await()
            read.await()
        }
        reply()
        assertEquals("cancel() and the read end while the open has no reply", -2, answer)
        assertEquals("the late handle is closed, once", listOf(number.toLong(), LAST), engine.closesAfterOne(bridge))
    }

    /** The closed handles once there is one: frames keep their order, so [LAST] comes after all of them. */
    private suspend fun FakeEngine.closesAfterOne(bridge: EngineBridge): List<Long> {
        withTimeoutOrNull(GUARD_MS) { closes.first { it.isNotEmpty() } }
        bridge.mediaClose(LAST)
        return closes.value
    }

    @Test
    fun aCancelDuringTheFirstOpenEndsTheReadAtOnceAndClosesTheLateHandle() = withSource { engine, bridge, source ->
        engine.heldOpen = 1
        cancelDuringOpen(1, engine, bridge, source)
    }

    @Test
    fun aCancelDuringAReopenEndsTheReadAtOnceAndClosesTheLateHandle() = withSource { engine, bridge, source ->
        assertEquals(7, source.chunkAt(7))
        engine.liveHandle = 0L
        engine.heldOpen = 2
        cancelDuringOpen(2, engine, bridge, source)
    }

    @Test
    fun anOpenThatTimedOutClosesItsLateHandle() = withSource { engine, bridge, _ ->
        engine.heldOpen = 1
        assertNull(withTimeoutOrNull(200) { bridge.mediaOpen(DOWNLOAD) })
        val reply = withTimeout(GUARD_MS) { engine.heldReply.await() }
        reply()
        assertEquals(listOf(1L, LAST), engine.closesAfterOne(bridge))
    }

    @Test
    fun aDownloadStoppedDuringItsOpenClosesItsLateHandle() = withSource { engine, bridge, _ ->
        engine.heldOpen = 1
        coroutineScope {
            val download = launch(Dispatchers.IO) { bridge.mediaOpen(DOWNLOAD) }
            val reply = withTimeout(GUARD_MS) { engine.heldReply.await() }
            download.cancelAndJoin()
            reply()
        }
        assertEquals(listOf(1L, LAST), engine.closesAfterOne(bridge))
    }

    @Test
    fun anOpenThatWasAnsweredInTimeKeepsItsHandle() = withSource { engine, bridge, source ->
        assertEquals(1L, bridge.mediaOpen(DOWNLOAD).handle)
        assertEquals(7, source.chunkAt(7))
        bridge.mediaClose(LAST)
        assertEquals("only the test's own close", listOf(LAST), engine.closes.value)
    }

    private companion object {
        /** Ends a wait that would never end; no test needs it to pass. */
        const val GUARD_MS = 5_000L

        /** A handle that no open gave out. */
        const val LAST = 1_000L
        val DOWNLOAD = MediaOpenReq(kind = "p2p", key = "imdb:tt0000001", purpose = "download")
        const val CHUNK = 60 * 1024
        const val FILM_BYTES = 100L * CHUNK
    }
}
