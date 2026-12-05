package com.peartube.app

import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONObject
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

    @Test
    fun routineVaultUnlockDoesNotEmitQueuedUpdatesNotice() {
        val unlockedStatus = VaultStatus(
            configured = true,
            locked = false,
            pendingCount = 0,
        )
        val pendingUpdates = List(223) { idx ->
            JSONObject()
                .put("ts", 1_764_040_000_000L + idx * 10_000L)
                .put("record", JSONObject().put("type", "put").put("key", "music:state"))
        }

        val withPending = resolveRoutineVaultUnlockOutcome(
            VaultUnlockResult(status = unlockedStatus, pending = pendingUpdates),
        )
        assertEquals(unlockedStatus, withPending.status)
        assertTrue(withPending.clearError)
        assertNull(withPending.noticeMessage)

        val emptyPending = resolveRoutineVaultUnlockOutcome(
            VaultUnlockResult(status = unlockedStatus, pending = emptyList()),
        )
        assertEquals(unlockedStatus, emptyPending.status)
        assertTrue(emptyPending.clearError)
        assertNull(emptyPending.noticeMessage)
    }
}
