package com.peartube.app

import android.app.Application
import android.app.KeyguardManager
import android.content.Intent
import android.os.Looper
import android.security.keystore.KeyGenParameterSpec
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.fragment.app.FragmentActivity
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.ProviderException
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.time.Duration
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import javax.crypto.Cipher
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.startCoroutineUninterceptedOrReturn
import kotlin.coroutines.resume

/**
 * The key of an existing vault stays on the phone until another key has opened the vault. The tests drive the real
 * AppModel and VaultKeychain; the engine, the fingerprint prompt and the Android key store are stand-ins.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [VaultKeyKeptTest.Engine::class, VaultKeyKeptTest.Prompt::class, VaultKeyKeptTest.Biometrics::class],
    instrumentedPackages = ["com.peartube.shared", "androidx.biometric"],
)
class VaultKeyKeptTest {
    /** The part of the engine that owns the vault. It refuses a setup while locked, like the real one. */
    @Implements(value = EngineBridge::class, isInAndroidSdk = false)
    class Engine {
        @Implementation
        @Suppress("UNUSED_PARAMETER")
        fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
            calls += method
            if (method == holds) {
                holds = ""
                val wait: suspend () -> Any? = { suspendCancellableCoroutine<Any?> { late += it } }
                return wait.startCoroutineUninterceptedOrReturn(continuation)
            }
            return when (method) {
                "accountMergePlan" -> {
                    if (!newPrefs) throw WorkerException("not in this test: $method")
                    // Each plan has other network settings: the sync that has no key must not use up the change.
                    val prefs = AccountNetworkPrefs(relayThrough = listOf("relay-${calls.size}"))
                    JSONObject().put("networkPrefs", JSONObject().put("apply", prefs.toJson()))
                }
                "vaultStatus" -> if (statusFails) throw WorkerException("no answer") else status()
                "vaultSetup" -> {
                    record("the engine is about to save")
                    if (refuses) throw WorkerException("Could not write the vault")
                    if (vaultKey.isNotEmpty() && locked) throw WorkerException("Unlock the existing vault before changing it")
                    vaultKey = params.getString("vmkHex")
                    locked = false
                    vaultFile().apply { parentFile!!.mkdirs() }.writeText("{}")
                    record("the engine saved, the app does not know")
                    if (losesReply) throw WorkerException("The P2P worker stopped")
                    JSONObject().put("vmkHex", vaultKey).put("status", status())
                }
                "vaultUnlock" -> {
                    if (notStarted) throw WorkerException("Not started")
                    if (params.getString("vmkHex") != vaultKey) throw WorkerException("Could not unlock the vault")
                    locked = false
                    JSONObject().put("status", status()).put("pending", JSONArray())
                }
                "vaultLock" -> {
                    locked = true
                    status()
                }
                "start" -> {
                    // Another call opened the vault while this one started the engine.
                    if (notStarted) locked = false
                    notStarted = false
                    JSONObject().put("channel", "c".repeat(64))
                }
                else -> throw WorkerException("not in this test: $method")
            }
        }

        companion object {
            val calls = CopyOnWriteArrayList<String>()
            @Volatile var vaultKey = ""
            @Volatile var locked = false
            /** The vault file cannot be read: the engine reports no vault. */
            @Volatile var damaged = false
            @Volatile var statusFails = false
            @Volatile var refuses = false
            @Volatile var losesReply = false
            @Volatile var notStarted = false
            /** The account has other network settings than this phone. */
            @Volatile var newPrefs = false
            /** The next call of this method has no answer until [openLate]. */
            @Volatile var holds = ""
            private val late = CopyOnWriteArrayList<CancellableContinuation<Any?>>()

            /** The held unlock or start opens the vault now, and its answer is a success. */
            fun openLate() {
                notStarted = false
                locked = false
                val reply = JSONObject().put("status", status()).put("pending", JSONArray()).put("channel", "c".repeat(64))
                // The app can send the next held call while this one gets its answer.
                val held = late.toList()
                late.clear()
                held.forEach { it.resume(reply) }
            }

            fun status(): JSONObject {
                val configured = vaultKey.isNotEmpty() && !damaged
                return JSONObject().put("configured", configured).put("locked", configured && locked)
            }

            fun reset() {
                calls.clear()
                vaultKey = ""
                locked = false
                damaged = false
                statusFails = false
                refuses = false
                losesReply = false
                notStarted = false
                newPrefs = false
                holds = ""
                late.clear()
            }
        }
    }

    @Implements(value = BiometricManager::class, isInAndroidSdk = false)
    class Biometrics {
        @Implementation
        @Suppress("UNUSED_PARAMETER")
        fun canAuthenticate(authenticators: Int): Int = BiometricManager.BIOMETRIC_SUCCESS
    }

    @Implements(value = BiometricPrompt::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Prompt {
        private lateinit var callback: BiometricPrompt.AuthenticationCallback

        @Implementation
        fun __constructor__(activity: FragmentActivity, executor: Executor, callback: BiometricPrompt.AuthenticationCallback) {
            this.callback = callback
        }

        @Implementation
        fun authenticate(info: BiometricPrompt.PromptInfo, crypto: BiometricPrompt.CryptoObject) {
            shown += 1
            record("the prompt is on the screen")
            if (waits) waiting += { answer(crypto) } else answer(crypto)
        }

        private fun answer(crypto: BiometricPrompt.CryptoObject) {
            error?.let { return callback.onAuthenticationError(BiometricPrompt.ERROR_USER_CANCELED, it) }
            val result = BiometricPrompt.AuthenticationResult::class.java.declaredConstructors.first { it.parameterCount == 2 }
                .apply { isAccessible = true }
                .newInstance(crypto, BiometricPrompt.AUTHENTICATION_RESULT_TYPE_BIOMETRIC)
            callback.onAuthenticationSucceeded(result as BiometricPrompt.AuthenticationResult)
        }

        @Implementation
        fun cancelAuthentication() {}

        companion object {
            @Volatile var shown = 0
            @Volatile var error: String? = null
            /** While true, a prompt stays on the screen until the test runs its entry in [waiting]. */
            @Volatile var waits = false
            val waiting = CopyOnWriteArrayList<() -> Unit>()
        }
    }

    class FakeKeyStore : KeyStoreSpi() {
        override fun engineGetKey(alias: String, password: CharArray?): Key? = keys[alias]
        override fun engineGetCertificateChain(alias: String?): Array<Certificate>? = null
        override fun engineGetCertificate(alias: String?): Certificate? = null
        override fun engineGetCreationDate(alias: String?): Date? = null
        override fun engineSetKeyEntry(alias: String?, key: Key?, password: CharArray?, chain: Array<out Certificate>?) {}
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: Certificate?) {}
        override fun engineDeleteEntry(alias: String) {
            keys.remove(alias)
            if (alias.startsWith(VAULT_ALIAS)) record("deleted $alias")
        }
        override fun engineAliases(): Enumeration<String> = Collections.enumeration(keys.keys.toList())
        override fun engineContainsAlias(alias: String): Boolean {
            if (storeFails) throw ProviderException("Keystore is busy")
            return alias in keys
        }
        override fun engineSize() = keys.size
        override fun engineIsKeyEntry(alias: String) = alias in keys
        override fun engineIsCertificateEntry(alias: String?) = false
        override fun engineGetCertificateAlias(cert: Certificate?): String? = null
        override fun engineStore(stream: OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: InputStream?, password: CharArray?) {}
    }

    class FakeKeyGenerator : KeyGeneratorSpi() {
        private lateinit var alias: String
        override fun engineInit(random: SecureRandom?) {}
        override fun engineInit(size: Int, random: SecureRandom?) {}
        override fun engineInit(params: AlgorithmParameterSpec, random: SecureRandom?) {
            alias = (params as KeyGenParameterSpec).keystoreAlias
        }
        override fun engineGenerateKey(): SecretKey = newKey().also {
            keys[alias] = it
            if (alias.startsWith(VAULT_ALIAS)) record("made $alias")
        }
    }

    class FakeProvider : Provider("AndroidKeyStore", 1.0, "test") {
        init {
            put("KeyStore.AndroidKeyStore", FakeKeyStore::class.java.name)
            put("KeyGenerator.AES", FakeKeyGenerator::class.java.name)
        }
    }

    /** What is on the phone if the app dies at this moment. */
    private class Phone(val step: String) {
        val files = keyFiles().associateWith { it.readBytes() }
        val hasVaultFile = vaultFile().isFile
        val stored = keys.filterKeys { it.startsWith(VAULT_ALIAS) }
        val vaultKey = Engine.vaultKey

        /** The app starts again on this phone: the engine opens the vault locked. */
        fun restart() {
            wipe()
            files.forEach { (file, bytes) -> file.writeBytes(bytes) }
            if (hasVaultFile) vaultFile().apply { parentFile!!.mkdirs() }.writeText("{}")
            keys += stored
            Engine.reset()
            Prompt.error = null
            Engine.vaultKey = vaultKey
            Engine.locked = true
        }
    }

    companion object {
        private const val VAULT_ALIAS = "peartube.vault.vmk."
        private const val OLD_ALIAS = "peartube.vault.vmk.v1"
        private val keys: MutableMap<String, SecretKey> = ConcurrentHashMap()
        private val steps = CopyOnWriteArrayList<Phone>()
        @Volatile private var recording = false
        @Volatile private var storeFails = false

        private val folder: File get() = RuntimeEnvironment.getApplication().noBackupFilesDir
        private val oldFile: File get() = File(folder, "vault-key.bin")
        private fun vaultFile() = File(folder, "node/vault.enc")
        private fun keyFiles() = folder.listFiles().orEmpty().filter { it.isFile && it.name.startsWith("vault-key") }

        private fun newKey(): SecretKey = SecretKeySpec(ByteArray(32).also { SecureRandom().nextBytes(it) }, "AES")

        private fun record(step: String) {
            if (recording) steps += Phone(step)
        }

        private fun wipe() {
            keyFiles().forEach { it.delete() }
            vaultFile().delete()
            keys.keys.removeAll { it.startsWith(VAULT_ALIAS) }
        }
    }

    private val app get() = RuntimeEnvironment.getApplication()
    private val models = ArrayList<AppModel>()
    private lateinit var activity: FragmentActivity

    @Before
    fun emptyPhone() {
        keys.clear()
        steps.clear()
        recording = false
        storeFails = false
        Engine.reset()
        Prompt.shown = 0
        Prompt.error = null
        Prompt.waits = false
        Prompt.waiting.clear()
        Security.addProvider(FakeProvider())
        activity = Robolectric.buildActivity(FragmentActivity::class.java).setup().get()
    }

    @After
    fun closeModels() {
        recording = false
        models.toList().forEach(::shutDown)
        Security.removeProvider("AndroidKeyStore")
    }

    /** A phone whose vault was made by an app from before keys had their own names. */
    private fun phoneWithOldVault(locked: Boolean) {
        val vmk = ByteArray(32) { (it + 1).toByte() }
        val wrapping = newKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, wrapping) }
        keys[OLD_ALIAS] = wrapping
        oldFile.writeBytes(cipher.iv + cipher.doFinal(vmk))
        vaultFile().apply { parentFile!!.mkdirs() }.writeText("{}")
        Engine.vaultKey = vmk.joinToString("") { "%02x".format(it) }
        Engine.locked = locked
    }

    /**
     * A phone with an older vault key and the newer one that this returns: apps from before could replace a vault,
     * and left both keys. Its locked vault opens with the older key.
     */
    private fun phoneWithTwoKeys(): String {
        val model = start()
        setUpVault(model)
        shutDown(model)
        val newKey = Engine.vaultKey
        phoneWithOldVault(locked = true)
        return newKey
    }

    private fun start() = AppModel(app).also { models += it }

    private fun until(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + 20_000_000_000L
        while (!done()) {
            if (System.nanoTime() > end) fail("Never happened: $what")
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(2)
        }
    }

    private fun setUpVault(model: AppModel) {
        model.enableBiometricVault(activity)
        until("the setup ends") { !model.vaultBusy.value }
    }

    private fun assertVaultOpens(why: String) {
        Engine.locked = true
        val model = start()
        assertTrue("$why: the phone has no key for its vault", model.vaultKeychain.hasStoredKey())
        model.unlockVaultWithBiometrics(activity)
        // A key that the engine does not accept sets an error, and the app then asks for the next key.
        repeat(400) {
            if (!Engine.locked && !model.vaultBusy.value) return@repeat
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(2)
        }
        assertFalse("$why: no key on the phone opens the vault", Engine.locked)
        shutDown(model)
    }

    /** Runs [action] on a phone with an old vault and checks that its key is the same afterwards. */
    private fun assertOldKeyIsKept(why: String, action: () -> Unit) {
        val key = keys[OLD_ALIAS]
        val bytes = oldFile.takeIf { it.isFile }?.readBytes()
        action()
        assertEquals("$why: the old Keystore key changed", key, keys[OLD_ALIAS])
        assertArrayEquals("$why: vault-key.bin changed", bytes, oldFile.takeIf { it.isFile }?.readBytes())
    }

    @Test
    fun anUnlockKeepsEveryKeyAndTriesTheKeyOfTheVaultFirstNextTime() {
        // A vault in the folder of an older app can need the key that does not open this one.
        val newKey = phoneWithTwoKeys()
        val stored = keys.toMap()
        val files = keyFiles().toSet()
        assertEquals("control: two keys", 2, stored.keys.count { it.startsWith(VAULT_ALIAS) })
        mapOf("old" to Engine.vaultKey, "new" to newKey).forEach { (which, key) ->
            Engine.vaultKey = key
            assertVaultOpens("with the $which key")
            assertEquals("the $which key opened the vault: a Keystore key changed", stored, keys.toMap())
            assertEquals("the $which key opened the vault: a key file is gone", emptySet<File>(), files - keyFiles().toSet())
            Prompt.shown = 0
            assertVaultOpens("with the $which key again")
            assertEquals("the $which key is tried first", 1, Prompt.shown)
        }
    }

    @Test
    fun aSetupThatFailsChangesNothing() {
        val failures = mapOf<String, () -> Unit>(
            "cancelled prompt" to { Prompt.error = "Cancelled" },
            "failed prompt" to { Prompt.error = "Too many attempts" },
            "engine refusal" to { Engine.refuses = true },
        )
        failures.forEach { (why, arrange) ->
            wipe()
            Engine.reset()
            Prompt.error = null
            arrange()
            val model = start()
            setUpVault(model)
            assertTrue("$why: the person sees why", !model.vaultError.value.isNullOrBlank())
            assertEquals("$why: an unused key is left", emptyList<String>(), keys.keys.filter { it.startsWith(VAULT_ALIAS) })
            assertEquals("$why: an unused key file is left", emptyList<File>(), keyFiles())
            Prompt.error = null
            Engine.refuses = false
            setUpVault(model)
            shutDown(model)
            assertVaultOpens("$why, then a setup that works")
        }
    }

    @Test
    fun aVaultThatWasSavedOpensAlsoWhenTheReplyWasLost() {
        Engine.losesReply = true
        val model = start()
        setUpVault(model)
        shutDown(model)
        assertVaultOpens("reply lost")
    }

    @Test
    fun aPhoneThatHasAVaultOrCannotCheckNeverStartsSetup() {
        val states = mapOf<String, () -> Unit>(
            "locked vault" to { phoneWithOldVault(locked = true) },
            "open vault" to { phoneWithOldVault(locked = false) },
            "open vault without a key on the phone" to {
                phoneWithOldVault(locked = false)
                keys.remove(OLD_ALIAS)
                oldFile.delete()
            },
            "status call fails" to {
                phoneWithOldVault(locked = false)
                Engine.statusFails = true
            },
            "the engine cannot read the vault" to {
                phoneWithOldVault(locked = false)
                Engine.damaged = true
            },
            "only vault-key.bin is left" to {
                phoneWithOldVault(locked = false)
                Engine.vaultKey = ""
                vaultFile().delete()
                keys.remove(OLD_ALIAS)
            },
            "only the Keystore key is left" to {
                phoneWithOldVault(locked = false)
                Engine.vaultKey = ""
                vaultFile().delete()
                oldFile.delete()
            },
            "only the vault file is left" to {
                phoneWithOldVault(locked = false)
                Engine.damaged = true
                keys.remove(OLD_ALIAS)
                oldFile.delete()
            },
        )
        states.forEach { (why, arrange) ->
            wipe()
            Engine.reset()
            Prompt.shown = 0
            arrange()
            val model = start()
            val before = keys.keys.toSet()
            assertOldKeyIsKept(why) { setUpVault(model) }
            assertFalse("$why: the engine was asked for a new vault", "vaultSetup" in Engine.calls)
            assertEquals("$why: a prompt was shown", 0, Prompt.shown)
            assertEquals("$why: a key was made", before, keys.keys.toSet())
            assertTrue("$why: the person sees why", !model.vaultError.value.isNullOrBlank())
            shutDown(model)
        }
    }

    private fun screenGoesOff(model: AppModel) {
        // The model registers its receiver before that field is set, so without this it never hears the screen.
        AppModel::class.java.getDeclaredField("screenOffReceiverRegistered").apply { isAccessible = true }
            .setBoolean(model, false)
        AppModel::class.java.getDeclaredMethod("registerScreenOffReceiver").apply { isAccessible = true }
            .invoke(model)
        app.sendBroadcast(Intent(Intent.ACTION_SCREEN_OFF))
    }

    /** The ways in which the app locked an open vault without being asked. */
    private fun automaticLocks(): Set<String> {
        val keyguard = shadowOf(app.getSystemService(KeyguardManager::class.java))
        val ways = mapOf<String, (AppModel) -> Unit>(
            "the screen goes off" to { screenGoesOff(it) },
            "the app leaves a locked phone's screen" to {
                keyguard.setIsDeviceLocked(true)
                it.onBackground()
            },
            "ten minutes in the background" to {
                it.inForeground = false
                it.onBackground()
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(DEFAULT_VAULT_AUTO_LOCK_GRACE_MS + 1_000))
            },
            "the app comes back after ten minutes" to {
                AppModel::class.java.getDeclaredField("backgroundedAtMs").apply { isAccessible = true }
                    .setLong(it, System.currentTimeMillis() - DEFAULT_VAULT_AUTO_LOCK_GRACE_MS)
                it.onForeground()
            },
        )
        return ways.filter { (_, happen) ->
            Engine.locked = false
            val model = start()
            model.vaultStatus.value = VaultStatus(configured = true)
            happen(model)
            shadowOf(Looper.getMainLooper()).idle()
            keyguard.setIsDeviceLocked(false)
            model.vaultStatus.value.locked.also {
                model.onCleared()
                shutDown(model)
            }
        }.keys
    }

    @Test
    fun onlyAVaultThatThisPhoneCanOpenAgainLocksByItself() {
        phoneWithOldVault(locked = false)
        val all = automaticLocks()
        assertEquals("control: with the key every way locks: $all", 4, all.size)
        storeFails = true
        assertEquals("a Keystore that does not answer is no proof that the key is gone", all, automaticLocks())
        storeFails = false
        keys.remove(OLD_ALIAS)
        assertEquals("the Keystore key is gone", emptySet<String>(), automaticLocks())
        oldFile.delete()
        assertEquals("no key was ever here", emptySet<String>(), automaticLocks())
    }

    /** A phone with a locked vault whose engine does not answer the next [method], after the tap on Unlock. */
    private fun unlockThatWaitsFor(method: String): AppModel {
        wipe()
        Engine.reset()
        phoneWithOldVault(locked = true)
        val model = start()
        // The app starts the engine by itself, without a key. The test must not hold that start.
        until("the app starts the engine") { "start" in Engine.calls }
        Engine.calls.clear()
        Engine.notStarted = method == "start"
        model.inForeground = true
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
        Engine.holds = method
        model.unlockVaultWithBiometrics(activity)
        until("the engine gets $method") { method in Engine.calls }
        return model
    }

    private fun lockAndWait(model: AppModel, lock: (AppModel) -> Unit) {
        lock(model)
        until("the lock reaches the engine") { "vaultLock" in Engine.calls }
    }

    private fun assertStaysLocked(why: String, model: AppModel) {
        repeat(400) {
            if (Engine.locked && !model.vaultBusy.value) return@repeat
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(2)
        }
        assertTrue("$why: the engine is open on a locked phone", Engine.locked)
        assertTrue("$why: the app shows an open vault", model.vaultStatus.value.locked)
        shutDown(model)
    }

    @Test
    fun anUnlockWithoutAnAnswerIsNotTriedAgainAfterTheScreenWentOff() {
        val model = unlockThatWaitsFor("vaultUnlock")
        lockAndWait(model, ::screenGoesOff)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofSeconds(16))
        until("the unlock ends") { !model.vaultBusy.value }
        assertEquals("the key was used again", 1, Engine.calls.count { it == "vaultUnlock" })
        assertStaysLocked("no answer", model)
    }

    @Test
    fun anUnlockThatEndsAfterTheScreenWentOffLeavesTheVaultLocked() = assertLockWinsOver("vaultUnlock")

    @Test
    fun aStartWithTheKeyThatEndsAfterTheScreenWentOffLeavesTheVaultLocked() = assertLockWinsOver("start")

    private fun assertLockWinsOver(method: String) {
        val model = unlockThatWaitsFor(method)
        lockAndWait(model, ::screenGoesOff)
        Engine.openLate()
        assertStaysLocked("late $method", model)
    }

    @Test
    fun aRestartWithTheKeyThatEndsAfterALockLeavesTheVaultLocked() {
        val locks = mapOf<String, (AppModel) -> Unit>(
            "the screen goes off" to { screenGoesOff(it) },
            "Lock Vault Now" to { it.lockVaultNow() },
        )
        locks.forEach { (why, lock) ->
            val model = unlockThatWaitsFor("vaultUnlock")
            // The app restarts the engine with the key of this unlock.
            Engine.newPrefs = true
            Engine.holds = "start"
            Engine.openLate()
            until("the engine restarts") { "start" in Engine.calls && Engine.holds.isEmpty() }
            assertFalse("control: the vault is open", model.vaultStatus.value.locked)
            lockAndWait(model, lock)
            Engine.openLate()
            assertStaysLocked(why, model)
        }
    }

    @Test
    fun anUnlockThatEndsInTheBackgroundLocksAfterTenMinutes() {
        val model = unlockThatWaitsFor("vaultUnlock")
        model.inForeground = false
        model.onBackground()
        Engine.openLate()
        until("the unlock ends") { !model.vaultBusy.value }
        assertFalse("control: nothing locked it yet", model.vaultStatus.value.locked)
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(DEFAULT_VAULT_AUTO_LOCK_GRACE_MS + 1_000))
        assertTrue("the vault stays open in the background", model.vaultStatus.value.locked)
        shutDown(model)
    }

    @Test
    fun theEnginesOwnNewsOfAnUnlockDoesNotCountAsALock() {
        val model = unlockThatWaitsFor("vaultUnlock")
        @Suppress("UNCHECKED_CAST")
        val events = field(model.worker, "_events") as MutableSharedFlow<Worker.Event>
        assertTrue(events.tryEmit(Worker.Event.Vault(VaultStatus(configured = true, locked = false))))
        until("the app hears it") { !model.vaultStatus.value.locked }
        Engine.openLate()
        until("the unlock ends") { !model.vaultBusy.value }
        assertFalse("the engine was locked again", Engine.locked)
        assertFalse("the app shows a locked vault", model.vaultStatus.value.locked)
        assertEquals(null, model.vaultError.value)
        shutDown(model)
    }

    @Test
    fun linkingAPhoneThatHasAVaultKeepsItsKey() {
        listOf("locked vault", "status call fails", "the engine cannot read the vault").forEach { why ->
            wipe()
            Engine.reset()
            phoneWithOldVault(locked = true)
            Engine.statusFails = why == "status call fails"
            Engine.damaged = why == "the engine cannot read the vault"
            val model = start()
            assertOldKeyIsKept(why) {
                model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone", activity)
                until("the linking ends") { !model.pairBusy.value && !model.vaultBusy.value }
            }
            assertTrue("$why: the linking did not reach the engine", "start" in Engine.calls)
            assertFalse("$why: the engine was asked for a new vault", "vaultSetup" in Engine.calls)
            shutDown(model)
            Engine.statusFails = false
            Engine.damaged = false
            assertVaultOpens(why)
        }
    }

    @Test
    fun anAppThatDiesAtAnyStepLeavesAKeyThatOpensTheVault() {
        listOf(true, false).forEach { twoKeys ->
            wipe()
            Engine.reset()
            steps.clear()
            if (twoKeys) Engine.vaultKey = phoneWithTwoKeys()
            recording = true
            val model = start()
            if (!twoKeys) setUpVault(model)
            record("the vault is there")
            Engine.locked = true
            model.unlockVaultWithBiometrics(activity)
            until("the vault opens") { !Engine.locked && !model.vaultBusy.value }
            record("the vault was opened with the new key")
            recording = false
            shutDown(model)

            val withVault = steps.filter { it.vaultKey.isNotEmpty() }
            assertTrue("too few steps: ${steps.map { it.step }}", withVault.size >= 3)
            withVault.forEach { phone ->
                phone.restart()
                assertVaultOpens("the app died when ${phone.step}, two keys: $twoKeys")
            }
        }
    }

    @Test
    fun aSetupThatNeverSavedAVaultCanBeDoneAgain() {
        // The app dies while the engine is about to save the first vault of this phone.
        recording = true
        val first = start()
        setUpVault(first)
        recording = false
        shutDown(first)
        val died = steps.first { it.step == "the engine is about to save" }
        died.restart()

        val model = start()
        setUpVault(model)
        assertEquals(null, model.vaultError.value)
        shutDown(model)
        assertVaultOpens("the second setup")
    }

    @Test
    fun aVaultThatIsAlreadyOpenDoesNotRemoveAnyKey() {
        // The phone tries the new key first, but this vault opens with the old one.
        phoneWithTwoKeys()
        val model = start()
        Engine.notStarted = true
        assertOldKeyIsKept("the engine was open already") {
            model.unlockVaultWithBiometrics(activity)
            until("the unlock ends") { !Engine.locked && !model.vaultBusy.value }
        }
        shutDown(model)
        assertVaultOpens("the engine was open already")
    }

    @Test
    fun twoSetupsAtOnceMakeOneVault() {
        val model = start()
        // The stand-ins answer at once, so without this wait the first setup can end before the second call.
        Prompt.waits = true
        model.enableBiometricVault(activity)
        until("the first setup is at the prompt") { Prompt.waiting.isNotEmpty() }
        assertTrue("the first setup is still open", model.vaultBusy.value)
        assertEquals("the first setup has not saved a vault", 0, Engine.calls.count { it == "vaultSetup" })
        model.enableBiometricVault(activity)
        Prompt.waits = false
        Prompt.waiting.forEach { it() }
        until("the setup ends") { !model.vaultBusy.value }
        assertEquals(1, Engine.calls.count { it == "vaultSetup" })
        shutDown(model)
        assertVaultOpens("two setups")
    }

    @Test
    fun anUpdatedAppOpensAnOldVaultAndLeavesItsKeyAsItIs() {
        phoneWithOldVault(locked = true)
        assertOldKeyIsKept("start and unlock") { assertVaultOpens("old vault") }
        assertEquals(listOf("vault-key.bin"), keyFiles().map { it.name })
    }

    private fun shutDown(model: AppModel) {
        if (!models.remove(model)) return
        AppModel::class.java.getDeclaredMethod("onCleared").apply { isAccessible = true }.invoke(model)
        val worker = model.worker
        val scopes = listOf(model to "scope", worker to "scope", field(worker, "bridge") to "writerScope")
        val jobs = scopes.map { (owner, name) -> (field(owner, name) as CoroutineScope).coroutineContext.job }
        jobs.forEach { it.cancel() }
        (field(worker, "lifecycle") as ExecutorCoroutineDispatcher).close()
        until("the app's scopes end") { jobs.all { it.isCompleted } }
    }

    private fun field(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
