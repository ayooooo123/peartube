package com.peartube.app

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.system.Os
import android.system.OsConstants
import android.view.View
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.biometric.clearOrphanedBiometricSession
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.KeyStore
import java.util.Arrays
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

/** Hosts vault prompts on [activity]. VaultKeychain owns every prompt on it and starts one only after the last settled. */
internal class ActivityVaultPromptHost(
    private val activity: FragmentActivity,
    private val handler: Handler,
    private val authenticate: () -> Unit,
    private val cancelPrompt: () -> Unit,
) : VaultPromptHost {
    override fun canShowPrompt(): Boolean =
        activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
            !activity.supportFragmentManager.isStateSaved

    override fun isPromptHidden(): Boolean =
        activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && activity.hasWindowFocus()

    override fun show() {
        // A prompt dismissed while stopped removes its fragment in a pending transaction; flush it so
        // authenticate() gets a fresh fragment instead of one about to be removed.
        activity.supportFragmentManager.executePendingTransactions()
        // An earlier session the library never saw end would make authenticate() return silently.
        clearOrphanedBiometricSession(activity)
        authenticate()
    }

    override fun cancel() = cancelPrompt()

    override fun postDelayed(delayMs: Long, action: () -> Unit) {
        handler.postDelayed(action, delayMs)
    }
}

/**
 * Hardware-backed AndroidKeyStore AES-256-GCM bridge for PearTube's 32-byte Vault Master Key (VMK).
 *
 * The AES-256-GCM wrapping key (`peartube.vault.vmk.v1`) never leaves Android Keystore and requires
 * per-use Biometric / Device Credential confirmation via `BiometricPrompt.CryptoObject`.
 * The encrypted `[12-byte IV || AES-GCM ciphertext]` blob is written atomically (`0600`) to
 * `noBackupFilesDir/vault-key.bin`.
 */
class VaultKeychain(private val context: Context) {
    private val keyFile: File
        get() = File(context.noBackupFilesDir, VAULT_KEY_FILE)

    fun hasStoredKey(): Boolean {
        val file = keyFile
        if (!file.isFile || file.length() < MIN_BLOB_BYTES) return false
        return runCatching { loadKeyStore().containsAlias(KEY_ALIAS) }.getOrDefault(false)
    }

    fun canAuthenticate(): Boolean {
        val manager = BiometricManager.from(context)
        return manager.canAuthenticate(allowedAuthenticators()) == BiometricManager.BIOMETRIC_SUCCESS
    }

    /**
     * Generates a fresh hardware-gated AES-256-GCM key, prompts the user to authenticate,
     * encrypts the 32-byte [vmkBytes], and writes `[12-byte IV || ciphertext]` atomically (0600).
     */
    fun enrollAndWrap(
        activity: FragmentActivity,
        vmkBytes: ByteArray,
        onSuccess: () -> Unit,
        onError: (String) -> Unit,
    ) {
        if (vmkBytes.size != VMK_BYTES) {
            onError("Vault master key must be $VMK_BYTES bytes.")
            return
        }
        if (!canAuthenticate()) {
            onError("Set up biometrics or a screen lock in Android Settings first.")
            return
        }
        val plainVmk = vmkBytes.copyOf()
        val cipher = try {
            val secretKey = generateWrappingKey()
            Cipher.getInstance(TRANSFORMATION).apply {
                init(Cipher.ENCRYPT_MODE, secretKey)
            }
        } catch (e: Exception) {
            zeroize(plainVmk)
            onError(e.message ?: "Could not initialize hardware keystore cipher.")
            return
        }

        runPrompt(
            activity = activity,
            cipher = cipher,
            promptInfo = buildPromptInfo(
                title = "Protect PearTube Vault",
                subtitle = "Confirm with biometrics or device lock to store your vault key.",
            ),
            finish = { authedCipher ->
                val iv = authedCipher.iv
                    ?: throw IOException("Hardware cipher did not supply a GCM IV.")
                if (iv.size != GCM_IV_BYTES) {
                    throw IOException("Unexpected GCM IV length: ${iv.size}")
                }
                val ciphertext = authedCipher.doFinal(plainVmk)
                val blob = ByteArray(iv.size + ciphertext.size)
                System.arraycopy(iv, 0, blob, 0, iv.size)
                System.arraycopy(ciphertext, 0, blob, iv.size, ciphertext.size)
                writeAtomic0600(keyFile, blob)
            },
            onSuccess = {
                zeroize(plainVmk)
                onSuccess()
            },
            onFailure = { failure ->
                zeroize(plainVmk)
                onError(failure.message)
            },
        )
    }

    /**
     * Prompts the user with `BiometricPrompt.CryptoObject` to unwrap the 32-byte VMK stored in
     * `noBackupFilesDir/vault-key.bin`. Callers MUST call [zeroize] on the returned byte array
     * immediately after use.
     */
    internal fun authenticateAndUnwrap(
        activity: FragmentActivity,
        onSuccess: (ByteArray) -> Unit,
        onFailure: (VaultPromptFailure) -> Unit,
    ) {
        val onError = { msg: String -> onFailure(VaultPromptFailure(msg, retryOnResume = false)) }
        val blob = try {
            val file = keyFile
            if (!file.isFile) {
                onError("No hardware-protected vault key found on this device.")
                return
            }
            file.readBytes()
        } catch (e: Exception) {
            onError(e.message ?: "Could not read stored vault key.")
            return
        }

        if (blob.size < MIN_BLOB_BYTES) {
            onError("Stored vault key file is corrupted.")
            return
        }
        val iv = blob.copyOfRange(0, GCM_IV_BYTES)
        val ciphertext = blob.copyOfRange(GCM_IV_BYTES, blob.size)

        val cipher = try {
            val secretKey = getExistingWrappingKey()
            if (secretKey == null) {
                onError("Android Keystore key is missing for this vault.")
                return
            }
            Cipher.getInstance(TRANSFORMATION).apply {
                init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(GCM_TAG_BITS, iv))
            }
        } catch (_: KeyPermanentlyInvalidatedException) {
            onError("Device lock credentials changed and invalidated the stored key. Re-enroll your vault.")
            return
        } catch (e: Exception) {
            onError(e.message ?: "Could not initialize hardware keystore cipher.")
            return
        }

        if (activity.isFinishing || activity.isDestroyed) {
            onError("Activity is unavailable for biometric unlock.")
            return
        }

        runPrompt(
            activity = activity,
            cipher = cipher,
            promptInfo = buildPromptInfo(
                title = "Unlock PearTube Vault",
                subtitle = "Confirm with biometrics or device lock to unlock your account keys.",
            ),
            finish = { authedCipher ->
                val plain = authedCipher.doFinal(ciphertext)
                if (plain.size != VMK_BYTES) {
                    zeroize(plain)
                    throw IOException("Unwrapped vault key has invalid length.")
                }
                plain
            },
            onSuccess = onSuccess,
            onFailure = onFailure,
        )
    }

    /**
     * Shows one CryptoObject prompt bound to [activity] and settles it exactly once through
     * [VaultPromptAttempt]. [finish] runs on the authenticated cipher.
     */
    private fun <T> runPrompt(
        activity: FragmentActivity,
        cipher: Cipher,
        promptInfo: BiometricPrompt.PromptInfo,
        finish: (Cipher) -> T,
        onSuccess: (T) -> Unit,
        onFailure: (VaultPromptFailure) -> Unit,
    ) {
        var authedCipher: Cipher? = null
        var observer: DefaultLifecycleObserver? = null
        fun detach() {
            observer?.let { runCatching { activity.lifecycle.removeObserver(it) } }
            observer = null
        }
        lateinit var prompt: BiometricPrompt
        val host = ActivityVaultPromptHost(
            activity = activity,
            handler = Handler(Looper.getMainLooper()),
            authenticate = { prompt.authenticate(promptInfo, BiometricPrompt.CryptoObject(cipher)) },
            cancelPrompt = { prompt.cancelAuthentication() },
        )
        val attempt = VaultPromptAttempt(
            host = host,
            finish = {
                finish(authedCipher ?: throw IOException("Hardware cipher unavailable after authentication."))
            },
            onSuccess = { value: T ->
                detach()
                onSuccess(value)
            },
            onFailure = { failure ->
                detach()
                onFailure(failure)
            },
        )
        prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    authedCipher = result.cryptoObject?.cipher
                    attempt.succeeded()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    attempt.failed(
                        VaultPromptFailure(errString.toString().ifBlank { "Authentication cancelled." }, retryOnResume = false),
                    )
                }
            },
        )
        val obs = object : DefaultLifecycleObserver {
            override fun onStop(owner: LifecycleOwner) = attempt.stopped()
        }
        observer = obs
        activity.lifecycle.addObserver(obs)
        attempt.start()
    }

    /**
     * Asks for biometrics or the device lock, each time, before the recovery words are shown; no key is behind this
     * prompt. [view] is in the window that asks, which can be a sheet over [activity]. Android 10 asks for the device
     * lock only, in a system screen that [askDeviceLock] opens; it returns true only when that screen confirmed.
     * Returns null only once confirmed. A device without a lock is refused. A blank message means the person cancelled.
     */
    internal suspend fun confirmOwner(
        activity: FragmentActivity,
        view: View,
        askDeviceLock: suspend (Intent) -> Boolean,
    ): VaultPromptFailure? {
        val noLock = VaultPromptFailure("Set a screen lock on this device to see your 12 words.", retryOnResume = false)
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        if (!keyguard.isDeviceSecure) return noLock
        val title = "Show Recovery Words"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            @Suppress("DEPRECATION")
            val screen = keyguard.createConfirmDeviceCredentialIntent(title, "Confirm with your device lock to see your 12 words.")
                ?: return noLock
            return if (askDeviceLock(screen)) null else VaultPromptFailure("", retryOnResume = false)
        }
        val promptInfo = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle("Confirm with biometrics or device lock to see your 12 words.")
            .setAllowedAuthenticators(allowedAuthenticators())
            .build()
        return suspendCancellableCoroutine { cont ->
            lateinit var prompt: BiometricPrompt
            lateinit var observer: DefaultLifecycleObserver
            fun settle(failure: VaultPromptFailure?) {
                activity.lifecycle.removeObserver(observer)
                if (cont.isActive) cont.resume(failure)
            }
            val host = ActivityVaultPromptHost(
                activity = activity,
                handler = Handler(Looper.getMainLooper()),
                authenticate = { prompt.authenticate(promptInfo) },
                cancelPrompt = { prompt.cancelAuthentication() },
            )
            val attempt = VaultPromptAttempt(
                // The sheet that asks has the focus, not the activity window under it.
                host = object : VaultPromptHost by host {
                    override fun isPromptHidden(): Boolean =
                        activity.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && view.hasWindowFocus()
                },
                finish = {},
                onSuccess = { settle(null) },
                onFailure = { settle(it) },
            )
            observer = object : DefaultLifecycleObserver {
                override fun onStop(owner: LifecycleOwner) = attempt.stopped()
            }
            prompt = BiometricPrompt(
                activity,
                ContextCompat.getMainExecutor(activity),
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = attempt.succeeded()

                    override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                        val cancelled = errorCode == BiometricPrompt.ERROR_USER_CANCELED ||
                            errorCode == BiometricPrompt.ERROR_NEGATIVE_BUTTON
                        val message = if (cancelled) "" else errString.toString().ifBlank { "Could not confirm it is you. Try again." }
                        attempt.failed(VaultPromptFailure(message, retryOnResume = false))
                    }
                },
            )
            activity.lifecycle.addObserver(observer)
            cont.invokeOnCancellation { attempt.stopped() }
            attempt.start()
        }
    }

    fun clearStoredKey() {
        runCatching { keyFile.delete() }
        runCatching {
            val ks = loadKeyStore()
            if (ks.containsAlias(KEY_ALIAS)) {
                ks.deleteEntry(KEY_ALIAS)
            }
        }
    }

    private fun allowedAuthenticators(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_STRONG
        }

    private fun buildPromptInfo(title: String, subtitle: String): BiometricPrompt.PromptInfo {
        val builder = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle(subtitle)
            .setAllowedAuthenticators(allowedAuthenticators())
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            builder.setNegativeButtonText("Cancel")
        }
        return builder.build()
    }

    private fun loadKeyStore(): KeyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    private fun getExistingWrappingKey(): SecretKey? {
        val ks = loadKeyStore()
        if (!ks.containsAlias(KEY_ALIAS)) return null
        return ks.getKey(KEY_ALIAS, null) as? SecretKey
    }

    private fun generateWrappingKey(): SecretKey {
        val ks = loadKeyStore()
        if (ks.containsAlias(KEY_ALIAS)) {
            runCatching { ks.deleteEntry(KEY_ALIAS) }
        }
        val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val specBuilder = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(true)
            .setInvalidatedByBiometricEnrollment(false)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            specBuilder.setUserAuthenticationParameters(
                0,
                KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
            )
        } else {
            @Suppress("DEPRECATION")
            specBuilder.setUserAuthenticationValidityDurationSeconds(-1)
        }

        keyGenerator.init(specBuilder.build())
        return keyGenerator.generateKey()
    }

    private fun writeAtomic0600(target: File, data: ByteArray) {
        val parent = target.parentFile
        if (parent != null && !parent.exists()) {
            parent.mkdirs()
        }
        val tmp = File(parent ?: context.noBackupFilesDir, "${target.name}.tmp")
        try {
            FileOutputStream(tmp).use { out ->
                out.write(data)
                out.fd.sync()
            }
            chmod0600(tmp)
            if (!tmp.renameTo(target)) {
                throw IOException("Cannot atomically write ${target.name}")
            }
            chmod0600(target)
        } catch (e: Exception) {
            runCatching { tmp.delete() }
            throw e
        }
    }

    private fun chmod0600(file: File) {
        val mode = OsConstants.S_IRUSR or OsConstants.S_IWUSR
        runCatching { Os.chmod(file.path, mode) }.onFailure {
            file.setReadable(false, false)
            file.setReadable(true, true)
            file.setWritable(false, false)
            file.setWritable(true, true)
            file.setExecutable(false, false)
        }
    }

    companion object {
        const val KEY_ALIAS = "peartube.vault.vmk.v1"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val VAULT_KEY_FILE = "vault-key.bin"
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val GCM_TAG_BYTES = GCM_TAG_BITS / 8
        const val VMK_BYTES = 32
        private const val MIN_BLOB_BYTES = GCM_IV_BYTES + VMK_BYTES + GCM_TAG_BYTES
        private val HEX_CHARS = "0123456789abcdef".toCharArray()

        fun zeroize(buf: ByteArray) {
            Arrays.fill(buf, 0.toByte())
        }

        fun hexToBytes(hex: String): ByteArray? {
            val clean = hex.trim()
            if (clean.length % 2 != 0 || clean.isEmpty()) return null
            val out = ByteArray(clean.length / 2)
            for (i in out.indices) {
                val hi = Character.digit(clean[i * 2], 16)
                val lo = Character.digit(clean[i * 2 + 1], 16)
                if (hi < 0 || lo < 0) {
                    zeroize(out)
                    return null
                }
                out[i] = ((hi shl 4) or lo).toByte()
            }
            return out
        }

        fun bytesToHex(bytes: ByteArray): String {
            val chars = CharArray(bytes.size * 2)
            for (i in bytes.indices) {
                val v = bytes[i].toInt() and 0xFF
                chars[i * 2] = HEX_CHARS[v ushr 4]
                chars[i * 2 + 1] = HEX_CHARS[v and 0x0F]
            }
            return String(chars)
        }
    }
}
