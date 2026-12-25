package com.peartube.app.ui

import android.app.Activity
import android.app.Application
import android.app.KeyguardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.Window
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.biometric.BiometricManager.Authenticators
import androidx.biometric.BiometricPrompt
import androidx.compose.runtime.State
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTouchInput
import androidx.fragment.app.FragmentActivity
import androidx.savedstate.SavedStateRegistryController
import com.peartube.app.AppModel
import com.peartube.app.IdentityInfo
import com.peartube.app.VaultStatus
import com.peartube.shared.EngineBridge
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.shadows.ShadowDialog
import org.robolectric.shadows.ShadowLog
import org.robolectric.util.ReflectionHelpers
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume

// The public BIP39 test vector, never the words of a real account.
private val TEST_WORDS = "abandon ".repeat(11) + "about"

private fun wordsReply() =
    JSONObject().put("mnemonic", TEST_WORDS).put("channelKey", "c".repeat(64)).put("accountKey", "a".repeat(64))

/** Stands in for the engine: it answers only `recoveryWords`, at once or when the test says so. */
@Implements(value = EngineBridge::class, isInAndroidSdk = false)
class ShadowRecoveryWordsBridge {
    @Implementation
    @Suppress("UNUSED_PARAMETER")
    fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? {
        calls += method
        if (method != "recoveryWords") throw WorkerException("not in this test: $method")
        return answer(continuation)
    }

    companion object {
        val calls = CopyOnWriteArrayList<String>()
        @Volatile var answer: (Continuation<Any?>) -> Any? = { wordsReply() }
    }
}

/** Stands in for the system prompt of Android 11 and later: the test plays the person who confirms or cancels. */
@Implements(value = BiometricPrompt::class, isInAndroidSdk = false)
class ShadowOwnerPrompt {
    private lateinit var callback: BiometricPrompt.AuthenticationCallback

    @Implementation
    @Suppress("UNUSED_PARAMETER", "TestFunctionName")
    fun __constructor__(activity: FragmentActivity, executor: Executor, callback: BiometricPrompt.AuthenticationCallback) {
        this.callback = callback
        built++
    }

    @Implementation
    fun authenticate(info: BiometricPrompt.PromptInfo) {
        failure?.let { throw it }
        asked = info
        open = callback
    }

    @Implementation
    fun cancelAuthentication() {
        open = null
    }

    companion object {
        var open: BiometricPrompt.AuthenticationCallback? = null
        var asked: BiometricPrompt.PromptInfo? = null
        var failure: Exception? = null
        var built = 0
    }
}

/** The 12 recovery words in Settings, from the state the engine reports to the words on screen and off it again. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowRecoveryWordsBridge::class, ShadowOwnerPrompt::class],
    instrumentedPackages = ["com.peartube.shared", "androidx.biometric"],
)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class RecoveryWordsTest {
    @get:Rule val rule = createEmptyComposeRule()
    private lateinit var controller: ActivityController<FragmentActivity>
    private lateinit var activity: FragmentActivity
    private lateinit var model: AppModel

    /** The lock screen of Android 10 that is open now. */
    private var lockScreen: Intent? = null
    private var lockRequest = 0

    @Before fun start() {
        ShadowRecoveryWordsBridge.calls.clear()
        ShadowRecoveryWordsBridge.answer = { wordsReply() }
        ShadowOwnerPrompt.open = null
        ShadowOwnerPrompt.asked = null
        ShadowOwnerPrompt.failure = null
        ShadowOwnerPrompt.built = 0
        controller = Robolectric.buildActivity(FragmentActivity::class.java).setup().windowFocusChanged(true)
        useActivity()
        deviceLock(true)
        model = AppModel(activity.application)
    }

    @After fun dispose() {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        activity.finish()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        // That call erases the words for good, so no path in these tests may make it.
        assertFalse("confirmRecoveryWords" in ShadowRecoveryWordsBridge.calls)
        assertFalse("the words are in the log", ShadowLog.getLogs().any { "abandon" in "${it.msg} ${it.throwable}" })
    }

    @Test fun onlyADeviceThatHoldsTheWordsOffersThem() {
        open(backup = null)
        for (text in listOf(NEEDED, CONFIRMED, GONE, NOT_CHECKED, SHOW)) rule.onNodeWithText(text).assertDoesNotExist()
        rule.onAllNodesWithText("shown only once", substring = true).assertCountEquals(0)

        identity("needed")
        rule.onNodeWithText(NEEDED).assertIsDisplayed()
        rule.onNodeWithText(SHOW).assertIsDisplayed()

        identity("confirmed")
        rule.onNodeWithText(CONFIRMED).assertIsDisplayed()
        rule.onNodeWithText(SHOW).assertDoesNotExist()

        identity("unknown")
        rule.onNodeWithText(GONE).assertIsDisplayed()
        rule.onNodeWithText(SHOW).assertDoesNotExist()
    }

    /** The words alone bring back no history, so the form says what else is needed before the person starts. */
    @Test fun theRestoreFormNamesWhatMustBeOnline() {
        activity.setContent { LinkDeviceSheet(model) {} }
        rule.onNodeWithText(RESTORE_NEEDS).assertDoesNotExist()
        rule.onNodeWithText("Use 12-word recovery phrase instead").performScrollTo().performClick()
        rule.onNodeWithText(RESTORE_NEEDS).performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("Link with recovery phrase").assertExists()
    }

    @Test fun wordsThatCannotBeCheckedAreNeverCalledGone() {
        open("unknown")
        for (other in listOf("", "later")) {
            identity(other)
            rule.onNodeWithText(NOT_CHECKED).assertIsDisplayed()
            rule.onNodeWithText(GONE).assertDoesNotExist()
            rule.onNodeWithText(SHOW).assertDoesNotExist()
        }
        // A vault from 0.5.0 can hold the words inside, so the engine cannot know before it is open.
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
        for (other in listOf("unknown", "", "later")) {
            identity(other)
            rule.onNodeWithText(NOT_CHECKED_LOCKED).assertIsDisplayed()
            rule.onNodeWithText(GONE).assertDoesNotExist()
            rule.onNodeWithText(SHOW).assertDoesNotExist()
        }
    }

    @Test fun aLockedVaultAsksToUnlockFirst() {
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
        open("needed")
        rule.onNodeWithText("Unlock your vault first to see your 12 words.").assertIsDisplayed()
        rule.onNodeWithText(SHOW).assertDoesNotExist()
    }

    @Test fun theWordsAppearOnlyAfterTheOwnerConfirms() {
        open("needed")
        askForWords()
        assertEquals(0, wordCalls())
        assertHidden()

        confirm()
        awaitWords()
        rule.onAllNodesWithText("abandon").assertCountEquals(11)
        rule.onNodeWithText("about").assertExists()
        for (n in 1..12) rule.onNodeWithText("$n.").assertExists()
        assertEquals(1, wordCalls())

        rule.onNodeWithText("Hide").performScrollTo().performClick()
        assertHidden()

        // The next time asks again, and the earlier yes does not count.
        askForWords()
        assertEquals(1, wordCalls())
        assertHidden()
        confirm()
        awaitWords()
        assertEquals(2, wordCalls())
        assertEquals("Android 10 builds no biometric prompt", 0, ShadowOwnerPrompt.built)
    }

    @Test fun aDeviceWithoutALockAsksForAScreenLock() {
        deviceLock(false)
        open("needed")
        rule.onNodeWithText(SHOW).performScrollTo().performClick()
        rule.waitForIdle()
        rule.onNodeWithText("Set a screen lock on this device to see your 12 words.").assertExists()
        assertHidden()
        assertEquals(null, shadowOf(activity).nextStartedActivityForResult)
        assertEquals(0, wordCalls())

        tapOnAndroid11()
        rule.waitForIdle()
        rule.onNodeWithText("Set a screen lock on this device to see your 12 words.").assertExists()
        assertHidden()
        assertEquals(0, ShadowOwnerPrompt.built)
        assertEquals(0, wordCalls())
    }

    @Test fun theWordsCannotBeCopiedOrSelected() {
        open("needed")
        showWords()
        rule.onAllNodesWithText("Copy", substring = true, ignoreCase = true).assertCountEquals(0)
        rule.onNodeWithText("about").performScrollTo().performTouchInput { longClick() }
        rule.waitForIdle()
        val handles = SemanticsMatcher("is a text selection handle") { node -> node.config.any { it.key.name == "SelectionHandleInfo" } }
        rule.onAllNodes(handles).assertCountEquals(0)
    }

    @Test fun theSavedStateOfTheScreenHoldsNoWords() {
        open("needed")
        showWords()
        val saved = Bundle()
        // The registry is asked directly: a normal save first stops the activity, which already drops the words.
        val registry = ComponentActivity::class.java.declaredFields.single { it.type == SavedStateRegistryController::class.java }
            .apply { isAccessible = true }.get(activity) as SavedStateRegistryController
        rule.runOnIdle { registry.performSave(saved) }
        fun holdsWords(value: Any?): Boolean = when (value) {
            is Bundle -> value.keySet().any { holdsWords(value.get(it)) }
            is Iterable<*> -> value.any(::holdsWords)
            is Map<*, *> -> value.values.any(::holdsWords)
            is State<*> -> holdsWords(value.value)
            else -> "abandon" in value.toString()
        }
        assertFalse("nothing was saved", saved.isEmpty)
        assertFalse(holdsWords(saved))
    }

    @Test fun android11AsksForStrongBiometricsOrTheDeviceLockEachTime() {
        open("needed")
        for (time in 1..2) {
            askWithPrompt()
            assertEquals(
                Authenticators.BIOMETRIC_STRONG or Authenticators.DEVICE_CREDENTIAL,
                ShadowOwnerPrompt.asked!!.allowedAuthenticators,
            )
            assertHidden()
            assertEquals(time - 1, wordCalls())
            confirmPrompt()
            awaitWords()
            assertEquals(time, ShadowOwnerPrompt.built)
            rule.onNodeWithText("Hide").performScrollTo().performClick()
            assertHidden()
        }
        assertEquals(null, shadowOf(activity).nextStartedActivityForResult)
    }

    // The lock screen of Android 10 is an activity of its own, which stops this one until the person is done.
    @Test fun theLockScreenOfAndroid10DoesNotEndTheRequest() {
        open("needed")
        askForWords()
        controller.pause().stop()
        controller.start()
        confirm()
        controller.resume()
        awaitWords()
    }

    @Test fun aCancelledLockScreenShowsNoWordsAndAsksTheEngineForNothing() {
        open("needed")
        for (result in listOf(Activity.RESULT_CANCELED, Activity.RESULT_FIRST_USER)) {
            askForWords()
            answerLockScreen(result)
            assertHidden()
            assertEquals("calls after result $result", 0, wordCalls())
            rule.onAllNodesWithText("Try again", substring = true).assertCountEquals(0)
        }
        askForWords()
        confirm()
        awaitWords()
    }

    @Test fun aLockScreenThatAnswersARebuiltScreenShowsNoWords() {
        open("needed")
        askForWords()
        val request = lockRequest
        controller.recreate()
        useActivity()
        open("needed")
        rule.runOnIdle { activity.activityResultRegistry.dispatchResult(request, Activity.RESULT_OK, null) }
        assertHidden()
        assertEquals(0, wordCalls())
        askForWords()
        assertHidden()
        assertEquals(0, wordCalls())
    }

    @Test fun aPromptThatFailsShowsNoWordsAndAsksTheEngineForNothing() {
        open("needed")
        for (error in listOf(
            BiometricPrompt.ERROR_USER_CANCELED,
            BiometricPrompt.ERROR_LOCKOUT,
            BiometricPrompt.ERROR_NO_BIOMETRICS,
            BiometricPrompt.ERROR_HW_UNAVAILABLE,
        )) {
            askWithPrompt()
            refuse(error, "Reason $error")
            // The person knows about their own cancel, so only the other errors say something.
            val messages = if (error == BiometricPrompt.ERROR_USER_CANCELED) 0 else 1
            rule.onAllNodesWithText("Reason $error").assertCountEquals(messages)
            assertHidden()
            assertEquals("calls after error $error", 0, wordCalls())
        }

        ShadowOwnerPrompt.failure = IllegalStateException("No prompt")
        tapOnAndroid11()
        assertHidden()
        assertEquals("calls after a prompt that throws", 0, wordCalls())
        rule.onNodeWithText(SHOW).assertExists()
    }

    @Test fun aDeviceWithoutALockLeavesTheWordsAlone() {
        deviceLock(false)
        open("needed")
        assertNoEngineCall { rule.onNodeWithText(SHOW).performScrollTo().performClick() }
        assertNoEngineCall { tapOnAndroid11() }
    }

    @Test fun aCancelLeavesTheWordsAlone() {
        open("needed")
        assertNoEngineCall { askForWords(); answerLockScreen(Activity.RESULT_CANCELED) }
        assertNoEngineCall { askWithPrompt(); refuse(BiometricPrompt.ERROR_USER_CANCELED, "Cancelled") }
    }

    @Test fun aFailedCheckLeavesTheWordsAlone() {
        open("needed")
        assertNoEngineCall { askWithPrompt(); refuse(BiometricPrompt.ERROR_LOCKOUT, "Locked out") }
        ShadowOwnerPrompt.failure = IllegalStateException("No prompt")
        assertNoEngineCall { tapOnAndroid11() }
    }

    @Test fun aFailedReadShowsAPlainMessageWithoutItsCause() {
        ShadowRecoveryWordsBridge.answer = { throw WorkerException("broken answer: $TEST_WORDS") }
        open("needed")
        askForWords()
        confirm()
        rule.waitUntil(10_000) { exists("Could not show your 12 words. Try again.") }
        rule.onAllNodesWithText("abandon", substring = true).assertCountEquals(0)
    }

    @Test fun bothWindowsBlockScreenshotsWhileTheWordsAreVisible() {
        open("needed")
        val sheet = ShadowDialog.getLatestDialog().window!!
        assertEquals(listOf(false, false), listOf(isSecure(activity.window), isSecure(sheet)))
        showWords()
        assertEquals(listOf(true, true), listOf(isSecure(activity.window), isSecure(sheet)))
        rule.onNodeWithText("Hide").performScrollTo().performClick()
        rule.waitForIdle()
        assertEquals(listOf(false, false), listOf(isSecure(activity.window), isSecure(sheet)))

        showWords()
        assertTrue(isSecure(activity.window))
        closeSheet()
        assertFalse(isSecure(activity.window))
    }

    @Test fun aWindowThatWasSecureBeforeStaysSecure() {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        open("needed")
        showWords()
        closeSheet()
        assertTrue(isSecure(activity.window))
    }

    @Test fun leavingTheAppHidesTheWords() {
        open("needed")
        showWords()
        controller.pause()
        assertHidden()
        controller.resume()
        assertHidden()
        rule.onNodeWithText(SHOW).assertExists()
    }

    @Test fun aLockedVaultOrAnotherAccountHidesTheWords() {
        open("needed")
        showWords()
        identity("needed", channel = "d".repeat(64))
        assertHidden()

        showWords()
        model.vaultStatus.value = VaultStatus(configured = true, locked = true)
        assertHidden()
    }

    @Test fun anAnswerThatArrivesTooLateIsDropped() {
        open("needed")

        var late = holdAnswer()
        controller.pause()
        controller.resume()
        rule.runOnIdle { late.resume(wordsReply()) }
        assertHidden()

        late = holdAnswer()
        identity("needed", channel = "d".repeat(64))
        rule.runOnIdle { late.resume(wordsReply()) }
        assertHidden()

        late = holdAnswer()
        closeSheet()
        rule.runOnIdle { late.resume(wordsReply()) }
        assertHidden()
        rule.onNodeWithText("Channel Keys").performClick()
        rule.onNodeWithText(SHOW).assertExists()
        assertHidden()
        assertFalse(isSecure(activity.window))
    }

    /** Records every engine call from the tap until the screen is still: none of any kind, and the words are still offered. */
    private fun assertNoEngineCall(tap: () -> Unit) {
        rule.waitForIdle()
        ShadowRecoveryWordsBridge.calls.clear()
        tap()
        // The engine is called from another thread, so give a wrong call the time to arrive.
        repeat(10) {
            rule.waitForIdle()
            Thread.sleep(20)
        }
        assertEquals(emptyList<String>(), ShadowRecoveryWordsBridge.calls.toList())
        rule.onNodeWithText(NEEDED).assertExists()
        rule.onNodeWithText(SHOW).assertExists()
        assertHidden()
    }

    private fun useActivity() {
        activity = controller.get()
        // Use the linked Material resources without packaging the worklet assets, as in SettingsRoomTest.
        val resources = File("build/intermediates/linked_resources_binary_format/debug/processDebugResources")
            .listFiles()!!.single { it.extension == "ap_" }
        activity.assets.javaClass.getMethod("addAssetPath", String::class.java).invoke(activity.assets, resources.absolutePath)
    }

    private fun deviceLock(on: Boolean) =
        shadowOf(activity.getSystemService(KeyguardManager::class.java)).setIsDeviceSecure(on)

    private fun identity(backup: String, channel: String = "c".repeat(64)) {
        model.identity.value = IdentityInfo.from(JSONObject().put("channel", channel).put("wordsBackup", backup))
        rule.waitForIdle()
    }

    private fun open(backup: String?) {
        backup?.let { identity(it) }
        activity.setContent { SettingsScreen(model) }
        // A rebuilt screen starts where the last one was, past this button.
        if (exists("Manage sources")) rule.onNodeWithText("Manage sources").performScrollTo().performClick()
        rule.onNodeWithText("Channel Keys").performScrollTo().performClick()
        rule.onNodeWithText("Save Channels").assertIsDisplayed()
    }

    private fun closeSheet() {
        rule.onNodeWithContentDescription("Close").performScrollTo().performClick()
        rule.onNodeWithText("Save Channels").assertDoesNotExist()
    }

    /** Taps the button on Android 10, which opens the system screen for the PIN, pattern or password. */
    private fun askForWords() {
        rule.onNodeWithText(SHOW).performScrollTo().performClick()
        rule.waitForIdle()
        val started = shadowOf(activity).nextStartedActivityForResult
        assertEquals("android.app.action.CONFIRM_DEVICE_CREDENTIAL", started?.intent?.action)
        lockScreen = started.intent
        lockRequest = started.requestCode
    }

    private fun answerLockScreen(result: Int) {
        rule.runOnIdle { shadowOf(activity).receiveResult(lockScreen, result, null) }
        rule.waitForIdle()
    }

    private fun confirm() = answerLockScreen(Activity.RESULT_OK)

    /**
     * Only the Android 10 framework is on the test classpath, so the version number alone changes, and only while the
     * tap itself runs: a frame drawn in between would look for Android 11 methods.
     */
    private fun tapOnAndroid11() {
        val tap = rule.onNodeWithText(SHOW).performScrollTo().fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        rule.runOnUiThread {
            ReflectionHelpers.setStaticField(Build.VERSION::class.java, "SDK_INT", Build.VERSION_CODES.R)
            try {
                tap()
            } finally {
                ReflectionHelpers.setStaticField(Build.VERSION::class.java, "SDK_INT", Build.VERSION_CODES.Q)
            }
        }
    }

    private fun askWithPrompt() {
        tapOnAndroid11()
        assertTrue("Android 11 shows the biometric prompt", ShadowOwnerPrompt.open != null)
        rule.waitForIdle()
    }

    private fun confirmPrompt() = rule.runOnIdle {
        val result = BiometricPrompt.AuthenticationResult::class.java
            .getDeclaredConstructor(BiometricPrompt.CryptoObject::class.java, Int::class.javaPrimitiveType)
            .apply { isAccessible = true }.newInstance(null, 1)
        ShadowOwnerPrompt.open!!.onAuthenticationSucceeded(result)
        ShadowOwnerPrompt.open = null
    }

    private fun refuse(code: Int, message: String) {
        rule.runOnIdle {
            ShadowOwnerPrompt.open!!.onAuthenticationError(code, message)
            ShadowOwnerPrompt.open = null
        }
        rule.waitForIdle()
    }

    private fun awaitWords() = rule.waitUntil(10_000) { exists("about") }

    private fun showWords() {
        askForWords()
        confirm()
        awaitWords()
    }

    /** Asks for the words and returns the engine's answer, still to be given. */
    private fun holdAnswer(): Continuation<Any?> {
        var held: Continuation<Any?>? = null
        ShadowRecoveryWordsBridge.answer = { held = it; COROUTINE_SUSPENDED }
        askForWords()
        confirm()
        rule.waitUntil(10_000) { held != null }
        return held!!
    }

    private fun exists(text: String) = rule.onAllNodesWithText(text).fetchSemanticsNodes().isNotEmpty()

    private fun assertHidden() {
        rule.waitForIdle()
        for (word in listOf("abandon", "about")) rule.onAllNodesWithText(word).assertCountEquals(0)
    }

    private fun wordCalls() = ShadowRecoveryWordsBridge.calls.count { it == "recoveryWords" }

    private fun isSecure(window: Window) = window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0

    private companion object {
        const val RESTORE_NEEDS = "To get your history back, keep another of your devices online. To post again, a device or relay that has your channel must be online."
        const val NEEDED = "This device still holds the 12 recovery words for your account. Write them on paper. Also link a second device: the words alone do not bring back your history."
        const val CONFIRMED = "You confirmed your copy of the 12 recovery words, so PearTube does not show them any more."
        const val GONE = "PearTube cannot show your 12 recovery words on this device, and it cannot make them again. If you wrote words down, keep them, but do not rely on them alone. Link a second device now: the words alone do not bring back your history."
        const val NOT_CHECKED = "PearTube cannot check now if this device has your 12 recovery words."
        const val NOT_CHECKED_LOCKED = "Your vault is locked, so PearTube cannot check now if this device has your 12 recovery words. Unlock it first."
        const val SHOW = "Show the 12 words"
    }
}
