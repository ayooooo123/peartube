package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

// An engine that keeps each library read until the test answers it, and answers every other call at once.
private class SlowLibraryEngine : EngineTransport {
    val calls = CopyOnWriteArrayList<String>()
    private val reads = CopyOnWriteArrayList<Int>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    /** The library reads that the TV asked for, answered or not. */
    val readCount: Int get() = reads.size

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val id = req.getInt("id")
        val cached = req.optJSONObject("params")?.optBoolean("cached") == true
        val method = req.getString("method")
        calls += if (cached) "$method cached" else method
        when (method) {
            "search" -> reads += id
            "searchGlobal" -> say(JSONObject().put("id", id).put("result", JSONArray()))
            else -> say(JSONObject().put("id", id).put("result", JSONObject()))
        }
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun update() = say(JSONObject().put("event", "update"))

    fun answer(read: Int, vararg titles: String) {
        val rows = JSONArray()
        for (title in titles) rows.put(JSONObject().put("key", title).put("id", title).put("title", title).put("streamUrl", ""))
        say(JSONObject().put("id", reads[read]).put("result", rows))
    }

    fun failRead(read: Int) = say(JSONObject().put("id", reads[read]).put("error", "the library is not ready"))

    fun stop() {
        incoming.close()
    }

    private fun say(message: JSONObject) {
        incoming.trySend(message.toString())
    }

    override fun suspend() {}

    override fun resume() {}
}

// The library list of the TV while the engine sends updates faster than it answers a library read.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvLibraryUpdateTest {
    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private val engine = SlowLibraryEngine()
    private val model by lazy { TvModel(ctx, workerOn(engine)) }
    private val titles get() = model.entries.value.map { it.title }

    // A ReceiverWorker made without its constructor, which would start the real engine.
    private fun workerOn(engine: EngineTransport): ReceiverWorker {
        val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
        val unsafe = unsafeField.get(null)
        val worker = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
            .invoke(unsafe, ReceiverWorker::class.java) as ReceiverWorker
        fun set(name: String, value: Any) =
            ReceiverWorker::class.java.getDeclaredField(name).apply { isAccessible = true }.set(worker, value)
        set("appContext", ctx)
        set("scope", CoroutineScope(SupervisorJob() + Dispatchers.Default))
        set("lifecycle", Executors.newSingleThreadExecutor().asCoroutineDispatcher())
        set("ready", CompletableDeferred<Any?>())
        set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = engine, autoRead = true))
        return worker
    }

    @Suppress("UNCHECKED_CAST")
    private fun <T> field(name: String): T =
        TvModel::class.java.getDeclaredField(name).apply { isAccessible = true }.get(model) as T

    private fun main(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    private fun waitFor(what: String, done: () -> Boolean) {
        repeat(1_000) {
            main(1)
            if (done()) return
            Thread.sleep(10)
        }
        throw AssertionError("not reached: $what")
    }

    /** Lets everything end that can end without the next answer of the engine. */
    private fun settle() = repeat(30) {
        main(1)
        Thread.sleep(10)
    }

    private fun startReading() {
        model
        settle()
        engine.update()
        waitFor("the first library read") { engine.readCount == 1 }
    }

    private fun updateArrives() {
        engine.update()
        settle()
    }

    @Test
    fun updatesDuringAReadWaitForItsListAndShareOneMoreRead() {
        startReading()
        repeat(3) { updateArrives() }
        assertEquals("reads while the first one runs", 1, engine.readCount)

        engine.answer(0, "first")
        waitFor("the list of the first read") { titles == listOf("first") }
        waitFor("one more read") { engine.readCount == 2 }
        engine.answer(1, "second")
        waitFor("the list of the second read") { titles == listOf("second") }

        // The updates have stopped: so do the reads.
        settle()
        assertEquals(2, engine.readCount)
    }

    @Test
    fun theLastRefreshReadsLateHitsAndAccountDetails() {
        model.updateSearchQuery("harbour light")
        waitFor("the search ended") { model.globalSearch.value.let { it.query == "harbour light" && !it.busy } }
        startReading()
        updateArrives()
        engine.answer(0, "first")
        waitFor("one more read") { engine.readCount == 2 }
        engine.answer(1, "second")
        settle()

        val afterLastRead = engine.calls.drop(engine.calls.lastIndexOf("search") + 1)
        assertEquals(
            listOf("searchGlobal cached", "identity", "vaultStatus", "accountSyncStatus", "pairStatus"),
            afterLastRead,
        )
    }

    @Test
    fun aUserActionDuringAReadShowsOnlyAListReadAfterIt() {
        startReading()
        updateArrives()
        model.clearCache()
        waitFor("a read that starts after the action") { engine.readCount == 2 }

        engine.answer(0, "before the action")
        settle()
        assertEquals(emptyList<String>(), titles)
        engine.answer(1, "after the action")
        waitFor("the list from after the action") { titles == listOf("after the action") }

        // That read also began after the update that waited.
        settle()
        assertEquals(2, engine.readCount)
    }

    @Test
    fun aReadThatNeverEndsGivesWayToAWaitingUpdate() {
        startReading()
        updateArrives()
        main(31_000)
        waitFor("a new read") { engine.readCount == 2 }
        engine.answer(1, "new")
        waitFor("the list of the new read") { titles == listOf("new") }

        engine.answer(0, "late")
        settle()
        assertEquals(listOf("new"), titles)
    }

    @Test
    fun aReadThatNeverEndsGivesWayToALateUpdateAtOnce() {
        startReading()
        main(31_000)
        settle()
        assertEquals("no update waits", 1, engine.readCount)
        updateArrives()
        assertEquals(2, engine.readCount)
    }

    @Test
    fun aReadThatFailsIsFollowedByTheReadOfTheWaitingUpdate() {
        startReading()
        updateArrives()
        engine.failRead(0)
        waitFor("one more read") { engine.readCount == 2 }
        assertTrue(model.libraryLoad.value.failed)
        engine.answer(1, "second")
        waitFor("the list of the second read") { titles == listOf("second") }
        assertFalse(model.libraryLoad.value.failed)
    }

    @Test
    fun anEngineThatStopsDuringAReadKeepsTheListAndEndsTheRefresh() {
        startReading()
        engine.answer(0, "first")
        waitFor("the first list") { titles == listOf("first") }
        updateArrives()
        updateArrives()
        engine.stop()
        waitFor("the refresh failed") { model.libraryLoad.value.let { it.failed && !it.refreshing } }

        settle()
        assertEquals(listOf("first"), titles)
        assertFalse(model.libraryLoad.value.refreshing)
        assertEquals("reads that reached the engine", 2, engine.readCount)
    }

    @Test
    fun aReadFromBeforeALinkNeverShowsAlsoWhenAnUpdateWaitsForIt() {
        startReading()
        val library = field<TvLibraryLoader>("library")
        library.switchAccount()
        updateArrives()
        engine.answer(0, "previous account")
        waitFor("one more read") { engine.readCount == 2 }
        assertEquals(emptyList<String>(), titles)

        // The link is saved with its own list; the read of the update is newer.
        val linkFetch = library.mark() - 1
        engine.answer(1, "new account")
        settle()
        assertEquals("before the link is saved", emptyList<String>(), titles)
        runBlocking { library.apply(emptyList(), since = linkFetch) }
        assertEquals(listOf("new account"), titles)
    }

    @Test
    fun whileANewChannelStartsAnUpdateReplacesTheReadOfThePreviousAccount() {
        startReading()
        val firstRun = field<MutableStateFlow<TvFirstRunState>>("_firstRunState")
        firstRun.value = TvFirstRunLogic.startNewChannelBusy(firstRun.value)
        updateArrives()
        assertEquals(2, engine.readCount)

        engine.answer(0, "previous account")
        settle()
        assertEquals(emptyList<String>(), titles)
        engine.answer(1, "new channel")
        waitFor("the list of the new channel") { titles == listOf("new channel") }
    }
}
