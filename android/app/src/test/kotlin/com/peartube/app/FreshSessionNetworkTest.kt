package com.peartube.app

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.Inet6Address
import java.net.InetAddress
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

    /**
     * Reaches FreshSessionNetwork by name, so a tree without it still compiles and every test
     * fails by assertion. Internal members carry Kotlin's `$module` suffix on the JVM.
     */
    private object Fsn {
        private val cls: Class<*>? =
            runCatching { Class.forName("com.peartube.app.FreshSessionNetwork") }.getOrNull()

        private fun call(name: String, vararg args: Any?): Any? {
            assertNotNull("FreshSessionNetwork is missing", cls)
            val method = cls!!.methods.firstOrNull {
                (it.name == name || it.name.startsWith("$name$")) && it.parameterCount == args.size
            }
            assertNotNull("FreshSessionNetwork.$name is missing", method)
            return method!!.invoke(cls.getField("INSTANCE").get(null), *args)
        }

        fun reset() { call("resetForTesting") }
        fun setAddresses(value: List<Inet6Address>?) { call("setAddressesForTesting", value) }
        fun setFactory(value: ((URL, InetAddress?) -> HttpURLConnection)?) {
            call("setConnectionFactoryForTesting", value)
        }
        fun held(): InetAddress? = call("heldSourceAddress") as InetAddress?
        fun next(): InetAddress? = call("nextSourceAddress") as InetAddress?
        fun open(url: URL): HttpURLConnection = call("openFreshSessionConnection", url) as HttpURLConnection
    }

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

    /** [url, freshSession, visitorId] per player call; freshSession=true after rotation. */
    private val playerCalls = CopyOnWriteArrayList<Triple<String, Boolean, String>>()
    private val visitorIds = CopyOnWriteArrayList<String>()
    private var visitorMintCount = 0

    @Before
    fun setUp() {
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        Fsn.reset()
        Fsn.setAddresses(
            listOf(
                InetAddress.getByName("2001:db8:1::10") as Inet6Address,
                InetAddress.getByName("2001:db8:2::20") as Inet6Address,
            ),
        )
        Fsn.setFactory { url, _ ->
            if (url.toString().contains("/youtubei/v1/player")) {
                val freshSession = Fsn.held() != null
                playerCalls.add(Triple(url.toString(), freshSession, latestVisitorId))
                StubConnection(if (freshSession) okBody else visitorCheckBody)
            } else if (url.toString().contains("/youtubei/v1/visitor_id")) {
                visitorMintCount++
                latestVisitorId = "Cgt0ZXN0LXZpc2l0b3It$visitorMintCount"
                StubConnection(
                    """{"responseContext":{"visitorData":"$latestVisitorId"}}""",
                )
            } else {
                StubConnection("""{"responseContext":{"visitorData":"Cgt0ZXN0LXZpc2l0b3I"}}""")
            }
        }
    }

    @After
    fun tearDown() {
        Fsn.setFactory(null)
        Fsn.reset()
        Fsn.setAddresses(null)
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        ExternalDiscoveryApi.clearnetRequestHook = null
        ExternalDiscoveryApi.configureLocalMeta(null, false)
    }

    /** Visitor id seen by the most recent visitor_id endpoint call. */
    @Volatile
    private var latestVisitorId: String = ""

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
        assertTrue(
            "Retry player call must carry a different visitor id than the flagged call",
            playerCalls[1].third.isNotEmpty() && playerCalls[0].third.isNotEmpty() &&
                playerCalls[1].third != playerCalls[0].third,
        )
        assertTrue(
            "Retry must ride a rotated source identity (held address after rotation)",
            Fsn.held() != null,
        )
    }

    @Test
    fun onlyYoutubeHostsFollowTheHeldSourceAddress() {
        // Engage a held IPv6 address, then check host routing: googlevideo binds,
        // unrelated discovery hosts (iTunes) stay on the default route.
        Fsn.setAddresses(listOf(InetAddress.getByName("2001:db8:1::10") as Inet6Address))
        val bound = Fsn.next()
        assertNotNull("Expected a held source address after rotation", bound)
        // The JVM's URLConnection impl for https is not castable in unit tests, so
        // observe routing through the test factory: record whether each host was
        // offered the held source address (second argument).
        var googlevideoOffered: InetAddress? = null
        var itunesOffered: InetAddress? = null
        Fsn.setFactory { url, src ->
            if (url.host.endsWith(".googlevideo.com")) googlevideoOffered = src
            if (url.host == "itunes.apple.com") itunesOffered = src
            StubConnection("{}")
        }
        Fsn.open(URL("https://rr3---sn-x.googlevideo.com/videoplayback"))
        Fsn.open(URL("https://itunes.apple.com/search?term=jazz"))
        assertEquals(
            "googlevideo must follow the held source address",
            bound,
            googlevideoOffered,
        )
        assertEquals(
            "iTunes must keep the default route (no held source offered)",
            null,
            itunesOffered,
        )
    }

    @Test
    fun freshSessionConnectionsAreNeverReused() {
        // The production open path must set Connection: close on every fresh
        // connection so no keep-alive socket is reused across sessions.
        Fsn.setFactory(null)
        val real = Fsn.open(URL("https://www.youtube.com/youtubei/v1/visitor_id"))
        assertEquals(
            "Fresh-session connections must request Connection: close",
            "close",
            real.getRequestProperty("Connection"),
        )
    }
}
