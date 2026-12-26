package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsPropertiesAndroid
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * UiAutomator finds Compose nodes by resource id. Compose gives a node its `testTag` as the
 * resource id only when the node or an ancestor sets `testTagsAsResourceId`, so the app root must.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class ContractTagResourceIdTest {
    @get:Rule val rule = createEmptyComposeRule()

    @Test
    fun contractTagsBelowTheAppRootAreResourceIds() {
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent {
            PearTubeTheme {
                Box {
                    Box(Modifier.size(48.dp).testTag(ContractIds.navMenu))
                }
            }
        }
        val tagged = rule.onNodeWithTag(ContractIds.navMenu, useUnmergedTree = true).fetchSemanticsNode()
        val exposed = generateSequence(tagged) { it.parent }
            .any { it.config.getOrNull(SemanticsPropertiesAndroid.TestTagsAsResourceId) == true }
        assertTrue("an ancestor of ${ContractIds.navMenu} exposes test tags as resource ids", exposed)
    }
}
