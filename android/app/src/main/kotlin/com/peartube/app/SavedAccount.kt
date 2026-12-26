package com.peartube.app

const val DEVICE_HAS_CHANNEL_TEXT =
    "This device already has a channel. Link a second device now. If this device still has its 12 words, you find them in Settings."

const val PHRASE_CONFLICT_TEXT =
    "The settings hold the 12 words of another channel. PearTube did not use them and kept both."

/** The words leave settings.json only when the engine read that account back from its file, or keeps it as an earlier one. */
fun phraseMayLeave(settingsAccount: String): Boolean = settingsAccount == "same" || settingsAccount == "kept"

/** An ordinary save keeps the words that [disk] still holds: only [Settings.scrubMnemonic] removes them. */
fun Settings.withPhraseOf(disk: Settings): Settings = copy(mnemonic = disk.mnemonic)

fun isAccountExists(message: String?): Boolean = message.orEmpty().contains("ACCOUNT_EXISTS")

/** The engine puts a code first in its text; the person reads a sentence. */
fun accountErrorText(message: String?): String? = when {
    message == null -> null
    isAccountExists(message) -> "This device already has a channel. Nothing was changed."
    message.contains("vault_locked") -> "Unlock PearTube first, then try again. Nothing was changed."
    message.contains("IDENTITY_UNREADABLE") -> "PearTube cannot read the channel saved on this device. Nothing was changed."
    else -> message
}
