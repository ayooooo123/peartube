package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.AccountSyncStatus
import com.peartube.app.VaultStatus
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

private const val FOLLOW_KEY = "discover:youtube:UC1"

/** An engine that keeps what the TV writes to the account and deletes from it. */
private class FollowEngine : EngineTransport {
    val account = ConcurrentHashMap<String, JSONObject>()
    val deleted: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val params = req.optJSONObject("params")
        when (req.getString("method")) {
            "accountPut" -> account[params!!.getString("key")] = params.getJSONObject("value")
            "accountDelete" -> deleted += params!!.getString("key")
        }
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
    private val open = AccountSyncStatus(open = true, writable = true)

    @Suppress("UNCHECKED_CAST")
    private fun <T> state(model: TvModel, name: String) =
        TvModel::class.java.getDeclaredField(name).apply { isAccessible = true }.get(model) as MutableStateFlow<T>

    /** Taps Follow, or Unfollow when [followed], and waits until [done] or about 15 s. */
    private fun tap(
        followed: Boolean,
        sync: AccountSyncStatus,
        vaultLocked: Boolean = false,
        done: (FollowEngine) -> Boolean,
    ): FollowEngine {
        // Like the engine: a creator that it still lists keeps its old follow time.
        val creator = JSONObject().put("id", "UC1").put("source", "youtube").put("name", "A")
            .put("url", "https://a.example").put("followed", true).put("followedAt", 1_700_000_000_000L)
        val reply = if (followed) {
            JSONObject().put("removed", true).put("creators", JSONArray())
        } else {
            JSONObject().put("creator", creator).put("creators", JSONArray().put(creator))
        }
        val path = if (followed) "/v1/discover/creators/UC1" else "/v1/discover/creators"
        val engine = FollowEngine()
        CatalogApi({ _, _ -> JSONObject() }, { asked -> reply.takeIf { asked == path } }).use { api ->
            val model = TvModel(ctx, workerWith(ctx, engine))
            shadowOf(Looper.getMainLooper()).idle()
            state<String?>(model, "_apiUrl").value = api.url
            state<AccountSyncStatus>(model, "_accountSyncStatus").value = sync
            state<VaultStatus>(model, "_vaultStatus").value = VaultStatus(configured = vaultLocked, locked = vaultLocked)
            model.toggleFollowCreator("youtube", "https://a.example", "A", "UC1", currentlyFollowed = followed)
            for (i in 1..300) {
                if (done(engine)) break
                shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(50))
                Thread.sleep(10)
            }
        }
        return engine
    }

    private fun assertFollowSent(sync: AccountSyncStatus, vaultLocked: Boolean = false) {
        val tappedAt = System.currentTimeMillis()
        val engine = tap(followed = false, sync, vaultLocked) { it.account.isNotEmpty() }
        val sent = engine.account[FOLLOW_KEY]?.getLong("addedAt")
        if (sent == null) fail("the follow did not reach the engine")
        assertTrue("sent the time $sent, before the tap", sent!! >= tappedAt)
    }

    private fun assertUnfollowSent(sync: AccountSyncStatus, vaultLocked: Boolean = false) {
        val engine = tap(followed = true, sync, vaultLocked) { FOLLOW_KEY in it.deleted }
        assertTrue("the unfollow did not reach the engine", FOLLOW_KEY in engine.deleted)
    }

    @Test
    fun aTapOnFollowSendsTheTimeOfTheTap() = assertFollowSent(open)

    // The engine keeps a write that the account cannot take yet, and sends it later. It cannot keep one that it never got.
    @Test
    fun aFollowOnALockedTvReachesTheEngine() = assertFollowSent(AccountSyncStatus(), vaultLocked = true)

    @Test
    fun aFollowReachesTheEngineBeforeTheAccountCanBeWritten() = assertFollowSent(AccountSyncStatus(open = true))

    @Test
    fun anUnfollowOnALockedTvReachesTheEngine() = assertUnfollowSent(AccountSyncStatus(), vaultLocked = true)

    @Test
    fun anUnfollowReachesTheEngineBeforeTheAccountCanBeWritten() = assertUnfollowSent(AccountSyncStatus(open = true))
}
