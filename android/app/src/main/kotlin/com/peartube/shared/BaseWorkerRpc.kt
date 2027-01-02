package com.peartube.shared

import android.content.Context
import com.peartube.app.AccountMergePlan
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.CastStatus
import com.peartube.app.ClaimDeviceResult
import com.peartube.app.DiscoverCreator
import com.peartube.app.Entry
import com.peartube.app.GlobalHit
import com.peartube.app.IdentityInfo
import com.peartube.app.OpenUriResult
import com.peartube.app.PairAcceptResult
import com.peartube.app.PairEvent
import com.peartube.app.PairJoinResult
import com.peartube.app.PairStatus
import com.peartube.app.PinnedItem
import com.peartube.app.RecoveryPhraseDraft
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.VaultSetupResult
import com.peartube.app.VaultSlotInfo
import com.peartube.app.VaultStatus
import com.peartube.app.VaultUnlockResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import to.holepunch.bare.kit.Ipc
import to.holepunch.bare.kit.Worklet
import to.holepunch.bare.stow.host.Ipc as StowIpc
import kotlin.time.Duration.Companion.seconds

/**
 * Shared stateless HRPC/JSON-RPC client methods for both phone ([com.peartube.app.Worker])
 * and TV ([com.peartube.receiver.ReceiverWorkletSession] / [com.peartube.receiver.ReceiverWorker]).
 *
 * Intentionally holds no instance fields so reflection-based test fakes using `Unsafe.allocateInstance`
 * never observe uninitialized delegate or base-class fields.
 */
abstract class BaseWorkerRpc {
    protected abstract suspend fun rpcCall(method: String, params: JSONObject = JSONObject()): Any?

    protected suspend fun callObjOrNull(method: String, params: JSONObject = JSONObject()): JSONObject? =
        rpcCall(method, params) as? JSONObject

    protected suspend fun callObj(method: String, params: JSONObject = JSONObject()): JSONObject =
        callObjOrNull(method, params) ?: JSONObject()

    suspend fun normalizeSettings(raw: JSONObject, requireChannel: Boolean = false): Settings =
        Settings.fromJson(callObj("normalizeSettings", JSONObject().put("settings", raw).put("requireChannel", requireChannel)))

    open suspend fun status(): Status = Status.from(callObj("status"))

    /** Applies the playback cache ceiling without restarting the worklet. */
    suspend fun setCacheMax(bytes: Long): Long =
        callObj("setCacheMax", JSONObject().put("maxBytes", bytes)).optLong("cacheMaxBytes", 0L)

    /** Every entry across subscribed trackers and channels. */
    suspend fun search(id: String? = null, source: String? = null): List<Entry> {
        val params = JSONObject().put("id", id ?: JSONObject.NULL)
        if (!source.isNullOrBlank()) params.put("source", source)
        val list = rpcCall("search", params) as? JSONArray ?: return emptyList()
        return List(list.length()) { Entry.from(list.getJSONObject(it)) }
    }

    suspend fun focusSource(key: String) { rpcCall("focusSource", JSONObject().put("key", key)) }
    suspend fun setPlayerActive(active: Boolean) { rpcCall("setPlayerActive", JSONObject().put("active", active)) }

    suspend fun warm(key: String, full: Boolean = false) {
        val params = JSONObject().put("key", key).apply { if (full) put("full", true) }
        rpcCall("warm", params)
    }

    suspend fun openUri(uri: String): OpenUriResult =
        OpenUriResult.from(callObj("openUri", JSONObject().put("uri", uri)))

    /** Relays searched by words; `cached` reads rows already held without asking relays again. */
    suspend fun searchGlobal(query: String, id: String = "", cached: Boolean = false): List<GlobalHit> {
        val params = JSONObject().put("query", query)
        if (id.isNotBlank() || cached) params.put("id", id.ifBlank { JSONObject.NULL }).put("cached", cached)
        val list = rpcCall("searchGlobal", params) as? JSONArray ?: return emptyList()
        return List(list.length()) { GlobalHit.from(list.getJSONObject(it)) }
    }

    suspend fun removeEntry(key: String) { rpcCall("remove", JSONObject().put("key", key)) }
    suspend fun identity(revealMnemonic: Boolean = false): IdentityInfo =
        IdentityInfo.from(callObj("identity", JSONObject().put("revealMnemonic", revealMnemonic)))

    suspend fun vaultStatus(): VaultStatus = VaultStatus.from(callObjOrNull("vaultStatus"))
    suspend fun vaultSetup(params: JSONObject = JSONObject()): VaultSetupResult = VaultSetupResult.from(callObjOrNull("vaultSetup", params))
    suspend fun vaultUnlock(params: JSONObject): VaultUnlockResult = VaultUnlockResult.from(callObjOrNull("vaultUnlock", params))
    suspend fun vaultLock(): VaultStatus = VaultStatus.from(callObjOrNull("vaultLock"))
    suspend fun vaultAddSlot(params: JSONObject): VaultSlotInfo = VaultSlotInfo.from(callObj("vaultAddSlot", params))
    suspend fun vaultRemoveSlot(id: String, force: Boolean = false): JSONObject =
        callObj("vaultRemoveSlot", JSONObject().put("id", id).put("force", force))

    suspend fun vaultSealPending(record: JSONObject, owner: String = ""): Int =
        callObj("vaultSealPending", JSONObject().put("record", record).put("owner", owner)).optInt("pendingCount", 0)

    suspend fun accountSyncStatus(): AccountSyncStatus = AccountSyncStatus.from(callObjOrNull("accountSyncStatus"))
    suspend fun accountState(): AccountState = AccountState.from(callObjOrNull("accountState"))
    suspend fun accountRecords(): JSONObject = callObj("accountState").getJSONObject("raw")
    suspend fun accountMergePlan(localSnapshot: JSONObject): AccountMergePlan =
        AccountMergePlan.from(callObjOrNull("accountMergePlan", JSONObject().put("localSnapshot", localSnapshot)))
    suspend fun accountPut(key: String, value: JSONObject): JSONObject =
        callObj("accountPut", JSONObject().put("key", key).put("value", value))
    suspend fun accountDelete(key: String): JSONObject =
        callObj("accountDelete", JSONObject().put("key", key))
    suspend fun ensureVault(): JSONObject = callObj("ensureVault")

    open suspend fun pairStart(deviceName: String = "", ttlMs: Long? = null, mode: String = "inviter"): PairStatus {
        val params = JSONObject().put("mode", mode)
        if (deviceName.isNotBlank()) params.put("deviceName", deviceName)
        if (ttlMs != null && ttlMs > 0L) params.put("ttlMs", ttlMs)
        return PairStatus.from(callObjOrNull("pairStart", params))
    }

    suspend fun pairCancel(reason: String = "cancelled"): PairStatus =
        PairStatus.from(callObjOrNull("pairCancel", JSONObject().put("reason", reason)))
    suspend fun pairStatus(): PairStatus = PairStatus.from(callObjOrNull("pairStatus"))

    suspend fun pairAccept(uri: String, phoneName: String = "", timeoutMs: Long? = null): PairAcceptResult {
        val params = JSONObject().put("uri", uri.trim())
        if (phoneName.isNotBlank()) params.put("phoneName", phoneName)
        if (timeoutMs != null && timeoutMs > 0L) params.put("timeoutMs", timeoutMs)
        return PairAcceptResult.from(callObjOrNull("pairAccept", params))
    }

    suspend fun pairApprove(requestId: String): JSONObject = callObj("pairApprove", JSONObject().put("requestId", requestId))
    suspend fun pairDeny(requestId: String, reason: String = "denied"): JSONObject =
        callObj("pairDeny", JSONObject().put("requestId", requestId).put("reason", reason))

    suspend fun pairJoin(uriOrCode: String, deviceName: String = "", applyNow: Boolean = true): PairJoinResult {
        val trimmed = uriOrCode.trim()
        val params = JSONObject().put("deviceName", deviceName).put("applyNow", applyNow)
            .put(if (trimmed.startsWith("peartube:", ignoreCase = true)) "uri" else "code", trimmed)
        return PairJoinResult.from(callObjOrNull("pairJoin", params))
    }

    suspend fun generateRecoveryPhrase(wordCount: Int = 12): RecoveryPhraseDraft =
        RecoveryPhraseDraft.from(callObjOrNull("generateRecoveryPhrase", JSONObject().put("wordCount", wordCount)))

    suspend fun claimDevice(masterSeed: String = "", mnemonic: String = "", alias: String = ""): ClaimDeviceResult {
        val params = JSONObject().put("alias", alias)
        if (masterSeed.isNotBlank()) params.put("masterSeed", masterSeed)
        else if (mnemonic.isNotBlank()) params.put("mnemonic", mnemonic)
        return ClaimDeviceResult.from(callObjOrNull("claimDevice", params))
    }

    suspend fun migrateLocalLibrary(): JSONObject = callObj("migrateLocalLibrary")
    suspend fun renameWriter(writer: String, name: String) { rpcCall("renameWriter", JSONObject().put("writer", writer).put("name", name)) }
    suspend fun revokeWriter(writer: String, purgeEntries: Boolean = false) {
        rpcCall("revokeWriter", JSONObject().put("writer", writer).put("purgeEntries", purgeEntries))
    }
    suspend fun rotateEpoch(): JSONObject = callObj("rotateEpoch")

    suspend fun clearCache(key: String? = null): Pair<Long, Long> {
        val res = callObj("clearCache", JSONObject().put("key", key ?: JSONObject.NULL))
        return res.optLong("clearedBytes", 0L) to res.optLong("reclaimedBytes", 0L)
    }

    suspend fun diagnostics(): JSONObject = callObj("diagnostics")
    suspend fun pin(key: String, on: Boolean): Boolean =
        callObj("pin", JSONObject().put("key", key).put("on", on)).optBoolean("pinned", on)
    suspend fun pins(): List<PinnedItem> {
        val list = rpcCall("pins") as? JSONArray ?: return emptyList()
        return List(list.length()) { PinnedItem.from(list.getJSONObject(it)) }
    }
    suspend fun reclaimLegacyStorage(dirs: List<String>): JSONObject =
        callObj("reclaimLegacyStorage", JSONObject().put("legacyDirs", JSONArray(dirs)))
    suspend fun castStatus(): CastStatus = CastStatus.from(callObjOrNull("castStatus"))
}

/** Shared pairing invite/approve/deny/cancel runner for both phone and TV models. */
class SharedPairingActions(
    private val scope: CoroutineScope,
    private val worker: BaseWorkerRpc,
    private val pairBusy: MutableStateFlow<Boolean>,
    private val pairError: MutableStateFlow<String?>,
    private val pairStatus: MutableStateFlow<PairStatus>,
    private val onNotice: (String) -> Unit,
    private val onApproved: suspend () -> Unit,
) {
    private fun runAction(fallbackError: String, beforeLaunch: () -> Unit = {}, block: suspend () -> Unit) {
        if (pairBusy.value) return
        pairBusy.value = true
        pairError.value = null
        beforeLaunch()
        scope.launch {
            try {
                block()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                pairError.value = e.message ?: fallbackError
            } finally {
                pairBusy.value = false
            }
        }
    }

    fun startAddDevice(
        deviceName: String,
        ttlMs: Long,
        vaultLocked: Boolean,
        lockedMessage: String,
        onOpenUi: () -> Unit,
        onVaultLockedUi: () -> Unit,
    ) {
        if (pairBusy.value) return
        if (vaultLocked) {
            pairError.value = lockedMessage
            onVaultLockedUi()
            return
        }
        runAction("Could not start pairing session.", beforeLaunch = onOpenUi) {
            pairStatus.value = worker.pairStart(deviceName = deviceName, ttlMs = ttlMs)
        }
    }

    fun cancelAddDevice(onCloseUi: () -> Unit) {
        pairError.value = null
        onCloseUi()
        scope.launch { runCatching { worker.pairCancel() }.onSuccess { pairStatus.value = it } }
    }

    fun approvePairing(requestId: String, onCloseUi: () -> Unit) = runAction("Could not approve pairing request.") {
        val device = worker.pairApprove(requestId).optString("deviceName").ifBlank { "device" }
        onNotice("Approved & linked $device")
        onCloseUi()
        runCatching { worker.pairStatus() }.onSuccess { pairStatus.value = it }
        onApproved()
    }

    fun denyPairing(requestId: String) = runAction("Could not deny pairing request.") {
        worker.pairDeny(requestId)
        onNotice("Pairing request denied")
        runCatching { worker.pairStatus() }.onSuccess { pairStatus.value = it }
    }
}

/** Syncs a newly followed creator into the account key-value store. */
suspend fun syncFollowedCreatorToAccount(
    creator: DiscoverCreator,
    fallbackSource: String,
    put: suspend (key: String, payload: JSONObject) -> Unit,
) {
    val srcName = creator.source.ifBlank { fallbackSource }.ifBlank { "web" }
    val cId = creator.id.ifBlank { creator.url }
    val accountKey = DiscoverAccountKeyLogic.canonicalKey(srcName, cId, creator.channelId)
    if (accountKey.isBlank()) return
    // Without followedAt: that may be an old follow, and an unfollow since then would win.
    put(
        accountKey,
        DiscoverAccountKeyLogic.buildAccountPayload(
            source = srcName, id = cId, name = creator.name, url = creator.url, handle = creator.handle, channelId = creator.channelId,
        ),
    )
}

/** Deletes canonical + legacy double-prefixed account keys for an unfollowed creator. */
suspend fun syncUnfollowedCreatorToAccount(
    source: String,
    id: String,
    channelId: String,
    delete: suspend (key: String) -> Unit,
) {
    if (source.isBlank()) return
    val canonKey = DiscoverAccountKeyLogic.canonicalKey(source, id, channelId)
    if (canonKey.isNotBlank()) delete(canonKey)
    DiscoverAccountKeyLogic.legacyDoublePrefixedKey(source, id)?.let { delete(it) }
}

/** Decodes engine events common to both phone and TV workers; returns true if handled. */
fun dispatchCommonWorkerEvent(
    event: String,
    msg: JSONObject,
    onUpdate: () -> Unit,
    onSources: (List<SourceSpec>) -> Unit,
    onVault: (VaultStatus) -> Unit,
    onAccount: () -> Unit,
    onPair: (PairStatus) -> Unit,
    onPairUpdate: (PairEvent) -> Unit,
    onFatal: (String) -> Unit,
): Boolean {
    when (event) {
        "update" -> onUpdate()
        "sources" -> {
            msg.optJSONArray("sources")?.let { arr -> onSources(List(arr.length()) { SourceSpec.from(arr.getJSONObject(it)) }) }
            onUpdate()
        }
        "vault" -> onVault(VaultStatus.from(msg.optJSONObject("vault")))
        "account" -> onAccount()
        "pair" -> onPair(PairStatus.from(msg.optJSONObject("pair")))
        "pairEvent" -> PairEvent.from(msg.optJSONObject("pairEvent"))?.let(onPairUpdate)
        "fatal" -> onFatal(msg.optString("error"))
        else -> return false
    }
    return true
}

/** Boots the bundled JS Bare worklet and returns it alongside its ready [StowIpc] channel. */
suspend fun startBareWorklet(context: Context, scope: CoroutineScope): Pair<Worklet, StowIpc> {
    val bundle = context.assets.open("worker.bundle").use { it.readBytes() }
    val worklet = Worklet(context)
    val rawIpc = Ipc(worklet)
    worklet.start("/worker.bundle", bundle)
    val stowIpc = StowIpc.fromSlices(rawIpc::readSlices, rawIpc::write, kill = { worklet.terminate() }, timeout = 30.seconds)
    scope.launch { stowIpc.exited(worklet.wait()) }
    stowIpc.ready()
    return worklet to stowIpc
}
