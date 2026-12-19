package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.MusicMeta
import com.peartube.app.Screen
import com.peartube.app.ShadowNoEngineBridge
import com.peartube.app.SourceSpec
import com.peartube.app.player.PlayerHost
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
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
 * Every surface that shows or opens a followed channel's latest item picks the same item as `latestOf`, the one
 * picker: Music › Home's "From People You Follow" (latest album), Creators › Feed's "Latest from channels you follow"
 * (latest video) and a tap on the channel in Creators › Following (latest of any kind). Each channel has several items
 * of each kind. `latestOf` is reached by name so this file compiles where it does not exist; there the expected
 * item is main's rule (the channel's entry last in catalog order).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w390dp-h800dp-xhdpi",
    shadows = [ShadowNoEngineBridge::class], instrumentedPackages = ["com.peartube.shared"])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class FollowedChannelsLatestTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val tabRole = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Tab)
    private var model: AppModel? = null

    @After fun dispose() {
        model?.let(::release)
        ExternalDiscoveryApi.clearnetRequestHook = null
    }

    @Test fun everySurfacePicksTheSameLatestItem() {
        // Refused as a cancellation, so a composable that asks for cover art stops quietly instead of crashing.
        ExternalDiscoveryApi.clearnetRequestHook = { throw CancellationException("network disabled in test") }
        val app = Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true)
        val activity = app.get()
        File(activity.filesDir, "ui-prefs.json").writeText(JSONObject().put("onboardingCompleted", true).toString())
        val model = AppModel(activity.application).also { this.model = it }
        model.settings.value = model.settings.value.copy(sources = FOLLOWS)
        model.entries.value = ENTRIES
        activity.setContent { App(model, PlayerHost(activity)) }
        rule.waitForIdle()
        val problems = mutableListOf<String>()

        // Music › Home (the first room): each channel's latest album.
        for (channel in FOLLOWS) {
            expectFeatured(problems, "Music › Home \"From People You Follow\"", MUSIC_PORCH, channel.key, LibraryKind.Album, "Music")
        }
        if (tap(barTab("Creators"))) {
            for (channel in FOLLOWS) {
                expectFeatured(problems, "Creators › Feed \"Latest from channels you follow\"", CREATORS_LATEST, channel.key, LibraryKind.Clip, "Video")
            }
            if (tap(tabRole and hasText("Following") and !hasContentDescription("Following"))) {
                for (channel in FOLLOWS) {
                    if (!tap(hasText(channel.alias))) {
                        problems += "Creators › Following has no ${channel.alias}"
                        continue
                    }
                    val tile = expected(channel.key, "Any")
                    val want = if (tile.kind == LibraryKind.Album) Screen.AlbumDetail(tile.key) else Screen.TitleDetail(tile.key)
                    val opened = model.screen.value
                    if (opened != want) problems += "a tap on ${channel.alias} in Creators › Following opened $opened, expected $want"
                    if (opened != Screen.Main) model.popScreen()
                    rule.waitForIdle()
                }
            } else {
                problems += "Creators has no Following tab"
            }
        } else {
            problems += "the bar has no Creators"
        }
        app.pause().stop().destroy()
        assertTrue("${problems.size} surfaces disagree with latestOf:\n" + problems.joinToString("\n"), problems.isEmpty())
    }

    /** The section [tag] features [channel]'s expected item of [kind] and none of its other items of that kind. */
    private fun expectFeatured(problems: MutableList<String>, surface: String, tag: String, channel: String, kind: LibraryKind, porchKind: String) {
        val tiles = CATALOG.tiles.filter { t -> t.kind == kind && t.items.any { it.entry.source == channel } }
        if (tiles.isEmpty()) return
        val want = expected(channel, porchKind)
        val inSection = hasAnyAncestor(hasTestTag(tag))
        for (t in tiles) {
            val label = if (kind == LibraryKind.Album) t.album.ifBlank { t.title } else t.title
            val shownHere = shown(hasText(label) and inSection)
            if (t == want && !shownHere) problems += "$surface does not feature $label, the latest from $channel"
            if (t != want && shownHere) problems += "$surface features $label, not the latest from $channel"
        }
    }

    /** `latestOf(tiles, channel, kind, entryOrder)` by name; main's rule where it does not exist. */
    private fun expected(channel: String, porchKind: String): LibraryTile {
        val order = ENTRIES.withIndex().associate { (i, e) -> e.key to i }
        val latestOf = runCatching { Class.forName("com.peartube.app.ui.HomeScreenKt") }.getOrNull()
            ?.declaredMethods?.firstOrNull { it.name == "latestOf" }
        if (latestOf != null) {
            latestOf.isAccessible = true
            val kind = latestOf.parameterTypes[2].enumConstants.first { (it as Enum<*>).name == porchKind }
            val item = latestOf.invoke(null, CATALOG.tiles, channel, kind, order)!!
            return item.javaClass.getMethod("getTile").invoke(item) as LibraryTile
        }
        val ofKind = { t: LibraryTile ->
            when (porchKind) {
                "Music" -> t.kind == LibraryKind.Album
                "Video" -> t.kind != LibraryKind.Album
                else -> true
            }
        }
        return CATALOG.tiles.filter(ofKind)
            .mapNotNull { t -> t.items.filter { it.entry.source == channel }.maxOfOrNull { order.getValue(it.entry.key) }?.let { t to it } }
            .maxBy { it.second }.first
    }

    private fun barTab(label: String) = tabRole and hasContentDescription(label)

    private fun tap(target: SemanticsMatcher): Boolean {
        if (!shown(target)) return false
        rule.onAllNodes(target).onFirst().performClick()
        rule.waitForIdle()
        return true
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
        const val MUSIC_PORCH = "home.the_porch"
        const val CREATORS_LATEST = "creators.latest"

        /** Neutral test input: a channel with videos and albums, and a band with albums only. */
        val FOLLOWS = listOf(SourceSpec("mixed-d", alias = "Mixed D"), SourceSpec("band-f", alias = "Band F"))

        fun clip(source: String, id: String, title: String) = Entry(
            key = "$source/$id", id = id, title = title, size = 1_000_000L, sha256 = "sha-$id", local = true,
            streamUrl = "", sourceKind = "channel", source = source,
        )

        fun album(source: String, artist: String, id: String, album: String) = Entry(
            key = "$source/$id", id = id, title = "$artist · $album", size = 1_000_000L, sha256 = "sha-$id",
            local = true, streamUrl = "", sourceKind = "channel", source = source, season = 1, episode = 1,
            seriesKey = id, music = MusicMeta(title = "Song of $album", artist = artist),
        )

        val ENTRIES = listOf(
            clip("mixed-d", "clip-d1", "Clip D1"),
            album("mixed-d", "Mixed D", "album-d1", "Album D1"),
            clip("mixed-d", "clip-d2", "Clip D2"),
            album("band-f", "Band F", "album-f1", "Album F1"),
            album("mixed-d", "Mixed D", "album-d2", "Album D2"),
            album("band-f", "Band F", "album-f2", "Album F2"),
            clip("mixed-d", "clip-d3", "Clip D3"),
            album("band-f", "Band F", "album-f3", "Album F3"),
        )

        val CATALOG = LibraryCatalog.build(ENTRIES)
    }
}
