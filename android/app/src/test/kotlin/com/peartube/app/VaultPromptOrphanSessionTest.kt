package com.peartube.app

import android.app.Application
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import androidx.biometric.BiometricViewModel
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.ViewModelProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class VaultPromptOrphanSessionTest {
    // androidx.biometric keeps its session in package-private members; the vault host is looked up
    // reflectively so this test still compiles on a revision without it and fails by assertion there.
    private fun call(target: Any, name: String, vararg args: Any): Any? {
        val method = target.javaClass.declaredMethods.first { it.name == name && it.parameterCount == args.size }
        method.isAccessible = true
        return method.invoke(target, *args)
    }

    @Test
    fun showClearsASessionTheLibraryNeverSawEndBeforeAuthenticating() {
        val activity = Robolectric.buildActivity(FragmentActivity::class.java).setup().get()
        // A session that ended without androidx seeing its result (activity recreated mid-prompt).
        val viewModel = ViewModelProvider(activity).get(BiometricViewModel::class.java)
        call(viewModel, "setPromptShowing", true)
        call(viewModel, "setAwaitingResult", true)
        val signals = call(viewModel, "getCancellationSignalProvider")!!
        val staleSignal = call(signals, "getBiometricCancellationSignal") as CancellationSignal

        val hostType = runCatching { Class.forName("com.peartube.app.ActivityVaultPromptHost") }.getOrNull()
        assertNotNull("ActivityVaultPromptHost is missing: an orphaned biometric session blocks every later prompt", hostType)
        var authenticateCalls = 0
        var showingAtAuthenticate = true
        var awaitingAtAuthenticate = true
        val authenticate: () -> Unit = {
            authenticateCalls++
            showingAtAuthenticate = call(viewModel, "isPromptShowing") as Boolean
            awaitingAtAuthenticate = call(viewModel, "isAwaitingResult") as Boolean
        }
        val cancelPrompt: () -> Unit = {}
        val host = hostType!!.constructors.first { it.parameterCount == 4 }
            .newInstance(activity, Handler(Looper.getMainLooper()), authenticate, cancelPrompt)
        hostType.getMethod("show").invoke(host)

        assertEquals(1, authenticateCalls)
        assertFalse("authenticate() would return silently: the library still thinks a prompt is showing", showingAtAuthenticate)
        assertFalse("the orphaned session is still awaiting a result", awaitingAtAuthenticate)
        assertTrue("the orphaned session's cancellation signal was not cancelled", staleSignal.isCanceled)
    }
}
