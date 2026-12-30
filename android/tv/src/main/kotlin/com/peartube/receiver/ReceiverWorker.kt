package com.peartube.receiver

import android.content.Context
import android.content.Intent
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.CastStatus
import com.peartube.app.ClaimDeviceResult
import com.peartube.app.Entry
import com.peartube.app.GlobalHit
import com.peartube.app.IdentityInfo
import com.peartube.app.OpenUriResult
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.RecoveryPhraseDraft
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.VaultSetupResult
import com.peartube.app.VaultStatus
import com.peartube.app.VaultUnlockResult
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import com.peartube.shared.IpcTransport
import com.peartube.shared.NativeTransport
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
import to.holepunch.bare.kit.Ipc
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import kotlin.time.Duration.Companion.seconds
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
    /** Only the speeds and totals of the status moved. */
    data object Traffic : ReceiverEvent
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
) {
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

    suspend fun normalizeSettings(raw: JSONObject, requireChannel: Boolean = false): Settings {
        val params = JSONObject()
            .put("settings", raw)
            .put("requireChannel", requireChannel)
        val res = call("normalizeSettings", params) as? JSONObject ?: JSONObject()
        return Settings.fromJson(res)
    }

    suspend fun status(): Status {
        val st = Status.from(call("status") as? JSONObject ?: JSONObject())
        updateApiUrl(st.apiUrl)
        return st
    }

    suspend fun search(id: String? = null): List<Entry> {
        val list = call("search", JSONObject().put("id", id ?: JSONObject.NULL)) as? JSONArray ?: return emptyList()
        return List(list.length()) { Entry.from(list.getJSONObject(it)) }
    }

    // `cached`: only the rows the engine already holds for this search; no relay is asked.
    suspend fun searchGlobal(query: String, id: String = "", cached: Boolean = false): List<GlobalHit> {
        val params = JSONObject().put("query", query).put("id", id.ifBlank { JSONObject.NULL }).put("cached", cached)
        val list = call("searchGlobal", params) as? JSONArray ?: return emptyList()
        return List(list.length()) { GlobalHit.from(list.getJSONObject(it)) }
    }

    suspend fun openUri(uri: String): OpenUriResult =
        OpenUriResult.from(call("openUri", JSONObject().put("uri", uri)) as? JSONObject ?: JSONObject())

    suspend fun focusSource(key: String) {
        call("focusSource", JSONObject().put("key", key))
    }

    suspend fun identity(revealMnemonic: Boolean = false): IdentityInfo =
        IdentityInfo.from(call("identity", JSONObject().put("revealMnemonic", revealMnemonic)) as? JSONObject ?: JSONObject())

    suspend fun ensureVault(): JSONObject =
        (call("ensureVault", JSONObject()) as? JSONObject) ?: JSONObject()

    suspend fun migrateLocalLibrary(): JSONObject =
        (call("migrateLocalLibrary", JSONObject()) as? JSONObject) ?: JSONObject()

    suspend fun pairStart(
        deviceName: String = "",
        ttlMs: Long? = null,
        mode: String = "inviter",
    ): PairStatus {
        val params = JSONObject().put("mode", mode)
        if (deviceName.isNotBlank()) params.put("deviceName", deviceName)
        if (ttlMs != null && ttlMs > 0L) params.put("ttlMs", ttlMs)
        return if (mode.equals("candidate", ignoreCase = true)) {
            // Serialize candidate host start with startLock so any already-running startNodeAndReceiver
            // finishes first, and any queued stale reopen observes the bumped Linking epoch inside
            // startLock and aborts before tearing down the live candidate node.
            startLock.withLock {
                PairStatus.from(call("pairStart", params) as? JSONObject)
            }
        } else {
            PairStatus.from(call("pairStart", params) as? JSONObject)
        }
    }

    suspend fun pairCancel(reason: String = "cancelled"): PairStatus =
        PairStatus.from(call("pairCancel", JSONObject().put("reason", reason)) as? JSONObject)

    suspend fun pairStatus(): PairStatus =
        PairStatus.from(call("pairStatus") as? JSONObject)

    suspend fun pairApprove(requestId: String): JSONObject =
        (call("pairApprove", JSONObject().put("requestId", requestId)) as? JSONObject) ?: JSONObject()

    suspend fun pairDeny(requestId: String, reason: String = "denied"): JSONObject =
        (call("pairDeny", JSONObject().put("requestId", requestId).put("reason", reason)) as? JSONObject) ?: JSONObject()

    suspend fun claimDevice(
        masterSeed: String = "",
        mnemonic: String = "",
        alias: String = "",
    ): ClaimDeviceResult {
        val params = JSONObject().put("alias", alias)
        if (masterSeed.isNotBlank()) {
            params.put("masterSeed", masterSeed)
        } else if (mnemonic.isNotBlank()) {
            params.put("mnemonic", mnemonic)
        }
        return ClaimDeviceResult.from(call("claimDevice", params) as? JSONObject)
    }

    suspend fun generateRecoveryPhrase(wordCount: Int = 12): RecoveryPhraseDraft =
        RecoveryPhraseDraft.from(
            call("generateRecoveryPhrase", JSONObject().put("wordCount", wordCount)) as? JSONObject,
        )

    suspend fun renameWriter(writer: String, name: String) {
        call("renameWriter", JSONObject().put("writer", writer).put("name", name))
    }

    suspend fun revokeWriter(writer: String, purgeEntries: Boolean = false) {
        call("revokeWriter", JSONObject().put("writer", writer).put("purgeEntries", purgeEntries))
    }

    suspend fun vaultStatus(): VaultStatus =
        VaultStatus.from(call("vaultStatus") as? JSONObject)

    suspend fun vaultSetup(params: JSONObject = JSONObject()): VaultSetupResult =
        VaultSetupResult.from(call("vaultSetup", params) as? JSONObject)

    suspend fun vaultUnlock(params: JSONObject): VaultUnlockResult =
        VaultUnlockResult.from(call("vaultUnlock", params) as? JSONObject)

    suspend fun vaultLock(): VaultStatus =
        VaultStatus.from(call("vaultLock") as? JSONObject)

    suspend fun accountSyncStatus(): AccountSyncStatus =
        AccountSyncStatus.from(call("accountSyncStatus") as? JSONObject)

    suspend fun accountState(): AccountState =
        AccountState.from(call("accountState") as? JSONObject)

    suspend fun accountPut(key: String, value: JSONObject): JSONObject =
        (call("accountPut", JSONObject().put("key", key).put("value", value)) as? JSONObject) ?: JSONObject()

    suspend fun accountDelete(key: String): JSONObject =
        (call("accountDelete", JSONObject().put("key", key)) as? JSONObject) ?: JSONObject()

    suspend fun removeEntry(key: String) {
        call("remove", JSONObject().put("key", key))
    }

    suspend fun clearCache(key: String? = null): Pair<Long, Long> {
        val res = call("clearCache", JSONObject().put("key", key ?: JSONObject.NULL)) as? JSONObject
        return (res?.optLong("clearedBytes", 0L) ?: 0L) to (res?.optLong("reclaimedBytes", 0L) ?: 0L)
    }

    suspend fun setCacheMax(bytes: Long): Long {
        val res = call("setCacheMax", JSONObject().put("maxBytes", bytes)) as? JSONObject
        return res?.optLong("cacheMaxBytes", 0L) ?: 0L
    }

    suspend fun setPlayerActive(active: Boolean) {
        call("setPlayerActive", JSONObject().put("active", active))
    }

    suspend fun warm(key: String) {
        call("warm", JSONObject().put("key", key))
    }

    suspend fun castStatus(): CastStatus =
        CastStatus.from(call("castStatus") as? JSONObject)

    suspend fun receiverReportState(state: JSONObject) {
        call("receiverReportState", JSONObject().put("state", state))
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

    private suspend fun call(method: String, params: JSONObject = JSONObject()): Any? {
        ensureInit()
        return callRaw(method, params)
    }

    private suspend fun callRaw(method: String, params: JSONObject): Any? {
        awaitActive()
        return bridge.call(method, params)
    }

    internal fun dispatchEvent(event: String, msg: JSONObject) {
        when (event) {
            "update" -> _events.tryEmit(ReceiverEvent.Update)
            "traffic" -> _events.tryEmit(ReceiverEvent.Traffic)
            "sources" -> {
                val arr = msg.optJSONArray("sources")
                if (arr != null) {
                    _events.tryEmit(ReceiverEvent.Sources(List(arr.length()) { SourceSpec.from(arr.getJSONObject(it)) }))
                }
                _events.tryEmit(ReceiverEvent.Update)
            }
            "vault" -> _events.tryEmit(ReceiverEvent.Vault(VaultStatus.from(msg.optJSONObject("vault"))))
            "account" -> _events.tryEmit(ReceiverEvent.Account)
            "pair" -> _events.tryEmit(ReceiverEvent.Pair(PairStatus.from(msg.optJSONObject("pair"))))
            "pairEvent" -> PairEvent.from(msg.optJSONObject("pairEvent"))?.let {
                _events.tryEmit(ReceiverEvent.PairUpdate(it))
            }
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
            "fatal" -> {
                val err = msg.optString("error")
                _error.value = err
                _events.tryEmit(ReceiverEvent.Fatal(err))
            }
        }
    }
}

class ReceiverWorker(
    private val appContext: Context,
    private val canWakeForCast: () -> Boolean = { false },
) {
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
                val bundle = appContext.assets.open("worker.bundle").use { it.readBytes() }
                val w = Worklet(appContext)
                val pipe = Ipc(w)
                // The receiver setting can change at runtime. Storage must always be suspend-safe.
                w.start("/worker.bundle", bundle)
                val stowPipe = StowIpc.fromSlices(pipe::readSlices, pipe::write, kill = { w.terminate() }, timeout = 30.seconds)
                scope.launch { stowPipe.exited(w.wait()) }
                stowPipe.ready()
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
            }
        }
    }

    /** Lists mounted external `peer-seed` directories without creating new ones (for legacy identity probing). */
    fun listExternalPeerStorageDirs(): List<File> {
        val candidates = buildList {
            runCatching { appContext.getExternalFilesDirs(null) }.getOrNull()?.filterNotNull()?.let(::addAll)
            runCatching { appContext.externalMediaDirs }.getOrNull()?.filterNotNull()?.let(::addAll)
        }
        return buildList {
            for (base in candidates) {
                val state = runCatching { Environment.getExternalStorageState(base) }.getOrDefault("")
                if (state != Environment.MEDIA_MOUNTED) continue
                val dir = File(base, "peer-seed")
                if (dir.isDirectory) add(dir)
            }
        }
    }

    /** Picks the mounted external SSD / expanded volume with the most free space for P2P seed storage. */
    fun pickPeerStorageDir(): File {
        val internal = File(appContext.noBackupFilesDir, "cast").apply { mkdirs() }
        var bestDir = internal
        var bestAvail = runCatching { StatFs(internal.path).availableBytes }.getOrDefault(0L)
        val candidates = buildList {
            runCatching { appContext.getExternalFilesDirs(null) }.getOrNull()?.filterNotNull()?.let(::addAll)
            runCatching { appContext.externalMediaDirs }.getOrNull()?.filterNotNull()?.let(::addAll)
        }
        for (base in candidates) {
            val state = runCatching { Environment.getExternalStorageState(base) }.getOrDefault("")
            if (state != Environment.MEDIA_MOUNTED) continue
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
    ): TvReceiverInfo = session.ensureStarted(
        name = name,
        openAuth = openAuth,
        settings = settings,
        vaultKey = vaultKey,
        masterSeed = masterSeed,
        forceRefreshStorage = forceRefreshStorage,
        guest = guest,
        storageDirOverride = storageDirOverride,
        skipAutoMigrate = skipAutoMigrate,
    )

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
    ): Pair<Status, TvReceiverInfo> = session.startNodeAndReceiver(
        settings = settings,
        name = name,
        openAuth = openAuth,
        masterSeed = masterSeed,
        vaultKey = vaultKey,
        guest = guest,
        storageDirOverride = storageDirOverride,
        keepCurrentStorage = keepCurrentStorage,
        skipAutoMigrate = skipAutoMigrate,
        shouldProceed = shouldProceed,
    )

    suspend fun start(
        settings: Settings,
        masterSeed: String? = null,
        vaultKey: String? = null,
        useReceiverKey: Boolean = true,
        guest: Boolean = false,
        storageDirOverride: String? = null,
        keepCurrentStorage: Boolean = false,
        skipAutoMigrate: Boolean = false,
    ): Status = session.start(
        settings = settings,
        masterSeed = masterSeed,
        vaultKey = vaultKey,
        useReceiverKey = useReceiverKey,
        guest = guest,
        storageDirOverride = storageDirOverride,
        keepCurrentStorage = keepCurrentStorage,
        skipAutoMigrate = skipAutoMigrate,
    )

    suspend fun normalizeSettings(raw: JSONObject, requireChannel: Boolean = false): Settings =
        session.normalizeSettings(raw, requireChannel)

    suspend fun status(): Status = session.status()

    suspend fun search(id: String? = null): List<Entry> = session.search(id)

    suspend fun searchGlobal(query: String, id: String = "", cached: Boolean = false): List<GlobalHit> =
        session.searchGlobal(query, id, cached)

    suspend fun openUri(uri: String): OpenUriResult = session.openUri(uri)

    suspend fun focusSource(key: String) = session.focusSource(key)

    suspend fun identity(revealMnemonic: Boolean = false): IdentityInfo = session.identity(revealMnemonic)

    suspend fun ensureVault(): JSONObject = session.ensureVault()

    suspend fun migrateLocalLibrary(): JSONObject = session.migrateLocalLibrary()

    suspend fun pairStart(
        deviceName: String = "",
        ttlMs: Long? = null,
        mode: String = "inviter",
    ): PairStatus = session.pairStart(deviceName = deviceName, ttlMs = ttlMs, mode = mode)

    suspend fun pairCancel(reason: String = "cancelled"): PairStatus = session.pairCancel(reason)

    suspend fun pairStatus(): PairStatus = session.pairStatus()

    suspend fun pairApprove(requestId: String): JSONObject = session.pairApprove(requestId)

    suspend fun pairDeny(requestId: String, reason: String = "denied"): JSONObject =
        session.pairDeny(requestId, reason)

    suspend fun claimDevice(masterSeed: String = "", mnemonic: String = "", alias: String = ""): ClaimDeviceResult =
        session.claimDevice(masterSeed, mnemonic, alias)

    suspend fun generateRecoveryPhrase(wordCount: Int = 12): RecoveryPhraseDraft =
        session.generateRecoveryPhrase(wordCount)

    suspend fun renameWriter(writer: String, name: String) =
        session.renameWriter(writer, name)

    suspend fun revokeWriter(writer: String, purgeEntries: Boolean = false) =
        session.revokeWriter(writer, purgeEntries)

    suspend fun vaultStatus(): VaultStatus = session.vaultStatus()

    suspend fun vaultSetup(params: JSONObject = JSONObject()): VaultSetupResult =
        session.vaultSetup(params)

    suspend fun vaultUnlock(params: JSONObject): VaultUnlockResult = session.vaultUnlock(params)

    suspend fun vaultLock(): VaultStatus = session.vaultLock()

    suspend fun accountSyncStatus(): AccountSyncStatus = session.accountSyncStatus()

    suspend fun accountState(): AccountState = session.accountState()

    suspend fun accountPut(key: String, value: JSONObject): JSONObject = session.accountPut(key, value)

    suspend fun accountDelete(key: String): JSONObject = session.accountDelete(key)

    suspend fun removeEntry(key: String) = session.removeEntry(key)

    suspend fun clearCache(key: String? = null): Pair<Long, Long> = session.clearCache(key)

    suspend fun setCacheMax(bytes: Long): Long = session.setCacheMax(bytes)

    suspend fun setPlayerActive(active: Boolean) = session.setPlayerActive(active)

    suspend fun warm(key: String) = session.warm(key)

    suspend fun castStatus(): CastStatus = session.castStatus()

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
