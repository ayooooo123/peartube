package com.peartube.app

/** Why a vault prompt ended without a result; [retryOnResume] asks the lock screen to prompt again once resumed. */
internal data class VaultPromptFailure(val message: String, val retryOnResume: Boolean)

/** What one prompt attempt needs from the activity that hosts it. Main thread only. */
internal interface VaultPromptHost {
    /** androidx drops authenticate() without a callback unless the activity is resumed and its fragment state is not saved. */
    fun canShowPrompt(): Boolean

    /** True when the host window is resumed and focused, so no system prompt is covering it. */
    fun isPromptHidden(): Boolean

    fun show()

    fun cancel()

    fun postDelayed(delayMs: Long, action: () -> Unit)
}

/**
 * One BiometricPrompt session for the vault key. It ends exactly once: [onSuccess] with the value
 * [finish] derives from the authenticated cipher, or [onFailure]. Main thread only.
 *
 * androidx.biometric can return from authenticate() without ever calling back (state saved, a
 * prompt it still thinks is showing, a detached fragment), and it holds results while the activity
 * is stopped. So the attempt never waits on the library alone: it refuses to start off a resumed
 * activity, ends when the activity stops, and ends when our window is focused with no prompt over it.
 */
internal class VaultPromptAttempt<T>(
    private val host: VaultPromptHost,
    private val finish: () -> T,
    private val onSuccess: (T) -> Unit,
    private val onFailure: (VaultPromptFailure) -> Unit,
) {
    private var settled = false

    fun start() {
        if (!host.canShowPrompt()) {
            failed(VaultPromptFailure(INTERRUPTED, retryOnResume = true))
            return
        }
        try {
            host.show()
        } catch (e: Exception) {
            failed(VaultPromptFailure(e.message ?: "Could not show biometric prompt.", retryOnResume = false))
            return
        }
        watch()
    }

    fun succeeded() {
        if (settled) return
        settled = true
        val value = try {
            finish()
        } catch (e: Exception) {
            onFailure(VaultPromptFailure(e.message ?: "Could not use the vault key.", retryOnResume = false))
            return
        }
        onSuccess(value)
    }

    fun failed(failure: VaultPromptFailure) {
        if (settled) return
        settled = true
        onFailure(failure)
    }

    /** The host activity stopped: the system has taken the prompt away, so end now and prompt again on resume. */
    fun stopped() {
        if (settled) return
        host.cancel()
        failed(VaultPromptFailure(INTERRUPTED, retryOnResume = true))
    }

    private fun watch() {
        host.postDelayed(PROMPT_CHECK_MS) {
            if (settled) return@postDelayed
            if (host.isPromptHidden()) {
                host.cancel()
                failed(VaultPromptFailure(NOT_SHOWN, retryOnResume = false))
            } else {
                watch()
            }
        }
    }

    companion object {
        /** How long a prompt may take to cover the window before the attempt counts it as never shown. */
        const val PROMPT_CHECK_MS = 3_000L
        const val INTERRUPTED = "Authentication was interrupted. Try again."
        const val NOT_SHOWN = "The biometric / PIN prompt did not appear. Try again."
    }
}
