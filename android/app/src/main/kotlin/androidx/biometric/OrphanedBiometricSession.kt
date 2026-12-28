package androidx.biometric

import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.ViewModelProvider

/**
 * androidx.biometric 1.1.0 keeps session state in a view model scoped to the activity, which
 * survives configuration changes. If a session ends without the library seeing its result,
 * isPromptShowing stays true and every later authenticate() returns silently
 * (BiometricFragment.showPromptForAuthentication), so no prompt can be shown until the activity
 * is destroyed. Callers that own every prompt on [activity] clear that state before a new session.
 * Package-private access: an upgrade that changes these members fails to compile here.
 */
internal fun clearOrphanedBiometricSession(activity: FragmentActivity) {
    val viewModel = ViewModelProvider(activity).get(BiometricViewModel::class.java)
    if (!viewModel.isPromptShowing() && !viewModel.isAwaitingResult()) return
    viewModel.getCancellationSignalProvider().cancel()
    viewModel.setPromptShowing(false)
    viewModel.setAwaitingResult(false)
}
