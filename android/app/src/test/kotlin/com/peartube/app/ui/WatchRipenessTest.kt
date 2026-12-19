package com.peartube.app.ui

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import com.peartube.app.Entry
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.TileItem
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w320dp-h800dp-xhdpi")
class WatchRipenessTest {
    @get:Rule val rule = createEmptyComposeRule()
    private val activity by lazy {
        Robolectric.buildActivity(ComponentActivity::class.java).setup().windowFocusChanged(true).get()
    }

    private val film = Entry(
        key = "film", id = "film", title = "Film", size = 100, sha256 = "a", local = false,
        streamUrl = "", sourceKind = "channel", swarmState = "settled", seeders = 3,
    )
    private val first = film.copy(key = "a", id = "episode1", season = 1, episode = 1)
    private val second = first.copy(key = "b", id = "episode2", episode = 2)

    private fun tile(kind: LibraryKind, vararg entries: Entry) = LibraryTile(
        key = "title", title = "Title", kind = kind, items = entries.map { TileItem(it, it.season, it.episode) },
    )

    @Test fun filmVersionsAndEpisodeAlternatesDoNotChangeThePrimaryCopyCount() {
        activity.setContent {
            Column {
                TitleRipeness(tile(LibraryKind.Movie, film, film.copy(key = "other", seeders = 0)))
                val version = first.copy(key = "alt", id = "episode01", seeders = 0)
                TitleRipeness(tile(LibraryKind.Series, first, version, second.copy(seeders = 2)))
            }
        }
        rule.onNodeWithContentDescription("Ripe. 3 copies to play from.").assertIsDisplayed()
        rule.onNodeWithContentDescription("Ripe. 2 copies to play from.").assertIsDisplayed()
    }

    @Test fun onlyFullySavedShowsSayHereAndAnUnsettledEpisodeBlocksCounts() {
        val saved = first.copy(local = true, seeders = 0)
        activity.setContent {
            Column {
                TitleRipeness(tile(LibraryKind.Series, saved, second.copy(local = true)))
                TitleRipeness(tile(LibraryKind.Series, saved, second))
                TitleRipeness(tile(LibraryKind.Series, saved, second.copy(swarmState = "discovering")))
                TitleRipeness(tile(LibraryKind.Clip, film.copy(local = true, swarmState = "discovering")))
            }
        }
        rule.onNodeWithContentDescription("On this phone. No other copies seen right now.").assertIsDisplayed()
        rule.onNodeWithContentDescription("Ripe. 1 copy to play from.").assertIsDisplayed()
        rule.onNodeWithContentDescription("Still checking who has a copy.").assertIsDisplayed()
        rule.onNodeWithContentDescription("On this phone. Still checking who else has a copy.").assertIsDisplayed()
    }

    @Test fun anUnsupportedFileCannotMakeATitleLookAvailable() {
        activity.setContent {
            Column {
                TitleRipeness(tile(LibraryKind.Movie))
                TitleRipeness(tile(LibraryKind.Movie, film.copy(locked = true)))
                TitleRipeness(tile(LibraryKind.Clip, film.copy(size = 0)))
                TitleRipeness(tile(LibraryKind.Movie, film.copy(playable = false)))
                TitleRipeness(tile(LibraryKind.Series, first.copy(local = true), second.copy(locked = true)))
                for (source in listOf("external", "discover", "magnet", "indexer")) {
                    TitleRipeness(tile(LibraryKind.Clip, film.copy(sourceKind = source, streamUrl = "https://example.invalid")))
                }
            }
        }
        rule.onAllNodes(hasContentDescription("", substring = true)).assertCountEquals(0)
    }
}
