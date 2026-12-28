package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultLockUiAfterPromptFailureTest {
    // Looked up reflectively so this test still compiles on a revision without the step and fails by
    // assertion there instead of a compile error.
    private fun type(name: String): Class<*> {
        val cls = runCatching { Class.forName("com.peartube.app.$name") }.getOrNull()
        assertNotNull("com.peartube.app.$name is missing: a failed vault prompt leaves the lock screen stuck", cls)
        return cls!!
    }

    private class Ui(
        val busy: Boolean,
        val error: String?,
        val manualLock: Boolean,
        val promptedForCurrentLock: Boolean,
        val autoUnlockRequested: Boolean,
    )

    /** Lock screen state while a prompt is up: busy, no error, auto-unlock already consumed. */
    private fun afterFailure(message: String, retryOnResume: Boolean): Ui {
        val uiType = type("VaultLockUi")
        val failureType = type("VaultPromptFailure")
        val step = type("VaultLockPolicyKt").methods.firstOrNull {
            (it.name == "afterPromptFailure" || it.name.startsWith("afterPromptFailure$")) &&
                it.parameterTypes.contentEquals(arrayOf(uiType, failureType))
        }
        assertNotNull("afterPromptFailure is missing: a failed vault prompt leaves the lock screen stuck", step)
        val prompting = uiType.constructors.first { it.parameterCount == 5 }
            .newInstance(true, null, false, false, false)
        val failure = failureType.constructors.first { it.parameterCount == 2 }
            .newInstance(message, retryOnResume)
        val next = step!!.invoke(null, prompting, failure)
        fun get(property: String): Any? =
            uiType.getMethod("get" + property.replaceFirstChar { it.uppercase() }).invoke(next)
        return Ui(
            busy = get("busy") as Boolean,
            error = get("error") as String?,
            manualLock = get("manualLock") as Boolean,
            promptedForCurrentLock = get("promptedForCurrentLock") as Boolean,
            autoUnlockRequested = get("autoUnlockRequested") as Boolean,
        )
    }

    @Test
    fun promptTakenAwayByLeavingTheAppEnablesUnlockAndPromptsAgainOnResume() {
        val ui = afterFailure("Authentication interrupted. Tap Unlock to try again.", retryOnResume = true)

        assertFalse("Unlock stays disabled after the system took the prompt away", ui.busy)
        assertEquals("Authentication interrupted. Tap Unlock to try again.", ui.error)
        assertTrue("the lock screen never prompts again after returning to the app", ui.autoUnlockRequested)
        assertFalse(ui.manualLock)
        assertTrue(ui.promptedForCurrentLock)
    }

    @Test
    fun userCancelEnablesUnlockWithoutPromptingAgainOnItsOwn() {
        val ui = afterFailure("Authentication cancelled.", retryOnResume = false)

        assertFalse("Unlock stays disabled after the user cancelled", ui.busy)
        assertEquals("Authentication cancelled.", ui.error)
        assertFalse("a user cancel must not pop the prompt again by itself", ui.autoUnlockRequested)
        assertTrue(ui.manualLock)
        assertTrue(ui.promptedForCurrentLock)
    }
}
