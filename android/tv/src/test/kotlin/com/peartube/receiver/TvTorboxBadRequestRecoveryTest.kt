package com.peartube.receiver

import com.peartube.app.ExternalCandidate
import com.peartube.app.StreamRecoveryAction
import com.peartube.app.nextStreamRecoveryAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvTorboxBadRequestRecoveryTest {
    private val head400 =
        "failed to open source: HTTP HEAD http://127.0.0.1:42341/s/tok: status 400 Bad Request"

    // New recovery helpers are looked up reflectively so this test still compiles on the base
    // revision (where they do not exist) and fails by assertion instead of a compile error.
    private val recoveryMethods by lazy {
        Class.forName("com.peartube.app.StreamRecoveryKt").methods
    }

    private fun recoveryBoolean(name: String, vararg args: Any?): Boolean? =
        recoveryMethods
            .firstOrNull { it.name == name && it.parameterTypes.size == args.size }
            ?.invoke(null, *args) as? Boolean

    private fun exhaustedMessage(
        error: String?,
        isExternal: Boolean,
        fallbackAttempt: Int,
    ): String = (
        recoveryMethods
            .firstOrNull { it.name == "streamRecoveryExhaustedMessage" && it.parameterTypes.size == 4 }
            ?.invoke(null, error, isExternal, fallbackAttempt, false) as? String
        ).orEmpty()

    private fun candidate(id: String) = ExternalCandidate(
        id = id,
        title = "Release $id",
        kind = "magnet",
    )

    private fun action(
        error: String = head400,
        retryAttempt: Int = 0,
        fallbackAttempt: Int = 0,
        pool: List<ExternalCandidate> = listOf(candidate("c2"), candidate("c3")),
        tried: Set<String> = setOf("c1"),
        searchedForFallbacks: Boolean = true,
    ) = nextStreamRecoveryAction(
        error = error,
        isExternal = true,
        retryAttempt = retryAttempt,
        fallbackAttempt = fallbackAttempt,
        fallbackCandidates = pool,
        triedCandidateIds = tried,
        searchedForFallbacks = searchedForFallbacks,
        hasSearchTarget = true,
        maxFallbackStreams = 5,
    )

    @Test
    fun http400RefreshesResolvedLinkExactlyOnceThenAdvancesToAlternate() {
        assertNotNull(recoveryBoolean("isUpstreamBadRequestFailure", head400))
        assertTrue(recoveryBoolean("isUpstreamBadRequestFailure", head400) == true)
        assertTrue(recoveryBoolean("isUpstreamBadRequestFailure", "Upstream answered HTTP 400 Bad Request") == true)
        assertFalse(recoveryBoolean("isUpstreamBadRequestFailure", "HTTP 403 Forbidden") == true)

        val first = action(retryAttempt = 0)
        assertEquals(StreamRecoveryAction.RetryCurrent(attempt = 1, maxAttempts = 1, delayMs = 0L), first)

        // The refreshed link failed with 400 too: do not refresh/retry a second time.
        val second = action(retryAttempt = 1)
        assertTrue(second is StreamRecoveryAction.FallbackCandidate)
        val fallback = second as StreamRecoveryAction.FallbackCandidate
        assertEquals("c2", fallback.candidate.id)
        assertEquals(1, fallback.fallbackIndex)
        assertEquals(5, fallback.maxFallbacks)
    }

    @Test
    fun unchangedRefreshedUrlIsNotRetried() {
        val same = "https://store-01.torbox.app/d/abc/movie.mkv"
        val fresh = "https://store-02.torbox.app/d/fresh/movie.mkv"
        assertEquals(false, recoveryBoolean("refreshedStreamUrlChanged", same, same))
        assertEquals(false, recoveryBoolean("refreshedStreamUrlChanged", same, "  $same  "))
        assertEquals(false, recoveryBoolean("refreshedStreamUrlChanged", same, ""))
        assertEquals(true, recoveryBoolean("refreshedStreamUrlChanged", same, fresh))

        // Unchanged URL with no successful upstream refresh is skipped instead of retried.
        assertEquals(false, recoveryBoolean("shouldRetryRefreshedStreamUrl", same, same, false))

        // Proxy-only providers keep the same loopback URL even after the server rotates its upstream link.
        val loopback = "http://127.0.0.1:8174/v1/external/stream/tok"
        assertEquals(true, recoveryBoolean("shouldRetryRefreshedStreamUrl", loopback, loopback, true))
        assertEquals(true, recoveryBoolean("shouldRetryRefreshedStreamUrl", same, fresh, false))

        // Even if a retry attempt was recorded, an unchanged URL must move on to the next source.
        val next = action(retryAttempt = 1, tried = setOf("c1"))
        assertTrue(next is StreamRecoveryAction.FallbackCandidate)
        assertEquals("c2", (next as StreamRecoveryAction.FallbackCandidate).candidate.id)
    }

    @Test
    fun http400DoesNotSkipValidAlternateCandidates() {
        val pool = listOf(
            candidate("c2"),
            candidate("c3"),
        )
        val first = action(pool = pool, tried = setOf("c1"), retryAttempt = 1)
        assertTrue(first is StreamRecoveryAction.FallbackCandidate)
        assertEquals("c2", (first as StreamRecoveryAction.FallbackCandidate).candidate.id)

        val second = action(pool = pool, tried = setOf("c1", "c2"), retryAttempt = 1, fallbackAttempt = 1)
        assertTrue(second is StreamRecoveryAction.FallbackCandidate)
        assertEquals("c3", (second as StreamRecoveryAction.FallbackCandidate).candidate.id)
    }

    @Test
    fun exhaustedHttp400MessageIsClear() {
        val afterFallbacks = exhaustedMessage(
            error = head400,
            isExternal = true,
            fallbackAttempt = 2,
        )
        assertTrue(afterFallbacks.contains("alternate source", ignoreCase = true))
        assertTrue(afterFallbacks.contains("HTTP 400"))
        assertFalse(afterFallbacks.contains("127.0.0.1"))

        val noAlternate = exhaustedMessage(
            error = head400,
            isExternal = true,
            fallbackAttempt = 0,
        )
        assertTrue(noAlternate.contains("no alternate source", ignoreCase = true))
        assertTrue(noAlternate.contains("HTTP 400"))

        val exhausted = action(pool = emptyList(), tried = setOf("c1"), retryAttempt = 1)
        assertEquals(StreamRecoveryAction.Exhausted, exhausted)
    }
}
