package com.peartube.receiver

import com.peartube.app.PairEvent
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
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

class TvFirstRunAndQrLinkingTest {
    @Test
    fun freshInstallBootsUnsetInGuestModeAndExistingInstallsDoNotTrapInUnset() {
        // Fresh install: no persisted mode, no settings, no identity on disk -> Unset + guest boot
        val freshMode = TvFirstRunLogic.resolveInitialAccountMode(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertEquals(TvAccountMode.Unset, freshMode)
        assertTrue(TvFirstRunLogic.shouldBootAsGuest(freshMode))

        val freshState = TvFirstRunLogic.initialState(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertEquals(TvFirstRunStep.Welcome, freshState.effectiveStep)

        // Existing TV install with linked identity -> Linked (not guest)
        val existingLinked = TvFirstRunLogic.resolveInitialAccountMode(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(tracker = "a".repeat(64)),
            hasLinkedStorage = true,
            hasExistingIdentityOnDisk = true,
        )
        assertEquals(TvAccountMode.Linked, existingLinked)
        assertFalse(TvFirstRunLogic.shouldBootAsGuest(existingLinked))

        // Existing TV install with standalone founded identity on disk -> Standalone (not Unset)
        val existingStandalone = TvFirstRunLogic.resolveInitialAccountMode(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = true,
        )
        assertEquals(TvAccountMode.Standalone, existingStandalone)
        assertFalse(TvFirstRunLogic.shouldBootAsGuest(existingStandalone))

        // Persisted Guest choice stays Guest and boots with guest=true
        val persistedGuest = TvFirstRunLogic.resolveInitialAccountMode(
            persisted = TvPersistedAccountChoice(mode = TvAccountMode.Guest),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertEquals(TvAccountMode.Guest, persistedGuest)
        assertTrue(TvFirstRunLogic.shouldBootAsGuest(persistedGuest))
    }

    @Test
    fun persistedAccountChoiceRoundTripsOnDiskAndIgnoresTransientModes() {
        val dir = Files.createTempDirectory("pt-tv-mode-").toFile()
        try {
            val saved = TvPersistedAccountChoice(
                mode = TvAccountMode.Linked,
                accountName = "Phone",
                hasKeptGuestData = true,
            )
            TvPersistedAccountChoice.save(dir, saved)
            val loaded = TvPersistedAccountChoice.load(dir)
            assertEquals(saved, loaded)

            // Transient modes (`unset`, `linking`) must not be restored as settled choices
            val transientParsed = TvPersistedAccountChoice.fromJson(JSONObject().put("mode", "linking"))
            assertNull(transientParsed.mode)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun fullQrLinkingHappyPathTransitionsThroughS1ToS6NonDestructively() {
        var state = TvFirstRunLogic.initialState(
            persisted = TvPersistedAccountChoice(),
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertEquals(TvFirstRunStep.Welcome, state.effectiveStep)

        // S1 -> S2 Preparing
        state = TvFirstRunLogic.startLinking(state, vaultLocked = false)
        assertEquals(TvAccountMode.Linking, state.accountMode)
        assertEquals(TvAccountMode.Unset, state.priorModeBeforeLinking)
        assertEquals(TvLinkQrSubState.Preparing, (state.activeStep as TvFirstRunStep.ShowQr).subState)

        // S2 Waiting with pk-pinned QR
        val qr = "peartube://pair/${"A".repeat(64)}?m=c&pk=${"b".repeat(64)}"
        state = TvFirstRunLogic.onQrReady(state, sessionId = "sess-1", qrPayload = qr, expiresAtMs = 999_999L)
        val waiting = state.activeStep as TvFirstRunStep.ShowQr
        assertEquals(TvLinkQrSubState.Waiting, waiting.subState)
        assertEquals(qr, waiting.qrPayload)

        // Phone connects -> S3 SAS
        state = TvFirstRunLogic.onPairEvent(
            state,
            PairEvent(type = "phoneConnected", sessionId = "sess-1", phoneName = "Living Room Phone"),
        )
        assertTrue(state.activeStep is TvFirstRunStep.CheckSas)

        state = TvFirstRunLogic.onPairEvent(
            state,
            PairEvent(type = "sas", sessionId = "sess-1", code = "4817", phoneName = "Living Room Phone"),
        )
        val sasStep = state.activeStep as TvFirstRunStep.CheckSas
        assertEquals("4817", sasStep.sasCode)
        assertEquals("Living Room Phone", sasStep.phoneName)
        assertEquals(TvSasFailure.None, sasStep.failure)

        // Phone approves -> S4 Finishing (reopening -> verifying -> refreshing)
        state = TvFirstRunLogic.onPairEvent(state, PairEvent(type = "reopening", sessionId = "sess-1"))
        val step1 = state.activeStep as TvFirstRunStep.Finishing
        assertEquals(TvLinkingFinishStage.Connecting, step1.stage)
        assertTrue(step1.completedStages.isEmpty())

        // Back during S4 shows wait note without cancelling
        state = TvFirstRunLogic.onBackDuringFinishing(state)
        assertEquals("Linking is almost done. Please wait.", (state.activeStep as TvFirstRunStep.Finishing).backWaitNote)
        assertEquals(TvAccountMode.Linking, state.accountMode)

        state = TvFirstRunLogic.onPairEvent(state, PairEvent(type = "verifying", sessionId = "sess-1"))
        val step2 = state.activeStep as TvFirstRunStep.Finishing
        assertEquals(TvLinkingFinishStage.CheckingChannel, step2.stage)
        assertEquals(setOf(TvLinkingFinishStage.Connecting), step2.completedStages)

        state = TvFirstRunLogic.onPairEvent(state, PairEvent(type = "refreshing", sessionId = "sess-1"))
        val step3 = state.activeStep as TvFirstRunStep.Finishing
        assertEquals(TvLinkingFinishStage.LoadingLibrary, step3.stage)

        // `linked` event alone must NOT jump to S5 before TV reopen+refresh completes!
        state = TvFirstRunLogic.onPairEvent(
            state,
            PairEvent(type = "linked", sessionId = "sess-1", channelKey = "c".repeat(64), inviterName = "Living Room Phone"),
        )
        assertTrue(state.activeStep is TvFirstRunStep.Finishing)
        assertEquals(TvAccountMode.Linking, state.accountMode)

        // Only after all 3 steps pass -> S5 Linked
        val guestSummary = TvGuestDataSummary(watchedCount = 3, sourcesCount = 1)
        state = TvFirstRunLogic.onFinishingAllStepsPassed(
            state = state,
            accountName = "Living Room Phone",
            deviceName = "Shield TV",
            guestDataSummary = guestSummary,
        )
        assertEquals(TvAccountMode.Linked, state.accountMode)
        val linked = state.activeStep as TvFirstRunStep.Linked
        assertEquals("Living Room Phone", linked.accountName)
        assertTrue(linked.hasGuestDataToPrompt)

        // S5 Continue with guest data -> S6 GuestDataPrompt
        state = TvFirstRunLogic.onContinueFromLinked(state, guestSummary)
        val prompt = state.activeStep as TvFirstRunStep.GuestDataPrompt
        assertEquals(listOf("3 watched titles", "1 source"), prompt.summary.nonZeroLines())

        // Import failure keeps guest data intact with exact error copy
        state = TvFirstRunLogic.onImportGuestDataStarted(state)
        assertTrue((state.activeStep as TvFirstRunStep.GuestDataPrompt).busy)
        state = TvFirstRunLogic.onImportGuestDataFailed(state)
        assertEquals(
            "Couldn't add your guest history. It's still on this TV.",
            (state.activeStep as TvFirstRunStep.GuestDataPrompt).error,
        )

        // Keep separate sets hasKeptGuestData = true and closes flow
        state = TvFirstRunLogic.onKeepGuestDataSeparate(state)
        assertTrue(state.hasKeptGuestData)
        assertNull(state.activeStep)
        assertEquals(TvAccountMode.Linked, state.accountMode)

        // Later import from Account screen succeeds and clears hasKeptGuestData
        state = TvFirstRunLogic.openGuestDataImportFromAccount(state, guestSummary)
        assertTrue(state.activeStep is TvFirstRunStep.GuestDataPrompt)
        state = TvFirstRunLogic.onImportGuestDataSucceeded(state)
        assertFalse(state.hasKeptGuestData)
        assertNull(state.activeStep)
    }

    @Test
    fun qrExpiryHidesPayloadAndSasMismatchDeniedAndRolledBackFailuresHaveExactCopy() {
        var state = TvFirstRunLogic.chooseJustBrowse(TvFirstRunState())
        assertEquals(TvAccountMode.Guest, state.accountMode)

        // Start linking from Guest, then expire -> QR payload cleared
        state = TvFirstRunLogic.startLinking(state, vaultLocked = false)
        state = TvFirstRunLogic.onQrReady(state, "s1", "peartube://pair/xyz?m=c&pk=${"a".repeat(64)}", 10_000L)
        state = TvFirstRunLogic.onQrExpired(state)
        val expired = state.activeStep as TvFirstRunStep.ShowQr
        assertEquals(TvLinkQrSubState.Expired, expired.subState)
        assertEquals("", expired.qrPayload)

        // Cancel restores prior mode (Guest), not Unset
        state = TvFirstRunLogic.cancelLinking(state)
        assertEquals(TvAccountMode.Guest, state.accountMode)
        assertNull(state.activeStep)

        // SAS mismatch & denied
        state = TvFirstRunLogic.startLinking(state, vaultLocked = false)
        state = TvFirstRunLogic.onPairEvent(state, PairEvent(type = "sas", sessionId = "s2", code = "1234"))
        val mismatched = TvFirstRunLogic.onReportLocalSasMismatch(state)
        assertEquals(TvSasFailure.Mismatch, (mismatched.activeStep as TvFirstRunStep.CheckSas).failure)

        val denied = TvFirstRunLogic.onPairEvent(
            state,
            PairEvent(type = "failed", sessionId = "s2", step = "approval", reason = "denied"),
        )
        assertEquals(TvSasFailure.Denied, (denied.activeStep as TvFirstRunStep.CheckSas).failure)

        // S4 failure with rolledBack = true vs rolledBack = false
        val finishing = TvFirstRunLogic.onPairEvent(state, PairEvent(type = "verifying", sessionId = "s2"))
        val failRolledBack = TvFirstRunLogic.onPairEvent(
            finishing,
            PairEvent(type = "failed", sessionId = "s2", step = "verifying", reason = "channel_mismatch", rolledBack = true),
        )
        val rbFailure = (failRolledBack.activeStep as TvFirstRunStep.Finishing).failure
        assertEquals("Linking didn't finish. This TV is back the way it was.", rbFailure?.userMessage)

        val failNoRollback = TvFirstRunLogic.onFinishingFailed(
            state = finishing,
            step = "refreshing",
            reason = "reopen_failed",
            rolledBack = false,
        )
        val noRbFailure = (failNoRollback.activeStep as TvFirstRunStep.Finishing).failure
        assertEquals(
            "Linking didn't finish. Restart PearTube on this TV, then try again.",
            noRbFailure?.userMessage,
        )

        // Timer announcements fire ONLY at 1:00 and 0:30
        assertEquals("Code works for 1 minute.", TvFirstRunLogic.countdownAnnouncementOrNull(60))
        assertEquals("Code works for 30 seconds.", TvFirstRunLogic.countdownAnnouncementOrNull(30))
        assertNull(TvFirstRunLogic.countdownAnnouncementOrNull(59))
        assertNull(TvFirstRunLogic.countdownAnnouncementOrNull(29))
        assertNull(TvFirstRunLogic.countdownAnnouncementOrNull(120))
    }

    @Test
    fun startNewChannelTransitionsToStandaloneAndGuestBootSendsGuestTrueWithoutFounder() = runBlocking {
        var state = TvFirstRunLogic.openStartNewChannelConfirm(TvFirstRunState())
        assertTrue(state.activeStep is TvFirstRunStep.ConfirmNewChannel)
        state = TvFirstRunLogic.startNewChannelSucceeded(state)
        assertEquals(TvAccountMode.Standalone, state.accountMode)
        assertNull(state.activeStep)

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

            val startCall = transport.calls.first { it.first == "start" }
            assertTrue(startCall.second.getBoolean("guest"))

            val pairSt = session.pairStart(mode = "candidate", deviceName = "PearTube TV", ttlMs = 300_000L)
            assertEquals("candidate", pairSt.mode)
            assertTrue(pairSt.effectiveQrPayload.contains("m=c"))

            val receivedEvents = mutableListOf<ReceiverEvent>()
            val collector = launch { session.events.collect { receivedEvents += it } }
            delay(40)
            transport.emitEvent(
                JSONObject()
                    .put("event", "pairEvent")
                    .put(
                        "pairEvent",
                        JSONObject()
                            .put("type", "sas")
                            .put("sessionId", "a".repeat(32))
                            .put("code", "4817")
                            .put("phoneName", "Pixel"),
                    ),
            )
            delay(80)
            collector.cancel()
            assertTrue(receivedEvents.any { it is ReceiverEvent.PairUpdate && it.event.type == "sas" && it.event.code == "4817" })

            session.ensureVault()
            session.migrateLocalLibrary()
            assertTrue(transport.calls.any { it.first == "ensureVault" })
            assertTrue(transport.calls.any { it.first == "migrateLocalLibrary" })

            // Verify hasExistingIdentityOnDisk detects an existing founded identity on disk
            val chanDir = File(tempDir, "trackers/channels-v2").apply { mkdirs() }
            File(chanDir, "identity.json").writeText(JSONObject().put("founded", "d".repeat(64)).toString())
            assertTrue(session.hasExistingIdentityOnDisk())

            transport.close()
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
