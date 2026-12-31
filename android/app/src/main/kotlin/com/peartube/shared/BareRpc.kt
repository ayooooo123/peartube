package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import java.io.IOException
import java.nio.ByteBuffer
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

    fun encodeStreamPause(id: Long): ByteArray {
        val enc = CompactEncoder(16)
        enc.uint(TYPE_STREAM)
        enc.uint(id)
        enc.uint(STREAM_RESPONSE or STREAM_PAUSE)
        return frame(enc.toByteArray())
    }

    fun encodeStreamResume(id: Long): ByteArray {
        val enc = CompactEncoder(16)
        enc.uint(TYPE_STREAM)
        enc.uint(id)
        enc.uint(STREAM_RESPONSE or STREAM_RESUME)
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
 * Bounded pool of off-heap 2 MiB [ByteBuffer] ring slabs reused across media streams and seeks
 * so steady-state 4K streaming performs zero ART Large Object Space allocations.
 */
internal object DirectRingPool {
    const val DEFAULT_CAPACITY = 2 * 1024 * 1024
    const val DEFAULT_PAUSE_HIGH_WATER = 1_536 * 1024
    const val DEFAULT_RESUME_LOW_WATER = 512 * 1024
    private const val MAX_POOLED = 2

    private val lock = Any()
    private val pool = ArrayDeque<ByteBuffer>(MAX_POOLED)

    fun acquire(capacity: Int = DEFAULT_CAPACITY): ByteBuffer {
        if (capacity == DEFAULT_CAPACITY) {
            synchronized(lock) {
                if (pool.isNotEmpty()) {
                    val buf = pool.removeLast()
                    buf.clear()
                    return buf
                }
            }
        }
        return ByteBuffer.allocateDirect(capacity)
    }

    fun release(buf: ByteBuffer) {
        if (!buf.isDirect || buf.capacity() != DEFAULT_CAPACITY) return
        buf.clear()
        synchronized(lock) {
            if (pool.size < MAX_POOLED) {
                pool.addLast(buf)
            }
        }
    }

    internal fun pooledCountForTest(): Int = synchronized(lock) { pool.size }

    internal fun clearForTest() {
        synchronized(lock) { pool.clear() }
    }
}

/**
 * Bounded pool of 64 KiB `ByteArray` slabs used only for rare in-flight overflow bursts that
 * arrive across the IPC pipe while a `STREAM_PAUSE` frame is still in transit to the worklet.
 */
internal object OverflowSlabPool {
    const val SLAB_BYTES = 64 * 1024
    private const val MAX_POOLED = 16

    private val lock = Any()
    private val pool = ArrayDeque<ByteArray>(MAX_POOLED)

    fun acquire(minSize: Int): ByteArray {
        if (minSize <= SLAB_BYTES) {
            synchronized(lock) {
                if (pool.isNotEmpty()) return pool.removeLast()
            }
            return ByteArray(SLAB_BYTES)
        }
        return ByteArray(minSize)
    }

    fun release(buf: ByteArray) {
        if (buf.size != SLAB_BYTES) return
        synchronized(lock) {
            if (pool.size < MAX_POOLED) {
                pool.addLast(buf)
            }
        }
    }

    internal fun pooledCountForTest(): Int = synchronized(lock) { pool.size }

    internal fun clearForTest() {
        synchronized(lock) { pool.clear() }
    }
}

/**
 * Incoming response stream for `media-read` and `control-stream`.
 *
 * When [useDirectRing] is true (used by `media-read`), incoming `STREAM_DATA` slices are written
 * directly into a pooled off-heap [ByteBuffer] ring with `STREAM_PAUSE` / `STREAM_RESUME`
 * backpressure and drained via [readInto] using direct-to-direct native copies, eliminating ART
 * Large Object Space churn.
 *
 * Calling [cancel] emits `bare-rpc` `STREAM_DESTROY` immediately (avoiding `TYPE_CANCEL = 4`,
 * which `hrpc@4.3.2`'s nested `bare-rpc@1.5.0` rejects with `UNKNOWN_MESSAGE`) and wakes any
 * blocked reader.
 */
class BareRpcIncomingStream internal constructor(
    val requestId: Long,
    private val sendFrame: (ByteArray) -> Unit,
    private val onFinished: (Long) -> Unit,
    private val useDirectRing: Boolean = false,
    ringCapacity: Int = DirectRingPool.DEFAULT_CAPACITY,
    private val pauseHighWater: Int = DirectRingPool.DEFAULT_PAUSE_HIGH_WATER,
    private val resumeLowWater: Int = DirectRingPool.DEFAULT_RESUME_LOW_WATER,
) {
    private sealed interface Item {
        data class Chunk(val bytes: ByteArray) : Item
        data object End : Item
        data class Failure(val error: Throwable) : Item
    }

    private class OverflowChunk(val buf: ByteArray, var off: Int, val len: Int)

    private val channel = if (useDirectRing) null else Channel<Item>(Channel.UNLIMITED)
    private val closed = AtomicBoolean(false)

    /** The engine closed the stream without an end: bytes may be missing. Set before the last read returns `null`. */
    @Volatile
    var closedEarly = false
        private set

    // Direct-ring state (used only when useDirectRing == true).
    // Lock ordering: flowLock -> ringLock (never ringLock -> flowLock).
    private val ringLock = Any()
    private val flowLock = Any()
    private var directRing: ByteBuffer? = if (useDirectRing) DirectRingPool.acquire(ringCapacity) else null
    private var ringHead: Int = 0
    private var ringSize: Int = 0
    private var overflow: ArrayDeque<OverflowChunk>? = null
    private var overflowBytes: Int = 0
    private var remotePaused: Boolean = false
    private var lastSentPaused: Boolean = false
    private var ringEof: Boolean = false
    private var ringFailure: Throwable? = null
    private var ringCancelled: Boolean = false
    private var waiter: CompletableDeferred<Unit>? = null

    internal fun pushChunk(bytes: ByteArray) {
        if (bytes.isEmpty()) return
        if (pushChunkSlice(bytes, 0, bytes.size)) {
            syncFlowControl()
        }
    }

    /**
     * Pushes a slice of `STREAM_DATA` without allocating when [useDirectRing] is enabled.
     * Returns `true` when the caller should invoke [syncFlowControl] outside any session lock.
     */
    internal fun pushChunkSlice(src: ByteArray, offset: Int, length: Int): Boolean {
        if (length <= 0 || closed.get()) return false
        if (!useDirectRing) {
            channel?.trySend(Item.Chunk(src.copyOfRange(offset, offset + length)))
            return false
        }
        synchronized(ringLock) {
            if (ringCancelled || ringEof || ringFailure != null) return false
            val ring = directRing ?: return false
            val cap = ring.capacity()
            var srcOff = offset
            var rem = length

            // Preserve strict FIFO: only append directly to ring when overflow queue is empty.
            if (overflowBytes == 0 && ringSize < cap) {
                val writable = minOf(rem, cap - ringSize)
                writeIntoRingLocked(ring, src, srcOff, writable)
                srcOff += writable
                rem -= writable
            }
            if (rem > 0) {
                val q = overflow ?: ArrayDeque<OverflowChunk>().also { overflow = it }
                while (rem > 0) {
                    val slabLen = minOf(rem, OverflowSlabPool.SLAB_BYTES)
                    val slab = OverflowSlabPool.acquire(slabLen)
                    System.arraycopy(src, srcOff, slab, 0, slabLen)
                    q.addLast(OverflowChunk(slab, 0, slabLen))
                    overflowBytes += slabLen
                    srcOff += slabLen
                    rem -= slabLen
                }
            }

            val totalBuffered = ringSize + overflowBytes
            val shouldPause = !remotePaused && totalBuffered >= pauseHighWater
            if (shouldPause) {
                remotePaused = true
            }
            notifyWaiterLocked()
            return shouldPause
        }
    }

    internal fun syncFlowControl() {
        if (!useDirectRing) return
        synchronized(flowLock) {
            val desired = synchronized(ringLock) {
                if (ringCancelled || ringEof || ringFailure != null) return
                remotePaused
            }
            if (desired == lastSentPaused) return
            lastSentPaused = desired
            val frame = if (desired) {
                BareRpcWire.encodeStreamPause(requestId)
            } else {
                BareRpcWire.encodeStreamResume(requestId)
            }
            runCatching { sendFrame(frame) }
        }
    }

    internal fun pushEnd(early: Boolean = false) {
        if (closed.compareAndSet(false, true)) {
            closedEarly = early
            if (useDirectRing) {
                synchronized(ringLock) {
                    ringEof = true
                    if (ringSize == 0 && overflowBytes == 0) {
                        releaseBuffersLocked()
                    }
                    notifyWaiterLocked()
                }
            } else {
                channel?.trySend(Item.End)
                channel?.close()
            }
            onFinished(requestId)
        }
    }

    internal fun pushError(error: Throwable) {
        if (closed.compareAndSet(false, true)) {
            if (useDirectRing) {
                synchronized(ringLock) {
                    if (ringFailure == null) ringFailure = error
                    if (ringSize == 0 && overflowBytes == 0) {
                        releaseBuffersLocked()
                    }
                    notifyWaiterLocked()
                }
            } else {
                channel?.trySend(Item.Failure(error))
                channel?.close()
            }
            onFinished(requestId)
        }
    }

    sealed interface PollResult {
        data object Empty : PollResult
        data object End : PollResult
        data class Chunk(val bytes: ByteArray) : PollResult
    }

    /**
     * Drains available bytes directly into [dest] (up to [maxBytes]) using direct-to-direct
     * copies when backed by the off-heap ring. Suspends only if zero bytes are currently buffered,
     * then immediately returns all contiguous buffered bytes up to [maxBytes] (or `0` on clean EOF).
     * Throws on remote error or cancellation.
     */
    suspend fun readInto(dest: ByteBuffer, maxBytes: Int = dest.remaining()): Int {
        val want = minOf(maxBytes, dest.remaining())
        if (want <= 0) return 0
        if (!useDirectRing) {
            val chunk = next() ?: return 0
            val take = minOf(chunk.size, want)
            dest.put(chunk, 0, take)
            return take
        }

        while (true) {
            var copied = 0
            var needsResume = false
            var waitSignal: CompletableDeferred<Unit>? = null

            synchronized(ringLock) {
                if (ringSize > 0 || overflowBytes > 0) {
                    val ring = directRing
                    if (ring != null && ringSize > 0) {
                        val take = minOf(want, ringSize)
                        readFromRingLocked(ring, dest, take)
                        copied += take
                    }
                    if (overflowBytes > 0) {
                        val q = overflow
                        while (copied < want && q != null && q.isNotEmpty()) {
                            val head = q.first()
                            val avail = head.len - head.off
                            val take = minOf(avail, want - copied)
                            dest.put(head.buf, head.off, take)
                            head.off += take
                            overflowBytes -= take
                            copied += take
                            if (head.off >= head.len) {
                                q.removeFirst()
                                OverflowSlabPool.release(head.buf)
                            }
                        }
                        if (ring != null && overflowBytes > 0) {
                            refillRingFromOverflowLocked(ring)
                        }
                    }

                    val totalBuffered = ringSize + overflowBytes
                    if (remotePaused && !ringCancelled && !ringEof && ringFailure == null && totalBuffered <= resumeLowWater) {
                        remotePaused = false
                        needsResume = true
                    }
                    if ((ringEof || ringFailure != null) && totalBuffered == 0) {
                        releaseBuffersLocked()
                    }
                } else {
                    val err = ringFailure
                    if (err != null) {
                        releaseBuffersLocked()
                        throw err
                    }
                    if (ringCancelled) {
                        releaseBuffersLocked()
                        throw BareRpcRemoteException("Cancelled", "CANCELLED")
                    }
                    if (ringEof) {
                        releaseBuffersLocked()
                        return 0
                    }
                    val existing = waiter
                    if (existing != null && !existing.isCompleted) {
                        waitSignal = existing
                    } else {
                        val fresh = CompletableDeferred<Unit>()
                        waiter = fresh
                        waitSignal = fresh
                    }
                }
            }

            if (copied > 0) {
                if (needsResume) syncFlowControl()
                return copied
            }

            val w = waitSignal ?: continue
            try {
                w.await()
            } finally {
                synchronized(ringLock) {
                    if (waiter === w && w.isCompleted) {
                        waiter = null
                    }
                }
            }
        }
    }

    /** Returns the next chunk, or `null` on clean EOF. Throws on remote error or cancellation. */
    suspend fun next(): ByteArray? {
        if (useDirectRing) {
            val tmp = ByteBuffer.allocate(OverflowSlabPool.SLAB_BYTES)
            val n = readInto(tmp, tmp.capacity())
            if (n <= 0) return null
            return tmp.array().copyOf(n)
        }
        val item = channel?.receiveCatching()?.getOrNull() ?: return null
        return when (item) {
            is Item.Chunk -> item.bytes
            Item.End -> null
            is Item.Failure -> throw item.error
        }
    }

    /** Non-blocking poll for already-buffered chunks so callers can coalesce without stalling. */
    fun tryNext(): PollResult {
        if (useDirectRing) {
            var resumeNow = false
            val result: PollResult = synchronized(ringLock) {
                if (ringSize > 0 || overflowBytes > 0) {
                    val take = minOf(ringSize + overflowBytes, OverflowSlabPool.SLAB_BYTES)
                    val out = ByteArray(take)
                    val wrap = ByteBuffer.wrap(out)
                    val ring = directRing
                    var copied = 0
                    if (ring != null && ringSize > 0) {
                        val fromRing = minOf(take, ringSize)
                        readFromRingLocked(ring, wrap, fromRing)
                        copied += fromRing
                    }
                    if (copied < take && overflowBytes > 0) {
                        val q = overflow
                        while (copied < take && q != null && q.isNotEmpty()) {
                            val head = q.first()
                            val avail = head.len - head.off
                            val n = minOf(avail, take - copied)
                            wrap.put(head.buf, head.off, n)
                            head.off += n
                            overflowBytes -= n
                            copied += n
                            if (head.off >= head.len) {
                                q.removeFirst()
                                OverflowSlabPool.release(head.buf)
                            }
                        }
                        if (ring != null && overflowBytes > 0) {
                            refillRingFromOverflowLocked(ring)
                        }
                    }
                    val totalBuffered = ringSize + overflowBytes
                    if (remotePaused && !ringCancelled && !ringEof && ringFailure == null && totalBuffered <= resumeLowWater) {
                        remotePaused = false
                        resumeNow = true
                    }
                    if ((ringEof || ringFailure != null) && totalBuffered == 0) {
                        releaseBuffersLocked()
                    }
                    PollResult.Chunk(out)
                } else {
                    ringFailure?.let {
                        releaseBuffersLocked()
                        throw it
                    }
                    if (ringCancelled) {
                        releaseBuffersLocked()
                        throw BareRpcRemoteException("Cancelled", "CANCELLED")
                    }
                    if (ringEof) {
                        releaseBuffersLocked()
                        PollResult.End
                    } else {
                        PollResult.Empty
                    }
                }
            }
            if (resumeNow) syncFlowControl()
            return result
        }
        val ch = channel ?: return PollResult.End
        val res = ch.tryReceive()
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
        val firstCancel = closed.compareAndSet(false, true)
        if (useDirectRing) {
            synchronized(ringLock) {
                ringCancelled = true
                releaseBuffersLocked()
                notifyWaiterLocked()
            }
        }
        if (firstCancel) {
            onFinished(requestId)
            channel?.trySend(Item.Failure(BareRpcRemoteException(reason, "CANCELLED")))
            channel?.close()
            runCatching {
                sendFrame(BareRpcWire.encodeStreamDestroy(requestId, reason))
            }
        }
    }

    private fun writeIntoRingLocked(ring: ByteBuffer, src: ByteArray, srcOff: Int, len: Int) {
        val cap = ring.capacity()
        val tail = (ringHead + ringSize) % cap
        val first = minOf(len, cap - tail)
        ring.limit(cap)
        ring.position(tail)
        ring.put(src, srcOff, first)
        if (len > first) {
            ring.position(0)
            ring.put(src, srcOff + first, len - first)
        }
        ringSize += len
    }

    private fun readFromRingLocked(ring: ByteBuffer, dest: ByteBuffer, len: Int) {
        val cap = ring.capacity()
        val first = minOf(len, cap - ringHead)
        try {
            ring.limit(ringHead + first)
            ring.position(ringHead)
            dest.put(ring)
            if (len > first) {
                val second = len - first
                ring.limit(second)
                ring.position(0)
                dest.put(ring)
            }
        } finally {
            ring.limit(cap)
        }
        ringSize -= len
        ringHead = if (ringSize == 0) 0 else (ringHead + len) % cap
    }

    private fun refillRingFromOverflowLocked(ring: ByteBuffer) {
        val q = overflow ?: return
        val cap = ring.capacity()
        while (ringSize < cap && q.isNotEmpty()) {
            val head = q.first()
            val avail = head.len - head.off
            val writable = minOf(avail, cap - ringSize)
            writeIntoRingLocked(ring, head.buf, head.off, writable)
            head.off += writable
            overflowBytes -= writable
            if (head.off >= head.len) {
                q.removeFirst()
                OverflowSlabPool.release(head.buf)
            }
        }
    }

    private fun releaseBuffersLocked() {
        val ring = directRing
        if (ring != null) {
            directRing = null
            DirectRingPool.release(ring)
        }
        ringHead = 0
        ringSize = 0
        val q = overflow
        if (q != null) {
            while (q.isNotEmpty()) {
                OverflowSlabPool.release(q.removeFirst().buf)
            }
            overflow = null
        }
        overflowBytes = 0
    }

    private fun notifyWaiterLocked() {
        val w = waiter
        if (w != null) {
            waiter = null
            w.complete(Unit)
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

    fun requestStream(command: Long, payload: ByteArray): BareRpcIncomingStream =
        openStream(command, payload, useDirectRing = false)

    /**
     * Opens a high-throughput binary response stream backed by a pooled off-heap
     * [DirectRingPool] ring buffer and `STREAM_PAUSE` / `STREAM_RESUME` backpressure.
     */
    fun requestMediaStream(
        command: Long,
        payload: ByteArray,
        ringCapacity: Int = DirectRingPool.DEFAULT_CAPACITY,
        pauseHighWater: Int = DirectRingPool.DEFAULT_PAUSE_HIGH_WATER,
        resumeLowWater: Int = DirectRingPool.DEFAULT_RESUME_LOW_WATER,
    ): BareRpcIncomingStream =
        openStream(
            command = command,
            payload = payload,
            useDirectRing = true,
            ringCapacity = ringCapacity,
            pauseHighWater = pauseHighWater,
            resumeLowWater = resumeLowWater,
        )

    private fun openStream(
        command: Long,
        payload: ByteArray,
        useDirectRing: Boolean,
        ringCapacity: Int = DirectRingPool.DEFAULT_CAPACITY,
        pauseHighWater: Int = DirectRingPool.DEFAULT_PAUSE_HIGH_WATER,
        resumeLowWater: Int = DirectRingPool.DEFAULT_RESUME_LOW_WATER,
    ): BareRpcIncomingStream {
        ensureOpen()
        val id = nextRequestId()
        val stream = BareRpcIncomingStream(
            requestId = id,
            sendFrame = sendFrame,
            onFinished = { pendingStreams.remove(it) },
            useDirectRing = useDirectRing,
            ringCapacity = ringCapacity,
            pauseHighWater = pauseHighWater,
            resumeLowWater = resumeLowWater,
        )
        pendingStreams[id] = stream
        if (closed.get()) {
            pendingStreams.remove(id)
            stream.cancel(failureMessage ?: "RPC session closed")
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
        if (chunk.isNotEmpty()) feed(chunk, 0, chunk.size)
    }

    /**
     * Feeds a raw byte slice directly from the IPC reader. Pure `STREAM_DATA` frames are decoded
     * in place and copied directly into the target stream's off-heap ring with zero heap
     * `ByteArray` allocations.
     */
    fun feed(chunk: ByteArray, offset: Int, length: Int) {
        if (length <= 0 || closed.get()) return
        var controlBodies: MutableList<ByteArray>? = null
        var flowSyncFirst: BareRpcIncomingStream? = null
        var flowSyncMore: MutableList<BareRpcIncomingStream>? = null
        var fatalError: String? = null

        fun markFlowSync(stream: BareRpcIncomingStream) {
            if (flowSyncFirst == null) {
                flowSyncFirst = stream
            } else if (flowSyncFirst !== stream) {
                val list = flowSyncMore ?: mutableListOf<BareRpcIncomingStream>().also { flowSyncMore = it }
                if (!list.contains(stream)) list += stream
            }
        }

        fun consumeFrameLocked(src: ByteArray, bodyStart: Int, bodyLen: Int): Boolean {
            if (bodyLen <= 0) return true
            val dec = CompactDecoder(src, bodyStart, bodyStart + bodyLen)
            val msgType = dec.uint()
            if (msgType == BareRpcWire.TYPE_STREAM) {
                val id = dec.uint()
                val flags = dec.uint()
                val controlMask =
                    BareRpcWire.STREAM_ERROR or
                        BareRpcWire.STREAM_DESTROY or
                        BareRpcWire.STREAM_END or
                        BareRpcWire.STREAM_CLOSE
                if ((flags and BareRpcWire.STREAM_DATA) != 0L && (flags and controlMask) == 0L) {
                    val span = dec.bufferSpan()
                    val dataStart = (span ushr 32).toInt()
                    val dataLen = (span and 0xffff_ffffL).toInt()
                    val stream = pendingStreams[id]
                    if (stream != null && dataLen > 0) {
                        if (stream.pushChunkSlice(src, dataStart, dataLen)) {
                            markFlowSync(stream)
                        }
                    }
                    return true
                }
            }
            val body = ByteArray(bodyLen)
            System.arraycopy(src, bodyStart, body, 0, bodyLen)
            val list = controlBodies ?: mutableListOf<ByteArray>().also { controlBodies = it }
            list += body
            return true
        }

        synchronized(feedLock) {
            try {
                if (readPos == writePos) {
                    // Zero-copy fast path: staging buffer is empty, parse complete frames in place.
                    var cur = offset
                    val limit = offset + length
                    while (limit - cur >= 4) {
                        val bodyLen =
                            (chunk[cur].toInt() and 0xff) or
                                ((chunk[cur + 1].toInt() and 0xff) shl 8) or
                                ((chunk[cur + 2].toInt() and 0xff) shl 16) or
                                ((chunk[cur + 3].toInt() and 0xff) shl 24)
                        val total = 4 + bodyLen
                        if (bodyLen < 0 || total > BareRpcWire.MAX_FRAME_SIZE) {
                            fatalError = "Invalid bare-rpc frame size: $bodyLen"
                            break
                        }
                        if (limit - cur < total) break
                        consumeFrameLocked(chunk, cur + 4, bodyLen)
                        cur += total
                    }
                    if (fatalError == null && cur < limit) {
                        appendLocked(chunk, cur, limit - cur)
                    }
                } else {
                    appendLocked(chunk, offset, length)
                    while (writePos - readPos >= 4) {
                        val bodyLen =
                            (buf[readPos].toInt() and 0xff) or
                                ((buf[readPos + 1].toInt() and 0xff) shl 8) or
                                ((buf[readPos + 2].toInt() and 0xff) shl 16) or
                                ((buf[readPos + 3].toInt() and 0xff) shl 24)
                        val total = 4 + bodyLen
                        if (bodyLen < 0 || total > BareRpcWire.MAX_FRAME_SIZE) {
                            fatalError = "Invalid bare-rpc frame size: $bodyLen"
                            break
                        }
                        if (writePos - readPos < total) break
                        consumeFrameLocked(buf, readPos + 4, bodyLen)
                        readPos += total
                    }
                    if (readPos == writePos) {
                        readPos = 0
                        writePos = 0
                        if (buf.size > SHRINK_THRESHOLD) buf = ByteArray(STEADY_CAPACITY)
                    } else if (readPos > buf.size / 2) {
                        val unread = writePos - readPos
                        System.arraycopy(buf, readPos, buf, 0, unread)
                        readPos = 0
                        writePos = unread
                    }
                }
            } catch (e: Exception) {
                fatalError = "Malformed bare-rpc frame: ${e.message ?: e}"
            }
        }

        fatalError?.let {
            fail(it)
            return
        }
        flowSyncFirst?.syncFlowControl()
        flowSyncMore?.forEach { it.syncFlowControl() }
        controlBodies?.forEach { dispatchBody(it) }
    }

    private fun appendLocked(data: ByteArray, offset: Int, length: Int) {
        if (length <= 0) return
        val unread = writePos - readPos
        if (buf.size - writePos < length) {
            if (readPos > 0 && buf.size - unread >= length) {
                System.arraycopy(buf, readPos, buf, 0, unread)
                readPos = 0
                writePos = unread
            } else {
                val nextCap = max(unread + length, max(buf.size * 2, 4096))
                val grown = ByteArray(nextCap)
                if (unread > 0) System.arraycopy(buf, readPos, grown, 0, unread)
                buf = grown
                readPos = 0
                writePos = unread
            }
        }
        System.arraycopy(data, offset, buf, writePos, length)
        writePos += length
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
                                pendingStreams.remove(id)?.pushEnd(early = (streamFlags and BareRpcWire.STREAM_END) == 0L)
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
                            val span = dec.bufferSpan()
                            val dataStart = (span ushr 32).toInt()
                            val dataLen = (span and 0xffff_ffffL).toInt()
                            if (dataLen > 0 && stream.pushChunkSlice(body, dataStart, dataLen)) {
                                stream.syncFlowControl()
                            }
                        }
                        if ((flags and (BareRpcWire.STREAM_END or BareRpcWire.STREAM_CLOSE)) != 0L) {
                            pendingStreams.remove(id)
                            stream.pushEnd(early = (flags and BareRpcWire.STREAM_END) == 0L)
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

    private companion object {
        const val SHRINK_THRESHOLD = 256 * 1024
        const val STEADY_CAPACITY = 64 * 1024
    }
}
