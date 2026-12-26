package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.AccountSyncStatus
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap

/** An engine that keeps what the TV writes to the account. */
private class FollowEngine : EngineTransport {
    val account = ConcurrentHashMap<String, JSONObject>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val params = req.optJSONObject("params")
        if (req.getString("method") == "accountPut") account[params!!.getString("key")] = params.getJSONObject("value")
        incoming.trySend(JSONObject().put("id", req.getInt("id")).put("result", JSONObject()).toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    override fun suspend() {}

    override fun resume() {}
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvFollowTimeTest {
    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()

    @Suppress("UNCHECKED_CAST")
    private fun <T> state(model: TvModel, name: String) =
        TvModel::class.java.getDeclaredField(name).apply { isAccessible = true }.get(model) as MutableStateFlow<T>

    @Test
    fun aTapOnFollowSendsTheTimeOfTheTap() {
        // Like the engine: a creator that it still lists keeps its old follow time.
        val creator = JSONObject().put("id", "UC1").put("source", "youtube").put("name", "A")
            .put("url", "https://a.example").put("followed", true).put("followedAt", 1_700_000_000_000L)
        val reply = JSONObject().put("creator", creator).put("creators", JSONArray().put(creator))
        val answer = { _: String, _: String -> JSONObject() }
        CatalogApi(answer, { path -> reply.takeIf { path == "/v1/discover/creators" } }).use { api ->
            val engine = FollowEngine()
            val model = TvModel(ctx, workerWith(ctx, engine))
            shadowOf(Looper.getMainLooper()).idle()
            state<String?>(model, "_apiUrl").value = api.url
            state<AccountSyncStatus>(model, "_accountSyncStatus").value = AccountSyncStatus(open = true, writable = true)
            val tappedAt = System.currentTimeMillis()
            model.toggleFollowCreator("youtube", "https://a.example", "A", "UC1", currentlyFollowed = false)
            repeat(300) {
                if (engine.account.isNotEmpty()) return@repeat
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
                Thread.sleep(10)
            }
            val sent = engine.account["discover:youtube:UC1"]?.getLong("addedAt")
            if (sent == null) fail("the follow did not reach the account")
            assertTrue("sent the time $sent, before the tap", sent!! >= tappedAt)
        }
    }
}
