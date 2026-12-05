package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.view.inputmethod.InputMethodManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/**
 * TvTextField must not open the soft keyboard when D-pad focus lands on it. Only a click
 * (D-pad center / Enter) opens it, and moving focus away closes it. A hardware keyboard types
 * into the focused field at once, and only the IME action submits.
 */
@RunWith(RobolectricTestRunner::class)
// API 29 (the TV minSdk): Compose shows the IME through InputMethodManager.showSoftInput,
// which Robolectric's ShadowInputMethodManager records.
@Config(sdk = [29], application = Application::class)
@OptIn(ExperimentalTestApi::class, ExperimentalComposeUiApi::class)
class TvTextFieldImeTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    private val above = FocusRequester()
    private val field = FocusRequester()

    private fun imeVisible(): Boolean {
        rule.waitForIdle()
        val imm = ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        return shadowOf(imm).isSoftInputVisible
    }

    private fun press(key: Key) = rule.onRoot().performKeyInput { pressKey(key) }

    private var text by mutableStateOf("")
    private var submits = 0

    private fun setUpScreen() {
        // Robolectric builds the host activity directly, so the test needs no manifest entry
        // and no merged app assets (the TV app's assets come from the worklet build).
        Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get().setContent {
            Column {
                Box(Modifier.size(40.dp).testTag("above").focusRequester(above).focusable())
                TvTextField(
                    value = text,
                    onValueChange = { text = it },
                    placeholder = "Search",
                    imeAction = ImeAction.Search,
                    onSubmit = { submits++ },
                    modifier = Modifier.testTag("field").focusRequester(field),
                )
                Box(Modifier.size(40.dp).testTag("below").focusable())
            }
        }
    }

    /** The user closes the IME with Back. The IME handles that Back key itself, not the app. */
    private fun imeClosedByBack() {
        val imm = ApplicationProvider.getApplicationContext<Context>()
            .getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        imm.hideSoftInputFromWindow(null, 0)
    }

    @Test
    fun programmaticFocusDoesNotShowIme() {
        setUpScreen()
        rule.runOnIdle { field.requestFocus() }
        assertFalse("focus alone must not open the keyboard", imeVisible())
    }

    @Test
    fun dpadTraversalOverFieldKeepsImeHiddenAndClickShowsIt() {
        setUpScreen()
        rule.runOnIdle { above.requestFocus() }
        press(Key.DirectionDown)
        assertFalse("D-pad focus must not open the keyboard", imeVisible())

        press(Key.DirectionCenter)
        assertTrue("D-pad center must open the keyboard", imeVisible())

        press(Key.DirectionDown)
        rule.onNodeWithTag("below").assertIsFocused()
        assertFalse("leaving the field must close the keyboard", imeVisible())

        press(Key.DirectionUp)
        assertFalse("returning focus must not reopen the keyboard", imeVisible())

        press(Key.Enter)
        assertTrue("Enter must open the keyboard", imeVisible())

        press(Key.DirectionUp)
        rule.onNodeWithTag("above").assertIsFocused()
        assertFalse(imeVisible())
    }

    @Test
    fun hardwareKeyboardTypesAsSoonAsFieldHasFocus() {
        setUpScreen()
        rule.runOnIdle { above.requestFocus() }
        press(Key.DirectionDown)
        press(Key.A)
        press(Key.B)
        rule.runOnIdle { assertEquals("ab", text) }
        assertFalse("typing must not open the soft keyboard", imeVisible())
    }

    @Test
    fun enterReopensImeAfterBackAndNeverSubmits() {
        setUpScreen()
        rule.runOnIdle {
            text = "dune"
            field.requestFocus()
        }
        press(Key.Enter)
        assertTrue("Enter must open the keyboard", imeVisible())

        imeClosedByBack()
        assertFalse(imeVisible())
        press(Key.Enter)
        assertTrue("Enter after Back must reopen the keyboard", imeVisible())
        press(Key.DirectionCenter)
        assertTrue(imeVisible())
        rule.runOnIdle { assertEquals("a click must not submit", 0, submits) }
    }

    @Test
    fun enterOnEmptyFieldKeepsImeOpen() {
        setUpScreen()
        rule.runOnIdle { field.requestFocus() }
        press(Key.Enter)
        assertTrue("Enter on an empty field must open the keyboard", imeVisible())
        rule.runOnIdle { assertEquals(0, submits) }
    }

    @Test
    fun imeActionSubmitsAsSeparateStep() {
        setUpScreen()
        rule.runOnIdle {
            text = "dune"
            field.requestFocus()
        }
        press(Key.DirectionCenter)
        assertTrue(imeVisible())
        rule.onNode(hasSetTextAction()).performImeAction()
        rule.runOnIdle { assertEquals(1, submits) }
        assertFalse("submit must close the keyboard", imeVisible())
    }
}
