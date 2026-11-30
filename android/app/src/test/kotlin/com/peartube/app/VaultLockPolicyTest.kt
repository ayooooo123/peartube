package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultLockPolicyTest {
    @Test
    fun quickSwitchUnderGraceWindowKeepsVaultUnlocked() {
        val bgAt = 1_000_000L
        val now = bgAt + 45_000L
        val decision = evaluateForegroundVaultLock(
            vaultConfigured = true,
            vaultCurrentlyLocked = false,
            pendingVaultLock = false,
            deviceLocked = false,
            backgroundedAtMs = bgAt,
            nowMs = now,
        )
        assertFalse(decision.shouldLock)
        assertNull(decision.reason)
        assertFalse(
            shouldLockVaultOnForeground(
                vaultConfigured = true,
                vaultCurrentlyLocked = false,
                pendingVaultLock = false,
                deviceLocked = false,
                backgroundedAtMs = bgAt,
                nowMs = now,
            ),
        )
    }

    @Test
    fun extendedGraceAtAndAboveTenMinutesLocksVault() {
        val bgAt = 1_000_000L
        val atBoundary = evaluateForegroundVaultLock(
            vaultConfigured = true,
            vaultCurrentlyLocked = false,
            pendingVaultLock = false,
            deviceLocked = false,
            backgroundedAtMs = bgAt,
            nowMs = bgAt + DEFAULT_VAULT_AUTO_LOCK_GRACE_MS,
        )
        assertTrue(atBoundary.shouldLock)
        assertEquals("grace_expired", atBoundary.reason)

        val pastBoundary = shouldLockVaultOnForeground(
            vaultConfigured = true,
            vaultCurrentlyLocked = false,
            pendingVaultLock = false,
            deviceLocked = false,
            backgroundedAtMs = bgAt,
            nowMs = bgAt + DEFAULT_VAULT_AUTO_LOCK_GRACE_MS + 60_000L,
        )
        assertTrue(pastBoundary)
    }

    @Test
    fun screenOffPendingLockOrDeviceLockedEnforcesLockEvenOnQuickReturn() {
        val bgAt = 1_000_000L
        val now = bgAt + 1_500L

        val pendingDecision = evaluateForegroundVaultLock(
            vaultConfigured = true,
            vaultCurrentlyLocked = true,
            pendingVaultLock = true,
            deviceLocked = false,
            backgroundedAtMs = bgAt,
            nowMs = now,
        )
        assertTrue(pendingDecision.shouldLock)
        assertEquals("pending", pendingDecision.reason)

        val deviceLockedDecision = evaluateForegroundVaultLock(
            vaultConfigured = true,
            vaultCurrentlyLocked = false,
            pendingVaultLock = false,
            deviceLocked = true,
            backgroundedAtMs = bgAt,
            nowMs = now,
        )
        assertTrue(deviceLockedDecision.shouldLock)
        assertEquals("device_locked", deviceLockedDecision.reason)
    }

    @Test
    fun unconfiguredVaultNeverRequestsLockOnForeground() {
        val decision = evaluateForegroundVaultLock(
            vaultConfigured = false,
            vaultCurrentlyLocked = false,
            pendingVaultLock = true,
            deviceLocked = true,
            backgroundedAtMs = 1_000L,
            nowMs = 1_000L + DEFAULT_VAULT_AUTO_LOCK_GRACE_MS + 10_000L,
        )
        assertFalse(decision.shouldLock)
        assertNull(decision.reason)
    }

    @Test
    fun zeroBackgroundTimestampDoesNotLockWithoutPendingOrDeviceLock() {
        assertFalse(
            shouldLockVaultOnForeground(
                vaultConfigured = true,
                vaultCurrentlyLocked = false,
                pendingVaultLock = false,
                deviceLocked = false,
                backgroundedAtMs = 0L,
                nowMs = 5_000_000L,
            ),
        )
    }
}
