package com.peartube.shared

import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import org.json.JSONObject
import org.json.JSONTokener
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

class WorkerException(message: String) : Exception(plainEngineMessage(message))

/** The engine answers with an internal text while its node still opens. People read this instead. */
internal fun plainEngineMessage(message: String): String =
    if (message.contains("peer state not started", ignoreCase = true)) {
        "PearTube is still starting. Wait a moment and try again."
    } else {
        message
    }

/** The engine is gone: the transport has nothing to send to. */
class EngineClosedException(cause: Throwable? = null) : Exception(cause)

/**
 * Byte or line channel to the P2P engine, whichever engine it is.
 * Binary transports (`IpcTransport` and `NativeTransport` ABI v2) set [supportsBinaryRpc] = true
 * and transfer multiplexed `bare-rpc` / HRPC frames via [sendBytes] and [readBytes].
 */
interface EngineTransport {
    val supportsBinaryRpc: Boolean get() = false

    /**
     * Whether the engine answers `artGet` for the title kinds `poster`, `backdrop` and `logo`. The JS engine does.
     * The Rust engine answers only `p2p`, `discover-thumb` and `provider-thumb`.
     */
    val supportsTitleArt: Boolean get() = false

    /** Sends one newline-terminated line (legacy NDJSON / unit-test fakes). */
    suspend fun send(line: ByteArray) {}

    /** Reads newline-delimited lines until the engine stops (legacy NDJSON / unit-test fakes). */
    suspend fun read(onLine: (String) -> Unit) {}

    /** Sends one raw binary chunk (HRPC / `bare-rpc`). */
    suspend fun sendBytes(data: ByteArray) {
        send(data)
    }

    /** Reads raw binary chunks until the engine stops (HRPC / `bare-rpc`). */
    suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
        read { line -> onBytes((line + "\n").toByteArray(Charsets.UTF_8)) }
    }

    /**
     * Zero-allocation slice reader for binary transports. Slices passed to [onSlice] are valid
     * only for the duration of the callback.
     */
    suspend fun readBytesSlices(onSlice: (ByteArray, Int, Int) -> Unit) {
        readBytes { bytes ->
            if (bytes.isNotEmpty()) onSlice(bytes, 0, bytes.size)
        }
    }

    /** Drops the engine's peers in the background; its storage stays open. */
    fun suspend() {}

    fun resume() {}
}

/**
 * The app's side of the engine contract. Speaks multiplexed HRPC over `bare-rpc` on
 * binary transports (`IpcTransport` and `NativeTransport` ABI v2), with automatic
 * NDJSON fallback for ABI v1 native libraries and pure-JVM test fakes.
 */
class EngineBridge(
    private val transport: EngineTransport,
    private val onEvent: (event: String, msg: JSONObject) -> Unit,
    private val onFatal: ((message: String) -> Unit)? = null,
    private val stoppedMessage: String = "The P2P engine stopped",
) {
    private val binaryMode = transport.supportsBinaryRpc
    private val pending = ConcurrentHashMap<Long, CompletableDeferred<Any?>>()
    private val nextId = AtomicLong(1)
    private val lock = Any()
    private var failure: String? = null
    private val awake = MutableStateFlow(true)

    private val writerScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    /** Media opens go on here when their caller leaves. [fail] ends them through [rpc]. */
    private val openScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val outboundFrames = Channel<ByteArray>(Channel.UNLIMITED)
    private val rpc: BareRpcSession? = if (binaryMode) {
        BareRpcSession(
            sendFrame = { frame ->
                if (!outboundFrames.trySend(frame).isSuccess) {
                    fail(stoppedMessage)
                }
            },
            onEvent = ::dispatchRpcEvent,
        )
    } else {
        null
    }

    val isBinaryRpc: Boolean get() = binaryMode

    val supportsTitleArt: Boolean get() = transport.supportsTitleArt

    init {
        if (binaryMode) {
            writerScope.launch {
                try {
                    for (frame in outboundFrames) {
                        transport.sendBytes(frame)
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: EngineClosedException) {
                    fail(failure ?: stoppedMessage)
                } catch (e: Exception) {
                    fail(e.message ?: stoppedMessage)
                }
            }
        }
    }

    suspend fun call(method: String, params: JSONObject = JSONObject()): Any? {
        if (binaryMode) {
            val raw = controlCallRaw(method, params)
            val trimmed = raw.trim()
            if (trimmed.isEmpty() || trimmed == "null") return null
            val parsed = JSONTokener(trimmed).nextValue()
            return if (parsed === JSONObject.NULL) null else parsed
        }
        val id = nextId.getAndIncrement()
        val reply = CompletableDeferred<Any?>()
        val line = JSONObject().put("id", id).put("method", method).put("params", params).toString() + "\n"
        synchronized(lock) {
            failure?.let { throw WorkerException(it) }
            pending[id] = reply
        }
        try {
            try {
                transport.send(line.toByteArray())
            } catch (e: EngineClosedException) {
                throw WorkerException(failure ?: stoppedMessage)
            }
            return reply.await()
        } finally {
            pending.remove(id)
        }
    }

    suspend fun controlCallRaw(method: String, params: JSONObject = JSONObject()): String {
        val session = rpc ?: throw WorkerException("HRPC transport unavailable")
        synchronized(lock) { failure?.let { throw WorkerException(it) } }
        return try {
            val replyBytes = session.request(
                PearTubeIpcCommands.CONTROL_CALL,
                ControlReq(method, params.toString()).encode(),
            )
            ControlRes.decode(replyBytes).resultJson
        } catch (e: BareRpcRemoteException) {
            throw WorkerException(e.message)
        }
    }

    fun controlStream(method: String, params: JSONObject = JSONObject()): BareRpcIncomingStream {
        val session = rpc ?: throw WorkerException("HRPC transport unavailable")
        synchronized(lock) { failure?.let { throw WorkerException(it) } }
        return session.requestStream(
            PearTubeIpcCommands.CONTROL_STREAM,
            ControlReq(method, params.toString()).encode(),
        )
    }

    /** The caller owns the handle that this returns. When the caller leaves first, the late handle is closed here. */
    suspend fun mediaOpen(req: MediaOpenReq): MediaOpenRes {
        val session = rpc ?: throw WorkerException("HRPC transport unavailable")
        synchronized(lock) { failure?.let { throw WorkerException(it) } }
        val open = openScope.async {
            MediaOpenRes.decode(session.request(PearTubeIpcCommands.MEDIA_OPEN, req.encode()))
        }
        return try {
            open.await()
        } catch (e: BareRpcRemoteException) {
            throw WorkerException(e.message)
        } catch (e: CancellationException) {
            openScope.launch { runCatching { mediaClose(open.await().handle) } }
            throw e
        }
    }

    fun mediaRead(handle: Long, offset: Long, length: Long): BareRpcIncomingStream {
        val session = rpc ?: throw WorkerException("HRPC transport unavailable")
        synchronized(lock) { failure?.let { throw WorkerException(it) } }
        return session.requestMediaStream(
            PearTubeIpcCommands.MEDIA_READ,
            MediaReadReq(handle, offset, length).encode(),
        )
    }

    suspend fun mediaClose(handle: Long): Boolean {
        val session = rpc ?: return false
        if (synchronized(lock) { failure != null }) return false
        return try {
            val replyBytes = session.request(PearTubeIpcCommands.MEDIA_CLOSE, MediaCloseReq(handle).encode())
            OkRes.decode(replyBytes).ok
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            false
        }
    }

    suspend fun artGet(req: ArtGetReq): ArtGetRes {
        val session = rpc ?: throw WorkerException("HRPC transport unavailable")
        synchronized(lock) { failure?.let { throw WorkerException(it) } }
        return try {
            val replyBytes = session.request(PearTubeIpcCommands.ART_GET, req.encode())
            ArtGetRes.decode(replyBytes)
        } catch (e: BareRpcRemoteException) {
            throw WorkerException(e.message)
        }
    }

    fun sendHostEvent(name: String, payload: JSONObject = JSONObject()) {
        val session = rpc ?: return
        if (synchronized(lock) { failure != null }) return
        session.event(PearTubeIpcCommands.HOST_EVENT, EventMsg(name, payload.toString()).encode())
    }

    /** Runs until the engine stops, then fails every pending call. */
    suspend fun read() {
        if (binaryMode) ActiveEngineBridge.set(this)
        try {
            if (binaryMode) {
                transport.readBytesSlices { chunk, offset, length -> rpc?.feed(chunk, offset, length) }
            } else {
                transport.read(::dispatchLine)
            }
        } catch (e: CancellationException) {
            if (binaryMode) ActiveEngineBridge.clearIf(this)
            throw e
        } catch (e: Throwable) {
            fail(e.message ?: stoppedMessage)
            return
        }
        fail(stoppedMessage)
    }

    fun suspend() {
        awake.value = false
        transport.suspend()
    }

    fun resume() {
        transport.resume()
        awake.value = true
    }

    /** Returns at once unless [suspend] was the last call; then waits for [resume], or for the engine's end. */
    internal suspend fun awaitResumed() {
        awake.first { it }
    }

    fun fail(message: String) {
        synchronized(lock) {
            if (failure != null) return
            failure = message
        }
        if (binaryMode) {
            ActiveEngineBridge.clearIf(this)
            outboundFrames.close()
            writerScope.cancel()
            rpc?.fail(message)
        }
        pending.values.forEach { it.completeExceptionally(WorkerException(message)) }
        pending.clear()
        awake.value = true
        onFatal?.invoke(message)
    }

    private fun dispatchRpcEvent(command: Long, data: ByteArray) {
        if (command != PearTubeIpcCommands.WORKER_EVENT) return
        val ev = runCatching { EventMsg.decode(data) }.getOrNull() ?: return
        if (ev.name.isEmpty()) return
        val msg = runCatching {
            if (ev.payloadJson.isBlank()) JSONObject() else JSONObject(ev.payloadJson)
        }.getOrDefault(JSONObject())
        msg.put("event", ev.name)
        try {
            onEvent(ev.name, msg)
        } catch (e: Exception) {
            runCatching { Log.e("PearTube", "the ${ev.name} handler failed", e) }
        }
    }

    /** Runs on the engine's output thread: never let an exception escape into the engine. */
    private fun dispatchLine(line: String) {
        val msg = runCatching { JSONObject(line) }.getOrNull() ?: return
        if (msg.has("id")) {
            val reply = pending.remove(msg.getLong("id")) ?: return
            if (msg.has("error")) reply.completeExceptionally(WorkerException(msg.optString("error")))
            else reply.complete(msg.opt("result"))
            return
        }
        val event = msg.optString("event")
        if (event.isNotEmpty()) {
            try {
                onEvent(event, msg)
            } catch (e: Exception) {
                runCatching { Log.e("PearTube", "the $event handler failed", e) }
            }
        }
    }
}
