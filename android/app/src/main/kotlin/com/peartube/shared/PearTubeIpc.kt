package com.peartube.shared

import android.util.Log
import com.peartube.app.player.ByteSourceCallback
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Command IDs matching `spec/ipc-hrpc/hrpc.json` and `spec/ipc-fixtures.json`.
 */
object PearTubeIpcCommands {
    const val MEDIA_OPEN = 0L
    const val MEDIA_READ = 1L
    const val MEDIA_CLOSE = 2L
    const val ART_GET = 3L
    const val CONTROL_CALL = 4L
    const val CONTROL_STREAM = 5L
    const val WORKER_EVENT = 6L
    const val HOST_EVENT = 7L
}

data class MediaOpenReq(
    val kind: String,
    val key: String,
    val blobs: String = "",
    val blobSpec: ByteArray = ByteArray(0),
    val purpose: String = "play",
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(64 + key.length + blobs.length + blobSpec.size)
        enc.utf8(kind)
        enc.utf8(key)
        enc.utf8(blobs)
        enc.buffer(blobSpec)
        enc.utf8(purpose)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): MediaOpenReq {
            val dec = CompactDecoder(bytes)
            return MediaOpenReq(
                kind = dec.utf8(),
                key = dec.utf8(),
                blobs = dec.utf8(),
                blobSpec = dec.buffer(),
                purpose = dec.utf8(),
            )
        }
    }
}

data class MediaOpenRes(
    val handle: Long,
    val size: Long,
    val seekable: Boolean,
    val mime: String,
    val ext: String,
    val suggestedFilename: String,
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(64 + mime.length + ext.length + suggestedFilename.length)
        enc.uint(if (seekable) 1L else 0L)
        enc.uint(handle)
        enc.int(size)
        enc.utf8(mime)
        enc.utf8(ext)
        enc.utf8(suggestedFilename)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): MediaOpenRes {
            val dec = CompactDecoder(bytes)
            val flags = dec.uint()
            val handle = dec.uint()
            val size = dec.int()
            val mime = dec.utf8()
            val ext = dec.utf8()
            val suggestedFilename = dec.utf8()
            return MediaOpenRes(
                handle = handle,
                size = size,
                seekable = (flags and 1L) != 0L,
                mime = mime,
                ext = ext,
                suggestedFilename = suggestedFilename,
            )
        }
    }
}

data class MediaReadReq(
    val handle: Long,
    val offset: Long,
    val length: Long,
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(32)
        enc.uint(handle)
        enc.uint(offset)
        enc.uint(length)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): MediaReadReq {
            val dec = CompactDecoder(bytes)
            return MediaReadReq(handle = dec.uint(), offset = dec.uint(), length = dec.uint())
        }
    }
}

data class MediaCloseReq(val handle: Long) {
    fun encode(): ByteArray = CompactEncoder(16).apply { uint(handle) }.toByteArray()

    companion object {
        fun decode(bytes: ByteArray): MediaCloseReq = MediaCloseReq(CompactDecoder(bytes).uint())
    }
}

data class OkRes(val ok: Boolean) {
    fun encode(): ByteArray = CompactEncoder(8).apply { uint(if (ok) 1L else 0L) }.toByteArray()

    companion object {
        fun decode(bytes: ByteArray): OkRes = OkRes((CompactDecoder(bytes).uint() and 1L) != 0L)
    }
}

data class ArtGetReq(
    val kind: String,
    val id: String,
    val provider: String = "",
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(32 + kind.length + id.length + provider.length)
        enc.utf8(kind)
        enc.utf8(id)
        enc.utf8(provider)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): ArtGetReq {
            val dec = CompactDecoder(bytes)
            return ArtGetReq(kind = dec.utf8(), id = dec.utf8(), provider = dec.utf8())
        }
    }
}

data class ArtGetRes(
    val found: Boolean,
    val mime: String,
    val etag: String,
    val bytes: ByteArray,
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(32 + mime.length + etag.length + bytes.size)
        enc.uint(if (found) 1L else 0L)
        enc.utf8(mime)
        enc.utf8(etag)
        enc.buffer(bytes)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): ArtGetRes {
            val dec = CompactDecoder(bytes)
            val flags = dec.uint()
            return ArtGetRes(
                found = (flags and 1L) != 0L,
                mime = dec.utf8(),
                etag = dec.utf8(),
                bytes = dec.buffer(),
            )
        }
    }
}

data class ControlReq(
    val method: String,
    val paramsJson: String = "{}",
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(16 + method.length + paramsJson.length)
        enc.utf8(method)
        enc.utf8(paramsJson)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): ControlReq {
            val dec = CompactDecoder(bytes)
            return ControlReq(method = dec.utf8(), paramsJson = dec.utf8())
        }
    }
}

data class ControlRes(val resultJson: String) {
    fun encode(): ByteArray = CompactEncoder(16 + resultJson.length).apply { utf8(resultJson) }.toByteArray()

    companion object {
        fun decode(bytes: ByteArray): ControlRes = ControlRes(CompactDecoder(bytes).utf8())
    }
}

data class EventMsg(
    val name: String,
    val payloadJson: String = "{}",
) {
    fun encode(): ByteArray {
        val enc = CompactEncoder(16 + name.length + payloadJson.length)
        enc.utf8(name)
        enc.utf8(payloadJson)
        return enc.toByteArray()
    }

    companion object {
        fun decode(bytes: ByteArray): EventMsg {
            val dec = CompactDecoder(bytes)
            return EventMsg(name = dec.utf8(), payloadJson = dec.utf8())
        }
    }
}

/**
 * Process-wide registry exposing the active [EngineBridge] for direct HRPC media
 * streaming (`IpcByteSource`), artwork fetches (`artGet`), and `LoopbackApi` control calls.
 */
object ActiveEngineBridge {
    private val ref = AtomicReference<EngineBridge?>(null)
    private val apiReadyRef = AtomicBoolean(false)
    private val _epoch = MutableStateFlow(0L)

    /**
     * Monotonic signal incremented whenever a bridge attaches/detaches or the peer API
     * transitions ready, so UI loaders retry cold-start IPC artwork only when the peer can serve it.
     */
    val epoch: StateFlow<Long> = _epoch.asStateFlow()

    fun set(bridge: EngineBridge) {
        ref.set(bridge)
        _epoch.value = _epoch.value + 1L
    }

    fun clearIf(bridge: EngineBridge) {
        if (ref.compareAndSet(bridge, null)) {
            apiReadyRef.set(false)
            _epoch.value = _epoch.value + 1L
        }
    }

    fun setApiReady(ready: Boolean) {
        if (apiReadyRef.getAndSet(ready) != ready) {
            _epoch.value = _epoch.value + 1L
        }
    }

    fun isApiReady(): Boolean = apiReadyRef.get()

    /** True only once a binary HRPC bridge is attached AND the peer API has reported ready. */
    fun isBinaryApiReady(): Boolean = ref.get()?.isBinaryRpc == true && apiReadyRef.get()

    fun current(): EngineBridge? = ref.get()
}

/** Classifies whether an entry should open directly over HRPC `ByteSource` instead of HTTP. */
fun isP2PMediaTarget(
    key: String,
    streamUrl: String,
    locked: Boolean = false,
    sourceKind: String = "",
): Boolean {
    if (locked) return false
    val cleanKey = key.trim()
    if (cleanKey.isEmpty()) return false
    if (sourceKind.equals("external", ignoreCase = true) || sourceKind.equals("discover", ignoreCase = true)) {
        return false
    }
    if (cleanKey.startsWith("ext:") || cleanKey.startsWith("disc:") || cleanKey.startsWith("seed-")) {
        return false
    }
    val stream = streamUrl.trim()
    if (stream.isEmpty()) return true
    if (stream.contains("/v1/external/stream/") || stream.contains("/v1/discover/stream/")) {
        return false
    }
    if (stream.startsWith("/v1/blob")) return true
    val host = runCatching { URI(stream).host?.lowercase()?.removeSurrounding("[", "]") }.getOrNull() ?: return false
    return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "peartube.ipc"
}

/**
 * Returns true when a PearTube catalog entry is playable locally — either via a non-blank HTTP
 * [streamUrl] or directly over binary HRPC (`mediaOpen`/`mediaRead`) when [binaryRpcActive] is true.
 */
fun isPlayableEntryTarget(
    key: String,
    streamUrl: String,
    locked: Boolean = false,
    sourceKind: String = "",
    binaryRpcActive: Boolean = ActiveEngineBridge.current()?.isBinaryRpc == true,
): Boolean {
    if (locked) return false
    if (streamUrl.isNotBlank()) return true
    return binaryRpcActive && isP2PMediaTarget(key, streamUrl, locked = false, sourceKind = sourceKind)
}

private val LEGACY_ART_PATH = Regex("^/v1/(poster|backdrop|logo)/(tt\\d{5,10})$")
private val ART_HASH_QUERY = Regex("(?:^|&)hash=([0-9a-f]{64})(?:&|$)")

/**
 * Parses a local `/v1/art/<hex>`, `/v1/poster|backdrop|logo/<tt>[?hash=<hex>]`, `/v1/discover/thumb/<id>`, or
 * `/v1/providers/<p>/thumb/<id>` URL into [ArtGetReq]. A title URL with a known art hash becomes the id
 * `<tt>:<hash>`, so the engine tries that hash first.
 */
fun parseIpcArtUrl(rawUrl: String): ArtGetReq? {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return null
    val query: String
    val path = if (trimmed.startsWith("/")) {
        query = trimmed.substringAfter('?', "")
        trimmed.substringBefore('?')
    } else {
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val host = uri.host?.lowercase().orEmpty().removeSurrounding("[", "]")
        if (host != "127.0.0.1" && host != "localhost" && host != "::1" && host != "peartube.ipc") {
            return null
        }
        query = uri.rawQuery.orEmpty()
        uri.rawPath ?: return null
    }
    if (path.startsWith("/v1/art/")) {
        val id = decodeUrlPart(path.removePrefix("/v1/art/"))
        return if (id.isNotEmpty()) ArtGetReq("p2p", id, "") else null
    }
    LEGACY_ART_PATH.matchEntire(path)?.let { m ->
        val hash = ART_HASH_QUERY.find(query)?.groupValues?.get(1)
        val tt = m.groupValues[2]
        return ArtGetReq(m.groupValues[1], if (hash != null) "$tt:$hash" else tt, "")
    }
    if (path.startsWith("/v1/discover/thumb/")) {
        val id = decodeUrlPart(path.removePrefix("/v1/discover/thumb/"))
        return if (id.isNotEmpty()) ArtGetReq("discover-thumb", id, "") else null
    }
    if (path.startsWith("/v1/providers/")) {
        val rest = path.removePrefix("/v1/providers/")
        val idx = rest.indexOf("/thumb/")
        if (idx > 0) {
            val prov = decodeUrlPart(rest.substring(0, idx))
            val id = decodeUrlPart(rest.substring(idx + "/thumb/".length))
            if (prov.isNotEmpty() && id.isNotEmpty()) {
                return ArtGetReq("provider-thumb", id, prov)
            }
        }
    }
    return null
}

/**
 * The [ArtGetReq] to send for [req]. An engine without title art ([EngineBridge.supportsTitleArt]) gets the P2P
 * request for the title's known hash, so art that the engine holds still loads.
 */
fun engineArtReq(req: ArtGetReq, supportsTitleArt: Boolean): ArtGetReq {
    if (supportsTitleArt || (req.kind != "poster" && req.kind != "backdrop" && req.kind != "logo")) return req
    val hash = req.id.substringAfter(':', "")
    return if (hash.isNotEmpty()) ArtGetReq("p2p", hash, "") else req
}

/**
 * Zero-copy `DirectByteBuffer` [ByteSourceCallback] backed by [EngineBridge] HRPC
 * `mediaOpen` / `mediaRead` / `mediaClose`.
 *
 * `readAt` runs synchronously on `peartube-media`'s background read-ahead thread,
 * streams 60 KiB chunks directly into the Rust-owned `DirectByteBuffer`, and aborts
 * immediately with `bare-rpc` `CANCEL = 4` + `STREAM_DESTROY` when [cancel] runs.
 *
 * The native player learns only that a read failed; [failure] keeps the reason for the screen.
 *
 * Two failures are not the film's: a read that the engine's suspend stopped waits for the resume, and a
 * handle that the engine no longer knows is opened again, a few times at most, at the same offset.
 */
class IpcByteSource(
    private val bridge: EngineBridge,
    private val entryKey: String,
    private val purpose: String = "play",
) : ByteSourceCallback {
    /**
     * Why the last read failed; [reason] is the engine's own text, blank when it did not answer in time.
     * [sinceNanos] is when the first read of this run of failures began.
     */
    data class Failure(val timedOut: Boolean, val reason: String, val sinceNanos: Long) {
        fun waitedMs(): Long = (System.nanoTime() - sinceNanos) / 1_000_000L
    }

    /** Null until a read fails, and again after a later read succeeds. */
    @Volatile var failure: Failure? = null
        private set

    private fun failed(startedNanos: Long, timedOut: Boolean, reason: String = "") {
        failure = Failure(timedOut, reason, failure?.sinceNanos ?: startedNanos)
    }
    private val lock = Any()
    private val cancelled = AtomicBoolean(false)
    private val released = AtomicBoolean(false)
    @Volatile private var handle: Long? = null
    @Volatile private var mediaSize: Long = -1L
    @Volatile private var activeStream: BareRpcIncomingStream? = null
    @Volatile private var activeJob: Job? = null
    private var streamPos: Long = -1L

    /** Where new handles kept getting lost, and when. Reads there fail at once until the viewer moves, or [GIVE_UP_NANOS]. */
    private var givenUpAt: Long = -1L
    private var givenUpNanos: Long = 0L

    private fun resetStreamLocked() {
        activeStream?.cancel()
        activeStream = null
        streamPos = -1L
    }

    private fun ensureHandle(): Long? {
        if (cancelled.get()) return null
        handle?.let { return it }
        // Without the lock: cancel() takes it, and must not wait for the engine.
        var answer: MediaOpenRes? = null
        try {
            runBlocking {
                activeJob = coroutineContext[Job]
                if (!cancelled.get()) {
                    withTimeout(MEDIA_OPEN_TIMEOUT_MS) {
                        answer = bridge.mediaOpen(MediaOpenReq(kind = "p2p", key = entryKey, purpose = purpose))
                    }
                }
            }
        } catch (e: CancellationException) {
            // The limit or a cancel can still hit after the answer: the handle is this source's then.
            if (answer == null) throw e
        } finally {
            activeJob = null
        }
        val opened = answer ?: return null
        synchronized(lock) {
            if (!cancelled.get() && !released.get()) {
                mediaSize = opened.size
                handle = opened.handle
                return opened.handle
            }
        }
        closeScope.launch { runCatching { bridge.mediaClose(opened.handle) } }
        return null
    }

    override fun readAt(offset: Long, dest: ByteBuffer, len: Int): Int {
        if (len <= 0) return 0
        if (cancelled.get()) return -2
        if (offset == givenUpAt && System.nanoTime() - givenUpNanos < GIVE_UP_NANOS) return -1
        givenUpAt = -1L
        var lost = 0
        var suspended = 0
        while (true) {
            val started = System.nanoTime()
            val e = try {
                return readOnce(offset, dest, len, started)
            } catch (e: BareRpcRemoteException) {
                e
            }
            if (cancelled.get()) return -2
            val retryInMs = when {
                e.message == UNKNOWN_HANDLE -> {
                    synchronized(lock) { handle = null }
                    if (++lost > MAX_REOPENS) {
                        givenUpAt = offset
                        givenUpNanos = System.nanoTime()
                    }
                    (lost - 1) * REOPEN_STEP_MS
                }
                e.code == MEDIA_SUSPENDED && ++suspended <= MAX_SUSPENDED_READS ->
                    minOf(suspended * SUSPENDED_STEP_MS, SUSPENDED_STEP_MAX_MS)
                else -> null
            }
            if (retryInMs == null || givenUpAt == offset) {
                failed(started, timedOut = false, reason = e.message)
                runCatching { Log.e("PearTube", "IpcByteSource.readAt($entryKey, off=$offset) remote error: ${e.message}", e) }
                return -1
            }
            if (!waitToRetry(retryInMs)) return -2
        }
    }

    /** Waits until the app is back, then [delayMs]. False when the source was cancelled meanwhile. */
    private fun waitToRetry(delayMs: Long): Boolean =
        try {
            runBlocking {
                activeJob = coroutineContext[Job]
                if (!cancelled.get()) {
                    bridge.awaitResumed()
                    delay(delayMs)
                }
                !cancelled.get()
            }
        } catch (_: CancellationException) {
            false
        } finally {
            activeJob = null
        }

    /** One read on the current handle. Throws what the engine answered instead of bytes. */
    private fun readOnce(offset: Long, dest: ByteBuffer, len: Int, started: Long): Int {
        val h = try {
            ensureHandle()
        } catch (e: TimeoutCancellationException) {
            failed(started, timedOut = true)
            if (!cancelled.get()) runCatching { Log.e("PearTube", "IpcByteSource.mediaOpen($entryKey) timed out", e) }
            return if (cancelled.get()) -2 else -1
        } catch (_: CancellationException) {
            return -2
        } catch (e: Exception) {
            failed(started, timedOut = false, reason = e.message.orEmpty())
            if (!cancelled.get()) runCatching { Log.e("PearTube", "IpcByteSource.mediaOpen($entryKey) failed: ${e.message}", e) }
            return -1
        } ?: return if (cancelled.get()) -2 else -1

        val knownSize = mediaSize
        if (knownSize >= 0L && offset >= knownSize) return 0

        try {
            return runBlocking {
                activeJob = coroutineContext[Job]
                if (cancelled.get()) return@runBlocking -2
                dest.clear()

                // Reuse one continuous media stream on sequential reads (backpressured via
                // STREAM_PAUSE / STREAM_RESUME over the pooled off-heap direct ring); cancel
                // and reopen cleanly on seek.
                var curStream = activeStream
                if (curStream == null || offset != streamPos) {
                    synchronized(lock) {
                        resetStreamLocked()
                        if (cancelled.get()) return@runBlocking -2
                        val windowLen = if (knownSize > offset) knownSize - offset else 0L
                        curStream = bridge.mediaRead(h, offset, windowLen)
                        activeStream = curStream
                        streamPos = offset
                    }
                }

                // Drain all currently buffered bytes from the off-heap direct ring (up to len),
                // or wake on the very first chunk after a seek/startup so ReadAheadSource feeds
                // the demuxer immediately instead of waiting for a full 512 KiB block.
                val n = withTimeout(MEDIA_READ_CHUNK_TIMEOUT_MS) {
                    curStream?.readInto(dest, len) ?: 0
                }
                if (cancelled.get()) {
                    synchronized(lock) { resetStreamLocked() }
                    return@runBlocking -2
                }
                if (n <= 0) {
                    synchronized(lock) {
                        if (activeStream === curStream) {
                            activeStream = null
                        }
                    }
                    return@runBlocking 0
                }
                streamPos += n.toLong()
                failure = null
                n
            }
        } catch (e: TimeoutCancellationException) {
            synchronized(lock) { resetStreamLocked() }
            failed(started, timedOut = true)
            if (!cancelled.get()) {
                runCatching { Log.e("PearTube", "IpcByteSource.readAt($entryKey, off=$offset) timed out", e) }
            }
            return if (cancelled.get()) -2 else -1
        } catch (_: CancellationException) {
            synchronized(lock) { resetStreamLocked() }
            return -2
        } catch (e: BareRpcRemoteException) {
            synchronized(lock) { resetStreamLocked() }
            throw e
        } catch (e: Exception) {
            synchronized(lock) { resetStreamLocked() }
            failed(started, timedOut = false, reason = e.message.orEmpty())
            if (!cancelled.get()) {
                runCatching { Log.e("PearTube", "IpcByteSource.readAt($entryKey, off=$offset) failed: ${e.message}", e) }
            }
            return if (cancelled.get()) -2 else -1
        } finally {
            activeJob = null
        }
    }

    override fun cancel() {
        cancelled.set(true)
        synchronized(lock) { resetStreamLocked() }
        activeJob?.cancel()
    }

    override fun release() {
        if (!released.compareAndSet(false, true)) return
        cancel()
        val h = synchronized(lock) {
            val cur = handle
            handle = null
            cur
        }
        if (h != null) {
            closeScope.launch { runCatching { bridge.mediaClose(h) } }
        }
    }

    private companion object {
        const val MEDIA_OPEN_TIMEOUT_MS = 15_000L
        const val MEDIA_READ_CHUNK_TIMEOUT_MS = 20_000L

        // The engine's own answers: `src/media-session.js` and peartube-native's `media_session.rs`.
        const val UNKNOWN_HANDLE = "Unknown media handle"
        const val MEDIA_SUSPENDED = "MEDIA_SUSPENDED"
        const val MAX_REOPENS = 3
        const val REOPEN_STEP_MS = 500L

        // As long as the player itself asks again before it shows the error (peartube-media READ_RETRY_BUDGET).
        const val GIVE_UP_NANOS = 30_000_000_000L

        // The engine reopens its store after the app is back: about 8 s of tries.
        const val MAX_SUSPENDED_READS = 12
        const val SUSPENDED_STEP_MS = 100L
        const val SUSPENDED_STEP_MAX_MS = 1_000L
        val closeScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    }
}
