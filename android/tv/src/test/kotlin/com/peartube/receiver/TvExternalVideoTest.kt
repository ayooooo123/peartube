package com.peartube.receiver

import com.peartube.app.DiscoverChannelProfile
import com.peartube.app.DiscoverChannelResult
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverWatchCreator
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.VideoQualityOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvExternalVideoTest {
    @Test
    fun externalVideoAndCreatorChannelRoutesPushAndPopCleanly() {
        var nav = TvStateLogic.selectTab(TvNavState(), TvTab.Discover)
        val videoRoute = TvRoute.ExternalVideo(
            url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            source = "youtube",
            fallbackTitle = "Sample Video",
        )
        nav = TvStateLogic.pushRoute(nav, videoRoute)
        assertEquals(videoRoute, nav.currentRoute)

        val channelRoute = TvRoute.CreatorChannel(
            url = "https://www.youtube.com/@sample",
            source = "youtube",
            fallbackName = "Sample Creator",
            creatorId = "yt:sample",
        )
        nav = TvStateLogic.pushRoute(nav, channelRoute)
        assertEquals(channelRoute, nav.currentRoute)
        assertEquals(3, nav.backStack.size)

        // Back pops channel -> video -> Main
        val back1 = TvStateLogic.navigateBack(nav)
        assertEquals(videoRoute, back1?.currentRoute)
        val back2 = TvStateLogic.navigateBack(back1 ?: nav)
        assertEquals(TvRoute.Main, back2?.currentRoute)
        assertEquals(TvTab.Discover, back2?.activeTab)
    }

    @Test
    fun loopbackStreamUrlAndQualityPickerResolveExpectedStreams() {
        assertEquals(
            "http://127.0.0.1:8174/v1/discover/stream/abc",
            TvStateLogic.resolveLoopbackStreamUrl("http://127.0.0.1:8174/", "/v1/discover/stream/abc"),
        )
        assertEquals(
            "http://127.0.0.1:8174/v1/discover/stream/abc",
            TvStateLogic.resolveLoopbackStreamUrl("http://127.0.0.1:8174", "v1/discover/stream/abc"),
        )
        assertEquals(
            "http://127.0.0.1:9000/raw",
            TvStateLogic.resolveLoopbackStreamUrl("http://127.0.0.1:8174", "http://127.0.0.1:9000/raw"),
        )
        assertEquals("", TvStateLogic.resolveLoopbackStreamUrl("", "/v1/discover/stream/abc"))

        val watch = DiscoverWatchResult(
            id = "youtube:abc123",
            source = "youtube",
            title = "Demo",
            selectedQuality = "1080p",
            qualities = listOf(
                VideoQualityOption(id = "2160p", label = "2160p (4K)", height = 2160, streamUrl = "/v1/discover/stream/4k"),
                VideoQualityOption(id = "1080p", label = "1080p", height = 1080, streamUrl = "/v1/discover/stream/1080"),
                VideoQualityOption(id = "720p", label = "720p", height = 720, streamUrl = ""),
                VideoQualityOption(id = "audio", label = "Audio only", height = 0, streamUrl = "/v1/discover/stream/audio"),
            ),
        )
        assertEquals("2160p", TvStateLogic.pickVideoQualityOption(watch, "2160p")?.id)
        assertEquals("audio", TvStateLogic.pickVideoQualityOption(watch, "AUDIO")?.id)
        // Missing/unusable requested quality falls back to selectedQuality
        assertEquals("1080p", TvStateLogic.pickVideoQualityOption(watch, "720p")?.id)
        assertEquals("1080p", TvStateLogic.pickVideoQualityOption(watch, null)?.id)
        assertNull(TvStateLogic.pickVideoQualityOption(watch.copy(qualities = emptyList()), "1080p"))
    }

    @Test
    fun acquireIdNormalizationAndCreatorFollowSyncMatchProtocolRules() {
        val ytUrl = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        val videoId = TvStateLogic.normalizeDiscoverAcquireId(
            rawId = "",
            title = "Demo Video",
            creatorName = "Demo Creator",
            url = ytUrl,
            audioOnly = false,
        )
        assertTrue(videoId.startsWith("clip:"))
        assertEquals(25, videoId.length)

        val audioId = TvStateLogic.normalizeDiscoverAcquireId(
            rawId = "",
            title = "Demo Video",
            creatorName = "Demo Creator",
            url = ytUrl,
            audioOnly = true,
        )
        assertTrue(audioId.startsWith("yt:"))
        assertTrue(audioId.endsWith(":s01e01"))

        val followedList = listOf(
            DiscoverCreator(
                id = "yt:creator1",
                source = "youtube",
                name = "Tech Channel",
                url = "https://www.youtube.com/@techchannel",
                followed = true,
            ),
        )
        val watch = DiscoverWatchResult(
            id = "youtube:v1",
            source = "youtube",
            title = "Video 1",
            creator = DiscoverWatchCreator(
                id = "yt:creator1",
                source = "youtube",
                name = "Tech Channel",
                url = "https://www.youtube.com/@techchannel",
                followed = false,
            ),
        )
        val syncedWatch = TvStateLogic.syncWatchFollowState(watch, followedList)
        assertTrue(syncedWatch?.creator?.followed == true)
        val unsyncedWatch = TvStateLogic.syncWatchFollowState(syncedWatch, emptyList())
        assertFalse(unsyncedWatch?.creator?.followed == true)

        val channel = DiscoverChannelResult(
            creator = DiscoverChannelProfile(
                id = "",
                source = "youtube",
                name = "Tech Channel",
                url = "https://www.youtube.com/@techchannel",
                followed = false,
            ),
        )
        val syncedChannel = TvStateLogic.syncChannelFollowState(channel, followedList)
        assertTrue(syncedChannel?.creator?.followed == true)
        assertEquals(
            "yt:creator1",
            TvStateLogic.findFollowedCreator(followedList, "", "https://www.youtube.com/@techchannel", "youtube", "Tech Channel")?.id,
        )
    }
}
