package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Settings
import com.peartube.app.Status
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors

private val CHANNEL_A = "a".repeat(64)
private val CHANNEL_B = "b".repeat(64)

// An engine that has account A or B open. A start opens the account of its settings.
private class TwoAccountEngine : EngineTransport {
    @Volatile var open = CHANNEL_A

    /** The accounts whose vault is configured. */
    val vaults = CopyOnWriteArrayList<String>()

    @Volatile var locked = false

    /** Makes the library read of a link fail. */
    @Volatile var failSearch = false

    /** The method whose calls wait for release(). */
    @Volatile var hold = ""
    private val held = CopyOnWriteArrayList<JSONObject>()
    val heldCount: Int get() = held.size
    val calls = CopyOnWriteArrayList<String>()
    private val incoming = Channel<String>(Channel.UNLIMITED)

    override suspend fun send(line: ByteArray) {
        val req = JSONObject(String(line, Charsets.UTF_8))
        val method = req.getString("method")
        calls += method
        if (method == hold) held += req else answer(req)
    }

    override suspend fun read(onLine: (String) -> Unit) {
        for (line in incoming) onLine(line)
    }

    /** Answers the held calls for the account that is open now. */
    fun release() {
        hold = ""
        held.forEach(::answer)
        held.clear()
    }

    /** Answers the newest held call. */
    fun releaseNewest() = answer(held.removeAt(held.size - 1))

    fun update() = say(JSONObject().put("event", "update"))

    fun vaultEvent() = say(JSONObject().put("event", "vault").put("vault", vault()))

    fun accountEvent() = say(JSONObject().put("event", "account"))

    fun sourcesEvent(key: String) = say(
        JSONObject().put("event", "sources").put("sources", JSONArray().put(JSONObject().put("key", key).put("kind", "channel"))),
    )

    fun pairEvent(type: String) = say(
        JSONObject().put("event", "pairEvent").put(
            "pairEvent",
            JSONObject().put("type", type).put("sessionId", "session").put("channelKey", CHANNEL_B)
                .put("accountKey", "account-$CHANNEL_B").put("reopenNeeded", true),
        ),
    )

    private fun vault() = JSONObject().put("configured", open in vaults).put("locked", locked && open in vaults)
        .put("channelKey", open)

    private fun answer(req: JSONObject) {
        val method = req.getString("method")
        if (method == "start") {
            open = req.getJSONObject("params").getJSONObject("settings").getString("tracker")
            vaultEvent()
        }
        if (method == "vaultSetup") vaults += open
        if (method == "vaultLock") locked = true
        if (method == "vaultUnlock") locked = false
        val reply = JSONObject().put("id", req.getInt("id"))
        if (method == "search" && failSearch) return say(reply.put("error", "the library is not ready"))
        val result: Any = when (method) {
            "start", "status" -> JSONObject().put("channel", open)
            "identity" -> JSONObject().put("channel", open)
                .put("writers", JSONArray().put(JSONObject().put("key", "device-$open").put("self", true)))
            "vaultStatus", "vaultLock" -> vault()
            "vaultSetup" -> JSONObject().put("vmkHex", "made-up").put("status", vault())
            "vaultUnlock" -> JSONObject().put("status", vault())
            "accountSyncStatus" -> JSONObject().put("open", true).put("accountKey", "account-$open")
            "accountState" -> JSONObject().put("sources", JSONArray().put(JSONObject().put("key", "c".repeat(64))))
            "pairStatus" -> JSONObject().put("sessionId", "pairing-$open")
            "search", "searchGlobal" -> JSONArray()
            else -> JSONObject()
        }
        say(reply.put("result", result))
    }

    private fun say(message: JSONObject) {
        incoming.trySend(message.toString())
    }

    override fun suspend() {}

    override fun resume() {}
}

// A TV linked to account A, with local settings and watch history, while a link to account B runs, fails or succeeds.
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvAccountDetailsOwnerTest {
    private val ctx get() = ApplicationProvider.getApplicationContext<Context>()
    private val castDir by lazy { File(ctx.noBackupFilesDir, "cast").apply { mkdirs() } }
    private val historyFile get() = File(castDir, "watch-history.json")
    private val engine = TwoAccountEngine()
    private val model by lazy { TvModel(ctx, workerOn(engine)) }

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

    private fun main(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    private fun waitFor(what: String, done: () -> Boolean) {
        repeat(1_000) {
            main(1)
            if (done()) return
            Thread.sleep(10)
        }
        throw AssertionError("not reached: $what")
    }

    /** Lets everything end that can end without another act of the test. */
    private fun settle() = repeat(40) {
        main(1)
        Thread.sleep(10)
    }

    @Suppress("UNCHECKED_CAST")
    private val firstRun: MutableStateFlow<TvFirstRunState>
        get() = TvModel::class.java.getDeclaredField("_firstRunState").apply { isAccessible = true }
            .get(model) as MutableStateFlow<TvFirstRunState>

    @Before
    fun aTvOnAccountA() {
        Settings(tracker = CHANNEL_A, relayThrough = listOf("relay-of-a")).save(castDir)
        TvPersistedAccountChoice.save(castDir, TvPersistedAccountChoice(TvAccountMode.Linked, linkedChannelKey = CHANNEL_A))
        historyFile.writeText("""{"film-of-a":{"position":60000,"duration":6000000,"at":1}}""")
        model
        settle()
        engine.update()
        waitFor("the details of A") { model.pairStatus.value.sessionId == "pairing-$CHANNEL_A" }
        assertAllOfA()
    }

    private fun assertAllOfA() {
        settle()
        assertTrue("the watch history file of A", historyFile.isFile && "film-of-a" in historyFile.readText())
        val saved = Settings.load(castDir)
        assertEquals("saved channel", CHANNEL_A, saved.tracker)
        assertEquals("saved relay", listOf("relay-of-a"), saved.relayThrough)
        assertEquals("saved sources", model.settings.value.sources, saved.sources)
        assertFalse("sources of B", saved.sources.any { it.key == "c".repeat(64) })
        assertEquals("identity", CHANNEL_A, model.identity.value?.channel)
        assertEquals("devices", listOf("device-$CHANNEL_A"), model.identity.value?.writers?.map { it.key })
        assertFalse("vault", model.vaultStatus.value.configured)
        assertEquals("sync", "account-$CHANNEL_A", model.accountSyncStatus.value.accountKey)
        // Empty after the user left a link: the TV cancelled its pairing.
        assertTrue("pairing", model.pairStatus.value.sessionId in listOf("", "pairing-$CHANNEL_A"))
    }

    /** The phone approved a link to B: the engine holds the identity of B from here. */
    private fun linkStarts() {
        firstRun.value = TvFirstRunLogic.startLinking(firstRun.value, vaultLocked = false).copy(activeSessionId = "session")
        engine.pairEvent("reopening")
        waitFor("the finishing step") { firstRun.value.activeStep is TvFirstRunStep.Finishing }
    }

    private fun linkFails() {
        engine.failSearch = true
        linkStarts()
        engine.pairEvent("linked")
        waitFor("the failed link") { (firstRun.value.activeStep as? TvFirstRunStep.Finishing)?.failure != null }
        assertEquals("the engine is on B", CHANNEL_B, engine.open)
        settle()
        engine.failSearch = false
    }

    private fun userLeavesTheFailedLink() {
        model.cancelLinkCandidate()
        settle()
        assertEquals(TvAccountMode.Linked, firstRun.value.accountMode)
    }

    @Test
    fun theVaultEventOfAFailedLinkDeletesNothing() {
        engine.vaults += CHANNEL_B
        linkFails()
        assertAllOfA()
    }

    @Test
    fun afterAFailedLinkTheOtherAccountNeverShows() {
        linkFails()
        userLeavesTheFailedLink()
        engine.update()
        settle()
        engine.vaultEvent()
        model.refreshAccountDetails()
        assertAllOfA()
    }

    @Test
    fun afterAFailedLinkTheOtherAccountIsNotMergedIntoTheSavedSettings() {
        linkFails()
        userLeavesTheFailedLink()
        engine.accountEvent()
        assertAllOfA()
    }

    @Test
    fun afterAFailedLinkTheFollowedChannelsOfTheOtherAccountAreNotSaved() {
        linkFails()
        userLeavesTheFailedLink()
        engine.sourcesEvent("c".repeat(64))
        assertAllOfA()
    }

    @Test
    fun aSyncThatRanWhenTheLinkStartedMergesNothingAfterTheRestore() {
        engine.hold = "accountState"
        model.syncFromAccount()
        waitFor("a call on its way") { engine.heldCount == 1 }
        engine.hold = ""
        linkFails()
        userLeavesTheFailedLink()
        engine.open = CHANNEL_A
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        engine.release()
        assertAllOfA()
    }

    @Test
    fun followedChannelsOfTheSavedAccountAreStillSaved() {
        engine.sourcesEvent("d".repeat(64))
        waitFor("the followed channel in the settings file") { Settings.load(castDir).sources.any { it.key == "d".repeat(64) } }
    }

    @Test
    fun aLockAfterAFailedLinkDoesNotShowTheVaultOfTheOtherAccount() {
        linkFails()
        userLeavesTheFailedLink()
        engine.vaults += CHANNEL_B
        model.lockVault()
        waitFor("the lock") { model.vaultStatus.value.locked }
        assertAllOfA()
        assertFalse("channel of B", model.vaultStatus.value.channelKey == CHANNEL_B)
    }

    private fun aVaultOnA() {
        engine.vaults += CHANNEL_A
        engine.update()
        waitFor("the vault of A") { model.vaultStatus.value.configured }
    }

    private fun assertLockedOnA() {
        settle()
        assertTrue("locked", model.vaultStatus.value.locked)
        assertEquals(CHANNEL_A, model.vaultStatus.value.channelKey)
        assertEquals(CHANNEL_A, model.identity.value?.channel)
    }

    @Test
    fun theLockButtonLocksTheScreenWhileALinkRuns() {
        aVaultOnA()
        linkStarts()
        model.lockVault()
        assertLockedOnA()
    }

    @Test
    fun aLockOfTheEngineLocksTheScreenWhileALinkRuns() {
        aVaultOnA()
        linkStarts()
        engine.locked = true
        engine.vaultEvent()
        assertLockedOnA()
        // Only the saved account may open the screen again.
        engine.locked = false
        engine.vaultEvent()
        assertLockedOnA()
    }

    @Test
    fun aLockOfTheEngineLocksTheScreenBeforeTheFirstStatus() {
        aVaultOnA()
        noStatusYet()
        engine.locked = true
        engine.vaultEvent()
        assertLockedOnA()
        engine.release()
        assertLockedOnA()
    }

    @Test
    fun anUnlockForANewLinkAfterAFailedLinkIsAskedOnce() {
        aVaultOnA()
        engine.vaults += CHANNEL_B
        linkFails()
        userLeavesTheFailedLink()
        model.lockVault()
        settle()
        model.startLinkCandidate()
        settle()
        assertFalse("a link beside a locked vault", "pairStart" in engine.calls)
        model.unlockPassphraseVault("made-up words")
        waitFor("the new link") { "pairStart" in engine.calls }
    }

    /** As after the start of the app; each status call waits for the test. */
    @Suppress("UNCHECKED_CAST")
    private fun noStatusYet() {
        engine.hold = "status"
        (TvModel::class.java.getDeclaredField("_status").apply { isAccessible = true }
            .get(model) as MutableStateFlow<Status?>).value = null
    }

    private fun statusAnswersNewestFirst() {
        settle()
        assertTrue("two calls or more", engine.heldCount >= 2)
        while (engine.heldCount > 0) {
            engine.releaseNewest()
            settle()
        }
    }

    @Test
    fun ofTwoVaultEventsBeforeTheFirstStatusTheNewerOneStays() {
        aVaultOnA()
        noStatusYet()
        engine.vaultEvent()
        engine.locked = true
        engine.vaultEvent()
        statusAnswersNewestFirst()
        assertLockedOnA()
    }

    @Test
    fun ofTwoListsOfFollowedChannelsBeforeTheFirstStatusTheNewerOneIsSaved() {
        noStatusYet()
        engine.sourcesEvent("e".repeat(64))
        engine.sourcesEvent("d".repeat(64))
        statusAnswersNewestFirst()
        assertEquals(listOf("d".repeat(64)), Settings.load(castDir).sources.map { it.key })
    }

    @Test
    fun aVaultMadeWhileALinkStartsIsReportedWithItsPassphrase() {
        engine.hold = "vaultSetup"
        model.setupPassphraseVault("made-up words")
        waitFor("a call on its way") { engine.heldCount == 1 }
        linkStarts()
        engine.release()
        waitFor("the message") { !model.vaultError.value.isNullOrBlank() }
        assertTrue(model.vaultError.value, "A vault was made with this passphrase" in model.vaultError.value.orEmpty())
        assertTrue("the watch history file of A", historyFile.isFile)
    }

    @Test
    fun aLateIdentityOfTheOtherAccountIsDroppedAfterTheRestore() {
        engine.hold = "identity"
        model.refreshAccountDetails()
        waitFor("a call on its way") { engine.heldCount == 1 }
        engine.hold = ""
        linkFails()
        engine.release()
        engine.open = CHANNEL_A
        userLeavesTheFailedLink()
        assertAllOfA()
    }

    @Test
    fun aLateVaultStatusOfTheOtherAccountIsDroppedAfterTheRestore() {
        engine.hold = "vaultStatus"
        model.refreshAccountDetails()
        waitFor("a call on its way") { engine.heldCount == 1 }
        engine.hold = ""
        linkFails()
        userLeavesTheFailedLink()
        engine.open = CHANNEL_A
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        settle()
        // The old call is answered only now, with what the engine read while it was on B.
        engine.vaults += CHANNEL_B
        engine.open = CHANNEL_B
        engine.release()
        engine.open = CHANNEL_A
        assertAllOfA()
    }

    @Test
    fun theDetailsFollowAgainOnceTheEngineIsBackOnTheSavedAccount() {
        linkFails()
        userLeavesTheFailedLink()
        engine.open = CHANNEL_A
        engine.vaults += CHANNEL_A
        engine.update()
        waitFor("the vault of A") { model.vaultStatus.value.configured }
        waitFor("the history file is gone") { !historyFile.exists() }
        assertEquals(CHANNEL_A, model.vaultStatus.value.channelKey)
    }

    @Test
    fun beforeTheNodeReopensTheNewIdentityDoesNotShow() {
        linkStarts()
        // The engine took the seed of B; its channel is still A.
        engine.open = CHANNEL_B
        engine.vaults += CHANNEL_B
        model.refreshAccountDetails()
        engine.vaultEvent()
        assertAllOfA()
    }

    @Test
    fun aSuccessfulLinkShowsTheNewAccountAtOnce() {
        engine.vaults += CHANNEL_B
        linkStarts()
        engine.pairEvent("linked")
        // No update of the engine follows: the link itself brings the details.
        waitFor("the vault of B") { model.vaultStatus.value.configured && model.identity.value?.channel == CHANNEL_B }
        assertEquals(CHANNEL_B, model.vaultStatus.value.channelKey)
        assertEquals(CHANNEL_B, model.identity.value?.channel)
        assertEquals(listOf("device-$CHANNEL_B"), model.identity.value?.writers?.map { it.key })
        assertEquals("account-$CHANNEL_B", model.accountSyncStatus.value.accountKey)
        assertEquals(CHANNEL_B, model.settings.value.tracker)
        waitFor("no plain history beside a vault") { !historyFile.exists() }
    }

    @Test
    fun aVaultSetUpOnThisTvStillScrubsItsPlainFiles() {
        model.setupPassphraseVault("made-up words")
        waitFor("the vault") { model.vaultStatus.value.configured }
        waitFor("the history file is gone") { !historyFile.exists() }
        waitFor("the relay is gone from the settings file") { Settings.load(castDir).relayThrough.isEmpty() }
        assertEquals(CHANNEL_A, Settings.load(castDir).tracker)
    }

    @Test
    fun aVaultCannotBeSetUpOnTheOtherAccountOfAFailedLink() {
        linkFails()
        userLeavesTheFailedLink()
        model.setupPassphraseVault("made-up words")
        settle()
        assertFalse("vaultSetup" in engine.calls)
        assertTrue(!model.vaultError.value.isNullOrBlank())
        assertAllOfA()
    }
}
