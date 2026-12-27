package com.peartube.app

import android.content.Context
import com.peartube.shared.EngineBridge
import com.peartube.shared.IpcTransport
import com.peartube.shared.NativeTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import to.holepunch.bare.kit.Ipc
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import kotlin.time.Duration.Companion.seconds
import java.io.File
import java.util.concurrent.Executors

class Worker(context: Context) {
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
                    val bundle = context.assets.open("worker.bundle").use { it.readBytes() }
                    val worklet = Worklet(context)
                    val rawIpc = Ipc(worklet)
                    worklet.start("/worker.bundle", bundle)
                    val stowIpc = StowIpc.fromSlices(rawIpc::readSlices, rawIpc::write, kill = { worklet.terminate() }, timeout = 30.seconds)
                    scope.launch { stowIpc.exited(worklet.wait()) }
                    stowIpc.ready()
                    this@Worker.worklet = worklet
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
            initialized.complete(Unit)
        }
    }

    /**
     * [changes] moves when a start of the engine begins and when it ends: each can open another account. [channel] is
     * the one that the last good start opened, and [starting] counts the starts that still run.
     */
    data class Session(val changes: Int = 0, val starting: Int = 0, val channel: String = "")

    private val _session = MutableStateFlow(Session())
    val session: StateFlow<Session> = _session.asStateFlow()

    suspend fun start(
        settings: Settings,
        masterSeed: String? = null,
        vaultKey: String? = null,
        found: Boolean = false,
        // The person asked for the account of this seed or phrase; without it the engine keeps the saved account.
        replaceAccount: Boolean = false,
    ): Status {
        val settingsJson = settings.toJson()
        if (found) settingsJson.put("found", true)
        val params = JSONObject()
            .put("storageDir", nodeDir.path)
            .put("settings", settingsJson)
        if (!masterSeed.isNullOrBlank()) params.put("masterSeed", masterSeed)
        if (!vaultKey.isNullOrBlank()) params.put("vaultKey", vaultKey)
        if (replaceAccount) params.put("replaceAccount", true)
        _session.update { it.copy(changes = it.changes + 1, starting = it.starting + 1) }
        var opened: Status? = null
        try {
            return Status.from(call("start", params) as JSONObject).also { opened = it }
        } finally {
            _session.update {
                Session(it.changes + 1, it.starting - 1, opened?.channel?.ifEmpty { null } ?: it.channel)
            }
        }
    }

    suspend fun normalizeSettings(raw: JSONObject, requireChannel: Boolean): Settings {
        val params = JSONObject()
            .put("settings", raw)
            .put("requireChannel", requireChannel)
        val res = call("normalizeSettings", params) as JSONObject
        return Settings.fromJson(res)
    }

    suspend fun status(): Status = Status.from(call("status") as JSONObject)

    /** Applies the playback cache ceiling without restarting the worklet. */
    suspend fun setCacheMax(bytes: Long): Long {
        val res = call("setCacheMax", JSONObject().put("maxBytes", bytes)) as JSONObject
        return res.optLong("cacheMaxBytes", 0L)
    }

    /** Every entry across subscribed trackers and channels. */
    suspend fun search(id: String? = null, source: String? = null): List<Entry> {
        val params = JSONObject().put("id", id ?: JSONObject.NULL)
        if (!source.isNullOrBlank()) params.put("source", source)
        val list = call("search", params) as JSONArray
        return List(list.length()) { Entry.from(list.getJSONObject(it)) }
    }

    suspend fun focusSource(key: String) {
        call("focusSource", JSONObject().put("key", key))
    }

    suspend fun setPlayerActive(active: Boolean) {
        call("setPlayerActive", JSONObject().put("active", active))
    }

    suspend fun warm(key: String, full: Boolean = false) {
        val params = JSONObject().put("key", key)
        if (full) params.put("full", true)
        call("warm", params)
    }

    suspend fun openUri(uri: String): OpenUriResult =
        OpenUriResult.from(call("openUri", JSONObject().put("uri", uri)) as JSONObject)

    /** Relays this app does not follow, searched by words in any order. The same query again returns later answers. */
    suspend fun searchGlobal(query: String): List<GlobalHit> {
        val list = call("searchGlobal", JSONObject().put("query", query)) as JSONArray
        return List(list.length()) { GlobalHit.from(list.getJSONObject(it)) }
    }

    suspend fun removeEntry(key: String) {
        call("remove", JSONObject().put("key", key))
    }

    suspend fun identity(revealMnemonic: Boolean = false): IdentityInfo =
        IdentityInfo.from(call("identity", JSONObject().put("revealMnemonic", revealMnemonic)) as JSONObject)

    suspend fun vaultStatus(): VaultStatus =
        VaultStatus.from(call("vaultStatus") as? JSONObject)

    suspend fun vaultSetup(params: JSONObject = JSONObject()): VaultSetupResult =
        VaultSetupResult.from(call("vaultSetup", params) as? JSONObject)

    suspend fun vaultUnlock(params: JSONObject): VaultUnlockResult =
        VaultUnlockResult.from(call("vaultUnlock", params) as? JSONObject)

    suspend fun vaultLock(): VaultStatus =
        VaultStatus.from(call("vaultLock") as? JSONObject)

    suspend fun vaultAddSlot(params: JSONObject): VaultSlotInfo =
        VaultSlotInfo.from((call("vaultAddSlot", params) as? JSONObject) ?: JSONObject())

    suspend fun vaultRemoveSlot(id: String, force: Boolean = false): JSONObject =
        (call("vaultRemoveSlot", JSONObject().put("id", id).put("force", force)) as? JSONObject) ?: JSONObject()

    // `owner`: the vault's seal key when the refused write was sent. The worklet refuses the record once the vault
    // seals for another account, so a retry that outlives an account switch stays out of the new account.
    suspend fun vaultSealPending(record: JSONObject, owner: String = ""): Int {
        val res = call("vaultSealPending", JSONObject().put("record", record).put("owner", owner)) as? JSONObject
        return res?.optInt("pendingCount", 0) ?: 0
    }

    suspend fun accountSyncStatus(): AccountSyncStatus =
        AccountSyncStatus.from(call("accountSyncStatus") as? JSONObject)

    suspend fun accountState(): AccountState =
        AccountState.from(call("accountState") as? JSONObject)

    /** The account's records by key, each with its `value` and `rev`, as they read back now. */
    suspend fun accountRecords(): JSONObject = (call("accountState") as JSONObject).getJSONObject("raw")

    suspend fun accountMergePlan(localSnapshot: JSONObject): AccountMergePlan =
        AccountMergePlan.from(call("accountMergePlan", JSONObject().put("localSnapshot", localSnapshot)) as? JSONObject)

    suspend fun accountPut(key: String, value: JSONObject): JSONObject =
        (call("accountPut", JSONObject().put("key", key).put("value", value)) as? JSONObject) ?: JSONObject()

    suspend fun accountDelete(key: String): JSONObject =
        (call("accountDelete", JSONObject().put("key", key)) as? JSONObject) ?: JSONObject()

    suspend fun ensureVault(): JSONObject =
        (call("ensureVault", JSONObject()) as? JSONObject) ?: JSONObject()

    suspend fun pairStart(
        deviceName: String = "",
        ttlMs: Long? = null,
        mode: String = "inviter",
    ): PairStatus {
        val params = JSONObject().put("mode", mode)
        if (deviceName.isNotBlank()) params.put("deviceName", deviceName)
        if (ttlMs != null && ttlMs > 0L) params.put("ttlMs", ttlMs)
        return PairStatus.from(call("pairStart", params) as? JSONObject)
    }

    suspend fun pairCancel(reason: String = "cancelled"): PairStatus =
        PairStatus.from(call("pairCancel", JSONObject().put("reason", reason)) as? JSONObject)

    suspend fun pairStatus(): PairStatus =
        PairStatus.from(call("pairStatus") as? JSONObject)

    suspend fun pairAccept(
        uri: String,
        phoneName: String = "",
        timeoutMs: Long? = null,
    ): PairAcceptResult {
        val params = JSONObject().put("uri", uri.trim())
        if (phoneName.isNotBlank()) params.put("phoneName", phoneName)
        if (timeoutMs != null && timeoutMs > 0L) params.put("timeoutMs", timeoutMs)
        return PairAcceptResult.from(call("pairAccept", params) as? JSONObject)
    }

    suspend fun pairApprove(requestId: String): JSONObject =
        (call("pairApprove", JSONObject().put("requestId", requestId)) as? JSONObject) ?: JSONObject()

    suspend fun pairDeny(requestId: String, reason: String = "denied"): JSONObject =
        (call("pairDeny", JSONObject().put("requestId", requestId).put("reason", reason)) as? JSONObject) ?: JSONObject()

    suspend fun pairJoin(uriOrCode: String, deviceName: String = "", applyNow: Boolean = true): PairJoinResult {
        val trimmed = uriOrCode.trim()
        val params = JSONObject()
            .put("deviceName", deviceName)
            .put("applyNow", applyNow)
        if (trimmed.startsWith("peartube:", ignoreCase = true)) {
            params.put("uri", trimmed)
        } else {
            params.put("code", trimmed)
        }
        return PairJoinResult.from(call("pairJoin", params) as? JSONObject)
    }

    /** Fails with ACCOUNT_EXISTS when Create would refuse the words, unless the person asked to [replaceAccount]. */
    suspend fun generateRecoveryPhrase(wordCount: Int = 12, replaceAccount: Boolean = false): RecoveryPhraseDraft =
        RecoveryPhraseDraft.from(
            call(
                "generateRecoveryPhrase",
                JSONObject()
                    .put("wordCount", wordCount)
                    .put("storageDir", nodeDir.path)
                    .put("replaceAccount", replaceAccount),
            ) as? JSONObject,
        )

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

    suspend fun migrateLocalLibrary(): JSONObject =
        (call("migrateLocalLibrary", JSONObject()) as? JSONObject) ?: JSONObject()

    suspend fun renameWriter(writer: String, name: String) {
        call("renameWriter", JSONObject().put("writer", writer).put("name", name))
    }

    suspend fun revokeWriter(writer: String, purgeEntries: Boolean = false) {
        call("revokeWriter", JSONObject().put("writer", writer).put("purgeEntries", purgeEntries))
    }

    suspend fun rotateEpoch(): JSONObject =
        call("rotateEpoch", JSONObject()) as JSONObject

    suspend fun clearCache(key: String? = null): Pair<Long, Long> {
        val res = call("clearCache", JSONObject().put("key", key ?: JSONObject.NULL)) as? JSONObject
        return (res?.optLong("clearedBytes", 0L) ?: 0L) to (res?.optLong("reclaimedBytes", 0L) ?: 0L)
    }

    /** The engine's redacted log and state (src/diagnostics.js). Callers bound it: a stuck engine never answers. */
    suspend fun diagnostics(): JSONObject = call("diagnostics", JSONObject()) as? JSONObject ?: JSONObject()

    suspend fun storageBreakdown(): JSONObject {
        check(supportsStorageBreakdown) { "Storage inspection is only available on the JS engine" }
        return (call("storageBreakdown", JSONObject()) as? JSONObject) ?: JSONObject()
    }

    suspend fun stagedCopies(drop: Boolean = false): StagedCopies? {
        if (!supportsStorageBreakdown) return null
        val res = call("stagedCopies", JSONObject().put("drop", drop)) as? JSONObject ?: return null
        return StagedCopies.from(res)
    }

    /** Keeps [key] on this device (downloading it whole) or releases it back to the cache. Returns the new pinned state. */
    suspend fun pin(key: String, on: Boolean): Boolean {
        val res = call("pin", JSONObject().put("key", key).put("on", on)) as? JSONObject
        return res?.optBoolean("pinned", on) ?: on
    }

    suspend fun pins(): List<PinnedItem> {
        val list = call("pins", JSONObject()) as? JSONArray ?: return emptyList()
        return List(list.length()) { PinnedItem.from(list.getJSONObject(it)) }
    }

    /** Moves owned media out of old store folders into the current store, then deletes the folders that finished. */
    suspend fun reclaimLegacyStorage(dirs: List<String>): JSONObject {
        val params = JSONObject().put("legacyDirs", JSONArray(dirs))
        return (call("reclaimLegacyStorage", params) as? JSONObject) ?: JSONObject()
    }

    suspend fun castStatus(): CastStatus =
        CastStatus.from(call("castStatus") as? JSONObject)

    /** The cast status after pairing, and the id of the receiver the pairing saved. */
    suspend fun castPair(params: JSONObject): Pair<CastStatus, String> {
        val res = call("castPair", params) as? JSONObject
        return CastStatus.from(res) to (res?.optString("pairedId") ?: "")
    }

    suspend fun castRemove(id: String): CastStatus =
        CastStatus.from(call("castRemove", JSONObject().put("id", id)) as? JSONObject)

    suspend fun castPlay(
        receiverId: String,
        key: String,
        preferMode: String = "auto",
        startPositionMs: Long = 0L,
        streamUrl: String = "",
        title: String = "",
        id: String = "",
        size: Long = 0L,
    ): CastStatus =
        CastStatus.from(
            call(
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
            ) as? JSONObject,
        )

    suspend fun castAttach(receiverId: String): CastStatus =
        CastStatus.from(call("castAttach", JSONObject().put("receiverId", receiverId)) as? JSONObject)

    suspend fun castControl(params: JSONObject): CastStatus =
        CastStatus.from(call("castControl", params) as? JSONObject)

    suspend fun castStop(stopPlayback: Boolean = true): CastStatus =
        CastStatus.from(call("castStop", JSONObject().put("stopPlayback", stopPlayback)) as? JSONObject)

    /** Stops the worklet's I/O while the app is in the background. */
    fun suspend() {
        scope.launch(lifecycle) { bridge.suspend() }
    }

    fun resume() {
        scope.launch(lifecycle) { bridge.resume() }
    }

    // Every call waits for init, so no cast call reaches the worklet before it knows its storage.
    private suspend fun call(method: String, params: JSONObject = JSONObject()): Any? {
        initialized.await()
        return bridge.call(method, params)
    }

    private fun dispatchEvent(event: String, msg: JSONObject) {
        when (event) {
            "update" -> _events.tryEmit(Event.Update)
            "sources" -> {
                val arr = msg.optJSONArray("sources")
                if (arr != null) {
                    _events.tryEmit(Event.Sources(List(arr.length()) { SourceSpec.from(arr.getJSONObject(it)) }))
                }
                _events.tryEmit(Event.Update)
            }
            "cast" -> _events.tryEmit(Event.Cast(CastStatus.from(msg.optJSONObject("cast"))))
            "vault" -> _events.tryEmit(Event.Vault(VaultStatus.from(msg.optJSONObject("vault"))))
            "account" -> _events.tryEmit(Event.Account)
            "pair" -> _events.tryEmit(Event.Pair(PairStatus.from(msg.optJSONObject("pair"))))
            "pairEvent" -> PairEvent.from(msg.optJSONObject("pairEvent"))?.let {
                _events.tryEmit(Event.PairUpdate(it))
            }
            "fatal" -> _events.tryEmit(Event.Fatal(msg.optString("error")))
        }
    }
}
