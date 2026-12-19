package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.currentComposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertHasClickAction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import com.peartube.app.Room
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** Every room with tabs shows all of them in its header, each only as wide as its label, on a phone and a narrow one. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class RoomTabsTest {
    @get:Rule val rule = createEmptyComposeRule()

    private val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

    // Reached by name, so this file also compiles where rooms have no tabs yet.
    private val roomNav: Any? = runCatching { Class.forName("com.peartube.app.RoomNav").getField("INSTANCE").get(null) }.getOrNull()
    private val roomTabs = runCatching { Class.forName("com.peartube.app.ui.AppKt") }.getOrNull()
        ?.methods?.firstOrNull { it.name == "RoomTabs" }

    @Test @Config(qualifiers = "w390dp-h200dp-xhdpi")
    fun eachRoomShowsBothTabsOnAPhone() = assertTabsFit()

    @Test @Config(qualifiers = "w320dp-h200dp-xhdpi")
    fun eachRoomShowsBothTabsOnANarrowPhone() = assertTabsFit()

    private fun assertTabsFit() {
        assertNotNull("rooms have tabs", roomNav)
        assertNotNull("the room header draws its tabs", roomTabs)
        val tabsOf = roomNav!!.javaClass.methods.single { it.name == "tabs" }
        var labels by mutableStateOf(emptyList<String>())
        var tapped = -1
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent {
            Box(Modifier.fillMaxSize().background(Bg)) {
                roomTabs!!.invoke(null, labels, 0, { index: Int -> tapped = index }, Modifier, currentComposer, 0, 0)
            }
        }
        val withTabs = Room.entries.associateWith { @Suppress("UNCHECKED_CAST") (tabsOf.invoke(roomNav, it) as List<String>) }
            .filterValues { it.isNotEmpty() }
        assertEquals("Music, Watch and Creators have tabs", listOf("Music", "Watch", "Creators"), withTabs.keys.map { it.name })
        for ((room, names) in withTabs) {
            labels = names
            rule.waitForIdle()
            val width = rule.onRoot().fetchSemanticsNode().boundsInRoot.width
            val bounds = names.mapIndexed { index, name ->
                val node = rule.onNode(tab and hasText(name)).assertIsDisplayed().assertHasClickAction()
                node.performClick()
                assertEquals("${room.name}: a tap on $name opens it", index, tapped)
                node.fetchSemanticsNode().boundsInRoot
            }
            assertTrue("${room.name}: ${names[1]} has a width", bounds[1].width > 0f)
            assertTrue("${room.name}: ${names[1]} ends inside the screen", bounds[1].right <= width)
            assertTrue("${room.name}: ${names[0]} is only as wide as its label", bounds[0].width < width / 2)
        }
    }
}
