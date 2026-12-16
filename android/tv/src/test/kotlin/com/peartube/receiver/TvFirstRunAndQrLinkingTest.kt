package com.peartube.receiver

import com.peartube.app.AccountNetworkPrefs
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.app.WatchProgress
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

private class FirstRunFakeTransport(
    private val responder: (method: String, params: JSONObject) -> Any?,
) : EngineTransport {
    val calls = mutableListOf<Pair<String, JSONObject>>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val method = req.getString("method")
        val params = req.optJSONObject("params") ?: JSONObject()
        calls += method to params
        val result = responder(method, params)
        val resp = JSONObject().put("id", id).put("result", result ?: JSONObject.NULL)
        incoming.trySend(resp.toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun emitEvent(event: JSONObject) {
        incoming.trySend(event.toString())
    }

    fun close() {
        incoming.close()
    }
}

private class AsyncFirstRunFakeTransport(
    private val scope: CoroutineScope,
    private val responder: suspend (method: String, params: JSONObject) -> Any?,
) : EngineTransport {
    val calls = java.util.Collections.synchronizedList(mutableListOf<Pair<String, JSONObject>>())
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val method = req.getString("method")
        val params = req.optJSONObject("params") ?: JSONObject()
        calls += method to params
        scope.launch {
            val result = responder(method, params)
            val resp = JSONObject().put("id", id).put("result", result ?: JSONObject.NULL)
            incoming.trySend(resp.toString())
        }
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun close() {
        incoming.close()
    }
}

private fun fakeStatus(
    channel: String,
    guest: Boolean = false,
    storageDir: String = "",
): Status = Status(
    tracker = if (guest) "" else channel,
    channel = if (guest) "" else channel,
    writer = "1".repeat(64),
    writable = !guest,
    guest = guest,
    blobs = "2".repeat(64),
    blobBytes = 0L,
    peers = 1L,
    lanPeers = 1L,
    routes = TrafficRoutes.Empty,
    lan = null,
    apiUrl = "http://127.0.0.1:18500",
    storageDir = storageDir,
)

class TvFirstRunAndQrLinkingTest {
    @Test
    fun canonicalNodeIdentityWithEmptySettingsResolvesExistingAndIgnoresLegacyDirs(): Unit = runBlocking {
        val internalDir = Files.createTempDirectory("pt-tv-internal-").toFile()
        val externalPeerSeed = Files.createTempDirectory("pt-tv-external-seed-").toFile()
        try {
            // Legacy external directory is ignored under the canonical single-store layout.
            File(externalPeerSeed, "identity.json").writeText(
                JSONObject().put("founded", "e".repeat(64)).toString(),
            )
            val transport = FirstRunFakeTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-canonical")
                        .put("name", "PearTube TV")
                        .put("apiUrl", "http://127.0.0.1:18600")
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(
                storeDir = internalDir,
                transport = transport,
                pickPeerDir = { File(internalDir, "cast").apply { mkdirs() } },
                listExternalPeerDirs = { listOf(externalPeerSeed) },
                autoRead = true,
            )

            assertFalse(session.hasExistingIdentityOnDisk())

            // Persisted identity in the canonical `node/` directory resolves Standalone.
            val nodeDir = File(internalDir, "node").apply { mkdirs() }
            File(nodeDir, "identity.json").writeText(
                JSONObject().put("founded", "e".repeat(64)).toString(),
            )
            assertTrue(session.hasExistingIdentityOnDisk())
            assertFalse(session.hasLinkedAccountStorage())
            val resolvedMode = TvFirstRunLogic.resolveInitialAccountMode(
                persisted = TvPersistedAccountChoice(),
                settings = Settings(),
                hasLinkedStorage = session.hasLinkedAccountStorage(),
                hasExistingIdentityOnDisk = session.hasExistingIdentityOnDisk(),
            )
            assertEquals(TvAccountMode.Standalone, resolvedMode)
            assertFalse(TvFirstRunLogic.shouldBootAsGuest(resolvedMode))

            session.ensureStarted(
                name = "PearTube TV",
                openAuth = true,
                settings = Settings(),
                guest = TvFirstRunLogic.shouldBootAsGuest(resolvedMode),
            )
            val recCall = transport.calls.first { it.first == "receiverStart" }
            assertEquals(File(internalDir, "cast").path, recCall.second.getString("peerStorage"))
            assertFalse(recCall.second.optBoolean("guest", false))

            transport.close()
        } finally {
            internalDir.deleteRecursively()
            externalPeerSeed.deleteRecursively()
        }
    }

    @Test
    fun freshInstallBootsUnsetInGuestModeAndPersistedChoiceRoundTrips() {
        val freshMode = TvFirstRunLogic.resolveInitialAccountMode(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertEquals(TvAccountMode.Unset, freshMode)
        assertTrue(TvFirstRunLogic.shouldBootAsGuest(freshMode))

        val dir = Files.createTempDirectory("pt-tv-mode-").toFile()
        try {
            val saved = TvPersistedAccountChoice(
                mode = TvAccountMode.Linked,
                accountName = "Phone",
                hasKeptGuestData = true,
                hasPendingGuestImport = true,
                linkedStorageDir = "/data/tv/linked-store",
                linkedChannelKey = "f".repeat(64),
            )
            TvPersistedAccountChoice.save(dir, saved)
            assertEquals(saved, TvPersistedAccountChoice.load(dir))
            assertNull(TvPersistedAccountChoice.fromJson(JSONObject().put("mode", "linking")).mode)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun s4ReopenSuppressesAutoMigrationVerifiesActualIdentityAndFailsOnMismatchOrLibraryError(): Unit = runBlocking {
        val expectedChannel = "a".repeat(64)
        val wrongChannel = "b".repeat(64)
        val expectedAccount = "c".repeat(64)
        val wrongAccount = "d".repeat(64)
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"

        // Case A: mismatched channel -> fails S4, never reaches Linked
        run {
            val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
            var reopenKeepStorage: Boolean? = null
            var reopenSkipAutoMigrate: Boolean? = null
            val reopened = CompletableDeferred<Unit>()
            val host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true)
                override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 2)
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                    PairStatus(active = true, mode = "candidate", sessionId = "sess-a", qrPayload = qr, expiresAt = 999_999L)
                override suspend fun pairCancel(reason: String) = PairStatus()
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ): Pair<Status, String?> {
                    reopenKeepStorage = keepCurrentStorage
                    reopenSkipAutoMigrate = skipAutoMigrate
                    reopened.complete(Unit)
                    return fakeStatus(wrongChannel, guest = false) to "http://127.0.0.1:18500"
                }
                override suspend fun fetchStatus() = fakeStatus(wrongChannel, guest = false)
                override suspend fun fetchIdentity() = IdentityInfo(channel = wrongChannel)
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {}
            }
            val controller = TvCandidateLinkingController(this, stateFlow, host)
            controller.startLinkCandidate()
            withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-a",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            withTimeout(5_000L) { reopened.await() }
            val failed = withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
            }
            assertEquals(true, reopenKeepStorage)
            assertEquals(true, reopenSkipAutoMigrate)
            assertEquals(TvAccountMode.Linking, failed.accountMode)
            assertEquals("channel_mismatch", (failed.activeStep as TvFirstRunStep.Finishing).failure?.reason)
        }

        // Case B: mismatched accountKey -> fails S4
        val accMismatch = TvFirstRunLogic.verifyReopenedLinkedState(
            expectedChannelKey = expectedChannel,
            expectedAccountKey = expectedAccount,
            reopenedStatus = fakeStatus(expectedChannel, guest = false),
            reopenedIdentity = IdentityInfo(channel = expectedChannel),
            reopenedSyncStatus = AccountSyncStatus(open = true, accountKey = wrongAccount),
            libraryLoaded = true,
        )
        assertFalse(accMismatch.ok)
        assertEquals("account_mismatch", accMismatch.failureReason)

        // Case C: library refresh throws -> fails S4 (never swallowed as empty library)
        run {
            val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
            val host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true)
                override fun guestDataSummary() = TvGuestDataSummary()
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                    PairStatus(active = true, mode = "candidate", sessionId = "sess-c", qrPayload = qr, expiresAt = 999_999L)
                override suspend fun pairCancel(reason: String) = PairStatus()
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ) = fakeStatus(expectedChannel, guest = false) to "http://127.0.0.1:18500"
                override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false)
                override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                override suspend fun fetchLibraryEntries(): List<Entry> = throw IllegalStateException("search_failed")
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {}
            }
            val controller = TvCandidateLinkingController(this, stateFlow, host)
            controller.startLinkCandidate()
            withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-c",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            val failed = withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
            }
            assertEquals("search_failed", (failed.activeStep as TvFirstRunStep.Finishing).failure?.reason)
            assertEquals(TvAccountMode.Linking, failed.accountMode)
        }

        // Case D: exact channel + account + library load succeed -> S5 Linked -> S6 GuestDataPrompt
        run {
            val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
            var verifiedCount = 0
            val host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true)
                override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 3, sourcesCount = 1)
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                    PairStatus(active = true, mode = "candidate", sessionId = "sess-d", qrPayload = qr, expiresAt = 999_999L)
                override suspend fun pairCancel(reason: String) = PairStatus()
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ) = fakeStatus(expectedChannel, guest = false) to "http://127.0.0.1:18500"
                override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false)
                override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {
                    verifiedCount++
                }
            }
            val controller = TvCandidateLinkingController(this, stateFlow, host)
            controller.startLinkCandidate()
            withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-d",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    inviterName = "Phone",
                    reopenNeeded = true,
                ),
            )
            val linkedState = withTimeout(2_000L) {
                stateFlow.first { it.activeStep is TvFirstRunStep.Linked }
            }
            assertEquals(TvAccountMode.Linked, linkedState.accountMode)
            assertEquals(1, verifiedCount)

            val promptState = TvFirstRunLogic.onContinueFromLinked(
                linkedState,
                TvGuestDataSummary(watchedCount = 3, sourcesCount = 1),
            )
            assertEquals(
                listOf("3 watched titles", "1 source"),
                (promptState.activeStep as TvFirstRunStep.GuestDataPrompt).summary.nonZeroLines(),
            )
            val failedImport = TvFirstRunLogic.onImportGuestDataFailed(
                TvFirstRunLogic.onImportGuestDataStarted(promptState),
            )
            assertEquals(
                "Couldn't add your guest history. It's still on this TV.",
                (failedImport.activeStep as TvFirstRunStep.GuestDataPrompt).error,
            )
            val kept = TvFirstRunLogic.onKeepGuestDataSeparate(promptState)
            assertTrue(kept.hasKeptGuestData)
            assertNull(kept.activeStep)
        }
    }

    @Test
    fun tvBackAndNewCodeInvalidateInFlightPairStartAndDropStaleEvents(): Unit = runBlocking {
        val qr1 = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"1".repeat(64)}"
        val qr2 = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"2".repeat(64)}"
        val cancelGate = CompletableDeferred<Unit>()
        val cancelEntered = CompletableDeferred<Unit>()
        var pairStartCalls = 0
        var reopenCalls = 0

        val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = fakeStatus("", guest = true)
            override fun guestDataSummary() = TvGuestDataSummary()
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                pairStartCalls++
                return PairStatus(
                    active = true,
                    mode = "candidate",
                    sessionId = "sess-$pairStartCalls",
                    qrPayload = if (pairStartCalls == 1) qr1 else qr2,
                    expiresAt = 999_999L,
                )
            }
            override suspend fun pairCancel(reason: String): PairStatus {
                if (reason == "replaced" && !cancelEntered.isCompleted) {
                    cancelEntered.complete(Unit)
                    withTimeout(5_000L) { cancelGate.await() }
                }
                return PairStatus()
            }
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> {
                reopenCalls++
                return fakeStatus("a".repeat(64)) to null
            }
            override suspend fun fetchStatus() = fakeStatus("a".repeat(64))
            override suspend fun fetchIdentity() = IdentityInfo(channel = "a".repeat(64))
            override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = "c".repeat(64))
            override suspend fun fetchLibraryEntries() = emptyList<Entry>()
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) {}
        }

        val controller = TvCandidateLinkingController(this, stateFlow, host)
        try {
            // 1. Start linking -> suspend inside pairCancel("replaced") -> press Back -> resume.
            // Old coroutine MUST NOT issue pairStart or reopen S2.
            controller.startLinkCandidate()
            withTimeout(5_000L) { cancelEntered.await() }
            controller.cancelLinkCandidate()
            assertEquals(TvAccountMode.Guest, stateFlow.value.accountMode)
            assertNull(stateFlow.value.activeStep)
            cancelGate.complete(Unit)

            // 2. Start a fresh attempt -> becomes Waiting with sessionId "sess-1" (first actual pairStart).
            controller.startLinkCandidate()
            val waiting = withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            assertEquals(1, pairStartCalls)
            assertEquals("sess-1", waiting.activeSessionId)

            // 3. Stale `linked` event from a different sessionId MUST be dropped with zero side effects.
            controller.handlePairEvent(
                PairEvent(type = "linked", sessionId = "sess-stale", channelKey = "a".repeat(64), reopenNeeded = true),
            )
            assertEquals("sess-1", stateFlow.value.activeSessionId)
            assertEquals(TvLinkQrSubState.Waiting, (stateFlow.value.activeStep as TvFirstRunStep.ShowQr).subState)
            assertEquals(0, reopenCalls)
        } finally {
            cancelGate.complete(Unit)
        }
    }

    @Test
    fun s4TimeoutIsImmediatelyTerminalWithoutPairCancelAndIgnoresLateLinkedEvents(): Unit = runBlocking {
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"1".repeat(64)}"
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
        val reopenStarted = CompletableDeferred<Unit>()
        val reopenBlocked = CompletableDeferred<Unit>()
        val reopenCancelled = CompletableDeferred<Boolean>()
        val watchdogTrigger = CompletableDeferred<Unit>()
        val watchdogFinished = CompletableDeferred<Unit>()
        val pairCancelBlocked = CompletableDeferred<Unit>()
        var reopenFixtureTimedOut = false
        var pairCancelDuringTimeoutCalls = 0
        var reopenCalls = 0
        var verifiedCalls = 0
        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = fakeStatus("", guest = true)
            override fun guestDataSummary() = TvGuestDataSummary()
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                PairStatus(active = true, mode = "candidate", sessionId = "sess-t", qrPayload = qr, expiresAt = 999_999L)
            override suspend fun pairCancel(reason: String): PairStatus {
                if (reason == "timeout") {
                    pairCancelDuringTimeoutCalls++
                    // Bounded and released in finally so any regression fails cleanly without hanging runBlocking.
                    withTimeout(5_000L) { pairCancelBlocked.await() }
                }
                return PairStatus()
            }
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> {
                reopenCalls++
                return fakeStatus(expectedChannel) to null
            }
            // The watchdog runs once the node has reopened: block the first post-reopen fetch instead.
            override suspend fun fetchStatus(): Status {
                if (!reopenStarted.isCompleted) reopenStarted.complete(Unit)
                try {
                    withTimeout(5_000L) { reopenBlocked.await() }
                } catch (e: TimeoutCancellationException) {
                    reopenFixtureTimedOut = true
                    reopenCancelled.completeExceptionally(e)
                    throw e
                } catch (e: CancellationException) {
                    if (!reopenCancelled.isCompleted) reopenCancelled.complete(true)
                    throw e
                }
                return fakeStatus(expectedChannel)
            }
            override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
            override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
            override suspend fun fetchLibraryEntries() = emptyList<Entry>()
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) {
                verifiedCalls++
            }
        }

        val controller = TvCandidateLinkingController(
            scope = this,
            stateFlow = stateFlow,
            host = host,
            awaitFinishingTimeout = { withTimeout(5_000L) { watchdogTrigger.await() } },
            onFinishingWatchdogFinished = { watchdogFinished.complete(Unit) },
        )
        try {
            controller.startLinkCandidate()
            withTimeout(5_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-t",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            withTimeout(5_000L) { reopenStarted.await() }
            controller.onBackFromFinishing()
            assertEquals(
                "Linking is almost done. Please wait.",
                (stateFlow.value.activeStep as TvFirstRunStep.Finishing).backWaitNote,
            )

            // Fire the finishing timeout watchdog deterministically AFTER reopenStarted is reached.
            watchdogTrigger.complete(Unit)
            withTimeout(5_000L) { watchdogFinished.await() }
            val timedOut = withTimeout(5_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
            }
            assertTrue(withTimeout(5_000L) { reopenCancelled.await() })
            assertFalse(reopenFixtureTimedOut)
            val failure = (timedOut.activeStep as TvFirstRunStep.Finishing).failure
            assertEquals(0, pairCancelDuringTimeoutCalls)
            assertEquals("", timedOut.activeSessionId)
            assertEquals(true, failure?.timedOut)
            assertEquals(false, failure?.rolledBack)
            assertEquals(
                "Linking didn't finish. Restart PearTube on this TV, then try again.",
                failure?.userMessage,
            )

            // Late linked/progress event for the timed-out session MUST be unconditionally ignored.
            reopenBlocked.complete(Unit)
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-t",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            assertEquals(1, reopenCalls)
            assertEquals(0, verifiedCalls)
            assertEquals(TvAccountMode.Linking, stateFlow.value.accountMode)
            assertEquals(true, (stateFlow.value.activeStep as TvFirstRunStep.Finishing).failure?.timedOut)

            // Contrast: explicit engine-confirmed rolledBack = true shows the rollback message.
            val engineRolledBack = TvFirstRunLogic.onPairEvent(
                TvFirstRunState(
                    accountMode = TvAccountMode.Linking,
                    activeSessionId = "sess-rb",
                    activeStep = TvFirstRunStep.Finishing(sessionId = "sess-rb", stage = TvLinkingFinishStage.CheckingChannel),
                ),
                PairEvent(
                    type = "failed",
                    sessionId = "sess-rb",
                    step = "verifying",
                    reason = "channel_mismatch",
                    rolledBack = true,
                ),
            )
            assertEquals(
                "Linking didn't finish. This TV is back the way it was.",
                (engineRolledBack.activeStep as TvFirstRunStep.Finishing).failure?.userMessage,
            )
        } finally {
            watchdogTrigger.complete(Unit)
            reopenBlocked.complete(Unit)
            pairCancelBlocked.complete(Unit)
        }
    }

    @Test
    fun aReopenThatOutlastsTheWatchdogDoesNotFailTheLink(): Unit = runBlocking {
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"1".repeat(64)}"
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
        var verifiedCalls = 0
        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = fakeStatus("", guest = true)
            override fun guestDataSummary() = TvGuestDataSummary()
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                PairStatus(active = true, mode = "candidate", sessionId = "sess-slow", qrPayload = qr, expiresAt = 999_999L)
            override suspend fun pairCancel(reason: String) = PairStatus()
            // Closing the guest node waits for a running blob copy: the reopen outlasts the watchdog.
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> {
                delay(1_500L)
                return fakeStatus(expectedChannel) to null
            }
            override suspend fun fetchStatus() = fakeStatus(expectedChannel)
            override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
            override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
            override suspend fun fetchLibraryEntries() = emptyList<Entry>()
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) {
                verifiedCalls++
            }
        }
        val controller = TvCandidateLinkingController(
            scope = this,
            stateFlow = stateFlow,
            host = host,
            finishingTimeoutMs = 500L,
        )
        controller.startLinkCandidate()
        withTimeout(5_000L) {
            stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
        }
        val event = PairEvent(
            sessionId = "sess-slow",
            channelKey = expectedChannel,
            accountKey = expectedAccount,
            reopenNeeded = true,
        )
        controller.handlePairEvent(event.copy(type = "verifying"))
        controller.handlePairEvent(event.copy(type = "linked"))
        val done = withTimeout(5_000L) {
            stateFlow.first {
                it.accountMode == TvAccountMode.Linked || (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null
            }
        }
        assertNull((done.activeStep as? TvFirstRunStep.Finishing)?.failure)
        assertEquals(TvAccountMode.Linked, done.accountMode)
        assertEquals(1, verifiedCalls)
    }

    @Test
    fun competingDirectoryColdRestartPersistsAndReopensExactLinkedStoreAndSuppressesAutoMigrate(): Unit = runBlocking {
        val tempRoot = Files.createTempDirectory("pt-tv-competing-store-").toFile()
        val committedStore = File(tempRoot, "committed-linked-store").apply { mkdirs() }
        val castDir = File(tempRoot, "cast").apply { mkdirs() }
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        try {
            // Create competing stores under trackers/<channel> and trackers/channels-v2.
            File(tempRoot, "trackers/$expectedChannel/corestore").mkdirs()
            File(tempRoot, "trackers/channels-v2/corestore").mkdirs()

            val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
            val lifecycleOrder = mutableListOf<String>()
            var trackerWritten = false
            var persistedState: TvFirstRunState? = null
            val host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true, storageDir = committedStore.path)
                override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 2)
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                    PairStatus(active = true, mode = "candidate", sessionId = "sess-store", qrPayload = qr, expiresAt = 999_999L)
                override suspend fun pairCancel(reason: String) = PairStatus()
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ): Pair<Status, String?> {
                    // During S4, remote network preference reopen MUST be deferred until S4 settles.
                    assertTrue(TvFirstRunLogic.shouldDeferRemoteNetworkReopen(stateFlow.value))
                    assertTrue(TvFirstRunLogic.resolveNodeReopenOptions(stateFlow.value, hasPendingGuestData = true).deferReopen)
                    return fakeStatus(expectedChannel, guest = false, storageDir = committedStore.path) to "http://127.0.0.1:18500"
                }
                override suspend fun fetchStatus() =
                    fakeStatus(expectedChannel, guest = false, storageDir = committedStore.path)
                override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                override suspend fun persistLinkedChoice(
                    newState: TvFirstRunState,
                    guestDataSummary: TvGuestDataSummary,
                    commitGate: TvFinishingCommitGate,
                ): Boolean {
                    // Store pin + channel key + pending S6 guard MUST be durably persisted BEFORE S5 Linked UI and BEFORE writing tracker.
                    assertTrue(stateFlow.value.activeStep is TvFirstRunStep.Finishing)
                    assertFalse(trackerWritten)
                    lifecycleOrder += "persistLinkedChoice"
                    persistedState = newState
                    if (!commitGate.tryBeginCommit()) return false
                    TvPersistedAccountChoice.save(
                        castDir,
                        TvPersistedAccountChoice(
                            mode = newState.accountMode,
                            accountName = newState.accountName,
                            hasKeptGuestData = newState.hasKeptGuestData,
                            hasPendingGuestImport = newState.hasPendingGuestImport,
                            linkedStorageDir = newState.linkedStorageDir,
                            linkedChannelKey = newState.linkedChannelKey,
                        ),
                    )
                    commitGate.markCommitted()
                    return true
                }
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {
                    assertTrue(stateFlow.value.activeStep is TvFirstRunStep.Linked)
                    trackerWritten = true
                    lifecycleOrder += "onLinkedVerified"
                }
            }

            val controller = TvCandidateLinkingController(this, stateFlow, host)
            controller.startLinkCandidate()
            withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-store",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            val linkedState = withTimeout(2_000L) {
                stateFlow.first { it.activeStep is TvFirstRunStep.Linked }
            }
            assertEquals(listOf("persistLinkedChoice", "onLinkedVerified"), lifecycleOrder)
            assertEquals(committedStore.path, linkedState.linkedStorageDir)
            assertEquals(committedStore.path, persistedState?.linkedStorageDir)
            assertEquals(expectedChannel, linkedState.linkedChannelKey)
            assertEquals(expectedChannel, persistedState?.linkedChannelKey)
            assertTrue(linkedState.hasPendingGuestImport)

            // Post-S4 network reopen helper must NOT defer, MUST pass linkedStorageDir, and MUST suppress auto-migrate.
            val postS4Reopen = TvFirstRunLogic.resolveNodeReopenOptions(linkedState, hasPendingGuestData = true)
            assertFalse(postS4Reopen.deferReopen)
            assertEquals(committedStore.path, postS4Reopen.storageDirOverride)
            assertTrue(postS4Reopen.skipAutoMigrate)

            // Auto-migrate MUST stay suppressed during S5 (pending S6), S6 prompt, cold restart with pending guest data, and Keep separate.
            assertTrue(TvFirstRunLogic.shouldSkipAutoMigrate(linkedState, hasPendingGuestData = true))
            val s6Prompt = TvFirstRunLogic.onContinueFromLinked(linkedState, TvGuestDataSummary(watchedCount = 2))
            assertTrue(TvFirstRunLogic.shouldSkipAutoMigrate(s6Prompt, hasPendingGuestData = true))
            val keptSeparate = TvFirstRunLogic.onKeepGuestDataSeparate(s6Prompt)
            assertTrue(TvFirstRunLogic.shouldSkipAutoMigrate(keptSeparate, hasPendingGuestData = false))
            assertTrue(TvFirstRunLogic.shouldShowGuestImportInAccount(keptSeparate, TvGuestDataSummary(watchedCount = 2)))
            val imported = TvFirstRunLogic.onImportGuestDataSucceeded(s6Prompt)
            assertFalse(TvFirstRunLogic.shouldSkipAutoMigrate(imported, hasPendingGuestData = false))
            assertFalse(TvFirstRunLogic.shouldShowGuestImportInAccount(imported, TvGuestDataSummary(watchedCount = 2)))

            // Simulate cold restart while S5/S6 was still pending AND settings.json still holds the OLD standalone tracker!
            val staleStandaloneTracker = "9".repeat(64)
            val staleDiskSettings = Settings(tracker = staleStandaloneTracker)
            val reloaded = TvPersistedAccountChoice.load(castDir)
            val coldState = TvFirstRunLogic.initialState(
                persisted = reloaded,
                settings = staleDiskSettings,
                hasLinkedStorage = true,
                hasExistingIdentityOnDisk = true,
            )
            assertEquals(TvAccountMode.Linked, coldState.accountMode)
            assertEquals(committedStore.path, coldState.linkedStorageDir)
            assertEquals(expectedChannel, coldState.linkedChannelKey)
            assertTrue(coldState.hasPendingGuestImport)
            assertFalse(coldState.hasKeptGuestData)
            // Account MUST still expose "Guest history on this TV" -> Add to my account and suppress auto-migrate.
            assertTrue(TvFirstRunLogic.shouldShowGuestImportInAccount(coldState, TvGuestDataSummary(watchedCount = 2)))
            val coldReopen = TvFirstRunLogic.resolveNodeReopenOptions(coldState, hasPendingGuestData = false)
            assertFalse(coldReopen.deferReopen)
            assertEquals(committedStore.path, coldReopen.storageDirOverride)
            assertTrue(coldReopen.skipAutoMigrate)
            val resolvedBootSettings = TvFirstRunLogic.resolveBootSettings(staleDiskSettings, coldState)
            assertEquals(expectedChannel, resolvedBootSettings.tracker)

            val transport = FirstRunFakeTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "start" -> JSONObject()
                        .put("guest", false)
                        .put("tracker", expectedChannel)
                        .put("channel", expectedChannel)
                        .put("writer", "1".repeat(64))
                        .put("writable", true)
                        .put("storageDir", committedStore.path)
                        .put("apiUrl", "http://127.0.0.1:18500")
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-linked")
                        .put("name", "PearTube TV")
                        .put("apiUrl", "http://127.0.0.1:18500")
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(storeDir = tempRoot, transport = transport, autoRead = true)
            session.ensureStarted(
                name = "PearTube TV",
                openAuth = true,
                settings = resolvedBootSettings,
                guest = TvFirstRunLogic.shouldBootAsGuest(coldState.accountMode),
                storageDirOverride = coldReopen.storageDirOverride,
                skipAutoMigrate = coldReopen.skipAutoMigrate,
            )
            val startCall = transport.calls.first { it.first == "start" }
            assertEquals(expectedChannel, startCall.second.getJSONObject("settings").getString("tracker"))
            assertEquals(committedStore.path, startCall.second.getString("storageDir"))
            assertFalse(startCall.second.getBoolean("guest"))
            assertTrue(startCall.second.getBoolean("skipAutoMigrate"))
            transport.close()

            // Persistence failure MUST fail S4 without ever advancing to S5 Linked or writing tracker.
            val failFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
            var failOnLinkedVerifiedCalls = 0
            val failingHost = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true, storageDir = committedStore.path)
                override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 2)
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                    PairStatus(active = true, mode = "candidate", sessionId = "sess-persist-fail", qrPayload = qr, expiresAt = 999_999L)
                override suspend fun pairCancel(reason: String) = PairStatus()
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ) = fakeStatus(expectedChannel, guest = false, storageDir = committedStore.path) to "http://127.0.0.1:18500"
                override suspend fun fetchStatus() =
                    fakeStatus(expectedChannel, guest = false, storageDir = committedStore.path)
                override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                override suspend fun persistLinkedChoice(
                    newState: TvFirstRunState,
                    guestDataSummary: TvGuestDataSummary,
                    commitGate: TvFinishingCommitGate,
                ): Boolean {
                    if (!commitGate.tryBeginCommit()) return false
                    commitGate.markCommitFailed()
                    throw IOException("disk_full")
                }
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {
                    failOnLinkedVerifiedCalls++
                }
            }
            val failController = TvCandidateLinkingController(this, failFlow, failingHost)
            failController.startLinkCandidate()
            withTimeout(2_000L) {
                failFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            failController.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-persist-fail",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            val failedPersist = withTimeout(2_000L) {
                failFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
            }
            assertEquals(TvAccountMode.Linking, failedPersist.accountMode)
            assertEquals("disk_full", (failedPersist.activeStep as TvFirstRunStep.Finishing).failure?.reason)
            assertEquals(0, failOnLinkedVerifiedCalls)
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun s4TimeoutDuringPersistLinkedChoiceNeverWritesLinkedChoiceToDiskAndCommitWinsAtomically(): Unit = runBlocking {
        val tempRoot = Files.createTempDirectory("pt-tv-atomic-s4-").toFile()
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        try {
            // Case 1: Timeout fires deterministically while persistLinkedChoice is blocked writing snapshot ->
            // tryBeginCommit() MUST return false and choice file MUST NOT be written.
            run {
                val castDirTimeout = File(tempRoot, "cast-timeout").apply { mkdirs() }
                val persistEntered = CompletableDeferred<Unit>()
                val fireTimeout1 = CompletableDeferred<Unit>()
                val watchdogFinished1 = CompletableDeferred<Unit>()
                val snapshotWriteGate = CompletableDeferred<Unit>()
                val gateAttemptedAfterTimeout = CompletableDeferred<Boolean>()
                var writeChoiceInvoked = false
                var verifiedAfterTimeout = 0
                val timeoutFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val timeoutHost = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 1)
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                        PairStatus(active = true, mode = "candidate", sessionId = "sess-race-1", qrPayload = qr, expiresAt = 999_999L)
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO + NonCancellable) {
                        persistEntered.complete(Unit)
                        withTimeout(5_000L) { snapshotWriteGate.await() }
                        val reserved = commitGate.tryBeginCommit()
                        if (reserved) {
                            writeChoiceInvoked = true
                            TvPersistedAccountChoice.save(
                                castDirTimeout,
                                TvPersistedAccountChoice(
                                    mode = newState.accountMode,
                                    accountName = newState.accountName,
                                    hasPendingGuestImport = newState.hasPendingGuestImport,
                                    linkedStorageDir = newState.linkedStorageDir,
                                    linkedChannelKey = newState.linkedChannelKey,
                                ),
                            )
                            commitGate.markCommitted()
                        }
                        gateAttemptedAfterTimeout.complete(reserved)
                        reserved
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {
                        verifiedAfterTimeout++
                    }
                }
                val timeoutController = TvCandidateLinkingController(
                    scope = this,
                    stateFlow = timeoutFlow,
                    host = timeoutHost,
                    awaitFinishingTimeout = { withTimeout(5_000L) { fireTimeout1.await() } },
                    onFinishingWatchdogFinished = { watchdogFinished1.complete(Unit) },
                )
                try {
                    timeoutController.startLinkCandidate()
                    withTimeout(2_000L) {
                        timeoutFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    timeoutController.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-race-1",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { persistEntered.await() }
                    fireTimeout1.complete(Unit)
                    withTimeout(2_000L) { watchdogFinished1.await() }
                    val timedOut = withTimeout(2_000L) {
                        timeoutFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure?.timedOut == true }
                    }
                    assertEquals(true, (timedOut.activeStep as TvFirstRunStep.Finishing).failure?.timedOut)
                    snapshotWriteGate.complete(Unit)
                    assertFalse(withTimeout(2_000L) { gateAttemptedAfterTimeout.await() })
                    assertFalse(writeChoiceInvoked)
                    assertNull(TvPersistedAccountChoice.load(castDirTimeout).mode)
                    assertEquals(0, verifiedAfterTimeout)
                } finally {
                    fireTimeout1.complete(Unit)
                    snapshotWriteGate.complete(Unit)
                }
            }

            // Case 2: Mirror race (fully deterministic, non-hanging!) — commitGate reserves Committing first,
            // watchdog fires while disk write is still paused OUTSIDE settlementLock; watchdog finishes its
            // settlement check and signals watchdogCompleted BEFORE disk gate is released, then disk write
            // completes and UI reaches S5 Linked.
            run {
                val castDirCommit = File(tempRoot, "cast-commit").apply { mkdirs() }
                val commitReserved = CompletableDeferred<Unit>()
                val fireTimeout2 = CompletableDeferred<Unit>()
                val watchdogCompleted = CompletableDeferred<Unit>()
                val releaseDiskWrite = CompletableDeferred<Unit>()
                val commitFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val commitHost = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary()
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                        PairStatus(active = true, mode = "candidate", sessionId = "sess-race-2", qrPayload = qr, expiresAt = 999_999L)
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO) {
                        if (!commitGate.tryBeginCommit()) return@withContext false
                        withContext(NonCancellable) {
                            commitReserved.complete(Unit)
                            withTimeout(5_000L) { releaseDiskWrite.await() }
                            TvPersistedAccountChoice.save(
                                castDirCommit,
                                TvPersistedAccountChoice(
                                    mode = newState.accountMode,
                                    accountName = newState.accountName,
                                    linkedStorageDir = newState.linkedStorageDir,
                                    linkedChannelKey = newState.linkedChannelKey,
                                ),
                            )
                            commitGate.markCommitted()
                            true
                        }
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {}
                }
                val commitController = TvCandidateLinkingController(
                    scope = this,
                    stateFlow = commitFlow,
                    host = commitHost,
                    awaitFinishingTimeout = { withTimeout(5_000L) { fireTimeout2.await() } },
                    onFinishingWatchdogFinished = { watchdogCompleted.complete(Unit) },
                )
                try {
                    commitController.startLinkCandidate()
                    withTimeout(2_000L) {
                        commitFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    commitController.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-race-2",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { commitReserved.await() }
                    // Fire timeout while disk I/O is still blocked — watchdog MUST evaluate settlement and return immediately.
                    fireTimeout2.complete(Unit)
                    withTimeout(2_000L) { watchdogCompleted.await() }
                    assertNull((commitFlow.value.activeStep as? TvFirstRunStep.Finishing)?.failure)

                    releaseDiskWrite.complete(Unit)
                    val committed = withTimeout(2_000L) {
                        commitFlow.first { it.activeStep is TvFirstRunStep.Linked }
                    }
                    assertEquals(TvAccountMode.Linked, commitFlow.value.accountMode)
                    assertTrue(commitFlow.value.activeStep is TvFirstRunStep.Linked)
                    assertEquals(TvAccountMode.Linked, TvPersistedAccountChoice.load(castDirCommit).mode)
                    assertEquals(expectedChannel, committed.linkedChannelKey)
                } finally {
                    fireTimeout2.complete(Unit)
                    releaseDiskWrite.complete(Unit)
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun cancelAndRestartRespectCommitReservationWinnerAndSupersedeOldPendingAttempt(): Unit = runBlocking {
        val tempRoot = Files.createTempDirectory("pt-tv-cancel-restart-").toFile()
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val qr1 = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        val qr2 = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"f".repeat(64)}"
        try {
            // 1. cancelLinkCandidate AFTER Committing is reserved -> commit wins on both disk and UI.
            run {
                val castDir = File(tempRoot, "cancel-after-commit").apply { mkdirs() }
                val reserved = CompletableDeferred<Unit>()
                val releaseDisk = CompletableDeferred<Unit>()
                var verifiedCalls = 0
                val flow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val host = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary()
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                        PairStatus(active = true, mode = "candidate", sessionId = "sess-c1", qrPayload = qr1, expiresAt = 999_999L)
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO) {
                        if (!commitGate.tryBeginCommit()) return@withContext false
                        withContext(NonCancellable) {
                            reserved.complete(Unit)
                            withTimeout(5_000L) { releaseDisk.await() }
                            TvPersistedAccountChoice.save(
                                castDir,
                                TvPersistedAccountChoice(
                                    mode = newState.accountMode,
                                    accountName = newState.accountName,
                                    linkedStorageDir = newState.linkedStorageDir,
                                    linkedChannelKey = newState.linkedChannelKey,
                                ),
                            )
                            commitGate.markCommitted()
                            true
                        }
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {
                        verifiedCalls++
                    }
                }
                val controller = TvCandidateLinkingController(this, flow, host)
                try {
                    controller.startLinkCandidate()
                    withTimeout(2_000L) {
                        flow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    controller.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-c1",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { reserved.await() }
                    assertFalse(controller.cancelLinkCandidate())
                    assertEquals(TvAccountMode.Linking, flow.value.accountMode)
                    assertTrue(flow.value.activeStep is TvFirstRunStep.Finishing)

                    releaseDisk.complete(Unit)
                    val linked = withTimeout(2_000L) { flow.first { it.activeStep is TvFirstRunStep.Linked } }
                    assertEquals(TvAccountMode.Linked, linked.accountMode)
                    assertEquals(TvAccountMode.Linked, TvPersistedAccountChoice.load(castDir).mode)
                    assertEquals(1, verifiedCalls)
                } finally {
                    releaseDisk.complete(Unit)
                }
            }

            // 2. cancelLinkCandidate BEFORE Committing -> cancel wins, persistLinkedChoice never writes to disk.
            run {
                val castDir = File(tempRoot, "cancel-before-commit").apply { mkdirs() }
                val persistEntered = CompletableDeferred<Unit>()
                val releaseSnapshot = CompletableDeferred<Unit>()
                val tryCommitResult = CompletableDeferred<Boolean>()
                var wroteDisk = false
                var verifiedCalls = 0
                val flow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val host = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 1)
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                        PairStatus(active = true, mode = "candidate", sessionId = "sess-c2", qrPayload = qr1, expiresAt = 999_999L)
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO + NonCancellable) {
                        persistEntered.complete(Unit)
                        withTimeout(5_000L) { releaseSnapshot.await() }
                        val reserved = commitGate.tryBeginCommit()
                        if (reserved) {
                            wroteDisk = true
                            TvPersistedAccountChoice.save(castDir, TvPersistedAccountChoice(mode = TvAccountMode.Linked))
                            commitGate.markCommitted()
                        }
                        tryCommitResult.complete(reserved)
                        reserved
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {
                        verifiedCalls++
                    }
                }
                val controller = TvCandidateLinkingController(this, flow, host)
                try {
                    controller.startLinkCandidate()
                    withTimeout(2_000L) {
                        flow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    controller.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-c2",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { persistEntered.await() }
                    assertTrue(controller.cancelLinkCandidate())
                    assertEquals(TvAccountMode.Guest, flow.value.accountMode)
                    assertNull(flow.value.activeStep)

                    releaseSnapshot.complete(Unit)
                    assertFalse(withTimeout(2_000L) { tryCommitResult.await() })
                    assertFalse(wroteDisk)
                    assertNull(TvPersistedAccountChoice.load(castDir).mode)
                    assertEquals(0, verifiedCalls)
                } finally {
                    releaseSnapshot.complete(Unit)
                }
            }

            // 3. startLinkCandidate AFTER Committing is reserved -> commit wins, finalizer is NOT cancelled.
            run {
                val castDir = File(tempRoot, "restart-after-commit").apply { mkdirs() }
                val reserved = CompletableDeferred<Unit>()
                val releaseDisk = CompletableDeferred<Unit>()
                var pairStartCalls = 0
                var verifiedCalls = 0
                val flow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val host = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary()
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                        pairStartCalls++
                        return PairStatus(active = true, mode = "candidate", sessionId = "sess-r1-$pairStartCalls", qrPayload = qr1, expiresAt = 999_999L)
                    }
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO) {
                        if (!commitGate.tryBeginCommit()) return@withContext false
                        withContext(NonCancellable) {
                            reserved.complete(Unit)
                            withTimeout(5_000L) { releaseDisk.await() }
                            TvPersistedAccountChoice.save(
                                castDir,
                                TvPersistedAccountChoice(
                                    mode = newState.accountMode,
                                    accountName = newState.accountName,
                                    linkedStorageDir = newState.linkedStorageDir,
                                    linkedChannelKey = newState.linkedChannelKey,
                                ),
                            )
                            commitGate.markCommitted()
                            true
                        }
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {
                        verifiedCalls++
                    }
                }
                val controller = TvCandidateLinkingController(this, flow, host)
                try {
                    assertTrue(controller.startLinkCandidate())
                    withTimeout(2_000L) {
                        flow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    val attemptBeforeRestart = flow.value.activeAttemptId
                    controller.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-r1-1",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { reserved.await() }
                    assertFalse(controller.startLinkCandidate())
                    assertEquals(attemptBeforeRestart, flow.value.activeAttemptId)
                    assertTrue(flow.value.activeStep is TvFirstRunStep.Finishing)

                    releaseDisk.complete(Unit)
                    val linked = withTimeout(2_000L) { flow.first { it.activeStep is TvFirstRunStep.Linked } }
                    assertEquals(TvAccountMode.Linked, linked.accountMode)
                    assertEquals(TvAccountMode.Linked, TvPersistedAccountChoice.load(castDir).mode)
                    assertEquals(1, pairStartCalls)
                    assertEquals(1, verifiedCalls)
                } finally {
                    releaseDisk.complete(Unit)
                }
            }

            // 4. startLinkCandidate BEFORE Committing -> old attempt is atomically superseded.
            run {
                val castDir = File(tempRoot, "restart-before-commit").apply { mkdirs() }
                val oldPersistEntered = CompletableDeferred<Unit>()
                val releaseOldWriter = CompletableDeferred<Unit>()
                val oldTryCommitResult = CompletableDeferred<Boolean>()
                var oldWroteDisk = false
                var pairStartCalls = 0
                val flow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
                val host = object : TvCandidateLinkingHost {
                    override fun isVaultLocked() = false
                    override fun defaultDeviceName() = "Living Room TV"
                    override fun currentSettings() = Settings()
                    override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
                    override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 1)
                    override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                        pairStartCalls++
                        return PairStatus(
                            active = true,
                            mode = "candidate",
                            sessionId = "sess-r2-$pairStartCalls",
                            qrPayload = if (pairStartCalls == 1) qr1 else qr2,
                            expiresAt = 999_999L,
                        )
                    }
                    override suspend fun pairCancel(reason: String) = PairStatus()
                    override suspend fun reopenLinkedNode(
                        settings: Settings,
                        deviceName: String,
                        keepCurrentStorage: Boolean,
                        skipAutoMigrate: Boolean,
                    ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
                    override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
                    override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
                    override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
                    override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                    override suspend fun persistLinkedChoice(
                        newState: TvFirstRunState,
                        guestDataSummary: TvGuestDataSummary,
                        commitGate: TvFinishingCommitGate,
                    ): Boolean = withContext(Dispatchers.IO + NonCancellable) {
                        oldPersistEntered.complete(Unit)
                        withTimeout(5_000L) { releaseOldWriter.await() }
                        val reserved = commitGate.tryBeginCommit()
                        if (reserved) {
                            oldWroteDisk = true
                            TvPersistedAccountChoice.save(castDir, TvPersistedAccountChoice(mode = TvAccountMode.Linked))
                            commitGate.markCommitted()
                        }
                        oldTryCommitResult.complete(reserved)
                        reserved
                    }
                    override suspend fun onLinkedVerified(
                        verifiedChannelKey: String,
                        settings: Settings,
                        status: Status,
                        identity: IdentityInfo,
                        syncStatus: AccountSyncStatus,
                        entries: List<Entry>,
                        newState: TvFirstRunState,
                    ) {}
                }
                val controller = TvCandidateLinkingController(this, flow, host)
                try {
                    assertTrue(controller.startLinkCandidate())
                    withTimeout(2_000L) {
                        flow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
                    }
                    val oldAttemptId = flow.value.activeAttemptId
                    controller.handlePairEvent(
                        PairEvent(
                            type = "linked",
                            sessionId = "sess-r2-1",
                            channelKey = expectedChannel,
                            accountKey = expectedAccount,
                            reopenNeeded = true,
                        ),
                    )
                    withTimeout(2_000L) { oldPersistEntered.await() }

                    assertTrue(controller.startLinkCandidate())
                    val restartedWaiting = withTimeout(2_000L) {
                        flow.first {
                            val step = it.activeStep as? TvFirstRunStep.ShowQr
                            step?.subState == TvLinkQrSubState.Waiting && it.activeAttemptId > oldAttemptId
                        }
                    }
                    assertEquals("sess-r2-2", restartedWaiting.activeSessionId)

                    releaseOldWriter.complete(Unit)
                    assertFalse(withTimeout(2_000L) { oldTryCommitResult.await() })
                    assertFalse(oldWroteDisk)
                    assertNull(TvPersistedAccountChoice.load(castDir).mode)
                    assertEquals("sess-r2-2", flow.value.activeSessionId)
                    assertEquals(TvLinkQrSubState.Waiting, (flow.value.activeStep as TvFirstRunStep.ShowQr).subState)
                } finally {
                    releaseOldWriter.complete(Unit)
                }
            }
        } finally {
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun postCommitOnLinkedVerifiedIsProtectedFromLateCancelAndRestartUntilExit(): Unit = runBlocking {
        val expectedChannel = "a".repeat(64)
        val expectedAccount = "c".repeat(64)
        val qr1 = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        val qr2 = "peartube://pair/${"B".repeat(64)}?m=c&pk=${"f".repeat(64)}"
        val onLinkedEntered = CompletableDeferred<Unit>()
        val releaseOnLinked = CompletableDeferred<Unit>()
        val onLinkedCompleted = CompletableDeferred<Boolean>()
        var pairStartCalls = 0
        var onLinkedCancelled = false
        val flow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Living Room TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = fakeStatus("", guest = true, storageDir = "/data/tv/store")
            override fun guestDataSummary() = TvGuestDataSummary()
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                pairStartCalls++
                return PairStatus(
                    active = true,
                    mode = "candidate",
                    sessionId = "sess-pc-$pairStartCalls",
                    qrPayload = if (pairStartCalls == 1) qr1 else qr2,
                    expiresAt = 999_999L,
                )
            }
            override suspend fun pairCancel(reason: String) = PairStatus()
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ) = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store") to "http://127.0.0.1:18500"
            override suspend fun fetchStatus() = fakeStatus(expectedChannel, guest = false, storageDir = "/data/tv/store")
            override suspend fun fetchIdentity() = IdentityInfo(channel = expectedChannel)
            override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true, accountKey = expectedAccount)
            override suspend fun fetchLibraryEntries() = emptyList<Entry>()
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) {
                onLinkedEntered.complete(Unit)
                try {
                    withTimeout(5_000L) { releaseOnLinked.await() }
                    onLinkedCompleted.complete(true)
                } catch (e: CancellationException) {
                    onLinkedCancelled = true
                    onLinkedCompleted.complete(false)
                    throw e
                }
            }
        }
        val controller = TvCandidateLinkingController(this, flow, host)
        try {
            assertTrue(controller.startLinkCandidate())
            withTimeout(2_000L) {
                flow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            controller.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-pc-1",
                    channelKey = expectedChannel,
                    accountKey = expectedAccount,
                    reopenNeeded = true,
                ),
            )
            // Wait until Linked is published AND onLinkedVerified is actively running.
            withTimeout(2_000L) { onLinkedEntered.await() }
            assertEquals(TvAccountMode.Linked, flow.value.accountMode)
            assertTrue(flow.value.activeStep is TvFirstRunStep.Linked)
            val attemptDuringPostCommit = flow.value.activeAttemptId

            // Both late cancel AND late restart MUST be refused while onLinkedVerified is still running!
            assertFalse(controller.cancelLinkCandidate())
            assertFalse(controller.startLinkCandidate())
            assertEquals(TvAccountMode.Linked, flow.value.accountMode)
            assertTrue(flow.value.activeStep is TvFirstRunStep.Linked)
            assertEquals(attemptDuringPostCommit, flow.value.activeAttemptId)
            assertFalse(onLinkedCancelled)

            // Release onLinkedVerified -> must complete cleanly without cancellation.
            releaseOnLinked.complete(Unit)
            assertTrue(withTimeout(2_000L) { onLinkedCompleted.await() })
            assertFalse(onLinkedCancelled)
            assertEquals(1, pairStartCalls)

            // Once onLinkedVerified has exited, a subsequent user-initiated startLinkCandidate() works normally.
            assertTrue(controller.startLinkCandidate())
            val nextWaiting = withTimeout(2_000L) {
                flow.first {
                    val step = it.activeStep as? TvFirstRunStep.ShowQr
                    step?.subState == TvLinkQrSubState.Waiting && it.activeSessionId == "sess-pc-2"
                }
            }
            assertEquals(TvAccountMode.Linking, nextWaiting.accountMode)
            assertEquals(2, pairStartCalls)
        } finally {
            releaseOnLinked.complete(Unit)
        }
    }

    @Test
    fun queuedAccountAReopenWaitingOnStartLockAbortsWithoutSendingStartWhenLinkingStarts(): Unit = runBlocking {
        val tempRoot = Files.createTempDirectory("pt-tv-startlock-guard-").toFile()
        val channelA = "1".repeat(64)
        val storeA = File(tempRoot, "store-a").apply { mkdirs() }.path
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"
        val holderInStart = CompletableDeferred<Unit>()
        val releaseHolder = CompletableDeferred<Unit>()
        val prefsA = AccountNetworkPrefs(
            privateRouting = true,
            relayThrough = listOf("relay-a.example"),
            bootstrap = listOf("bootstrap-a.example"),
        )
        val stateFlow = MutableStateFlow(
            TvFirstRunState(
                accountMode = TvAccountMode.Standalone,
                priorModeBeforeLinking = TvAccountMode.Standalone,
                linkedStorageDir = storeA,
                linkedChannelKey = channelA,
            ),
        )
        var currentSettings = Settings(tracker = channelA)
        var currentStatus: Status? = fakeStatus(channelA, guest = false, storageDir = storeA)
        val startCalls = java.util.Collections.synchronizedList(mutableListOf<JSONObject>())
        val transport = AsyncFirstRunFakeTransport(this) { method, params ->
            when (method) {
                "init" -> JSONObject().put("ok", true)
                "start" -> {
                    startCalls += params
                    if (startCalls.size == 1) {
                        holderInStart.complete(Unit)
                        withTimeout(5_000L) { releaseHolder.await() }
                    }
                    JSONObject()
                        .put("guest", false)
                        .put("tracker", channelA)
                        .put("channel", channelA)
                        .put("writer", "1".repeat(64))
                        .put("writable", true)
                        .put("storageDir", storeA)
                        .put("apiUrl", "http://127.0.0.1:18500")
                }
                "receiverStart" -> JSONObject()
                    .put("deviceId", "tv-a")
                    .put("name", "PearTube TV")
                    .put("apiUrl", "http://127.0.0.1:18500")
                "pairStart" -> JSONObject()
                    .put("active", true)
                    .put("mode", "candidate")
                    .put("sessionId", "sess-lock")
                    .put("qrPayload", qr)
                    .put("expiresAt", 999_999L)
                "pairCancel" -> JSONObject().put("active", false)
                else -> JSONObject()
            }
        }
        val session = ReceiverWorkletSession(storeDir = tempRoot, transport = transport, autoRead = true)
        val baseEngine = session.asLinkingEngine()
        val accountAReopenQueued = CompletableDeferred<Unit>()
        val candidatePairStartEntered = CompletableDeferred<Unit>()
        val observedEngine = object : TvLinkingEngine by baseEngine {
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
            ): Pair<Status, TvReceiverInfo> {
                accountAReopenQueued.complete(Unit)
                return baseEngine.startNodeAndReceiver(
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
            }

            override suspend fun pairStart(deviceName: String, ttlMs: Long?, mode: String): PairStatus {
                candidatePairStartEntered.complete(Unit)
                return baseEngine.pairStart(deviceName = deviceName, ttlMs = ttlMs, mode = mode)
            }
        }
        val wiring = TvLinkingAndSyncWiring(
            scope = this,
            firstRunState = stateFlow,
            engine = observedEngine,
            callbacks = object : TvLinkingAndSyncStateCallbacks {
                override fun currentSettings() = currentSettings
                override fun currentStatus() = currentStatus
                override fun currentWatchHistory() = emptyMap<String, WatchProgress>()
                override fun isVaultLocked() = false
                override fun isVaultConfigured() = false
                override fun sessionVaultKey(): String? = null
                override fun guestDataSummary() = TvGuestDataSummary()
                override fun defaultDeviceName() = "Living Room TV"
                override fun onSettingsUpdated(next: Settings) { currentSettings = next }
                override fun onWatchHistoryUpdated(next: Map<String, WatchProgress>) {}
                override fun onNetworkPrefsAppliedLocally(next: Settings) { currentSettings = next }
                override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) { currentStatus = status }
                override suspend fun onLinkedStateApplied(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {}
            },
        )
        try {
            // 1. Occupy ReceiverWorkletSession.startLock with an initial node start.
            val holderJob = launch {
                session.startNodeAndReceiver(
                    settings = currentSettings,
                    name = "Living Room TV",
                    guest = false,
                    storageDirOverride = storeA,
                )
            }
            withTimeout(5_000L) { holderInStart.await() }

            // 2. Queue Account A's mergeRemoteNetworkPrefs reopen waiting on startLock BEFORE Linking begins.
            val snapshotA = wiring.syncCoordinator.currentToken()
            val queuedAccountAReopenJob = launch {
                wiring.syncCoordinator.mergeRemoteNetworkPrefs(
                    prefs = prefsA,
                    snapshotToken = snapshotA,
                )
            }
            // Wait deterministically until Account A's reopen has entered startNodeAndReceiver and parked on startLock.
            withTimeout(5_000L) { accountAReopenQueued.await() }
            yield()

            // 3. Start Linking while Account A's reopen is queued on startLock -> bumps epoch & enters Linking.
            assertTrue(wiring.linkingController.startLinkCandidate())
            assertEquals(TvAccountMode.Linking, stateFlow.value.accountMode)

            // Wait deterministically until candidate pairStart has reached startLock, and assert pairStart
            // has NOT yet been sent over transport while the initial start holder still holds startLock!
            withTimeout(5_000L) { candidatePairStartEntered.await() }
            yield()
            assertFalse(transport.calls.any { it.first == "pairStart" })

            // 4. Release startLock holder: queued Account A reopen MUST abort inside startLock with ZERO start RPC,
            // and candidate pairStart MUST then acquire startLock and succeed cleanly!
            releaseHolder.complete(Unit)
            withTimeout(5_000L) { holderJob.join() }
            withTimeout(5_000L) { queuedAccountAReopenJob.join() }
            val waiting = withTimeout(5_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            assertEquals("sess-lock", waiting.activeSessionId)
            // Only the initial holder's `start` RPC was ever sent — Account A's queued reopen sent ZERO `start` RPC!
            assertEquals(1, startCalls.size)
            assertTrue(transport.calls.any { it.first == "pairStart" })
        } finally {
            releaseHolder.complete(Unit)
            transport.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun sharedProductionWiringDiscardsAccountASyncResumingFromOpenUriAfterS4LinksAccountB(): Unit = runBlocking {
        val tempRoot = Files.createTempDirectory("pt-tv-prod-wiring-").toFile()
        val channelA = "1".repeat(64)
        val channelB = "2".repeat(64)
        val accountBKey = "c".repeat(64)
        val storeA = File(tempRoot, "standalone-account-a").apply { mkdirs() }.path
        val storeB = File(tempRoot, "linked-account-b").apply { mkdirs() }.path
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"e".repeat(64)}"

        val stateFlow = MutableStateFlow(
            TvFirstRunState(
                accountMode = TvAccountMode.Standalone,
                priorModeBeforeLinking = TvAccountMode.Standalone,
                linkedStorageDir = storeA,
                linkedChannelKey = channelA,
            ),
        )
        var currentSettings = Settings(tracker = channelA)
        var currentStatus: Status? = fakeStatus(channelA, guest = false, storageDir = storeA)
        var currentWatchHistory: Map<String, WatchProgress> = emptyMap()
        val activeAccountIsB = java.util.concurrent.atomic.AtomicBoolean(false)

        val openUriAEntered = CompletableDeferred<Unit>()
        val openUriAGate = CompletableDeferred<Unit>()
        val postLinkDone = CompletableDeferred<Unit>()
        val appliedPrefsRecords = mutableListOf<Settings>()
        val startRpcCalls = java.util.Collections.synchronizedList(mutableListOf<JSONObject>())

        val transport = AsyncFirstRunFakeTransport(this) { method, params ->
            when (method) {
                "init" -> JSONObject().put("ok", true)
                "pairCancel" -> JSONObject().put("active", false)
                "pairStart" -> JSONObject()
                    .put("active", true)
                    .put("mode", "candidate")
                    .put("sessionId", "sess-prod-ab")
                    .put("qrPayload", qr)
                    .put("expiresAt", 999_999L)
                "start" -> {
                    startRpcCalls += params
                    val reqTracker = params.optJSONObject("settings")?.optString("tracker").orEmpty()
                    if (reqTracker == channelB) activeAccountIsB.set(true)
                    val activeCh = if (activeAccountIsB.get()) channelB else channelA
                    val activeStore = if (activeAccountIsB.get()) storeB else storeA
                    JSONObject()
                        .put("guest", false)
                        .put("tracker", activeCh)
                        .put("channel", activeCh)
                        .put("writer", "1".repeat(64))
                        .put("writable", true)
                        .put("storageDir", activeStore)
                        .put("apiUrl", "http://127.0.0.1:18500")
                }
                "receiverStart" -> JSONObject()
                    .put("deviceId", "tv-prod")
                    .put("name", "Living Room TV")
                    .put("apiUrl", "http://127.0.0.1:18500")
                "status" -> JSONObject()
                    .put("guest", false)
                    .put("tracker", if (activeAccountIsB.get()) channelB else channelA)
                    .put("channel", if (activeAccountIsB.get()) channelB else channelA)
                    .put("writer", "1".repeat(64))
                    .put("writable", true)
                    .put("storageDir", if (activeAccountIsB.get()) storeB else storeA)
                    .put("apiUrl", "http://127.0.0.1:18500")
                "identity" -> JSONObject()
                    .put("channel", if (activeAccountIsB.get()) channelB else channelA)
                "search" -> JSONArray()
                "vaultStatus" -> JSONObject().put("configured", false).put("locked", false)
                "accountSyncStatus" -> JSONObject()
                    .put("open", true)
                    .put("writable", true)
                    .put("accountKey", if (activeAccountIsB.get()) accountBKey else "a".repeat(64))
                "accountState" -> if (!activeAccountIsB.get()) {
                    JSONObject()
                        .put(
                            "sources",
                            JSONArray().put(
                                JSONObject().put("key", "3".repeat(64)).put("kind", "channel").put("alias", "Source A"),
                            ),
                        )
                        .put(
                            "watchHistory",
                            JSONObject().put(
                                "vid-a",
                                WatchProgress("vid-a", "id-a", 12_000L, 60_000L, 1_000L).json(),
                            ),
                        )
                        .put(
                            "networkPrefs",
                            JSONObject()
                                .put("privateRouting", true)
                                .put("relayThrough", JSONArray().put("relay-account-a.example"))
                                .put("bootstrap", JSONArray().put("bootstrap-a.example")),
                        )
                } else {
                    JSONObject()
                        .put("sources", JSONArray())
                        .put(
                            "watchHistory",
                            JSONObject().put(
                                "vid-b",
                                WatchProgress("vid-b", "id-b", 30_000L, 90_000L, 2_000L).json(),
                            ),
                        )
                        .put(
                            "networkPrefs",
                            JSONObject()
                                .put("privateRouting", false)
                                .put("relayThrough", JSONArray().put("relay-account-b.example"))
                                .put("bootstrap", JSONArray().put("bootstrap-b.example")),
                        )
                }
                "openUri" -> {
                    if (!openUriAEntered.isCompleted) {
                        openUriAEntered.complete(Unit)
                        withTimeout(5_000L) { openUriAGate.await() }
                    }
                    JSONObject().put("ok", true)
                }
                else -> JSONObject()
            }
        }
        val session = ReceiverWorkletSession(storeDir = tempRoot, transport = transport, autoRead = true)
        val wiring = TvLinkingAndSyncWiring(
            scope = this,
            firstRunState = stateFlow,
            engine = session.asLinkingEngine(),
            callbacks = object : TvLinkingAndSyncStateCallbacks {
                override fun currentSettings() = currentSettings
                override fun currentStatus() = currentStatus
                override fun currentWatchHistory() = currentWatchHistory
                override fun isVaultLocked() = false
                override fun isVaultConfigured() = false
                override fun sessionVaultKey(): String? = null
                override fun guestDataSummary() = TvGuestDataSummary(watchedCount = 2)
                override fun defaultDeviceName() = "Living Room TV"
                override fun onSettingsUpdated(next: Settings) { currentSettings = next }
                override fun onWatchHistoryUpdated(next: Map<String, WatchProgress>) { currentWatchHistory = next }
                override fun onNetworkPrefsAppliedLocally(next: Settings) {
                    currentSettings = next
                    appliedPrefsRecords += next
                }
                override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) { currentStatus = status }
                override suspend fun onLinkedStateApplied(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {
                    currentSettings = settings
                    currentStatus = status
                }
                override fun onPostLinkExternalRefresh() {
                    postLinkDone.complete(Unit)
                }
            },
        )
        try {
            // 1. Start Account A sync via real shared production wiring + ReceiverWorkletSession; suspend inside openUri RPC.
            val accountASyncJob = launch {
                wiring.syncCoordinator.syncFromAccount()
            }
            withTimeout(2_000L) { openUriAEntered.await() }

            // 2. While Account A is suspended in openUri, run full S4 linking to Account B via the exact same production wiring.
            assertTrue(wiring.linkingController.startLinkCandidate())
            withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
            }
            wiring.linkingController.handlePairEvent(
                PairEvent(
                    type = "linked",
                    sessionId = "sess-prod-ab",
                    channelKey = channelB,
                    accountKey = accountBKey,
                    inviterName = "Phone B",
                    reopenNeeded = true,
                ),
            )
            withTimeout(2_000L) {
                stateFlow.first { it.activeStep is TvFirstRunStep.Linked }
            }
            withTimeout(2_000L) { postLinkDone.await() }

            // Account B's fresh post-link sync applied Account B's prefs on Account B's pinned store with skipAutoMigrate = true.
            assertEquals(listOf("relay-account-b.example"), currentSettings.relayThrough)
            assertEquals(listOf("bootstrap-b.example"), currentSettings.bootstrap)
            assertFalse(currentSettings.privateRouting)
            val startCountAfterAccountB = startRpcCalls.size
            assertEquals(2, startCountAfterAccountB) // 1 S4 reopen + 1 Account B network-prefs reopen
            val accountBPrefsStart = startRpcCalls.last()
            assertEquals(storeB, accountBPrefsStart.getString("storageDir"))
            assertTrue(accountBPrefsStart.getBoolean("skipAutoMigrate"))

            // 3. Resume Account A's suspended openUri RPC AFTER Account B is already Linked!
            openUriAGate.complete(Unit)
            withTimeout(2_000L) { accountASyncJob.join() }

            // Account A's captured watch history and network prefs MUST be completely discarded!
            assertEquals(channelB, currentSettings.tracker)
            assertEquals(listOf("relay-account-b.example"), currentSettings.relayThrough)
            assertEquals(listOf("bootstrap-b.example"), currentSettings.bootstrap)
            assertFalse(currentSettings.privateRouting)
            assertFalse(currentWatchHistory.containsKey("vid-a"))
            assertTrue(currentWatchHistory.containsKey("vid-b"))
            // Account B's pinned store was NEVER reopened with Account A's prefs.
            assertEquals(startCountAfterAccountB, startRpcCalls.size)
            assertEquals(1, appliedPrefsRecords.size)
            assertEquals(listOf("relay-account-b.example"), appliedPrefsRecords[0].relayThrough)
        } finally {
            openUriAGate.complete(Unit)
            transport.close()
            tempRoot.deleteRecursively()
        }
    }

    @Test
    fun legacyNonCandidatePairStartIsCancelledAndShowsUnsupportedEngineWithoutQr(): Unit = runBlocking {
        // Case 1: Actual pinned Rust legacy wire shape — `uri` only, NO `mode` field, NO `qrPayload`.
        // Case 2: Candidate-shaped `uri` with invalid `pk` (no `mode`, no `qrPayload`).
        val payloads = listOf(
            PairStatus.from(
                JSONObject()
                    .put("active", true)
                    .put("uri", "peartube://pair/${"A".repeat(64)}")
                    .put("code", "ABCD-1234")
                    .put("expiresAt", 999_999L),
            ),
            PairStatus.from(
                JSONObject()
                    .put("active", true)
                    .put("uri", "peartube://pair/${"A".repeat(64)}?m=c&pk=shortbad")
                    .put("expiresAt", 999_999L),
            ),
        )
        for (legacyStatus in payloads) {
            assertEquals("", legacyStatus.mode)
            assertEquals("", legacyStatus.qrPayload)
            assertTrue(legacyStatus.uri.isNotBlank())
            val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Unset))
            val cancelReasons = mutableListOf<String>()
            val host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = Settings()
                override fun currentStatus() = fakeStatus("", guest = true)
                override fun guestDataSummary() = TvGuestDataSummary()
                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) = legacyStatus
                override suspend fun pairCancel(reason: String): PairStatus {
                    cancelReasons += reason
                    return PairStatus()
                }
                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ) = fakeStatus("a".repeat(64)) to null
                override suspend fun fetchStatus() = fakeStatus("a".repeat(64))
                override suspend fun fetchIdentity() = IdentityInfo(channel = "a".repeat(64))
                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true)
                override suspend fun fetchLibraryEntries() = emptyList<Entry>()
                override suspend fun onLinkedVerified(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {}
            }

            val controller = TvCandidateLinkingController(this, stateFlow, host)
            controller.startLinkCandidate()
            val unsupported = withTimeout(2_000L) {
                stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.UnsupportedEngine }
            }
            val showQr = unsupported.activeStep as TvFirstRunStep.ShowQr
            assertEquals(TvLinkQrSubState.UnsupportedEngine, showQr.subState)
            assertEquals("", showQr.qrPayload)
            assertEquals("", unsupported.activeSessionId)
            assertTrue(cancelReasons.contains("unsupported_mode"))
        }
    }

    @Test
    fun workletSessionSendsGuestModeCandidateModeAndSkipAutoMigrateWithDeterministicEventBarrier(): Unit = runBlocking {
        val tempDir = Files.createTempDirectory("pt-tv-guest-boot-").toFile()
        try {
            val transport = FirstRunFakeTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "start" -> JSONObject()
                        .put("guest", true)
                        .put("tracker", "")
                        .put("channel", "")
                        .put("writer", "1".repeat(64))
                        .put("writable", false)
                        .put("apiUrl", "http://127.0.0.1:18500")
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-guest")
                        .put("name", "PearTube TV")
                        .put("apiUrl", "http://127.0.0.1:18500")
                    "pairStart" -> JSONObject()
                        .put("active", true)
                        .put("mode", "candidate")
                        .put("sessionId", "a".repeat(32))
                        .put("qrPayload", "peartube://pair/${"A".repeat(64)}?m=c&pk=${"b".repeat(64)}")
                        .put("expiresAt", 123456789L)
                    "ensureVault" -> JSONObject().put("channelKey", "c".repeat(64))
                    "migrateLocalLibrary" -> JSONObject().put("migrated", 0)
                    else -> JSONObject()
                }
            }
            val session = ReceiverWorkletSession(storeDir = tempDir, transport = transport, autoRead = true)

            session.ensureStarted(
                name = "PearTube TV",
                openAuth = true,
                settings = Settings(),
                guest = true,
            )
            assertFalse(session.accountModeActive)
            assertTrue(session.guestModeActive)
            assertFalse(session.hasExistingIdentityOnDisk())

            val guestStartCall = transport.calls.first { it.first == "start" }
            assertTrue(guestStartCall.second.getBoolean("guest"))

            val pairSt = session.pairStart(mode = "candidate", deviceName = "PearTube TV", ttlMs = 300_000L)
            assertEquals("candidate", pairSt.mode)
            val pairStartCall = transport.calls.first { it.first == "pairStart" }
            assertEquals("candidate", pairStartCall.second.getString("mode"))

            // Deterministic subscription barrier instead of arbitrary sleep.
            val receivedSas = CompletableDeferred<PairEvent>()
            val collector = launch(start = CoroutineStart.UNDISPATCHED) {
                session.events.collect { ev ->
                    if (ev is ReceiverEvent.PairUpdate && ev.event.type == "sas" && !receivedSas.isCompleted) {
                        receivedSas.complete(ev.event)
                    }
                }
            }
            transport.emitEvent(
                JSONObject()
                    .put("event", "pairEvent")
                    .put(
                        "pairEvent",
                        JSONObject()
                            .put("type", "sas")
                            .put("sessionId", "a".repeat(32))
                            .put("code", "4817")
                            .put("phoneName", "Phone"),
                    ),
            )
            val sasEvent = withTimeout(2_000L) { receivedSas.await() }
            collector.cancel()
            assertEquals("4817", sasEvent.code)

            // Post-link reopen forwards keepCurrentStorage & skipAutoMigrate flags.
            session.startNodeAndReceiver(
                settings = Settings(tracker = "f".repeat(64)),
                name = "PearTube TV",
                guest = false,
                keepCurrentStorage = true,
                skipAutoMigrate = true,
            )
            val reopenStart = transport.calls.last { it.first == "start" }
            assertFalse(reopenStart.second.getBoolean("guest"))
            assertTrue(reopenStart.second.getBoolean("keepCurrentStorage"))
            assertTrue(reopenStart.second.getBoolean("skipAutoMigrate"))

            session.ensureVault()
            session.migrateLocalLibrary()
            assertTrue(transport.calls.any { it.first == "ensureVault" })
            assertTrue(transport.calls.any { it.first == "migrateLocalLibrary" })

            transport.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
