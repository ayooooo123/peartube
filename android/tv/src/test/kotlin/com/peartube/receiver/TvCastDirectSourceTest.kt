package com.peartube.receiver

import android.app.Application
import android.content.Context
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Entry
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvCastDirectSourceTest {
    private val mediaKey = "watch/${"a".repeat(64)}:0"
    private val castUrl = "http://127.0.0.1:8176/cast/v1/p2p/0123456789abcdef"

    private fun castPlayback(load: JSONObject): TvActivePlayback {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(ctx, ReceiverWorker(ctx))
        model.launchCastPlayback(TvCommand.from(load))
        return requireNotNull(model.activePlayback.value)
    }

    private fun castLoad(mediaKey: String?, streamUrl: String = castUrl): JSONObject = JSONObject()
        .put("seq", 3L)
        .put("action", "load")
        .put("mode", if (mediaKey != null) "p2p" else "http")
        .put("streamUrl", streamUrl)
        .put("startPositionMs", 3_078_000L)
        .put(
            "entry",
            JSONObject()
                .put("key", "channel:${"1".repeat(64)}/imdb:tt0371746")
                .put("id", "imdb:tt0371746")
                .put("title", "Iron Man")
                .put("size", 23_900_000_000L),
        )
        .apply { if (mediaKey != null) put("mediaKey", mediaKey) }

    // Called by name, so this file compiles on a tree without the helper and fails there by assertion.
    private fun directSource(play: TvActivePlayback, binaryBridge: Boolean): Pair<String, Long>? {
        val pick = TvStateLogic::class.java.methods.firstOrNull { it.name == "directSource" }
        assertNotNull("TvStateLogic.directSource picks a playback's read path", pick)
        val source = pick!!.invoke(TvStateLogic, play, binaryBridge) ?: return null
        val key = source.javaClass.getMethod("getKey").invoke(source) as String
        val size = source.javaClass.getMethod("getSize").invoke(source) as Long
        return key to size
    }

    private fun libraryPlayback(locked: Boolean = false, sourceKind: String = "channel"): TvActivePlayback {
        val entry = Entry(
            key = "channel:${"1".repeat(64)}/imdb:tt0371746",
            id = "imdb:tt0371746",
            title = "Iron Man",
            size = 23_900_000_000L,
            sha256 = "",
            local = false,
            streamUrl = "",
            sourceKind = sourceKind,
            locked = locked,
        )
        return TvActivePlayback(kind = TvPlaybackKind.Local, title = entry.title, streamUrl = "", entry = entry)
    }

    @Test
    fun aP2PCastReadsTheTvNodesBlocksOverTheBinaryBridgeLikeLibraryPlayback() {
        val play = castPlayback(castLoad(mediaKey))

        assertEquals(mediaKey to 23_900_000_000L, directSource(play, binaryBridge = true))
        assertEquals(3_078_000L, play.startPositionMs)
        assertEquals(3L, play.castCommandSeq)
        assertNull("Without the binary bridge the cast keeps its HTTP route", directSource(play, binaryBridge = false))
    }

    @Test
    fun aCastWithoutABlockKeyOrALockedOrExternalEntryKeepsTheHttpRoute() {
        assertNull(
            "An HTTP cast names no block key",
            directSource(castPlayback(castLoad(null, "http://10.0.0.5:8080/film.mkv")), binaryBridge = true),
        )
        assertNull(directSource(libraryPlayback(locked = true), binaryBridge = true))
        assertNull(directSource(libraryPlayback(sourceKind = "external"), binaryBridge = true))
        assertEquals(
            "channel:${"1".repeat(64)}/imdb:tt0371746" to 23_900_000_000L,
            directSource(libraryPlayback(), binaryBridge = true),
        )
    }
}
