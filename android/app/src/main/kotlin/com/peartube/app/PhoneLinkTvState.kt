package com.peartube.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

sealed interface PhoneLinkTvStep {
    data object Scan : PhoneLinkTvStep
    data object Connecting : PhoneLinkTvStep
    data class ConfirmSas(
        val requestId: String,
        val sessionId: String,
        val sasCode: String,
        val tvName: String = "PearTube TV",
        val peerKey: String = "",
    ) : PhoneLinkTvStep
    data class Linking(
        val tvName: String = "PearTube TV",
    ) : PhoneLinkTvStep
    data class Success(
        val tvName: String = "PearTube TV",
    ) : PhoneLinkTvStep
    data object VaultLocked : PhoneLinkTvStep
    data class Error(
        val message: String,
        val canRescan: Boolean = true,
    ) : PhoneLinkTvStep
}

object PhoneLinkTvLogic {
    const val ERROR_EXPIRED = "This code has expired. Choose New code on your TV."
    const val ERROR_ALREADY_USED = "This code was already used."
    const val ERROR_UNREACHABLE = "Can't reach your TV. Make sure both are online."
    const val ERROR_INVALID_QR = "Scan the QR code shown on your TV."
    const val ERROR_TV_CANCELLED = "Linking was cancelled on your TV."

    /** The engine refuses to link with this code after another device removed this phone from the account. */
    const val CODE_DEVICE_REMOVED = "device_removed"

    /** The engine could not check that this phone is still linked. */
    const val CODE_DEVICE_UNCHECKED = "device_unchecked"

    fun isVaultLockedError(raw: String?): Boolean {
        val text = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return text.contains("vault_locked") || text.contains("vault is locked") || text.contains("unlock your vault")
    }

    fun mapErrorToStep(raw: String?, code: String = ""): PhoneLinkTvStep {
        // These are about this phone, not the TV, and the engine's text says what to do. A removed phone cannot scan again.
        if ((code == CODE_DEVICE_REMOVED || code == CODE_DEVICE_UNCHECKED) && !raw.isNullOrBlank()) {
            return PhoneLinkTvStep.Error(message = raw, canRescan = code == CODE_DEVICE_UNCHECKED)
        }
        if (isVaultLockedError(raw)) return PhoneLinkTvStep.VaultLocked
        return PhoneLinkTvStep.Error(message = friendlyErrorMessage(raw))
    }

    fun mapErrorToStep(err: Throwable): PhoneLinkTvStep =
        mapErrorToStep(err.message, (err as? LoopbackApiException)?.code.orEmpty())

    fun friendlyErrorMessage(raw: String?): String {
        val text = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return when {
            text.contains("expired") || text.contains("reveal_timeout") -> ERROR_EXPIRED
            text.contains("offer_limit_exceeded") ||
                text.contains("already_used") ||
                text.contains("already_delivering") ||
                text.contains("invalid_session") ||
                text.contains("not_revealed") -> ERROR_ALREADY_USED
            text.contains("cancelled") || text.contains("canceled") -> ERROR_TV_CANCELLED
            text.contains("could not reach") ||
                text.contains("unreachable") ||
                text.contains("timed out") ||
                text.contains("timeout") ||
                text.contains("disconnected") ||
                text.contains("not currently accepting") ||
                text.contains("refused") ||
                text.contains("connection") -> ERROR_UNREACHABLE
            text.contains("qr") ||
                text.contains("candidate") ||
                text.contains("peer key") ||
                text.contains("malformed") -> ERROR_INVALID_QR
            else -> ERROR_UNREACHABLE
        }
    }

    fun initialStep(vaultLocked: Boolean): PhoneLinkTvStep =
        if (vaultLocked) PhoneLinkTvStep.VaultLocked else PhoneLinkTvStep.Scan

    /**
     * Validates a scanned QR payload before contacting the engine.
     * Strictly QR-only: requires `peartube://pair/<48-byte-token>?m=c&pk=<64-hex>`.
     */
    fun onQrScanned(
        rawQr: String,
        vaultLocked: Boolean,
    ): Pair<PhoneLinkTvStep, CandidatePairUri?> {
        if (vaultLocked) return PhoneLinkTvStep.VaultLocked to null
        val parsed = parseCandidatePairUri(rawQr)
        return parsed.fold(
            onSuccess = { valid -> PhoneLinkTvStep.Connecting to valid },
            onFailure = { PhoneLinkTvStep.Error(ERROR_INVALID_QR) to null },
        )
    }

    fun onAcceptSucceeded(result: PairAcceptResult): PhoneLinkTvStep {
        if (result.sasCode.isBlank()) {
            return PhoneLinkTvStep.Error(ERROR_UNREACHABLE)
        }
        return PhoneLinkTvStep.ConfirmSas(
            requestId = result.requestId,
            sessionId = result.sessionId,
            sasCode = result.sasCode,
            tvName = result.deviceName.ifBlank { "PearTube TV" },
            peerKey = result.peerKey,
        )
    }

    fun onApproveStarted(current: PhoneLinkTvStep): PhoneLinkTvStep {
        val sas = current as? PhoneLinkTvStep.ConfirmSas ?: return current
        return PhoneLinkTvStep.Linking(tvName = sas.tvName)
    }

    fun onApproveResult(
        current: PhoneLinkTvStep,
        result: PairCandidateApproveResult,
    ): PhoneLinkTvStep {
        val tvName = when (current) {
            is PhoneLinkTvStep.Linking -> current.tvName
            is PhoneLinkTvStep.ConfirmSas -> current.tvName
            else -> result.deviceName.ifBlank { "PearTube TV" }
        }
        return if (result.linked || result.approved) {
            PhoneLinkTvStep.Success(tvName = result.deviceName.ifBlank { tvName })
        } else {
            mapErrorToStep(result.reason)
        }
    }

    fun onRemotePairEvent(
        current: PhoneLinkTvStep,
        event: PairEvent,
        activeSessionId: String = "",
    ): PhoneLinkTvStep {
        if (current is PhoneLinkTvStep.Scan || current is PhoneLinkTvStep.Success || current is PhoneLinkTvStep.Error) {
            return current
        }
        val activeSid = activeSessionId.trim()
        val eventSid = event.sessionId.trim()
        if (activeSid.isEmpty() || eventSid != activeSid) {
            return current
        }
        return when (event.type.lowercase(Locale.ROOT)) {
            "linked" -> PhoneLinkTvStep.Success(
                tvName = event.deviceName.ifBlank {
                    when (current) {
                        is PhoneLinkTvStep.Linking -> current.tvName
                        is PhoneLinkTvStep.ConfirmSas -> current.tvName
                        else -> "PearTube TV"
                    }
                },
            )
            // This event has no error code: the step "removed" says the same.
            "failed" -> mapErrorToStep(event.reason, if (event.step == "removed") CODE_DEVICE_REMOVED else "")
            else -> current
        }
    }
}

interface PhoneLinkTvHost {
    fun isVaultLocked(): Boolean
    fun defaultDeviceName(): String
    suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult>
    suspend fun pairApprove(requestId: String): Result<PairCandidateApproveResult>
    suspend fun pairDeny(requestId: String, reason: String): Result<JSONObject>
    suspend fun pairCancel(reason: String): Result<PairStatus>
    suspend fun onLinkedSuccess() {}
}

/**
 * Attempt-scoped, single-flight controller for Android Phone `Link a TV`.
 * Assigns a monotonic `attemptId` + `activeSessionId` to every scan/open/close lifecycle and
 * serializes all dialer RPCs through `dialerMutex` so overlapping scans wait for prior attempt
 * settlement/cleanup before issuing `pairAccept`, and close/retry never fires an unscoped
 * `pairCancel` that could tear down a newer attempt's session.
 */
class PhoneLinkTvController(
    private val scope: CoroutineScope,
    private val sheetOpen: MutableStateFlow<Boolean>,
    private val stepFlow: MutableStateFlow<PhoneLinkTvStep>,
    private val host: PhoneLinkTvHost,
) {
    private val attemptSeq = AtomicLong(0L)
    private val dialerMutex = Mutex()
    @Volatile private var activeSessionId: String = ""
    private var acceptJob: Job? = null
    private var approveJob: Job? = null

    fun open() {
        invalidateAttempt(cancelEngineReason = null)
        stepFlow.value = PhoneLinkTvLogic.initialStep(vaultLocked = host.isVaultLocked())
        sheetOpen.value = true
    }

    fun close() {
        val cur = stepFlow.value
        val staleRequestId = (cur as? PhoneLinkTvStep.ConfirmSas)?.requestId.orEmpty()
        sheetOpen.value = false
        stepFlow.value = PhoneLinkTvStep.Scan
        invalidateAttempt(
            cancelEngineReason = if (staleRequestId.isNotEmpty()) "cancelled" else null,
            staleRequestId = staleRequestId,
        )
    }

    fun retryScan() {
        val cur = stepFlow.value
        val staleRequestId = (cur as? PhoneLinkTvStep.ConfirmSas)?.requestId.orEmpty()
        invalidateAttempt(
            cancelEngineReason = if (staleRequestId.isNotEmpty()) "cancelled" else null,
            staleRequestId = staleRequestId,
        )
        stepFlow.value = PhoneLinkTvLogic.initialStep(vaultLocked = host.isVaultLocked())
    }

    fun onQrScanned(rawQr: String) {
        val prev = stepFlow.value
        val staleReq = (prev as? PhoneLinkTvStep.ConfirmSas)?.requestId.orEmpty()
        val (nextStep, parsed) = PhoneLinkTvLogic.onQrScanned(rawQr, vaultLocked = host.isVaultLocked())
        val myAttemptId = invalidateAttempt(
            cancelEngineReason = if (staleReq.isNotEmpty()) "cancelled" else null,
            staleRequestId = staleReq,
        )
        stepFlow.value = nextStep
        val valid = parsed ?: return
        acceptJob = scope.launch {
            dialerMutex.withLock {
                if (!isAttemptCurrent(myAttemptId)) return@withLock
                val res = try {
                    host.pairAccept(uri = valid.uri, phoneName = host.defaultDeviceName())
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    Result.failure(e)
                }
                if (!isAttemptCurrent(myAttemptId)) {
                    res.onSuccess { stale ->
                        cleanupStaleAcceptedSessionLocked(stale)
                    }
                    return@withLock
                }
                res.onSuccess { accepted ->
                    val confirmedStep = PhoneLinkTvLogic.onAcceptSucceeded(accepted)
                    if (confirmedStep is PhoneLinkTvStep.ConfirmSas) {
                        activeSessionId = accepted.sessionId.trim()
                    }
                    stepFlow.value = confirmedStep
                }.onFailure { err ->
                    stepFlow.value = PhoneLinkTvLogic.mapErrorToStep(err)
                }
            }
        }
    }

    fun approve() {
        val sas = stepFlow.value as? PhoneLinkTvStep.ConfirmSas ?: return
        val myAttemptId = attemptSeq.get()
        val mySessionId = sas.sessionId.trim()
        stepFlow.value = PhoneLinkTvLogic.onApproveStarted(sas)
        approveJob = scope.launch {
            var shouldNotifySuccess = false
            dialerMutex.withLock {
                if (!isAttemptCurrent(myAttemptId) || (mySessionId.isNotEmpty() && activeSessionId != mySessionId)) {
                    return@withLock
                }
                val res = withContext(NonCancellable) {
                    try {
                        host.pairApprove(sas.requestId)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        Result.failure(e)
                    }
                }
                if (!isAttemptCurrent(myAttemptId) || (mySessionId.isNotEmpty() && activeSessionId != mySessionId)) {
                    return@withLock
                }
                res.onSuccess { approved ->
                    val next = PhoneLinkTvLogic.onApproveResult(stepFlow.value, approved)
                    stepFlow.value = next
                    if (next is PhoneLinkTvStep.Success) {
                        activeSessionId = ""
                        shouldNotifySuccess = true
                    }
                }.onFailure { err ->
                    stepFlow.value = PhoneLinkTvLogic.mapErrorToStep(err)
                }
            }
            if (shouldNotifySuccess) {
                host.onLinkedSuccess()
            }
        }
    }

    fun deny(reason: String = "mismatch") {
        val sas = stepFlow.value as? PhoneLinkTvStep.ConfirmSas
        sheetOpen.value = false
        stepFlow.value = PhoneLinkTvStep.Scan
        invalidateAttempt(
            cancelEngineReason = if (sas != null) reason else null,
            staleRequestId = sas?.requestId.orEmpty(),
        )
    }

    fun onRemotePairEvent(event: PairEvent) {
        if (!sheetOpen.value) return
        val cur = stepFlow.value
        val next = PhoneLinkTvLogic.onRemotePairEvent(
            current = cur,
            event = event,
            activeSessionId = activeSessionId,
        )
        if (next != cur) {
            stepFlow.value = next
            if (next is PhoneLinkTvStep.Success || next is PhoneLinkTvStep.Error || next is PhoneLinkTvStep.VaultLocked) {
                activeSessionId = ""
            }
        }
    }

    private fun isAttemptCurrent(attemptId: Long): Boolean =
        sheetOpen.value && attemptSeq.get() == attemptId

    private fun invalidateAttempt(
        cancelEngineReason: String?,
        staleRequestId: String = "",
    ): Long {
        val nextId = attemptSeq.incrementAndGet()
        activeSessionId = ""
        // Keep in-flight acceptJob and approveJob alive so dialerMutex stays held until the active
        // dialer RPC (pairAccept+cleanup or pairApprove deliver) settles before any new scan starts.
        acceptJob = null
        approveJob = null
        if (!cancelEngineReason.isNullOrBlank() && staleRequestId.isNotBlank()) {
            scope.launch {
                dialerMutex.withLock {
                    runCatching { host.pairDeny(staleRequestId, reason = cancelEngineReason) }
                }
            }
        }
        return nextId
    }

    private suspend fun cleanupStaleAcceptedSessionLocked(stale: PairAcceptResult) {
        if (stale.requestId.isNotBlank()) {
            runCatching { host.pairDeny(stale.requestId, reason = "cancelled") }
        } else {
            runCatching { host.pairCancel("cancelled") }
        }
    }
}
