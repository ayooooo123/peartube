package com.peartube.receiver

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

class TvPlayerPresentationTest {
    @Test
    fun backDismissesTheCornerControlsAndExpandDoesNotReopenThemOnTheNextMinimize() {
        // Use the public presentation API by name so this same journey runs on the app before the library.
        val type = try {
            Class.forName("com.peartube.player.tv.TvPlayer")
        } catch (_: ClassNotFoundException) {
            null
        }
        assertNotNull("The TV cannot minimize the active video while browsing", type)
        val player = type!!.getConstructor().newInstance()
        fun action(name: String) { type.getMethod(name).invoke(player) }
        fun expect(minimized: Boolean, controls: Boolean) {
            assertEquals("corner picture", minimized, type.getMethod("getMinimized").invoke(player))
            assertEquals("corner controls", controls, type.getMethod("getControlsVisible").invoke(player))
        }

        action("showControls")
        expect(minimized = false, controls = false)
        action("minimize")
        expect(minimized = true, controls = false)
        action("showControls")
        expect(minimized = true, controls = true)
        action("dismissControls")
        expect(minimized = true, controls = false)
        action("showControls")
        action("expand")
        expect(minimized = false, controls = false)
        action("minimize")
        expect(minimized = true, controls = false)
    }
}
