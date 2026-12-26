package com.peartube.shared

import kotlinx.coroutines.CompletableDeferred
import org.json.JSONObject
import java.util.function.Consumer

/**
 * peartube-native's FFI surface. Merged single-.so builds export these directly from
 * libpeartube.so (android/native/src/engine_jni.rs); dynamic prebuilt builds load
 * libpeartube_native_ffi.so + libpeartube_jni.so (android/jni/peartube_jni.c).
 * Loading starts on first use, so a JS build never loads the Rust engine.
 */
object PearTubeNative {
    init {
        val merged = runCatching {
            System.loadLibrary("peartube")
            ptAbiVersion() > 0
        }.getOrDefault(false)
        if (!merged) {
            System.loadLibrary("peartube_native_ffi")
            System.loadLibrary("peartube_jni")
        }
    }

    external fun ptAbiVersion(): Int
    external fun ptInit(config: ByteArray, on: Consumer<ByteArray>): Long
    external fun ptSendLine(handle: Long, line: ByteArray): Int
    external fun ptInitBytes(config: ByteArray, on: Consumer<ByteArray>): Long
    external fun ptSendBytes(handle: Long, chunk: ByteArray): Int
    external fun ptSuspend(handle: Long, lingerMs: Long)
    external fun ptResume(handle: Long)
    external fun ptShutdown(handle: Long)
}

/**
 * The Rust engine: peartube-native behind the C ABI.
 * Speaks raw binary HRPC over ABI v2 (`pt_init_bytes` / `pt_send_bytes`), and
 * retains ABI v1 NDJSON fallback (`pt_init` / `pt_send_line`) for older prebuilts.
 */
class NativeTransport(private val config: JSONObject = JSONObject()) : EngineTransport {
    private val started = CompletableDeferred<Boolean>()
    /** The engine's thread or handle is gone: no data will arrive again. */
    private val stopped = CompletableDeferred<Unit>()
    @Volatile private var handle = 0L

    private val abiVersion: Int by lazy {
        runCatching { PearTubeNative.ptAbiVersion() }.getOrDefault(0)
    }

    override val supportsBinaryRpc: Boolean
        get() = abiVersion >= ABI_VERSION_BYTES

    override suspend fun send(line: ByteArray) {
        if (!started.await()) throw EngineClosedException()
        when (val status = PearTubeNative.ptSendLine(handle, line)) {
            PT_OK -> {}
            PT_ERR_UNKNOWN_HANDLE, PT_ERR_BACKEND -> {
                stopped.complete(Unit)
                throw EngineClosedException()
            }
            else -> throw WorkerException("the engine rejected a line ($status)")
        }
    }

    override suspend fun sendBytes(data: ByteArray) {
        if (!started.await()) throw EngineClosedException()
        when (val status = PearTubeNative.ptSendBytes(handle, data)) {
            PT_OK -> {}
            PT_ERR_UNKNOWN_HANDLE, PT_ERR_BACKEND -> {
                stopped.complete(Unit)
                throw EngineClosedException()
            }
            else -> throw WorkerException("the engine rejected bytes ($status)")
        }
    }

    override suspend fun read(onLine: (String) -> Unit) {
        try {
            check(abiVersion >= ABI_VERSION_LINES) { "the engine's ABI ($abiVersion) is unsupported" }
            val consumer = Consumer<ByteArray> { bytes -> onLine(String(bytes, Charsets.UTF_8)) }
            val handle = PearTubeNative.ptInit(config.toString().toByteArray(), consumer)
            check(handle != 0L) { "the engine did not start" }
            this.handle = handle
            started.complete(true)
        } catch (e: Exception) {
            started.complete(false)
            throw e
        }
        try {
            stopped.await()
        } finally {
            val handle = handle
            if (handle != 0L) PearTubeNative.ptShutdown(handle)
        }
    }

    override suspend fun readBytes(onBytes: (ByteArray) -> Unit) {
        try {
            check(abiVersion >= ABI_VERSION_BYTES) { "the engine's ABI ($abiVersion) does not support binary IPC" }
            val consumer = Consumer<ByteArray> { bytes -> if (bytes.isNotEmpty()) onBytes(bytes) }
            val handle = PearTubeNative.ptInitBytes(config.toString().toByteArray(), consumer)
            check(handle != 0L) { "the engine did not start" }
            this.handle = handle
            started.complete(true)
        } catch (e: Exception) {
            started.complete(false)
            throw e
        }
        try {
            stopped.await()
        } finally {
            val handle = handle
            if (handle != 0L) PearTubeNative.ptShutdown(handle)
        }
    }

    override fun suspend() {
        if (handle != 0L) PearTubeNative.ptSuspend(handle, SUSPEND_LINGER_MS)
    }

    override fun resume() {
        if (handle != 0L) PearTubeNative.ptResume(handle)
    }

    private companion object {
        const val ABI_VERSION_LINES = 1
        const val ABI_VERSION_BYTES = 2
        const val PT_OK = 0
        const val PT_ERR_UNKNOWN_HANDLE = 4
        const val PT_ERR_BACKEND = 5
        /** Peers linger briefly across a background/foreground switch. */
        const val SUSPEND_LINGER_MS = 2_000L
    }
}
