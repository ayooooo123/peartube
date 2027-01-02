package com.peartube.app

import android.content.Context
import com.peartube.shared.BaseWorkerRpc
import com.peartube.shared.EngineBridge
import com.peartube.shared.IpcTransport
import com.peartube.shared.NativeTransport
import com.peartube.shared.dispatchCommonWorkerEvent
import com.peartube.shared.startBareWorklet
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import org.json.JSONObject
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import java.io.File
import java.util.concurrent.Executors

class Worker(context: Context) : BaseWorkerRpc() {
    sealed interface Event {
        data object Update : Event
        data class Sources(val list: List<SourceSpec>) : Event
        data class Cast(val status: CastStatus) : Event
        data class Vault(val status: VaultStatus) : Event
        data object Account : Event
        data class Pair(val status: PairStatus) : Event
        data class PairUpdate(val event: PairEvent) : Event
        data class Fatal(val message: String) : Event
        data object Exited : Event
    }

    private val storeDir = context.noBackupFilesDir

    /** The JS engine's node folder; its diagnostics.log is read directly when the engine does not answer. */
    val nodeDir: File get() = File(storeDir, "node")

    private val _events = MutableSharedFlow<Event>(extraBufferCapacity = 64)
    val events: SharedFlow<Event> = _events

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lifecycle = Executors.newSingleThreadExecutor { Thread(it, "peartube-worklet") }.asCoroutineDispatcher()
    private val ready = CompletableDeferred<StowIpc?>()
    private var worklet: Worklet? = null
    private val native = BuildConfig.ENGINE == "rust"
    val supportsStorageBreakdown: Boolean get() = !native

    private val bridge = EngineBridge(
        transport = if (native) NativeTransport() else IpcTransport(ready) { worklet },
        onEvent = ::dispatchEvent,
        onFatal = { _events.tryEmit(Event.Exited) },
        stoppedMessage = "The P2P worker stopped",
    )
    private val initialized = CompletableDeferred<Unit>()

    init {
        if (native) {
            // The Rust engine starts on read() (pt_init): this build ships no worker.bundle.
            scope.launch(lifecycle) { bridge.read() }
            afterStart()
        } else {
            scope.launch(lifecycle) {
                try {
                    val (w, stowIpc) = startBareWorklet(context, scope)
                    this@Worker.worklet = w
                    ready.complete(stowIpc)
                    scope.launch { bridge.read() }
                    afterStart()
                } catch (e: Throwable) {
                    if (e is CancellationException) throw e
                    ready.complete(null)
                    initialized.complete(Unit)
                    bridge.fail("The P2P worker did not start: ${e.message ?: e}")
                }
            }
        }
    }

    /** Casting works before (and between) node starts once the engine knows where pairings live. */
    private fun afterStart() {
        scope.launch {
            runCatching { bridge.call("init", JSONObject().put("castStorage", File(storeDir, "cast").path)) }
                .onFailure { android.util.Log.w("PearTubeWorker", "init castStorage failed", it) }
            initialized.complete(Unit)
        }
    }

    suspend fun start(
        settings: Settings,
        masterSeed: String? = null,
        vaultKey: String? = null,
        found: Boolean = false,
    ): Status {
        val settingsJson = settings.toJson()
        if (found) settingsJson.put("found", true)
        val params = JSONObject()
            .put("storageDir", nodeDir.path)
            .put("settings", settingsJson)
        if (!masterSeed.isNullOrBlank()) params.put("masterSeed", masterSeed)
        if (!vaultKey.isNullOrBlank()) params.put("vaultKey", vaultKey)
        return Status.from(callObj("start", params))
    }

    suspend fun storageBreakdown(): JSONObject {
        check(supportsStorageBreakdown) { "Storage inspection is only available on the JS engine" }
        return callObj("storageBreakdown")
    }

    suspend fun stagedCopies(drop: Boolean = false): StagedCopies? {
        if (!supportsStorageBreakdown) return null
        return callObjOrNull("stagedCopies", JSONObject().put("drop", drop))?.let(StagedCopies::from)
    }

    /** The cast status after pairing, and the id of the receiver the pairing saved. */
    suspend fun castPair(params: JSONObject): Pair<CastStatus, String> {
        val res = callObjOrNull("castPair", params)
        return CastStatus.from(res) to (res?.optString("pairedId") ?: "")
    }

    suspend fun castRemove(id: String): CastStatus =
        CastStatus.from(callObjOrNull("castRemove", JSONObject().put("id", id)))

    suspend fun castPlay(
        receiverId: String,
        key: String,
        preferMode: String = "auto",
        startPositionMs: Long = 0L,
        streamUrl: String = "",
        title: String = "",
        id: String = "",
        size: Long = 0L,
    ): CastStatus = CastStatus.from(
        callObjOrNull(
            "castPlay",
            JSONObject()
                .put("receiverId", receiverId)
                .put("key", key)
                .put("preferMode", preferMode)
                .put("startPositionMs", startPositionMs)
                .apply {
                    if (streamUrl.isNotBlank()) {
                        put("streamUrl", streamUrl)
                        if (title.isNotBlank()) put("title", title)
                        if (id.isNotBlank()) put("id", id)
                        if (size > 0L) put("size", size)
                    }
                },
        ),
    )

    suspend fun castAttach(receiverId: String): CastStatus =
        CastStatus.from(callObjOrNull("castAttach", JSONObject().put("receiverId", receiverId)))

    suspend fun castControl(params: JSONObject): CastStatus =
        CastStatus.from(callObjOrNull("castControl", params))

    suspend fun castStop(stopPlayback: Boolean = true): CastStatus =
        CastStatus.from(callObjOrNull("castStop", JSONObject().put("stopPlayback", stopPlayback)))

    /** Stops the worklet's I/O while the app is in the background. */
    fun suspend() {
        scope.launch(lifecycle) { bridge.suspend() }
    }

    fun resume() {
        scope.launch(lifecycle) { bridge.resume() }
    }

    // Every call waits for init, so no cast call reaches the worklet before it knows its storage.
    override suspend fun rpcCall(method: String, params: JSONObject): Any? {
        initialized.await()
        return bridge.call(method, params)
    }

    private fun dispatchEvent(event: String, msg: JSONObject) {
        if (dispatchCommonWorkerEvent(
                event = event,
                msg = msg,
                onUpdate = { _events.tryEmit(Event.Update) },
                onSources = { _events.tryEmit(Event.Sources(it)) },
                onVault = { _events.tryEmit(Event.Vault(it)) },
                onAccount = { _events.tryEmit(Event.Account) },
                onPair = { _events.tryEmit(Event.Pair(it)) },
                onPairUpdate = { _events.tryEmit(Event.PairUpdate(it)) },
                onFatal = { _events.tryEmit(Event.Fatal(it)) },
            )
        ) {
            return
        }
        if (event == "cast") {
            _events.tryEmit(Event.Cast(CastStatus.from(msg.optJSONObject("cast"))))
        }
    }
}
