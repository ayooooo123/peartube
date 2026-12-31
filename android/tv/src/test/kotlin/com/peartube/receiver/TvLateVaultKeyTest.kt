package com.peartube.receiver

import android.app.Application
import android.os.Looper
import com.peartube.app.Settings
import com.peartube.app.VaultStatus
import com.peartube.shared.EngineBridge
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.startCoroutineUninterceptedOrReturn
import kotlin.coroutines.resume

/** The person locks the vault while the engine has not yet answered a setup or an unlock. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [TvLateVaultKeyTest.Engine::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class TvLateVaultKeyTest {
    /** Answers a setup, an unlock and a lock only when the test says so. */
    @Implements(value = EngineBridge::class, isInAndroidSdk = false)
    class Engine {
        @Implementation
        fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
            calls += method to params.toString()
            if (method == "vaultStatus") return status
            if (method !in HELD) return JSONObject()
            val wait: suspend () -> Any? = { suspendCancellableCoroutine<Any?> { waiting[method] = it } }
            return wait.startCoroutineUninterceptedOrReturn(continuation)
        }
    }

    @Before
    fun clear() {
        calls.clear()
        waiting.clear()
        status = JSONObject()
        val folder = File(RuntimeEnvironment.getApplication().noBackupFilesDir, "cast").apply { mkdirs() }
        Settings(tracker = "ab".repeat(32)).save(folder)
    }

    @Test
    fun aSetupThatEndsAfterALockKeepsNoKey() = assertKeepsNoKey("vaultSetup") { it.setupPassphraseVault(PASSPHRASE) }

    @Test
    fun anUnlockThatEndsAfterALockKeepsNoPassphrase() =
        assertKeepsNoKey("vaultUnlock") { it.unlockPassphraseVault(PASSPHRASE) }

    private fun assertKeepsNoKey(method: String, ask: (TvModel) -> Unit) {
        val model = model()
        ask(model)
        until("$method reaches the engine") { method in waiting }
        // The engine tells the app about the open vault before it answers the call.
        model.setVaultStatusForTest(OPEN)
        model.lockVault()
        until("the lock reaches the engine") { "vaultLock" in waiting }
        answer(method, JSONObject().put("vmkHex", KEY).put("status", vault(locked = false)))
        until("$method ends") { !model.vaultBusy.value }
        answer("vaultLock", vault(locked = true))
        until("the vault is locked") { model.vaultStatus.value.locked }

        calls.clear()
        model.updateNetworkSettings(privateRouting = !model.settings.value.privateRouting)
        until("the engine starts again") { calls.any { it.first == "start" } }
        assertEquals("the start got the key", emptyList<String>(), calls.map { it.second }.filter { KEY in it })
        for (name in listOf("sessionVaultKey", "sessionVaultPassphrase")) {
            assertEquals("$name stays in memory", null, field(model, name))
        }
    }

    @Test
    fun aSetupWithoutALockKeepsItsKeyForARestart() {
        val model = model()
        model.setupPassphraseVault(PASSPHRASE)
        until("the setup reaches the engine") { "vaultSetup" in waiting }
        answer("vaultSetup", JSONObject().put("vmkHex", KEY).put("status", vault(locked = false)))
        until("the setup ends") { !model.vaultBusy.value }
        model.updateNetworkSettings(privateRouting = !model.settings.value.privateRouting)
        until("the engine starts again") { calls.any { it.first == "start" } }
        assertTrue("the start got the key", calls.any { it.first == "start" && KEY in it.second })
    }

    private fun model(): TvModel {
        val context = RuntimeEnvironment.getApplication()
        val worker = ReceiverWorker(context)
        // Calls go to the engine above. The real one does not start.
        @Suppress("UNCHECKED_CAST")
        (field(worker, "active") as MutableStateFlow<Boolean>).value = true
        return TvModel(context, worker)
    }

    private fun answer(method: String, reply: JSONObject) {
        status = reply.optJSONObject("status") ?: reply
        waiting.remove(method)!!.resume(reply)
    }

    private fun vault(locked: Boolean) = JSONObject().put("configured", true).put("locked", locked)

    private fun until(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + 20_000_000_000L
        while (!done()) {
            if (System.nanoTime() > end) fail("Never happened: $what")
            shadowOf(Looper.getMainLooper()).idle()
            Thread.sleep(2)
        }
    }

    private fun field(owner: Any, name: String): Any? =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)

    private companion object {
        const val PASSPHRASE = "a long passphrase"
        val KEY = "cd".repeat(32)
        val HELD = setOf("vaultSetup", "vaultUnlock", "vaultLock")
        val OPEN = VaultStatus(configured = true, locked = false)
        @Volatile var status = JSONObject()
        val calls = CopyOnWriteArrayList<Pair<String, String>>()
        val waiting: MutableMap<String, CancellableContinuation<Any?>> = ConcurrentHashMap()
    }
}
