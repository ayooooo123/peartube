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
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration
import java.util.concurrent.Executors

// An engine that answers every call; `searchGlobal` returns `late` only to a cached read, as a relay that answered
// after the search returned would.
private class LateHitEngine : EngineTransport {
    val searches = mutableListOf<JSONObject>()
    var late = JSONArray()
    var onCachedRead: () -> Unit = {}
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val params = req.optJSONObject("params") ?: JSONObject()
        val result: Any = when (req.getString("method")) {
            "searchGlobal" -> {
                searches += params
                if (params.optBoolean("cached")) late.also { onCachedRead() } else JSONArray()
            }
            "search" -> JSONArray()
            else -> JSONObject()
        }
        incoming.trySend(JSONObject().put("id", req.getInt("id")).put("result", result).toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    fun emitUpdate() {
        incoming.trySend(JSONObject().put("event", "update").toString())
    }

    override fun suspend() {}

    override fun resume() {}
}

private val HARBOUR = JSONArray().put(
    JSONObject()
        .put("key", "search/aa:0:10:0:5000")
        .put("id", "clip:aaaaaaaaaaaa")
        .put("title", "Harbour Light")
        .put("size", 5000)
        .put("relays", 1)
        .put("magnetUrl", "peartube://watch/aa"),
)

// A ReceiverWorker whose engine is `engine`. It is made without running its constructor, which would start the worklet.
private fun workerOn(ctx: Context, engine: EngineTransport): ReceiverWorker {
    val unsafeField = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }
    val unsafe = unsafeField.get(null)
    val allocate = unsafe.javaClass.getMethod("allocateInstance", Class::class.java)
    val worker = allocate.invoke(unsafe, ReceiverWorker::class.java) as ReceiverWorker
    fun set(name: String, value: Any) =
        ReceiverWorker::class.java.getDeclaredField(name).apply { isAccessible = true }.set(worker, value)
    set("appContext", ctx)
    set("scope", CoroutineScope(SupervisorJob() + Dispatchers.Default))
    set("lifecycle", Executors.newSingleThreadExecutor().asCoroutineDispatcher())
    set("ready", CompletableDeferred<Any?>())
    set("session", ReceiverWorkletSession(storeDir = ctx.noBackupFilesDir, transport = engine, autoRead = true))
    return worker
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvLateGlobalHitsTest {

    private fun pump(until: () -> Boolean) {
        repeat(400) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            if (until()) return
            Thread.sleep(10)
        }
    }

    private fun searchOnScreen(engine: LateHitEngine): TvModel {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val model = TvModel(ctx, workerOn(ctx, engine))
        model.updateSearchQuery("harbour light")
        pump { model.globalSearch.value.let { it.query == "harbour light" && !it.busy && engine.searches.isNotEmpty() } }
        assertEquals(emptyList<String>(), model.globalSearch.value.rows.map { it.title })
        return model
    }

    @Test
    fun aRelayHitThatArrivesAfterTheSearchReturnedIsShown() {
        val engine = LateHitEngine()
        val model = searchOnScreen(engine)

        engine.late = HARBOUR
        engine.emitUpdate()
        pump { model.globalSearch.value.rows.isNotEmpty() }

        assertEquals(listOf("Harbour Light"), model.globalSearch.value.rows.map { it.title })
        // The update read the engine's rows in hand: the relays were asked once, by the search itself.
        assertEquals(1, engine.searches.count { !it.optBoolean("cached") })
    }

    @Test
    fun aLateHitForASearchTheUserLeftIsNotShown() {
        val engine = LateHitEngine()
        val model = searchOnScreen(engine)

        engine.late = HARBOUR
        var reads = 0
        // The user clears the search while the engine reads the late hit.
        engine.onCachedRead = {
            reads++
            model.updateSearchQuery("")
        }
        engine.emitUpdate()
        pump { reads > 0 }
        repeat(20) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
            Thread.sleep(10)
        }

        assertEquals("", model.globalSearch.value.query)
        assertEquals(emptyList<String>(), model.globalSearch.value.rows.map { it.title })
    }
}
