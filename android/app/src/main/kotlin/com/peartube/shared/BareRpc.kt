package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.max

/** Wire-compatible error returned by a remote `bare-rpc` peer. */
class BareRpcRemoteException(
    override val message: String,
    val code: String = "",
    val errno: Long = 0L,
) : IOException(message.ifBlank { code.ifBlank { "Remote RPC error" } })

internal object BareRpcWire {
    const val TYPE_REQUEST = 1L
    const val TYPE_RESPONSE = 2L
    const val TYPE_STREAM = 3L
    const val TYPE_CANCEL = 4L

    const val STREAM_OPEN = 0x1L
    const val STREAM_CLOSE = 0x2L
    const val STREAM_PAUSE = 0x4L
    const val STREAM_RESUME = 0x8L
    const val STREAM_DATA = 0x10L
    const val STREAM_END = 0x20L
    const val STREAM_DESTROY = 0x40L
    const val STREAM_ERROR = 0x80L
    const val STREAM_REQUEST = 0x100L
    const val STREAM_RESPONSE = 0x200L

    const val MAX_FRAME_SIZE = 16 * 1024 * 1024

    fun frame(body: ByteArray): ByteArray {
        val len = body.size
        val out = ByteArray(4 + len)
        out[0] = (len and 0xff).toByte()
        out[1] = ((len ushr 8) and 0xff).toByte()
        out[2] = ((len ushr 16) and 0xff).toByte()
        out[3] = ((len ushr 24) and 0xff).toByte()
        System.arraycopy(body, 0, out, 4, len)
        return out
    }

    fun encodeRequest(id: Long, command: Long, data: ByteArray): ByteArray {
        val enc = CompactEncoder(16 + data.size)
        enc.uint(TYPE_REQUEST)
        enc.uint(id)
        enc.uint(command)
        enc.uint(0L)
        enc.buffer(data)
        return frame(enc.toByteArray())
    }

    fun encodeCancel(id: Long, message: String = "Cancelled", code: String = "CANCELLED"): ByteArray {
        val enc = CompactEncoder(32 + message.length + code.length)
        enc.uint(TYPE_CANCEL)
        enc.uint(id)
        enc.utf8(message)
        enc.utf8(code)
        enc.int(0L)
        return frame(enc.toByteArray())
    }

    fun encodeStreamOpenAck(id: Long): ByteArray {
        val enc = CompactEncoder(16)
        enc.uint(TYPE_STREAM)
        enc.uint(id)
        enc.uint(STREAM_RESPONSE or STREAM_OPEN)
        return frame(enc.toByteArray())
    }

    fun encodeStreamDestroy(id: Long, message: String = "Cancelled", code: String = "CANCELLED"): ByteArray {
        val enc = CompactEncoder(32 + message.length + code.length)
        enc.uint(TYPE_STREAM)
        enc.uint(id)
        enc.uint(STREAM_RESPONSE or STREAM_DESTROY or STREAM_ERROR)
        enc.utf8(message)
        enc.utf8(code)
        enc.int(0L)
        return frame(enc.toByteArray())
    }
}

/**
 * Incoming response stream for `media-read` and `control-stream`.
 * Calling [cancel] emits `bare-rpc` `STREAM_DESTROY` immediately (avoiding `TYPE_CANCEL = 4`,
 * which `hrpc@4.3.2`'s nested `bare-rpc@1.5.0` rejects with `UNKNOWN_MESSAGE`) and wakes any
 * blocked [next] caller.
 */
class BareRpcIncomingStream internal constructor(
    val requestId: Long,
    private val sendFrame: (ByteArray) -> Unit,
    private val onFinished: (Long) -> Unit,
) {
    private sealed interface Item {
        data class Chunk(val bytes: ByteArray) : Item
        data object End : Item
        data class Failure(val error: Throwable) : Item
    }

    private val channel = Channel<Item>(Channel.UNLIMITED)
    private val closed = AtomicBoolean(false)

    internal fun pushChunk(bytes: ByteArray) {
        if (!closed.get()) {
            channel.trySend(Item.Chunk(bytes))
        }
    }

    internal fun pushEnd() {
        if (closed.compareAndSet(false, true)) {
            channel.trySend(Item.End)
            channel.close()
            onFinished(requestId)
        }
    }

    internal fun pushError(error: Throwable) {
        if (closed.compareAndSet(false, true)) {
            channel.trySend(Item.Failure(error))
            channel.close()
            onFinished(requestId)
        }
    }

    sealed interface PollResult {
        data object Empty : PollResult
        data object End : PollResult
        data class Chunk(val bytes: ByteArray) : PollResult
    }

    /** Returns the next chunk, or `null` on clean EOF. Throws on remote error or cancellation. */
    suspend fun next(): ByteArray? {
        val item = channel.receiveCatching().getOrNull() ?: return null
        return when (item) {
            is Item.Chunk -> item.bytes
            Item.End -> null
            is Item.Failure -> throw item.error
        }
    }

    /** Non-blocking poll for already-buffered chunks so [IpcByteSource] can coalesce without stalling. */
    fun tryNext(): PollResult {
        val res = channel.tryReceive()
        if (res.isFailure) {
            return if (res.isClosed) PollResult.End else PollResult.Empty
        }
        return when (val item = res.getOrThrow()) {
            is Item.Chunk -> PollResult.Chunk(item.bytes)
            Item.End -> PollResult.End
            is Item.Failure -> throw item.error
        }
    }

    fun cancel(reason: String = "Cancelled") {
        if (closed.compareAndSet(false, true)) {
            onFinished(requestId)
            channel.trySend(Item.Failure(BareRpcRemoteException(reason, "CANCELLED")))
            channel.close()
            runCatching {
                sendFrame(BareRpcWire.encodeStreamDestroy(requestId, reason))
            }
        }
    }
}

/**
 * Multiplexed `bare-rpc` v2 client session over a raw byte stream (`BareStowHost` or
 * `peartube-native` ABI v2). Thread-safe for concurrent requests, response streams,
 * and background media reads.
 */
class BareRpcSession(
    private val sendFrame: (ByteArray) -> Unit,
    private val onEvent: (command: Long, data: ByteArray) -> Unit,
) {
    private val nextId = AtomicLong(1L)
    private val pendingUnary = ConcurrentHashMap<Long, CompletableDeferred<ByteArray>>()
    private val pendingStreams = ConcurrentHashMap<Long, BareRpcIncomingStream>()
    private val closed = AtomicBoolean(false)
    @Volatile private var failureMessage: String? = null

    private val feedLock = Any()
    private var buf = ByteArray(4096)
    private var readPos = 0
    private var writePos = 0

    suspend fun request(command: Long, payload: ByteArray): ByteArray {
        ensureOpen()
        val id = nextRequestId()
        val deferred = CompletableDeferred<ByteArray>()
        pendingUnary[id] = deferred
        if (closed.get()) {
            pendingUnary.remove(id)
            throw WorkerException(failureMessage ?: "RPC session closed")
        }
        try {
            sendFrame(BareRpcWire.encodeRequest(id, command, payload))
            return deferred.await()
        } finally {
            pendingUnary.remove(id)
        }
    }

    fun requestStream(command: Long, payload: ByteArray): BareRpcIncomingStream {
        ensureOpen()
        val id = nextRequestId()
        val stream = BareRpcIncomingStream(
            requestId = id,
            sendFrame = sendFrame,
            onFinished = { pendingStreams.remove(it) },
        )
        pendingStreams[id] = stream
        if (closed.get()) {
            pendingStreams.remove(id)
            throw WorkerException(failureMessage ?: "RPC session closed")
        }
        sendFrame(BareRpcWire.encodeRequest(id, command, payload))
        return stream
    }

    fun event(command: Long, payload: ByteArray) {
        if (closed.get()) return
        sendFrame(BareRpcWire.encodeRequest(0L, command, payload))
    }

    fun fail(message: String) {
        if (!closed.compareAndSet(false, true)) return
        failureMessage = message
        val err = WorkerException(message)
        pendingUnary.values.forEach { it.completeExceptionally(err) }
        pendingUnary.clear()
        val streams = pendingStreams.values.toList()
        pendingStreams.clear()
        streams.forEach { it.pushError(err) }
    }

    fun feed(chunk: ByteArray) {
        if (chunk.isEmpty() || closed.get()) return
        val completedFrames = mutableListOf<ByteArray>()
        synchronized(feedLock) {
            appendLocked(chunk)
            while (writePos - readPos >= 4) {
                val bodyLen =
                    (buf[readPos].toInt() and 0xff) or
                        ((buf[readPos + 1].toInt() and 0xff) shl 8) or
                        ((buf[readPos + 2].toInt() and 0xff) shl 16) or
                        ((buf[readPos + 3].toInt() and 0xff) shl 24)
                val total = 4 + bodyLen
                if (bodyLen < 0 || total > BareRpcWire.MAX_FRAME_SIZE) {
                    fail("Invalid bare-rpc frame size: $bodyLen")
                    return
                }
                if (writePos - readPos < total) break
                val body = ByteArray(bodyLen)
                System.arraycopy(buf, readPos + 4, body, 0, bodyLen)
                completedFrames += body
                readPos += total
            }
            if (readPos == writePos) {
                readPos = 0
                writePos = 0
                if (buf.size > 256 * 1024) buf = ByteArray(4096)
            } else if (readPos > buf.size / 2) {
                val unread = writePos - readPos
                System.arraycopy(buf, readPos, buf, 0, unread)
                readPos = 0
                writePos = unread
            }
        }
        for (body in completedFrames) {
            dispatchBody(body)
        }
    }

    private fun appendLocked(data: ByteArray) {
        val unread = writePos - readPos
        if (buf.size - writePos < data.size) {
            if (readPos > 0 && buf.size - unread >= data.size) {
                System.arraycopy(buf, readPos, buf, 0, unread)
                readPos = 0
                writePos = unread
            } else {
                val nextCap = max(unread + data.size, max(buf.size * 2, 4096))
                val grown = ByteArray(nextCap)
                if (unread > 0) System.arraycopy(buf, readPos, grown, 0, unread)
                buf = grown
                readPos = 0
                writePos = unread
            }
        }
        System.arraycopy(data, 0, buf, writePos, data.size)
        writePos += data.size
    }

    private fun dispatchBody(body: ByteArray) {
        try {
            val dec = CompactDecoder(body)
            val msgType = dec.uint()
            val id = dec.uint()
            when (msgType) {
                BareRpcWire.TYPE_REQUEST -> {
                    val command = dec.uint()
                    val streamFlags = dec.uint()
                    val data = if (streamFlags == 0L) dec.buffer() else ByteArray(0)
                    if (id == 0L) {
                        onEvent(command, data)
                    }
                }
                BareRpcWire.TYPE_RESPONSE -> {
                    val hasError = dec.bool()
                    val streamFlags = dec.uint()
                    if (hasError) {
                        val err = decodeError(dec)
                        pendingUnary.remove(id)?.completeExceptionally(err)
                        pendingStreams.remove(id)?.pushError(err)
                    } else if (streamFlags == 0L) {
                        val data = dec.buffer()
                        pendingUnary.remove(id)?.complete(data)
                        pendingStreams.remove(id)?.let { st ->
                            if (data.isNotEmpty()) st.pushChunk(data)
                            st.pushEnd()
                        }
                    } else {
                        // Response stream opened; bare-rpc@2.0.0's RPCOutgoingStream waits in _open()
                        // until the client acknowledges with TYPE_STREAM (STREAM_RESPONSE | STREAM_OPEN).
                        val unexpectedUnary = pendingUnary.remove(id)
                        if (unexpectedUnary != null) {
                            runCatching {
                                sendFrame(
                                    BareRpcWire.encodeStreamDestroy(
                                        id,
                                        "Unexpected streaming response",
                                        "UNEXPECTED_STREAM",
                                    ),
                                )
                            }
                            unexpectedUnary.completeExceptionally(
                                BareRpcRemoteException("Unexpected streaming response", "UNEXPECTED_STREAM"),
                            )
                        } else if (pendingStreams.containsKey(id)) {
                            if ((streamFlags and BareRpcWire.STREAM_OPEN) != 0L) {
                                runCatching { sendFrame(BareRpcWire.encodeStreamOpenAck(id)) }
                            }
                            if ((streamFlags and (BareRpcWire.STREAM_END or BareRpcWire.STREAM_CLOSE)) != 0L) {
                                pendingStreams.remove(id)?.pushEnd()
                            }
                        } else if ((streamFlags and BareRpcWire.STREAM_OPEN) != 0L) {
                            // Stream was already cancelled locally before RESPONSE(STREAM_OPEN) arrived;
                            // tear down the server's outgoing response stream cleanly.
                            runCatching { sendFrame(BareRpcWire.encodeStreamDestroy(id)) }
                        }
                    }
                }
                BareRpcWire.TYPE_STREAM -> {
                    val flags = dec.uint()
                    val stream = pendingStreams[id] ?: return
                    if ((flags and BareRpcWire.STREAM_ERROR) != 0L) {
                        val err = decodeError(dec)
                        pendingStreams.remove(id)
                        stream.pushError(err)
                    } else if ((flags and BareRpcWire.STREAM_DESTROY) != 0L) {
                        pendingStreams.remove(id)
                        stream.pushError(BareRpcRemoteException("Stream destroyed", "DESTROYED"))
                    } else {
                        if ((flags and BareRpcWire.STREAM_DATA) != 0L) {
                            stream.pushChunk(dec.buffer())
                        }
                        if ((flags and (BareRpcWire.STREAM_END or BareRpcWire.STREAM_CLOSE)) != 0L) {
                            pendingStreams.remove(id)
                            stream.pushEnd()
                        }
                    }
                }
                BareRpcWire.TYPE_CANCEL -> {
                    val err = decodeError(dec)
                    pendingUnary.remove(id)?.completeExceptionally(err)
                    pendingStreams.remove(id)?.pushError(err)
                }
            }
        } catch (e: Exception) {
            fail("Malformed bare-rpc frame: ${e.message ?: e}")
        }
    }

    private fun decodeError(dec: CompactDecoder): BareRpcRemoteException {
        val message = dec.utf8()
        val code = dec.utf8()
        val errno = dec.int()
        return BareRpcRemoteException(message, code, errno)
    }

    private fun nextRequestId(): Long {
        while (true) {
            val cur = nextId.get()
            val next = if (cur >= 0xFFFF_FFFEL) 1L else cur + 1L
            if (nextId.compareAndSet(cur, next)) return cur
        }
    }

    private fun ensureOpen() {
        if (closed.get()) throw WorkerException(failureMessage ?: "RPC session closed")
    }
}
