package com.peartube.app

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

/** A signed googlevideo URL refused mid-song is re-resolved once with the client that signed it. */
class YouTubeReresolveTest {
    private val size = 64 * 1024
    private val payload = ByteArray(size) { (it % 239).toByte() }

    /** X-YouTube-Client-Name of every player request. */
    private val playerClients = CopyOnWriteArrayList<String>()
    private val mediaHits = ConcurrentHashMap<String, AtomicInteger>()

    /** Whether googlevideo serves [url] on its [hit]-th request (1-based). */
    @Volatile
    private var serves: (url: String, hit: Int) -> Boolean = { _, _ -> true }

    private open inner class Stub(url: URL) : HttpURLConnection(url) {
        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy() = false
    }

    private inner class Api(url: URL, private val body: String) : Stub(url) {
        override fun getResponseCode() = 200
        override fun getOutputStream(): ByteArrayOutputStream {
            if (url.path.endsWith("/player")) playerClients.add(getRequestProperty("X-YouTube-Client-Name").orEmpty())
            return ByteArrayOutputStream()
        }
        override fun getInputStream(): InputStream = ByteArrayInputStream(body.toByteArray(Charsets.UTF_8))
    }

    private inner class Media(url: URL) : Stub(url) {
        private val status by lazy {
            val hit = mediaHits.getOrPut(url.toString()) { AtomicInteger() }.incrementAndGet()
            if (serves(url.toString(), hit)) 206 else 403
        }
        private fun span() = LocalStreamProxy.parseRangeHeader(getRequestProperty("Range"), size.toLong())!!
        override fun getResponseCode() = status
        override fun getHeaderField(name: String) = if (status != 206) null else when (name.lowercase()) {
            "content-range" -> span().let { (s, e) -> "bytes $s-$e/$size" }
            "content-length" -> span().let { (s, e) -> (e - s + 1).toString() }
            "content-type" -> "audio/webm"
            else -> null
        }
        override fun getInputStream(): InputStream = span().let { (s, e) -> payload.inputStream(s.toInt(), (e - s + 1).toInt()) }
    }

    /** Serve the track as a progressive (video+audio) format only, as some videos do. */
    @Volatile
    private var progressive = false

    /** Content length the re-resolved format reports. */
    @Volatile
    private var refreshedLength = size

    private fun playerBody(videoId: String): String {
        val n = playerClients.size
        val itag = if (progressive) 18 else 251
        val format = JSONObject()
            .put("itag", itag)
            .put("mimeType", if (progressive) "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"" else "audio/webm; codecs=\"opus\"")
            .put("bitrate", 150_000)
            .put("approxDurationMs", "4000")
            .put("contentLength", (if (n == 0) size else refreshedLength).toString())
            .put("url", "https://rr1.googlevideo.com/videoplayback?id=$videoId&itag=$itag&n=$n")
        return JSONObject()
            .put("playabilityStatus", JSONObject().put("status", "OK"))
            .put(
                "streamingData",
                JSONObject().put(if (progressive) "formats" else "adaptiveFormats", JSONArray().put(format)),
            )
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
                text.contains("/youtubei/v1/player") -> Api(url, playerBody(currentVideo))
                else -> Api(url, """{"responseContext":{"visitorData":"Cgt0ZXN0LXZpc2l0b3I"}}""")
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

    private fun play(videoId: String): String = runBlocking {
        currentVideo = videoId
        val stream = ExternalDiscoveryApi.resolveYouTubeAudioStreamOutcome(videoId).stream!!
        LocalStreamProxy.resolvePlayerUrl(stream.streamUrl, stream.userAgent, stream.contentLength, stream.contentType)
    }

    private fun get(proxyUrl: String, range: String): Pair<Int, ByteArray> {
        val conn = URL(proxyUrl).openConnection() as HttpURLConnection
        conn.setRequestProperty("Range", range)
        val code = conn.responseCode
        val body = if (code == 206) conn.inputStream.use { it.readBytes() } else ByteArray(0)
        conn.disconnect()
        return code to body
    }

    @Test
    fun seekAfterTheSignedUrlIsRefusedGetsItsBytesFromAFreshUrl() {
        // The first URL serves the opening request, then refuses everything after it.
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        val proxy = play("reresolveSeek1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        val (code, body) = get(proxy, "bytes=40000-")
        assertEquals("the seek must not surface the refusal", 206, code)
        assertArrayEquals(payload.copyOfRange(40000, size), body)
        assertEquals("one re-resolve, with the client that signed the URL", listOf("101", "101"), playerClients)
    }

    @Test
    fun secondRefusalAfterTheReresolveReachesThePlayerWithItsStatus() {
        // Only the opening request is served; the re-resolved URL is refused too.
        serves = { url, hit -> url.endsWith("n=0") && hit == 1 }
        val proxy = play("reresolveTwice1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        assertEquals(403, get(proxy, "bytes=40000-").first)
        assertEquals("exactly one re-resolve for the refusal", 2, playerClients.size)
    }

    @Test
    fun concurrentRefusalsShareOneFailedReresolve() {
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        // The re-resolved format has other bytes, so the re-resolve fails.
        refreshedLength = size + 1
        val proxy = play("reresolveShared1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        val codes = CopyOnWriteArrayList<Int>()
        val seeks = (1..4).map { i -> Thread { codes.add(get(proxy, "bytes=${i * 10_000}-").first) } }
        seeks.forEach(Thread::start)
        seeks.forEach { it.join(10_000) }
        codes.add(get(proxy, "bytes=50000-").first)
        assertEquals(List(5) { 403 }, codes)
        assertEquals("one re-resolve for the refused URL, reused by every later refusal", 2, playerClients.size)
    }

    @Test
    fun progressiveOnlyTrackIsReresolvedFromTheSameFormatList() {
        progressive = true
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        val proxy = play("reresolveProgressive1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        val (code, body) = get(proxy, "bytes=40000-")
        assertEquals("the progressive format must be found again", 206, code)
        assertArrayEquals(payload.copyOfRange(40000, size), body)
    }
}
