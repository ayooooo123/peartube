package com.peartube.receiver

import com.peartube.app.PairEvent
import com.peartube.app.Settings
import org.json.JSONObject
import java.io.File
import java.util.Locale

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
) {
    fun toJson(): JSONObject = JSONObject()
        .put("mode", mode?.wireName.orEmpty())
        .put("accountName", accountName)
        .put("hasKeptGuestData", hasKeptGuestData)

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
    val resumeLinkAfterVaultUnlock: Boolean = false,
) {
    val isFullScreenActive: Boolean
        get() = activeStep != null || accountMode == TvAccountMode.Unset

    val effectiveStep: TvFirstRunStep?
        get() = activeStep ?: if (accountMode == TvAccountMode.Unset) TvFirstRunStep.Welcome else null
}

object TvFirstRunLogic {
    const val FINISHING_TIMEOUT_MS: Long = 60_000L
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
        )
    }

    fun chooseJustBrowse(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Guest,
            priorModeBeforeLinking = TvAccountMode.Guest,
            activeStep = null,
            resumeLinkAfterVaultUnlock = false,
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

    fun startNewChannelSucceeded(state: TvFirstRunState): TvFirstRunState =
        state.copy(
            accountMode = TvAccountMode.Standalone,
            priorModeBeforeLinking = TvAccountMode.Standalone,
            activeStep = null,
            hasKeptGuestData = false,
            resumeLinkAfterVaultUnlock = false,
        )

    fun startLinking(state: TvFirstRunState, vaultLocked: Boolean): TvFirstRunState {
        val basePrior = if (state.accountMode == TvAccountMode.Linking) {
            state.priorModeBeforeLinking
        } else {
            state.accountMode
        }
        if (vaultLocked) {
            return state.copy(
                accountMode = TvAccountMode.Linking,
                priorModeBeforeLinking = basePrior,
                activeStep = TvFirstRunStep.ShowQr(subState = TvLinkQrSubState.VaultLocked),
                resumeLinkAfterVaultUnlock = true,
            )
        }
        return state.copy(
            accountMode = TvAccountMode.Linking,
            priorModeBeforeLinking = basePrior,
            activeStep = TvFirstRunStep.ShowQr(subState = TvLinkQrSubState.Preparing),
            resumeLinkAfterVaultUnlock = false,
        )
    }

    fun onQrReady(
        state: TvFirstRunState,
        sessionId: String,
        qrPayload: String,
        expiresAtMs: Long,
    ): TvFirstRunState = state.copy(
        accountMode = TvAccountMode.Linking,
        activeStep = TvFirstRunStep.ShowQr(
            subState = TvLinkQrSubState.Waiting,
            sessionId = sessionId,
            qrPayload = qrPayload,
            expiresAtMs = expiresAtMs,
        ),
        resumeLinkAfterVaultUnlock = false,
    )

    fun onQrStartFailed(
        state: TvFirstRunState,
        vaultLocked: Boolean,
        detail: String? = null,
    ): TvFirstRunState {
        val sub = if (vaultLocked) TvLinkQrSubState.VaultLocked else TvLinkQrSubState.NoNetwork
        return state.copy(
            accountMode = TvAccountMode.Linking,
            activeStep = TvFirstRunStep.ShowQr(
                subState = sub,
                qrPayload = "",
                expiresAtMs = 0L,
                errorDetail = detail,
            ),
            resumeLinkAfterVaultUnlock = vaultLocked,
        )
    }

    fun onQrExpired(state: TvFirstRunState): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.ShowQr ?: return state
        if (cur.subState != TvLinkQrSubState.Waiting) return state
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
        )
    }

    fun onPairEvent(state: TvFirstRunState, event: PairEvent): TvFirstRunState {
        if (state.accountMode != TvAccountMode.Linking) return state
        val step = state.activeStep ?: return state
        return when (event.type.lowercase(Locale.ROOT)) {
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
                    sessionId = event.sessionId,
                    sasCode = event.code,
                    phoneName = event.phoneName,
                    failure = TvSasFailure.None,
                ),
            )
            "reopening" -> state.copy(
                activeStep = TvFirstRunStep.Finishing(
                    sessionId = event.sessionId,
                    stage = TvLinkingFinishStage.Connecting,
                    completedStages = emptySet(),
                    pendingChannelKey = event.channelKey,
                ),
            )
            "verifying" -> {
                val prev = step as? TvFirstRunStep.Finishing
                state.copy(
                    activeStep = TvFirstRunStep.Finishing(
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty() },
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
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty() },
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
                // Hold S4 at LoadingLibrary until TV reopen + refresh finishes all 3 steps.
                val prev = step as? TvFirstRunStep.Finishing
                state.copy(
                    activeStep = TvFirstRunStep.Finishing(
                        sessionId = event.sessionId.ifBlank { prev?.sessionId.orEmpty() },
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
            else -> state
        }
    }

    private fun handlePairFailure(
        state: TvFirstRunState,
        step: TvFirstRunStep,
        event: PairEvent,
    ): TvFirstRunState {
        val reason = event.reason.trim().lowercase(Locale.ROOT)
        val failStep = event.step.trim().lowercase(Locale.ROOT)
        if (reason == "replaced") return state
        if (reason == "vault_locked") {
            return onQrStartFailed(state, vaultLocked = true)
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
    ): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.Finishing ?: return state
        return state.copy(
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
     * Transitions from S4 Finishing to S5 Linked ONLY when all 3 steps have succeeded.
     */
    fun onFinishingAllStepsPassed(
        state: TvFirstRunState,
        accountName: String,
        deviceName: String,
        guestDataSummary: TvGuestDataSummary,
    ): TvFirstRunState {
        val cur = state.activeStep as? TvFirstRunStep.Finishing ?: return state
        if (cur.failure != null) return state
        val cleanAccount = accountName.trim().ifBlank { "your account" }
        val cleanDevice = deviceName.trim().ifBlank { "PearTube TV" }
        return state.copy(
            accountMode = TvAccountMode.Linked,
            priorModeBeforeLinking = TvAccountMode.Linked,
            accountName = cleanAccount,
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
        )

    fun formatCountdown(remainingSeconds: Int): String {
        val clamped = remainingSeconds.coerceAtLeast(0)
        val mins = clamped / 60
        val secs = clamped % 60
        return String.format(Locale.ROOT, "%d:%02d", mins, secs)
    }

    fun countdownAnnouncementOrNull(remainingSeconds: Int): String? = when (remainingSeconds) {
        QR_ANNOUNCE_ONE_MIN_SEC -> "Code works for 1 minute."
        QR_ANNOUNCE_THIRTY_SEC -> "Code works for 30 seconds."
        else -> null
    }
}
