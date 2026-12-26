package com.peartube.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SavedAccountTest {
    // Not a real phrase: the settings file does not check it.
    private val disk = Settings(tracker = "a".repeat(64), mnemonic = "made up words")

    // The saved-account seam is looked up reflectively so this test still compiles on a revision
    // without SavedAccount.kt and fails by assertion there instead of a compile error.
    private fun call(file: String, name: String, vararg args: Any?): Any? =
        runCatching { Class.forName("com.peartube.app.$file") }
            .getOrNull()
            ?.methods
            ?.firstOrNull { it.name == name && it.parameterTypes.size == args.size }
            ?.invoke(null, *args)

    private fun phraseOf(settings: Settings, other: Settings): String? =
        (call("SavedAccountKt", "withPhraseOf", settings, other) as? Settings)?.mnemonic

    private fun phraseMayLeave(settingsAccount: String?): Boolean? =
        call("SavedAccountKt", "phraseMayLeave", settingsAccount) as? Boolean

    private fun accountErrorText(message: String?): String? =
        call("SavedAccountKt", "accountErrorText", message) as? String

    /** The account state the engine reported, or null where the status carries no such field. */
    private fun settingsAccountOf(state: String): String? {
        val status = Status.from(
            JSONObject().put("tracker", "").put("writer", "").put("blobs", "").put("settingsAccount", state),
        )
        return runCatching { status.javaClass.getMethod("getSettingsAccount").invoke(status) as? String }.getOrNull()
    }

    @Test
    fun anOrdinarySaveKeepsTheWordsOnDiskAndNeverWritesOthers() {
        assertEquals(disk.mnemonic, phraseOf(Settings(cacheMaxGb = 20), disk))
        assertEquals(disk.mnemonic, phraseOf(disk.forVaultDisk(disk, emptySet()), disk))
        assertEquals("", phraseOf(Settings(mnemonic = "typed words"), Settings()))
    }

    @Test
    fun wordsLeaveOnlyWhenTheEngineHoldsThatAccount() {
        fun after(state: String) = phraseMayLeave(settingsAccountOf(state))
        assertEquals(true, after("same"))
        assertEquals(true, after("kept"))
        for (state in listOf("", "different", "locked", "unsaved")) assertFalse(state, after(state) == true)
    }

    @Test
    fun aRefusalReadsAsASentenceWithoutItsCode() {
        for (code in listOf("ACCOUNT_EXISTS", "vault_locked", "IDENTITY_UNREADABLE")) {
            val text = accountErrorText("$code: engine text").orEmpty()
            assertTrue(code, text.isNotEmpty())
            assertFalse(code, text.contains(code))
        }
        assertEquals("No network", accountErrorText("No network"))
    }
}
