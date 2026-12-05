package com.peartube.app

internal const val DEFAULT_VAULT_AUTO_LOCK_GRACE_MS: Long = 10 * 60_000L

internal data class ForegroundVaultLockDecision(
    val shouldLock: Boolean,
    val reason: String? = null,
)

internal fun evaluateForegroundVaultLock(
    vaultConfigured: Boolean,
    vaultCurrentlyLocked: Boolean,
    pendingVaultLock: Boolean,
    deviceLocked: Boolean,
    backgroundedAtMs: Long,
    nowMs: Long,
    graceMs: Long = DEFAULT_VAULT_AUTO_LOCK_GRACE_MS,
): ForegroundVaultLockDecision {
    if (!vaultConfigured) {
        return ForegroundVaultLockDecision(shouldLock = false)
    }
    if (pendingVaultLock) {
        return ForegroundVaultLockDecision(shouldLock = true, reason = "pending")
    }
    if (deviceLocked) {
        return ForegroundVaultLockDecision(shouldLock = true, reason = "device_locked")
    }
    if (backgroundedAtMs > 0L && nowMs >= backgroundedAtMs && (nowMs - backgroundedAtMs) >= graceMs) {
        return ForegroundVaultLockDecision(shouldLock = true, reason = "grace_expired")
    }
    if (vaultCurrentlyLocked) {
        return ForegroundVaultLockDecision(shouldLock = false)
    }
    return ForegroundVaultLockDecision(shouldLock = false)
}

internal fun shouldLockVaultOnForeground(
    vaultConfigured: Boolean,
    vaultCurrentlyLocked: Boolean,
    pendingVaultLock: Boolean,
    deviceLocked: Boolean,
    backgroundedAtMs: Long,
    nowMs: Long,
    graceMs: Long = DEFAULT_VAULT_AUTO_LOCK_GRACE_MS,
): Boolean = evaluateForegroundVaultLock(
    vaultConfigured = vaultConfigured,
    vaultCurrentlyLocked = vaultCurrentlyLocked,
    pendingVaultLock = pendingVaultLock,
    deviceLocked = deviceLocked,
    backgroundedAtMs = backgroundedAtMs,
    nowMs = nowMs,
    graceMs = graceMs,
).shouldLock

internal data class VaultUnlockUiOutcome(
    val status: VaultStatus,
    val clearError: Boolean = true,
    val noticeMessage: String? = null,
)

/**
 * Routine biometric unlock reveals the main UI directly; do not emit an internal
 * queued-updates notice toast on success.
 */
internal fun resolveRoutineVaultUnlockOutcome(unlocked: VaultUnlockResult): VaultUnlockUiOutcome =
    VaultUnlockUiOutcome(
        status = unlocked.status,
        clearError = true,
        noticeMessage = null,
    )
