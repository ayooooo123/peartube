package com.peartube.receiver

import android.content.Context
import android.content.Intent
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.util.Log
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.CastStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.OpenUriResult
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.VaultStatus
import com.peartube.shared.BaseWorkerRpc
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.IpcTransport
import com.peartube.shared.NativeTransport
import com.peartube.shared.dispatchCommonWorkerEvent
import com.peartube.shared.startBareWorklet
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import java.io.File
import java.util.concurrent.Executors

class StaleNodeStartException : IllegalStateException("Stale node start aborted")

data class TvReceiverInfo(
    val deviceId: String = "",
    val name: String = "PearTube TV",
    val publicKey: String = "",
    val port: Int = 0,
    val pairCode: String = "",
    val pairingUri: String = "",
    val mode: String? = null,
    val p2pPeers: Long = 0L,
    val storageFreeBytes: Long = 0L,
    val externalStorage: Boolean = false,
    val apiUrl: String? = null,
) {
    companion object {
        fun from(json: JSONObject): TvReceiverInfo {
            val st = json.optJSONObject("state")
            return TvReceiverInfo(
                deviceId = json.optString("deviceId"),
                name = json.optString("name", "PearTube TV"),
                publicKey = json.optString("publicKey"),
                port = json.optInt("port"),
                pairCode = json.optString("pairCode"),
                pairingUri = json.optString("pairingUri"),
                mode = st?.optString("mode")?.takeUnless { st.isNull("mode") || it.isEmpty() },
                p2pPeers = st?.optLong("p2pPeers") ?: 0L,
                storageFreeBytes = json.optLong("storageFreeBytes", 0L),
                externalStorage = json.optBoolean("externalStorage", false),
                apiUrl = json.optString("apiUrl").takeUnless { json.isNull("apiUrl") || it.isEmpty() },
            )
        }
    }
}

data class TvCommand(
    val seq: Long = 0L,
    val action: String,
    val title: String = "PearTube Cast",
    val mode: String? = null,
    val streamUrl: String? = null,
    val httpStreamUrl: String? = null,
    val startPositionMs: Long = 0L,
    val positionMs: Long? = null,
    val deltaMs: Long? = null,
    val stream: Int? = null,
    val entryKey: String = "",
    val entryId: String = "",
    val entrySize: Long = 0L,
    val artist: String = "",
    val album: String = "",
    val artUrl: String = "",
    val mediaKind: String = "",
    val castSource: TvDirectSource? = null,
) {
    companion object {
        fun from(json: JSONObject): TvCommand {
            val entry = json.optJSONObject("entry")
            return TvCommand(
                seq = json.optLong("seq"),
                action = json.optString("action"),
                title = entry?.optString("title")?.takeIf { it.isNotBlank() } ?: "PearTube Cast",
                mode = json.optString("mode").takeUnless { json.isNull("mode") || it.isEmpty() },
                streamUrl = json.optString("streamUrl").takeUnless { json.isNull("streamUrl") || it.isEmpty() },
                httpStreamUrl = json.optString("httpStreamUrl").takeUnless { json.isNull("httpStreamUrl") || it.isEmpty() },
                startPositionMs = json.optLong("startPositionMs"),
                positionMs = if (json.isNull("positionMs")) null else json.optLong("positionMs"),
                deltaMs = if (json.isNull("deltaMs")) null else json.optLong("deltaMs"),
                stream = if (json.isNull("stream")) null else json.optInt("stream"),
                entryKey = entry?.optString("key").orEmpty(),
                entryId = entry?.optString("id").orEmpty(),
                entrySize = entry?.optLong("size", 0L) ?: 0L,
                artist = entry?.optString("artist")?.takeIf { it.isNotBlank() }
                    ?: json.optString("artist").orEmpty(),
                album = entry?.optString("album")?.takeIf { it.isNotBlank() }
                    ?: json.optString("album").orEmpty(),
                artUrl = entry?.optString("artUrl")?.takeIf { it.isNotBlank() }
                    ?: json.optString("artUrl").orEmpty(),
                mediaKind = entry?.optString("mediaKind")?.takeIf { it.isNotBlank() }
                    ?: json.optString("mediaKind").orEmpty(),
                castSource = json.optString("mediaKey").takeUnless { json.isNull("mediaKey") || it.isEmpty() }
                    ?.let { TvDirectSource(it, entry?.optLong("size", 0L) ?: 0L) },
            )
        }
    }
}

sealed interface ReceiverEvent {
    data object Update : ReceiverEvent
    data class Sources(val list: List<SourceSpec>) : ReceiverEvent
    data class Cast(val status: CastStatus, val receiverInfo: TvReceiverInfo? = null) : ReceiverEvent
    data class Vault(val status: VaultStatus) : ReceiverEvent
    data object Account : ReceiverEvent
    data class Pair(val status: PairStatus) : ReceiverEvent
    data class PairUpdate(val event: PairEvent) : ReceiverEvent
    data class Command(val command: TvCommand) : ReceiverEvent
    data class Fatal(val message: String) : ReceiverEvent
    data object Exited : ReceiverEvent
}

/**
 * Pure-JVM worklet session wrapping [EngineBridge] for [ReceiverWorker] and unit tests.
 */
class ReceiverWorkletSession(
    private val storeDir: File,
    transport: EngineTransport,
    private val pickPeerDir: () -> File = { File(storeDir, "cast").apply { mkdirs() } },
    private val listExternalPeerDirs: () -> List<File> = { listOf(pickPeerDir()) },
    private val onCommandWake: ((TvCommand) -> Unit)? = null,
    private val autoRead: Boolean = false,
    internal val available: StateFlow<Boolean> = MutableStateFlow(true),
) : BaseWorkerRpc() {
    private val castDir = File(storeDir, "cast").path

    private val _info = MutableStateFlow<TvReceiverInfo?>(null)
    val info: StateFlow<TvReceiverInfo?> = _info.asStateFlow()

    private val _apiUrl = MutableStateFlow<String?>(null)
    val apiUrl: StateFlow<String?> = _apiUrl.asStateFlow()

    private val _error = MutableStateFlow<String?>(null)
    val error: StateFlow<String?> = _error.asStateFlow()

    private val _events = MutableSharedFlow<ReceiverEvent>(extraBufferCapacity = 64)
    val events: SharedFlow<ReceiverEvent> = _events.asSharedFlow()

    private val _commands = Channel<TvCommand>(Channel.UNLIMITED)
    val commands: Flow<TvCommand> = _commands.receiveAsFlow().filter { available.value }

    @Volatile var isStreaming: Boolean = false
    @Volatile var activityResumed: Boolean = false
    @Volatile var lastHandledSeq: Long = 0L
    @Volatile var accountModeActive: Boolean = false
    @Volatile var guestModeActive: Boolean = false

    private val startLock = Mutex()
    private val initLock = Mutex()
    private var initSent = false
    private var activePeerDir: String = ""

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

    internal val bridge = EngineBridge(
        transport = transport,
        onEvent = ::dispatchEvent,
        onFatal = { msg ->
            _error.value = msg
            _events.tryEmit(ReceiverEvent.Fatal(msg))
            _events.tryEmit(ReceiverEvent.Exited)
        },
        stoppedMessage = "Receiver engine stopped",
    )

    init {
        if (autoRead) {
            scope.launch(Dispatchers.IO) { bridge.read() }
        }
    }

    internal suspend fun readLoop() {
        bridge.read()
    }

    internal suspend fun awaitActive() {
        if (!available.value) available.first { it }
    }

    /** A newly initialized transport starts awake, even if Home was pressed while it was opening. */
    internal suspend fun followAvailability() {
        var awake = true
        available.collect { requested ->
            if (requested != awake) {
                if (requested) this.resume() else this.suspend()
                awake = requested
            }
        }
    }

    internal fun failEngine(message: String) {
        _error.value = message
        bridge.fail(message)
    }

    internal fun hasLinkedAccountStorage(): Boolean = false

    internal fun findExistingIdentityDir(): File? {
        val nodeDir = File(storeDir, "node")
        return if (hasPersistedIdentityInDir(nodeDir)) nodeDir else null
    }

    internal fun findLegacyReceiverIdentityDir(): File? = null

    internal fun hasExistingIdentityOnDisk(): Boolean = findExistingIdentityDir() != null

    private fun hasPersistedIdentityInDir(dir: File): Boolean {
        if (!dir.isDirectory) return false
        if (File(dir, "vault.enc").isFile) return true
        val idFile = File(dir, "identity.json")
        if (!idFile.isFile) return false
        return runCatching {
            val obj = JSONObject(idFile.readText())
            val masterSeed = obj.optString("masterSeed").trim()
            val founded = obj.optString("founded").trim()
            val mnemonic = obj.optString("mnemonic").trim()
            masterSeed.length == 64 || founded.length == 64 || mnemonic.isNotEmpty()
        }.getOrDefault(false)
    }

    private suspend fun ensureInit(peerStorage: String? = null) {
        initLock.withLock {
            if (initSent) return
            val params = JSONObject().put("castStorage", castDir)
            val candidatePeer = peerStorage?.takeIf { it.isNotBlank() }
                ?: activePeerDir.ifEmpty { pickPeerDir().path }
            if (candidatePeer.isNotBlank() && candidatePeer != castDir) {
                params.put("peerStorage", candidatePeer)
                params.put("legacyExternalStorageDirs", JSONArray().put(candidatePeer))
            }
            callRaw("init", params)
            initSent = true
        }
    }

    private suspend fun syncStoragePathsLocked(peerStorage: String) {
        val candidate = peerStorage.takeIf { it.isNotBlank() && it != castDir } ?: return
        val params = JSONObject()
            .put("castStorage", castDir)
            .put("peerStorage", candidate)
            .put("legacyExternalStorageDirs", JSONArray().put(candidate))
        try {
            initLock.withLock {
                callRaw("init", params)
                initSent = true
            }
        } catch (err: CancellationException) {
            throw err
        } catch (err: Exception) {
            System.err.println("PearTubeTV syncStoragePathsLocked failed: ${err.message}")
        }
    }

    private fun updateApiUrl(candidate: String?) {
        val clean = candidate?.trim()?.takeIf { it.isNotEmpty() } ?: return
        if (_apiUrl.value != clean) {
            _apiUrl.value = clean
        }
    }

    suspend fun ensureStarted(
        name: String,
        openAuth: Boolean = true,
        settings: Settings? = null,
        vaultKey: String? = null,
        masterSeed: String? = null,
        forceRefreshStorage: Boolean = false,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        skipAutoMigrate: Boolean = false,
    ): TvReceiverInfo = startLock.withLock {
        awaitActive()
        val explicitStore = if (guest) null else storageDirOverride?.trim()?.takeIf { it.isNotEmpty() }
        val legacyIdentityDir = if (!guest && explicitStore == null) findLegacyReceiverIdentityDir() else null
        val chosenPeer = explicitStore ?: legacyIdentityDir?.path ?: pickPeerDir().path
        val existing = _info.value
        if (existing != null && (accountModeActive || guestModeActive || isStreaming || !forceRefreshStorage || chosenPeer == activePeerDir)) {
            if ((accountModeActive || guestModeActive) && forceRefreshStorage && chosenPeer != castDir) {
                syncStoragePathsLocked(chosenPeer)
            }
            return@withLock existing
        }
        val shouldStartAccount = !guest && (explicitStore != null || (settings != null && settings.hasSources) || hasLinkedAccountStorage())
        if (existing == null && (guest || shouldStartAccount)) {
            val effectiveSettings = settings ?: Settings()
            return@withLock startNodeAndReceiverLocked(
                settings = effectiveSettings,
                name = name,
                openAuth = openAuth,
                masterSeed = if (guest) null else masterSeed,
                vaultKey = if (guest) null else vaultKey,
                guest = guest,
                storageDirOverride = if (guest) null else (explicitStore ?: legacyIdentityDir?.path),
                skipAutoMigrate = skipAutoMigrate,
            ).second
        }
        activePeerDir = chosenPeer
        ensureInit(peerStorage = chosenPeer)
        val res = receiverStartLocked(
            peerStorage = chosenPeer,
            name = name,
            openAuth = openAuth,
            settings = settings,
            vaultKey = vaultKey,
            masterSeed = masterSeed,
            guest = guest,
        )
        res
    }

    suspend fun startNodeAndReceiver(
        settings: Settings,
        name: String = "PearTube TV",
        openAuth: Boolean = true,
        masterSeed: String? = null,
        vaultKey: String? = null,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
        shouldProceed: () -> Boolean = { true },
    ): Pair<Status, TvReceiverInfo> = startLock.withLock {
        if (!shouldProceed()) throw StaleNodeStartException()
        startNodeAndReceiverLocked(
            settings = settings,
            name = name,
            openAuth = openAuth,
            masterSeed = masterSeed,
            vaultKey = vaultKey,
            guest = guest,
            storageDirOverride = storageDirOverride,
            keepCurrentStorage = keepCurrentStorage,
            skipAutoMigrate = skipAutoMigrate,
        )
    }

    private suspend fun startNodeAndReceiverLocked(
        settings: Settings,
        name: String,
        openAuth: Boolean,
        masterSeed: String?,
        vaultKey: String?,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
    ): Pair<Status, TvReceiverInfo> {
        val peerDir = storageDirOverride?.takeIf { it.isNotBlank() } ?: pickPeerDir().path
        activePeerDir = peerDir
        ensureInit(peerStorage = peerDir)
        val st = startLocked(
            settings = settings,
            masterSeed = masterSeed,
            vaultKey = vaultKey,
            useReceiverKey = true,
            peerStorage = peerDir,
            guest = guest,
            storageDirOverride = storageDirOverride,
            keepCurrentStorage = keepCurrentStorage,
            skipAutoMigrate = skipAutoMigrate,
        )
        val recInfo = receiverStartLocked(
            peerStorage = peerDir,
            name = name,
            openAuth = openAuth,
            settings = null,
            vaultKey = null,
            masterSeed = null,
            guest = guest,
        )
        accountModeActive = !guest
        guestModeActive = guest
        updateApiUrl(recInfo.apiUrl ?: st.apiUrl)
        return st to recInfo
    }

    suspend fun start(
        settings: Settings,
        masterSeed: String? = null,
        vaultKey: String? = null,
        useReceiverKey: Boolean = true,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
    ): Status = startLock.withLock {
        val peerDir = storageDirOverride?.takeIf { it.isNotBlank() } ?: pickPeerDir().path
        activePeerDir = peerDir
        ensureInit(peerStorage = peerDir)
        startLocked(
            settings = settings,
            masterSeed = masterSeed,
            vaultKey = vaultKey,
            useReceiverKey = useReceiverKey,
            peerStorage = peerDir,
            guest = guest,
            storageDirOverride = storageDirOverride,
            keepCurrentStorage = keepCurrentStorage,
            skipAutoMigrate = skipAutoMigrate,
        )
    }

    private suspend fun startLocked(
        settings: Settings,
        masterSeed: String?,
        vaultKey: String?,
        useReceiverKey: Boolean,
        peerStorage: String? = null,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
    ): Status {
        val storagePath = storageDirOverride?.takeIf { it.isNotBlank() } ?: File(storeDir, "node").path
        val params = JSONObject()
            .put("storageDir", storagePath)
            .put("settings", settings.toJson())
            .put("useReceiverKey", useReceiverKey)
            .put("guest", guest)
        if (!peerStorage.isNullOrBlank() && peerStorage != castDir) {
            params.put("peerStorage", peerStorage)
            params.put("legacyExternalStorageDirs", JSONArray().put(peerStorage))
        }
        if (keepCurrentStorage) params.put("keepCurrentStorage", true)
        if (skipAutoMigrate) params.put("skipAutoMigrate", true)
        if (!guest && !masterSeed.isNullOrBlank()) params.put("masterSeed", masterSeed)
        if (!guest && !vaultKey.isNullOrBlank()) params.put("vaultKey", vaultKey)
        val res = Status.from(callRaw("start", params) as? JSONObject ?: JSONObject())
        accountModeActive = !guest
        guestModeActive = guest
        updateApiUrl(res.apiUrl)
        return res
    }

    suspend fun receiverStart(
        peerStorage: String? = null,
        name: String = "PearTube TV",
        openAuth: Boolean = true,
        settings: Settings? = null,
        vaultKey: String? = null,
        masterSeed: String? = null,
        guest: Boolean = false,
    ): TvReceiverInfo = startLock.withLock {
        ensureInit()
        val resolvedPeer = peerStorage?.takeIf { it.isNotBlank() } ?: pickPeerDir().path
        activePeerDir = resolvedPeer
        receiverStartLocked(resolvedPeer, name, openAuth, settings, vaultKey, masterSeed, guest)
    }

    private suspend fun receiverStartLocked(
        peerStorage: String,
        name: String,
        openAuth: Boolean,
        settings: Settings?,
        vaultKey: String?,
        masterSeed: String?,
        guest: Boolean = false,
    ): TvReceiverInfo {
        val params = JSONObject()
            .put("peerStorage", peerStorage)
            .put("name", name)
            .put("openAuth", openAuth)
        if (guest) params.put("guest", true)
        if (settings != null) params.put("settings", settings.toJson())
        if (!guest && !vaultKey.isNullOrBlank()) params.put("vaultKey", vaultKey)
        if (!guest && !masterSeed.isNullOrBlank()) params.put("masterSeed", masterSeed)
        val res = TvReceiverInfo.from(callRaw("receiverStart", params) as? JSONObject ?: JSONObject())
        _info.value = res
        updateApiUrl(res.apiUrl)
        return res
    }

    override suspend fun status(): Status =
        super.status().also { updateApiUrl(it.apiUrl) }

    override suspend fun pairStart(
        deviceName: String,
        ttlMs: Long?,
        mode: String,
    ): PairStatus = if (mode.equals("candidate", ignoreCase = true)) {
        // Serialize candidate host start with startLock so any already-running startNodeAndReceiver
        // finishes first, and any queued stale reopen observes the bumped Linking epoch inside
        // startLock and aborts before tearing down the live candidate node.
        startLock.withLock { super.pairStart(deviceName, ttlMs, mode) }
    } else {
        super.pairStart(deviceName, ttlMs, mode)
    }

    suspend fun receiverReportState(state: JSONObject) {
        rpcCall("receiverReportState", JSONObject().put("state", state))
    }

    suspend fun reportState(state: JSONObject) {
        receiverReportState(state)
    }

    fun suspend() {
        bridge.suspend()
    }

    fun resume() {
        bridge.resume()
    }

    override suspend fun rpcCall(method: String, params: JSONObject): Any? {
        ensureInit()
        return callRaw(method, params)
    }

    internal suspend fun invokeRpc(method: String, params: JSONObject = JSONObject()): Any? =
        rpcCall(method, params)

    private suspend fun callRaw(method: String, params: JSONObject): Any? {
        awaitActive()
        return bridge.call(method, params)
    }

    internal fun dispatchEvent(event: String, msg: JSONObject) {
        if (dispatchCommonWorkerEvent(
                event = event,
                msg = msg,
                onUpdate = { _events.tryEmit(ReceiverEvent.Update) },
                onSources = { _events.tryEmit(ReceiverEvent.Sources(it)) },
                onVault = { _events.tryEmit(ReceiverEvent.Vault(it)) },
                onAccount = { _events.tryEmit(ReceiverEvent.Account) },
                onPair = { _events.tryEmit(ReceiverEvent.Pair(it)) },
                onPairUpdate = { _events.tryEmit(ReceiverEvent.PairUpdate(it)) },
                onFatal = { err ->
                    _error.value = err
                    _events.tryEmit(ReceiverEvent.Fatal(err))
                },
            )
        ) {
            return
        }
        when (event) {
            "cast" -> {
                val castObj = msg.optJSONObject("cast")
                val recInfo = castObj?.optJSONObject("receiverMode")?.let { raw ->
                    val parsed = TvReceiverInfo.from(raw)
                    val merged = parsed.copy(apiUrl = parsed.apiUrl ?: _apiUrl.value)
                    _info.value = merged
                    updateApiUrl(merged.apiUrl)
                    merged
                }
                _events.tryEmit(ReceiverEvent.Cast(CastStatus.from(castObj), recInfo))
            }
            "receiverCommand" -> {
                if (!available.value) return
                msg.optJSONObject("command")?.let { raw ->
                    val cmd = TvCommand.from(raw)
                    if (cmd.action == "load" && !activityResumed) {
                        onCommandWake?.invoke(cmd)
                    }
                    _commands.trySend(cmd)
                    _events.tryEmit(ReceiverEvent.Command(cmd))
                }
            }
        }
    }
}

class ReceiverWorker(
    private val appContext: Context,
    private val canWakeForCast: () -> Boolean = { false },
) : BaseWorkerRpc() {
    private val active = MutableStateFlow(false)
    private var castWakeLock: PowerManager.WakeLock? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val lifecycle = Executors.newSingleThreadExecutor { Thread(it, "peartube-tv-worklet") }.asCoroutineDispatcher()
    private val ready = CompletableDeferred<StowIpc?>()
    private var worklet: Worklet? = null
    private val native = BuildConfig.ENGINE == "rust"

    private val session = ReceiverWorkletSession(
        storeDir = appContext.noBackupFilesDir,
        transport = if (native) NativeTransport() else IpcTransport(ready) { worklet },
        pickPeerDir = ::pickPeerStorageDir,
        listExternalPeerDirs = ::listExternalPeerStorageDirs,
        onCommandWake = ::wakeActivityForCast,
        autoRead = false,
        available = active,
    )

    val info: StateFlow<TvReceiverInfo?> get() = session.info
    val apiUrl: StateFlow<String?> get() = session.apiUrl
    val error: StateFlow<String?> get() = session.error
    val events: SharedFlow<ReceiverEvent> get() = session.events
    val commands: Flow<TvCommand> get() = session.commands

    var isStreaming: Boolean
        get() = session.isStreaming
        set(value) { session.isStreaming = value }

    var activityResumed: Boolean
        get() = session.activityResumed
        set(value) { session.activityResumed = value }

    var lastHandledSeq: Long
        get() = session.lastHandledSeq
        set(value) { session.lastHandledSeq = value }

    val accountModeActive: Boolean
        get() = session.accountModeActive

    val guestModeActive: Boolean
        get() = session.guestModeActive

    fun hasLinkedAccountStorage(): Boolean = session.hasLinkedAccountStorage()

    fun hasExistingIdentityOnDisk(): Boolean = session.hasExistingIdentityOnDisk()

    private val engine = scope.launch(lifecycle, start = CoroutineStart.LAZY) {
        active.first { it }
        if (!native) {
            try {
                // The receiver setting can change at runtime. Storage must always be suspend-safe.
                val (w, stowPipe) = startBareWorklet(appContext, scope)
                worklet = w
                ready.complete(stowPipe)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                ready.complete(null)
                session.failEngine("Receiver engine failed to start: ${e.message ?: e}")
                return@launch
            }
        }
        // NativeTransport creates its handle at the start of read, before its first suspension.
        launch(start = CoroutineStart.UNDISPATCHED) { session.readLoop() }
        session.followAvailability()
    }

    /** Shows the app for a load that did not come through the engine (a phone on this network sent it). */
    fun wakeForCast() {
        if (!activityResumed) wakeActivityForCast(TvCommand(action = "load"))
    }

    private fun wakeActivityForCast(cmd: TvCommand) {
        if (cmd.action != "load") return
        scope.launch(Dispatchers.Main.immediate) {
            if (activityResumed || !canWakeForCast()) return@launch
            runCatching {
                @Suppress("DEPRECATION")
                val lock = castWakeLock ?: appContext.getSystemService(PowerManager::class.java)
                    ?.newWakeLock(PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP, "peartube:cast-wake")
                    ?.apply { setReferenceCounted(false) }
                castWakeLock = lock
                lock?.acquire(3_000L)
                appContext.startActivity(
                    Intent(appContext, ReceiverActivity::class.java)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                )
            }.onFailure { err -> Log.w("PearTubeTV", "wakeActivityForCast failed: ${err.message}") }
        }
    }

    private fun mountedExternalBases(): List<File> = buildList {
        runCatching { appContext.getExternalFilesDirs(null) }.getOrNull()?.filterNotNull()?.let(::addAll)
        @Suppress("DEPRECATION")
        runCatching { appContext.externalMediaDirs }.getOrNull()?.filterNotNull()?.let(::addAll)
    }.filter { base ->
        runCatching { Environment.getExternalStorageState(base) }.getOrDefault("") == Environment.MEDIA_MOUNTED
    }

    /** Lists mounted external `peer-seed` directories without creating new ones (for legacy identity probing). */
    fun listExternalPeerStorageDirs(): List<File> =
        mountedExternalBases().map { File(it, "peer-seed") }.filter { it.isDirectory }

    /** Picks the mounted external SSD / expanded volume with the most free space for P2P seed storage. */
    fun pickPeerStorageDir(): File {
        val internal = File(appContext.noBackupFilesDir, "cast").apply { mkdirs() }
        var bestDir = internal
        var bestAvail = runCatching { StatFs(internal.path).availableBytes }.getOrDefault(0L)
        for (base in mountedExternalBases()) {
            val dir = File(base, "peer-seed")
            if (!runCatching { dir.mkdirs(); dir.isDirectory && dir.canWrite() }.getOrDefault(false)) continue
            val avail = runCatching { StatFs(dir.path).availableBytes }.getOrDefault(0L)
            if (avail > bestAvail + (4L shl 30)) {
                bestAvail = avail
                bestDir = dir
            }
        }
        return bestDir
    }

    suspend fun ensureStarted(
        name: String,
        openAuth: Boolean = true,
        settings: Settings? = null,
        vaultKey: String? = null,
        masterSeed: String? = null,
        forceRefreshStorage: Boolean = false,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        skipAutoMigrate: Boolean = false,
    ): TvReceiverInfo = session.ensureStarted(name, openAuth, settings, vaultKey, masterSeed, forceRefreshStorage, guest, storageDirOverride, skipAutoMigrate)

    suspend fun startNodeAndReceiver(
        settings: Settings,
        name: String = "PearTube TV",
        openAuth: Boolean = true,
        masterSeed: String? = null,
        vaultKey: String? = null,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
        shouldProceed: () -> Boolean = { true },
    ): Pair<Status, TvReceiverInfo> = session.startNodeAndReceiver(settings, name, openAuth, masterSeed, vaultKey, guest, storageDirOverride, keepCurrentStorage, skipAutoMigrate, shouldProceed)

    suspend fun start(
        settings: Settings,
        masterSeed: String? = null,
        vaultKey: String? = null,
        useReceiverKey: Boolean = true,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
    ): Status = session.start(settings, masterSeed, vaultKey, useReceiverKey, guest, storageDirOverride, keepCurrentStorage, skipAutoMigrate)

    override suspend fun rpcCall(method: String, params: JSONObject): Any? =
        session.invokeRpc(method, params)

    override suspend fun status(): Status = session.status()

    override suspend fun pairStart(deviceName: String, ttlMs: Long?, mode: String): PairStatus =
        session.pairStart(deviceName, ttlMs, mode)

    suspend fun receiverStart(
        peerStorage: String? = null,
        name: String = "PearTube TV",
        openAuth: Boolean = true,
        settings: Settings? = null,
        vaultKey: String? = null,
        masterSeed: String? = null,
        guest: Boolean = false,
    ): TvReceiverInfo = session.receiverStart(peerStorage, name, openAuth, settings, vaultKey, masterSeed, guest)
    suspend fun receiverReportState(state: JSONObject) = session.receiverReportState(state)
    suspend fun reportState(state: JSONObject) = session.reportState(state)

    internal val available: StateFlow<Boolean> get() = session.available
    internal val isActive: Boolean get() = active.value
    internal suspend fun awaitActive() = session.awaitActive()

    fun suspend() {
        active.value = false
        castWakeLock?.takeIf { it.isHeld }?.release()
        castWakeLock = null
    }

    fun resume() {
        active.value = true
        engine.start()
    }

    internal fun asLinkingEngine(): TvLinkingEngine = session.asLinkingEngine()
}

internal fun ReceiverWorkletSession.asLinkingEngine(): TvLinkingEngine = object : TvLinkingEngine {
    override suspend fun pairStart(deviceName: String, ttlMs: Long?, mode: String): PairStatus =
        this@asLinkingEngine.pairStart(deviceName = deviceName, ttlMs = ttlMs, mode = mode)

    override suspend fun pairCancel(reason: String): PairStatus =
        this@asLinkingEngine.pairCancel(reason = reason)

    override suspend fun startNodeAndReceiver(
        settings: Settings,
        name: String,
        openAuth: Boolean,
        vaultKey: String?,
        guest: Boolean,
        storageDirOverride: String?,
        keepCurrentStorage: Boolean,
        skipAutoMigrate: Boolean,
        shouldProceed: () -> Boolean,
    ): Pair<Status, TvReceiverInfo> = this@asLinkingEngine.startNodeAndReceiver(
        settings = settings,
        name = name,
        openAuth = openAuth,
        vaultKey = vaultKey,
        guest = guest,
        storageDirOverride = storageDirOverride,
        keepCurrentStorage = keepCurrentStorage,
        skipAutoMigrate = skipAutoMigrate,
        shouldProceed = shouldProceed,
    )

    override suspend fun status(): Status = this@asLinkingEngine.status()
    override suspend fun identity(revealMnemonic: Boolean): IdentityInfo = this@asLinkingEngine.identity(revealMnemonic)
    override suspend fun accountSyncStatus(): AccountSyncStatus = this@asLinkingEngine.accountSyncStatus()
    override suspend fun accountState(): AccountState = this@asLinkingEngine.accountState()
    override suspend fun search(id: String?): List<Entry> = this@asLinkingEngine.search(id)
    override suspend fun openUri(uri: String): OpenUriResult = this@asLinkingEngine.openUri(uri)
    override suspend fun vaultStatus(): VaultStatus = this@asLinkingEngine.vaultStatus()
}
