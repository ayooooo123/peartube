package com.peartube.receiver

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithContentDescription
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.text.TextLayoutResult
import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.app.VaultStatus
import com.peartube.app.WatchProgress
import com.peartube.app.WriterInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import java.io.File
import java.nio.file.Files

@OptIn(ExperimentalTestApi::class, ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvFirstRunUiFlowTest {

    private val dispatcher = StandardTestDispatcher()

    @get:Rule
    val rule = createEmptyComposeRule(dispatcher)

    private lateinit var tempDir: File
    private val activeSessions = mutableListOf<TvUiTestSession>()

    private val validToken = "A".repeat(64)
    private val validPk = "0123456789abcdef".repeat(4)
    private val linkedChannel = "a".repeat(64)
    private val standaloneChannel = "b".repeat(64)
    private val linkedStoragePath = "/data/user/0/com.peartube.receiver.dev/files/trackers/linked"
    private val standaloneStoragePath = "/data/user/0/com.peartube.receiver.dev/files/trackers/channels-v2"

    private fun testStatus(
        guest: Boolean = false,
        channel: String = "",
        writable: Boolean = false,
        storageDir: String = "",
    ): Status = Status(
        tracker = channel,
        channel = channel,
        writer = "",
        writable = writable,
        guest = guest,
        blobs = "",
        blobBytes = 0L,
        peers = 0L,
        lanPeers = 0L,
        routes = TrafficRoutes(),
        lan = null,
        storageDir = storageDir,
    )

    private inner class TvUiTestSession(
        initialSettings: Settings = Settings(),
        initialWatchHistory: Map<String, WatchProgress> = emptyMap(),
        hasLinkedStorage: Boolean = false,
        hasExistingIdentityOnDisk: Boolean = false,
        var returnLegacyNonCandidateQr: Boolean = false,
        var failNextAccountPut: Boolean = false,
        awaitFinishingTimeout: (suspend () -> Unit)? = null,
    ) {
        val scope = CoroutineScope(SupervisorJob() + dispatcher)
        val activityController: ActivityController<ComponentActivity> =
            Robolectric.buildActivity(ComponentActivity::class.java).setup()
        val activity: ComponentActivity = activityController.get()

        var settings: Settings = initialSettings
        var status: Status = testStatus(guest = !hasExistingIdentityOnDisk)
        var watchHistory: Map<String, WatchProgress> = initialWatchHistory
        var showAccountS8 = mutableStateOf(false)

        var ensureVaultCalls = 0
        var migrateLibraryCalls = 0
        var navigateHomeCalls = 0
        var observedReopenFlags: Pair<Boolean, Boolean>? = null
        val accountPutKeys = mutableListOf<String>()
        val openedChannelUris = mutableListOf<String>()

        // Boot strictly from persisted files in tempDir (mirrors TvModel cold startup).
        val persistedOnBoot: TvPersistedAccountChoice = TvPersistedAccountChoice.load(tempDir)
        val stateFlow = MutableStateFlow(
            TvFirstRunLogic.initialState(
                persisted = persistedOnBoot,
                settings = settings,
                hasLinkedStorage = hasLinkedStorage,
                hasExistingIdentityOnDisk = hasExistingIdentityOnDisk,
            ),
        )

        val actions: TvFirstRunAccountActions = TvFirstRunAccountActions(
            scope = scope,
            diskIo = dispatcher,
            castDir = tempDir,
            stateFlow = stateFlow,
            host = object : TvFirstRunAccountActionsHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = settings
                override fun currentStatus() = status
                override fun currentWatchHistory() = watchHistory
                override fun localOwnPublishedEntryCount() = 0

                override suspend fun ensureVault() {
                    ensureVaultCalls++
                }

                override suspend fun startStandaloneNodeAndReceiver(
                    settings: Settings,
                    deviceName: String,
                ): Pair<Status, String?> {
                    val started = testStatus(
                        guest = false,
                        channel = standaloneChannel,
                        writable = true,
                        storageDir = standaloneStoragePath,
                    )
                    return started to "http://127.0.0.1:49737"
                }

                override suspend fun migrateLocalLibrary() {
                    migrateLibraryCalls++
                }

                override suspend fun accountPut(key: String, value: JSONObject) {
                    if (failNextAccountPut) {
                        throw IllegalStateException("Simulated accountPut failure")
                    }
                    accountPutKeys += key
                }

                override suspend fun openChannelUri(uri: String) {
                    openedChannelUris += uri
                }

                override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) {
                    this@TvUiTestSession.status = status
                }

                override fun onSettingsUpdated(next: Settings) {
                    settings = next
                }

                override fun onAccountEpochBumped() = Unit
                override fun onNavigateHome() {
                    navigateHomeCalls++
                }

                override fun onNotice(message: String) = Unit
                override fun onRefreshCore() = Unit
                override fun onSyncFromAccount() = Unit
            },
        ).also { it.loadKeptGuestSnapshotFromDisk() }

        val linkingController: TvCandidateLinkingController = TvCandidateLinkingController(
            scope = scope,
            stateFlow = stateFlow,
            awaitFinishingTimeout = awaitFinishingTimeout ?: {
                kotlinx.coroutines.delay(TvFirstRunLogic.FINISHING_TIMEOUT_MS)
            },
            host = object : TvCandidateLinkingHost {
                override fun isVaultLocked() = false
                override fun defaultDeviceName() = "Living Room TV"
                override fun currentSettings() = settings
                override fun currentStatus() = status
                override fun guestDataSummary() = actions.guestDataSummary()

                override fun onBeforeStartLinking() {
                    actions.snapshotPreLinkGuestData()
                }

                override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                    return if (returnLegacyNonCandidateQr) {
                        PairStatus(
                            active = true,
                            mode = "inviter",
                            sessionId = "legacy-1",
                            qrPayload = "peartube://pair/$validToken",
                            expiresAt = System.currentTimeMillis() + ttlMs,
                        )
                    } else {
                        PairStatus(
                            active = true,
                            mode = "candidate",
                            sessionId = "sess-ui-1",
                            qrPayload = "peartube://pair/$validToken?m=c&pk=$validPk",
                            expiresAt = System.currentTimeMillis() + ttlMs,
                            state = "waiting",
                        )
                    }
                }

                override suspend fun pairCancel(reason: String) = PairStatus(active = false)

                override suspend fun reopenLinkedNode(
                    settings: Settings,
                    deviceName: String,
                    keepCurrentStorage: Boolean,
                    skipAutoMigrate: Boolean,
                ): Pair<Status, String?> {
                    observedReopenFlags = keepCurrentStorage to skipAutoMigrate
                    val linked = testStatus(
                        guest = false,
                        channel = linkedChannel,
                        writable = true,
                        storageDir = linkedStoragePath,
                    )
                    status = linked
                    return linked to "http://127.0.0.1:49737"
                }

                override suspend fun fetchStatus() = testStatus(
                    guest = false,
                    channel = linkedChannel,
                    writable = true,
                    storageDir = linkedStoragePath,
                )

                override suspend fun fetchIdentity() = IdentityInfo(
                    channel = linkedChannel,
                    writable = true,
                    writers = listOf(
                        WriterInfo(key = "w1", alias = "Pixel Phone"),
                        WriterInfo(key = "w2", alias = "Living Room TV"),
                    ),
                )

                override suspend fun fetchAccountSyncStatus() = AccountSyncStatus(open = true)
                override suspend fun fetchLibraryEntries(): List<Entry> = emptyList()

                override suspend fun persistLinkedChoice(
                    newState: TvFirstRunState,
                    guestDataSummary: TvGuestDataSummary,
                    commitGate: TvFinishingCommitGate,
                ): Boolean {
                    if (guestDataSummary.hasAny) {
                        actions.writeKeptGuestSnapshotToDisk()
                    }
                    if (!commitGate.tryBeginCommit()) return false
                    actions.writeAccountChoiceToDisk(newState)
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
                ) = Unit
            },
        )

        init {
            activeSessions += this
            activityController.windowFocusChanged(true)
            activity.setContent {
                val state by stateFlow.collectAsState()
                val step = state.activeStep
                if (step != null) {
                    TvFirstRunHost(
                        step = step,
                        onLinkPhone = { linkingController.startLinkCandidate() },
                        onJustBrowse = { actions.chooseJustBrowse() },
                        onStartNewChannel = { actions.openStartNewChannelConfirm() },
                        onNewCode = { linkingController.startLinkCandidate() },
                        onExpired = { linkingController.onQrCodeExpired() },
                        onCancel = { linkingController.cancelLinkCandidate() },
                        onMismatch = { linkingController.reportSasMismatch() },
                        onBackFromFinishing = { linkingController.onBackFromFinishing() },
                        onContinue = { actions.continueFromLinked() },
                        onImportGuestData = { actions.importGuestData() },
                        onKeepGuestDataSeparate = { actions.keepGuestDataSeparate() },
                        onConfirmNewChannel = { actions.confirmStartNewChannel() },
                        onDismissNewChannel = { actions.dismissStartNewChannelConfirm() },
                    )
                } else if (showAccountS8.value) {
                    TvAccountStatusCard(
                        firstRun = state,
                        identity = IdentityInfo(
                            channel = state.linkedChannelKey.ifBlank { linkedChannel },
                            writable = state.accountMode.hasChannel,
                            writers = listOf(
                                WriterInfo(key = "w1", alias = "Pixel Phone"),
                                WriterInfo(key = "w2", alias = "Living Room TV"),
                            ),
                        ),
                        syncStatus = AccountSyncStatus(open = true),
                        vaultStatus = VaultStatus(),
                        guestSummary = actions.guestDataSummary(),
                        onStartLinkCandidate = { linkingController.startLinkCandidate() },
                        onOpenStartNewChannelConfirm = { actions.openStartNewChannelConfirm() },
                        onOpenGuestDataImport = { actions.openGuestDataImportFromAccount() },
                    )
                }
            }
        }

        fun destroy() {
            scope.cancel()
            activityController.pause().stop().destroy()
            activeSessions.remove(this)
        }
    }

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("tv-firstrun-ui-flow-").toFile()
    }

    @After
    fun tearDown() {
        activeSessions.toList().forEach { it.destroy() }
        tempDir.deleteRecursively()
    }

    private fun assertTextFontSizeAtLeast(text: String, minSp: Float) {
        val node = rule.onNodeWithText(text).fetchSemanticsNode()
        val results = mutableListOf<TextLayoutResult>()
        val action = node.config[SemanticsActions.GetTextLayoutResult]
        val ok = action.action?.invoke(results) == true
        assertTrue("Expected text layout result for '$text'", ok && results.isNotEmpty())
        val fontSizeSp = results.first().layoutInput.style.fontSize.value
        assertTrue(
            "Expected '$text' fontSize >= ${minSp}sp, got ${fontSizeSp}sp",
            fontSizeSp >= minSp,
        )
    }

    private fun advanceUi(ms: Long = 200L) {
        dispatcher.scheduler.advanceTimeBy(ms)
        dispatcher.scheduler.runCurrent()
        rule.waitForIdle()
    }

    @Test
    fun welcomeJustBrowseUsesProductionActionsAndPersistsAcrossFreshActivityRecreation() {
        val session1 = TvUiTestSession()
        advanceUi()

        assertEquals(TvFirstRunStep.Welcome, session1.stateFlow.value.activeStep)
        rule.onNodeWithText("Link with your phone").assertIsDisplayed()
        rule.onNodeWithText("Just browse").assertIsDisplayed()
        rule.onNodeWithText("Start a new channel").assertIsDisplayed()
        assertEquals(
            0,
            rule.onAllNodesWithText("recovery phrase", substring = true, ignoreCase = true)
                .fetchSemanticsNodes().size,
        )
        assertEquals(
            0,
            rule.onAllNodesWithText("12-word", substring = true, ignoreCase = true)
                .fetchSemanticsNodes().size,
        )

        // Click "Just browse" -> executes REAL TvFirstRunAccountActions.chooseJustBrowse().
        rule.onNodeWithText("Just browse").performClick()
        advanceUi()
        assertEquals(TvAccountMode.Guest, session1.stateFlow.value.accountMode)
        assertNull(session1.stateFlow.value.activeStep)
        assertEquals(1, session1.navigateHomeCalls)

        // Real cold recreation: destroy session1 & Activity, create brand-new session2 solely from tempDir.
        session1.destroy()
        val session2 = TvUiTestSession()
        session2.showAccountS8.value = true
        advanceUi()

        assertEquals(TvAccountMode.Guest, session2.persistedOnBoot.mode)
        assertEquals(TvAccountMode.Guest, session2.stateFlow.value.accountMode)
        assertNull(session2.stateFlow.value.activeStep)
        rule.onNodeWithText("This TV isn't linked").assertIsDisplayed()
        rule.onNodeWithText("Link with your phone").assertIsDisplayed()
        rule.onNodeWithText("Start a new channel").assertIsDisplayed()
    }

    @Test
    fun startNewChannelConfirmationScreenBackAndConfirmPersistAcrossFreshActivityRecreation() {
        val session1 = TvUiTestSession()
        advanceUi()

        // Click "Start a new channel" on S1 -> opens S3 confirmation screen.
        rule.onNodeWithText("Start a new channel").performClick()
        advanceUi()
        rule.onNodeWithText("Start a new channel on this TV?").assertIsDisplayed()
        rule.onNodeWithText("Start channel").assertIsDisplayed()
        rule.onNodeWithText("Back").assertIsDisplayed()

        // Clicking Back on S3 returns cleanly to S1 Welcome without creating a channel.
        rule.onNodeWithText("Back").performClick()
        advanceUi()
        assertEquals(TvFirstRunStep.Welcome, session1.stateFlow.value.activeStep)
        assertEquals(0, session1.ensureVaultCalls)

        // Re-enter S3 and click "Start channel" -> runs REAL TvFirstRunAccountActions.confirmStartNewChannel().
        rule.onNodeWithText("Start a new channel").performClick()
        advanceUi()
        rule.onNodeWithText("Start channel").performClick()
        advanceUi()

        assertEquals(1, session1.ensureVaultCalls)
        assertEquals(1, session1.migrateLibraryCalls)
        assertEquals(TvAccountMode.Standalone, session1.stateFlow.value.accountMode)
        assertEquals(standaloneChannel, session1.settings.tracker)
        assertNull(session1.stateFlow.value.activeStep)

        // Cold recreate brand-new Activity + controller from disk -> skips S1, S8 renders Standalone + >=15sp badge.
        session1.destroy()
        val session2 = TvUiTestSession(
            initialSettings = Settings(tracker = standaloneChannel),
            hasExistingIdentityOnDisk = true,
        )
        session2.showAccountS8.value = true
        advanceUi()

        assertEquals(TvAccountMode.Standalone, session2.persistedOnBoot.mode)
        assertEquals(standaloneChannel, session2.persistedOnBoot.linkedChannelKey)
        assertNull(session2.stateFlow.value.activeStep)
        rule.onNodeWithText("This TV's own channel").assertIsDisplayed()
        rule.onNodeWithText("This TV").assertIsDisplayed()
        assertTextFontSizeAtLeast("This TV", 15f)
    }

    @Test
    fun fullLinkFlowQrOnlyKeepSeparateColdRestartAndProductionImportWithFailureRetry() {
        val watchedKey = "imdb:tt9900101"
        val sourceKey = "c".repeat(64)
        val session1 = TvUiTestSession()
        advanceUi()

        // Start on S1 Welcome -> pick "Just browse" -> accrue guest watch history & followed source -> link from Account S8.
        rule.onNodeWithText("Just browse").performClick()
        advanceUi()
        session1.settings = Settings(
            sources = listOf(SourceSpec(key = sourceKey, kind = "channel", alias = "Indie Cinema")),
        )
        session1.watchHistory = mapOf(
            watchedKey to WatchProgress(
                entryKey = watchedKey,
                id = watchedKey,
                positionMs = 420_000L,
                durationMs = 3_600_000L,
                updatedAt = 1_700_000_000L,
            ),
        )
        session1.showAccountS8.value = true
        advanceUi()
        rule.onNodeWithText("This TV isn't linked").assertIsDisplayed()

        // Account S8 -> S2 ShowQr: verify Settings route copy, QR semantics, buttons, and NO short code.
        rule.onNodeWithText("Link with your phone").performClick()
        advanceUi()
        rule.onNodeWithText("2. Go to Settings → Linked Devices → Link a TV.").assertIsDisplayed()
        rule.onNodeWithContentDescription("QR code to link this TV with your phone").assertIsDisplayed()
        rule.onNodeWithText("New code").assertIsDisplayed()
        rule.onNodeWithText("Cancel").assertIsDisplayed()
        assertEquals(
            0,
            rule.onAllNodesWithText("short code", substring = true, ignoreCase = true)
                .fetchSemanticsNodes().size,
        )
        assertEquals(
            0,
            rule.onAllNodesWithText("PT-", substring = true).fetchSemanticsNodes().size,
        )

        // S2 -> S3 CheckSas -> S4 Finishing -> S5 Linked via real TvCandidateLinkingController.
        session1.linkingController.handlePairEvent(
            PairEvent(type = "sas", sessionId = "sess-ui-1", code = "4817", phoneName = "Pixel Phone"),
        )
        advanceUi()
        rule.onNodeWithText("4 8 1 7").assertIsDisplayed()
        rule.onNodeWithText("Phone: Pixel Phone").assertIsDisplayed()
        rule.onNodeWithText("Numbers don't match").assertIsDisplayed()

        session1.linkingController.handlePairEvent(PairEvent(type = "reopening", sessionId = "sess-ui-1"))
        advanceUi()
        rule.onNodeWithText("Linking this TV").assertIsDisplayed()
        rule.onNodeWithText("Connecting to your account").assertIsDisplayed()

        session1.linkingController.handlePairEvent(
            PairEvent(
                type = "linked",
                sessionId = "sess-ui-1",
                channelKey = linkedChannel,
                inviterName = "Pixel Phone",
            ),
        )
        advanceUi()
        assertEquals(true to true, session1.observedReopenFlags)
        rule.onNodeWithText("This TV is linked").assertIsDisplayed()

        // S5 -> S6 GuestDataPrompt via REAL actions.continueFromLinked().
        rule.onNodeWithText("Continue").performClick()
        advanceUi()
        rule.onNodeWithText("Bring over what you watched?").assertIsDisplayed()
        rule.onNodeWithText("Add to my account").assertIsDisplayed()
        rule.onNodeWithText("Keep separate").assertIsDisplayed().assertIsFocused()
        assertEquals(
            0,
            rule.onAllNodesWithText("Replace", substring = true, ignoreCase = true)
                .fetchSemanticsNodes().size,
        )

        // Pressing Back on S6 runs REAL actions.keepGuestDataSeparate() writing both disk files.
        session1.activity.onBackPressedDispatcher.onBackPressed()
        advanceUi()
        assertNull(session1.stateFlow.value.activeStep)
        assertTrue(session1.stateFlow.value.hasKeptGuestData)
        assertTrue(File(tempDir, "guest-data-snapshot.json").isFile)

        // Real cold recreation #1: destroy session1, boot brand-new session2 solely from tempDir files.
        session1.destroy()
        val session2 = TvUiTestSession(
            initialSettings = Settings(tracker = linkedChannel),
            hasLinkedStorage = true,
            hasExistingIdentityOnDisk = true,
        )
        session2.showAccountS8.value = true
        advanceUi()

        assertEquals(TvAccountMode.Linked, session2.persistedOnBoot.mode)
        assertEquals(linkedStoragePath, session2.persistedOnBoot.linkedStorageDir)
        assertEquals(linkedChannel, session2.persistedOnBoot.linkedChannelKey)
        assertTrue(session2.persistedOnBoot.hasKeptGuestData)
        assertNull(session2.stateFlow.value.activeStep)

        // Account S8 renders Linked badge (>= 15sp) and persisted guest history summary from disk.
        rule.onNodeWithText("Linked to Pixel Phone").assertIsDisplayed()
        rule.onNodeWithText("Linked").assertIsDisplayed()
        assertTextFontSizeAtLeast("Linked", 15f)
        rule.onNodeWithText("Guest history on this TV").assertIsDisplayed()
        rule.onNodeWithText("Add to my account").assertIsDisplayed()

        // Open S6 from Account S8 -> exercise REAL import failure recovery, then retry success.
        rule.onNodeWithText("Add to my account").performClick()
        advanceUi()
        rule.onNodeWithText("Bring over what you watched?").assertIsDisplayed()

        session2.failNextAccountPut = true
        rule.onNodeWithText("Add to my account").performClick()
        advanceUi()
        rule.onNodeWithText("Couldn't add your guest history. It's still on this TV.").assertIsDisplayed()
        rule.onNodeWithText("Try again").assertIsDisplayed()
        assertTrue(File(tempDir, "guest-data-snapshot.json").isFile)

        // Retry with accountPut succeeding -> executes real accountPut + openChannelUri + clears disk snapshot.
        session2.failNextAccountPut = false
        rule.onNodeWithText("Try again").performClick()
        advanceUi()
        assertTrue("Expected source import accountPut", session2.accountPutKeys.contains("source:$sourceKey"))
        assertTrue("Expected watch import accountPut", session2.accountPutKeys.contains("watch:$watchedKey"))
        assertTrue(
            "Expected channel URI follow",
            session2.openedChannelUris.any { it.startsWith("peartube://channel/$sourceKey") },
        )
        assertFalse(File(tempDir, "guest-data-snapshot.json").exists())
        assertEquals(
            0,
            rule.onAllNodesWithText("Guest history on this TV").fetchSemanticsNodes().size,
        )

        // Real cold recreation #2: verify clean Linked state persists with zero kept-guest banner.
        session2.destroy()
        val session3 = TvUiTestSession(
            initialSettings = Settings(tracker = linkedChannel),
            hasLinkedStorage = true,
            hasExistingIdentityOnDisk = true,
        )
        session3.showAccountS8.value = true
        advanceUi()
        assertFalse(session3.persistedOnBoot.hasKeptGuestData)
        rule.onNodeWithText("Linked to Pixel Phone").assertIsDisplayed()
        assertEquals(
            0,
            rule.onAllNodesWithText("Guest history on this TV").fetchSemanticsNodes().size,
        )
    }

    @Test
    fun unsupportedEngineAndFinishingTimeoutRenderSafeRecoveryWithoutLegacyQr() {
        val timeoutGate = CompletableDeferred<Unit>()
        val session = TvUiTestSession(
            returnLegacyNonCandidateQr = true,
            awaitFinishingTimeout = { timeoutGate.await() },
        )
        try {
            advanceUi()

            // (a) Older engine without m=c / pk -> UnsupportedEngine screen, NEVER legacy QR!
            rule.onNodeWithText("Link with your phone").performClick()
            advanceUi()
            rule.onNodeWithText("Update PearTube on this TV to link with your phone.")
                .assertIsDisplayed()
            assertEquals(
                0,
                rule.onAllNodesWithContentDescription("QR code to link this TV with your phone")
                    .fetchSemanticsNodes().size,
            )
            rule.onNodeWithText("Cancel").performClick()
            advanceUi()
            assertEquals(TvFirstRunStep.Welcome, session.stateFlow.value.activeStep)

            // (b) S4 Finishing timeout renders safe restart/retry recovery + Back to browsing.
            session.returnLegacyNonCandidateQr = false
            rule.onNodeWithText("Link with your phone").performClick()
            advanceUi()
            session.linkingController.handlePairEvent(
                PairEvent(type = "sas", sessionId = "sess-ui-1", code = "1234", phoneName = "Phone"),
            )
            session.linkingController.handlePairEvent(
                PairEvent(type = "reopening", sessionId = "sess-ui-1"),
            )
            advanceUi()
            rule.onNodeWithText("Linking this TV").assertIsDisplayed()

            timeoutGate.complete(Unit)
            advanceUi()
            rule.onNodeWithText("Linking didn't finish. Restart PearTube on this TV, then try again.")
                .assertIsDisplayed()
            rule.onNodeWithText("Try again").assertIsDisplayed()
            rule.onNodeWithText("Back to browsing").assertIsDisplayed()

            rule.onNodeWithText("Back to browsing").performClick()
            advanceUi()
            assertEquals(TvFirstRunStep.Welcome, session.stateFlow.value.activeStep)
        } finally {
            if (!timeoutGate.isCompleted) timeoutGate.complete(Unit)
        }
    }
}
