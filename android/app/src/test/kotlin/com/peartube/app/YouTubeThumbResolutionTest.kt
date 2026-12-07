package com.peartube.app

import com.peartube.shared.RecentWatchEntry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class YouTubeThumbResolutionTest {
    @Test
    fun extractYouTubeVideoIdHandlesStandardShortLiveEmbedAndIdFallback() {
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeThumbVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeThumbVideoId("https://youtu.be/dQw4w9WgXcQ?si=abc"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeThumbVideoId("https://m.youtube.com/shorts/dQw4w9WgXcQ"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeThumbVideoId("https://www.youtube.com/live/dQw4w9WgXcQ"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeThumbVideoId("", "youtube:dQw4w9WgXcQ"),
        )
        assertNull(extractYouTubeThumbVideoId("https://rumble.com/v12345-example.html"))
    }

    @Test
    fun recentWatchCandidatesHealEphemeralYouTubeDiscoverThumbPath() {
        val entry = RecentWatchEntry(
            id = "extvid:https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            kind = "external_video",
            title = "Test Video",
            subtitle = "Channel",
            externalUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            thumbnailUrl = "/v1/discover/thumb/0123456789abcdef0123",
        )

        val candidates = resolveRecentWatchImageCandidates(
            entry = entry,
            apiUrl = "http://peartube.ipc",
            failClosed = false,
        )

        assertEquals(
            listOf(
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
                "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
                "http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123",
            ),
            candidates,
        )
        assertTrue(candidates.all { ExternalImageCache.isAllowedUrl(it) })
    }

    @Test
    fun recentWatchCandidatesRespectFailClosedMode() {
        val entry = RecentWatchEntry(
            id = "extvid:https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            kind = "external_video",
            title = "Test Video",
            subtitle = "Channel",
            externalUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            thumbnailUrl = "/v1/discover/thumb/0123456789abcdef0123",
        )

        val candidates = resolveRecentWatchImageCandidates(
            entry = entry,
            apiUrl = "http://peartube.ipc",
            failClosed = true,
        )

        assertEquals(
            listOf("http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123"),
            candidates,
        )
        assertFalse(candidates.any { it.startsWith("https://") })
    }

    @Test
    fun recentWatchCandidatesResolveNonYouTubeRelativeThumbAgainstApiUrl() {
        val entry = RecentWatchEntry(
            id = "extvid:https://rumble.com/v12345-test.html",
            kind = "external_video",
            title = "Rumble Video",
            subtitle = "Creator",
            externalUrl = "https://rumble.com/v12345-test.html",
            source = "rumble",
            thumbnailUrl = "/v1/discover/thumb/fedcba9876543210abcd",
        )

        val candidates = resolveRecentWatchImageCandidates(
            entry = entry,
            apiUrl = "http://127.0.0.1:8174",
            failClosed = false,
        )

        assertEquals(
            listOf("http://127.0.0.1:8174/v1/discover/thumb/fedcba9876543210abcd"),
            candidates,
        )
        assertTrue(ExternalImageCache.isAllowedUrl(candidates.first()))
    }

    @Test
    fun externalImageCacheUsesShortNegativeTtlForYouTubeAndProxiedThumbs() {
        assertEquals(
            15_000L,
            ExternalImageCache.negativeTtlMsFor("https://yt3.ggpht.com/ytc/avatar=s88"),
        )
        assertEquals(
            15_000L,
            ExternalImageCache.negativeTtlMsFor("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"),
        )
        assertEquals(
            15_000L,
            ExternalImageCache.negativeTtlMsFor("http://peartube.ipc/v1/discover/thumb/0123456789abcdef0123"),
        )
        assertEquals(
            10 * 60_000L,
            ExternalImageCache.negativeTtlMsFor("https://images.metahub.space/poster/medium/tt0133093/img"),
        )
    }
}
