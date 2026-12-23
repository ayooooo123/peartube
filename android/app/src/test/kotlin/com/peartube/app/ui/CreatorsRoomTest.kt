package com.peartube.app.ui

import android.app.Application
import android.graphics.Bitmap
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isSelected
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import com.peartube.app.AppModel
import com.peartube.app.DiscoverChannelProfile
import com.peartube.app.DiscoverChannelResult
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverFeed
import com.peartube.app.DiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryCatalog
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.shared.RecentWatchEntry
import org.json.JSONObject
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h844dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class CreatorsRoomTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val controller = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
    private val activity = controller.get()
    private val model = AppModel(activity.application)
    private val url = "https://example.invalid/video"
    private val creator = DiscoverChannelProfile(id = "channel", name = "Channel A", source = "youtube",
        url = "https://example.invalid/channel", description = "The channel description")
    private val history = RecentWatchEntry("recent", "external_video", "Recent video", source = "youtube",
        externalUrl = url, positionMs = 45_000, durationMs = 120_000)
    private val catalog = LibraryCatalog.build(emptyList())

    @Before fun offline() {
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("offline") }
        model.discoverCreatorsLoaded.value = true
    }

    private fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!

    @Suppress("UNCHECKED_CAST")
    private fun setResult(field: String, result: Any) {
        (model.field(field) as MutableStateFlow<Any?>).value = result
    }

    @After fun dispose() {
        controller.pause().stop().destroy()
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private fun visible(target: SemanticsMatcher) = rule.onAllNodes(target).fetchSemanticsNodes().isNotEmpty()
    private fun tap(target: SemanticsMatcher) {
        assertTrue("Missing $target", visible(target))
        rule.onAllNodes(target).onFirst().performClick()
        rule.waitForIdle()
    }

    @Test fun historyOpensCreatorVideosAndOnPhoneOnlyListsDownloadedClips() {
        val clip = Entry("clip", "clip", "Local clip", 500, "hash", true, streamUrl = "", sourceKind = "channel")
        val library = LibraryCatalog.build(listOf(clip, clip.copy(key = "remote", id = "remote", title = "Remote clip", local = false),
            clip.copy(key = "film", id = "imdb:tt0103064", title = "Local film")))
        setResult("_recentWatches", listOf(history, RecentWatchEntry("film", "catalog", "Recent film"),
            RecentWatchEntry("clip", "library", "Past clip", mediaType = "clip", entryKey = clip.key)))
        var opened = ""
        activity.setContent { CreatorsFollowing(model, library, { opened = it }) }
        tap(hasText("On this phone"))
        assertFalse(visible(hasText("Remote clip") or hasText("Local film") or hasText(history.title)))
        tap(hasText(clip.title))
        assertEquals(library.clips.first { it.title == clip.title }.key, opened)
        tap(hasText("History"))
        assertTrue(visible(hasText("Past clip")))
        assertFalse(visible(hasText("Recent film") or hasText(clip.title)))
        tap(hasText(history.title))
        assertEquals(Screen.ExternalVideo(url, history.source, history.title), model.screen.value)
    }

    @Test fun hiddenTopicDoesNotOfferANoOpResetButARealSourceCanBeCleared() {
        model.settings.value = model.settings.value.copy(privateRouting = true)
        model.creatorsTopicFilter.value = "news"
        activity.setContent { CreatorsFeed(model, catalog, {}) }
        assertTrue(visible(hasText("No followed videos yet")))
        assertFalse(visible(hasText("Show all")))
        tap(hasText("YouTube"))
        assertTrue(visible(hasText("YouTube") and isSelected()))
        tap(hasText("Show all"))
        assertTrue(visible(hasText("All") and isSelected()))
    }

    @Test fun continueWatchingRespectsSourceAndTopicAndExcludesCompletedVideos() {
        setResult("_recentWatches", listOf(history, history.copy(id = "other", title = "Finished", positionMs = 120_000)))
        activity.setContent { CreatorsFeed(model, catalog, {}) }
        assertTrue(visible(hasText(history.title)))
        assertFalse(visible(hasText("Finished")))
        tap(hasText("Rumble"))
        assertFalse(visible(hasText(history.title)))
        tap(hasText("YouTube"))
        assertTrue(visible(hasText(history.title)))
        tap(hasText("Tech & Science"))
        assertFalse(visible(hasText(history.title)))
    }

    // Exercise the dialog's request outside the separate Android window. The base app has no request type.
    private fun request(input: String): Any {
        val type = try {
            Class.forName("com.peartube.app.ui.CreatorFollowRequest")
        } catch (_: ClassNotFoundException) {
            throw AssertionError("The follow dialog cannot distinguish native links or show a failed request")
        }
        return type.getConstructor(String::class.java).newInstance(input)
    }

    private fun Any.submit(onDismiss: () -> Unit) {
        javaClass.getMethod("submit", AppModel::class.java, Function0::class.java).invoke(this, model, onDismiss)
    }

    private fun Any.error(message: String): String? =
        javaClass.getMethod("error", String::class.java).invoke(this, message) as String?

    private fun syntheticCreator(avatar: String) = DiscoverCreator(
        id = "youtube:UCsyntheticChannel123456",
        source = "youtube",
        name = "Synthetic Channel",
        url = "https://www.youtube.com/channel/UCsyntheticChannel123456",
        channelId = "UCsyntheticChannel123456",
        avatar = avatar,
        followedAt = 1L,
        followed = true,
    )

    private fun seedExternalAvatar(url: String) {
        ExternalImageCache.put(url, Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).asImageBitmap())
    }

    @Test fun followedCreatorExternalAvatarRendersImage() {
        val external = "https://yt3.googleusercontent.com/synthetic-rail-avatar"
        seedExternalAvatar(external)
        model.discoverCreators.value = listOf(syntheticCreator(external))
        activity.setContent { CreatorsFollowing(model, catalog, {}) }
        rule.waitForIdle()
        assertTrue(visible(hasContentDescription("Synthetic Channel")))
    }

    @Test fun followedCreatorMissingAvatarFallsBackToMonogram() {
        model.discoverCreators.value = listOf(syntheticCreator(""))
        activity.setContent { CreatorsFollowing(model, catalog, {}) }
        rule.waitForIdle()
        assertFalse(visible(hasContentDescription("Synthetic Channel")))
        assertTrue(visible(hasText("S")))
    }

    @Test fun feedCardCreatorExternalAvatarRendersImage() {
        val external = "https://yt3.googleusercontent.com/synthetic-card-avatar"
        seedExternalAvatar(external)
        // Persisted creators may carry only the raw avatarUrl; the feed-card author must use it
        // without borrowing the Following rail's differently named avatar.
        val creator = DiscoverCreator.from(
            JSONObject()
                .put("id", "youtube:UCsyntheticChannel123456")
                .put("source", "youtube")
                .put("name", "Synthetic Channel")
                .put("url", "https://www.youtube.com/channel/UCsyntheticChannel123456")
                .put("channelId", "UCsyntheticChannel123456")
                .put("avatarUrl", external)
                .put("followedAt", 1L)
                .put("followed", true),
        )
        model.discoverCreators.value = listOf(creator)
        model.discoverFeed.value = DiscoverFeed(
            creators = listOf(creator),
            items = listOf(
                DiscoverItem(
                    id = "youtube:synthetic-video",
                    source = "youtube",
                    kind = "video",
                    itemId = "synthetic-video",
                    title = "Synthetic video",
                    creatorId = creator.id,
                    creatorName = "Feed Card Author",
                    creatorUrl = creator.url,
                    url = "https://www.youtube.com/watch?v=synthetic-video",
                ),
            ),
        )
        activity.setContent { CreatorsFeed(model, catalog, {}) }
        rule.waitForIdle()
        assertTrue(visible(hasText("Synthetic video")))
        assertTrue(visible(hasContentDescription("Feed Card Author")))
        assertTrue(visible(hasContentDescription("Synthetic Channel")))
    }

    @Test fun failedExternalFollowExplainsThisAttemptNotAnEarlierDiscoveryError() {
        val request = request("@channel")
        assertEquals(null, request.error("Previous discovery error"))
        var closed = false
        request.submit { closed = true }
        assertFalse(closed)
        assertEquals("Could not reach this channel", request.error("Could not reach this channel"))
    }

    @Test fun nativeChannelLinksLeaveTheExternalFollowDialogAndDoNotSubmitToDiscovery() {
        model.discoverError.value = "Previous discovery error"
        var closed = false
        request("peartube://channel/sample-channel").submit { closed = true }
        assertTrue(closed)
        assertEquals("Previous discovery error", model.discoverError.value)
        val invalid = request("peartube://pair/sample")
        invalid.submit { throw AssertionError("Pair links aren't channels") }
        assertTrue(invalid.error("Previous discovery error").orEmpty().contains("peartube://channel/"))
        assertEquals("Previous discovery error", model.discoverError.value)
    }

    @Test fun aboutIsLocalAndReturningToVideosKeepsTheLoadedChannel() {
        val video = DiscoverItem("video", "youtube", title = "Channel video", url = url)
        val page = DiscoverChannelResult(creator, items = listOf(video), tabs = listOf("videos", "streams", "shorts"))
        setResult("_creatorChannel", page)
        activity.setContent { CreatorChannelScreen(model, creator.url, creator.source, creator.name, creator.id, {}) }
        val tab = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)
        assertTrue(visible(tab and hasText("Shorts")))
        assertTrue(visible(tab and hasText("Live")))
        assertFalse(visible(tab and hasText("Playlists")))
        tap(tab and hasText("About"))
        assertTrue(visible(hasText(creator.description)))
        assertFalse(visible(hasText(video.title)))
        assertEquals(page, model.creatorChannel.value)
        tap(tab and hasText("Videos"))
        assertFalse(visible(hasText(creator.description)))
        tap(hasText(video.title))
        assertEquals(Screen.ExternalVideo(url, video.source, video.title), model.screen.value)
    }
}
