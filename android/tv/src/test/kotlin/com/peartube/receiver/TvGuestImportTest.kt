package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.SourceSpec
import com.peartube.app.WatchProgress
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.Duration
import java.util.concurrent.ConcurrentHashMap

/** An engine whose account holds [sources] and keeps what the TV writes; with [unreadable] it cannot read the account. */
private class ImportEngine(private val sources: JSONArray, private val unreadable: Boolean) : EngineTransport {
    val sent = ConcurrentHashMap<String, JSONObject>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val params = req.optJSONObject("params")
        val reply = JSONObject().put("id", req.getInt("id"))
        val method = req.getString("method")
        if (method == "accountPut") sent[params!!.getString("key")] = params.getJSONObject("value")
        when {
            method != "accountState" -> reply.put("result", JSONObject())
            unreadable -> reply.put("error", "Vault is locked")
            else -> reply.put("result", JSONObject().put("sources", sources))
        }
        incoming.trySend(reply.toString())
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    override fun suspend() {}

    override fun resume() {}
}

/** The import of what the TV held before it was linked. The records of the account may still be on their way. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvGuestImportTest {
    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private val dir get() = File(ctx.noBackupFilesDir, "cast")
    private val guest get() = File(dir, "guest-data-snapshot.json")
    private val new = "ab".repeat(32)
    private val known = "cd".repeat(32)

    @Before
    fun setUp() {
        dir.deleteRecursively()
        dir.mkdirs()
        guest.writeText(
            JSONObject()
                .put("watch", JSONObject().put("lib:old", WatchProgress("lib:old", "old", 60_000L, 600_000L, 1_000L, 60_000L).json()))
                .put("sources", JSONArray(listOf(new, known).map { SourceSpec(it, "channel", "Old name").toJson() }))
                .toString(),
        )
    }

    private fun settle() = repeat(15) {
        shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(100))
        Thread.sleep(20)
    }

    private fun import(unreadable: Boolean = false): ImportEngine {
        val account = JSONArray().put(SourceSpec(known, "channel", "Name of the account").toJson())
        val engine = ImportEngine(account, unreadable)
        val model = TvModel(ctx, workerWith(ctx, engine))
        settle()
        model.openGuestDataImportFromAccount()
        model.importGuestData()
        settle()
        return engine
    }

    @Test
    fun anImportSendsEachEntryWithItsOwnTime() {
        val sent = import().sent
        if (!sent.containsKey("source:$new")) fail("a channel that the account lacks is not imported")
        assertEquals("a channel has no time: it only fills a gap", 1L, sent["source:$new"]!!.getLong("addedAt"))
        assertEquals("Old name", sent["source:$new"]!!.getString("alias"))
        assertEquals(1_000L, sent["watch:lib:old"]!!.getLong("updatedAt"))
        assertFalse("the guest copy goes after the import", guest.exists())
    }

    @Test
    fun anImportKeepsTheChannelNameOfTheAccount() {
        assertFalse(import().sent.containsKey("source:$known"))
    }

    @Test
    fun anImportThatCannotReadTheAccountSendsNothingAndKeepsTheCopy() {
        assertEquals(emptySet<String>(), import(unreadable = true).sent.keys.toSet())
        assertTrue(guest.exists())
    }
}
