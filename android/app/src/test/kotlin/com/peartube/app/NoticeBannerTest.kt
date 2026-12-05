package com.peartube.app

import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NoticeBannerTest {
    @Test
    fun dismissNoticeClearsMatchingNoticeAndIgnoresStaleTimer() {
        val state = MutableStateFlow<String?>("Link copied")

        // A stale timer for an older notice must not clear a newer consecutive notice.
        state.value = "Added to queue: Track 2"
        assertFalse(dismissNoticeState(state, expected = "Link copied"))
        assertEquals("Added to queue: Track 2", state.value)

        // The timer matching the active notice clears it atomically.
        assertTrue(dismissNoticeState(state, expected = "Added to queue: Track 2"))
        assertNull(state.value)

        // Dismissing when already cleared is a safe no-op.
        assertFalse(dismissNoticeState(state, expected = "Added to queue: Track 2"))
        assertFalse(dismissNoticeState(state))
    }

    @Test
    fun explicitUserDismissClearsAnyActiveNotice() {
        val state = MutableStateFlow<String?>("Saved track in library")

        assertTrue(dismissNoticeState(state))
        assertNull(state.value)
    }
}
