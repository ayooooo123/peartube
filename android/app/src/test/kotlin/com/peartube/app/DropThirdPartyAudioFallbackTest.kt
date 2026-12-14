package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.net.URI
import java.util.concurrent.CopyOnWriteArrayList

/**
 * When YouTube and the Home Relay cannot stream a track, the resolver must fail with an error.
 * It must never search Bandcamp, SoundCloud, Audius, or Odysee by artist and title: those matches
 * played live recordings, covers, and remixes under the original song's title and artwork.
 */
class DropThirdPartyAudioFallbackTest {
    private val requestedUrls = CopyOnWriteArrayList<String>()

    @Before
    fun setUp() {
        ExternalDiscoveryApi.configureLocalMeta(null, false)
        AudioStreamBalancer.clearCooldowns()
        // Record every clearnet request and refuse it, so the test never touches the network.
        ExternalDiscoveryApi.clearnetRequestHook = { url ->
            requestedUrls.add(url)
            throw IOException("network disabled in test")
        }
    }

    @After
    fun tearDown() {
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        AudioStreamBalancer.clearCooldowns()
    }

    private fun thirdPartyRequests(): List<String> = requestedUrls.filter { url ->
        val host = runCatching { URI(url).host.orEmpty().lowercase() }.getOrDefault("")
        THIRD_PARTY_HOST_MARKERS.any { host.contains(it) }
    }

    @Test
    fun botBlockedYouTubeTrackWithNoHomeRelayFailsWithoutThirdPartySearch() = runBlocking {
        AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, reason = "LOGIN_REQUIRED")

        val outcome = ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
            videoId = "dropFallbk1",
            artist = "Radiohead",
            title = "Weird Fishes/Arpeggi",
            expectedDurationSec = 318,
        )

        assertEquals(emptyList<String>(), thirdPartyRequests())
        assertNull(outcome.stream)
        assertTrue(outcome.networkBlocked)
        assertFalse(outcome.errorMessage.isNullOrBlank())
    }

    @Test
    fun youTubeAndHomeRelayExcludedTrackFailsWithoutThirdPartySearch() = runBlocking {
        val outcome = ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
            videoId = "dropFallbk2",
            artist = "Radiohead",
            title = "Reckoner",
            expectedDurationSec = 290,
            excludeSources = setOf(AudioStreamSource.YOUTUBE, AudioStreamSource.HOME_RELAY),
        )

        assertEquals(emptyList<String>(), thirdPartyRequests())
        assertNull(outcome.stream)
        assertFalse(outcome.errorMessage.isNullOrBlank())
    }

    @Test
    fun metadataOnlyTrackSearchesOnlyYouTubeWhenEveryRequestFails() = runBlocking {
        val result = runCatching {
            ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
                artist = "Radiohead",
                title = "Nude",
                expectedDurationSec = 255,
            )
        }

        assertEquals(emptyList<String>(), thirdPartyRequests())
        assertNull(result.getOrNull()?.stream)
    }

    private companion object {
        val THIRD_PARTY_HOST_MARKERS = listOf("bandcamp", "soundcloud", "sndcdn", "audius", "odysee", "lbry")
    }
}
