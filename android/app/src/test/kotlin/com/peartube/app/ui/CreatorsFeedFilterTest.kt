package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import com.peartube.app.AppModel
import com.peartube.app.CreatorSuggestion
import com.peartube.app.CreatorsShelfLogic
import com.peartube.app.DiscoverBrowseResult
import com.peartube.app.DiscoverFeed
import com.peartube.app.DiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.lang.reflect.Modifier

/**
 * Creators › Feed under every value of every Feed filter (the properties of `CreatorsFeedFilter`): every section
 * (followed PearTube channels, followed creators' videos, browse shelves, featured channels) shows only what the
 * filter allows, and the empty state shows exactly when no video does. Each case starts the full app, opens
 * Creators, taps the chips and reads the screen.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CreatorsFeedFilterTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    @Test fun everyFeedFilterValueFiltersEveryFeedSectionAndTheEmptyStateFollows() {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val dimensions = linkedMapOf(
            "platform" to CreatorsShelfLogic.buildPlatformChips(
                configuredPlatforms = CreatorsShelfLogic.resolveConfiguredPlatforms(),
                feedItems = FEED,
            ),
            "topic" to CreatorsShelfLogic.TOPIC_CHIPS,
        )
        val failures = mutableListOf<String>()
        // By name, so the cases below still run (and report) where the type is missing.
        val fields = runCatching { Class.forName(FILTER_CLASS) }.getOrNull()?.declaredFields
            ?.filterNot { Modifier.isStatic(it.modifiers) }?.map { it.name }?.toSet()
        if (fields != dimensions.keys) failures += "every Feed filter needs values here; have ${dimensions.keys}, $FILTER_CLASS has $fields"
        val unlisted = dimensions.getValue("platform").map { it.first }.filterNot { it in SHOWS_CHANNELS }
        assertTrue("every platform chip has a row; missing: $unlisted", unlisted.isEmpty())

        for ((platform, platformLabel) in dimensions.getValue("platform")) for ((topic, topicLabel) in dimensions.getValue("topic")) {
            for (channels in listOf(true, false)) for (others in listOf(true, false)) for (privateRouting in listOf(true, false)) {
                val case = "$platformLabel + $topicLabel, channels=${yes(channels)}, other sections=${yes(others)}, " +
                    "private=${yes(privateRouting)}"
                runCatching {
                    failures += check(platform to platformLabel, topic to topicLabel, channels, others, privateRouting)
                        .map { "$case: $it" }
                }.exceptionOrNull()?.let { failures += "$case: ${it.message?.lineSequence()?.first()}" }
            }
        }
        assertTrue(
            "${failures.size} Creators › Feed cases are wrong:\n" + failures.joinToString("\n"),
            failures.isEmpty(),
        )
    }

    private fun check(
        platformChip: Pair<String, String>,
        topicChip: Pair<String, String>,
        channels: Boolean,
        others: Boolean,
        privateRouting: Boolean,
    ): List<String> {
        val (platform, platformLabel) = platformChip
        val (topic, topicLabel) = topicChip
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = app.get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        try {
            assertTrue("the case must start past onboarding", model.onboardingCompleted.value)
            model.settings.value = model.settings.value.copy(
                privateRouting = privateRouting,
                sources = listOf(SourceSpec(CHANNEL_KEY, alias = "Video channel A")),
            )
            model.entries.value = if (channels) listOf(CLIP) else emptyList()
            model.discoverFeed.value = DiscoverFeed(items = if (others) FEED else emptyList())
            val host = PlayerHost(activity)
            activity.setContent { App(model, host) }
            rule.waitForIdle()

            val bar = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab) and hasContentDescription("Creators")
            assertTrue("the bar has no Creators", exists(bar))
            rule.onAllNodes(bar).onFirst().performClick()
            rule.waitForIdle()
            assertTrue("no $platformLabel chip", shown(hasText(platformLabel)))
            rule.onAllNodes(hasText(platformLabel)).onFirst().performClick()
            rule.waitForIdle()
            assertTrue("tapping $platformLabel did not select it", model.discoverSourceFilter.value == platform)
            if (privateRouting) {
                // The topic chips are hidden under private routing; a topic stored earlier must not apply.
                assertTrue("the $topicLabel chip shows under private routing", !exists(hasText(topicLabel)))
                model.creatorsTopicFilter.value = topic
            } else {
                assertTrue("no $topicLabel chip", shown(hasText(topicLabel)))
                rule.onAllNodes(hasText(topicLabel)).onFirst().performClick()
                assertTrue("tapping $topicLabel did not select it", model.creatorsTopicFilter.value == topic)
            }
            // What the browse queries for this filter return: one video per query, on that query's platform and topic.
            val shelfVideos = if (others && !privateRouting) {
                CreatorsShelfLogic.buildShelfSpecs(CreatorsShelfLogic.resolveConfiguredPlatforms(), platform, topic)
                    .mapIndexed { i, spec ->
                        spec.id to DiscoverItem(
                            id = "shelf-$i", source = spec.sourceTag, title = "Shelf video ${i + 1}",
                            creatorName = "Shelf creator ${i + 1}", url = "https://example.invalid/shelf-$i",
                        )
                    }
            } else {
                emptyList()
            }
            model.creatorsShelfResults.value = shelfVideos.associate { (id, item) -> id to DiscoverBrowseResult(items = listOf(item)) }
            model.featuredCreators.value = if (others) listOf(FEATURED) else emptyList()
            rule.waitForIdle()

            // Followed channels and creators and the featured channels carry no topic, so only "For You" shows them.
            val topicApplies = !privateRouting && topic.isNotEmpty()
            val problems = mutableListOf<String>()
            val wantShelf = channels && SHOWS_CHANNELS.getValue(platform) && !topicApplies
            val shelf = shown(hasText(SHELF_TITLE)) && shown(hasText("Clip 1"))
            if (shelf != wantShelf) problems += if (shelf) "the followed-channel shelf shows" else "the followed-channel shelf is missing"
            val wantFeed = if (!others || topicApplies) emptyList() else FEED.filter { platform.isEmpty() || it.source == platform }.map { it.title }
            val feed = FEED.map { it.title }.filter { shown(hasText(it)) }
            if (feed.toSet() != wantFeed.toSet()) problems += "followed creators' videos shown $feed, expected $wantFeed"
            val wantBrowse = shelfVideos.isNotEmpty()
            val browse = shelfVideos.any { (_, item) -> shown(hasText(item.title)) }
            if (browse != wantBrowse) problems += if (browse) "browse videos show" else "no browse video shows"
            val wantFeatured = others && !privateRouting && !topicApplies && (platform.isEmpty() || platform == FEATURED.source)
            val featured = shown(hasText(FEATURED.name))
            if (featured != wantFeatured) problems += if (featured) "the featured channel shows" else "the featured channel is missing"
            val wantEmpty = !wantShelf && wantFeed.isEmpty() && !wantBrowse
            val empty = shown(hasText(if (privateRouting) "No followed videos yet" else "No videos match this filter yet"))
            if (empty != wantEmpty) problems += if (empty) "the empty state shows" else "the empty state is missing"
            return problems
        } finally {
            app.pause().stop().destroy()
            models.remove(model)
            release(model)
        }
    }

    /** On screen now or after scrolling the Feed to it. */
    private fun shown(target: SemanticsMatcher): Boolean {
        if (exists(target)) return true
        val containers = rule.onAllNodes(hasScrollAction())
        for (i in containers.fetchSemanticsNodes().indices) {
            if (exists(target)) break
            runCatching { containers[i].performScrollToNode(target) }
        }
        rule.waitForIdle()
        return exists(target)
    }

    private fun exists(matcher: SemanticsMatcher) = rule.onAllNodes(matcher).fetchSemanticsNodes().isNotEmpty()

    private fun yes(value: Boolean) = if (value) "yes" else "no"

    // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
    private fun release(model: AppModel) {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        // Every case seeds the same ui-prefs.json. Cancellation alone lets a room save
        // already inside AtomicFile.startWrite race the next case's onboarding read.
        val modelJob = (model.field("scope") as CoroutineScope).coroutineContext.job
        modelJob.cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        rule.waitUntil { modelJob.isCompleted }
    }

    private companion object {
        const val FILTER_CLASS = "com.peartube.app.CreatorsFeedFilter"
        const val SHELF_TITLE = "Latest from channels you follow"
        const val CHANNEL_KEY = "video-channel-a"

        /**
         * Whether each platform chip (by key; "" is All) shows followed PearTube channels. They are on no external
         * platform, so only All does. A chip with no entry here fails the test.
         */
        val SHOWS_CHANNELS = mapOf("" to true, "youtube" to false, "rumble" to false, "odysee" to false, "peertube" to false)

        /** Neutral test input: a featured channel on one platform. */
        val FEATURED = CreatorSuggestion(
            id = "featured-1", name = "Featured channel 1", handle = "", subscribers = "", avatarUrl = "",
            url = "https://example.invalid/featured-1", source = "youtube",
        )

        /** Neutral test input: a followed PearTube channel's video. */
        val CLIP = Entry(
            key = "clip-1", id = "clip-1", title = "Clip 1", size = 1_000_000L, sha256 = "sha-clip-1", local = true,
            streamUrl = "", sourceKind = "channel", source = CHANNEL_KEY,
        )

        /** Neutral test input: one followed-creator video on each video platform. */
        val FEED = CreatorsShelfLogic.VIDEO_PLATFORMS.mapIndexed { i, platform ->
            DiscoverItem(
                id = "feed-$platform", source = platform, title = "Feed video ${i + 1}", creatorName = "Creator ${i + 1}",
                url = "https://example.invalid/feed-$platform", publishedAt = 1_000L - i,
            )
        }
    }
}
