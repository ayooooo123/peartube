package com.peartube.app

import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ButtonLayoutGuardTest {
    private fun uiFile(name: String): String {
        val candidates = listOf(
            File("src/main/kotlin/com/peartube/app/ui/$name"),
            File("app/src/main/kotlin/com/peartube/app/ui/$name"),
            File("android/app/src/main/kotlin/com/peartube/app/ui/$name"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("Could not locate $name from ${File(".").absolutePath}")
        return file.readText()
    }

    @Test
    fun sharedButtonsKeepCompactVerticalPaddingAndEllipsis() {
        val theme = uiFile("Theme.kt")
        val buttonNames = listOf(
            "PrimaryBrandButton",
            "HeroPrimaryButton",
            "HeroGlassButton",
            "PrimaryLightButton",
            "QuietActionButton",
        )
        val verticalPadRegex = Regex("""vertical\s*=\s*(\d+(?:\.\d+)?)\.dp""")
        for (name in buttonNames) {
            val start = theme.indexOf("fun $name(")
            assertTrue("Missing $name in Theme.kt", start >= 0)
            val nextFun = theme.indexOf("\n@Composable", start + 1).let { if (it < 0) theme.length else it }
            val body = theme.substring(start, nextFun)
            val padMatch = verticalPadRegex.find(body)
            assertTrue("$name must declare explicit vertical contentPadding", padMatch != null)
            val verticalDp = padMatch!!.groupValues[1].toDouble()
            assertTrue(
                "$name vertical contentPadding ($verticalDp.dp) must be <= 6.dp to prevent vertical text clipping",
                verticalDp <= 6.0,
            )
            assertTrue(
                "$name must set overflow = TextOverflow.Ellipsis",
                body.contains("overflow = TextOverflow.Ellipsis"),
            )
            assertTrue(
                "$name must set maxLines = 1",
                body.contains("maxLines = 1"),
            )
        }
    }

    @Test
    fun settingsAndPlayerButtonsAvoidRigidFixedHeightClipping() {
        val rigidHeightCall = Regex("""(?:HeroPrimaryButton|HeroGlassButton)\s*\((?:(?!\n\s*\)).)*\.height\(\d+(?:\.\d+)?\.dp\)""", RegexOption.DOT_MATCHES_ALL)
        for (fileName in listOf("SettingsScreen.kt", "PlayScreen.kt")) {
            val src = uiFile(fileName)
            val hit = rigidHeightCall.find(src)
            assertTrue(
                "$fileName uses rigid .height(...) on a Hero button; use .heightIn(min = ...) instead: ${hit?.value?.take(120)}",
                hit == null,
            )
        }
    }

    @Test
    fun musicPlayerInlineActionsWrapInFlowRowWithoutRigidPillHeights() {
        val src = uiFile("MusicPlayerScreens.kt")
        val marker = src.indexOf("val copyLink = track.copyableSourceLink()")
        assertTrue("Missing copyableSourceLink block in MusicPlayerScreens.kt", marker >= 0)
        val block = src.substring(marker, minOf(src.length, marker + 3500))
        assertTrue(
            "MusicPlayerScreens inline source/Save/Copy actions must use FlowRow",
            block.contains("FlowRow("),
        )
        assertTrue(
            "MusicPlayerScreens inline Save/Copy pills must not use rigid .height(30.dp)",
            !block.contains(".height(30.dp)"),
        )
    }
}
