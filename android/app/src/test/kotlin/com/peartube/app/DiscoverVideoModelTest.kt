package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DiscoverVideoModelTest {

    @Test
    fun parsesFullDiscoverWatchResultWithQualitiesChaptersSubtitlesAndRelated() {
        val json = JSONObject()
            .put("id", "youtube:dQw4w9WgXcQ")
            .put("source", "YouTube")
            .put("title", "How Virtual WebM Muxing Works")
            .put("description", "0:00 Intro\n1:45 Virtual Muxer\n5:30 Benchmarks")
            .put("duration", 482)
            .put("uploadDate", "2026-03-14")
            .put("viewCount", 1254000L)
            .put("isLive", false)
            .put("thumbnail", "/v1/discover/thumb/0123456789abcdef0123")
            .put("webpageUrl", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
            .put("acquireId", "clip:abcdef0123456789")
            .put("inLibrary", false)
            .put(
                "creator",
                JSONObject()
                    .put("id", "youtube:UC123456")
                    .put("source", "youtube")
                    .put("name", "Systems Explained")
                    .put("handle", "@systemsexplained")
                    .put("url", "https://www.youtube.com/channel/UC123456")
                    .put("channelId", "UC123456")
                    .put("avatar", "/v1/discover/thumb/aaaaaaaaaaaaaaaaaaaa")
                    .put("subscriberText", "1.2M subscribers")
                    .put("followed", true),
            )
            .put("selectedQuality", "1080p")
            .put("streamUrl", "/v1/discover/stream/0123456789abcdef0123456789abcdef0123456789abcdef")
            .put(
                "qualities",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "2160p")
                            .put("label", "2160p60 (4K)")
                            .put("height", 2160)
                            .put("codec", "vp9+opus")
                            .put("streamUrl", "/v1/discover/stream/111111111111111111111111111111111111111111111111"),
                    )
                    .put(
                        JSONObject()
                            .put("id", "1080p")
                            .put("label", "1080p")
                            .put("height", 1080)
                            .put("codec", "vp9+opus")
                            .put("streamUrl", "/v1/discover/stream/0123456789abcdef0123456789abcdef0123456789abcdef"),
                    )
                    .put(
                        JSONObject()
                            .put("id", "audio")
                            .put("label", "Audio only")
                            .put("height", 0)
                            .put("codec", "opus")
                            .put("streamUrl", "/v1/discover/stream/222222222222222222222222222222222222222222222222"),
                    ),
            )
            .put(
                "chapters",
                JSONArray()
                    .put(JSONObject().put("title", "Intro").put("startSec", 0).put("endSec", 105))
                    .put(JSONObject().put("title", "Virtual Muxer").put("startSec", 105).put("endSec", 330))
                    .put(JSONObject().put("title", "Benchmarks").put("startSec", 330).put("endSec", JSONObject.NULL)),
            )
            .put(
                "subtitles",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("lang", "en")
                            .put("name", "English")
                            .put("auto", false)
                            .put("url", "/v1/discover/sub/333333333333333333333333333333333333333333333333"),
                    )
                    .put(
                        JSONObject()
                            .put("lang", "es")
                            .put("name", "Spanish (auto)")
                            .put("auto", true)
                            .put("url", "/v1/discover/sub/444444444444444444444444444444444444444444444444"),
                    ),
            )
            .put(
                "related",
                JSONArray().put(
                    JSONObject()
                        .put("id", "youtube:nextVid99")
                        .put("source", "youtube")
                        .put("kind", "video")
                        .put("title", "Deep Dive into Range Requests")
                        .put("creatorName", "Systems Explained")
                        .put("creatorUrl", "https://www.youtube.com/channel/UC123456")
                        .put("url", "https://www.youtube.com/watch?v=nextVid99")
                        .put("thumbnail", "/v1/discover/thumb/bbbbbbbbbbbbbbbbbbbb")
                        .put("duration", 615)
                        .put("inLibrary", true),
                ),
            )

        val result = DiscoverWatchResult.from(json)
        assertEquals("youtube:dQw4w9WgXcQ", result.id)
        assertEquals("youtube", result.source)
        assertEquals("How Virtual WebM Muxing Works", result.title)
        assertEquals(482L, result.duration)
        assertEquals("2026-03-14", result.uploadDate)
        assertEquals(1254000L, result.viewCount)
        assertFalse(result.isLive)
        assertEquals("/v1/discover/thumb/0123456789abcdef0123", result.thumbnail)
        assertEquals("https://www.youtube.com/watch?v=dQw4w9WgXcQ", result.webpageUrl)
        assertEquals("clip:abcdef0123456789", result.acquireId)
        assertFalse(result.inLibrary)

        assertEquals("youtube:UC123456", result.creator.id)
        assertEquals("Systems Explained", result.creator.displayName)
        assertEquals("@systemsexplained", result.creator.handle)
        assertEquals("1.2M subscribers", result.creator.subscriberText)
        assertTrue(result.creator.followed)

        assertEquals("1080p", result.selectedQuality)
        assertEquals("/v1/discover/stream/0123456789abcdef0123456789abcdef0123456789abcdef", result.streamUrl)
        assertEquals(3, result.qualities.size)
        assertEquals("2160p60 (4K)", result.qualities[0].displayLabel)
        assertEquals(2160, result.qualities[0].height)
        assertEquals("Audio only", result.qualities[2].displayLabel)
        assertEquals(0, result.qualities[2].height)

        assertEquals(3, result.chapters.size)
        assertEquals(0L, result.chapters[0].startSec)
        assertEquals(105L, result.chapters[0].endSec)
        assertEquals(330L, result.chapters[2].startSec)
        assertNull(result.chapters[2].endSec)

        assertEquals(2, result.subtitles.size)
        assertEquals("en", result.subtitles[0].lang)
        assertFalse(result.subtitles[0].auto)
        assertTrue(result.subtitles[1].auto)

        assertEquals(1, result.related.size)
        assertEquals("Deep Dive into Range Requests", result.related[0].title)
        assertTrue(result.related[0].inLibrary)
    }

    @Test
    fun parsesSparseDiscoverWatchResultWithNullsSafely() {
        val sparse = JSONObject()
            .put("id", "odysee:abc123")
            .put("source", "Odysee")
            .put("title", "Open Hardware Documentary")
            .put("description", JSONObject.NULL)
            .put("duration", JSONObject.NULL)
            .put("viewCount", JSONObject.NULL)
            .put("isLive", true)
            .put("thumbnail", JSONObject.NULL)
            .put("webpageUrl", "https://odysee.com/@openhw:1/doc:2")
            .put("streamUrl", "/v1/discover/stream/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")

        val result = DiscoverWatchResult.from(sparse)
        assertEquals("odysee:abc123", result.id)
        assertEquals("odysee", result.source)
        assertEquals("", result.description)
        assertNull(result.duration)
        assertNull(result.viewCount)
        assertTrue(result.isLive)
        assertEquals("", result.thumbnail)
        assertEquals("", result.creator.displayName)
        assertTrue(result.qualities.isEmpty())
        assertTrue(result.chapters.isEmpty())
        assertTrue(result.subtitles.isEmpty())
        assertTrue(result.related.isEmpty())
    }

    @Test
    fun parsesDiscoverChannelResultWithBannerItemsAndErrors() {
        val json = JSONObject()
            .put(
                "creator",
                JSONObject()
                    .put("id", "peertube:tilvids.com:techchannel")
                    .put("source", "PeerTube")
                    .put("handle", "@techchannel@tilvids.com")
                    .put("name", "Tech Channel")
                    .put("url", "https://tilvids.com/c/techchannel")
                    .put("channelId", "techchannel")
                    .put("avatar", "/v1/discover/thumb/11111111111111111111")
                    .put("banner", "/v1/discover/thumb/22222222222222222222")
                    .put("description", "Independent open-source video essays.")
                    .put("subscriberText", "42K followers")
                    .put("followed", false),
            )
            .put(
                "items",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "peertube:tilvids.com:v1")
                            .put("source", "peertube")
                            .put("kind", "video")
                            .put("title", "Building Federated Video")
                            .put("creatorId", "peertube:tilvids.com:techchannel")
                            .put("creatorName", "Tech Channel")
                            .put("creatorUrl", "https://tilvids.com/c/techchannel")
                            .put("url", "https://tilvids.com/w/abc123def456")
                            .put("thumbnail", "/v1/discover/thumb/33333333333333333333")
                            .put("duration", 910)
                            .put("publishedAt", 1763640000000L)
                            .put("inLibrary", false),
                    ),
            )
            .put(
                "errors",
                JSONArray().put(
                    JSONObject()
                        .put("creatorId", "peertube:tilvids.com:techchannel")
                        .put("source", "peertube")
                        .put("name", "Tech Channel")
                        .put("message", "Partial feed timeout"),
                ),
            )

        val channel = DiscoverChannelResult.from(json)
        assertEquals("peertube:tilvids.com:techchannel", channel.creator.id)
        assertEquals("peertube", channel.creator.source)
        assertEquals("Tech Channel", channel.creator.displayName)
        assertEquals("@techchannel@tilvids.com", channel.creator.handle)
        assertEquals("/v1/discover/thumb/11111111111111111111", channel.creator.avatar)
        assertEquals("/v1/discover/thumb/22222222222222222222", channel.creator.banner)
        assertEquals("Independent open-source video essays.", channel.creator.description)
        assertEquals("42K followers", channel.creator.subscriberText)
        assertFalse(channel.creator.followed)

        assertEquals(1, channel.items.size)
        assertEquals("Building Federated Video", channel.items[0].title)
        assertEquals("peertube", channel.items[0].source)
        assertEquals(910L, channel.items[0].durationSec)

        assertEquals(1, channel.errors.size)
        assertEquals("Partial feed timeout", channel.errors[0].message)
    }

    @Test
    fun parsesDiscoverBrowseWithOdyseeAndPeerTubeSources() {
        val json = JSONObject()
            .put("query", "linux kernel")
            .put("sources", JSONArray(listOf("youtube", "soundcloud", "rumble", "odysee", "peertube")))
            .put("creators", JSONArray())
            .put(
                "items",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "odysee:kern1")
                            .put("source", "odysee")
                            .put("title", "Linux Kernel Internals")
                            .put("creatorName", "Kernel Talk")
                            .put("url", "https://odysee.com/@kerneltalk:1/internals:2")
                            .put("duration", 1200),
                    )
                    .put(
                        JSONObject()
                            .put("id", "peertube:pt1")
                            .put("source", "peertube")
                            .put("title", "eBPF Tracing Guide")
                            .put("creatorName", "FOSS Lab")
                            .put("url", "https://peertube.tv/w/ebpf123456")
                            .put("duration", 780),
                    ),
            )
            .put("errors", JSONArray())

        val browse = DiscoverBrowseResult.from(json)
        assertEquals("linux kernel", browse.query)
        assertEquals(listOf("youtube", "soundcloud", "rumble", "odysee", "peertube"), browse.sources)
        assertEquals(2, browse.items.size)
        assertEquals("odysee", browse.items[0].source)
        assertEquals("peertube", browse.items[1].source)
    }

    @Test
    fun parsesDiscoverCreatorSubscriberTextAndHandle() {
        val yt = DiscoverCreator.from(
            JSONObject()
                .put("id", "youtube:UC_x5XG1OV2P6uZZ5FSM9Ttw")
                .put("source", "youtube")
                .put("name", "Veritasium")
                .put("handle", "@veritasium")
                .put("url", "https://www.youtube.com/@veritasium")
                .put("subscriberText", "16.4M subscribers")
                .put("followed", false),
        )
        assertEquals("@veritasium", yt.handle)
        assertEquals("16.4M subscribers", yt.subscriberText)

        val fallback = DiscoverCreator.from(
            JSONObject()
                .put("id", "odysee:123")
                .put("source", "odysee")
                .put("name", "Tech Lore")
                .put("subscribers", "140K followers"),
        )
        assertEquals("140K followers", fallback.subscriberText)
    }
}
