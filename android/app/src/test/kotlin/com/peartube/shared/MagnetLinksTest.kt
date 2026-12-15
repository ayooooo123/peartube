package com.peartube.shared

import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalPlayResult
import com.peartube.app.copyableVideoSourceLink
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.lang.reflect.Method

/**
 * The copied magnet link must match the engine's `buildMagnet` (src/external/release-parser.js)
 * byte for byte. The expected strings below are that function's output for the same inputs.
 * Reflection keeps the test compiling on a tree without the builder, so it fails by assertion there.
 */
class MagnetLinksTest {
    private val builder: Method by lazy {
        val cls = runCatching { Class.forName("com.peartube.shared.MagnetLinksKt") }.getOrNull()
        assertNotNull("buildMagnetLink is missing", cls)
        cls!!.getMethod("buildMagnetLink", String::class.java, String::class.java, List::class.java)
    }

    private fun build(hash: String, title: String = "", trackers: List<String> = emptyList()): String? =
        builder.invoke(null, hash, title, trackers) as String?

    private fun magnetOf(candidate: ExternalCandidate): String? {
        val getter = ExternalCandidate::class.java.methods.firstOrNull { it.name == "getMagnetLink" }
        assertNotNull("ExternalCandidate.magnetLink is missing", getter)
        return getter!!.invoke(candidate) as String?
    }

    @Test
    fun matchesEngineEncodingForTitleAndTrackers() {
        assertEquals(
            "magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01" +
                "&dn=The%20Matrix%20(1999)%20%5B1080p%5D%2050%25%20%C3%9Cn%C3%AFcode%20%26%20co!~*()'" +
                "&tr=udp%3A%2F%2Ftracker.example.org%3A1337%2Fannounce" +
                "&tr=https%3A%2F%2Ft.example.net%2Fannounce",
            build(
                "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
                "The Matrix (1999) [1080p] 50% Ünïcode & co!~*()'",
                listOf(
                    "tracker:udp://tracker.example.org:1337/announce",
                    "udp://tracker.example.org:1337/announce",
                    "https://t.example.net/announce",
                    " ",
                ),
            ),
        )
    }

    @Test
    fun acceptsBase32AndBtihTextAndRejectsBadHashes() {
        assertEquals(
            "magnet:?xt=urn:btih:6162636465666768696a6b6c6d6e6f7071727374",
            build("MFRGGZDFMZTWQ2LKNNWG23TPOBYXE43U"),
        )
        assertEquals(
            "magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01",
            build("magnet:?xt=urn:btih:abcdef0123456789abcdef0123456789abcdef01&dn=x"),
        )
        assertNull(build("nothex", "t"))
        assertNull(build(""))
        assertNull(build("abcdef0123456789abcdef0123456789abcdef0"))
    }

    @Test
    fun candidateExposesMagnetOnlyWhenItHasAnInfoHash() {
        val torrent = ExternalCandidate.from(
            JSONObject()
                .put("id", "magnet:abc")
                .put("kind", "magnet")
                .put("title", "Big Buck Bunny 1080p")
                .put("filename", "bbb.mkv")
                .put("infoHash", "DD8255ECDC7CA55FB0BBF81323D87062DB1F6D1C")
                .put("trackers", JSONArray().put("udp://tracker.example.org:1337/announce")),
        )
        assertEquals(
            "magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big%20Buck%20Bunny%201080p" +
                "&tr=udp%3A%2F%2Ftracker.example.org%3A1337%2Fannounce",
            magnetOf(torrent),
        )
        val direct = ExternalCandidate.from(
            JSONObject().put("id", "direct:x").put("kind", "direct").put("title", "Web file"),
        )
        assertNull(magnetOf(direct))
    }

    @Test
    fun playbackEntryCopiesTheMagnetInsteadOfTheLoopbackStream() {
        val result = ExternalPlayResult.from(sintelReply(), "http://127.0.0.1:1")
        val cls = runCatching { Class.forName("com.peartube.app.ExternalStreamingApiKt") }.getOrNull()
        val build = cls?.methods?.firstOrNull { it.name == "externalPlaybackEntry" }
        assertNotNull("externalPlaybackEntry is missing", build)
        val entry = build!!.invoke(
            null, result, "http://127.0.0.1:1/v1/external/stream/tok", "ext-stream:tok", "ext:tok",
            "Sintel", "Sintel", null, null, null,
        ) as Entry
        assertEquals("external", entry.sourceKind)
        assertEquals(
            "magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Sintel",
            copyableVideoSourceLink(entry, null),
        )
    }

    private fun sintelReply(): JSONObject = JSONObject()
        .put("mode", "external")
        .put("kind", "stream")
        .put("token", "tok")
        .put("streamUrl", "/v1/external/stream/tok")
        .put(
            "candidate",
            JSONObject()
                .put("id", "magnet:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c")
                .put("title", "Sintel")
                .put("kind", "magnet")
                .put("infoHash", "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c")
                .put("trackers", JSONArray()),
        )

    @Test
    fun playReplyCandidateCarriesTheMagnetIntoPlayback() {
        val result = ExternalPlayResult.from(sintelReply(), "http://127.0.0.1:1")
        assertEquals(
            "magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Sintel",
            magnetOf(result.candidate!!),
        )
    }
}
