package com.peartube.app

import java.util.Locale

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

    fun isVaultLockedError(raw: String?): Boolean {
        val text = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        return text.contains("vault_locked") || text.contains("vault is locked") || text.contains("unlock your vault")
    }

    fun mapErrorToStep(raw: String?): PhoneLinkTvStep {
        if (isVaultLockedError(raw)) return PhoneLinkTvStep.VaultLocked
        return PhoneLinkTvStep.Error(message = friendlyErrorMessage(raw))
    }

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
    ): PhoneLinkTvStep {
        if (current is PhoneLinkTvStep.Scan || current is PhoneLinkTvStep.Success || current is PhoneLinkTvStep.Error) {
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
            "failed" -> mapErrorToStep(event.reason)
            else -> current
        }
    }
}
