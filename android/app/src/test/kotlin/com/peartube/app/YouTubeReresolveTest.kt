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

    /** Status googlevideo answers for [url] on its [hit]-th request; 302 redirects rr1 to rr2. */
    @Volatile
    private var respond: (url: String, hit: Int) -> Int = { url, hit -> if (serves(url, hit)) 206 else 403 }

    /** Runs before googlevideo answers, on the requesting thread. */
    @Volatile
    private var beforeAnswer: (url: String, hit: Int) -> Unit = { _, _ -> }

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
            beforeAnswer(url.toString(), hit)
            respond(url.toString(), hit)
        }
        private fun span() = LocalStreamProxy.parseRangeHeader(getRequestProperty("Range"), size.toLong())!!
        override fun getResponseCode() = status
        override fun getHeaderField(name: String) = if (status == 302 && name.equals("location", true)) {
            url.toString().replace("://rr1.", "://rr2.")
        } else if (status != 206) null else when (name.lowercase()) {
            "content-range" -> span().let { (s, e) -> "bytes $s-$e/${totalFor(url.toString())}" }
            "content-length" -> span().let { (s, e) -> (e - s + 1).toString() }
            "content-type" -> "audio/webm"
            else -> null
        }
        override fun getInputStream(): InputStream = span().let { (s, e) -> payload.inputStream(s.toInt(), (e - s + 1).toInt()) }
    }

    /** Serve the track as a progressive (video+audio) format only, as some videos do. */
    @Volatile
    private var progressive = false

    /** Content length the player response lists for the format; null leaves it out. */
    @Volatile
    private var listedLength: Int? = size

    /** Total googlevideo reports in `Content-Range` for [url]. */
    @Volatile
    private var totalFor: (url: String) -> Int = { size }

    /** Formats of the [n]-th player response (0 = first resolve), replacing the single default. */
    @Volatile
    private var formats: ((n: Int, videoId: String) -> JSONArray)? = null

    private fun track(videoId: String, n: Int, lang: String, bitrate: Int, length: Int) = JSONObject()
        .put("itag", 251)
        .put("mimeType", "audio/webm; codecs=\"opus\"")
        .put("bitrate", bitrate)
        .put("approxDurationMs", "4000")
        .put("contentLength", length.toString())
        .put("audioTrack", JSONObject().put("id", "$lang.4").put("audioIsDefault", lang == "en"))
        .put("xtags", "lang=$lang")
        .put("url", "https://rr1.googlevideo.com/videoplayback?id=$videoId&itag=251&lang=$lang&n=$n")

    private fun playerBody(videoId: String): String {
        val n = playerClients.size
        formats?.let { custom ->
            return JSONObject()
                .put("playabilityStatus", JSONObject().put("status", "OK"))
                .put("streamingData", JSONObject().put("adaptiveFormats", custom(n, videoId)))
                .toString()
        }
        val itag = if (progressive) 18 else 251
        val format = JSONObject()
            .put("itag", itag)
            .put("mimeType", if (progressive) "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"" else "audio/webm; codecs=\"opus\"")
            .put("bitrate", 150_000)
            .put("approxDurationMs", "4000")
            .put("url", "https://rr1.googlevideo.com/videoplayback?id=$videoId&itag=$itag&n=$n")
        listedLength?.let { format.put("contentLength", it.toString()) }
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
        assertEquals(
            "one re-resolve, then three fresh visitors because the re-mint's probe is refused too; a second re-resolve would add more",
            5,
            playerClients.size,
        )
    }

    @Test
    fun concurrentRefusalsShareOneFailedReresolve() {
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        // The re-resolved URL serves another total, so the re-resolve fails.
        totalFor = { url -> if (url.endsWith("n=0")) size else size + 1 }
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

    @Test
    fun reresolveKeepsTheAudioTrackTheFirstResolveChose() {
        // Two language tracks share itag 251. The first resolve picks English (higher bitrate);
        // the refresh lists German first, with another length.
        formats = { n, id ->
            val en = track(id, n, "en", bitrate = 160_000, length = size)
            val de = track(id, n, "de", bitrate = 140_000, length = size + 5)
            if (n == 0) JSONArray().put(en).put(de) else JSONArray().put(de).put(en)
        }
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        val proxy = play("reresolveTrack1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        val (code, body) = get(proxy, "bytes=40000-")
        assertEquals("the English track must be found again", 206, code)
        assertArrayEquals(payload.copyOfRange(40000, size), body)
        assertEquals(emptyList<String>(), mediaHits.keys.filter { it.contains("lang=de") })
    }

    @Test
    fun progressiveTrackWithoutListedLengthIsReresolvedByItsOwn206() {
        progressive = true
        listedLength = null
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        val proxy = play("reresolveUnlisted1")
        // The proxy learns the length from this 206; the player response never listed it.
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        val (code, body) = get(proxy, "bytes=40000-")
        assertEquals("an unlisted length must not block the refresh", 206, code)
        assertArrayEquals(payload.copyOfRange(40000, size), body)
    }

    @Test
    fun freshUrlServingAnotherTotalGetsTheRefusalStatus() {
        progressive = true
        serves = { url, hit -> !url.endsWith("n=0") || hit == 1 }
        // The listing matches, but the fresh URL's own 206 reports another total.
        totalFor = { url -> if (url.endsWith("n=0")) size else size + 7 }
        val proxy = play("reresolveOtherTotal1")
        assertEquals(206, get(proxy, "bytes=0-1023").first)

        assertEquals("other bytes must not be served", 403, get(proxy, "bytes=40000-").first)
        assertEquals("the refresh was tried once", 2, playerClients.size)
    }

    @Test
    fun redirectFromARequestOlderThanTheReresolveIsDropped() {
        // The first URL redirects to rr2 once, then refuses; rr2 serves once, then refuses.
        respond = { url, hit ->
            when {
                url.startsWith("https://rr1.") && url.endsWith("n=0") -> if (hit == 1) 302 else 403
                url.startsWith("https://rr2.") -> if (hit == 1) 206 else 403
                else -> 206
            }
        }
        val olderWaiting = java.util.concurrent.CountDownLatch(1)
        val reresolved = java.util.concurrent.CountDownLatch(1)
        beforeAnswer = { url, _ ->
            if (url.startsWith("https://rr2.")) {
                olderWaiting.countDown()
                reresolved.await(10, java.util.concurrent.TimeUnit.SECONDS)
            }
        }
        val proxy = play("reresolveRedirect1")
        // The older request follows the redirect and waits there for the rr2 answer.
        val older = Thread { get(proxy, "bytes=10000-") }
        older.start()
        olderWaiting.await(10, java.util.concurrent.TimeUnit.SECONDS)
        // Meanwhile the first URL is refused and re-resolved.
        assertEquals(206, get(proxy, "bytes=40000-").first)
        reresolved.countDown()
        older.join(10_000)

        val (code, body) = get(proxy, "bytes=20000-")
        assertEquals(206, code)
        assertArrayEquals(payload.copyOfRange(20000, size), body)
        assertEquals("the stale redirect must not be used again", 1, mediaHits.getValue(mediaHits.keys.single { it.startsWith("https://rr2.") }).get())
        assertEquals("no second re-resolve", 2, playerClients.size)
    }
}
