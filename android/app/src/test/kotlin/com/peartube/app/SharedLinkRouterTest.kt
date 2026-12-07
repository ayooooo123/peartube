package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SharedLinkRouterTest {
    @Test
    fun routesYouTubeMusicLinksToAudioPlayback() {
        val res = classifyDirectPlayableLink("https://music.youtube.com/watch?v=dQw4w9WgXcQ&feature=share")
        assertEquals(
            DirectPlayableLink.YouTubeMusic(
                videoId = "dQw4w9WgXcQ",
                canonicalUrl = "https://music.youtube.com/watch?v=dQw4w9WgXcQ",
            ),
            res,
        )
    }

    @Test
    fun routesYouTubeWatchShortsLiveAndShortLinksWithTimestamps() {
        assertEquals(
            DirectPlayableLink.DiscoverVideo(
                url = "https://www.youtube.com/watch?v=dJjaNyA0foM",
                source = "youtube",
                startPositionMs = 3_723_000L,
            ),
            classifyDirectPlayableLink("https://youtu.be/dJjaNyA0foM?t=1h2m3s"),
        )
        assertEquals(
            DirectPlayableLink.DiscoverVideo(
                url = "https://www.youtube.com/watch?v=ZvqYNSnsIDY",
                source = "youtube",
                startPositionMs = 95_000L,
            ),
            classifyDirectPlayableLink("https://m.youtube.com/watch?v=ZvqYNSnsIDY&t=95"),
        )
        assertEquals(
            DirectPlayableLink.DiscoverVideo(
                url = "https://www.youtube.com/watch?v=abc123DEF45",
                source = "youtube",
                startPositionMs = 0L,
            ),
            classifyDirectPlayableLink("https://www.youtube.com/shorts/abc123DEF45"),
        )
        assertEquals(
            DirectPlayableLink.DiscoverChannel(
                url = "https://www.youtube.com/@mkbhd",
                source = "youtube",
            ),
            classifyDirectPlayableLink("https://www.youtube.com/@mkbhd"),
        )
    }

    @Test
    fun routesRumbleVideosAndChannels() {
        assertEquals(
            DirectPlayableLink.DiscoverVideo(
                url = "https://rumble.com/v5abc12-some-title.html",
                source = "rumble",
                startPositionMs = 0L,
            ),
            classifyDirectPlayableLink("https://rumble.com/v5abc12-some-title.html"),
        )
        assertEquals(
            DirectPlayableLink.DiscoverChannel(
                url = "https://rumble.com/c/ColionNoir",
                source = "rumble",
            ),
            classifyDirectPlayableLink("https://rumble.com/c/ColionNoir"),
        )
    }

    @Test
    fun ignoresGenericNonMediaLinks() {
        assertNull(classifyDirectPlayableLink("https://example.com/article"))
        assertNull(classifyDirectPlayableLink("peartube://add?url=https://youtu.be/dQw4w9WgXcQ"))
    }

    @Test
    fun copyableSourceLinkPrefersPublicUrlOverLoopback() {
        val localEntry = Entry(
            key = "k1",
            id = "id1",
            title = "Video",
            size = 0L,
            sha256 = "",
            local = false,
            streamUrl = "http://127.0.0.1:4242/v1/discover/stream/abc",
            sourceKind = "external",
        )
        assertNull(copyableVideoSourceLink(localEntry, null))
        val ext = ActiveExternalPlayback(
            token = "",
            id = "id1",
            title = "Video",
            discoverUrl = "https://www.youtube.com/watch?v=dJjaNyA0foM",
            discoverSource = "youtube",
        )
        assertEquals(
            "https://www.youtube.com/watch?v=dJjaNyA0foM",
            copyableVideoSourceLink(localEntry, ext),
        )
    }
}
