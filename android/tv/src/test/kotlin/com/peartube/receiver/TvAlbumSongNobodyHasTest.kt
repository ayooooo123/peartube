package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Entry
import com.peartube.app.MusicMeta
import com.peartube.app.Settings
import com.peartube.app.player.NativePlayer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList

/** The TV's album page and its music queue, with a song that a finished lookup found on no device. */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    qualifiers = "w1280dp-h720dp-land-tvdpi",
    instrumentedPackages = ["com.peartube.app.player"],
    shadows = [TvAlbumSongNobodyHasTest.Player::class],
)
class TvAlbumSongNobodyHasTest {
    @get:Rule val rule = createEmptyComposeRule()

    private fun song(number: Int, name: String) = Entry(
        key = "song-$number",
        id = "album:night-songs/$number",
        title = "The Sleepers · Night Songs",
        size = 1_000L,
        sha256 = "$number",
        local = false,
        streamUrl = "http://127.0.0.1:9/$number",
        sourceKind = "channel",
        season = 1,
        episode = number,
        seriesKey = "night-songs",
        baseTitle = "The Sleepers · Night Songs",
        music = MusicMeta(title = name, artist = "The Sleepers"),
    )

    private fun pump(what: String, until: () -> Boolean) {
        repeat(500) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
        throw AssertionError("timed out: $what; opened ${Player.opened}")
    }

    @Test
    fun anAlbumPlaysPastASongThatNobodyHas() {
        val context = ApplicationProvider.getApplicationContext<Context>()
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = "a".repeat(64)).save(File(context.noBackupFilesDir, "cast"))
        val songs = listOf(
            song(1, "Lanterns"),
            song(2, "Nobody Home").copy(swarmState = "settled", playable = false),
            song(3, "Morning"),
        )
        // The player follows a song only once the engine has answered that it plays.
        val worker = workerWith(context, WatchSearchEngine(apiUrl = "", entries = JSONArray()))
        val model = TvModel(context, worker, librarySearch = { songs })
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            model.retryLibrary()
            pump("the library arrives") { model.catalog.value.albums.isNotEmpty() }
            model.openLibraryTile(model.catalog.value.albums.single())
            controller.setup().get().setContent { TvRootScreen(model = model) }
            rule.waitForIdle()

            rule.onNodeWithText("Play album").performClick()
            pump("the first song opens") { Player.opened.size == 1 }
            Player.ended = 1L
            pump("the next song opens") { Player.opened.size == 2 }
            assertEquals("the queue goes on with a song that a device may have", songs[2].streamUrl, Player.opened[1])

            rule.waitForIdle()
            rule.onNodeWithText("Nobody Home").assertDoesNotExist()
        } finally {
            model.stopMusic()
            controller.destroy()
        }
    }

    /** JNI boundary only: the JVM has no libpeartube. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    class Player {
        companion object {
            /** The address of each opened song; the handle of a song is its place here, from 1. */
            val opened = CopyOnWriteArrayList<String>()

            /** The handle of the song that has reached its end. */
            @Volatile var ended = 0L

            @JvmStatic @Implementation
            fun __staticinitialize__() {}

            @JvmStatic @Implementation
            fun openWithOptions(
                url: String, soundfont: String?, audioMode: String?, frameRateMode: String?,
                preferFel12Bit: Boolean, isBitTorrent: Boolean,
            ): Long {
                opened.add(url)
                return opened.size.toLong()
            }

            @JvmStatic @Implementation
            fun close(handle: Long) {}

            @JvmStatic @Implementation
            fun state(handle: Long): String = JSONObject()
                .put("positionMs", 1_000L).put("durationMs", 180_000L)
                .put("playing", true).put("buffering", false).put("ended", handle == ended)
                .put("tracks", JSONArray())
                .toString()
        }
    }
}
