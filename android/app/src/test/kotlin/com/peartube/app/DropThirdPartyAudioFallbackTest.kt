package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.json.JSONObject
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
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

    @Test
    fun engineDiscoverAudioRequestExcludesThirdPartyTextSearchSources() = runBlocking {
        val server = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        val requestBodies = CopyOnWriteArrayList<String>()
        val serverThread = Thread {
            while (true) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                client.use { socket ->
                    val input = socket.getInputStream().bufferedReader(Charsets.UTF_8)
                    var contentLength = 0
                    while (true) {
                        val line = input.readLine() ?: break
                        if (line.isEmpty()) break
                        if (line.startsWith("Content-Length:", ignoreCase = true)) {
                            contentLength = line.substringAfter(':').trim().toInt()
                        }
                    }
                    val body = CharArray(contentLength)
                    var read = 0
                    while (read < contentLength) {
                        val n = input.read(body, read, contentLength - read)
                        if (n < 0) break
                        read += n
                    }
                    requestBodies.add(String(body, 0, read))
                    // An engine reply that refuses the track, so the resolver stops after the engine call.
                    val reply = """{"error":"YouTube bot check","networkBlocked":true}""".toByteArray()
                    socket.getOutputStream().apply {
                        write(
                            ("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                                "Content-Length: ${reply.size}\r\nConnection: close\r\n\r\n").toByteArray(),
                        )
                        write(reply)
                        flush()
                    }
                }
            }
        }.apply {
            isDaemon = true
            start()
        }
        try {
            ExternalDiscoveryApi.configureLocalMeta("http://127.0.0.1:${server.localPort}", failClosed = false)

            val outcome = ExternalDiscoveryApi.resolveBestAudioStreamOutcome(
                videoId = "dropFallbk3",
                artist = "Radiohead",
                title = "House of Cards",
                expectedDurationSec = 328,
            )

            val audioRequest = requestBodies.map { JSONObject(it) }.single { it.optString("videoId") == "dropFallbk3" }
            val excluded = audioRequest.optJSONArray("excludeSources")
                ?.let { arr -> (0 until arr.length()).map { arr.getString(it) }.toSet() }
                .orEmpty()
            assertEquals(setOf("bandcamp", "soundcloud", "audius", "odysee"), excluded)
            assertNull(outcome.stream)
            assertFalse(outcome.errorMessage.isNullOrBlank())
        } finally {
            runCatching { server.close() }
            runCatching { serverThread.join(500) }
        }
    }

    private companion object {
        val THIRD_PARTY_HOST_MARKERS = listOf("bandcamp", "soundcloud", "sndcdn", "audius", "odysee", "lbry")
    }
}
