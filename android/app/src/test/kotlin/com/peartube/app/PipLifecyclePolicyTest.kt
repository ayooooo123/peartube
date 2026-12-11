package com.peartube.app

import com.peartube.app.player.Corner
import com.peartube.app.player.visibleFit
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PipLifecyclePolicyTest {
    @Test
    fun fitVideoRectInSlotCenters16x9InsidePortraitFullscreen() {
        val rect = fitVideoRectInSlot(
            slotLeft = 0,
            slotTop = 0,
            slotWidth = 1080,
            slotHeight = 2424,
            aspectRatio = 16f / 9f,
        )
        assertEquals(0, rect.left)
        assertEquals(1080, rect.right)
        assertEquals(608, rect.height)
        assertEquals(908, rect.top)
        assertEquals(1516, rect.bottom)
    }

    @Test
    fun fitVideoRectInSlotCenters16x9InsideLandscapeFullscreen() {
        val rect = fitVideoRectInSlot(
            slotLeft = 0,
            slotTop = 0,
            slotWidth = 2424,
            slotHeight = 1080,
            aspectRatio = 16f / 9f,
        )
        assertEquals(0, rect.top)
        assertEquals(1080, rect.bottom)
        assertEquals(1920, rect.width)
        assertEquals(252, rect.left)
        assertEquals(2172, rect.right)
    }

    @Test
    fun fitVideoRectInSlotPreservesMiniPlayerOffset() {
        val rect = fitVideoRectInSlot(
            slotLeft = 440,
            slotTop = 1700,
            slotWidth = 600,
            slotHeight = 338,
            aspectRatio = 16f / 9f,
        )
        assertEquals(440, rect.left)
        assertEquals(1040, rect.right)
        assertEquals(1700, rect.top)
        assertEquals(2038, rect.bottom)
    }

    @Test
    fun pipModeNeverMutatesOrientationOrImmersiveOrSourceRect() {
        assertFalse(shouldApplyOrientationPolicy(VideoDisplayMode.Pip, inSystemPip = true, vaultLocked = false))
        assertFalse(shouldApplyOrientationPolicy(VideoDisplayMode.Pip, inSystemPip = false, vaultLocked = false))
        assertFalse(shouldApplyOrientationPolicy(VideoDisplayMode.Fullscreen, inSystemPip = true, vaultLocked = false))
        assertTrue(shouldApplyOrientationPolicy(VideoDisplayMode.Fullscreen, inSystemPip = false, vaultLocked = false))
        assertTrue(shouldApplyOrientationPolicy(VideoDisplayMode.Mini, inSystemPip = false, vaultLocked = false))

        assertFalse(shouldApplyImmersivePolicy(VideoDisplayMode.Pip, inSystemPip = true))
        assertFalse(shouldApplyImmersivePolicy(VideoDisplayMode.Fullscreen, inSystemPip = true))
        assertTrue(shouldApplyImmersivePolicy(VideoDisplayMode.Fullscreen, inSystemPip = false))

        assertFalse(shouldReportPipSourceRect(VideoDisplayMode.Pip, inSystemPip = true))
        assertFalse(shouldReportPipSourceRect(VideoDisplayMode.Fullscreen, inSystemPip = true))
        assertFalse(shouldReportPipSourceRect(VideoDisplayMode.Closed, inSystemPip = false))
        assertTrue(shouldReportPipSourceRect(VideoDisplayMode.Fullscreen, inSystemPip = false))
        assertTrue(shouldReportPipSourceRect(VideoDisplayMode.Mini, inSystemPip = false))
    }

    @Test
    fun keepScreenOnStaysContinuousAcrossFullscreenAndPip() {
        assertTrue(shouldKeepScreenOnForVideo(VideoDisplayMode.Fullscreen, vaultLocked = false))
        assertTrue(shouldKeepScreenOnForVideo(VideoDisplayMode.Pip, vaultLocked = false))
        assertFalse(shouldKeepScreenOnForVideo(VideoDisplayMode.Mini, vaultLocked = false))
        assertFalse(shouldKeepScreenOnForVideo(VideoDisplayMode.Closed, vaultLocked = false))
        assertFalse(shouldKeepScreenOnForVideo(VideoDisplayMode.Pip, vaultLocked = true))
    }

    @Test
    fun pipSkipsScreenEdgesAndLetterboxAndNonSeamlessRefreshRate() {
        assertFalse(shouldApplyScreenEdges(inPip = true))
        assertTrue(shouldApplyScreenEdges(inPip = false))
        assertTrue(shouldSkipLetterboxSampling(inPip = true))
        assertFalse(shouldSkipLetterboxSampling(inPip = false))

        assertFalse(shouldAllowNonSeamlessFrameRate(isTv = false, inPip = false))
        assertFalse(shouldAllowNonSeamlessFrameRate(isTv = false, inPip = true))
        assertFalse(shouldAllowNonSeamlessFrameRate(isTv = true, inPip = true))
        assertTrue(shouldAllowNonSeamlessFrameRate(isTv = true, inPip = false))

        // Proof that skipping screenEdges in PiP lets a 16:9 video fill a 540x304 PiP window
        // edge-to-edge instead of shrinking inside rounded-corner insets.
        val pipW = 540f
        val pipH = 304f
        val corners = listOf(
            Corner(115f, 115f, 115f, -1, -1),
            Corner(pipW - 115f, 115f, 115f, 1, -1),
            Corner(pipW - 115f, pipH - 115f, 115f, 1, 1),
            Corner(115f, pipH - 115f, 115f, -1, 1),
        )
        val shrunk = visibleFit(pipW, pipH, 16f / 9f, corners, emptyList())
        val fullBleed = visibleFit(pipW, pipH, 16f / 9f, emptyList(), emptyList())
        assertTrue("corners shrink the PiP picture", shrunk.width < fullBleed.width - 40f)
        assertEquals(pipW, fullBleed.width, 1f)
        assertEquals(pipH, fullBleed.height, 1f)
    }
}
