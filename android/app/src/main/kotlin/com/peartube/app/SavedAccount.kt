package com.peartube.app

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException

const val DEVICE_HAS_CHANNEL_TEXT =
    "This device already has a channel. Link a second device now. If this device still has its 12 words, you find them in Settings."

const val PHRASE_CONFLICT_TEXT =
    "The settings hold the 12 words of another channel. PearTube did not use them and kept both."

const val SETTINGS_NOT_SAVED_TEXT =
    "PearTube could not save the settings. The change is lost when the app closes. Try again."

/** The words leave settings.json only when the engine read that account back from its file, or keeps it as an earlier one. */
fun phraseMayLeave(settingsAccount: String): Boolean = settingsAccount == "same" || settingsAccount == "kept"

/** An ordinary save keeps the words that [disk] still holds: only [Settings.scrubMnemonic] removes them. */
fun Settings.withPhraseOf(disk: Settings): Settings = copy(mnemonic = disk.mnemonic)

/**
 * The settings on disk, for a save that writes over them. A file that cannot be opened throws, so that nobody writes over
 * it. A damaged one moves aside, in the app's own folder, and stays: it may have the only copy of the old words. Only the
 * first one is kept, because no later file gets words that the app could not read.
 */
fun settingsToReplace(dir: File): Settings {
    val file = File(dir, "settings.json")
    if (!file.exists()) return Settings()
    val text = file.readText()
    return try {
        Settings.fromJson(JSONObject(text))
    } catch (_: JSONException) {
        val kept = File(dir, "settings.json.old")
        if (!kept.exists() && !file.renameTo(kept)) throw IOException("Cannot keep settings.json")
        Settings()
    }
}

fun isAccountExists(message: String?): Boolean = message.orEmpty().contains("ACCOUNT_EXISTS")

/** The engine puts a code first in its text; the person reads a sentence. */
fun accountErrorText(message: String?): String? = when {
    message == null -> null
    isAccountExists(message) -> "This device already has a channel. Nothing was changed."
    message.contains("vault_locked") -> "Unlock PearTube first, then try again. Nothing was changed."
    message.contains("IDENTITY_UNREADABLE") -> "PearTube cannot read the channel saved on this device. Nothing was changed."
    else -> message
}
