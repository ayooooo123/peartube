package com.peartube.receiver

import com.peartube.app.AccountNetworkPrefs
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.Entry
import com.peartube.app.IdentityInfo
import com.peartube.app.OpenUriResult
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.VaultStatus
import com.peartube.app.WatchProgress
import com.peartube.app.parseCandidatePairUri
import com.peartube.shared.WatchClear
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

enum class TvAccountMode(val wireName: String) {
    Unset("unset"),
    Guest("guest"),
    Linking("linking"),
    Linked("linked"),
    Standalone("standalone");

    val isGuestLike: Boolean
        get() = this == Unset || this == Guest

    val hasChannel: Boolean
        get() = this == Linked || this == Standalone

    companion object {
        fun fromWire(raw: String?): TvAccountMode? =
            entries.firstOrNull { it.wireName.equals(raw?.trim(), ignoreCase = true) }
    }
}

data class TvPersistedAccountChoice(
    val mode: TvAccountMode? = null,
    val accountName: String = "",
    val hasKeptGuestData: Boolean = false,
    val hasPendingGuestImport: Boolean = false,
    val linkedStorageDir: String = "",
    val linkedChannelKey: String = "",
) {
    fun toJson(): JSONObject = JSONObject()
        .put("mode", mode?.wireName.orEmpty())
        .put("accountName", accountName)
        .put("hasKeptGuestData", hasKeptGuestData)
        .put("hasPendingGuestImport", hasPendingGuestImport)
        .put("linkedStorageDir", linkedStorageDir)
        .put("linkedChannelKey", linkedChannelKey)

    companion object {
        private const val FILE_NAME = "tv-account-mode.json"

        fun fromJson(json: JSONObject?): TvPersistedAccountChoice {
            if (json == null) return TvPersistedAccountChoice()
            val rawMode = TvAccountMode.fromWire(json.optString("mode"))
            val settled = when (rawMode) {
                TvAccountMode.Guest, TvAccountMode.Linked, TvAccountMode.Standalone -> rawMode
                else -> null
            }
            return TvPersistedAccountChoice(
                mode = settled,
                accountName = json.optString("accountName").trim(),
                hasKeptGuestData = json.optBoolean("hasKeptGuestData", false),
                hasPendingGuestImport = json.optBoolean("hasPendingGuestImport", false),
                linkedStorageDir = json.optString("linkedStorageDir").trim(),
                linkedChannelKey = json.optString("linkedChannelKey").trim(),
            )
        }

        fun load(dir: File): TvPersistedAccountChoice {
            val file = File(dir, FILE_NAME)
            if (!file.isFile) return TvPersistedAccountChoice()
            return runCatching { fromJson(JSONObject(file.readText())) }
                .getOrDefault(TvPersistedAccountChoice())
        }

        fun save(dir: File, choice: TvPersistedAccountChoice) {
            dir.mkdirs()
            val tmp = File(dir, "$FILE_NAME.tmp")
            val target = File(dir, FILE_NAME)
            tmp.writeText(choice.toJson().toString(2))
            if (!tmp.renameTo(target)) {
                target.writeText(choice.toJson().toString(2))
                tmp.delete()
            }
        }
    }
}

enum class TvLinkQrSubState {
    Preparing,
    Waiting,
    Expired,
    NoNetwork,
    VaultLocked,
    UnsupportedEngine,
}

enum class TvSasFailure {
    None,
    Mismatch,
    Denied,
}

enum class TvLinkingFinishStage(val stepIndex: Int, val label: String) {
    Connecting(0, "Connecting to your account"),
    CheckingChannel(1, "Checking your channel"),
    LoadingLibrary(2, "Loading your library"),
}

data class TvLinkingFailure(
    val step: String = "",
    val reason: String = "",
    val rolledBack: Boolean = false,
    val timedOut: Boolean = false,
) {
    val userMessage: String
        get() = if (rolledBack) {
            "Linking didn't finish. This TV is back the way it was."
        } else {
            "Linking didn't finish. Restart PearTube on this TV, then try again."
        }
}

data class TvGuestDataSummary(
    val watchedCount: Int = 0,
    val sourcesCount: Int = 0,
    val standaloneItemCount: Int = 0,
    val fromStandalone: Boolean = false,
) {
    val hasAny: Boolean
        get() = watchedCount > 0 || sourcesCount > 0 || standaloneItemCount > 0

    fun nonZeroLines(): List<String> = buildList {
        if (fromStandalone && standaloneItemCount > 0) {
            val word = if (standaloneItemCount == 1) "item" else "items"
            add("This TV has its own channel with $standaloneItemCount $word.")
        }
        if (watchedCount > 0) {
            val word = if (watchedCount == 1) "title" else "titles"
            add("$watchedCount watched $word")
        }
        if (sourcesCount > 0) {
            val word = if (sourcesCount == 1) "source" else "sources"
            add("$sourcesCount $word")
        }
    }
}

sealed interface TvFirstRunStep {
    data object Welcome : TvFirstRunStep

    data class ShowQr(
        val subState: TvLinkQrSubState = TvLinkQrSubState.Preparing,
        val sessionId: String = "",
        val qrPayload: String = "",
        val expiresAtMs: Long = 0L,
        val errorDetail: String? = null,
    ) : TvFirstRunStep

    data class CheckSas(
        val sessionId: String = "",
        val sasCode: String = "",
        val phoneName: String = "",
        val failure: TvSasFailure = TvSasFailure.None,
    ) : TvFirstRunStep

    data class Finishing(
        val sessionId: String = "",
        val stage: TvLinkingFinishStage = TvLinkingFinishStage.Connecting,
        val completedStages: Set<TvLinkingFinishStage> = emptySet(),
        val failure: TvLinkingFailure? = null,
        val backWaitNote: String? = null,
        val pendingChannelKey: String = "",
        val pendingAccountName: String = "",
    ) : TvFirstRunStep

    data class Linked(
        val accountName: String = "your account",
        val deviceName: String = "PearTube TV",
        val hasGuestDataToPrompt: Boolean = false,
    ) : TvFirstRunStep

    data class GuestDataPrompt(
        val summary: TvGuestDataSummary,
        val busy: Boolean = false,
        val error: String? = null,
    ) : TvFirstRunStep

    data class ConfirmNewChannel(
        val busy: Boolean = false,
        val error: String? = null,
    ) : TvFirstRunStep
}

data class TvFirstRunState(
    val accountMode: TvAccountMode = TvAccountMode.Unset,
    val priorModeBeforeLinking: TvAccountMode = TvAccountMode.Unset,
    val activeStep: TvFirstRunStep? = null,
    val accountName: String = "",
    val hasKeptGuestData: Boolean = false,
    val hasPendingGuestImport: Boolean = false,
    val linkedStorageDir: String = "",
    val linkedChannelKey: String = "",
    val resumeLinkAfterVaultUnlock: Boolean = false,
    val activeAttemptId: Long = 0L,
    val activeSessionId: String = "",
) {
    val isFullScreenActive: Boolean
        get() = activeStep != null || accountMode == TvAccountMode.Unset

    val effectiveStep: TvFirstRunStep?
        get() = activeStep ?: if (accountMode == TvAccountMode.Unset) TvFirstRunStep.Welcome else null
}

data class TvPairEventOutcome(
    val state: TvFirstRunState,
    val accepted: Boolean,
)

data class TvLinkedVerification(
    val ok: Boolean,
    val verifiedChannelKey: String = "",
    val verifiedAccountKey: String = "",
    val failureReason: String = "",
)

data class TvNodeReopenOptions(
    val storageDirOverride: String? = null,
    val skipAutoMigrate: Boolean = false,
    val deferReopen: Boolean = false,
)

data class TvAccountSyncToken(
    val epoch: Long = 0L,
    val channelKey: String = "",
    val storageDir: String = "",
)

data class TvRemoteNetworkPrefDecision(
    val applyNow: Boolean,
    val schedulePostLinkResync: Boolean,
    val reopenOptions: TvNodeReopenOptions,
)

enum class TvFinishingSettlement {
    Committing,
    CommittedFinishing,
    Completed,
    FailedOrCancelled,
}

/**
 * Atomic commit-reservation gate separating short mutual-exclusion state transitions from disk I/O.
 *
 * State machine per attempt:
 * - absent (`Pending`) -> `Committing` (reserved before disk I/O) -> `Committed` (after disk write succeeds)
 * - absent (`Pending`) -> `FailedOrCancelled` (timeout / cancel / restart before reservation)
 * - `Committing` -> `FailedOrCancelled` (if the disk write itself throws)
 *
 * Blocking disk I/O NEVER runs while holding `settlementLock`.
 */
interface TvFinishingCommitGate {
    fun tryBeginCommit(): Boolean
    fun markCommitted()
    fun markCommitFailed()
}

object TvFirstRunLogic {
    const val FINISHING_TIMEOUT_MS: Long = 60_000L

    // The node reopen gets this many watchdog periods (30 min). It waits for a running blob copy, which rewrites only live
    // blobs (src/node/storage.js reclaimBlobGarbage): a full default 10 GiB cache, at the Pi's measured 8.3 MB/s write
    // speed, takes about 25 min.
    const val REOPEN_TIMEOUT_PERIODS: Int = 30
    const val QR_WARNING_THRESHOLD_SEC: Int = 30
    const val QR_ANNOUNCE_ONE_MIN_SEC: Int = 60
    const val QR_ANNOUNCE_THIRTY_SEC: Int = 30

    /**
     * Resolves initial account mode without trapping existing installs in `unset`
     * and without silently minting a founder identity on fresh installs.
     */
    fun resolveInitialAccountMode(
        persisted: TvPersistedAccountChoice,
        settings: Settings,
        hasLinkedStorage: Boolean,
        hasExistingIdentityOnDisk: Boolean,
    ): TvAccountMode {
        val saved = persisted.mode
        if (saved == TvAccountMode.Linked) return TvAccountMode.Linked
        if (saved == TvAccountMode.Standalone) {
            return if (hasLinkedStorage) TvAccountMode.Linked else TvAccountMode.Standalone
        }
        if (saved == TvAccountMode.Guest) {
            return if (hasLinkedStorage || settings.tracker.isNotBlank()) TvAccountMode.Linked else TvAccountMode.Guest
        }
        if (hasLinkedStorage || settings.tracker.isNotBlank()) return TvAccountMode.Linked
        if (hasExistingIdentityOnDisk || settings.hasSources) return TvAccountMode.Standalone
        return TvAccountMode.Unset
    }

    fun shouldBootAsGuest(mode: TvAccountMode): Boolean =
        mode == TvAccountMode.Unset || mode == TvAccountMode.Guest

    /**
     * Suppresses background auto-migration whenever S6 guest-data import is still pending
     * (including across S4/S5/S6 transitions and cold restarts before the user chooses)
     * or after the user chose "Keep separate".
     */
    fun shouldSkipAutoMigrate(
        state: TvFirstRunState,
        hasPendingGuestData: Boolean = false,
    ): Boolean {
        if (state.hasKeptGuestData || state.hasPendingGuestImport || hasPendingGuestData) return true
        return when (val step = state.activeStep) {
            is TvFirstRunStep.Finishing -> true
            is TvFirstRunStep.Linked -> step.hasGuestDataToPrompt
            is TvFirstRunStep.GuestDataPrompt -> true
            else -> false
        }
    }

    /**
     * Surfaces `"Guest history on this TV" -> Add to my account` in Account whenever the user either
     * chose "Keep separate" OR restarted the app while S5/S6 guest-data import was still pending.
     */
    fun shouldShowGuestImportInAccount(
        state: TvFirstRunState,
        guestSummary: TvGuestDataSummary,
    ): Boolean = (state.hasKeptGuestData || state.hasPendingGuestImport) && guestSummary.hasAny

    /**
     * Defers remote-network-preference node reopens while candidate linking / S4 is active so an
     * early `ReceiverEvent.Account` during S4 verification cannot replace the active store before
     * S4 commits and pins `linkedStorageDir`.
     */
    fun shouldDeferRemoteNetworkReopen(state: TvFirstRunState): Boolean =
        state.accountMode == TvAccountMode.Linking || state.activeStep is TvFirstRunStep.Finishing

    fun resolveNodeReopenOptions(
        state: TvFirstRunState,
        hasPendingGuestData: Boolean = false,
    ): TvNodeReopenOptions = TvNodeReopenOptions(
        storageDirOverride = state.linkedStorageDir.takeIf { it.isNotBlank() },
        skipAutoMigrate = shouldSkipAutoMigrate(state, hasPendingGuestData = hasPendingGuestData),
        deferReopen = shouldDeferRemoteNetworkReopen(state),
    )

    /**
     * Ensures cold start boots with the durably persisted `linkedChannelKey` even if the process
     * died between committing `TvPersistedAccountChoice` and flushing `settings.json`.
     */
    fun resolveBootSettings(settings: Settings, state: TvFirstRunState): Settings {
        val pinned = state.linkedChannelKey.trim()
        if (state.accountMode == TvAccountMode.Linked && pinned.isNotEmpty() && settings.tracker != pinned) {
            return settings.copy(tracker = pinned, mnemonic = "")
        }
        return settings
    }

    fun isAccountSyncTokenValid(
        snapshot: TvAccountSyncToken,
        current: TvAccountSyncToken,
    ): Boolean =
        snapshot.epoch == current.epoch &&
            snapshot.channelKey.equals(current.channelKey, ignoreCase = true) &&
            snapshot.storageDir == current.storageDir

    /**
     * Decides whether an incoming remote network-preference merge should apply now or discard its
     * payload and schedule a fresh post-link account sync so stale Account A prefs can never
     * overwrite newly verified Account B — even if Account A resumes after Account B reaches Linked.
     */
    fun decideRemoteNetworkPrefsMerge(
        state: TvFirstRunState,
        snapshotToken: TvAccountSyncToken,
        currentToken: TvAccountSyncToken,
        hasPendingGuestData: Boolean = false,
    ): TvRemoteNetworkPrefDecision {
        val reopenOpts = resolveNodeReopenOptions(state, hasPendingGuestData = hasPendingGuestData)
        if (!isAccountSyncTokenValid(snapshotToken, currentToken)) {
            return TvRemoteNetworkPrefDecision(
                applyNow = false,
                schedulePostLinkResync = reopenOpts.deferReopen,
                reopenOptions = reopenOpts,
            )
        }
        return if (reopenOpts.deferReopen) {
            TvRemoteNetworkPrefDecision(
                applyNow = false,
                schedulePostLinkResync = true,
                reopenOptions = reopenOpts,
            )
        } else {
            TvRemoteNetworkPrefDecision(
                applyNow = true,
                schedulePostLinkResync = false,
                reopenOptions = reopenOpts,
            )
        }
    }

    fun initialState(
        persisted: TvPersistedAccountChoice,
        settings: Settings,
        hasLinkedStorage: Boolean,
        hasExistingIdentityOnDisk: Boolean,
    ): TvFirstRunState {
        val mode = resolveInitialAccountMode(
            persisted = persisted,
            settings = settings,
            hasLinkedStorage = hasLinkedStorage,
            hasExistingIdentityOnDisk = hasExistingIdentityOnDisk,
        )
        return TvFirstRunState(
            accountMode = mode,
            priorModeBeforeLinking = mode,
            activeStep = if (mode == TvAccountMode.Unset) TvFirstRunStep.Welcome else null,
            accountName = persisted.accountName,
            hasKeptGuestData = persisted.hasKeptGuestData,
            hasPendingGuestImport = persisted.hasPendingGuestImport,
            linkedStorageDir = persisted.linkedStorageDir,
            linkedChannelKey = persisted.linkedChannelKey,
        )
    }

    fun chooseJustBrowse(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Guest,
            priorModeBeforeLinking = TvAccountMode.Guest,
            activeStep = null,
            resumeLinkAfterVaultUnlock = false,
            activeAttemptId = state.activeAttemptId + 1L,
            activeSessionId = "",
        )

    fun openStartNewChannelConfirm(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            activeStep = TvFirstRunStep.ConfirmNewChannel(),
            resumeLinkAfterVaultUnlock = false,
        )

    fun dismissStartNewChannelConfirm(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            activeStep = if (state.accountMode == TvAccountMode.Unset) TvFirstRunStep.Welcome else null,
        )

    fun startNewChannelBusy(state: TvFirstRunState): TvFirstRunState =
        state.copy(activeStep = TvFirstRunStep.ConfirmNewChannel(busy = true, error = null))

    fun startNewChannelFailed(state: TvFirstRunState, message: String): TvFirstRunState =
        state.copy(activeStep = TvFirstRunStep.ConfirmNewChannel(busy = false, error = message))

    fun startNewChannelSucceeded(
        state: TvFirstRunState,
        storageDir: String = "",
        channelKey: String = "",
    ): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Standalone,
            priorModeBeforeLinking = TvAccountMode.Standalone,
            activeStep = null,
            hasKeptGuestData = false,
            hasPendingGuestImport = false,
            linkedStorageDir = storageDir.trim().ifBlank { state.linkedStorageDir },
            linkedChannelKey = channelKey.trim(),
            resumeLinkAfterVaultUnlock = false,
            activeAttemptId = state.activeAttemptId + 1L,
            activeSessionId = "",
        )

    fun startLinking(state: TvFirstRunState, vaultLocked: Boolean): TvFirstRunState {
        val basePrior = if (state.accountMode == TvAccountMode.Linking) {
            state.priorModeBeforeLinking
        } else {
            state.accountMode
        }
        val nextAttemptId = state.activeAttemptId + 1L
        if (vaultLocked) {
            return state.copy(
                accountMode = TvAccountMode.Linking,
                priorModeBeforeLinking = basePrior,
                activeStep = TvFirstRunStep.ShowQr(subState = TvLinkQrSubState.VaultLocked),
                resumeLinkAfterVaultUnlock = true,
                activeAttemptId = nextAttemptId,
                activeSessionId = "",
            )
        }
        return state.copy(
            accountMode = TvAccountMode.Linking,
            priorModeBeforeLinking = basePrior,
            activeStep = TvFirstRunStep.ShowQr(subState = TvLinkQrSubState.Preparing),
            resumeLinkAfterVaultUnlock = false,
            activeAttemptId = nextAttemptId,
            activeSessionId = "",
        )
    }

    fun onQrReady(
        state: TvFirstRunState,
        sessionId: String,
        qrPayload: String,
        expiresAtMs: Long,
        attemptId: Long = state.activeAttemptId,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) {
            return state
        }
        return state.copy(
            accountMode = TvAccountMode.Linking,
            activeSessionId = sessionId,
            activeStep = TvFirstRunStep.ShowQr(
                subState = TvLinkQrSubState.Waiting,
                sessionId = sessionId,
                qrPayload = qrPayload,
                expiresAtMs = expiresAtMs,
            ),
            resumeLinkAfterVaultUnlock = false,
        )
    }

    fun onQrStartFailed(
        state: TvFirstRunState,
        vaultLocked: Boolean,
        detail: String? = null,
        attemptId: Long = state.activeAttemptId,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) {
            return state
        }
        val sub = if (vaultLocked) TvLinkQrSubState.VaultLocked else TvLinkQrSubState.NoNetwork
        return state.copy(
            accountMode = TvAccountMode.Linking,
            activeSessionId = "",
            activeStep = TvFirstRunStep.ShowQr(
                subState = sub,
                qrPayload = "",
                expiresAtMs = 0L,
                errorDetail = detail,
            ),
            resumeLinkAfterVaultUnlock = vaultLocked,
        )
    }

    fun onQrUnsupportedEngine(
        state: TvFirstRunState,
        attemptId: Long = state.activeAttemptId,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) {
            return state
        }
        return state.copy(
            accountMode = TvAccountMode.Linking,
            activeSessionId = "",
            activeStep = TvFirstRunStep.ShowQr(
                subState = TvLinkQrSubState.UnsupportedEngine,
                qrPayload = "",
                expiresAtMs = 0L,
            ),
            resumeLinkAfterVaultUnlock = false,
        )
    }

    fun onQrExpired(
        state: TvFirstRunState,
        attemptId: Long = state.activeAttemptId,
        sessionId: String = state.activeSessionId,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) return state
        val cur = state.activeStep as? TvFirstRunStep.ShowQr ?: return state
        if (cur.subState != TvLinkQrSubState.Waiting) return state
        if (sessionId.isNotBlank() && state.activeSessionId.isNotBlank() && sessionId != state.activeSessionId) {
            return state
        }
        return state.copy(
            activeStep = cur.copy(
                subState = TvLinkQrSubState.Expired,
                qrPayload = "",
                expiresAtMs = 0L,
            ),
        )
    }

    fun cancelLinking(state: TvFirstRunState): TvFirstRunState {
        val restored = if (state.priorModeBeforeLinking == TvAccountMode.Linking) {
            TvAccountMode.Unset
        } else {
            state.priorModeBeforeLinking
        }
        return state.copy(
            accountMode = restored,
            activeStep = if (restored == TvAccountMode.Unset) TvFirstRunStep.Welcome else null,
            resumeLinkAfterVaultUnlock = false,
            activeAttemptId = state.activeAttemptId + 1L,
            activeSessionId = "",
        )
    }

    fun matchesActivePairSession(state: TvFirstRunState, event: PairEvent): Boolean {
        if (state.accountMode != TvAccountMode.Linking) return false
        val step = state.activeStep ?: return false
        if (step is TvFirstRunStep.Finishing && step.failure != null) return false
        val activeSid = state.activeSessionId.trim()
        val eventSid = event.sessionId.trim()
        if (activeSid.isNotEmpty()) {
            // Once a sessionId is assigned to the active attempt, every event must carry that exact sessionId.
            return eventSid == activeSid
        }
        // Before pairStart assigns a sessionId (or when showing a non-waiting error), reject stray events.
        if (step is TvFirstRunStep.ShowQr && step.subState != TvLinkQrSubState.Waiting) {
            return false
        }
        return true
    }

    fun onPairEventChecked(state: TvFirstRunState, event: PairEvent): TvPairEventOutcome {
        if (!matchesActivePairSession(state, event)) {
            return TvPairEventOutcome(state = state, accepted = false)
        }
        val step = state.activeStep ?: return TvPairEventOutcome(state = state, accepted = false)
        val next = when (event.type.lowercase(Locale.ROOT)) {
            "phoneconnected" -> {
                if (step is TvFirstRunStep.ShowQr) {
                    state.copy(
                        activeStep = TvFirstRunStep.CheckSas(
                            sessionId = event.sessionId.ifBlank { step.sessionId },
                            sasCode = "",
                            phoneName = event.phoneName,
                            failure = TvSasFailure.None,
                        ),
                    )
                } else {
                    state
                }
            }
            "sas" -> state.copy(
                activeStep = TvFirstRunStep.CheckSas(
                    sessionId = event.sessionId.ifBlank { state.activeSessionId },
                    sasCode = event.code,
                    phoneName = event.phoneName,
                    failure = TvSasFailure.None,
                ),
            )
            "reopening" -> state.copy(
                activeStep = TvFirstRunStep.Finishing(
                    sessionId = event.sessionId.ifBlank { state.activeSessionId },
                    stage = TvLinkingFinishStage.Connecting,
                    completedStages = emptySet(),
                    pendingChannelKey = event.channelKey,
                ),
            )
            "verifying" -> {
                val prev = step as? TvFirstRunStep.Finishing
                state.copy(
                    activeStep = TvFirstRunStep.Finishing(
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty().ifBlank { state.activeSessionId } },
                        stage = TvLinkingFinishStage.CheckingChannel,
                        completedStages = setOf(TvLinkingFinishStage.Connecting),
                        pendingChannelKey = event.channelKey.ifBlank { prev?.pendingChannelKey.orEmpty() },
                    ),
                )
            }
            "refreshing" -> {
                val prev = step as? TvFirstRunStep.Finishing
                state.copy(
                    activeStep = TvFirstRunStep.Finishing(
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty().ifBlank { state.activeSessionId } },
                        stage = TvLinkingFinishStage.LoadingLibrary,
                        completedStages = setOf(
                            TvLinkingFinishStage.Connecting,
                            TvLinkingFinishStage.CheckingChannel,
                        ),
                        pendingChannelKey = event.channelKey.ifBlank { prev?.pendingChannelKey.orEmpty() },
                    ),
                )
            }
            "linked" -> {
                // Hold S4 at LoadingLibrary until TV reopen + verification + library refresh succeed.
                val prev = step as? TvFirstRunStep.Finishing
                state.copy(
                    activeStep = TvFirstRunStep.Finishing(
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty().ifBlank { state.activeSessionId } },
                        stage = TvLinkingFinishStage.LoadingLibrary,
                        completedStages = setOf(
                            TvLinkingFinishStage.Connecting,
                            TvLinkingFinishStage.CheckingChannel,
                        ),
                        pendingChannelKey = event.channelKey.ifBlank { prev?.pendingChannelKey.orEmpty() },
                        pendingAccountName = event.inviterName.ifBlank { prev?.pendingAccountName.orEmpty() },
                    ),
                )
            }
            "failed" -> handlePairFailure(state, step, event)
            else -> return TvPairEventOutcome(state = state, accepted = false)
        }
        return TvPairEventOutcome(state = next, accepted = true)
    }

    fun onPairEvent(state: TvFirstRunState, event: PairEvent): TvFirstRunState =
        onPairEventChecked(state, event).state

    private fun handlePairFailure(
        state: TvFirstRunState,
        step: TvFirstRunStep,
        event: PairEvent,
    ): TvFirstRunState {
        val reason = event.reason.trim().lowercase(Locale.ROOT)
        val failStep = event.step.trim().lowercase(Locale.ROOT)
        if (reason == "replaced") return state
        if (reason == "vault_locked") {
            return onQrStartFailed(state, vaultLocked = true, attemptId = state.activeAttemptId)
        }
        if (reason == "expired" || failStep == "timeout") {
            return state.copy(
                activeStep = TvFirstRunStep.ShowQr(
                    subState = TvLinkQrSubState.Expired,
                    sessionId = event.sessionId,
                    qrPayload = "",
                    expiresAtMs = 0L,
                ),
            )
        }
        if (reason == "mismatch") {
            val prevSas = step as? TvFirstRunStep.CheckSas
            return state.copy(
                activeStep = TvFirstRunStep.CheckSas(
                    sessionId = event.sessionId.ifBlank { prevSas?.sessionId.orEmpty() },
                    sasCode = prevSas?.sasCode.orEmpty(),
                    phoneName = prevSas?.phoneName.orEmpty(),
                    failure = TvSasFailure.Mismatch,
                ),
            )
        }
        if (reason == "denied" || failStep == "approval") {
            val prevSas = step as? TvFirstRunStep.CheckSas
            return state.copy(
                activeStep = TvFirstRunStep.CheckSas(
                    sessionId = event.sessionId.ifBlank { prevSas?.sessionId.orEmpty() },
                    sasCode = prevSas?.sasCode.orEmpty(),
                    phoneName = prevSas?.phoneName.orEmpty(),
                    failure = TvSasFailure.Denied,
                ),
            )
        }
        if (step is TvFirstRunStep.Finishing) {
            return state.copy(
                activeStep = step.copy(
                    failure = TvLinkingFailure(
                        step = event.step,
                        reason = event.reason,
                        rolledBack = event.rolledBack,
                    ),
                    backWaitNote = null,
                ),
            )
        }
        if (reason == "cancelled" && failStep == "cancelled") {
            return cancelLinking(state)
        }
        if (step is TvFirstRunStep.CheckSas) {
            return state.copy(
                activeStep = step.copy(failure = TvSasFailure.Denied),
            )
        }
        return state.copy(
            activeStep = TvFirstRunStep.ShowQr(
                subState = TvLinkQrSubState.NoNetwork,
                qrPayload = "",
                expiresAtMs = 0L,
                errorDetail = event.reason.takeIf { it.isNotBlank() },
            ),
        )
    }

    fun onReportLocalSasMismatch(state: TvFirstRunState): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.CheckSas ?: return state
        return state.copy(activeStep = cur.copy(failure = TvSasFailure.Mismatch))
    }

    fun onBackDuringFinishing(state: TvFirstRunState): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.Finishing ?: return state
        if (cur.failure != null) return cancelLinking(state)
        return state.copy(activeStep = cur.copy(backWaitNote = "Linking is almost done. Please wait."))
    }

    fun onFinishingFailed(
        state: TvFirstRunState,
        step: String,
        reason: String,
        rolledBack: Boolean,
        timedOut: Boolean = false,
        attemptId: Long = state.activeAttemptId,
        sessionId: String = state.activeSessionId,
        closeSession: Boolean = false,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) return state
        if (sessionId.isNotBlank() && state.activeSessionId.isNotBlank() && sessionId != state.activeSessionId) {
            return state
        }
        val cur = state.activeStep as? TvFirstRunStep.Finishing ?: return state
        return state.copy(
            activeAttemptId = if (closeSession) state.activeAttemptId + 1L else state.activeAttemptId,
            activeSessionId = if (closeSession) "" else state.activeSessionId,
            activeStep = cur.copy(
                failure = TvLinkingFailure(
                    step = step,
                    reason = reason,
                    rolledBack = rolledBack,
                    timedOut = timedOut,
                ),
                backWaitNote = null,
            ),
        )
    }

    /**
     * Strictly verifies the reopened TV engine actually opened the expected linked channel and account
     * and loaded its library without falling back to event fields or ignoring errors.
     */
    fun verifyReopenedLinkedState(
        expectedChannelKey: String,
        expectedAccountKey: String,
        reopenedStatus: Status,
        reopenedIdentity: IdentityInfo,
        reopenedSyncStatus: AccountSyncStatus,
        libraryLoaded: Boolean,
    ): TvLinkedVerification {
        if (reopenedStatus.guest) {
            return TvLinkedVerification(ok = false, failureReason = "still_guest")
        }
        val actualChannel = reopenedStatus.channel.trim().lowercase(Locale.ROOT)
        if (actualChannel.isBlank()) {
            return TvLinkedVerification(ok = false, failureReason = "missing_channel")
        }
        val expectedCh = expectedChannelKey.trim().lowercase(Locale.ROOT)
        if (expectedCh.isNotBlank() && actualChannel != expectedCh) {
            return TvLinkedVerification(ok = false, failureReason = "channel_mismatch")
        }
        val idChannel = reopenedIdentity.channel.trim().lowercase(Locale.ROOT)
        if (idChannel.isNotBlank() && idChannel != actualChannel) {
            return TvLinkedVerification(ok = false, failureReason = "identity_channel_mismatch")
        }
        val actualAccount = reopenedSyncStatus.accountKey.trim().lowercase(Locale.ROOT)
        val expectedAcc = expectedAccountKey.trim().lowercase(Locale.ROOT)
        if (expectedAcc.isNotBlank() && actualAccount != expectedAcc) {
            return TvLinkedVerification(ok = false, failureReason = "account_mismatch")
        }
        if (!libraryLoaded) {
            return TvLinkedVerification(ok = false, failureReason = "library_load_failed")
        }
        return TvLinkedVerification(
            ok = true,
            verifiedChannelKey = actualChannel,
            verifiedAccountKey = actualAccount,
        )
    }

    /**
     * Transitions from S4 Finishing to S5 Linked ONLY when all 3 steps have succeeded for the active attempt.
     */
    fun onFinishingAllStepsPassed(
        state: TvFirstRunState,
        accountName: String,
        deviceName: String,
        guestDataSummary: TvGuestDataSummary,
        linkedStorageDir: String = "",
        linkedChannelKey: String = "",
        attemptId: Long = state.activeAttemptId,
        sessionId: String = state.activeSessionId,
    ): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking || state.activeAttemptId != attemptId) return state
        if (sessionId.isNotBlank() && state.activeSessionId.isNotBlank() && sessionId != state.activeSessionId) {
            return state
        }
        val cur = state.activeStep as? TvFirstRunStep.Finishing ?: return state
        if (cur.failure != null) return state
        val cleanAccount = accountName.trim().ifBlank { "your account" }
        val cleanDevice = deviceName.trim().ifBlank { "PearTube TV" }
        return state.copy(
            accountMode = TvAccountMode.Linked,
            priorModeBeforeLinking = TvAccountMode.Linked,
            accountName = cleanAccount,
            hasPendingGuestImport = guestDataSummary.hasAny,
            linkedStorageDir = linkedStorageDir.trim().ifBlank { state.linkedStorageDir },
            linkedChannelKey = linkedChannelKey.trim().ifBlank { state.linkedChannelKey },
            activeSessionId = "",
            activeStep = TvFirstRunStep.Linked(
                accountName = cleanAccount,
                deviceName = cleanDevice,
                hasGuestDataToPrompt = guestDataSummary.hasAny,
            ),
            resumeLinkAfterVaultUnlock = false,
        )
    }

    fun onContinueFromLinked(
        state: TvFirstRunState,
        guestDataSummary: TvGuestDataSummary,
    ): TvFirstRunState {
        if (guestDataSummary.hasAny) {
            return state.copy(
                activeStep = TvFirstRunStep.GuestDataPrompt(summary = guestDataSummary),
            )
        }
        return state.copy(
            accountMode = TvAccountMode.Linked,
            priorModeBeforeLinking = TvAccountMode.Linked,
            activeStep = null,
        )
    }

    fun openGuestDataImportFromAccount(
        state: TvFirstRunState,
        summary: TvGuestDataSummary,
    ): TvFirstRunState {
        if (!summary.hasAny) return state
        return state.copy(activeStep = TvFirstRunStep.GuestDataPrompt(summary = summary))
    }

    fun onImportGuestDataStarted(state: TvFirstRunState): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.GuestDataPrompt ?: return state
        return state.copy(activeStep = cur.copy(busy = true, error = null))
    }

    fun onImportGuestDataSucceeded(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Linked,
            priorModeBeforeLinking = TvAccountMode.Linked,
            activeStep = null,
            hasKeptGuestData = false,
            hasPendingGuestImport = false,
        )

    fun onImportGuestDataFailed(state: TvFirstRunState): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.GuestDataPrompt ?: return state
        return state.copy(
            activeStep = cur.copy(
                busy = false,
                error = "Couldn't add your guest history. It's still on this TV.",
            ),
        )
    }

    fun onKeepGuestDataSeparate(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Linked,
            priorModeBeforeLinking = TvAccountMode.Linked,
            activeStep = null,
            hasKeptGuestData = true,
            hasPendingGuestImport = false,
        )

    fun formatCountdown(remainingSeconds: Int): String {
        val clamped = remainingSeconds.coerceAtLeast(0)
        val mins = clamped / 60
        val secs = clamped % 60
        return String.format(Locale.ROOT, "%d:%02d", mins, secs)
    }
}

/**
 * Engine callbacks for [TvCandidateLinkingController] so both [TvModel] and pure-JVM unit tests
 * exercise the exact same serialized attempt, cancellation, S4 reopen/verification, and timeout logic.
 */
interface TvCandidateLinkingHost {
    fun isVaultLocked(): Boolean
    fun defaultDeviceName(): String
    fun currentSettings(): Settings
    fun currentStatus(): Status?
    fun guestDataSummary(): TvGuestDataSummary
    fun onBeforeStartLinking() {}
    /** The link flow that reopened the node ended: applied, failed, stopped, or cancelled. */
    fun onLinkedReopenEnded() {}
    fun onVaultLockedRequired() {}
    fun onPairStatusUpdated(status: PairStatus) {}
    suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus
    suspend fun pairCancel(reason: String): PairStatus
    suspend fun reopenLinkedNode(
        settings: Settings,
        deviceName: String,
        keepCurrentStorage: Boolean,
        skipAutoMigrate: Boolean,
    ): Pair<Status, String?>
    suspend fun fetchStatus(): Status
    suspend fun fetchIdentity(): IdentityInfo
    suspend fun fetchAccountSyncStatus(): AccountSyncStatus
    suspend fun fetchLibraryEntries(): List<Entry>
    /**
     * Durably persists the exact committed `linkedStorageDir`, `linkedChannelKey`, and any pending S6
     * guest-data snapshot BEFORE transitioning UI to S5 `Linked` and BEFORE writing `tracker`.
     * Implementations MUST call `commitGate.tryBeginCommit()` before writing `TvPersistedAccountChoice`
     * (outside the settlement lock, under `NonCancellable`), then call `commitGate.markCommitted()` on
     * success or `commitGate.markCommitFailed()` and rethrow on failure.
     */
    suspend fun persistLinkedChoice(
        newState: TvFirstRunState,
        guestDataSummary: TvGuestDataSummary,
        commitGate: TvFinishingCommitGate,
    ): Boolean {
        if (!commitGate.tryBeginCommit()) return false
        commitGate.markCommitted()
        return true
    }
    suspend fun onLinkedVerified(
        verifiedChannelKey: String,
        settings: Settings,
        status: Status,
        identity: IdentityInfo,
        syncStatus: AccountSyncStatus,
        entries: List<Entry>,
        newState: TvFirstRunState,
    )
}

/**
 * Serialized controller for TV candidate QR linking (`S2`–`S5`).
 * Guarantees that Back / New code immediately invalidates in-flight coroutines and stale events,
 * reopens the exact committed store without auto-migration, verifies actual channel/account/library
 * load before showing S5 Linked, and never fabricates `rolledBack = true` on local timeout.
 */
class TvCandidateLinkingController(
    private val scope: CoroutineScope,
    private val stateFlow: MutableStateFlow<TvFirstRunState>,
    private val host: TvCandidateLinkingHost,
    private val finishingTimeoutMs: Long = TvFirstRunLogic.FINISHING_TIMEOUT_MS,
    private val awaitFinishingTimeout: suspend () -> Unit = { delay(finishingTimeoutMs) },
    private val onFinishingWatchdogFinished: () -> Unit = {},
) {
    val state: StateFlow<TvFirstRunState> = stateFlow.asStateFlow()

    private val rpcMutex = Mutex()
    private val settlementLock = Any()
    private val attemptSettlement = HashMap<Long, TvFinishingSettlement>()
    private var postCommitAttemptId: Long? = null
    private var startJob: Job? = null
    private var finishingTimeoutJob: Job? = null
    private var finalizeLinkJob: Job? = null

    fun startLinkCandidate(): Boolean {
        if (synchronized(settlementLock) { isCommitWinnerInFlightLocked(stateFlow.value) }) return false
        if (host.isVaultLocked()) {
            val startedLocked = synchronized(settlementLock) {
                val cur = stateFlow.value
                if (isCommitWinnerInFlightLocked(cur)) return@synchronized false
                if (attemptSettlement[cur.activeAttemptId] == null) {
                    attemptSettlement[cur.activeAttemptId] = TvFinishingSettlement.FailedOrCancelled
                }
                attemptSettlement.keys.retainAll { it >= cur.activeAttemptId }
                stateFlow.value = TvFirstRunLogic.startLinking(cur, vaultLocked = true)
                true
            }
            if (!startedLocked) return false
            cancelInFlightJobs()
            host.onVaultLockedRequired()
            return true
        }
        host.onBeforeStartLinking()
        val myAttemptId = synchronized(settlementLock) {
            val cur = stateFlow.value
            if (isCommitWinnerInFlightLocked(cur)) return false
            if (attemptSettlement[cur.activeAttemptId] == null) {
                attemptSettlement[cur.activeAttemptId] = TvFinishingSettlement.FailedOrCancelled
            }
            attemptSettlement.keys.retainAll { it >= cur.activeAttemptId }
            val next = TvFirstRunLogic.startLinking(cur, vaultLocked = false)
            stateFlow.value = next
            next.activeAttemptId
        }
        cancelInFlightJobs()

        startJob = scope.launch {
            rpcMutex.withLock {
                if (!isAttemptActive(myAttemptId)) return@withLock
                try {
                    runCatching { host.pairCancel("replaced") }
                    if (!isAttemptActive(myAttemptId)) return@withLock
                    val st = host.pairStartCandidate(
                        deviceName = host.defaultDeviceName(),
                        ttlMs = 300_000L,
                    )
                    if (!isAttemptActive(myAttemptId)) {
                        runCatching { host.pairCancel("cancelled") }
                        return@withLock
                    }
                    host.onPairStatusUpdated(st)
                    val payload = st.effectiveQrPayload
                    if (payload.isBlank()) {
                        stateFlow.value = TvFirstRunLogic.onQrStartFailed(
                            state = stateFlow.value,
                            vaultLocked = false,
                            detail = "Empty QR payload",
                            attemptId = myAttemptId,
                        )
                        return@withLock
                    }
                    val validCandidateMode = st.mode.isBlank() || st.mode.equals("candidate", ignoreCase = true)
                    if (!validCandidateMode || parseCandidatePairUri(payload).isFailure) {
                        runCatching { host.pairCancel("unsupported_mode") }
                        stateFlow.value = TvFirstRunLogic.onQrUnsupportedEngine(
                            state = stateFlow.value,
                            attemptId = myAttemptId,
                        )
                        return@withLock
                    }
                    stateFlow.value = TvFirstRunLogic.onQrReady(
                        state = stateFlow.value,
                        sessionId = st.sessionId,
                        qrPayload = payload,
                        expiresAtMs = st.expiresAt,
                        attemptId = myAttemptId,
                    )
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    if (!isAttemptActive(myAttemptId)) return@withLock
                    val msg = e.message.orEmpty()
                    val isLocked = msg.contains("vault_locked", ignoreCase = true) ||
                        msg.contains("vault is locked", ignoreCase = true) ||
                        msg.contains("unlock", ignoreCase = true)
                    stateFlow.value = TvFirstRunLogic.onQrStartFailed(
                        state = stateFlow.value,
                        vaultLocked = isLocked,
                        detail = msg.takeIf { it.isNotBlank() },
                        attemptId = myAttemptId,
                    )
                    if (isLocked) {
                        host.onVaultLockedRequired()
                    }
                }
            }
        }
        return true
    }

    fun cancelLinkCandidate(): Boolean {
        val cancelEpoch = synchronized(settlementLock) {
            val cur = stateFlow.value
            if (isCommitWinnerInFlightLocked(cur)) return false
            if (attemptSettlement[cur.activeAttemptId] == null) {
                attemptSettlement[cur.activeAttemptId] = TvFinishingSettlement.FailedOrCancelled
            }
            val cancelled = TvFirstRunLogic.cancelLinking(cur)
            stateFlow.value = cancelled
            cancelled.activeAttemptId
        }
        cancelInFlightJobs()
        scope.launch {
            rpcMutex.withLock {
                if (stateFlow.value.activeAttemptId != cancelEpoch) return@withLock
                runCatching { host.pairCancel("cancelled") }.onSuccess(host::onPairStatusUpdated)
            }
        }
        return true
    }

    fun reportSasMismatch() {
        val cur = stateFlow.value
        val myAttemptId = cur.activeAttemptId
        stateFlow.value = TvFirstRunLogic.onReportLocalSasMismatch(cur)
        scope.launch {
            rpcMutex.withLock {
                if (stateFlow.value.activeAttemptId != myAttemptId) return@withLock
                runCatching { host.pairCancel("mismatch") }.onSuccess(host::onPairStatusUpdated)
            }
        }
    }

    fun onQrCodeExpired() {
        val cur = stateFlow.value
        val myAttemptId = cur.activeAttemptId
        val mySessionId = cur.activeSessionId
        val next = TvFirstRunLogic.onQrExpired(cur, attemptId = myAttemptId, sessionId = mySessionId)
        if (next == cur) return
        stateFlow.value = next
        scope.launch {
            rpcMutex.withLock {
                if (stateFlow.value.activeAttemptId != myAttemptId) return@withLock
                runCatching { host.pairCancel("expired") }.onSuccess(host::onPairStatusUpdated)
            }
        }
    }

    fun onBackFromFinishing() {
        val cur = stateFlow.value
        val step = cur.activeStep as? TvFirstRunStep.Finishing ?: return
        if (step.failure != null) {
            cancelLinkCandidate()
        } else {
            stateFlow.value = TvFirstRunLogic.onBackDuringFinishing(cur)
        }
    }

    fun handlePairEvent(event: PairEvent) {
        val before = stateFlow.value
        val outcome = TvFirstRunLogic.onPairEventChecked(before, event)
        if (!outcome.accepted) return
        val next = outcome.state
        stateFlow.value = next
        val attemptId = next.activeAttemptId
        val sessionId = next.activeSessionId.ifBlank { event.sessionId }
        when (event.type.lowercase(Locale.ROOT)) {
            "reopening", "verifying", "refreshing" ->
                startFinishingTimeoutWatchdog(attemptId = attemptId, sessionId = sessionId)
            "linked" -> finalizeCandidateLink(attemptId = attemptId, sessionId = sessionId, event = event)
            "failed" -> {
                finishingTimeoutJob?.cancel()
                finishingTimeoutJob = null
                if (event.reason.equals("vault_locked", ignoreCase = true)) {
                    host.onVaultLockedRequired()
                }
            }
        }
    }

    private fun isAttemptActive(attemptId: Long): Boolean {
        val cur = stateFlow.value
        return cur.accountMode == TvAccountMode.Linking && cur.activeAttemptId == attemptId
    }

    private fun isSessionActive(attemptId: Long, sessionId: String): Boolean {
        val cur = stateFlow.value
        if (cur.accountMode != TvAccountMode.Linking || cur.activeAttemptId != attemptId) return false
        return sessionId.isBlank() || cur.activeSessionId.isBlank() || cur.activeSessionId == sessionId
    }

    private fun isCommitWinnerInFlightLocked(cur: TvFirstRunState): Boolean {
        if (postCommitAttemptId != null) return true
        val settlement = attemptSettlement[cur.activeAttemptId]
        return settlement == TvFinishingSettlement.Committing ||
            settlement == TvFinishingSettlement.CommittedFinishing
    }

    private fun cancelInFlightJobs() {
        startJob?.cancel()
        startJob = null
        finishingTimeoutJob?.cancel()
        finishingTimeoutJob = null
        finalizeLinkJob?.cancel()
        finalizeLinkJob = null
    }

    private val awaitReopenTimeout: suspend () -> Unit = {
        repeat(TvFirstRunLogic.REOPEN_TIMEOUT_PERIODS) { awaitFinishingTimeout() }
    }

    private fun stopFinishingTimeoutWatchdog() {
        finishingTimeoutJob?.cancel()
        finishingTimeoutJob = null
    }

    private fun startFinishingTimeoutWatchdog(
        attemptId: Long,
        sessionId: String,
        awaitTimeout: suspend () -> Unit = awaitFinishingTimeout,
        step: String = "timeout",
    ) {
        if (finishingTimeoutJob?.isActive == true) return
        finishingTimeoutJob = scope.launch {
            try {
                awaitTimeout()
                val wonTimeout = synchronized(settlementLock) {
                    if (!isSessionActive(attemptId, sessionId)) return@synchronized false
                    val cur = stateFlow.value
                    val curStep = cur.activeStep
                    if (curStep !is TvFirstRunStep.Finishing || curStep.failure != null) return@synchronized false
                    if (attemptSettlement[attemptId] != null) return@synchronized false
                    attemptSettlement[attemptId] = TvFinishingSettlement.FailedOrCancelled
                    // Immediately terminal: do not block on pairCancel during S4 deliver, close the session
                    // so any late progress/linked event is unconditionally ignored, and never fabricate rolledBack = true.
                    stateFlow.value = TvFirstRunLogic.onFinishingFailed(
                        state = cur,
                        step = step,
                        reason = "timeout",
                        rolledBack = false,
                        timedOut = true,
                        attemptId = attemptId,
                        sessionId = sessionId,
                        closeSession = true,
                    )
                    true
                }
                if (!wonTimeout) return@launch
                finalizeLinkJob?.cancel()
                finalizeLinkJob = null
                finishingTimeoutJob = null
            } finally {
                onFinishingWatchdogFinished()
            }
        }
    }

    private fun finalizeCandidateLink(attemptId: Long, sessionId: String, event: PairEvent) {
        if (finalizeLinkJob?.isActive == true) return
        finalizeLinkJob = scope.launch {
            var enteredPostCommit = false
            var reopened = false
            try {
                if (!isSessionActive(attemptId, sessionId)) return@launch
                val expectedChannel = event.channelKey.trim().lowercase(Locale.ROOT)
                val expectedAccount = event.accountKey.trim().lowercase(Locale.ROOT)
                val baseSettings = host.currentSettings()
                val nextSettings = baseSettings.copy(
                    tracker = expectedChannel.ifBlank { baseSettings.tracker },
                    mnemonic = "",
                )
                val curStatus = host.currentStatus()
                val needsReopen = event.reopenNeeded ||
                    curStatus?.guest == true ||
                    (expectedChannel.isNotBlank() && curStatus?.channel?.lowercase(Locale.ROOT) != expectedChannel)
                var reopenedStatus: Status? = null
                if (needsReopen) {
                    reopened = true
                    // The 60 s watchdog times the network pairing. Closing the node waits for a running blob copy
                    // (src/node/blobs.js), which can take many minutes, so the reopen has its own longer deadline.
                    stopFinishingTimeoutWatchdog()
                    startFinishingTimeoutWatchdog(attemptId, sessionId, awaitReopenTimeout, step = "reopening")
                    reopenedStatus = host.reopenLinkedNode(
                        settings = nextSettings,
                        deviceName = host.defaultDeviceName(),
                        keepCurrentStorage = true,
                        skipAutoMigrate = true,
                    ).first
                    stopFinishingTimeoutWatchdog()
                }
                if (!isSessionActive(attemptId, sessionId)) return@launch
                startFinishingTimeoutWatchdog(attemptId = attemptId, sessionId = sessionId)

                // Fetch actual post-reopen status, identity, account sync status, and library entries.
                val latestStatus = host.fetchStatus()
                val latestIdentity = host.fetchIdentity()
                val latestSync = host.fetchAccountSyncStatus()
                val entries = host.fetchLibraryEntries()
                if (!isSessionActive(attemptId, sessionId)) return@launch

                val verification = TvFirstRunLogic.verifyReopenedLinkedState(
                    expectedChannelKey = expectedChannel,
                    expectedAccountKey = expectedAccount,
                    reopenedStatus = latestStatus,
                    reopenedIdentity = latestIdentity,
                    reopenedSyncStatus = latestSync,
                    libraryLoaded = true,
                )
                if (!verification.ok) {
                    throw IllegalStateException(verification.failureReason)
                }

                val finalSettings = nextSettings.copy(tracker = verification.verifiedChannelKey)
                val accountLabel = event.inviterName.trim().ifBlank { "your phone" }
                val selfAlias = latestIdentity.writers
                    .firstOrNull { it.selfDevice }
                    ?.alias
                    ?.takeIf { it.isNotBlank() && !it.equals("primary", ignoreCase = true) }
                    ?: host.defaultDeviceName()
                val committedStorageDir = latestStatus.storageDir.trim()
                    .ifBlank { reopenedStatus?.storageDir?.trim().orEmpty() }
                    .ifBlank { curStatus?.storageDir?.trim().orEmpty() }
                val summary = host.guestDataSummary()
                val done = TvFirstRunLogic.onFinishingAllStepsPassed(
                    state = stateFlow.value,
                    accountName = accountLabel,
                    deviceName = selfAlias,
                    guestDataSummary = summary,
                    linkedStorageDir = committedStorageDir,
                    linkedChannelKey = verification.verifiedChannelKey,
                    attemptId = attemptId,
                    sessionId = sessionId,
                )
                if (done.accountMode != TvAccountMode.Linked) return@launch
                val commitGate = object : TvFinishingCommitGate {
                    override fun tryBeginCommit(): Boolean = synchronized(settlementLock) {
                        if (!isSessionActive(attemptId, sessionId)) return false
                        if (attemptSettlement[attemptId] != null) return false
                        attemptSettlement[attemptId] = TvFinishingSettlement.Committing
                        postCommitAttemptId = attemptId
                        true
                    }

                    override fun markCommitted() {
                        synchronized(settlementLock) {
                            if (attemptSettlement[attemptId] == TvFinishingSettlement.Committing) {
                                attemptSettlement[attemptId] = TvFinishingSettlement.CommittedFinishing
                            }
                        }
                    }

                    override fun markCommitFailed() {
                        synchronized(settlementLock) {
                            if (attemptSettlement[attemptId] == TvFinishingSettlement.Committing) {
                                attemptSettlement[attemptId] = TvFinishingSettlement.FailedOrCancelled
                            }
                            if (postCommitAttemptId == attemptId) {
                                postCommitAttemptId = null
                            }
                        }
                    }
                }
                // Durably commit store pin + channel key + pending S6 guard BEFORE showing S5 or writing `tracker`.
                // Disk I/O runs outside `settlementLock`; once `tryBeginCommit()` succeeds, timeout/cancel/restart
                // defer to this winning commit until `onLinkedVerified` finishes exiting.
                val committed = host.persistLinkedChoice(done, summary, commitGate)
                if (!committed) return@launch
                enteredPostCommit = true
                finishingTimeoutJob?.cancel()
                finishingTimeoutJob = null
                synchronized(settlementLock) {
                    attemptSettlement[attemptId] = TvFinishingSettlement.CommittedFinishing
                    postCommitAttemptId = attemptId
                    stateFlow.value = done
                }
                try {
                    host.onLinkedVerified(
                        verifiedChannelKey = verification.verifiedChannelKey,
                        settings = finalSettings,
                        status = latestStatus,
                        identity = latestIdentity,
                        syncStatus = latestSync,
                        entries = entries,
                        newState = done,
                    )
                } finally {
                    synchronized(settlementLock) {
                        attemptSettlement[attemptId] = TvFinishingSettlement.Completed
                        if (postCommitAttemptId == attemptId) {
                            postCommitAttemptId = null
                        }
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (enteredPostCommit) return@launch
                finishingTimeoutJob?.cancel()
                finishingTimeoutJob = null
                synchronized(settlementLock) {
                    if (postCommitAttemptId == attemptId) {
                        postCommitAttemptId = null
                    }
                    if (!isSessionActive(attemptId, sessionId)) return@launch
                    if (attemptSettlement[attemptId] == TvFinishingSettlement.Committing) {
                        attemptSettlement[attemptId] = TvFinishingSettlement.FailedOrCancelled
                    }
                    stateFlow.value = TvFirstRunLogic.onFinishingFailed(
                        state = stateFlow.value,
                        step = "refreshing",
                        reason = e.message ?: "reopen_failed",
                        rolledBack = false,
                        attemptId = attemptId,
                        sessionId = sessionId,
                        closeSession = true,
                    )
                }
            } finally {
                if (reopened) host.onLinkedReopenEnded()
            }
        }
    }
}

interface TvRemoteAccountSyncHost {
    fun currentFirstRunState(): TvFirstRunState
    fun currentSettings(): Settings
    fun currentStatus(): Status?
    fun currentWatchHistory(): Map<String, WatchProgress>
    fun isVaultLocked(): Boolean
    fun isVaultConfigured(): Boolean
    fun sessionVaultKey(): String?
    fun guestDataSummary(): TvGuestDataSummary
    fun defaultDeviceName(): String
    suspend fun fetchAccountSyncStatus(): AccountSyncStatus
    fun onAccountSyncStatusUpdated(status: AccountSyncStatus)
    suspend fun fetchAccountState(): AccountState
    fun onSettingsUpdated(next: Settings)
    suspend fun openChannelUri(uri: String)
    /** The watch history was cleared on some device: removes the rows that [state] names from this TV. */
    suspend fun onWatchCleared(state: AccountState) {}
    fun onWatchHistoryUpdated(next: Map<String, WatchProgress>)
    fun onNetworkPrefsAppliedLocally(next: Settings)
    suspend fun reopenNodeForNetworkPrefs(
        settings: Settings,
        deviceName: String,
        vaultKey: String?,
        storageDirOverride: String?,
        skipAutoMigrate: Boolean,
        shouldProceed: () -> Boolean,
    ): Pair<Status, String?>
    fun onNodeReopened(status: Status, apiUrl: String?)
    fun onRefreshRequested()
}

/**
 * Epoch- and account-identity-scoped remote account sync coordinator shared between [TvModel]
 * and unit tests. Captures a monotonic epoch + channelKey + storageDir token before any suspension
 * and re-validates after every suspend point (including `accountState`, `openUri`, and before
 * applying network preferences or reopening the node) so an in-flight Account A sync that resumes
 * after S4 completes linking to Account B is discarded and never overwrites Account B.
 */
class TvRemoteAccountSyncCoordinator(
    private val host: TvRemoteAccountSyncHost,
) {
    private val accountEpoch = AtomicLong(0L)
    private val activeSyncCount = AtomicInteger(0)
    @Volatile var deferredAccountSyncAfterLink: Boolean = false

    val isApplyingRemoteSync: Boolean
        get() = activeSyncCount.get() > 0

    fun bumpAccountEpoch(): Long = accountEpoch.incrementAndGet()

    private val historyClears = AtomicInteger(0)

    /** The history was cleared here: a sync that read the account before that must not bring its rows back. */
    fun onHistoryClearedHere() {
        historyClears.incrementAndGet()
    }

    fun currentToken(): TvAccountSyncToken {
        val state = host.currentFirstRunState()
        val status = host.currentStatus()
        val settings = host.currentSettings()
        val channelKey = state.linkedChannelKey.trim()
            .ifBlank { status?.channel?.trim().orEmpty() }
            .ifBlank { settings.tracker.trim() }
        val storageDir = state.linkedStorageDir.trim()
            .ifBlank { status?.storageDir?.trim().orEmpty() }
        return TvAccountSyncToken(
            epoch = accountEpoch.get(),
            channelKey = channelKey,
            storageDir = storageDir,
        )
    }

    fun isTokenCurrent(snapshot: TvAccountSyncToken): Boolean =
        TvFirstRunLogic.isAccountSyncTokenValid(snapshot, currentToken())

    suspend fun syncFromAccount(unlockVaultKey: String? = null) {
        val snapshotToken = currentToken()
        if (TvFirstRunLogic.shouldDeferRemoteNetworkReopen(host.currentFirstRunState())) {
            deferredAccountSyncAfterLink = true
            return
        }
        runCatching { host.fetchAccountSyncStatus() }.onSuccess { syncSt ->
            if (!isTokenCurrent(snapshotToken)) return
            host.onAccountSyncStatusUpdated(syncSt)
        }
        if (!isTokenCurrent(snapshotToken)) return
        if (host.isVaultLocked()) return
        val clearsBefore = historyClears.get()
        val remote = runCatching { host.fetchAccountState() }.getOrNull() ?: return
        if (!isTokenCurrent(snapshotToken)) {
            if (TvFirstRunLogic.shouldDeferRemoteNetworkReopen(host.currentFirstRunState())) {
                deferredAccountSyncAfterLink = true
            }
            return
        }
        if (TvFirstRunLogic.shouldDeferRemoteNetworkReopen(host.currentFirstRunState())) {
            deferredAccountSyncAfterLink = true
            return
        }
        activeSyncCount.incrementAndGet()
        try {
            val ownKey = host.currentStatus()?.channel?.takeIf { it.isNotBlank() } ?: host.currentSettings().tracker
            val (nextSettings, addedSources, sourcesChanged) = TvStateLogic.mergeRemoteSources(
                current = host.currentSettings(),
                ownChannelKey = ownKey,
                remoteSources = remote.sources,
            )
            if (sourcesChanged) {
                if (!isTokenCurrent(snapshotToken)) return
                host.onSettingsUpdated(nextSettings)
                for (added in addedSources) {
                    if (!isTokenCurrent(snapshotToken)) return
                    val querySuffix = if (added.alias.isNotBlank()) {
                        "?name=${URLEncoder.encode(added.alias, "UTF-8")}"
                    } else ""
                    runCatching { host.openChannelUri("peartube://channel/${added.key}$querySuffix") }
                    if (!isTokenCurrent(snapshotToken)) return
                }
                host.onRefreshRequested()
            }

            if (!isTokenCurrent(snapshotToken)) return
            if (historyClears.get() == clearsBefore) host.onWatchCleared(remote)
            if (!isTokenCurrent(snapshotToken)) return
            // Checked again: the person can clear while the line above works on the files.
            if (historyClears.get() == clearsBefore) {
                val (mergedWatch, watchChanged) = TvStateLogic.mergeWatchHistory(
                    host.currentWatchHistory(),
                    remote.watchHistory,
                )
                if (watchChanged) host.onWatchHistoryUpdated(mergedWatch)
            }

            remote.networkPrefs?.let { prefs ->
                mergeRemoteNetworkPrefs(
                    prefs = prefs,
                    unlockVaultKey = unlockVaultKey,
                    snapshotToken = snapshotToken,
                )
            }
        } finally {
            activeSyncCount.decrementAndGet()
        }
    }

    suspend fun mergeRemoteNetworkPrefs(
        prefs: AccountNetworkPrefs,
        unlockVaultKey: String? = null,
        snapshotToken: TvAccountSyncToken = currentToken(),
    ) {
        val decision = TvFirstRunLogic.decideRemoteNetworkPrefsMerge(
            state = host.currentFirstRunState(),
            snapshotToken = snapshotToken,
            currentToken = currentToken(),
            hasPendingGuestData = host.guestDataSummary().hasAny,
        )
        if (!decision.applyNow) {
            if (decision.schedulePostLinkResync) {
                deferredAccountSyncAfterLink = true
            }
            return
        }
        val reopenOpts = decision.reopenOptions
        val cur = host.currentSettings()
        if (cur.privateRouting == prefs.privateRouting &&
            cur.relayThrough == prefs.relayThrough &&
            cur.bootstrap == prefs.bootstrap
        ) {
            return
        }
        if (!isTokenCurrent(snapshotToken)) return
        // Preserve hardware-local cacheMaxGb & lanDiscovery
        val next = cur.copy(
            privateRouting = prefs.privateRouting,
            relayThrough = prefs.relayThrough,
            bootstrap = prefs.bootstrap,
        )
        host.onNetworkPrefsAppliedLocally(next)
        val effectiveVaultKey = unlockVaultKey?.takeIf { it.isNotBlank() } ?: host.sessionVaultKey()
        if (!host.isVaultConfigured() || !effectiveVaultKey.isNullOrBlank()) {
            val shouldProceedGuard: () -> Boolean = {
                isTokenCurrent(snapshotToken) &&
                    !TvFirstRunLogic.shouldDeferRemoteNetworkReopen(host.currentFirstRunState())
            }
            if (!shouldProceedGuard()) return
            runCatching {
                host.reopenNodeForNetworkPrefs(
                    settings = next,
                    deviceName = host.defaultDeviceName(),
                    vaultKey = effectiveVaultKey,
                    storageDirOverride = reopenOpts.storageDirOverride,
                    skipAutoMigrate = reopenOpts.skipAutoMigrate,
                    shouldProceed = shouldProceedGuard,
                )
            }.onSuccess { (st, resolvedApi) ->
                if (!isTokenCurrent(snapshotToken)) return
                host.onNodeReopened(st, resolvedApi)
                host.onRefreshRequested()
            }
        }
    }
}

/**
 * Worker/session boundary shared between [TvModel] (via [ReceiverWorker]) and unit tests
 * (via [ReceiverWorkletSession]) so production wiring and worker `startLock` serialization are
 * tested directly without mock lifecycle stubs.
 */
internal interface TvLinkingEngine {
    suspend fun pairStart(deviceName: String, ttlMs: Long?, mode: String): PairStatus
    suspend fun pairCancel(reason: String): PairStatus
    suspend fun startNodeAndReceiver(
        settings: Settings,
        name: String,
        openAuth: Boolean,
        vaultKey: String?,
        guest: Boolean,
        storageDirOverride: String?,
        keepCurrentStorage: Boolean,
        skipAutoMigrate: Boolean,
        shouldProceed: () -> Boolean,
    ): Pair<Status, TvReceiverInfo>
    suspend fun status(): Status
    suspend fun identity(revealMnemonic: Boolean = false): IdentityInfo
    suspend fun accountSyncStatus(): AccountSyncStatus
    suspend fun accountState(): AccountState
    suspend fun search(id: String? = null): List<Entry>
    suspend fun openUri(uri: String): OpenUriResult
    suspend fun vaultStatus(): VaultStatus
}

internal interface TvLinkingAndSyncStateCallbacks {
    fun currentSettings(): Settings
    fun currentStatus(): Status?
    fun currentWatchHistory(): Map<String, WatchProgress>
    fun isVaultLocked(): Boolean
    fun isVaultConfigured(): Boolean
    fun sessionVaultKey(): String?
    fun guestDataSummary(): TvGuestDataSummary
    fun defaultDeviceName(): String
    fun onBeforeStartLinkingUi() {}
    /** The node starts to open the account of a link that is not verified yet. */
    fun onLinkedAccountReopening() {}
    /** The link flow that reopened the node ended: applied, failed, stopped, or cancelled. */
    fun onLinkedAccountReopenEnded() {}
    fun onVaultLockedRequired() {}
    fun onPairStatusUpdated(status: PairStatus) {}
    fun onAccountSyncStatusUpdated(status: AccountSyncStatus) {}
    fun onSettingsUpdated(next: Settings)
    suspend fun onWatchCleared(state: AccountState) {}
    fun onWatchHistoryUpdated(next: Map<String, WatchProgress>)
    fun onNetworkPrefsAppliedLocally(next: Settings)
    fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?)
    fun onRefreshRequested() {}
    suspend fun persistLinkedChoice(
        newState: TvFirstRunState,
        guestDataSummary: TvGuestDataSummary,
        commitGate: TvFinishingCommitGate,
    ): Boolean {
        if (!commitGate.tryBeginCommit()) return false
        commitGate.markCommitted()
        return true
    }
    suspend fun onLinkedStateApplied(
        verifiedChannelKey: String,
        settings: Settings,
        status: Status,
        identity: IdentityInfo,
        syncStatus: AccountSyncStatus,
        entries: List<Entry>,
        newState: TvFirstRunState,
    )
    fun onVaultStatusUpdated(status: VaultStatus) {}
    fun onPostLinkExternalRefresh() {}
}

/**
 * Shared production wiring between [TvCandidateLinkingController], [TvRemoteAccountSyncCoordinator],
 * and [TvLinkingEngine] (`ReceiverWorker` / `ReceiverWorkletSession`). Used directly by [TvModel]
 * and unit tests so epoch bumps, `startLock` pre-start guards, post-commit sync, and `openUri`
 * interleavings run through the exact same production code path.
 */
internal class TvLinkingAndSyncWiring(
    scope: CoroutineScope,
    private val firstRunState: MutableStateFlow<TvFirstRunState>,
    private val engine: TvLinkingEngine,
    private val callbacks: TvLinkingAndSyncStateCallbacks,
    finishingTimeoutMs: Long = TvFirstRunLogic.FINISHING_TIMEOUT_MS,
    awaitFinishingTimeout: suspend () -> Unit = { delay(finishingTimeoutMs) },
    onFinishingWatchdogFinished: () -> Unit = {},
) {
    val syncCoordinator: TvRemoteAccountSyncCoordinator = TvRemoteAccountSyncCoordinator(
        host = object : TvRemoteAccountSyncHost {
            override fun currentFirstRunState(): TvFirstRunState = firstRunState.value
            override fun currentSettings(): Settings = callbacks.currentSettings()
            override fun currentStatus(): Status? = callbacks.currentStatus()
            override fun currentWatchHistory(): Map<String, WatchProgress> = callbacks.currentWatchHistory()
            override fun isVaultLocked(): Boolean = callbacks.isVaultLocked()
            override fun isVaultConfigured(): Boolean = callbacks.isVaultConfigured()
            override fun sessionVaultKey(): String? = callbacks.sessionVaultKey()
            override fun guestDataSummary(): TvGuestDataSummary = callbacks.guestDataSummary()
            override fun defaultDeviceName(): String = callbacks.defaultDeviceName()
            override suspend fun fetchAccountSyncStatus(): AccountSyncStatus = engine.accountSyncStatus()
            override fun onAccountSyncStatusUpdated(status: AccountSyncStatus) =
                callbacks.onAccountSyncStatusUpdated(status)
            override suspend fun fetchAccountState(): AccountState = engine.accountState()
            override fun onSettingsUpdated(next: Settings) = callbacks.onSettingsUpdated(next)
            override suspend fun openChannelUri(uri: String) {
                engine.openUri(uri)
            }
            override suspend fun onWatchCleared(state: AccountState) = callbacks.onWatchCleared(state)
            override fun onWatchHistoryUpdated(next: Map<String, WatchProgress>) =
                callbacks.onWatchHistoryUpdated(next)
            override fun onNetworkPrefsAppliedLocally(next: Settings) =
                callbacks.onNetworkPrefsAppliedLocally(next)
            override suspend fun reopenNodeForNetworkPrefs(
                settings: Settings,
                deviceName: String,
                vaultKey: String?,
                storageDirOverride: String?,
                skipAutoMigrate: Boolean,
                shouldProceed: () -> Boolean,
            ): Pair<Status, String?> {
                val (st, rec) = engine.startNodeAndReceiver(
                    settings = settings,
                    name = deviceName,
                    openAuth = true,
                    vaultKey = vaultKey,
                    guest = false,
                    storageDirOverride = storageDirOverride,
                    keepCurrentStorage = false,
                    skipAutoMigrate = skipAutoMigrate,
                    shouldProceed = shouldProceed,
                )
                return st to (rec.apiUrl ?: st.apiUrl)
            }
            override fun onNodeReopened(status: Status, apiUrl: String?) =
                callbacks.onNodeStatusAndApiUpdated(status, apiUrl)
            override fun onRefreshRequested() = callbacks.onRefreshRequested()
        },
    )

    val linkingController: TvCandidateLinkingController = TvCandidateLinkingController(
        scope = scope,
        stateFlow = firstRunState,
        finishingTimeoutMs = finishingTimeoutMs,
        awaitFinishingTimeout = awaitFinishingTimeout,
        onFinishingWatchdogFinished = onFinishingWatchdogFinished,
        host = object : TvCandidateLinkingHost {
            override fun isVaultLocked(): Boolean = callbacks.isVaultLocked()
            override fun defaultDeviceName(): String = callbacks.defaultDeviceName()
            override fun currentSettings(): Settings = callbacks.currentSettings()
            override fun currentStatus(): Status? = callbacks.currentStatus()
            override fun guestDataSummary(): TvGuestDataSummary = callbacks.guestDataSummary()
            override fun onBeforeStartLinking() {
                syncCoordinator.bumpAccountEpoch()
                syncCoordinator.deferredAccountSyncAfterLink = false
                callbacks.onBeforeStartLinkingUi()
            }
            override fun onLinkedReopenEnded() = callbacks.onLinkedAccountReopenEnded()
            override fun onVaultLockedRequired() = callbacks.onVaultLockedRequired()
            override fun onPairStatusUpdated(status: PairStatus) = callbacks.onPairStatusUpdated(status)
            override suspend fun pairStartCandidate(deviceName: String, ttlMs: Long): PairStatus =
                engine.pairStart(deviceName = deviceName, ttlMs = ttlMs, mode = "candidate")
            override suspend fun pairCancel(reason: String): PairStatus = engine.pairCancel(reason)
            override suspend fun reopenLinkedNode(
                settings: Settings,
                deviceName: String,
                keepCurrentStorage: Boolean,
                skipAutoMigrate: Boolean,
            ): Pair<Status, String?> {
                callbacks.onLinkedAccountReopening()
                val (started, recInfo) = engine.startNodeAndReceiver(
                    settings = settings,
                    name = deviceName,
                    openAuth = true,
                    vaultKey = callbacks.sessionVaultKey(),
                    guest = false,
                    storageDirOverride = null,
                    keepCurrentStorage = keepCurrentStorage,
                    skipAutoMigrate = skipAutoMigrate,
                    shouldProceed = { true },
                )
                val resolvedApi = recInfo.apiUrl ?: started.apiUrl
                callbacks.onNodeStatusAndApiUpdated(started, resolvedApi)
                return started to resolvedApi
            }
            override suspend fun fetchStatus(): Status = engine.status()
            override suspend fun fetchIdentity(): IdentityInfo = engine.identity()
            override suspend fun fetchAccountSyncStatus(): AccountSyncStatus = engine.accountSyncStatus()
            override suspend fun fetchLibraryEntries(): List<Entry> = engine.search()
            override suspend fun persistLinkedChoice(
                newState: TvFirstRunState,
                guestDataSummary: TvGuestDataSummary,
                commitGate: TvFinishingCommitGate,
            ): Boolean = callbacks.persistLinkedChoice(newState, guestDataSummary, commitGate)
            override suspend fun onLinkedVerified(
                verifiedChannelKey: String,
                settings: Settings,
                status: Status,
                identity: IdentityInfo,
                syncStatus: AccountSyncStatus,
                entries: List<Entry>,
                newState: TvFirstRunState,
            ) {
                syncCoordinator.bumpAccountEpoch()
                callbacks.onLinkedStateApplied(
                    verifiedChannelKey = verifiedChannelKey,
                    settings = settings,
                    status = status,
                    identity = identity,
                    syncStatus = syncStatus,
                    entries = entries,
                    newState = newState,
                )
                runCatching { engine.vaultStatus() }.onSuccess(callbacks::onVaultStatusUpdated)
                syncCoordinator.deferredAccountSyncAfterLink = false
                runCatching { syncCoordinator.syncFromAccount() }
                if (syncCoordinator.deferredAccountSyncAfterLink) {
                    syncCoordinator.deferredAccountSyncAfterLink = false
                    runCatching { syncCoordinator.syncFromAccount() }
                }
                callbacks.onPostLinkExternalRefresh()
            }
        },
    )
}

/**
 * Host contract for [TvFirstRunAccountActions], shared directly by [TvModel] and Robolectric UI
 * flow tests so first-run choice persistence, standalone channel creation, kept-guest snapshot
 * persistence, and S6 guest-data import execute the exact same production code path.
 */
interface TvFirstRunAccountActionsHost {
    fun isVaultLocked(): Boolean
    fun defaultDeviceName(): String
    fun currentSettings(): Settings
    fun currentStatus(): Status?
    fun currentWatchHistory(): Map<String, WatchProgress>
    fun localOwnPublishedEntryCount(): Int
    suspend fun ensureVault()
    suspend fun startStandaloneNodeAndReceiver(
        settings: Settings,
        deviceName: String,
    ): Pair<Status, String?>
    suspend fun migrateLocalLibrary()
    suspend fun accountPut(key: String, value: JSONObject)
    suspend fun openChannelUri(uri: String)
    fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?)
    fun onSettingsUpdated(next: Settings)
    fun onAccountEpochBumped()
    fun onNavigateHome()
    fun onNotice(message: String)
    fun onRefreshCore()
    fun onSyncFromAccount()
}

/**
 * Production controller for TV first-run account actions (S1 Just browse, S3 Start a new channel,
 * S5 Continue, S6 Keep separate / Import guest history, and disk-backed guest snapshot lifecycle).
 */
class TvFirstRunAccountActions(
    private val scope: CoroutineScope,
    private val diskIo: CoroutineDispatcher,
    private val castDir: File,
    private val stateFlow: MutableStateFlow<TvFirstRunState>,
    private val host: TvFirstRunAccountActionsHost,
) {
    private val keptGuestSnapshotFile = File(castDir, "guest-data-snapshot.json")

    private var preLinkWatchSnapshot: Map<String, WatchProgress> = emptyMap()
    private var preLinkSourcesSnapshot: List<SourceSpec> = emptyList()
    private var preLinkStandaloneItemCount: Int = 0
    private var preLinkWasStandalone: Boolean = false

    fun guestDataSummary(): TvGuestDataSummary = TvGuestDataSummary(
        watchedCount = preLinkWatchSnapshot.size,
        sourcesCount = preLinkSourcesSnapshot.size,
        standaloneItemCount = if (preLinkWasStandalone) preLinkStandaloneItemCount else 0,
        fromStandalone = preLinkWasStandalone,
    )

    fun chooseJustBrowse() {
        val next = TvFirstRunLogic.chooseJustBrowse(stateFlow.value)
        stateFlow.value = next
        persistAccountChoice(next)
        host.onNavigateHome()
    }

    fun openStartNewChannelConfirm() {
        stateFlow.value = TvFirstRunLogic.openStartNewChannelConfirm(stateFlow.value)
    }

    fun dismissStartNewChannelConfirm() {
        stateFlow.value = TvFirstRunLogic.dismissStartNewChannelConfirm(stateFlow.value)
    }

    fun confirmStartNewChannel() {
        val curStep = stateFlow.value.activeStep as? TvFirstRunStep.ConfirmNewChannel
        if (curStep?.busy == true) return
        stateFlow.value = TvFirstRunLogic.startNewChannelBusy(stateFlow.value)
        scope.launch {
            try {
                host.ensureVault()
                val nextSettings = host.currentSettings().copy(tracker = "", mnemonic = "")
                val (started, apiUrl) = host.startStandaloneNodeAndReceiver(
                    settings = nextSettings,
                    deviceName = host.defaultDeviceName(),
                )
                host.onNodeStatusAndApiUpdated(started, apiUrl)
                runCatching { host.migrateLocalLibrary() }
                val finalSettings = if (started.channel.isNotBlank()) {
                    nextSettings.copy(tracker = started.channel)
                } else {
                    nextSettings
                }
                host.onSettingsUpdated(finalSettings)
                clearKeptGuestSnapshot()
                val done = TvFirstRunLogic.startNewChannelSucceeded(
                    state = stateFlow.value,
                    storageDir = started.storageDir,
                    channelKey = started.channel,
                )
                host.onAccountEpochBumped()
                stateFlow.value = done
                persistAccountChoice(done)
                host.onNavigateHome()
                host.onNotice("Channel started")
                host.onRefreshCore()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                stateFlow.value = TvFirstRunLogic.startNewChannelFailed(
                    stateFlow.value,
                    e.message ?: "Could not start a new channel.",
                )
            }
        }
    }

    fun continueFromLinked() {
        val summary = guestDataSummary()
        val next = TvFirstRunLogic.onContinueFromLinked(stateFlow.value, summary)
        stateFlow.value = next
        if (next.activeStep == null) {
            persistAccountChoice(next)
            host.onNavigateHome()
        }
    }

    fun openGuestDataImportFromAccount() {
        val summary = guestDataSummary()
        if (!summary.hasAny) return
        stateFlow.value = TvFirstRunLogic.openGuestDataImportFromAccount(stateFlow.value, summary)
    }

    fun importGuestData() {
        val curStep = stateFlow.value.activeStep as? TvFirstRunStep.GuestDataPrompt ?: return
        if (curStep.busy) return
        stateFlow.value = TvFirstRunLogic.onImportGuestDataStarted(stateFlow.value)
        scope.launch {
            try {
                if (host.isVaultLocked()) {
                    throw IllegalStateException("Vault is locked")
                }
                val ownChannel = host.currentStatus()?.channel.orEmpty()
                val now = System.currentTimeMillis()
                for (src in preLinkSourcesSnapshot) {
                    val key = src.key.trim().lowercase(Locale.ROOT)
                    if (key.isEmpty() || key == ownChannel.lowercase(Locale.ROOT)) continue
                    host.accountPut(
                        "source:$key",
                        JSONObject()
                            .put("key", key)
                            .put("kind", src.kind.ifBlank { "channel" })
                            .put("alias", src.alias)
                            .put("addedAt", now),
                    )
                    val querySuffix = if (src.alias.isNotBlank()) {
                        "?name=${URLEncoder.encode(src.alias, "UTF-8")}"
                    } else ""
                    runCatching { host.openChannelUri("peartube://channel/$key$querySuffix") }
                }
                for ((key, prog) in preLinkWatchSnapshot) {
                    host.accountPut("watch:$key", prog.accountJson().put("key", key))
                }
                if (preLinkStandaloneItemCount > 0 || preLinkWasStandalone) {
                    host.migrateLocalLibrary()
                }
                clearKeptGuestSnapshot()
                val done = TvFirstRunLogic.onImportGuestDataSucceeded(stateFlow.value)
                stateFlow.value = done
                persistAccountChoice(done)
                host.onNavigateHome()
                host.onRefreshCore()
                host.onSyncFromAccount()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                stateFlow.value = TvFirstRunLogic.onImportGuestDataFailed(stateFlow.value)
            }
        }
    }

    fun keepGuestDataSeparate() {
        saveKeptGuestSnapshotToDisk()
        val done = TvFirstRunLogic.onKeepGuestDataSeparate(stateFlow.value)
        stateFlow.value = done
        persistAccountChoice(done)
        host.onNavigateHome()
    }

    fun snapshotPreLinkGuestData() {
        val mode = stateFlow.value.accountMode
        if (mode == TvAccountMode.Linking) return
        preLinkWatchSnapshot = host.currentWatchHistory().toMap()
        preLinkSourcesSnapshot = host.currentSettings().sources.filter { it.key.isNotBlank() }
        preLinkWasStandalone = mode == TvAccountMode.Standalone
        preLinkStandaloneItemCount = if (preLinkWasStandalone) host.localOwnPublishedEntryCount() else 0
    }

    fun writeAccountChoiceToDisk(state: TvFirstRunState) {
        val settled = when (state.accountMode) {
            TvAccountMode.Guest, TvAccountMode.Linked, TvAccountMode.Standalone -> state.accountMode
            else -> return
        }
        val choice = TvPersistedAccountChoice(
            mode = settled,
            accountName = state.accountName,
            hasKeptGuestData = state.hasKeptGuestData,
            hasPendingGuestImport = state.hasPendingGuestImport,
            linkedStorageDir = state.linkedStorageDir,
            linkedChannelKey = state.linkedChannelKey,
        )
        TvPersistedAccountChoice.save(castDir, choice)
    }

    fun writeKeptGuestSnapshotToDisk() {
        val watchSnap = preLinkWatchSnapshot
        val sourcesSnap = preLinkSourcesSnapshot
        val standaloneCount = preLinkStandaloneItemCount
        val wasStandalone = preLinkWasStandalone
        castDir.mkdirs()
        val watchObj = JSONObject()
        for ((k, v) in watchSnap) watchObj.put(k, v.json())
        val sourcesArr = JSONArray()
        for (s in sourcesSnap) sourcesArr.put(s.toJson())
        val out = JSONObject()
            .put("watch", watchObj)
            .put("sources", sourcesArr)
            .put("standaloneItemCount", standaloneCount)
            .put("fromStandalone", wasStandalone)
        val tmp = File(castDir, "guest-data-snapshot.json.tmp")
        tmp.writeText(out.toString())
        if (!tmp.renameTo(keptGuestSnapshotFile)) {
            keptGuestSnapshotFile.writeText(out.toString())
            tmp.delete()
        }
    }

    fun loadKeptGuestSnapshotFromDisk() {
        if (!keptGuestSnapshotFile.isFile) return
        runCatching {
            val obj = JSONObject(keptGuestSnapshotFile.readText())
            val watchObj = obj.optJSONObject("watch")
            if (watchObj != null) {
                val map = LinkedHashMap<String, WatchProgress>()
                val keys = watchObj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    watchObj.optJSONObject(k)?.let { raw ->
                        runCatching { WatchProgress.from(raw) }.getOrNull()?.let { map[k] = it }
                    }
                }
                preLinkWatchSnapshot = map
            }
            val srcArr = obj.optJSONArray("sources")
            if (srcArr != null) {
                preLinkSourcesSnapshot = List(srcArr.length()) { SourceSpec.from(srcArr.getJSONObject(it)) }
            }
            preLinkStandaloneItemCount = obj.optInt("standaloneItemCount", 0).coerceAtLeast(0)
            preLinkWasStandalone = obj.optBoolean("fromStandalone", false)
        }
    }

    /** Removes cleared rows from the kept copy of the history from before the link. Call on [diskIo]. */
    fun cutKeptGuestSnapshot(clear: WatchClear): Boolean {
        preLinkWatchSnapshot = clear.rows(preLinkWatchSnapshot)
        return clear.cutFile(keptGuestSnapshotFile) { (it as? JSONObject)?.optJSONObject("watch") }
    }

    fun clearKeptGuestSnapshot() {
        preLinkWatchSnapshot = emptyMap()
        preLinkSourcesSnapshot = emptyList()
        preLinkStandaloneItemCount = 0
        preLinkWasStandalone = false
        scope.launch(diskIo) {
            runCatching { if (keptGuestSnapshotFile.exists()) keptGuestSnapshotFile.delete() }
        }
    }

    private fun persistAccountChoice(state: TvFirstRunState) {
        scope.launch(diskIo) {
            runCatching { writeAccountChoiceToDisk(state) }
        }
    }

    private fun saveKeptGuestSnapshotToDisk() {
        scope.launch(diskIo) {
            runCatching { writeKeptGuestSnapshotToDisk() }
        }
    }
}
