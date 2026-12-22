package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/**
 * googlevideo serves only about the first minute of media from a player reply minted for a
 * flagged visitor. The resolver checks a late range at mint time and mints again with fresh
 * visitors instead of handing out a URL that stops near one minute.
 */
class YouTubeLateProbeTest {
    private val size = 64 * 1024
    private val durationMs = 240_000

    /** Byte offset of the one-minute mark; flagged visitors are refused at or past it. */
    private val oneMinuteByte = size.toLong() * 60_000 / durationMs

    /** X-Goog-Visitor-Id of every player request, in order. */
    private val playerVisitors = CopyOnWriteArrayList<String>()
    private val visitorCount = AtomicInteger()
    private val mints = AtomicInteger()

    /** When set, the visitor_id endpoint answers without a visitor, so visitors come from sw.js_data. */
    @Volatile
    private var visitorEndpointDown = false

    /** Visitors whose replies googlevideo cuts after one minute. */
    @Volatile
    private var flagged: (visitor: String) -> Boolean = { false }

    private open inner class Stub(url: URL) : HttpURLConnection(url) {
        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy() = false
    }

    private inner class Api(url: URL, private val body: () -> String) : Stub(url) {
        private val text by lazy { body() }
        override fun getResponseCode() = 200
        override fun getOutputStream(): ByteArrayOutputStream {
            if (url.path.endsWith("/player")) playerVisitors.add(getRequestProperty("X-Goog-Visitor-Id").orEmpty())
            return ByteArrayOutputStream()
        }
        override fun getInputStream(): InputStream = ByteArrayInputStream(text.toByteArray(Charsets.UTF_8))
    }

    private fun param(url: String, name: String): String? =
        Regex("""[?&]$name=([^&]*)""").find(url)?.groupValues?.get(1)

    /** First byte [url] asks for, from its `range` query or `Range` header; 0 when neither. */
    private fun firstByte(url: String, rangeHeader: String?): Long =
        param(url, "range")?.substringBefore('-')?.toLongOrNull()
            ?: rangeHeader?.removePrefix("bytes=")?.substringBefore('-')?.toLongOrNull()
            ?: 0L

    /** Whether googlevideo serves the byte at [start] of [url]. */
    private fun serves(url: String, start: Long): Boolean =
        !(flagged(param(url, "vis").orEmpty()) && start >= oneMinuteByte)

    private inner class Media(url: URL) : Stub(url) {
        private val status by lazy {
            if (serves(url.toString(), firstByte(url.toString(), getRequestProperty("Range")))) 206 else 403
        }
        override fun getResponseCode() = status
        override fun getHeaderField(name: String): String? = null
        override fun getInputStream(): InputStream = ByteArrayInputStream(ByteArray(0))
    }

    private fun playerBody(videoId: String, visitor: String): String {
        val n = mints.getAndIncrement()
        val format = JSONObject()
            .put("itag", 251)
            .put("mimeType", "audio/webm; codecs=\"opus\"")
            .put("bitrate", 150_000)
            .put("approxDurationMs", durationMs.toString())
            .put("contentLength", size.toString())
            .put("url", "https://rr1.googlevideo.com/videoplayback?id=$videoId&itag=251&vis=$visitor&n=$n")
        return JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put("streamingData", JSONObject().put("adaptiveFormats", JSONArray().put(format)))
            .toString()
    }

    @Before
    fun setUp() {
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
        FreshSessionNetwork.connectionFactoryForTesting = { url, _ ->
            val text = url.toString()
            when {
                text.contains("googlevideo.com") -> Media(url)
                text.contains("/youtubei/v1/player") -> {
                    lateinit var conn: Api
                    conn = Api(url) {
                        playerBody(currentVideo, conn.getRequestProperty("X-Goog-Visitor-Id").orEmpty())
                    }
                    conn
                }
                text.contains("visitor_id") -> Api(url) {
                    if (visitorEndpointDown) {
                        "{}"
                    } else {
                        """{"responseContext":{"visitorData":"vis${visitorCount.incrementAndGet()}"}}"""
                    }
                }
                text.contains("sw.js_data") -> Api(url) {
                    """[["Cg${"s".repeat(100)}${visitorCount.incrementAndGet()}"]]"""
                }
                else -> Api(url) { "{}" }
            }
        }
    }

    @After
    fun tearDown() {
        FreshSessionNetwork.connectionFactoryForTesting = null
        AudioStreamBalancer.clearCooldowns()
        ExternalDiscoveryApi.clearVisitorDataCacheForTesting()
    }

    @Volatile
    private var currentVideo = ""

    private fun resolve(videoId: String): ResolvedAudioStream = runBlocking {
        currentVideo = videoId
        ExternalDiscoveryApi.resolveYouTubeAudioStreamOutcome(videoId).stream!!
    }

    @Test
    fun urlCutAfterOneMinuteIsMintedAgainWithAFreshVisitor() {
        flagged = { it == "vis1" }
        val stream = resolve("lateProbeFresh1")
        assertEquals("the resolved URL must come from the fresh visitor", "vis2", param(stream.streamUrl, "vis"))
        assertTrue("the resolved URL must serve the late range", serves(stream.streamUrl, size - 1024L))

        val before = playerVisitors.size
        resolve("lateProbeFresh2")
        assertEquals("the next song must use the fresh visitor", "vis2", playerVisitors.getOrNull(before))
    }

    @Test
    fun visitorStillCutAfterThreeFreshVisitorsIsNeitherSavedNorCached() {
        flagged = { true }
        val stream = resolve("lateProbeCut1")
        assertEquals("the first mint plus three fresh visitors", 4, playerVisitors.size)
        assertEquals("vis4", param(stream.streamUrl, "vis"))

        resolve("lateProbeCut1")
        assertTrue("the cut song must not be cached", playerVisitors.size > 4)
        assertTrue(
            "a cut visitor must not be reused",
            playerVisitors.drop(4).none { it in setOf("vis1", "vis2", "vis3", "vis4") },
        )
    }

    @Test
    fun cutVisitorFromTheSwFallbackIsNotUsedForTheNextSong() {
        visitorEndpointDown = true
        flagged = { true }
        resolve("lateProbeSw1")
        val cut = playerVisitors.toSet()
        assertTrue("the fallback must supply visitors", cut.all { it.startsWith("Cg") })

        val before = playerVisitors.size
        resolve("lateProbeSw2")
        val next = playerVisitors.getOrNull(before)
        assertTrue("the next song must not use a cut visitor, got $next", next != null && next !in cut)
    }

    @Test
    fun reresolvedUrlCutAfterOneMinuteIsMintedAgainWithAFreshVisitor() {
        val stream = resolve("lateProbeRefresh1")
        assertEquals("vis1", param(stream.streamUrl, "vis"))
        // The visitor gets flagged after the first resolve; its next reply is cut too.
        flagged = { it == "vis1" }

        val fresh = runBlocking { ExternalDiscoveryApi.refreshYouTubeAudioUrl(stream.streamUrl) }
        assertNotNull(fresh)
        assertTrue("the replacement URL must serve the late range", serves(fresh!!, size - 1024L))
        assertEquals("vis2", param(fresh, "vis"))
    }
}
