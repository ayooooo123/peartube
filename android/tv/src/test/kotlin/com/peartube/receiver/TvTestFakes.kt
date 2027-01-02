package com.peartube.receiver

import android.content.Context
import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.app.WatchProgress
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import java.util.concurrent.Executors

internal data class FakeRpcError(val message: String)

internal class FakeJsonRpcTransport(
    private val asyncScope: CoroutineScope? = null,
    private val responder: suspend (method: String, params: JSONObject) -> Any?,
) : EngineTransport {
    val calls: MutableList<Pair<String, JSONObject>> = Collections.synchronizedList(mutableListOf())
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val method = req.getString("method")
        val params = req.optJSONObject("params") ?: JSONObject()
        calls += method to params
        val reply: suspend () -> Unit = {
            val res = responder(method, params)
            val msg = if (res is FakeRpcError) JSONObject().put("id", id).put("error", res.message)
            else JSONObject().put("id", id).put("result", res ?: JSONObject.NULL)
            incoming.trySend(msg.toString())
        }
        if (asyncScope != null) asyncScope.launch { reply() } else reply()
    }

    override suspend fun read(onLine: (String) -> Unit) { for (line in incoming) onLine(line) }
    fun emitEvent(event: JSONObject) { incoming.trySend(event.toString()) }
    fun close() { incoming.close() }
    override fun suspend() {}
    override fun resume() {}
}

internal fun fakeTvStatus(
    channel: String = "",
    guest: Boolean = false,
    storageDir: String = "",
    writable: Boolean = !guest,
    apiUrl: String = "http://127.0.0.1:18500",
): Status = Status(
    tracker = if (guest) "" else channel,
    channel = if (guest) "" else channel,
    writer = "1".repeat(64),
    writable = writable,
    guest = guest,
    blobs = "2".repeat(64),
    blobBytes = 0L,
    peers = 1L,
    lanPeers = 1L,
    routes = TrafficRoutes.Empty,
    lan = null,
    apiUrl = apiUrl,
    storageDir = storageDir,
)

internal fun TvPersistedAccountChoice.Companion.saveState(dir: File, state: TvFirstRunState) = save(
    dir,
    TvPersistedAccountChoice(
        mode = state.accountMode,
        accountName = state.accountName,
        hasKeptGuestData = state.hasKeptGuestData,
        hasPendingGuestImport = state.hasPendingGuestImport,
        linkedStorageDir = state.linkedStorageDir,
        linkedChannelKey = state.linkedChannelKey,
    ),
)

internal open class FakeCandidateLinkingHost(
    private val sessionId: String = "sess-1",
    private val qrPayload: String = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}",
    private val channel: String = "a".repeat(64),
    private val accountKey: String = "c".repeat(64),
    private val storageDir: String = "",
    private val deviceName: String = "Living Room TV",
    private val guestSummary: TvGuestDataSummary = TvGuestDataSummary(),
    private val apiUrl: String? = "http://127.0.0.1:18500",
    private val onVerified: suspend () -> Unit = {},
) : TvCandidateLinkingHost {
    override fun isVaultLocked() = false
    override fun defaultDeviceName() = deviceName
    override fun currentSettings() = Settings()
    override fun currentStatus(): Status? = fakeTvStatus("", guest = true, storageDir = storageDir)
    override fun guestDataSummary() = guestSummary
    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
        PairStatus(active = true, mode = "candidate", sessionId = sessionId, qrPayload = qrPayload, expiresAt = 999_999L)
    override suspend fun pairCancel(reason: String) = PairStatus()
    override suspend fun reopenLinkedNode(settings: Settings, deviceName: String, keepCurrentStorage: Boolean, skipAutoMigrate: Boolean) =
        fakeTvStatus(channel, guest = false, storageDir = storageDir) to apiUrl
    override suspend fun fetchStatus() = fakeTvStatus(channel, guest = false, storageDir = storageDir)
    override suspend fun fetchIdentity() = IdentityInfo(channel = channel)
    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = accountKey)
    override suspend fun fetchLibraryEntries(): List<Entry> = emptyList()
    override suspend fun onLinkedVerified(
        verifiedChannelKey: String, settings: Settings, status: Status, identity: IdentityInfo,
        syncStatus: AccountSyncStatus, entries: List<Entry>, newState: TvFirstRunState,
    ) = onVerified()
}

internal suspend fun persistGatedBeforeCommit(
    castDir: File, newState: TvFirstRunState, commitGate: TvFinishingCommitGate,
    entered: CompletableDeferred<Unit>, release: CompletableDeferred<Unit>,
    result: CompletableDeferred<Boolean>, onWrite: () -> Unit,
): Boolean = withContext(Dispatchers.IO + NonCancellable) {
    entered.complete(Unit)
    withTimeout(5_000L) { release.await() }
    val reserved = commitGate.tryBeginCommit()
    if (reserved) {
        onWrite()
        TvPersistedAccountChoice.saveState(castDir, newState)
        commitGate.markCommitted()
    }
    result.complete(reserved)
    reserved
}

internal suspend fun persistGatedAfterCommit(
    castDir: File, newState: TvFirstRunState, commitGate: TvFinishingCommitGate,
    reservedSignal: CompletableDeferred<Unit>, releaseDisk: CompletableDeferred<Unit>,
): Boolean = withContext(Dispatchers.IO) {
    if (!commitGate.tryBeginCommit()) return@withContext false
    withContext(NonCancellable) {
        reservedSignal.complete(Unit)
        withTimeout(5_000L) { releaseDisk.await() }
        TvPersistedAccountChoice.saveState(castDir, newState)
        commitGate.markCommitted()
        true
    }
}

internal open class FakeLinkingCallbacks(
    private val getSettings: () -> Settings,
    private val getStatus: () -> Status?,
    private val getWatchHistory: () -> Map<String, WatchProgress> = { emptyMap() },
    private val guestSummary: TvGuestDataSummary = TvGuestDataSummary(),
    private val onSettings: (Settings) -> Unit = {},
    private val onWatchHistory: (Map<String, WatchProgress>) -> Unit = {},
    private val onNetworkPrefs: (Settings) -> Unit = onSettings,
    private val onNodeStatus: (Status, String?) -> Unit = { _, _ -> },
) : TvLinkingAndSyncStateCallbacks {
    override fun currentSettings() = getSettings()
    override fun currentStatus() = getStatus()
    override fun currentWatchHistory() = getWatchHistory()
    override fun isVaultLocked() = false
    override fun isVaultConfigured() = false
    override fun sessionVaultKey(): String? = null
    override fun guestDataSummary() = guestSummary
    override fun defaultDeviceName() = "Living Room TV"
    override fun onSettingsUpdated(next: Settings) = onSettings(next)
    override fun onWatchHistoryUpdated(next: Map<String, WatchProgress>) = onWatchHistory(next)
    override fun onNetworkPrefsAppliedLocally(next: Settings) = onNetworkPrefs(next)
    override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) = onNodeStatus(status, apiUrl)
    override suspend fun onLinkedStateApplied(
        verifiedChannelKey: String, settings: Settings, status: Status, identity: IdentityInfo,
        syncStatus: AccountSyncStatus, entries: List<Entry>, newState: TvFirstRunState,
    ) {}
}

internal open class FakeFirstRunAccountActionsHost(
    private val getSettings: () -> Settings,
    private val getStatus: () -> Status?,
    private val getWatchHistory: () -> Map<String, WatchProgress>,
    private val onSettings: (Settings) -> Unit = {},
    private val onNodeStatus: (Status, String?) -> Unit = { _, _ -> },
) : TvFirstRunAccountActionsHost {
    override fun isVaultLocked() = false
    override fun defaultDeviceName() = "Living Room TV"
    override fun currentSettings() = getSettings()
    override fun currentStatus() = getStatus()
    override fun currentWatchHistory() = getWatchHistory()
    override fun localOwnPublishedEntryCount() = 0
    override suspend fun ensureVault() {}
    override suspend fun startStandaloneNodeAndReceiver(settings: Settings, deviceName: String): Pair<Status, String?> = fakeTvStatus() to null
    override suspend fun migrateLocalLibrary() {}
    override suspend fun accountPut(key: String, value: JSONObject) {}
    override suspend fun openChannelUri(uri: String) {}
    override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) = onNodeStatus(status, apiUrl)
    override fun onSettingsUpdated(next: Settings) = onSettings(next)
    override fun onAccountEpochBumped() {}
    override fun onNavigateHome() {}
    override fun onNotice(message: String) {}
    override fun onRefreshCore() {}
    override fun onSyncFromAccount() {}
}

internal open class FakeRemoteVideoController(private val onStop: () -> Unit = {}) : TvRemoteVideoController {
    override fun play() {}
    override fun pause() {}
    override fun togglePlay() {}
    override fun seekTo(positionMs: Long) {}
    override fun skipBy(deltaMs: Long) {}
    override fun selectAudio(stream: Int) {}
    override fun selectSubtitle(stream: Int) {}
    override fun stop() = onStop()
    override fun showHud() {}
}

internal fun newFakeReceiverWorker(
    ctx: Context,
    transport: EngineTransport,
    available: StateFlow<Boolean> = MutableStateFlow(true),
    canWakeForCast: (() -> Boolean)? = null,
): ReceiverWorker {
    val unsafe = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null)
    val worker = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
        .invoke(unsafe, ReceiverWorker::class.java) as ReceiverWorker
    fun set(name: String, value: Any) =
        ReceiverWorker::class.java.getDeclaredField(name).apply { isAccessible = true }.set(worker, value)
    set("appContext", ctx)
    set("scope", CoroutineScope(SupervisorJob() + Dispatchers.Default))
    set("lifecycle", Executors.newSingleThreadExecutor().asCoroutineDispatcher())
    set("ready", CompletableDeferred<Any?>())
    set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = transport, autoRead = true, available = available))
    if (canWakeForCast != null) set("canWakeForCast", canWakeForCast)
    return worker
}

internal class LoopbackStubServer(
    private val contentType: String = "application/json",
    private val bodyProvider: () -> ByteArray,
) : AutoCloseable {
    private val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    val port: Int get() = server.localPort
    val url: String get() = "http://127.0.0.1:$port"
    private val thread = Thread {
        while (!server.isClosed) {
            try {
                server.accept().use { sock ->
                    val reader = sock.getInputStream().bufferedReader()
                    while (!reader.readLine().isNullOrEmpty()) Unit
                    val body = bodyProvider()
                    val header = "HTTP/1.1 200 OK\r\nContent-Type: $contentType\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
                    sock.getOutputStream().apply { write(header.toByteArray(Charsets.US_ASCII)); write(body); flush() }
                }
            } catch (_: Exception) {
                break
            }
        }
    }.apply { isDaemon = true; start() }

    override fun close() {
        runCatching { server.close() }
        thread.join(1_000)
    }
}
