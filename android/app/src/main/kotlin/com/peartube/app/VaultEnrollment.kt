package com.peartube.app

import kotlinx.coroutines.CancellationException
import org.json.JSONObject
import java.security.SecureRandom

internal sealed interface VaultEnrollmentResult {
    data class Success(val setupResult: VaultSetupResult) : VaultEnrollmentResult
    data class Failure(val message: String) : VaultEnrollmentResult
}

/**
 * Makes a new vault. [refusal] says why this phone must not get one now; then nothing is prompted, made or changed.
 * [clearStoredKey] runs when the setup call fails or is cancelled. The engine can have saved the vault all the same, so
 * it may remove only the key that this call made, and only on proof that there is no vault. [onSaved] runs once the
 * engine has saved it.
 */
internal suspend fun enrollBiometricVaultFlow(
    deviceLabel: String,
    canAuthenticate: () -> Boolean,
    generateVmkBytes: () -> ByteArray = {
        ByteArray(VaultKeychain.VMK_BYTES).also { SecureRandom().nextBytes(it) }
    },
    enrollAndWrap: suspend (ByteArray) -> Result<Unit>,
    vaultSetup: suspend (JSONObject) -> VaultSetupResult,
    clearStoredKey: suspend () -> Unit,
    zeroize: (ByteArray) -> Unit = VaultKeychain::zeroize,
    refusal: suspend () -> String? = { null },
    onSaved: () -> Unit = {},
): VaultEnrollmentResult {
    if (!canAuthenticate()) {
        return VaultEnrollmentResult.Failure("Set up biometrics or a screen lock in Android Settings first.")
    }
    refusal()?.let { return VaultEnrollmentResult.Failure(it) }
    val vmkBytes = generateVmkBytes()
    if (vmkBytes.size != VaultKeychain.VMK_BYTES) {
        zeroize(vmkBytes)
        return VaultEnrollmentResult.Failure("Generated vault master key has invalid length.")
    }
    return try {
        val wrapResult = try {
            enrollAndWrap(vmkBytes)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return VaultEnrollmentResult.Failure(
                e.message?.takeIf { it.isNotBlank() } ?: "Could not protect vault key.",
            )
        }
        if (wrapResult.isFailure) {
            val msg = wrapResult.exceptionOrNull()?.message?.takeIf { it.isNotBlank() }
                ?: "Could not protect vault key."
            return VaultEnrollmentResult.Failure(msg)
        }
        val vmkHex = VaultKeychain.bytesToHex(vmkBytes)
        val params = JSONObject()
            .put("vmkHex", vmkHex)
            .put("slotKind", "keychain")
            .put("slotLabel", deviceLabel)
        val setupRes = try {
            vaultSetup(params)
        } catch (e: CancellationException) {
            runCatching { clearStoredKey() }
            throw e
        } catch (e: Exception) {
            runCatching { clearStoredKey() }
            return VaultEnrollmentResult.Failure(
                e.message?.takeIf { it.isNotBlank() } ?: "Could not configure vault.",
            )
        }
        // If this fails, unlock still finds the new key: it tries every key on the phone.
        runCatching { onSaved() }
        VaultEnrollmentResult.Success(setupRes)
    } finally {
        zeroize(vmkBytes)
    }
}
