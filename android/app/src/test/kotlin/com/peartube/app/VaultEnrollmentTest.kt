package com.peartube.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class VaultEnrollmentTest {
    @Test
    fun enrollAndWrapRunsBeforeVaultSetupWithLocalVmkAndZeroizesOnSuccess() = runBlocking {
        val events = mutableListOf<String>()
        val fixedVmk = ByteArray(VaultKeychain.VMK_BYTES) { (it + 1).toByte() }
        val expectedHex = VaultKeychain.bytesToHex(fixedVmk)
        var capturedSetupParams: JSONObject? = null
        var cleared = false

        val result = enrollBiometricVaultFlow(
            deviceLabel = "Pixel 9 · Biometrics / PIN",
            canAuthenticate = { true },
            generateVmkBytes = { fixedVmk },
            enrollAndWrap = { bytes ->
                events.add("enrollAndWrap")
                assertArrayEquals(
                    ByteArray(VaultKeychain.VMK_BYTES) { (it + 1).toByte() },
                    bytes,
                )
                Result.success(Unit)
            },
            vaultSetup = { params ->
                events.add("vaultSetup")
                capturedSetupParams = params
                VaultSetupResult(
                    vmkHex = expectedHex,
                    status = VaultStatus(configured = true, locked = false),
                )
            },
            clearStoredKey = { cleared = true },
        )

        assertEquals(listOf("enrollAndWrap", "vaultSetup"), events)
        assertFalse(cleared)
        assertTrue(result is VaultEnrollmentResult.Success)
        val ok = result as VaultEnrollmentResult.Success
        assertTrue(ok.setupResult.status.configured)
        assertFalse(ok.setupResult.status.locked)
        assertEquals(expectedHex, capturedSetupParams?.optString("vmkHex"))
        assertEquals("keychain", capturedSetupParams?.optString("slotKind"))
        assertEquals("Pixel 9 · Biometrics / PIN", capturedSetupParams?.optString("slotLabel"))
        assertTrue(fixedVmk.all { it == 0.toByte() })
    }

    @Test
    fun biometricCancelOrKeychainErrorSkipsVaultSetupAndZeroizesVmk() = runBlocking {
        val fixedVmk = ByteArray(VaultKeychain.VMK_BYTES) { 0x42.toByte() }
        var setupCalled = false
        var cleared = false

        val result = enrollBiometricVaultFlow(
            deviceLabel = "Pixel 9 · Biometrics / PIN",
            canAuthenticate = { true },
            generateVmkBytes = { fixedVmk },
            enrollAndWrap = { Result.failure(IllegalStateException("Authentication cancelled.")) },
            vaultSetup = {
                setupCalled = true
                VaultSetupResult()
            },
            clearStoredKey = { cleared = true },
        )

        assertFalse(setupCalled)
        assertFalse(cleared)
        assertTrue(result is VaultEnrollmentResult.Failure)
        assertEquals("Authentication cancelled.", (result as VaultEnrollmentResult.Failure).message)
        assertTrue(fixedVmk.all { it == 0.toByte() })
    }

    @Test
    fun vaultSetupFailureRollsBackKeychainAndZeroizesVmk() = runBlocking {
        val fixedVmk = ByteArray(VaultKeychain.VMK_BYTES) { 0x7A.toByte() }
        var clearedCount = 0

        val result = enrollBiometricVaultFlow(
            deviceLabel = "Pixel 9 · Biometrics / PIN",
            canAuthenticate = { true },
            generateVmkBytes = { fixedVmk },
            enrollAndWrap = { Result.success(Unit) },
            vaultSetup = { throw IllegalStateException("Corestore write failed") },
            clearStoredKey = { clearedCount += 1 },
        )

        assertEquals(1, clearedCount)
        assertTrue(result is VaultEnrollmentResult.Failure)
        assertEquals("Corestore write failed", (result as VaultEnrollmentResult.Failure).message)
        assertTrue(fixedVmk.all { it == 0.toByte() })
    }

    @Test
    fun vaultSetupCancellationKeepsTheNewKeyRethrowsAndZeroizesVmk() = runBlocking {
        val fixedVmk = ByteArray(VaultKeychain.VMK_BYTES) { 0x19.toByte() }
        var clearedCount = 0

        try {
            enrollBiometricVaultFlow(
                deviceLabel = "Pixel 9 · Biometrics / PIN",
                canAuthenticate = { true },
                generateVmkBytes = { fixedVmk },
                enrollAndWrap = { Result.success(Unit) },
                vaultSetup = { throw CancellationException("Coroutines cancelled") },
                clearStoredKey = { clearedCount += 1 },
            )
            fail("Expected CancellationException")
        } catch (_: CancellationException) {
            // Expected
        }

        assertEquals("the engine can have saved the vault under this key", 0, clearedCount)
        assertTrue(fixedVmk.all { it == 0.toByte() })
    }

    @Test
    fun unavailableBiometricsShortCircuitsBeforeGeneratingVmk() = runBlocking {
        var generated = false
        var wrapped = false
        var setupCalled = false

        val result = enrollBiometricVaultFlow(
            deviceLabel = "Pixel 9 · Biometrics / PIN",
            canAuthenticate = { false },
            generateVmkBytes = {
                generated = true
                ByteArray(VaultKeychain.VMK_BYTES)
            },
            enrollAndWrap = {
                wrapped = true
                Result.success(Unit)
            },
            vaultSetup = {
                setupCalled = true
                VaultSetupResult()
            },
            clearStoredKey = {},
        )

        assertFalse(generated)
        assertFalse(wrapped)
        assertFalse(setupCalled)
        assertTrue(result is VaultEnrollmentResult.Failure)
    }
}
