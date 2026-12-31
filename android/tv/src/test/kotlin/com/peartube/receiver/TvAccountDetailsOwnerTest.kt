package com.peartube.receiver

import android.app.Application
import android.content.Context
import android.os.Looper
import androidx.test.core.app.ApplicationProvider
import com.peartube.app.Entry
import com.peartube.app.Settings
import com.peartube.app.Status
import com.peartube.app.VaultStatus
import com.peartube.app.WatchProgress
import com.peartube.shared.EngineTransport
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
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
import java.security.Security
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

private val CHANNEL_A = "a".repeat(64)
private val CHANNEL_B = "b".repeat(64)

// An engine that has account A or B open. A start opens the account of its settings.
private class TwoAccountEngine : EngineTransport {
    @Volatile var open = CHANNEL_A

    /** The account whose seed is in the vault; null: the open one. A link changes it before the channel. */
    @Volatile var vaultOwner: String? = null

    /** What a vault says about its account; an empty text stands for an engine that does not say it. */
    @Volatile var vaultNamesItsOwner = true

    /** The followed channel in the status; empty: none. */
    @Volatile var follows = ""

    /** The node of a TV without an account: it names no channel. */
    @Volatile var guest = false

    /** How many of the next status calls fail. */
    @Volatile var failStatus = 0

    /** Another device asks to join. */
    @Volatile var joinRequest = false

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

    /** Answers the oldest held call. */
    fun releaseOldest() = answer(held.removeAt(0))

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

    fun pairStatusEvent() = say(JSONObject().put("event", "pair").put("pair", pair()))

    private fun pair() = JSONObject().put("sessionId", "pairing-$open").apply {
        if (joinRequest) put("pendingRequest", JSONObject().put("requestId", "request").put("sasCode", "123456"))
    }

    private fun vault() = (vaultOwner ?: open).let { owner ->
        JSONObject().put("configured", owner in vaults).put("locked", locked && owner in vaults)
            .put("channelKey", if (vaultNamesItsOwner) owner else "")
    }

    private fun status() = JSONObject().put("guest", guest).put("channel", open).put(
        "sources",
        JSONArray().put(JSONObject().put("key", open).put("primary", true).put("writable", true)).apply {
            if (follows.isNotEmpty()) put(JSONObject().put("key", follows).put("kind", "channel"))
        },
    )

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
        if (method == "status" && failStatus > 0) {
            failStatus--
            return say(reply.put("error", "no status"))
        }
        val result: Any = when (method) {
            "start", "status" -> status()
            "identity" -> JSONObject().put("channel", open)
                .put("writers", JSONArray().put(JSONObject().put("key", "device-$open").put("self", true)))
            "vaultStatus", "vaultLock" -> vault()
            "vaultSetup" -> JSONObject().put("vmkHex", "made-up").put("status", vault())
            "vaultUnlock" -> JSONObject().put("status", vault())
            "accountSyncStatus" -> JSONObject().put("open", true).put("accountKey", "account-$open")
            "accountState" -> JSONObject().put("sources", JSONArray().put(JSONObject().put("key", "c".repeat(64))))
                .put("watchHistory", JSONObject().put("film-of-b", JSONObject().put("positionMs", 5_000).put("updatedAt", 2)))
            "pairStatus" -> pair()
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
    private val chapterFile get() = File(castDir, "chapter-furthest.json")
    private var engine = TwoAccountEngine()
    private lateinit var model: TvModel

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

    /** Holds every file write of the TV until the result is counted down. */
    private fun holdTheDisk(): CountDownLatch {
        val gate = CountDownLatch(1)
        val disk = TvModel::class.java.getDeclaredField("diskIo").apply { isAccessible = true }.get(model) as CoroutineDispatcher
        CoroutineScope(disk).launch { gate.await(60, TimeUnit.SECONDS) }
        return gate
    }

    private fun waitFor(what: String, done: () -> Boolean) {
        repeat(1_000) {
            main(1)
            if (done()) return
            Thread.sleep(10)
        }
        throw AssertionError("not reached: $what")
    }

    /** Lets everything end that can end without another act of the test, also file writes on a slow disk. */
    private fun settle() = repeat(40) {
        main(1)
        model.drainChapterFurthestIoForTest()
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
        historyFile.writeText(
            JSONObject().put("film-of-a", WatchProgress("film-of-a", "film-of-a", 60_000, 6_000_000, 1).json()).toString(),
        )
        model = TvModel(ctx, workerOn(engine))
        settle()
        engine.update()
        waitFor("the details of A") { model.pairStatus.value.sessionId == "pairing-$CHANNEL_A" }
        assertAllOfA()
    }

    /** A new process of the app, with a new engine that `prepare` sets up before the app speaks to it. */
    private fun restart(prepare: TwoAccountEngine.() -> Unit) {
        engine = TwoAccountEngine().apply(prepare)
        model = TvModel(ctx, workerOn(engine))
        settle()
    }

    /** The engine finished a link to B, but the TV did not: after a restart it opens A, with the seed of B in the vault. */
    private fun restartOnAWithTheVaultOfB() {
        restart {
            vaultOwner = CHANNEL_B
            vaults += CHANNEL_B
        }
        engine.update()
        waitFor("the vault status") { model.vaultStatus.value.configured }
    }

    private fun assertPlainFilesOfA() {
        settle()
        assertTrue("the watch history file of A", historyFile.isFile && "film-of-a" in historyFile.readText())
        assertEquals("saved relay", listOf("relay-of-a"), Settings.load(castDir).relayThrough)
    }

    private fun savedSources() = Settings.load(castDir).sources.map { it.key }

    private fun watch(key: String) = model.recordWatchProgress(
        Entry.from(JSONObject().put("key", key).put("id", key).put("title", "A film").put("streamUrl", "")),
        positionMs = 70_000,
        durationMs = 6_000_000,
    )

    private fun assertAllOfA(vault: Boolean = false) {
        settle()
        assertTrue("the watch history file of A", historyFile.isFile && "film-of-a" in historyFile.readText())
        assertFalse("a film of B", "film-of-b" in historyFile.readText())
        val saved = Settings.load(castDir)
        assertEquals("saved channel", CHANNEL_A, saved.tracker)
        assertEquals("saved relay", listOf("relay-of-a"), saved.relayThrough)
        assertEquals("saved sources", model.settings.value.sources, saved.sources)
        assertFalse("sources of B", saved.sources.any { it.key == "c".repeat(64) })
        assertEquals("identity", CHANNEL_A, model.identity.value?.channel)
        assertEquals("devices", listOf("device-$CHANNEL_A"), model.identity.value?.writers?.map { it.key })
        assertEquals("vault", vault, model.vaultStatus.value.configured)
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
        assertAllOfA(vault = true)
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
    private fun noStatusYet() {
        engine.hold = "status"
        forgetStatus()
    }

    @Suppress("UNCHECKED_CAST")
    private fun forgetStatus() {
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

    @Test
    fun aLockBeforeAnythingIsKnownHidesTheMarksAndAsksForAnUnlock() {
        chapterFile.writeText("""{"film-of-a":45000}""")
        restart { hold = "status" }
        assertEquals("marks at start", setOf("film-of-a"), model.chapterFurthest.value.keys)
        engine.vaults += CHANNEL_A
        engine.locked = true
        engine.vaultEvent()
        settle()
        assertTrue("locked", model.vaultStatus.value.locked)
        assertEquals("marks", emptyMap<String, Long>(), model.chapterFurthest.value)
        assertTrue("the screen asks for an unlock, not for a new vault", model.vaultStatus.value.configured)
        assertTrue("the marks file", chapterFile.isFile)
        assertPlainFilesOfA()
    }

    /** A lock of B hides the marks of A, which stay in the plain file. */
    private fun aLockOfBHidesTheMarksOfA() {
        chapterFile.writeText("""{"film-of-a":45000}""")
        restart { vaults += CHANNEL_B }
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        linkFails()
        userLeavesTheFailedLink()
        engine.locked = true
        engine.vaultEvent()
        waitFor("the lock") { model.vaultStatus.value.locked }
        settle()
        assertEquals("hidden marks", emptyMap<String, Long>(), model.chapterFurthest.value)
    }

    private fun theEngineIsBackOnAWithoutAVault() {
        engine.open = CHANNEL_A
        engine.update()
        waitFor("no vault on A") { !model.vaultStatus.value.locked }
    }

    private fun assertOldAndNewMarks() {
        assertEquals(setOf("film-of-a", "film-2"), model.chapterFurthest.value.keys)
        assertTrue("the old mark on disk", "film-of-a" in chapterFile.readText())
        assertTrue("the new mark on disk", "film-2" in chapterFile.readText())
    }

    @Test
    fun aLockOfTheOtherAccountLosesNoChapterMarks() {
        aLockOfBHidesTheMarksOfA()
        theEngineIsBackOnAWithoutAVault()
        settle()
        model.recordChapterFurthest("film-2", 50_000L)
        model.persistChapterFurthest()
        settle()
        assertOldAndNewMarks()
    }

    @Test
    fun aMarksFileThatCannotBeReadAfterALockIsNotOverwritten() {
        aLockOfBHidesTheMarksOfA()
        chapterFile.setReadable(false, false)
        assertFalse("this test needs a user whom file permissions bind", chapterFile.canRead())
        theEngineIsBackOnAWithoutAVault()
        settle()
        model.recordChapterFurthest("film-2", 50_000L)
        model.persistChapterFurthest()
        settle()
        chapterFile.setReadable(true)
        assertTrue("the old mark on disk", "film-of-a" in chapterFile.readText())
        model.persistChapterFurthest()
        settle()
        assertOldAndNewMarks()
    }

    @Test
    fun aClearWhileTheMarksAreReadAfterALockKeepsThemCleared() {
        aLockOfBHidesTheMarksOfA()
        val disk = holdTheDisk()
        theEngineIsBackOnAWithoutAVault()
        main(1)
        // The file is read, and the result waits for the main thread.
        disk.countDown()
        model.drainChapterFurthestIoForTest()
        model.clearRecentWatchHistory()
        settle()
        model.persistChapterFurthest()
        settle()
        assertEquals("marks", emptyMap<String, Long>(), model.chapterFurthest.value)
        assertFalse("a cleared mark on disk", chapterFile.isFile && "film-of-a" in chapterFile.readText())
    }

    @Test
    fun theOpenVaultOfTheOtherAccountLeavesTheMarksFileAlone() {
        // With a key store the marks could move into the sealed file.
        TvWatchedMarksKeptTest.FakeKeyStore.down = false
        Security.addProvider(TvWatchedMarksKeptTest.FakeKeyStoreProvider())
        try {
            chapterFile.writeText("""{"film-of-a":45000}""")
            restartOnAWithTheVaultOfB()
            settle()
            assertTrue("the marks file", chapterFile.isFile && "film-of-a" in chapterFile.readText())
            assertEquals("marks", setOf("film-of-a"), model.chapterFurthest.value.keys)
        } finally {
            Security.removeProvider("FakeAndroidKeyStore")
        }
    }

    private fun assertNothingOfBWasImported() {
        assertPlainFilesOfA()
        assertFalse("a film of B on disk", "film-of-b" in historyFile.readText())
        assertEquals("films", setOf("film-of-a"), model.watchHistory.value.keys)
        assertEquals("followed channels on disk", emptyList<String>(), savedSources())
        assertEquals("followed channels", emptyList<String>(), model.settings.value.sources.map { it.key })
    }

    @Test
    fun theAccountOfTheOtherVaultIsNotImportedAfterARestart() {
        restartOnAWithTheVaultOfB()
        engine.accountEvent()
        assertNothingOfBWasImported()
    }

    @Test
    fun theAccountOfTheOtherVaultIsNotImportedBeforeTheVaultIsKnown() {
        restart {
            vaultOwner = CHANNEL_B
            vaults += CHANNEL_B
        }
        engine.accountEvent()
        assertNothingOfBWasImported()
    }

    @Test
    fun theAccountOfTheOwnVaultIsStillImported() {
        aVaultOnA()
        engine.accountEvent()
        waitFor("the film of the account") { "film-of-b" in model.watchHistory.value }
        assertPlainFilesAreRemoved()
    }

    @Test
    fun aCancelledLinkBringsNoPlainFilesBackBesideTheOwnVault() {
        aVaultOnA()
        assertPlainFilesAreRemoved()
        model.startLinkCandidate()
        waitFor("the link") { "pairStart" in engine.calls }
        engine.hold = "vaultStatus"
        model.cancelLinkCandidate()
        settle()
        assertEquals(TvAccountMode.Linked, firstRun.value.accountMode)
        watch("film-2")
        engine.sourcesEvent("d".repeat(64))
        settle()
        assertFalse("a plain history file", historyFile.exists())
        assertEquals("saved relay", emptyList<String>(), Settings.load(castDir).relayThrough)
        assertEquals("saved follows", emptyList<String>(), savedSources())
    }

    @Test
    fun aScrubThatRunsAfterALinkStartedWritesNoPlainSettings() {
        aVaultOnA()
        assertPlainFilesAreRemoved()
        settle()
        val disk = holdTheDisk()
        engine.calls.clear()
        engine.update()
        // The refresh asks for it after it used the vault status.
        waitFor("the queued scrub") { "pairStatus" in engine.calls }
        linkStarts()
        disk.countDown()
        settle()
        assertEquals("saved relay", emptyList<String>(), Settings.load(castDir).relayThrough)
        assertFalse("a plain history file", historyFile.exists())
    }

    @Test
    fun theVaultOfTheOtherAccountDeletesNothingAfterARestart() {
        restartOnAWithTheVaultOfB()
        assertPlainFilesOfA()
    }

    @Test
    fun aVaultEventOfTheOtherAccountDeletesNothingAfterARestart() {
        restart {
            vaultOwner = CHANNEL_B
            vaults += CHANNEL_B
        }
        engine.vaultEvent()
        waitFor("the vault status") { model.vaultStatus.value.configured }
        assertPlainFilesOfA()
    }

    @Test
    fun aSettingsSaveBesideTheVaultOfTheOtherAccountKeepsThePersonalSettings() {
        restart {
            vaultOwner = CHANNEL_B
            vaults += CHANNEL_B
            hold = "vaultStatus"
        }
        // Only the status is known here, so nothing but the settings save can touch the files.
        model.setVaultStatusForTest(VaultStatus(configured = true, channelKey = CHANNEL_B))
        engine.sourcesEvent("d".repeat(64))
        settle()
        assertEquals("in memory", listOf("d".repeat(64)), model.settings.value.sources.map { it.key })
        assertEquals("no new plain data", emptyList<String>(), savedSources())
        assertPlainFilesOfA()
    }

    @Test
    fun progressBesideTheVaultOfTheOtherAccountIsNotWrittenInPlainText() {
        restartOnAWithTheVaultOfB()
        watch("film-2")
        assertPlainFilesOfA()
        assertFalse("new progress on disk", "film-2" in historyFile.readText())
    }

    private fun assertPlainFilesAreRemoved() {
        waitFor("the history file is gone") { !historyFile.exists() }
        waitFor("the relay is gone from the settings file") { Settings.load(castDir).relayThrough.isEmpty() }
    }

    @Test
    fun theOwnVaultStillRemovesThePlainFilesAfterARestart() {
        restart { vaults += CHANNEL_A }
        engine.update()
        assertPlainFilesAreRemoved()
    }

    @Test
    fun theVaultEventOfAStartStillRemovesThePlainFiles() {
        restart { vaults += CHANNEL_A }
        // As at a start of the engine: the event comes before the TV knows any status, and no update follows.
        engine.vaultEvent()
        assertPlainFilesAreRemoved()
    }

    @Test
    fun aVaultReadBeforeALinkPermitsNothingAfterIt() {
        aVaultOnA()
        waitFor("the history file is gone") { !historyFile.exists() }
        linkFails()
        userLeavesTheFailedLink()
        Settings(tracker = CHANNEL_A, relayThrough = listOf("relay-of-a")).save(castDir)
        // Back on A, with the seed of B in the vault, which the TV has not read yet.
        engine.open = CHANNEL_A
        engine.vaultOwner = CHANNEL_B
        engine.hold = "vaultStatus"
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        waitFor("a call on its way") { engine.heldCount > 0 }
        engine.sourcesEvent("d".repeat(64))
        watch("film-2")
        settle()
        assertEquals("nothing is removed", listOf("relay-of-a"), Settings.load(castDir).relayThrough)
        assertEquals("nothing is added", emptyList<String>(), savedSources())
        assertFalse("a plain history file", historyFile.exists())
    }

    @Test
    fun aVaultAnswerFromBeforeALinkDeletesNothingAfterANetworkChange() {
        engine.hold = "vaultStatus"
        model.updateNetworkSettings(lanDiscovery = !model.settings.value.lanDiscovery)
        waitFor("the vault call of the network change") { engine.heldCount == 1 }
        linkFails()
        userLeavesTheFailedLink()
        engine.open = CHANNEL_A
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        waitFor("the vault call of the refresh") { engine.heldCount > 1 }
        // The first call is answered with what was true when it was asked: the vault is the one of A.
        engine.vaults += CHANNEL_A
        engine.releaseOldest()
        settle()
        engine.sourcesEvent("d".repeat(64))
        settle()
        assertEquals(listOf("d".repeat(64)), savedSources())
        assertPlainFilesOfA()
    }

    @Test
    fun noLinkStartsWhileAFinishedLinkWaitsForItsVault() {
        engine.vaults += CHANNEL_B
        linkStarts()
        engine.hold = "vaultStatus"
        engine.pairEvent("linked")
        waitFor("the vault call of the link") { model.settings.value.tracker == CHANNEL_B && engine.heldCount > 0 }
        model.startLinkCandidate()
        model.cancelLinkCandidate()
        settle()
        assertEquals(TvAccountMode.Linked, firstRun.value.accountMode)
        assertFalse("a second link", "pairStart" in engine.calls)
        engine.release()
        waitFor("the vault of B") { model.vaultStatus.value.configured }
        settle()
        model.startLinkCandidate()
        waitFor("a link after it") { "pairStart" in engine.calls }
    }

    @Test
    fun aVaultThatDoesNotNameItsAccountDeletesNothing() {
        restart {
            vaults += CHANNEL_A
            vaultNamesItsOwner = false
        }
        engine.update()
        waitFor("the vault status") { model.vaultStatus.value.configured }
        assertPlainFilesOfA()
    }

    private fun anAccountWithoutASavedChannel() {
        Settings(tracker = "", relayThrough = listOf("relay-of-a")).save(castDir)
        TvPersistedAccountChoice.save(castDir, TvPersistedAccountChoice(TvAccountMode.Standalone))
    }

    @Test
    fun withoutASavedChannelAVaultWithoutANameDeletesNothing() {
        anAccountWithoutASavedChannel()
        restart {
            vaults += CHANNEL_A
            vaultNamesItsOwner = false
        }
        engine.update()
        waitFor("the vault status") { model.vaultStatus.value.configured }
        assertPlainFilesOfA()
    }

    @Test
    fun aFollowWhoseStatusFailedIsSavedByTheNextRefresh() {
        forgetStatus()
        engine.failStatus = 2
        engine.follows = "d".repeat(64)
        // The list to save is the one the engine has at the recovery, not the one of the event.
        engine.sourcesEvent("e".repeat(64))
        settle()
        assertEquals("both status calls failed", 0, engine.failStatus)
        engine.update()
        settle()
        assertEquals(listOf("d".repeat(64)), savedSources())
        engine.calls.clear()
        engine.update()
        settle()
        assertEquals("only the refresh itself reads the status", 1, engine.calls.count { it == "status" })
    }

    @Test
    fun aFollowOfAGuestWhoseStatusFailedIsSavedByTheNextRefresh() {
        Settings().save(castDir)
        TvPersistedAccountChoice.save(castDir, TvPersistedAccountChoice(TvAccountMode.Guest))
        restart {
            guest = true
            open = ""
        }
        engine.update()
        waitFor("the guest node") { model.status.value?.guest == true }
        settle()
        forgetStatus()
        engine.failStatus = 2
        engine.follows = "d".repeat(64)
        engine.sourcesEvent("e".repeat(64))
        settle()
        assertEquals("both status calls failed", 0, engine.failStatus)
        engine.update()
        settle()
        assertEquals(listOf("d".repeat(64)), savedSources())
    }

    @Test
    fun aFollowOnTheOtherAccountIsNotSavedOnceTheTvIsBack() {
        linkFails()
        userLeavesTheFailedLink()
        engine.sourcesEvent("c".repeat(64))
        settle()
        engine.open = CHANNEL_A
        engine.follows = "d".repeat(64)
        engine.update()
        waitFor("the library of A") { model.libraryLoad.value.loaded }
        settle()
        assertEquals(listOf("d".repeat(64)), savedSources())
    }

    @Test
    fun aStatusOfAnEngineWithoutANodeRemovesNoFollows() {
        engine.sourcesEvent("d".repeat(64))
        settle()
        assertEquals("saved before", listOf("d".repeat(64)), savedSources())
        forgetStatus()
        // The first two status calls fail, so the event is missed. The third one finds account A.
        engine.failStatus = 2
        engine.hold = "pairStatus"
        engine.sourcesEvent("e".repeat(64))
        waitFor("the details of A") { engine.heldCount > 0 }
        assertEquals("both status calls failed", 0, engine.failStatus)
        // The node closes before the refresh reads the followed channels.
        engine.open = ""
        engine.calls.clear()
        engine.release()
        settle()
        assertTrue("the followed channels were read", "status" in engine.calls)
        assertEquals(listOf("d".repeat(64)), savedSources())
    }

    private fun assertNoJoinRequestShows() {
        settle()
        assertEquals("request", null, model.pairStatus.value.pendingRequest)
        assertFalse("the approval screen", model.navState.value.overlay == TvOverlay.PairApprove)
    }

    @Test
    fun aJoinRequestWhoseStatusFailedShowsWithoutANewEvent() {
        forgetStatus()
        engine.failStatus = 1
        engine.joinRequest = true
        engine.pairStatusEvent()
        settle()
        assertEquals("request", model.pairStatus.value.pendingRequest?.requestId)
        assertEquals(TvOverlay.PairApprove, model.navState.value.overlay)
    }

    @Test
    fun aJoinRequestThatEndedBeforeTheFirstStatusDoesNotShow() {
        noStatusYet()
        engine.joinRequest = true
        engine.pairStatusEvent()
        engine.joinRequest = false
        engine.pairStatusEvent()
        statusAnswersNewestFirst()
        assertNoJoinRequestShows()
    }

    @Test
    fun aJoinRequestOfTheOtherAccountDoesNotShow() {
        linkFails()
        userLeavesTheFailedLink()
        engine.joinRequest = true
        engine.pairStatusEvent()
        assertNoJoinRequestShows()
    }

    @Test
    fun anUnlockOfTheOtherAccountDoesNotSayThatTheScreenIsOpen() {
        aVaultOnA()
        engine.vaults += CHANNEL_B
        linkFails()
        userLeavesTheFailedLink()
        model.lockVault()
        waitFor("the lock") { model.notice.value == "Vault locked" }
        model.unlockPassphraseVault("made-up words")
        waitFor("the answer") { model.notice.value != "Vault locked" }
        assertFalse(model.notice.value.orEmpty(), model.notice.value == "Vault unlocked")
        assertTrue("locked", model.vaultStatus.value.locked)
    }

    @Test
    fun anUnlockForALinkEndsWithThatLink() {
        anUnlockForANewLinkAfterAFailedLinkIsAskedOnce()
        model.cancelLinkCandidate()
        settle()
        engine.calls.clear()
        model.startLinkCandidate()
        settle()
        assertFalse("a link beside a locked screen", "pairStart" in engine.calls)
    }
}
