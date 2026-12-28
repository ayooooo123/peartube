package com.peartube.receiver

import android.app.Application
import android.view.KeyEvent
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.requestFocus
import com.peartube.app.ExternalCandidate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * A tap on a Save button of the TV starts a save request, and the button is busy until the request answers. The remote
 * must keep working while it waits: the button keeps the focus, so the D-pad moves on and Back closes the menu. The
 * Save buttons of the player and of its sources menu share this busy state (tvClickable).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvBusySaveFocusTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    // The save requests that the taps started. None of them answers, so the button stays busy.
    private var saves by mutableIntStateOf(0)
    private val saving get() = saves > 0
    private var menuOpen by mutableStateOf(true)

    // The player reads the keys of the remote at its root, before the focused control (onPreviewKeyEvent), and Back
    // there closes its controls. The root only sees keys while the focus is inside it. The root is the video stage,
    // focusable behind the controls, as in the player.
    private fun show(menu: @Composable () -> Unit): ComponentActivity {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent {
            Box(
                Modifier.fillMaxSize().onPreviewKeyEvent { ev ->
                    if (ev.type == KeyEventType.KeyDown && ev.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_BACK && menuOpen) {
                        menuOpen = false
                        true
                    } else {
                        false
                    }
                }.focusable(),
            ) {
                if (menuOpen) menu()
            }
        }
        rule.waitForIdle()
        return activity
    }

    // A press of a key on the remote, through the window as the remote sends it.
    private fun ComponentActivity.press(code: Int) {
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, code))
        dispatchKeyEvent(KeyEvent(KeyEvent.ACTION_UP, code))
        rule.waitForIdle()
    }

    private fun remoteKeepsWorkingWhileTheSaveRuns(activity: ComponentActivity, save: String, busySave: String, left: String) {
        rule.onNodeWithText(save).requestFocus()
        rule.waitForIdle()
        activity.press(KeyEvent.KEYCODE_DPAD_CENTER)
        assertEquals("the tap started one save", 1, saves)

        activity.press(KeyEvent.KEYCODE_DPAD_LEFT)
        rule.onNodeWithText(left).assertIsFocused()

        activity.press(KeyEvent.KEYCODE_DPAD_RIGHT)
        rule.onNodeWithText(busySave).assertIsFocused()
        activity.press(KeyEvent.KEYCODE_DPAD_CENTER)
        assertEquals("a second tap while the save runs starts no second save", 1, saves)

        activity.press(KeyEvent.KEYCODE_BACK)
        assertFalse("Back closes the menu while the save runs", menuOpen)
    }

    @Test
    fun sourcesMenuSaveRelayKeepsTheRemoteWorkingWhileTheSaveRuns() {
        val activity = show {
            TvExternalCandidateRow(
                candidate = ExternalCandidate(id = "c1", title = "Harbour Light"),
                resolving = false,
                saving = saving,
                homeRelayConfigured = true,
                onPlay = {},
                onSaveLocal = null,
                onSaveRelay = { saves++ },
            )
        }
        remoteKeepsWorkingWhileTheSaveRuns(activity, save = "Save Relay", busySave = "Save Relay", left = "Play")
    }
}
