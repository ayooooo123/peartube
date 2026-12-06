package com.peartube.receiver

import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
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

private fun fakeStatus(
    channel: String,
    guest: Boolean = false,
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
)

class TvFirstRunAndQrLinkingTest {
    @Test
    fun externalOnlyLegacyIdentityWithEmptySettingsResolvesExistingAndReopensExternalStore(): Unit = runBlocking {
        val internalDir = Files.createTempDirectory("pt-tv-internal-").toFile()
        val externalPeerSeed = Files.createTempDirectory("pt-tv-external-seed-").toFile()
        try {
            // Legacy TV has empty Settings and identity ONLY on external peer-seed storage.
            File(externalPeerSeed, "identity.json").writeText(
                JSONObject().put("founded", "e".repeat(64)).toString(),
            )
            val transport = FirstRunFakeTransport { method, _ ->
                when (method) {
                    "init" -> JSONObject().put("ok", true)
                    "receiverStart" -> JSONObject()
                        .put("deviceId", "tv-legacy-ext")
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

            assertTrue(session.hasExistingIdentityOnDisk())
            val resolvedMode = TvFirstRunLogic.resolveInitialAccountMode(
                persisted = TvPersistedAccountChoice(),
                settings = Settings(),
                hasLinkedStorage = session.hasLinkedAccountStorage(),
                hasExistingIdentityOnDisk = session.hasExistingIdentityOnDisk(),
            )
            assertEquals(TvAccountMode.Standalone, resolvedMode)
            assertFalse(TvFirstRunLogic.shouldBootAsGuest(resolvedMode))

            // Must reopen that exact external legacy receiver store (not internal cast and not guest).
            session.ensureStarted(
                name = "PearTube TV",
                openAuth = true,
                settings = Settings(),
                guest = TvFirstRunLogic.shouldBootAsGuest(resolvedMode),
            )
            val recCall = transport.calls.first { it.first == "receiverStart" }
            assertEquals(externalPeerSeed.path, recCall.second.getString("peerStorage"))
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
            reopened.await()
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
                    cancelGate.await()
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

        // 1. Start linking -> suspend inside pairCancel("replaced") -> press Back -> resume.
        // Old coroutine MUST NOT issue pairStart or reopen S2.
        controller.startLinkCandidate()
        cancelEntered.await()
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
    }

    @Test
    fun s4TimeoutYieldsRolledBackFalseAndNeverClaimsRollbackWithoutEngineConfirmation(): Unit = runBlocking {
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"1".repeat(64)}"
        val stateFlow = MutableStateFlow(TvFirstRunState(accountMode = TvAccountMode.Guest))
        val timeoutCancelled = CompletableDeferred<Unit>()
        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = fakeStatus("", guest = true)
            override fun guestDataSummary() = TvGuestDataSummary()
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long) =
                PairStatus(active = true, mode = "candidate", sessionId = "sess-t", qrPayload = qr, expiresAt = 999_999L)
            override suspend fun pairCancel(reason: String): PairStatus {
                if (reason == "timeout" && !timeoutCancelled.isCompleted) timeoutCancelled.complete(Unit)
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

        val controller = TvCandidateLinkingController(this, stateFlow, host, finishingTimeoutMs = 25L)
        controller.startLinkCandidate()
        withTimeout(2_000L) {
            stateFlow.first { (it.activeStep as? TvFirstRunStep.ShowQr)?.subState == TvLinkQrSubState.Waiting }
        }
        controller.handlePairEvent(PairEvent(type = "reopening", sessionId = "sess-t"))
        controller.onBackFromFinishing()
        assertEquals(
            "Linking is almost done. Please wait.",
            (stateFlow.value.activeStep as TvFirstRunStep.Finishing).backWaitNote,
        )

        timeoutCancelled.await()
        val timedOut = withTimeout(2_000L) {
            stateFlow.first { (it.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
        }
        val failure = (timedOut.activeStep as TvFirstRunStep.Finishing).failure
        assertEquals(true, failure?.timedOut)
        assertEquals(false, failure?.rolledBack)
        assertEquals(
            "Linking didn't finish. Restart PearTube on this TV, then try again.",
            failure?.userMessage,
        )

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
