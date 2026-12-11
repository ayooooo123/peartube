package com.peartube.app

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import org.json.JSONArray
import org.json.JSONObject
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/**
 * Simulated-route tests for fresh-session networking: the first InnerTube
 * player call answers with a visitor sign-in wall, and the rotated retry
 * (fresh visitor data, new connection) resolves a stream.
 */
class FreshSessionNetworkTest {

    private class StubConnection(
        private val body: String,
    ) : HttpURLConnection(URL("https://www.youtube.com/youtubei/v1/player")) {
        var connectionCloseHeader: String? = null
        var visitorHeader: String? = null

        override fun connect() {}

        override fun disconnect() {}

        override fun usingProxy(): Boolean = false

        override fun getResponseCode(): Int = 200

        override fun getInputStream() = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))

        override fun getOutputStream(): ByteArrayOutputStream = ByteArrayOutputStream()

        override fun setRequestProperty(key: String?, value: String?) {
            when (key?.lowercase()) {
                "connection" -> connectionCloseHeader = value
                "x-goog-visitor-id" -> visitorHeader = value
            }
            super.setRequestProperty(key, value)
        }
    }

    /** [url, freshSession] per player call; freshSession=true after rotation. */
    private val playerCalls = CopyOnWriteArrayList<Pair<String, Boolean>>()
    private var visitorMintCount = 0

    @Before
    fun setUp() {
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        FreshSessionNetwork.resetForTesting()
        FreshSessionNetwork.connectionFactoryForTesting = { url, _ ->
            if (url.toString().contains("/youtubei/v1/player")) {
                val freshSession = FreshSessionNetwork.heldSourceAddress() != null ||
                    playerCalls.isNotEmpty()
                playerCalls.add(url.toString() to freshSession)
                StubConnection(if (freshSession) okBody else visitorCheckBody)
            } else if (url.toString().contains("/youtubei/v1/visitor_id")) {
                visitorMintCount++
                StubConnection(
                    """{"responseContext":{"visitorData":"Cgt0ZXN0LXZpc2l0b3It${visitorMintCount}"}}""",
                )
            } else {
                StubConnection("""{"responseContext":{"visitorData":"Cgt0ZXN0LXZpc2l0b3I"}}""")
            }
        }
    }

    @After
    fun tearDown() {
        FreshSessionNetwork.connectionFactoryForTesting = null
        FreshSessionNetwork.resetForTesting()
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
    }

    private val visitorCheckBody = JSONObject()
        .put(
            "playabilityStatus",
            JSONObject()
                .put("status", "LOGIN_REQUIRED")
                .put("reason", "Sign in to confirm you're not a bot."),
        )
        .toString()

    private val okBody = JSONObject()
        .put("playabilityStatus", JSONObject().put("status", "OK"))
        .put(
            "streamingData",
            JSONObject().put(
                "adaptiveFormats",
                JSONArray().put(
                    JSONObject()
                        .put("mimeType", "audio/mp4; codecs=\"mp4a.40.2\"")
                        .put("bitrate", 131_072)
                        .put("approxDurationMs", "245000")
                        .put("contentLength", "5818745")
                        .put("url", "https://rr1.googlevideo.com/aac128"),
                ),
            ),
        )
        .toString()

    @Test
    fun playerRetriesWithFreshSessionWhenActiveRouteSeesVisitorCheck() = runBlocking {
        val outcome = ExternalDiscoveryApi.resolveYouTubeAudioStreamOutcome("abc123XYZ89")

        assertNotNull("Expected a stream after the fresh-session retry", outcome.stream)
        assertEquals("https://rr1.googlevideo.com/aac128", outcome.stream!!.streamUrl)
        assertEquals(
            "The visitor check must be answered by a fresh session, not surfaced to the user",
            false,
            outcome.networkBlocked,
        )
        assertTrue(
            "Expected at least two player calls (flagged first, fresh retry), got ${playerCalls.size}",
            playerCalls.size >= 2,
        )
        assertEquals(
            "First player call must be the initial session",
            false,
            playerCalls.first().second,
        )
        assertEquals(
            "Retry player call must present a fresh session",
            true,
            playerCalls[1].second,
        )
        // Fresh-session retry mints brand-new visitor data instead of reusing the flagged one.
        assertTrue("Expected a second visitor_id mint, got $visitorMintCount", visitorMintCount >= 2)
    }

    @Test
    fun freshSessionConnectionsAreNeverReused() {
        // The production open path must set Connection: close on every fresh
        // connection so no keep-alive socket is reused across sessions.
        FreshSessionNetwork.connectionFactoryForTesting = null
        val real = FreshSessionNetwork.openFreshSessionConnection(
            URL("https://www.youtube.com/youtubei/v1/visitor_id"),
        )
        assertEquals(
            "Fresh-session connections must request Connection: close",
            "close",
            real.getRequestProperty("Connection"),
        )
    }
}
