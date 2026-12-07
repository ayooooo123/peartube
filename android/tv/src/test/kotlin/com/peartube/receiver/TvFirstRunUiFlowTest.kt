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
import com.peartube.app.Status
import com.peartube.app.TrafficRoutes
import com.peartube.app.VaultStatus
import com.peartube.app.WriterInfo
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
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

    private lateinit var activity: ComponentActivity
    private lateinit var tempDir: File
    private lateinit var testScope: CoroutineScope

    private val validToken = "A".repeat(64)
    private val validPk = "0123456789abcdef".repeat(4)
    private val linkedChannel = "a".repeat(64)
    private val linkedStoragePath = "/data/user/0/com.peartube.receiver.dev/files/trackers/linked"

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

    @Before
    fun setUp() {
        tempDir = Files.createTempDirectory("tv-firstrun-ui-flow-").toFile()
        testScope = CoroutineScope(SupervisorJob() + dispatcher)
        activity = Robolectric.buildActivity(ComponentActivity::class.java)
            .setup()
            .windowFocusChanged(true)
            .get()
    }

    @After
    fun tearDown() {
        testScope.cancel()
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
    fun welcomeRendersThreePathsWithoutRecoveryPhraseAndJustBrowsePersistsAcrossColdRecreation() {
        val initialPersisted = TvPersistedAccountChoice.load(tempDir)
        val stateFlow = MutableStateFlow(
            TvFirstRunLogic.initialState(
                persisted = initialPersisted,
                settings = Settings(),
                hasLinkedStorage = false,
                hasExistingIdentityOnDisk = false,
            ),
        )
        assertEquals(TvFirstRunStep.Welcome, stateFlow.value.activeStep)

        val renderAccountCard = mutableStateOf(false)
        activity.setContent {
            val state by stateFlow.collectAsState()
            val step = state.activeStep
            if (step != null) {
                TvFirstRunHost(
                    step = step,
                    onJustBrowse = {
                        val next = TvFirstRunLogic.chooseJustBrowse(stateFlow.value)
                        TvPersistedAccountChoice.save(
                            tempDir,
                            TvPersistedAccountChoice(mode = next.accountMode),
                        )
                        stateFlow.value = next
                    },
                )
            } else if (renderAccountCard.value) {
                TvAccountStatusCard(
                    firstRun = state,
                    identity = IdentityInfo(channel = linkedChannel),
                    syncStatus = AccountSyncStatus(open = true),
                    vaultStatus = VaultStatus(),
                    guestSummary = TvGuestDataSummary(),
                )
            }
        }
        advanceUi()

        // S1 Welcome renders all 3 paths and ZERO 12-word recovery phrase affordance.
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

        // Choose "Just browse" -> persists Guest choice on disk and dismisses S1.
        rule.onNodeWithText("Just browse").performClick()
        advanceUi()
        assertEquals(TvAccountMode.Guest, stateFlow.value.accountMode)
        assertNull(stateFlow.value.activeStep)

        // Cold recreation from disk skips S1 straight into Guest mode.
        val reloadedPersisted = TvPersistedAccountChoice.load(tempDir)
        assertEquals(TvAccountMode.Guest, reloadedPersisted.mode)
        val coldBootState = TvFirstRunLogic.initialState(
            persisted = reloadedPersisted,
            settings = Settings(),
            hasLinkedStorage = false,
            hasExistingIdentityOnDisk = false,
        )
        assertNull(coldBootState.activeStep)
        assertEquals(TvAccountMode.Guest, coldBootState.accountMode)

        // Account S8 renders Guest state cleanly.
        stateFlow.value = coldBootState
        renderAccountCard.value = true
        advanceUi()
        rule.onNodeWithText("This TV isn't linked").assertIsDisplayed()
        rule.onNodeWithText("Link with your phone").assertIsDisplayed()
        rule.onNodeWithText("Start a new channel").assertIsDisplayed()

        // Verify Account S8 badge font size >= 15sp in Standalone state as well.
        stateFlow.value = coldBootState.copy(accountMode = TvAccountMode.Standalone)
        advanceUi()
        rule.onNodeWithText("This TV").assertIsDisplayed()
        assertTextFontSizeAtLeast("This TV", 15f)
    }

    @Test
    fun fullLinkFlowQrOnlyThroughKeepSeparateAndExplicitImportPersistsOnDiskAndAccountS8() {
        val stateFlow = MutableStateFlow(
            TvFirstRunLogic.initialState(
                persisted = TvPersistedAccountChoice.load(tempDir),
                settings = Settings(),
                hasLinkedStorage = false,
                hasExistingIdentityOnDisk = false,
            ),
        )
        val guestSummaryFlow = MutableStateFlow(
            TvGuestDataSummary(watchedCount = 3, sourcesCount = 1),
        )
        val showAccountS8 = mutableStateOf(false)
        var observedReopenFlags: Pair<Boolean, Boolean>? = null

        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Living Room TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = testStatus(guest = true)
            override fun guestDataSummary() = guestSummaryFlow.value

            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                return PairStatus(
                    active = true,
                    mode = "candidate",
                    sessionId = "sess-ui-1",
                    qrPayload = "peartube://pair/$validToken?m=c&pk=$validPk",
                    expiresAt = System.currentTimeMillis() + ttlMs,
                    state = "waiting",
                )
            }

            override suspend fun pairCancel(reason: String) = PairStatus(active = false)

            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> {
                observedReopenFlags = keepCurrentStorage to skipAutoMigrate
                return testStatus(
                    guest = false,
                    channel = linkedChannel,
                    writable = true,
                    storageDir = linkedStoragePath,
                ) to "http://127.0.0.1:49737"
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
                if (!commitGate.tryBeginCommit()) return false
                TvPersistedAccountChoice.save(
                    tempDir,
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
            ) = Unit
        }

        val controller = TvCandidateLinkingController(
            scope = testScope,
            stateFlow = stateFlow,
            host = host,
        )

        fun persistCurrentState(next: TvFirstRunState) {
            stateFlow.value = next
            TvPersistedAccountChoice.save(
                tempDir,
                TvPersistedAccountChoice(
                    mode = next.accountMode,
                    accountName = next.accountName,
                    hasKeptGuestData = next.hasKeptGuestData,
                    hasPendingGuestImport = next.hasPendingGuestImport,
                    linkedStorageDir = next.linkedStorageDir,
                    linkedChannelKey = next.linkedChannelKey,
                ),
            )
        }

        activity.setContent {
            val state by stateFlow.collectAsState()
            val guestSummary by guestSummaryFlow.collectAsState()
            val step = state.activeStep
            if (step != null) {
                TvFirstRunHost(
                    step = step,
                    onLinkPhone = { controller.startLinkCandidate() },
                    onNewCode = { controller.startLinkCandidate() },
                    onExpired = { controller.onQrCodeExpired() },
                    onCancel = { controller.cancelLinkCandidate() },
                    onMismatch = { controller.reportSasMismatch() },
                    onBackFromFinishing = { controller.onBackFromFinishing() },
                    onContinue = {
                        persistCurrentState(
                            TvFirstRunLogic.onContinueFromLinked(stateFlow.value, guestSummary),
                        )
                    },
                    onKeepGuestDataSeparate = {
                        persistCurrentState(TvFirstRunLogic.onKeepGuestDataSeparate(stateFlow.value))
                    },
                    onImportGuestData = {
                        guestSummaryFlow.value = TvGuestDataSummary()
                        persistCurrentState(TvFirstRunLogic.onImportGuestDataSucceeded(stateFlow.value))
                    },
                )
            } else if (showAccountS8.value) {
                TvAccountStatusCard(
                    firstRun = state,
                    identity = IdentityInfo(
                        channel = linkedChannel,
                        writable = true,
                        writers = listOf(
                            WriterInfo(key = "w1", alias = "Pixel Phone"),
                            WriterInfo(key = "w2", alias = "Living Room TV"),
                        ),
                    ),
                    syncStatus = AccountSyncStatus(open = true),
                    vaultStatus = VaultStatus(),
                    guestSummary = guestSummary,
                    onOpenGuestDataImport = {
                        stateFlow.value = TvFirstRunLogic.openGuestDataImportFromAccount(
                            stateFlow.value,
                            guestSummary,
                        )
                    },
                )
            }
        }
        advanceUi()

        // S1 -> S2 ShowQr: verify Settings route copy, QR code, buttons, and NO short code.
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

        // S2 -> S3 CheckSas: verify 4-digit SAS banner and phone name.
        controller.handlePairEvent(
            PairEvent(type = "sas", sessionId = "sess-ui-1", code = "4817", phoneName = "Pixel Phone"),
        )
        advanceUi()
        rule.onNodeWithText("4 8 1 7").assertIsDisplayed()
        rule.onNodeWithText("Phone: Pixel Phone").assertIsDisplayed()
        rule.onNodeWithText("Numbers don't match").assertIsDisplayed()

        // S3 -> S4 Finishing -> S5 Linked: verify S4 reopen uses keepCurrentStorage & skipAutoMigrate.
        controller.handlePairEvent(PairEvent(type = "reopening", sessionId = "sess-ui-1"))
        advanceUi()
        rule.onNodeWithText("Linking this TV").assertIsDisplayed()
        rule.onNodeWithText("Connecting to your account").assertIsDisplayed()

        controller.handlePairEvent(
            PairEvent(
                type = "linked",
                sessionId = "sess-ui-1",
                channelKey = linkedChannel,
                inviterName = "Pixel Phone",
            ),
        )
        advanceUi()
        assertEquals(true to true, observedReopenFlags)
        rule.onNodeWithText("This TV is linked").assertIsDisplayed()

        // S5 -> S6 GuestDataPrompt: NO Replace option; Keep separate gets initial focus and Back.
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

        // Pressing Back on S6 maps directly to Keep separate and saves disk state.
        activity.onBackPressedDispatcher.onBackPressed()
        advanceUi()
        assertNull(stateFlow.value.activeStep)
        assertTrue(stateFlow.value.hasKeptGuestData)

        // Cold recreation from real disk file preserves linkedStorageDir, linkedChannelKey, hasKeptGuestData.
        val diskAfterKeepSeparate = TvPersistedAccountChoice.load(tempDir)
        assertEquals(TvAccountMode.Linked, diskAfterKeepSeparate.mode)
        assertEquals(linkedStoragePath, diskAfterKeepSeparate.linkedStorageDir)
        assertEquals(linkedChannel, diskAfterKeepSeparate.linkedChannelKey)
        assertTrue(diskAfterKeepSeparate.hasKeptGuestData)
        assertFalse(diskAfterKeepSeparate.hasPendingGuestImport)

        val coldLinkedState = TvFirstRunLogic.initialState(
            persisted = diskAfterKeepSeparate,
            settings = Settings(tracker = linkedChannel),
            hasLinkedStorage = true,
            hasExistingIdentityOnDisk = true,
        )
        assertNull(coldLinkedState.activeStep)
        stateFlow.value = coldLinkedState
        showAccountS8.value = true
        advanceUi()

        // S8 Account shows Linked badge (>= 15sp) and "Guest history on this TV" -> "Add to my account".
        rule.onNodeWithText("Linked to Pixel Phone").assertIsDisplayed()
        rule.onNodeWithText("Linked").assertIsDisplayed()
        assertTextFontSizeAtLeast("Linked", 15f)
        rule.onNodeWithText("Guest history on this TV").assertIsDisplayed()
        rule.onNodeWithText("Add to my account").assertIsDisplayed()

        // Explicit import from S8 opens S6, imports guest data, persists clean state, and clears S8 card.
        rule.onNodeWithText("Add to my account").performClick()
        advanceUi()
        rule.onNodeWithText("Bring over what you watched?").assertIsDisplayed()
        rule.onNodeWithText("Add to my account").performClick()
        advanceUi()

        val diskAfterImport = TvPersistedAccountChoice.load(tempDir)
        assertFalse(diskAfterImport.hasKeptGuestData)
        assertFalse(diskAfterImport.hasPendingGuestImport)
        assertEquals(
            0,
            rule.onAllNodesWithText("Guest history on this TV").fetchSemanticsNodes().size,
        )
    }

    @Test
    fun unsupportedEngineAndFinishingTimeoutRenderSafeRecoveryWithoutLegacyQr() {
        val stateFlow = MutableStateFlow(
            TvFirstRunLogic.initialState(
                persisted = TvPersistedAccountChoice(),
                settings = Settings(),
                hasLinkedStorage = false,
                hasExistingIdentityOnDisk = false,
            ),
        )
        var returnLegacyNonCandidateQr = true
        val timeoutGate = CompletableDeferred<Unit>()

        val host = object : TvCandidateLinkingHost {
            override fun isVaultLocked() = false
            override fun defaultDeviceName() = "Living Room TV"
            override fun currentSettings() = Settings()
            override fun currentStatus() = testStatus(guest = true)
            override fun guestDataSummary() = TvGuestDataSummary()

            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus {
                return if (returnLegacyNonCandidateQr) {
                    // Older engine ignoring mode="candidate" and returning legacy non-candidate QR.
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
                        sessionId = "sess-timeout-1",
                        qrPayload = "peartube://pair/$validToken?m=c&pk=$validPk",
                        expiresAt = System.currentTimeMillis() + ttlMs,
                    )
                }
            }

            override suspend fun pairCancel(reason: String) = PairStatus(active = false)
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> = testStatus(guest = true) to null
            override suspend fun fetchStatus() = testStatus(guest = true)
            override suspend fun fetchIdentity() = IdentityInfo()
            override suspend fun fetchAccountSyncStatus() = AccountSyncStatus()
            override suspend fun fetchLibraryEntries(): List<Entry> = emptyList()
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) = Unit
        }

        val controller = TvCandidateLinkingController(
            scope = testScope,
            stateFlow = stateFlow,
            host = host,
            awaitFinishingTimeout = { timeoutGate.await() },
        )

        try {
            activity.setContent {
                val state by stateFlow.collectAsState()
                val step = state.activeStep
                if (step != null) {
                    TvFirstRunHost(
                        step = step,
                        onLinkPhone = { controller.startLinkCandidate() },
                        onNewCode = { controller.startLinkCandidate() },
                        onCancel = { controller.cancelLinkCandidate() },
                        onBackFromFinishing = { controller.onBackFromFinishing() },
                    )
                }
            }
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
            assertEquals(TvFirstRunStep.Welcome, stateFlow.value.activeStep)

            // (b) S4 Finishing timeout renders safe restart/retry recovery + Back to browsing.
            returnLegacyNonCandidateQr = false
            rule.onNodeWithText("Link with your phone").performClick()
            advanceUi()
            controller.handlePairEvent(
                PairEvent(type = "sas", sessionId = "sess-timeout-1", code = "1234", phoneName = "Phone"),
            )
            controller.handlePairEvent(PairEvent(type = "reopening", sessionId = "sess-timeout-1"))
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
            assertEquals(TvFirstRunStep.Welcome, stateFlow.value.activeStep)
        } finally {
            if (!timeoutGate.isCompleted) timeoutGate.complete(Unit)
        }
    }
}
