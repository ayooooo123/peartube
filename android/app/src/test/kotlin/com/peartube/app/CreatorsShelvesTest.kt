package com.peartube.app

import com.peartube.shared.mapLoopbackRouteToHrpc
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CreatorsShelvesTest {

    private fun videoItem(
        id: String,
        source: String,
        title: String,
        url: String,
        creatorName: String = "Creator",
        publishedAt: Long = 1_700_000_000_000L,
        audioOnly: Boolean = false,
        itemId: String = "",
    ) = DiscoverItem(
        id = id,
        source = source,
        kind = if (audioOnly) "audio" else "video",
        itemId = itemId,
        title = title,
        creatorId = "$source:${creatorName.lowercase()}",
        creatorName = creatorName,
        creatorUrl = "https://$source.example/${creatorName.lowercase()}",
        url = url,
        thumbnail = "/v1/discover/thumb/0123456789abcdef0123",
        durationSec = 620L,
        publishedAt = publishedAt,
        viewCount = 42_000L,
        audioOnly = audioOnly,
    )

    private fun creator(
        id: String,
        source: String,
        name: String,
        url: String,
        followed: Boolean = false,
    ) = DiscoverCreator(
        id = id,
        source = source,
        name = name,
        url = url,
        avatar = "/v1/discover/thumb/aaaaaaaaaaaaaaaaaaaa",
        followed = followed,
    )

    @Test
    fun hrpcRouteMappingCoversAllCreatorsEndpointsWithoutLocalhostHttp() {
        val creatorsRoute = mapLoopbackRouteToHrpc("GET", "/v1/discover/creators")
        assertNotNull(creatorsRoute)
        assertEquals("discover.creators.list", creatorsRoute!!.first)

        val feedRoute = mapLoopbackRouteToHrpc("GET", "/v1/discover/feed?source=rumble&limit=40")
        assertNotNull(feedRoute)
        assertEquals("discover.feed", feedRoute!!.first)
        assertEquals("rumble", feedRoute.second.optString("source"))
        assertEquals("40", feedRoute.second.optString("limit"))

        val browseBody = JSONObject()
            .put("query", "science documentary")
            .put("sources", JSONArray(listOf("youtube", "rumble")))
            .put("limit", 12)
        val browseRoute = mapLoopbackRouteToHrpc("POST", "/v1/discover/browse", browseBody)
        assertNotNull(browseRoute)
        assertEquals("discover.browse", browseRoute!!.first)
        assertEquals("science documentary", browseRoute.second.optString("query"))
        assertEquals(2, browseRoute.second.optJSONArray("sources")?.length())
    }

    @Test
    fun canonicalVideoKeyDeduplicatesYoutubeUrlVariantsAndTrackingParams() {
        val watch = videoItem(
            id = "yt:1",
            source = "youtube",
            title = "Video A",
            url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s&si=abc",
        )
        val shortLink = videoItem(
            id = "yt:2",
            source = "youtube",
            title = "Video A",
            url = "https://youtu.be/dQw4w9WgXcQ?feature=shared",
        )
        val shorts = videoItem(
            id = "yt:3",
            source = "youtube",
            title = "Video A",
            url = "https://youtube.com/shorts/dQw4w9WgXcQ",
        )
        assertEquals("yt:dQw4w9WgXcQ", CreatorsShelfLogic.canonicalVideoKey(watch))
        assertEquals(CreatorsShelfLogic.canonicalVideoKey(watch), CreatorsShelfLogic.canonicalVideoKey(shortLink))
        assertEquals(CreatorsShelfLogic.canonicalVideoKey(watch), CreatorsShelfLogic.canonicalVideoKey(shorts))

        val rumble1 = videoItem(
            id = "r1",
            source = "rumble",
            title = "Rumble Clip",
            url = "https://Rumble.com/v5abcde-clip.html?utm_source=share&utm_medium=social#top",
        )
        val rumble2 = videoItem(
            id = "r2",
            source = "rumble",
            title = "Rumble Clip",
            url = "https://rumble.com/v5abcde-clip.html/",
        )
        assertEquals(CreatorsShelfLogic.canonicalVideoKey(rumble1), CreatorsShelfLogic.canonicalVideoKey(rumble2))
    }

    @Test
    fun resolveConfiguredPlatformsKeepsYoutubeAndRumbleWhenMirrorPluginsOffAndPrioritizesFollowed() {
        val defaults = CreatorsShelfLogic.resolveConfiguredPlatforms()
        assertEquals(listOf("youtube", "rumble", "odysee", "peertube"), defaults)

        val plugins = listOf(
            PluginInfo(name = "youtube", enabled = false),
            PluginInfo(name = "rumble", enabled = false),
            PluginInfo(name = "odysee", enabled = true, configured = true),
        )
        val withoutFollows = CreatorsShelfLogic.resolveConfiguredPlatforms(plugins = plugins)
        assertTrue("YouTube must remain available even when its mirror plugin is off", "youtube" in withoutFollows)
        assertTrue("Rumble must remain available even when its mirror plugin is off", "rumble" in withoutFollows)
        assertEquals(listOf("odysee", "youtube", "rumble", "peertube"), withoutFollows)

        val withRumbleFollow = CreatorsShelfLogic.resolveConfiguredPlatforms(
            plugins = plugins,
            followedCreators = listOf(creator("r:1", "rumble", "Rumble Host", "https://rumble.com/c/host", followed = true)),
        )
        assertTrue("Followed creator platform must remain active even if mirror plugin is off", "rumble" in withRumbleFollow)
        assertEquals(listOf("rumble", "odysee", "youtube", "peertube"), withRumbleFollow)

        val allDisabled = CreatorsShelfLogic.VIDEO_PLATFORMS.map { PluginInfo(name = it, enabled = false) }
        assertEquals(
            CreatorsShelfLogic.VIDEO_PLATFORMS,
            CreatorsShelfLogic.resolveConfiguredPlatforms(plugins = allDisabled),
        )
    }

    @Test
    fun buildPlatformChipsIncludesAllConfiguredAndFollowedAudioSources() {
        val chips = CreatorsShelfLogic.buildPlatformChips(
            configuredPlatforms = listOf("youtube", "rumble", "odysee"),
            followedCreators = listOf(creator("sc:1", "soundcloud", "DJ Set", "https://soundcloud.com/dj", followed = true)),
        )
        assertEquals(
            listOf("" to "All", "youtube" to "YouTube", "rumble" to "Rumble", "odysee" to "Odysee", "soundcloud" to "SoundCloud"),
            chips,
        )
    }

    @Test
    fun buildShelfSpecsPlansTwoWavesForAllAndScopesForPlatformAndTopic() {
        val allSpecs = CreatorsShelfLogic.buildShelfSpecs(
            configuredPlatforms = listOf("youtube", "rumble", "odysee", "peertube"),
            sourceFilter = "",
            topicFilter = "",
        )
        val wave1 = allSpecs.filter { it.wave == 1 }
        val wave2 = allSpecs.filter { it.wave == 2 }
        assertEquals(listOf("platform:youtube", "platform:rumble", "platform:odysee", "platform:peertube"), wave1.map { it.id })
        assertEquals(listOf("topic:tech", "topic:music", "topic:gaming", "topic:news"), wave2.map { it.id })
        assertTrue(wave1.all { it.sources.size == 1 })
        assertTrue(wave2.all { it.sources == listOf("youtube", "rumble", "odysee", "peertube") })

        val rumbleOnly = CreatorsShelfLogic.buildShelfSpecs(
            configuredPlatforms = listOf("youtube", "rumble", "odysee"),
            sourceFilter = "rumble",
            topicFilter = "",
        )
        assertTrue(rumbleOnly.isNotEmpty())
        assertTrue(rumbleOnly.all { it.sources == listOf("rumble") && it.sourceTag == "rumble" })

        val gamingTopic = CreatorsShelfLogic.buildShelfSpecs(
            configuredPlatforms = listOf("youtube", "rumble"),
            sourceFilter = "",
            topicFilter = "gaming",
        )
        assertEquals(listOf("topic:gaming:youtube", "topic:gaming:rumble"), gamingTopic.map { it.id })
        assertTrue(gamingTopic.all { it.topic == "gaming" })
    }

    @Test
    fun buildFeedBundleBlendsZeroFollowedWithDiverseBrowseAndDeduplicatesAcrossShelves() {
        val platforms = listOf("youtube", "rumble", "odysee")
        val specs = CreatorsShelfLogic.buildShelfSpecs(configuredPlatforms = platforms)
        val dupUrl = "https://www.youtube.com/watch?v=abcdefghijk"
        val dupShort = "https://youtu.be/abcdefghijk?t=15"

        val results = mapOf(
            "platform:youtube" to DiscoverBrowseResult(
                items = listOf(
                    videoItem("yt1", "youtube", "YT One", dupUrl),
                    videoItem("yt2", "youtube", "YT Two", "https://www.youtube.com/watch?v=11111111111"),
                    videoItem("yt3", "youtube", "YT Three", "https://www.youtube.com/watch?v=22222222222"),
                ),
                creators = listOf(creator("c:yt", "youtube", "Veritasium", "https://youtube.com/@veritasium")),
            ),
            "platform:rumble" to DiscoverBrowseResult(
                items = listOf(
                    videoItem("rm1", "rumble", "Rumble One", "https://rumble.com/v1-one.html"),
                    videoItem("rm2", "rumble", "Rumble Two", "https://rumble.com/v2-two.html"),
                ),
                creators = listOf(creator("c:rm", "rumble", "Rumble Show", "https://rumble.com/c/show")),
            ),
            "platform:odysee" to DiscoverBrowseResult(
                items = listOf(
                    videoItem("od1", "odysee", "Odysee One", "https://odysee.com/@tech/one"),
                    videoItem("od2", "odysee", "Odysee Two", "https://odysee.com/@tech/two"),
                ),
            ),
            "topic:tech" to DiscoverBrowseResult(
                items = listOf(
                    // Variant duplicate of yt1 + unique tech video
                    videoItem("yt1-dup", "youtube", "YT One Variant", dupShort),
                    videoItem("rm1-dup", "rumble", "Rumble One Dup", "https://rumble.com/v1-one.html?utm_source=x"),
                    videoItem("tech-new", "odysee", "Kernel Deep Dive", "https://odysee.com/@linux/kernel"),
                ),
            ),
        )

        val bundle = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = emptyList(),
            followedCreators = emptyList(),
            shelfSpecs = specs,
            shelfResults = results,
            recommendedLimit = 4,
        )

        // Round-robin across YouTube, Rumble, Odysee, then YouTube
        assertEquals(4, bundle.recommended.size)
        assertEquals(listOf("youtube", "rumble", "odysee", "youtube"), bundle.recommended.map { it.source })

        // Verify ZERO duplicate canonical video keys across Recommended + all shelves
        val allKeys = bundle.recommended.map { CreatorsShelfLogic.canonicalVideoKey(it) } +
            bundle.shelves.flatMap { shelf -> shelf.items.map { CreatorsShelfLogic.canonicalVideoKey(it) } }
        assertEquals("Every video across Recommended and all shelves must be unique", allKeys.size, allKeys.toSet().size)

        // Tech shelf must contain only the non-duplicate video
        val techShelf = bundle.shelves.firstOrNull { it.id == "topic:tech" }
        assertNotNull(techShelf)
        assertEquals(listOf("tech-new"), techShelf!!.items.map { it.id })

        // Live discovered creators collected
        assertEquals(2, bundle.discoveredCreators.size)
    }

    @Test
    fun buildFeedBundleBlendsFollowedFeedAndCreatesLatestFromYourChannelsShelf() {
        val specs = CreatorsShelfLogic.buildShelfSpecs(configuredPlatforms = listOf("youtube", "rumble"))
        val followedItems = (1..6).map { idx ->
            videoItem(
                id = "f$idx",
                source = if (idx % 2 == 0) "rumble" else "youtube",
                title = "Followed Video $idx",
                url = if (idx % 2 == 0) "https://rumble.com/v10$idx-followed.html" else "https://www.youtube.com/watch?v=f000000000$idx",
                creatorName = "My Creator $idx",
                publishedAt = 1_700_000_000_000L + idx * 1_000L,
            )
        }
        val browseResults = mapOf(
            "platform:youtube" to DiscoverBrowseResult(
                items = listOf(
                    // Overlap with newest followed video f6 or f5 should be deduplicated
                    videoItem("dup-f5", "youtube", "Followed Video 5", "https://youtu.be/f0000000005"),
                    videoItem("browse-yt-1", "youtube", "Fresh YT", "https://www.youtube.com/watch?v=bbbbbbbbbbb"),
                    videoItem("browse-yt-2", "youtube", "Fresh YT 2", "https://www.youtube.com/watch?v=ccccccccccc"),
                ),
            ),
            "platform:rumble" to DiscoverBrowseResult(
                items = listOf(
                    videoItem("browse-rm-1", "rumble", "Fresh Rumble", "https://rumble.com/v99-fresh.html"),
                ),
            ),
        )

        val bundle = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = followedItems,
            followedCreators = listOf(creator("youtube:my creator 5", "youtube", "My Creator 5", "https://youtube.com/@mc5", followed = true)),
            shelfSpecs = specs,
            shelfResults = browseResults,
            recommendedLimit = 4,
        )

        // Newest 2 followed videos (f6, f5) seed Recommended; remaining 2 slots come from browse
        assertEquals(listOf("f6", "f5", "browse-yt-1", "browse-rm-1"), bundle.recommended.map { it.id })

        // Remaining 4 followed videos form "Latest from Your Channels" shelf first
        assertEquals("followed:latest", bundle.shelves.first().id)
        assertEquals("Latest from Your Channels", bundle.shelves.first().title)
        assertEquals(listOf("f4", "f3", "f2", "f1"), bundle.shelves.first().items.map { it.id })

        // Zero duplicates across entire bundle
        val allKeys = bundle.recommended.map { CreatorsShelfLogic.canonicalVideoKey(it) } +
            bundle.shelves.flatMap { s -> s.items.map { CreatorsShelfLogic.canonicalVideoKey(it) } }
        assertEquals(allKeys.size, allKeys.toSet().size)
    }

    @Test
    fun buildFeedBundleRespectsPrivateRoutingAndPlatformFilter() {
        val specs = CreatorsShelfLogic.buildShelfSpecs(configuredPlatforms = listOf("youtube", "rumble"))
        val followedItems = listOf(
            videoItem("f-yt", "youtube", "Followed YT", "https://www.youtube.com/watch?v=aaaaaaaaaaa", publishedAt = 200L),
            videoItem("f-rm", "rumble", "Followed Rumble", "https://rumble.com/v1-rm.html", publishedAt = 300L),
        )
        val browseResults = mapOf(
            "platform:youtube" to DiscoverBrowseResult(
                items = listOf(videoItem("b-yt", "youtube", "Browse YT", "https://www.youtube.com/watch?v=ddddddddddd")),
                creators = listOf(creator("c:1", "youtube", "Clearnet Channel", "https://youtube.com/@clearnet")),
            ),
            "platform:rumble" to DiscoverBrowseResult(
                items = listOf(videoItem("b-rm", "rumble", "Browse Rumble", "https://rumble.com/v2-rm.html")),
            ),
        )

        val privateBundle = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = followedItems,
            followedCreators = emptyList(),
            shelfSpecs = specs,
            shelfResults = browseResults,
            privateRouting = true,
        )
        assertEquals(listOf("f-rm", "f-yt"), privateBundle.recommended.map { it.id })
        assertTrue("Private routing must not emit clearnet browse shelves", privateBundle.shelves.isEmpty())
        assertTrue("Private routing must not emit clearnet discovered creators", privateBundle.discoveredCreators.isEmpty())

        val rumbleFiltered = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = followedItems,
            followedCreators = emptyList(),
            shelfSpecs = CreatorsShelfLogic.buildShelfSpecs(listOf("youtube", "rumble"), sourceFilter = "rumble"),
            shelfResults = browseResults,
            sourceFilter = "rumble",
            privateRouting = false,
        )
        assertTrue(rumbleFiltered.recommended.all { it.source == "rumble" })
        assertTrue(rumbleFiltered.shelves.all { shelf -> shelf.items.all { it.source == "rumble" } })
        assertTrue(rumbleFiltered.discoveredCreators.all { it.source == "rumble" })
    }

    @Test
    fun buildFeedBundleFiltersAudioOnlyUnlessSoundCloudSelectedAndOrdersUnfollowedCreatorsFirst() {
        val specs = CreatorsShelfLogic.buildShelfSpecs(configuredPlatforms = listOf("youtube"))
        val audioTrack = videoItem(
            id = "sc:1",
            source = "soundcloud",
            title = "Audio Mix",
            url = "https://soundcloud.com/artist/mix",
            audioOnly = true,
        )
        val videoTrack = videoItem(
            id = "yt:1",
            source = "youtube",
            title = "Video Essay",
            url = "https://www.youtube.com/watch?v=eeeeeeeeeee",
            audioOnly = false,
        )
        val followedCreator = creator("c:1", "youtube", "Already Followed", "https://youtube.com/@followed", followed = true)
        val freshCreator = creator("c:2", "youtube", "New Channel", "https://youtube.com/@newchan", followed = false)
        val genericCreator = creator("c:3", "youtube", "YouTube", "https://youtube.com", followed = false)

        val videoBundle = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = listOf(audioTrack, videoTrack),
            followedCreators = listOf(followedCreator),
            shelfSpecs = specs,
            shelfResults = mapOf(
                "platform:youtube" to DiscoverBrowseResult(
                    creators = listOf(followedCreator.copy(followed = false), freshCreator, genericCreator),
                ),
            ),
        )
        assertEquals(listOf("yt:1"), videoBundle.recommended.map { it.id })
        assertEquals(listOf("New Channel", "Already Followed"), videoBundle.discoveredCreators.map { it.name })
        assertFalse(videoBundle.discoveredCreators[0].followed)
        assertTrue(videoBundle.discoveredCreators[1].followed)

        val soundCloudBundle = CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = listOf(audioTrack, videoTrack),
            followedCreators = emptyList(),
            shelfSpecs = CreatorsShelfLogic.buildShelfSpecs(listOf("youtube"), sourceFilter = "soundcloud"),
            shelfResults = emptyMap(),
            sourceFilter = "soundcloud",
        )
        assertEquals(listOf("sc:1"), soundCloudBundle.recommended.map { it.id })
    }

    @Test
    fun aShelfWithALateSiteIsAskedAgainAfterAMinute() {
        fun shelf(status: Int) = DiscoverBrowseResult.from(
            JSONObject().put(
                "errors",
                JSONArray().put(
                    JSONObject().put("source", "odysee").put("status", status).put("message", "No answer in 4 s"),
                ),
            ),
        )
        assertTrue(CreatorsShelfLogic.shouldAskAgain(null, 0L))
        assertFalse(CreatorsShelfLogic.shouldAskAgain(shelf(504), 59_999L))
        assertTrue(CreatorsShelfLogic.shouldAskAgain(shelf(504), 60_000L))
        assertFalse(CreatorsShelfLogic.shouldAskAgain(shelf(502), 60_000L))
        assertFalse(CreatorsShelfLogic.shouldAskAgain(DiscoverBrowseResult(), 60_000L))
    }
}
