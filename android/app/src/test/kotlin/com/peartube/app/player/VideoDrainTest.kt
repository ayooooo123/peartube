package com.peartube.app.player

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoDrainTest {
    // Background Audio from PiP when the window does not stop (moveTaskToBack skipped, or the
    // user returns before onStop): the SurfaceView keeps its Surface, so no surfaceCreated
    // arrives to end the drain. Video stayed frozen on its last frame while audio played.
    @Test
    fun revealWithSurfaceStillBoundEndsAudioOnlyDrain() {
        val drain = VideoDrain()
        drain.surfaceBound()
        assertTrue(drain.hide())
        assertTrue(drain.audioOnly)

        assertTrue(drain.reveal())
        assertFalse(drain.audioOnly)
    }

    // The window stopped while hidden: the Surface is gone, so frames resume only after rebind.
    @Test
    fun revealAfterSurfaceLossKeepsDrainUntilRebind() {
        val drain = VideoDrain()
        drain.surfaceBound()
        drain.hide()
        drain.surfaceLost()

        assertFalse(drain.reveal())
        assertTrue(drain.audioOnly)

        assertTrue(drain.surfaceBound())
        assertFalse(drain.audioOnly)
    }

    // A binding of retired views must not end the drain for replacement views that have no Surface yet.
    @Test
    fun reopenForgetsRetiredViewsBinding() {
        val drain = VideoDrain()
        drain.surfaceBound()
        drain.reset(audioOnly = true)

        assertFalse(drain.reveal())
        assertTrue(drain.audioOnly)
    }
}
