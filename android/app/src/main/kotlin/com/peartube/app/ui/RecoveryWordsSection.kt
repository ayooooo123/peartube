package com.peartube.app.ui

import android.app.Activity
import android.view.WindowManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.withResumed
import com.peartube.app.AppModel
import com.peartube.app.MainActivity
import com.peartube.app.findFragmentActivity
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

/** Whether this device still holds the 12 recovery words of the account, and the words when the person asks for them. */
@Composable
internal fun RecoveryWordsSection(model: AppModel) {
    val identity by model.identity.collectAsState()
    val vault by model.vaultStatus.collectAsState()
    val account = identity ?: return
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        when (account.wordsBackup) {
            "needed" -> {
                Note("This device still holds the 12 recovery words for your account. Write them on paper. Also link a second device: the words alone do not bring back your history.")
                if (vault.configured && vault.locked) {
                    Note("Unlock your vault first to see your 12 words.")
                } else {
                    // Another account starts over: its section holds no words and drops an answer still on its way.
                    key(account.channel, vault.channelKey) { HeldWords(model) }
                }
            }
            "confirmed" -> Note("You confirmed your copy of the 12 recovery words, so PearTube does not show them any more.")
            // Only an open vault can prove that the words are gone: a vault from 0.5.0 can hold them inside.
            "unknown" if !(vault.configured && vault.locked) ->
                Note("PearTube cannot show your 12 recovery words on this device, and it cannot make them again. If you wrote words down, keep them, but do not rely on them alone. Link a second device now: the words alone do not bring back your history.")
            else -> Note(
                if (vault.configured && vault.locked) {
                    "Your vault is locked, so PearTube cannot check now if this device has your 12 recovery words. Unlock it first."
                } else {
                    "PearTube cannot check now if this device has your 12 recovery words."
                },
            )
        }
    }
}

@Composable
private fun HeldWords(model: AppModel) {
    val view = LocalView.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val activity = LocalContext.current.findFragmentActivity() ?: MainActivity.currentActivity()
    val scope = rememberCoroutineScope()
    // `remember`, never `rememberSaveable`: the words must not reach the saved instance state.
    var words by remember { mutableStateOf<List<String>?>(null) }
    var secure by remember { mutableStateOf(false) }
    var problem by remember { mutableStateOf<String?>(null) }
    var request by remember { mutableStateOf<Job?>(null) }
    var confirmed by remember { mutableStateOf(false) }
    // The answer the Android 10 lock screen still owes. It is not saved, so after a restart its result reaches nobody.
    var lockAnswer by remember { mutableStateOf<CompletableDeferred<Boolean>?>(null) }
    val lockScreen = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) {
        lockAnswer?.complete(it.resultCode == Activity.RESULT_OK)
        lockAnswer = null
    }

    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE || event == Lifecycle.Event.ON_STOP) {
                words = null
                // The lock screen itself pauses and stops the app, so only what follows it ends here.
                if (confirmed) request?.cancel()
            }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(words) {
        if (words != null) return@LaunchedEffect
        // Screenshots stay blocked until the last frame with the words has left the screen.
        repeat(2) { withFrameNanos {} }
        secure = false
    }
    if (secure) SecureWindows(activity)

    fun show(activity: FragmentActivity) {
        problem = null
        confirmed = false
        request = scope.launch {
            try {
                val refusal = model.vaultKeychain.confirmOwner(activity, view) { screen ->
                    val answer = CompletableDeferred<Boolean>()
                    lockAnswer = answer
                    lockScreen.launch(screen)
                    answer.await()
                }
                if (refusal != null) {
                    problem = refusal.message.ifBlank { null }
                    return@launch
                }
                confirmed = true
                // The answer of the lock screen can arrive before the app is back in front.
                lifecycle.withResumed {}
                val found = model.worker.recoveryWords().words
                ensureActive()
                check(found.isNotEmpty())
                secure = true
                words = found
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // The cause is not shown or logged: the text of a broken answer could hold the words.
                problem = "Could not show your 12 words. Try again."
            } finally {
                request = null
            }
        }
    }

    val shown = words
    if (shown == null) {
        QuietActionButton(
            text = "Show the 12 words",
            icon = KeyIcon,
            enabled = request == null && activity != null,
            onClick = { activity?.let(::show) },
            modifier = Modifier.fillMaxWidth(),
        )
        problem?.let { Text(it, color = Danger, fontSize = 12.5.sp) }
    } else {
        val rows = (shown.size + 1) / 2
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for (row in 0 until rows) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    for (index in listOf(row, row + rows)) {
                        PhraseWordCell(index + 1, shown.getOrElse(index) { "" }, Modifier.weight(1f))
                    }
                }
            }
        }
        QuietActionButton(text = "Hide", onClick = { words = null }, modifier = Modifier.fillMaxWidth())
    }
}

/** Keeps screenshots, recordings and the recent apps picture out of the app window and the sheet's own window. */
@Composable
private fun SecureWindows(activity: FragmentActivity?) {
    val view = LocalView.current
    DisposableEffect(activity, view) {
        // A window that is already secure belongs to someone else and stays so.
        val windows = listOfNotNull(activity?.window, (view.parent as? DialogWindowProvider)?.window)
            .filter { it.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE == 0 }
        windows.forEach { it.addFlags(WindowManager.LayoutParams.FLAG_SECURE) }
        onDispose { windows.forEach { it.clearFlags(WindowManager.LayoutParams.FLAG_SECURE) } }
    }
}

@Composable
private fun Note(text: String) = Text(text, color = Ink, fontSize = 13.sp, lineHeight = 18.sp)
