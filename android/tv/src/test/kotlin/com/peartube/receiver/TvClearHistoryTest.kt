package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Settings
import com.peartube.app.WatchProgress
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList

private const val DAY = 86_400_000L
private const val NOW = 1_800_000_000_000L
private const val QUESTION = "Clear watch history on all your devices?"
private const val WAITING = "Cleared on this device. Your other devices will clear when they sync."
private const val CLOCK = "The time on this device is not set yet. Try again in a minute."

/** An account in [state]. It takes a clear, queues it while [queue], or refuses it while [refuse]. [hold] delays its state. */
private class ClearAccount {
    val clears = CopyOnWriteArrayList<Long>()
    @Volatile var state = JSONObject()
    @Volatile var refuse = false
    @Volatile var queue = false
    @Volatile var hold = false
    val held = CopyOnWriteArrayList<() -> Unit>()
}

private class ClearEngine(private val account: ClearAccount) : EngineTransport {
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray): Unit = with(account) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val reply = JSONObject().put("id", req.getInt("id"))
        val key = req.optJSONObject("params")?.optString("key").orEmpty()
        when {
            req.getString("method") == "accountState" -> reply.put("result", state)
            req.getString("method") != "accountPut" || !key.startsWith("watch-cleared:") -> reply.put("result", JSONObject())
            refuse -> reply.put("error", "refused")
            else -> {
                val at = req.getJSONObject("params").getJSONObject("value").getLong("at")
                assertEquals("watch-cleared:$at", key)
                clears += at
                // Like the engine: a date ahead of the right time does not hide what is watched next.
                state = JSONObject().put("watchClearedAt", minOf(at, NOW)).put("watchClearWaiting", queue)
                    .put("watchClearedTimes", JSONArray().apply { if (at > NOW) put(at) })
                reply.put("result", JSONObject().put("key", key).put("queued", queue))
            }
        }
        val answer = { incoming.trySend(reply.toString()); Unit }
        val waits = hold && req.getString("method") == "accountState"
        if (waits) held.add(answer)
        if (!waits) answer()
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    override fun suspend() {}

    override fun resume() {}
}

/** "Clear History" on a TV: the rows leave the screen and every file, on this TV and when another device clears. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class, qualifiers = "w1280dp-h720dp-land-tvdpi")
class TvClearHistoryTest {
    @get:Rule
    val rule = createEmptyComposeRule()

    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private val dir get() = File(ctx.noBackupFilesDir, "cast")
    private val engine = ClearAccount()
    private var clock = NOW

    private val history get() = File(dir, "watch-history.json")
    private val recents get() = File(dir, "recently-watched.json")
    private val marks get() = File(dir, "chapter-furthest.json")
    private val guest get() = File(dir, "guest-data-snapshot.json")

    @Before
    fun setUp() {
        dir.deleteRecursively()
        dir.mkdirs()
        // A saved channel makes the TV start as a linked TV, past the first-run screens.
        Settings(tracker = "a".repeat(64)).save(dir)
    }

    private fun rows(vararg rows: Pair<String, Long>) = JSONObject().apply {
        for ((key, at) in rows) put(key, WatchProgress(key, "id:$key", 60_000L, 600_000L, at).json())
    }

    private fun recentRows(vararg rows: Pair<String, Long>) = TvRecentWatchLogic.toJsonString(
        rows.map { (key, at) -> TvRecentWatchItem(id = "lib:$key", kind = "library", title = "Title $key", entryKey = key, watchedAtMs = at) },
    )

    /** The history, with a copy set aside as damaged and the kept history from before the link. */
    private fun watched(vararg rows: Pair<String, Long>) {
        history.writeText(rows(*rows).toString())
        File(dir, "watch-history.json.corrupt-1").writeText(rows(*rows).toString())
        File(dir, "recently-watched.json.tmp").writeText(recentRows(*rows))
        recents.writeText(recentRows(*rows))
        marks.writeText(JSONObject().apply { rows.forEach { (key, _) -> put(key, 60_000L) } }.toString())
        guest.writeText(JSONObject().put("watch", rows(*rows)).put("sources", JSONArray().put(JSONObject().put("key", "cd".repeat(32)).put("kind", "channel").put("alias", "Kept"))).toString())
    }

    // By name, so that these tests also compile and fail on code from before the clock check and the waiting line.
    private fun start(sourceTimeMs: Long = NOW - DAY) = TvModel(ctx, workerWith(ctx, ClearEngine(engine))).also { model ->
        val time: () -> Long = { clock }
        for ((name, value) in listOf("now" to time, "sourceTimeMs" to sourceTimeMs)) {
            TvModel::class.java.declaredFields.firstOrNull { it.name == name }?.apply { isAccessible = true }?.set(model, value)
        }
    }

    private fun waiting(model: TvModel) =
        (TvModel::class.java.methods.firstOrNull { it.name == "getWatchClearWaiting" }?.invoke(model) as? StateFlow<*>)?.value

    private fun settle() = repeat(15) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
        Thread.sleep(20)
    }

    private fun until(what: String, done: () -> Boolean) {
        repeat(20) {
            if (done()) return
            settle()
        }
        fail("timed out: $what")
    }

    private fun shownKeys(model: TvModel) = model.watchHistory.value.keys to model.recentlyWatched.value.map { it.entryKey }.toSet()

    private fun assertShown(model: TvModel, vararg keys: String) = assertEquals(keys.toSet() to keys.toSet(), shownKeys(model))

    /** Every file of the TV that names a title. */
    private fun filesWith(key: String) = dir.walkTopDown().filter { it.isFile && "\"$key\"" in it.readText() }.map { it.name }.toList()

    @Test
    fun aClearRemovesTheRowsFromTheScreenAndEveryFile() {
        watched("old" to NOW - DAY)
        val model = start()
        settle()
        model.clearRecentWatchHistory()
        until("the clear ends") { model.notice.value == "Watch history cleared" }
        settle()
        assertEquals(listOf(NOW), engine.clears)
        assertShown(model)
        assertEquals(emptyMap<String, Long>(), model.chapterFurthest.value)
        assertEquals("no file still names the title", emptyList<String>(), filesWith("old"))
        assertTrue("a channel in the kept copy stays", "Kept" in guest.readText())
        assertEquals(false, waiting(model))
        assertShown(start().also { settle() })
    }

    @Test
    fun aClockOlderThanTheAppClearsNothing() {
        watched("old" to NOW - DAY)
        val model = start(sourceTimeMs = NOW + 1)
        settle()
        val files = listOf(history, recents, marks, guest).map { it.readText() }
        model.clearRecentWatchHistory()
        settle()
        assertEquals(CLOCK, model.notice.value)
        assertEquals("no clear is sent", emptyList<Long>(), engine.clears)
        assertShown(model, "old")
        assertEquals("no local row is removed", files, listOf(history, recents, marks, guest).map { it.readText() })
        clock = NOW + 1
        model.clearRecentWatchHistory()
        until("the clear works once the time is set") { model.notice.value == "Watch history cleared" }
        assertShown(model)
    }

    @Test
    fun aRefusedClearChangesNothingAndDoesNotSayCleared() {
        watched("old" to NOW - DAY)
        engine.refuse = true
        val model = start()
        settle()
        model.clearRecentWatchHistory()
        until("the person is told") { model.notice.value == "The watch history could not be cleared. Try again." }
        assertShown(model, "old")
        assertTrue("old" in history.readText() && "old" in recents.readText())
    }

    @Test
    fun aQueuedClearSaysThatOtherDevicesWait() {
        watched("old" to NOW - DAY)
        engine.queue = true
        val model = start()
        settle()
        model.clearRecentWatchHistory()
        until("the line shows") { waiting(model) == true }
        assertShown(model)
        val again = start()
        again.syncFromAccount()
        until("the line is back after a restart") { waiting(again) == true }
        engine.state = JSONObject(engine.state.toString()).put("watchClearWaiting", false)
        again.syncFromAccount()
        until("the line goes once the clear is sent") { waiting(again) == false }
    }

    @Test
    fun aClockBehindStillClearsWhatIsShownAndANewRowStays() {
        // The TV is three days behind the device that watched this.
        watched("old" to NOW + 3 * DAY)
        val model = start()
        settle()
        model.clearRecentWatchHistory()
        until("the clear is sent") { engine.clears.isNotEmpty() }
        settle()
        assertEquals("the clear covers the newest row", listOf(NOW + 3 * DAY), engine.clears)
        assertShown(model)
        assertEquals(emptyList<String>(), filesWith("old"))
        // Watched in the same millisecond as the clear: it is newer, here and in the next syncs.
        model.recordRecentWatch(TvRecentWatchItem(id = "lib:new", kind = "library", title = "Title new", entryKey = "new", watchedAtMs = clock))
        model.syncFromAccount()
        settle()
        assertEquals(listOf("new"), model.recentlyWatched.value.map { it.entryKey })
        assertEquals(listOf("new"), start().also { it.syncFromAccount(); settle() }.recentlyWatched.value.map { it.entryKey })
    }

    @Test
    fun aSyncThatReadTheAccountBeforeTheClearBringsNoRowBack() {
        watched("old" to NOW - DAY)
        engine.state = JSONObject().put("watchHistory", rows("old" to NOW - DAY))
        engine.hold = true
        val model = start()
        model.syncFromAccount()
        until("the sync has asked for the account") { engine.held.isNotEmpty() }
        engine.hold = false
        model.clearRecentWatchHistory()
        until("the clear is sent") { engine.clears.isNotEmpty() }
        settle()
        engine.held.forEach { it() }
        settle()
        assertShown(model)
        assertEquals(emptyList<String>(), filesWith("old"))
    }

    @Test
    fun aClearFromAnotherDeviceRemovesOnlyWhatTheEngineNames() {
        // The clear came from a clock a day ahead; the engine answers with the corrected time.
        watched("old" to NOW - DAY, "after" to NOW - 1_000L, "wrong" to NOW + 5 * DAY)
        engine.state = JSONObject().put("watchClearedAt", NOW - 60_000L).put("watchClearedTimes", JSONArray().put(NOW + 5 * DAY))
        val model = start()
        model.syncFromAccount()
        until("the cleared rows go") { "old" !in model.watchHistory.value }
        settle()
        assertShown(model, "after")
        assertEquals(emptyList<String>(), filesWith("old") + filesWith("wrong"))
        for (file in listOf(history, recents, marks, guest)) assertTrue("${file.name} keeps the newer row", "after" in file.readText())
        assertShown(start().also { settle() }, "after")
    }

    @Test
    fun bothClearControlsAskFirstAndCancelKeepsTheHistory() {
        watched("old" to NOW - DAY)
        engine.queue = true
        val model = start()
        settle()
        model.openWatchHistory()
        val controller = Robolectric.buildActivity(ComponentActivity::class.java)
        try {
            controller.setup().get().setContent { TvRootScreen(model = model) }
            rule.waitForIdle()
            tap("Clear History")
            assertTrue("the question shows", shown(QUESTION))
            assertTrue(shown("Devices that are offline or not updated clear after they update and connect."))
            tap("Cancel")
            settle()
            assertFalse(shown(QUESTION))
            assertEquals(emptyList<Long>(), engine.clears)
            assertShown(model, "old")

            tap("Clear History")
            // The dialog's button is drawn above the chip with the same label.
            rule.onAllNodes(hasText("Clear History") and hasClickAction()).let { it[it.fetchSemanticsNodes().size - 1].performClick() }
            until("the clear is sent") { engine.clears.isNotEmpty() }
            settle()
            rule.waitForIdle()
            assertShown(model)
            assertTrue("the waiting line shows", shown(WAITING))
        } finally {
            controller.destroy()
        }
    }

    private fun tap(text: String) {
        rule.onAllNodes(hasText(text) and hasClickAction())[0].performClick()
        rule.waitForIdle()
    }

    private fun shown(text: String) = rule.onAllNodes(hasText(text), useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
}
