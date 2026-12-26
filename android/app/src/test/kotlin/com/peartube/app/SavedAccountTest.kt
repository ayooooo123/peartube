package com.peartube.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlin.io.path.createTempDirectory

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

    /** The file has the old words but does not read: a save must not be the end of them. */
    @Test
    fun aSaveNeverWritesOverWordsThatItCouldNotRead() {
        val good = disk.toJson().toString()
        for ((name, text) in listOf("healthy" to good, "damaged" to good.dropLast(1), "no permission" to good)) {
            val dir = createTempDirectory("settings").toFile()
            assertEquals(Settings(), call("SavedAccountKt", "settingsToReplace", dir))
            val file = File(dir, "settings.json")
            file.writeText(text)
            if (name == "no permission") file.setReadable(false)

            fun save() = runCatching {
                val onDisk = call("SavedAccountKt", "settingsToReplace", dir) as Settings
                (call("SavedAccountKt", "withPhraseOf", Settings(), onDisk) as Settings).save(dir)
            }.isSuccess

            assertEquals(name, name != "no permission", save())
            file.setReadable(true)
            assertTrue("$name: the next save", save())
            val old = File(dir, "settings.json.old")
            if (name == "damaged") {
                file.writeText("{")
                assertTrue("a second damaged file", save())
            }
            assertTrue("$name: the words are gone", disk.mnemonic in (if (old.exists()) old else file).readText())
            assertEquals(name, name == "damaged", old.exists())
            assertEquals("$name: more than one copy", if (old.exists()) 2 else 1, dir.list()?.size)
            dir.deleteRecursively()
        }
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
