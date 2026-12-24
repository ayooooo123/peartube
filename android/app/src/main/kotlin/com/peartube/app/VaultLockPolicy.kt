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

/** The lock screen state an unlock prompt drives. */
internal data class VaultLockUi(
    val busy: Boolean,
    val error: String?,
    val manualLock: Boolean,
    val promptedForCurrentLock: Boolean,
    val autoUnlockRequested: Boolean,
)

/**
 * A prompt that ended without the key always leaves the Unlock button enabled with the reason shown.
 * When the system took the prompt away (activity stopped, or not resumed yet), the lock screen prompts
 * again once resumed; any other outcome waits for the user to tap Unlock.
 */
internal fun VaultLockUi.afterPromptFailure(failure: VaultPromptFailure): VaultLockUi = copy(
    busy = false,
    error = failure.message,
    manualLock = !failure.retryOnResume,
    promptedForCurrentLock = true,
    autoUnlockRequested = autoUnlockRequested || failure.retryOnResume,
)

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
