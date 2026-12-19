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
import com.peartube.app.DiscoverCreator
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.MusicMeta
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.cancel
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

/**
 * Every place that shows followed channels agrees: Creators › Feed's rail and its count, Creators › Following and
 * its count or empty state, Feed's "Latest from channels you follow" and Music › Home's "From People You Follow".
 * Follows are native PearTube channels, external creators, both (one PearTube channel followed both ways counts
 * once), or none; the followed-creator list is loading, failed, or loaded. A channel with music and videos shows in
 * both rooms. Each case starts the full app and reads the screens.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FollowedChannelsAgreeTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val models = mutableListOf<AppModel>()
    private val tabRole = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)

    @After fun dispose() {
        models.forEach(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    private enum class Follows(val native: Boolean, val external: Boolean) {
        NativeOnly(true, false), ExternalOnly(false, true), Both(true, true), None(false, false),
    }

    private enum class Load { Loading, Error, Loaded }

    @Test fun everySurfaceShowsTheSameFollowedChannels() {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val failures = mutableListOf<String>()
        for (follows in Follows.entries) for (load in Load.entries) {
            val case = "${follows.name}/${load.name}"
            runCatching { failures += check(follows, load).map { "$case: $it" } }
                .exceptionOrNull()?.let { failures += "$case: ${it.message?.lineSequence()?.first()}" }
        }
        assertTrue(
            "${failures.size} followed-channel checks disagree:\n" + failures.joinToString("\n"),
            failures.isEmpty(),
        )
    }

    private fun check(follows: Follows, load: Load): List<String> {
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = app.get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { models += it }
        try {
            model.settings.value = model.settings.value.copy(sources = if (follows.native) NATIVE else emptyList())
            model.entries.value = listOf(CLIP, ALBUM, MIXED_CLIP, MIXED_ALBUM)
            // External follows arrive only with a finished load of the followed-creator list.
            val loaded = load == Load.Loaded
            model.discoverCreators.value = when {
                !loaded -> emptyList()
                follows.native && follows.external -> listOf(EXTERNAL, NATIVE_A_AS_CREATOR)
                follows.external -> listOf(EXTERNAL)
                else -> emptyList()
            }
            setFlag(model, "discoverCreatorsLoaded", loaded)
            setFlag(model, "discoverCreatorsLoading", load == Load.Loading)
            model.discoverError.value = if (load == Load.Error) "Followed creators failed to load" else null
            activity.setContent { App(model, PlayerHost(activity)) }
            rule.waitForIdle()

            val want = buildList {
                if (follows.native) addAll(NATIVE.map { it.alias })
                if (follows.external && loaded) add(EXTERNAL.name)
            }
            val problems = mutableListOf<String>()

            // Music › Home (the first room): each followed native channel with music, featuring its latest album.
            val porch = PORCH_MUSIC.filter { shown(hasText(it)) }
            val wantPorch = if (follows.native) PORCH_MUSIC else emptyList()
            if (porch != wantPorch) problems += "Music › Home \"From People You Follow\" shows $porch, expected $wantPorch"

            open("the bar has no Creators", barTab("Creators"))
            model.featuredCreators.value = listOf(FEATURED)
            rule.waitForIdle()
            val rail = NAMES.filter { shown(hasText(it)) }
            if (rail.toSet() != want.toSet()) problems += "Creators › Feed rail shows $rail, expected $want"
            val railHead = if (want.isEmpty()) {
                shown(hasText("Channels")) && !shown(hasText("Following") and !tabRole)
            } else {
                shown(hasText("Following") and !tabRole) && shown(hasText("${want.size}"))
            }
            if (!railHead) problems += "Creators › Feed rail header is not ${if (want.isEmpty()) "Channels" else "Following ${want.size}"}"
            val footer = if (want.isEmpty()) "Discover channels" else "More channels to follow"
            if (!shown(hasText(footer))) problems += "Creators › Feed footer is not \"$footer\""
            // Each followed native channel with videos, featuring its latest video, whatever it posted last.
            val latest = PORCH_VIDEO.filter { shown(hasText(it)) }
            val wantLatest = if (follows.native) PORCH_VIDEO else emptyList()
            if (latest != wantLatest) problems += "Creators › Feed \"Latest from channels you follow\" shows $latest, expected $wantLatest"

            open("Creators has no Following tab", tabRole and hasText("Following") and !hasContentDescription("Following"))
            val following = NAMES.filter { shown(hasText(it)) }
            if (following.toSet() != want.toSet()) problems += "Creators › Following lists $following, expected $want"
            val head = when {
                want.size == 1 -> "1 channel"
                want.isNotEmpty() -> "${want.size} channels"
                load == Load.Loaded -> EMPTY
                load == Load.Loading -> "Loading followed channels…"
                else -> "Couldn't load followed channels"
            }
            if (!shown(hasText(head))) problems += "Creators › Following does not say \"$head\""
            if (head != EMPTY && shown(hasText(EMPTY))) problems += "Creators › Following says \"$EMPTY\""
            return problems
        } finally {
            app.pause().stop().destroy()
            models.remove(model)
            release(model)
        }
    }

    /** Sets a model flag by name; a model without it (older code) is left as it is and the checks above report it. */
    private fun setFlag(model: AppModel, name: String, value: Boolean) {
        val getter = model.javaClass.methods.firstOrNull { it.name == "get" + name.replaceFirstChar(Char::uppercase) } ?: return
        @Suppress("UNCHECKED_CAST")
        (getter.invoke(model) as MutableStateFlow<Boolean>).value = value
    }

    private fun barTab(label: String) = tabRole and hasContentDescription(label)

    private fun open(missing: String, target: SemanticsMatcher) {
        assertTrue(missing, exists(target))
        rule.onAllNodes(target).onFirst().performClick()
        rule.waitForIdle()
    }

    /** On screen now or after scrolling to it. */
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

    // AppModel.onCleared only unregisters the receiver; release the worker as in LanTvDiscoveryModelTest.
    private fun release(model: AppModel) {
        fun Any.field(name: String) = javaClass.getDeclaredField(name).apply { isAccessible = true }.get(this)!!
        model.onCleared()
        (model.field("scope") as CoroutineScope).cancel()
        (model.worker.field("scope") as CoroutineScope).cancel()
        (model.worker.field("bridge").field("writerScope") as CoroutineScope).cancel()
        (model.worker.field("lifecycle") as ExecutorCoroutineDispatcher).close()
    }

    private companion object {
        /** Neutral test input: two native follows, a video channel and a music channel. */
        val NATIVE = listOf(
            SourceSpec("video-channel-a", alias = "Video channel A"),
            SourceSpec("band-b", alias = "Band B"),
            SourceSpec("mixed-c", alias = "Mixed C"),
        )

        /** Neutral test input: one followed creator on an external platform. */
        val EXTERNAL = DiscoverCreator(
            id = "creator-1", source = "youtube", name = "Creator 1", url = "https://example.invalid/creator-1",
        )

        /** The native video channel, also followed as a PearTube creator: the same channel, listed once. */
        val NATIVE_A_AS_CREATOR = DiscoverCreator(
            id = "peartube:video-channel-a", source = "peartube", name = "Video channel A",
            url = "peartube://channel/video-channel-a",
        )

        val NAMES = listOf("Video channel A", "Band B", "Mixed C", "Creator 1")

        /** Porch rows (person summaries) on Music › Home and Creators › Feed for the native follows. */
        val PORCH_MUSIC = listOf("Band B · Album", "Mixed C · Album · Video")
        val PORCH_VIDEO = listOf("Video channel A · Video", "Mixed C · Album · Video")

        const val EMPTY = "You follow no channels yet"

        val FEATURED = CreatorSuggestion(
            id = "featured-1", name = "Featured channel 1", handle = "", subscribers = "", avatarUrl = "",
            url = "https://example.invalid/featured-1", source = "youtube",
        )

        val CLIP = Entry(
            key = "clip-1", id = "clip-1", title = "Clip 1", size = 1_000_000L, sha256 = "sha-clip-1", local = true,
            streamUrl = "", sourceKind = "channel", source = "video-channel-a",
        )
        val ALBUM = Entry(
            key = "band-b-1", id = "band-b-1", title = "Band B · Album B", size = 1_000_000L, sha256 = "sha-band-b-1",
            local = true, streamUrl = "", sourceKind = "channel", source = "band-b", season = 1, episode = 1,
            music = MusicMeta(title = "Song B1", artist = "Band B"),
        )

        /** Neutral test input: a channel that posted a video, then an album (its newest item). */
        val MIXED_CLIP = Entry(
            key = "clip-c", id = "clip-c", title = "Clip C", size = 1_000_000L, sha256 = "sha-clip-c", local = true,
            streamUrl = "", sourceKind = "channel", source = "mixed-c",
        )
        val MIXED_ALBUM = Entry(
            key = "mixed-c-1", id = "mixed-c-1", title = "Mixed C · Album C", size = 1_000_000L, sha256 = "sha-mixed-c-1",
            local = true, streamUrl = "", sourceKind = "channel", source = "mixed-c", season = 1, episode = 1,
            music = MusicMeta(title = "Song C1", artist = "Mixed C"),
        )
    }
}
