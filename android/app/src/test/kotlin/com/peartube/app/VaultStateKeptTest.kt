package com.peartube.app

import android.app.Application
import android.os.Looper
import android.os.SystemClock
import com.peartube.shared.EngineBridge
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.SealedFurthest
import com.peartube.shared.SealedPersonalBlob
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.Security
import java.security.UnrecoverableKeyException
import java.security.cert.Certificate
import java.time.Duration
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.spec.SecretKeySpec
import kotlin.concurrent.thread
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.COROUTINE_SUSPENDED
import kotlin.coroutines.resume

private const val FOLLOWED_AT = 1_700_000_000_000L

/** The channel of this phone, and the one of the account that it links to. */
private const val OWN = "9999999999999999999999999999999999999999999999999999999999999999"
private const val LINKED = "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef"

/** The account of [LINKED]. */
private const val LINKED_ACCOUNT = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"

/**
 * What this phone holds is never lost because the account refused a write, a file is damaged, or the key store
 * failed for a moment. The tests drive the real AppModel on synthetic files.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [VaultStateKeptTest.Engine::class],
    instrumentedPackages = ["com.peartube.shared"],
)
class VaultStateKeptTest {
    /**
     * An engine with an account: [refuse] fails writes ([only] one key), [forget] reports success but stores nothing,
     * [queue] seals writes for later, and [during] runs inside each write, as another device or an account switch would.
     */
    @Implements(value = EngineBridge::class, isInAndroidSdk = false)
    class Engine {
        companion object {
            @Volatile var refuse = false
            @Volatile var only: String? = null
            @Volatile var forget = false
            @Volatile var queue = false
            @Volatile var during: (key: String) -> Unit = {}
            @Volatile var accountKey = "a1".repeat(32)
            /** The vault is open after a link, so the link itself also moves the plain files. */
            @Volatile var openAfterLink = false
            /** Runs inside the first account call of a link. */
            @Volatile var onClaim: () -> Unit = {}
            val claims = AtomicInteger()
            /** The next call of this method gives its answer only when [release] runs. */
            @Volatile var hold: String? = null
            @Volatile var release: (() -> Unit)? = null
            /** An engine that starts with the words of another account, but opens the old one. */
            @Volatile var keepsAccount = false
            /** The channel that an invite links to. */
            @Volatile var invitedChannel = LINKED
            /** The channel of the words that a claim gets. */
            @Volatile var claimedChannel = LINKED
            /** How many engine starts fail from now on. */
            val startsToFail = AtomicInteger()
            /** The channel in the engine's status, when a test needs one. */
            @Volatile var statusChannel: String? = null
            /** The settings of each engine start. */
            val starts = CopyOnWriteArrayList<String>()
            val account = ConcurrentHashMap<String, JSONObject>()
            val writes = CopyOnWriteArrayList<String>()

            fun store(key: String, value: JSONObject) {
                val rev = (account[key]?.getInt("rev") ?: 0) + 1
                account[key] = JSONObject().put("value", value).put("rev", rev).put("ts", System.currentTimeMillis())
            }
        }

        @Implementation
        @Suppress("UNUSED_PARAMETER")
        fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? = when (method) {
            "accountPut" -> {
                val key = params.getString("key")
                val refused = refuse && (only == null || only == key)
                if (!refused && !queue && !forget) store(key, params.getJSONObject("value"))
                during(key)
                if (refused) throw WorkerException("Timed out waiting for account write to index")
                writes += key
                val reply = JSONObject().put("key", key).apply { if (queue) put("queued", true).put("pendingCount", 1) }
                answer(method, reply, continuation)
            }
            "pairJoin" -> {
                if (params.getBoolean("applyNow")) claims.incrementAndGet()
                val reply = JSONObject().put("paired", true).put("masterSeed", "5e".repeat(32))
                    .put("channelKey", invitedChannel).put("accountKey", LINKED_ACCOUNT)
                answer(method, reply, continuation)
            }
            "claimDevice" -> {
                claims.incrementAndGet()
                onClaim()
                answer(method, JSONObject().put("claimed", true).put("channel", claimedChannel), continuation)
            }
            "ensureVault" -> {
                if (accountKey.isEmpty()) throw WorkerException("vault_locked")
                val named = if (accountKey == LINKED_ACCOUNT) LINKED else OWN
                answer(method, JSONObject().put("accountKey", accountKey).put("channelKey", named), continuation)
            }
            "start" -> {
                if (startsToFail.get() > 0 && startsToFail.getAndDecrement() > 0) throw WorkerException("no network")
                val settings = params.getJSONObject("settings")
                if (!keepsAccount && (settings.has("mnemonic") || params.has("masterSeed"))) accountKey = LINKED_ACCOUNT
                JSONObject().also { starts += settings.toString() }
            }
            "vaultStatus" -> if (openAfterLink) {
                JSONObject().put("configured", true).put("locked", false).put("channelKey", LINKED)
            } else {
                throw WorkerException("not in this test: $method")
            }
            "status" -> JSONObject().put("channel", statusChannel ?: throw WorkerException("not in this test: $method"))
            "accountSyncStatus" -> answer(method, JSONObject().put("open", true).put("accountKey", accountKey), continuation)
            "accountState" -> JSONObject().put("raw", JSONObject(account as Map<*, *>)).put("tombstones", JSONObject())
            else -> throw WorkerException("not in this test: $method")
        }

        private fun answer(method: String, reply: JSONObject, continuation: Continuation<Any?>): Any {
            if (hold != method) return reply
            hold = null
            release = { continuation.resume(reply) }
            return COROUTINE_SUSPENDED
        }
    }

    /** Stands in for the Android key store, which Robolectric lacks: one fixed key, or a failure while [down]. */
    class FakeKeyStore : KeyStoreSpi() {
        companion object { @Volatile var down = false }

        override fun engineGetKey(alias: String?, password: CharArray?): Key =
            if (down) throw UnrecoverableKeyException("the key store is busy") else SecretKeySpec(ByteArray(32) { 7 }, "AES")
        override fun engineGetCertificateChain(alias: String?): Array<Certificate>? = null
        override fun engineGetCertificate(alias: String?): Certificate? = null
        override fun engineGetCreationDate(alias: String?): Date? = null
        override fun engineSetKeyEntry(alias: String?, key: Key?, password: CharArray?, chain: Array<out Certificate>?) {}
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: Certificate?) {}
        override fun engineDeleteEntry(alias: String?) {}
        override fun engineAliases(): Enumeration<String> = Collections.emptyEnumeration()
        override fun engineContainsAlias(alias: String?) = false
        override fun engineSize() = 0
        override fun engineIsKeyEntry(alias: String?) = false
        override fun engineIsCertificateEntry(alias: String?) = false
        override fun engineGetCertificateAlias(cert: Certificate?): String? = null
        override fun engineStore(stream: OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: InputStream?, password: CharArray?) {}
    }

    class FakeKeyStoreProvider : Provider("FakeAndroidKeyStore", 1.0, "test") {
        init { put("KeyStore.AndroidKeyStore", FakeKeyStore::class.java.name) }
    }

    private val app get() = RuntimeEnvironment.getApplication()
    private val dir get() = app.filesDir
    private val models = ArrayList<AppModel>()
    private val channel = "ab".repeat(32)
    private val relay = "cd".repeat(32)

    @Before
    fun vaultOnThisPhone() {
        Engine.refuse = false
        Engine.only = null
        Engine.forget = false
        Engine.queue = false
        Engine.during = {}
        Engine.accountKey = "a1".repeat(32)
        Engine.openAfterLink = false
        Engine.onClaim = {}
        Engine.claims.set(0)
        Engine.hold = null
        Engine.release = null
        Engine.keepsAccount = false
        Engine.claimedChannel = LINKED
        Engine.invitedChannel = LINKED
        Engine.startsToFail.set(0)
        Engine.statusChannel = null
        Engine.starts.clear()
        Engine.account.clear()
        Engine.writes.clear()
        file("settings.json").writeText("""{"tracker":"$OWN"}""")
        FakeKeyStore.down = false
        Security.addProvider(FakeKeyStoreProvider())
        File(app.noBackupFilesDir, "node").mkdirs()
        File(app.noBackupFilesDir, "node/vault.enc").writeText("{}")
    }

    @After
    fun closeModels() {
        models.toList().forEach(::shutDown)
        Security.removeProvider("FakeAndroidKeyStore")
    }

    // The time that a follow carries into the account.

    /** A creator that this phone has followed since [FOLLOWED_AT]. */
    private val creator = JSONObject().put("id", "UC1").put("source", "youtube").put("name", "A")
        .put("url", "https://a.example").put("followed", true).put("followedAt", FOLLOWED_AT)

    private fun followTime() = Engine.account["discover:youtube:UC1"]?.getJSONObject("value")?.getLong("addedAt")

    /** Runs [block] with the address of an HTTP server that answers every request with [reply]. */
    private fun replying(reply: JSONObject, block: (url: String) -> Unit) {
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
            val body = reply.toString()
            thread(isDaemon = true) {
                while (true) {
                    val socket = runCatching { server.accept() }.getOrNull() ?: break
                    runCatching {
                        socket.use {
                            val input = it.getInputStream().bufferedReader()
                            var length = 0
                            while (true) {
                                val line = input.readLine().orEmpty()
                                if (line.isEmpty()) break
                                if (line.startsWith("Content-Length:", true)) length = line.substringAfter(':').trim().toInt()
                            }
                            repeat(length) { input.read() }
                            val head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n" +
                                "Content-Length: ${body.length}\r\nConnection: close\r\n\r\n"
                            it.getOutputStream().write((head + body).toByteArray())
                        }
                    }
                }
            }
            block("http://127.0.0.1:${server.localPort}")
        }
    }

    @Test
    fun aTapOnFollowSendsTheTimeOfTheTap() {
        // Like the engine: a creator that it still lists keeps its old follow time.
        replying(JSONObject().put("creator", creator).put("creators", JSONArray().put(creator))) { url ->
            val model = unlocked()
            settle()
            model.status.value = Status.from(JSONObject().put("apiUrl", url))
            // Robolectric gives com.peartube.shared, which dates the follow, this clock.
            val tappedAt = SystemClock.uptimeMillis()
            model.followDiscoverCreator("https://a.example")
            until("the follow reaches the account") { followTime() != null }
            assertTrue("sent the time ${followTime()}, not that of the tap", followTime()!! in tappedAt..SystemClock.uptimeMillis())
        }
    }

    @Test
    fun aFollowThatMovesIntoTheAccountKeepsItsTime() {
        plainShelvesAndSettings()
        val model = AppModel(app).also { models += it }
        model.discoverCreators.value = listOf(DiscoverCreator.from(creator))
        setLocked(model, false)
        until("the follow reaches the account") { followTime() != null }
        assertEquals(FOLLOWED_AT, followTime())
    }

    // Moving the plain files into the account.

    private fun plainShelvesAndSettings() {
        file("visited-shelves.json").writeText("""[{"peer":"anna","folderCount":3,"visitedAt":1000}]""")
        file("settings.json").writeText(
            """{"tracker":"$OWN","sources":[{"key":"$channel","kind":"channel","alias":"A"}],"relayThrough":["$relay"],"bootstrap":[]}""",
        )
    }

    private val localKeys = listOf("source:$channel", "shelf:anna", "prefs:network")

    private fun assertInAccount() {
        until("the account holds each local item") { localKeys.all(Engine.account::containsKey) }
        assertEquals(channel, Engine.account["source:$channel"]!!.getJSONObject("value").getString("key"))
        assertEquals(relay, Engine.account["prefs:network"]!!.getJSONObject("value").getJSONArray("relayThrough").getString(0))
    }

    private fun relock(model: AppModel) {
        setLocked(model, true)
        settle()
        setLocked(model, false)
        settle()
    }

    @Test
    fun aRefusedAccountWriteIsSentAgainAtTheNextUnlock() {
        plainShelvesAndSettings()
        Engine.refuse = true
        val model = unlocked()
        settle()
        Engine.refuse = false
        relock(model)
        assertInAccount()
    }

    @Test
    fun aRefusedAccountWriteSurvivesARestartAndIsSentOnce() {
        plainShelvesAndSettings()
        Engine.refuse = true
        val first = unlocked()
        settle()
        shutDown(first)
        Engine.refuse = false
        val second = unlocked()
        assertInAccount()
        settle()
        relock(second)
        assertEquals("each item is written once", localKeys.sorted(), Engine.writes.filter { it in localKeys }.sorted())
    }

    @Test
    fun onlyTheRefusedItemStaysOnThePhone() {
        plainShelvesAndSettings()
        Engine.refuse = true
        Engine.only = "source:$channel"
        val model = unlocked()
        until("the other items reach the account") { Engine.account.size == 2 }
        settle()
        assertFalse("the shelves moved", file("visited-shelves.json").exists())
        assertFalse("the network settings moved", relay in file("settings.json").readText())
        assertTrue("the refused source stays", channel in file("settings.json").readText())
        model.setCacheLimit(7)
        assertTrue("another settings save keeps it", channel in file("settings.json").readText())
        Engine.refuse = false
        relock(model)
        assertInAccount()
        assertEquals(localKeys.sorted(), Engine.writes.filter { it in localKeys }.sorted())
        until("the source leaves the file") { channel !in file("settings.json").readText() }
    }

    @Test
    fun anAccountWriteThatDoesNotReadBackKeepsTheLocalItem() {
        plainShelvesAndSettings()
        Engine.forget = true
        val model = unlocked()
        settle()
        Engine.forget = false
        relock(model)
        assertInAccount()
    }

    // Two devices change the same entry. This phone visited the shelf at 1000.

    private fun shelfAt(visitedAt: Long) =
        JSONObject().put("peer", "anna").put("label", "anna").put("folderCount", 9).put("visitedAt", visitedAt)

    private fun accountShelf() = Engine.account["shelf:anna"]!!.getJSONObject("value").getLong("visitedAt")

    /** Another device writes [visitedAt] while this phone's own write of the same shelf does not land. */
    private fun otherDeviceWritesDuringOurs(visitedAt: Long): AppModel {
        plainShelvesAndSettings()
        val shelves = file("visited-shelves.json").readText()
        Engine.during = { key -> if (key == "shelf:anna") Engine.store(key, shelfAt(visitedAt)) }
        val model = unlocked()
        settle()
        assertEquals("the other device's value is in the account", visitedAt, accountShelf())
        assertTrue("our entry is still on the phone", file("visited-shelves.json").exists())
        assertEquals(shelves, file("visited-shelves.json").readText())
        Engine.during = {}
        Engine.refuse = false
        Engine.queue = false
        return model
    }

    private fun assertOurShelfArrives(model: AppModel) {
        relock(model)
        assertEquals("our newer entry reaches the account", 1_000L, accountShelf())
        assertFalse("and then leaves the phone", file("visited-shelves.json").exists())
    }

    @Test
    fun aRefusedWriteIsNotConfirmedByAnotherDevicesChange() {
        Engine.store("shelf:anna", shelfAt(500L))
        Engine.refuse = true
        assertOurShelfArrives(otherDeviceWritesDuringOurs(700L))
    }

    @Test
    fun aRefusedWriteIsNotConfirmedByAnotherDevicesNewRecord() {
        Engine.refuse = true
        assertOurShelfArrives(otherDeviceWritesDuringOurs(700L))
    }

    @Test
    fun aQueuedWriteIsNotConfirmedByAnotherDevicesChange() {
        Engine.store("shelf:anna", shelfAt(500L))
        Engine.queue = true
        assertOurShelfArrives(otherDeviceWritesDuringOurs(700L))
    }

    @Test
    fun aRetryDoesNotReplaceANewerValueOfAnotherDevice() {
        Engine.refuse = true
        val model = otherDeviceWritesDuringOurs(700L)
        Engine.store("shelf:anna", shelfAt(2_000L))
        relock(model)
        assertEquals("the newer value stays", 2_000L, accountShelf())
        assertFalse("our older entry was not sent", "shelf:anna" in Engine.writes)
    }

    /** A source has no time of its own, so nothing shows that this phone's name for it is the newer one. */
    @Test
    fun aRetryDoesNotRenameASourceThatAnotherDeviceNamed() {
        plainShelvesAndSettings()
        val key = "source:$channel"
        Engine.refuse = true
        Engine.during = { if (it == key) Engine.store(it, JSONObject().put("key", channel).put("kind", "channel").put("alias", "B")) }
        val model = unlocked()
        settle()
        assertTrue("our source is still on the phone", channel in file("settings.json").readText())
        Engine.during = {}
        Engine.refuse = false
        relock(model)
        assertEquals("the other device's name stays", "B", Engine.account[key]!!.getJSONObject("value").getString("alias"))
        assertTrue("the other items are sent", "prefs:network" in Engine.writes)
    }

    @Test
    fun anAccountSwitchDuringTheMoveMovesNothing() {
        plainShelvesAndSettings()
        // The first account holds the shelf already. The second one holds an older shelf and other settings.
        Engine.store("shelf:anna", shelfAt(1_000L))
        Engine.during = { key ->
            if (key == "source:$channel") {
                Engine.accountKey = "b2".repeat(32)
                Engine.account.clear()
                repeat(3) { Engine.store("shelf:anna", shelfAt(500L)) }
                repeat(3) { Engine.store(key, JSONObject().put("key", channel).put("kind", "channel").put("alias", "")) }
            }
        }
        val model = unlocked()
        settle()
        assertTrue("the shelf stays on the phone", file("visited-shelves.json").exists())
        assertTrue("the source stays on the phone", channel in file("settings.json").readText())
        Engine.during = {}
        assertOurShelfArrives(model)
        assertInAccount()
    }

    /** The account cleans values, so an accepted write may read back as a different value. */
    @Test
    fun anAcceptedWriteThatTheAccountCleanedIsConfirmed() {
        plainShelvesAndSettings()
        Engine.during = { if (it == "source:$channel") Engine.account[it]!!.getJSONObject("value").put("alias", "cleaned") }
        unlocked()
        until("the source leaves the file") { channel !in file("settings.json").readText() }
    }

    @Test
    fun nothingIsStrippedWhileTheKeyStoreAndTheAccountBothFail() {
        plainShelvesAndSettings()
        Engine.refuse = true
        FakeKeyStore.down = true
        val first = unlocked()
        settle()
        shutDown(first)
        Engine.refuse = false
        FakeKeyStore.down = false
        unlocked()
        assertInAccount()
    }

    @Test
    fun confirmedItemsLeaveNoPlainCopy() {
        plainShelvesAndSettings()
        file("watch-history.json").writeText(historyJson("old" to 60_000L).toString())
        file("recent-watches.json").writeText(RecentWatchStoreLogic.toJsonString(listOf(recent("old"))))
        unlocked()
        assertInAccount()
        until("the plain files go") {
            listOf("visited-shelves.json", "watch-history.json", "recent-watches.json").none { file(it).exists() } &&
                channel !in file("settings.json").readText()
        }
        assertEquals("nothing is set aside", emptyList<String>(), dir.list()!!.filter { "corrupt" in it })
    }

    // Linking this phone to the account of another channel.

    private val movedKeys = listOf("source:$channel", "shelf:anna", "watch:old", "discover:youtube:UC1", "soulseek:config")

    /** Enters 12 words on a phone with a shelf, a watched title, follows, a queue, Soulseek and network settings. */
    private fun enterWords(titles: Boolean = true, again: Boolean = false): AppModel {
        if (!again) {
            plainShelvesAndSettings()
            file("watch-history.json").writeText(history)
            musicStore().save(queue(1, 1_000L))
        }
        val model = AppModel(app).also { models += it }
        if (titles) model.entries.value = listOf(entry("mine"))
        model.soulseekSettings.value = SoulseekPeerSettings(username = "anna", passwordSet = true)
        model.discoverCreators.value = listOf(DiscoverCreator.from(creator))
        model.vaultStatus.value = VaultStatus(configured = true, locked = false, channelKey = OWN)
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        settle()
        return model
    }

    private fun link(yes: Boolean, again: Boolean = false): AppModel {
        val model = enterWords(again = again)
        Engine.starts.clear()
        Engine.claims.set(0)
        model.resolveLocalMigration(importLocalItems = yes)
        until("the link ends") { !model.pairBusy.value && Engine.claims.get() > 0 }
        settle()
        assertEquals(LINKED, model.settings.value.tracker)
        return model
    }

    private fun assertNothingSent() = assertEquals("nothing is sent", emptyList<String>(), Engine.writes.toList())

    private fun assertStillOnThePhone(model: AppModel) {
        assertTrue("the shelf", "anna" in file("visited-shelves.json").readText())
        assertTrue("the watched title", "old" in model.watchHistory.value)
        assertTrue("the network settings", relay in file("settings.json").readText())
        assertTrue("the follow", dir.listFiles()!!.any { it.isFile && channel in it.readText() })
    }

    @Test
    fun aDeclinedImportSendsNothingWithAnOpenVault() {
        Engine.openAfterLink = true
        val model = link(yes = false)
        assertNothingSent()
        assertStillOnThePhone(model)
        assertTrue("the engine starts without the declined follows", Engine.starts.isNotEmpty() && Engine.starts.none { channel in it })
    }

    @Test
    fun aDeclinedImportSendsNothingAfterARestart() {
        shutDown(link(yes = false))
        val again = unlocked()
        settle()
        relock(again)
        assertNothingSent()
        assertStillOnThePhone(again)
        assertFalse("the engine is not given the declined follows", again.settings.value.sources.any { it.key == channel })
    }

    @Test
    fun aKillBeforeTheAnswerSendsNothing() {
        val model = enterWords(titles = false)
        assertTrue("a phone without its own titles is asked too", model.pendingLocalMigration.value != null)
        shutDown(model)
        assertEquals(0, Engine.claims.get())
        assertNothingSent()
    }

    /** The engine sends the follows that it starts with, so a start after this kill must not have them. */
    @Test
    fun aKillDuringADeclinedLinkSendsNothing() {
        val atClaim = CopyOnWriteArrayList<String>()
        Engine.onClaim = { atClaim += file("settings.json").readText() }
        shutDown(link(yes = false))
        file("settings.json").writeText(atClaim.first())
        val again = AppModel(app).also { models += it }
        assertFalse("the next start has no declined follows", again.settings.value.sources.any { it.key == channel })
        call(again, "updateVaultStatus", VaultStatus(configured = true, locked = false, channelKey = LINKED), false, -1L)
        settle()
        assertNothingSent()
        assertStillOnThePhone(again)
    }

    private fun assertFollowIsBack(model: AppModel) {
        assertEquals("the app has the follow once", 1, model.settings.value.sources.count { it.key == channel })
        assertTrue("the settings file has the follow", channel in file("settings.json").readText())
    }

    /** The link did not happen, so the phone's own vault gets what the phone holds, as if nobody had asked. */
    private fun assertOwnVaultGetsEverything(model: AppModel) {
        assertNothingSent()
        setLocked(model, false)
        assertInAccount()
        until("the watched title arrives") { Engine.account.containsKey("watch:old") }
        call(model, "syncMusicStateToAccount", queue(1, 2_000L))
        until("the queue arrives") { "music:state" in Engine.writes }
    }

    /** Says "no", and then the engine cannot start. It is still on the account of before. */
    private fun failedLink(): AppModel {
        val model = enterWords()
        Engine.startsToFail.set(1)
        model.resolveLocalMigration(importLocalItems = false)
        until("the link fails") { !model.pairBusy.value && Engine.startsToFail.get() == 0 }
        settle()
        assertEquals("the phone stays on its channel", OWN, model.settings.value.tracker)
        return model
    }

    /** Says "no", and the app is killed inside the first account call: the files are those of that moment. */
    private fun killedLink() {
        val names = listOf("settings.json", "link-answer.json")
        val atClaim = ConcurrentHashMap<String, String>()
        Engine.onClaim = {
            if (atClaim.isEmpty()) names.filter { file(it).exists() }.forEach { atClaim[it] = file(it).readText() }
        }
        shutDown(link(yes = false))
        for (name in names) atClaim[name]?.let { file(name).writeText(it) } ?: file(name).delete()
        Engine.accountKey = "a1".repeat(32)
        Engine.starts.clear()
    }

    @Test
    fun aFailedLinkAfterANoLosesNothing() {
        val model = failedLink()
        assertFollowIsBack(model)
        shutDown(model)
        val again = AppModel(app).also { models += it }
        settle()
        assertFollowIsBack(again)
        assertOwnVaultGetsEverything(again)
    }

    @Test
    fun aKillBeforeTheAccountChangesLosesNothing() {
        killedLink()
        val again = AppModel(app).also { models += it }
        settle()
        assertFollowIsBack(again)
        assertTrue("the engine gets the follow", channel in Engine.starts.last())
        assertOwnVaultGetsEverything(again)
    }

    @Test
    fun aKillAfterTheAccountChangedSendsNothing() {
        killedLink()
        Engine.accountKey = "b2".repeat(32)
        // A half-done claim: the new seed is saved, and the status still names the old channel.
        Engine.statusChannel = OWN
        val again = AppModel(app).also { models += it }
        settle()
        call(again, "updateVaultStatus", VaultStatus(configured = true, locked = false, channelKey = LINKED), false, -1L)
        settle()
        assertTrue("the engine starts without the declined follow", Engine.starts.isNotEmpty() && Engine.starts.none { channel in it })
        assertFalse("the old channel in the status brings no follow back", again.settings.value.sources.any { it.key == channel })
        assertNothingSent()
        assertStillOnThePhone(again)
    }

    @Test
    fun aFinishedNoStaysAfterARestart() {
        shutDown(link(yes = false))
        Engine.starts.clear()
        val again = AppModel(app).also { models += it }
        settle()
        assertFalse("the follow does not come back", again.settings.value.sources.any { it.key == channel })
        assertTrue("nor to the engine", Engine.starts.isNotEmpty() && Engine.starts.none { channel in it })
        assertTrue("a finished link keeps no older answer", dir.listFiles()!!.none { it.isFile && "\"before\"" in it.readText() })
    }

    @Test
    fun aYesAfterAFailedNoSendsTheFollowTheShelfAndTheTitleOnce() {
        shutDown(failedLink())
        Engine.openAfterLink = true
        link(yes = true, again = true)
        until("the account holds each item") { (movedKeys + "prefs:network").all(Engine.account::containsKey) }
        for (key in listOf("source:$channel", "shelf:anna", "watch:old")) {
            assertEquals("$key is sent once", 1, Engine.writes.count { it == key })
        }
    }

    @Test
    fun aSecondLinkToTheSameAccountKeepsTheNo() {
        shutDown(link(yes = false))
        val again = unlocked()
        settle()
        Engine.statusChannel = LINKED
        again.status.value = Status.from(JSONObject().put("channel", LINKED))
        again.joinDeviceWithInvite("PT-synthetic", "Phone")
        until("the invite is read") { !again.pairBusy.value }
        settle()
        assertNothingSent()
        assertTrue("the person is asked again", again.pendingLocalMigration.value != null)
        again.resolveLocalMigration(importLocalItems = false)
        until("the link ends") { !again.pairBusy.value }
        settle()
        relock(again)
        assertNothingSent()
    }

    @Test
    fun aMoveThatRunsWhenTheLinkStartsSendsNothingToTheNewAccount() {
        val model = enterWords()
        Engine.claims.set(0)
        Engine.hold = "accountPut"
        setLocked(model, false)
        until("the first write waits") { Engine.release != null }
        // From the first claim on, each write is one that reaches the new account.
        Engine.onClaim = { if (Engine.claims.get() == 1) Engine.writes.clear() }
        model.resolveLocalMigration(importLocalItems = false)
        settle()
        Engine.release!!.invoke()
        until("the link ends") { !model.pairBusy.value && Engine.claims.get() > 0 }
        settle()
        assertNothingSent()
    }

    /** Says "no", and the link must stop before the first account call with the follow still in the settings. */
    private fun assertStopsBeforeTheClaim(prepare: () -> Unit) {
        val model = enterWords()
        Engine.claims.set(0)
        prepare()
        model.resolveLocalMigration(importLocalItems = false)
        until("the link ends") { !model.pairBusy.value }
        settle()
        assertEquals("the engine is not asked to change the account", 0, Engine.claims.get())
        assertTrue("the person sees an error", !model.error.value.isNullOrBlank())
        assertFollowIsBack(model)
    }

    @Test
    fun aNoWithoutAReadableAccountStopsTheLink() = assertStopsBeforeTheClaim { Engine.accountKey = "" }

    /** A folder with this name lets the write pass and the rename fail, which Android only logs. */
    @Test
    fun anAnswerThatDidNotReachTheDiskStopsTheLink() = assertStopsBeforeTheClaim {
        file("link-answer.json").mkdir()
        file("link-answer.json/entry").writeText("x")
    }

    @Test
    fun aLinkThatOpensTheOldAccountIsUndone() {
        Engine.keepsAccount = true
        val model = enterWords()
        answerAndFail(model, yes = false)
        shutDown(model)
        val again = AppModel(app).also { models += it }
        settle()
        assertFollowIsBack(again)
        assertEquals("the phone is on its own channel", OWN, again.settings.value.tracker)
        assertOwnVaultGetsEverything(again)
    }

    private fun answerAndFail(model: AppModel, yes: Boolean) {
        model.error.value = null
        model.resolveLocalMigration(importLocalItems = yes)
        until("the link ends") { !model.pairBusy.value }
        settle()
        assertTrue("the person sees an error", !model.error.value.isNullOrBlank())
        assertTrue("no message of success", model.notice.value != "Linked to account")
    }

    /** Declined for one account, then "yes" for a third one, which fails. The first account must still get nothing. */
    private fun aFailedYesKeepsTheNo(prepare: () -> Unit) {
        shutDown(link(yes = false))
        val again = enterWords(again = true)
        Engine.claimedChannel = "cd".repeat(32)
        prepare()
        answerAndFail(again, yes = true)
        Engine.accountKey = LINKED_ACCOUNT
        assertEquals("the phone stays with the first account", LINKED, again.settings.value.tracker)
        relock(again)
        call(again, "syncMusicStateToAccount", queue(1, 2_000L))
        settle()
        assertNothingSent()
    }

    @Test
    fun aYesThatFailsWithoutAReadableAccountKeepsTheNo() = aFailedYesKeepsTheNo {
        Engine.accountKey = ""
        Engine.startsToFail.set(1)
    }

    @Test
    fun aYesThatDoesNotOpenItsAccountKeepsTheNo() = aFailedYesKeepsTheNo { Engine.keepsAccount = true }

    /** The sheet can be closed while a link runs, and then a second link can start. */
    @Test
    fun aLinkThatEndsDuringAnotherOneKeepsTheNo() {
        val model = enterWords()
        val question = model.pendingLocalMigration.value!!
        Engine.hold = "ensureVault"
        model.resolveLocalMigration(importLocalItems = false)
        until("the first link waits for the engine") { Engine.release != null }
        val endFirst = Engine.release!!
        Engine.release = null
        model.closeLinkDeviceSheet()
        Engine.claimedChannel = "cd".repeat(32)
        Engine.hold = "claimDevice"
        model.pendingLocalMigration.value = question
        model.resolveLocalMigration(importLocalItems = true)
        settle()
        endFirst()
        until("the second link waits for the engine") { Engine.release != null }
        settle()
        Engine.startsToFail.set(1)
        Engine.release!!.invoke()
        until("the second link fails") { !model.pairBusy.value && Engine.startsToFail.get() == 0 }
        settle()
        assertEquals("the phone stays with the first account", LINKED, model.settings.value.tracker)
        relock(model)
        call(model, "syncMusicStateToAccount", queue(1, 2_000L))
        settle()
        assertNothingSent()
    }

    @Test
    fun theWordsEnteredAgainAfterAKillFinishTheLink() {
        killedLink()
        // Killed after the new seed was saved, and before the new channel was.
        Engine.accountKey = LINKED_ACCOUNT
        shutDown(link(yes = false, again = true))
        assertFalse("the link is finished", "\"before\"" in savedAnswer())
        val again = AppModel(app).also { models += it }
        settle()
        assertEquals("the next start does not undo it", LINKED, again.settings.value.tracker)
    }

    private fun savedAnswer(): String {
        assertTrue("the answer is on disk", file("link-answer.json").exists())
        return file("link-answer.json").readText()
    }

    @Test
    fun aSecondNoThatFailsLeavesTheFirstAnswerAsItWas() {
        shutDown(link(yes = false))
        val first = savedAnswer()
        val again = enterWords(again = true)
        Engine.startsToFail.set(1)
        answerAndFail(again, yes = false)
        assertEquals(first, savedAnswer())
    }

    @Test
    fun aLaterNetworkChangeDoesNotSendTheDeclinedOnes() {
        val model = link(yes = false)
        val now = model.settings.value
        call(model, "syncSettingsDiffToAccount", now, now.copy(bootstrap = listOf("192.0.2.1:49737")))
        settle()
        assertFalse("the old relay is not sent", "prefs:network" in Engine.writes)
        call(model, "syncSettingsDiffToAccount", now, now.copy(relayThrough = listOf("ee".repeat(32))))
        until("settings without the old ones are sent") { "prefs:network" in Engine.writes }
    }

    @Test
    fun aDeclinedQueueIsNotSentButANewOneIs() {
        val model = link(yes = false)
        call(model, "syncMusicStateToAccount", queue(1, 2_000L))
        settle()
        assertFalse("the old queue is not sent", "music:state" in Engine.writes)
        call(model, "syncMusicStateToAccount", queue(2, 3_000L))
        until("a new queue is sent") { "music:state" in Engine.writes }
    }

    @Test
    fun anAcceptedImportSendsEverything() {
        Engine.openAfterLink = true
        val model = link(yes = true)
        until("the account holds each item") { (movedKeys + "prefs:network").all(Engine.account::containsKey) }
        call(model, "syncMusicStateToAccount", queue(1, 2_000L))
        until("the queue is sent") { "music:state" in Engine.writes }
    }

    @Test
    fun aPhoneThatHoldsNothingIsNotAsked() = replying(JSONObject().put("creators", JSONArray())) { url ->
        val model = unlocked()
        model.status.value = Status.from(JSONObject().put("apiUrl", url))
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        until("the link ends") { !model.pairBusy.value && Engine.claims.get() > 0 }
        assertEquals(null, model.pendingLocalMigration.value)
    }

    @Test
    fun aCancelledInviteThatIsApprovedAfterANoChangesNothing() = replying(JSONObject().put("creators", JSONArray())) { url ->
        val model = unlocked()
        model.status.value = Status.from(JSONObject().put("apiUrl", url))
        Engine.hold = "pairJoin"
        model.joinDeviceWithInvite("PT-synthetic", "Phone")
        until("the invite waits for its approval") { Engine.release != null }
        val claimsOfTheInvite = Engine.claims.get()
        model.closeLinkDeviceSheet()
        model.entries.value = listOf(entry("mine"))
        model.watchHistory.value = mapOf("old" to WatchProgress("old", "id:old", 1_000L, 60_000L, 5_000L))
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        until("the words ask") { model.pendingLocalMigration.value != null }
        model.resolveLocalMigration(importLocalItems = false)
        until("the link ends") { !model.pairBusy.value }
        settle()
        assertEquals("the words link the phone", LINKED, model.settings.value.tracker)
        val claimsBefore = Engine.claims.get()
        Engine.release!!.invoke()
        settle()
        assertEquals("the late approval claims nothing", claimsBefore, Engine.claims.get())
        assertNothingSent()
        assertEquals("the cancelled invite asks nothing", null, model.pendingLocalMigration.value)
        assertEquals("the approval alone changes no account", 0, claimsOfTheInvite)
    }

    @Test
    fun aLinkThatIsGivenUpBeforeItsAnswerIsSavedChangesNothing() = replying(JSONObject().put("creators", JSONArray())) { url ->
        val model = unlocked()
        settle()
        model.status.value = Status.from(JSONObject().put("apiUrl", url))
        Engine.hold = "accountSyncStatus"
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        until("the link reads the account") { Engine.release != null }
        model.closeLinkDeviceSheet()
        Engine.release!!.invoke()
        settle()
        assertEquals("no claim", 0, Engine.claims.get())
        assertFalse("no answer is saved", file("link-answer.json").exists())
        assertEquals("the phone stays on its channel", OWN, model.settings.value.tracker)
    }

    /** A phone with something to ask about, whose invite waits for the approval on the other device. */
    private fun waitingInvite(): AppModel {
        val model = enterWords()
        model.dismissLocalMigration()
        Engine.hold = "pairJoin"
        model.joinDeviceWithInvite("PT-synthetic", "Phone")
        until("the invite waits for its approval") { Engine.release != null }
        return model
    }

    @Test
    fun aCancelledInviteDoesNotReplaceTheQuestionOfTheWords() {
        Engine.invitedChannel = "cd".repeat(32)
        val model = waitingInvite()
        model.closeLinkDeviceSheet()
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        until("the words ask") { model.pendingLocalMigration.value != null }
        val question = model.pendingLocalMigration.value
        Engine.release!!.invoke()
        settle()
        assertEquals("the question is still the one of the words", question, model.pendingLocalMigration.value)
        model.resolveLocalMigration(importLocalItems = true)
        until("the link ends") { !model.pairBusy.value }
        settle()
        assertEquals("the words' account is linked", LINKED, model.settings.value.tracker)
    }

    @Test
    fun aCancelledInviteThatIsApprovedLateShowsNothing() {
        val model = waitingInvite()
        model.closeLinkDeviceSheet()
        Engine.release!!.invoke()
        settle()
        assertEquals("no question", null, model.pendingLocalMigration.value)
        assertEquals("no error", null, model.pairError.value)
        assertEquals("no claim", 0, Engine.claims.get())
        assertEquals("the phone stays on its channel", OWN, model.settings.value.tracker)
    }

    @Test
    fun anInviteThatIsApprovedInTheBackgroundStillLinks() {
        val model = waitingInvite()
        model.onBackground()
        Engine.release!!.invoke()
        until("the invite asks") { model.pendingLocalMigration.value != null }
        model.resolveLocalMigration(importLocalItems = false)
        until("the link ends") { !model.pairBusy.value }
        settle()
        assertEquals("the phone is linked", LINKED, model.settings.value.tracker)
    }

    @Test
    fun anAnswerCountsOnlyForTheQuestionThatWasShown() {
        val model = enterWords()
        val shown = model.pendingLocalMigration.value!!
        model.joinDeviceWithInvite("PT-synthetic", "Phone")
        until("the invite asks") { model.pendingLocalMigration.value.let { it != null && it != shown } }
        Engine.claims.set(0)
        // An app that cannot tell the questions apart takes the answer for the newer one.
        val answer = AppModel::class.java.declaredMethods.first { it.name == "resolveLocalMigration" }
        if (answer.parameterCount == 3) answer.invoke(model, true, null, shown) else model.resolveLocalMigration(importLocalItems = true)
        settle()
        assertEquals("the invite is not linked", 0, Engine.claims.get())
        assertTrue("the newer question stays", model.pendingLocalMigration.value != null)
        assertNothingSent()
    }

    /** Each new entry of a phone that is on its own account, or that declined an import, still reaches the account. */
    private fun assertNewEntriesAreSent(model: AppModel) {
        val now = model.settings.value
        val follow = "77".repeat(32)
        watch(model, "new")
        call(model, "recordVisitedShelf", "bob", 2, true)
        call(model, "syncSettingsDiffToAccount", now, now.copy(sources = now.sources + SourceSpec(key = follow)))
        until("the new entries arrive") { listOf("watch:new", "shelf:bob", "source:$follow").all(Engine.account::containsKey) }
    }

    @Test
    fun aPhoneLinkedByAnOlderVersionStillSendsNewEntries() {
        file("settings.json").writeText("""{"tracker":"$LINKED"}""")
        val model = unlocked()
        settle()
        assertNewEntriesAreSent(model)
        val now = model.settings.value
        call(model, "syncSettingsDiffToAccount", now, now.copy(relayThrough = listOf(relay)))
        until("a network change arrives") { "prefs:network" in Engine.writes }
    }

    @Test
    fun aPhoneThatDeclinedStillSendsNewEntries() {
        val model = link(yes = false)
        assertNewEntriesAreSent(model)
        assertEquals("nothing old goes with them", emptyList<String>(), Engine.writes.filter { it in movedKeys })
    }

    @Test
    fun aPhoneThatWasNeverLinkedMovesIntoItsOwnVault() {
        plainShelvesAndSettings()
        file("watch-history.json").writeText(history)
        unlocked()
        assertInAccount()
        until("the plain copies go") {
            !file("visited-shelves.json").exists() && !file("watch-history.json").exists() && channel !in file("settings.json").readText()
        }
        assertTrue(Engine.account.containsKey("watch:old"))
    }

    private fun movesNothing(vaultChannel: String, prepare: () -> Unit = {}) {
        plainShelvesAndSettings()
        file("watch-history.json").writeText(history)
        prepare()
        val model = AppModel(app).also { models += it }
        call(model, "updateVaultStatus", VaultStatus(configured = true, locked = false, channelKey = vaultChannel), false, -1L)
        settle()
        assertNothingSent()
        assertStillOnThePhone(model)
    }

    @Test fun aVaultOfAnotherChannelGetsNothing() = movesNothing(LINKED)
    @Test fun aVaultWithoutAChannelGetsNothing() = movesNothing("")
    @Test fun noSavedChannelSendsNothing() = movesNothing("") {
        file("settings.json").writeText(file("settings.json").readText().replace(OWN, ""))
    }
    @Test fun aCutAnswerFileSendsNothing() = movesNothing(OWN) { file("link-answer.json").writeText("""{"answer":"yes","fol""") }

    private fun historyJson(vararg items: Pair<String, Long>) = JSONObject().apply {
        for ((key, ms) in items) put(key, WatchProgress(key, "id:$key", ms, 600_000L, 1_000L, ms).json())
    }

    private fun recent(id: String, at: Long = 1_000L) = RecentWatchEntry(id = id, kind = "library", title = "Title $id", watchedAtMs = at)

    /** Some file whose name starts with [name] still holds exactly [text]. */
    private fun assertKept(name: String, text: String) {
        settle()
        val kept = dir.listFiles()!!.filter { it.isFile && it.name.startsWith(name) && it.readText() == text }
        assertEquals("$name is kept, not deleted", 1, kept.size)
    }

    private fun keepsDamaged(name: String, text: String) {
        file(name).writeText(text)
        unlocked()
        assertKept(name, text)
    }

    private val history get() = historyJson("old" to 60_000L).toString()
    private val recents get() = RecentWatchStoreLogic.toJsonString(listOf(recent("old")))

    @Test fun aCutHistoryFileIsKept() = keepsDamaged("watch-history.json", history.dropLast(9))
    @Test fun aHistoryFileOfTheWrongTypeIsKept() = keepsDamaged("watch-history.json", "[$history]")
    @Test fun aCutRecentWatchesFileIsKept() = keepsDamaged("recent-watches.json", recents.dropLast(9))
    @Test fun aRecentWatchesFileOfTheWrongTypeIsKept() = keepsDamaged("recent-watches.json", """{"items":"x"}""")
    @Test fun aCutShelvesFileIsKept() = keepsDamaged("visited-shelves.json", """[{"peer":"anna","folderC""")
    @Test fun aShelvesFileOfTheWrongTypeIsKept() = keepsDamaged("visited-shelves.json", """{"peer":"anna"}""")

    @Test
    fun oneBadHistoryEntryDoesNotDropTheOthers() {
        val text = historyJson("old" to 60_000L).put("bad", 5).toString()
        file("watch-history.json").writeText(text)
        unlocked()
        until("the good entry reaches the account") { Engine.account.containsKey("watch:old") }
        assertKept("watch-history.json", text)
    }

    // Sealed files that will not open.

    private fun seal(name: String, text: String) =
        SealedPersonalBlob.sealString(text, SealedPersonalBlob.keystoreKey()).also { file(name).writeBytes(it) }

    private fun open(name: String) = SealedPersonalBlob.openString(file(name).readBytes(), SealedPersonalBlob.keystoreKey())

    private fun damaged(bytes: ByteArray) = bytes.copyOf().also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() }

    private fun entry(key: String) = Entry(key = key, id = "id:$key", title = "Title $key", size = 1L, sha256 = "sha-$key", local = true, streamUrl = "", source = "own")

    private fun watch(model: AppModel, key: String) {
        call(model, "upsertRecentWatchEntry", recent(key, System.currentTimeMillis()), true)
        model.recordWatchProgress(entry(key), 90_000L, 600_000L, forceSync = true)
        settle()
    }

    private val sealedNames = listOf(SealedPersonalBlob.WATCH_HISTORY_FILE, SealedPersonalBlob.RECENT_WATCHES_FILE, SealedFurthest.FILE_NAME)

    private fun sealOld(): Map<String, ByteArray> = mapOf(
        SealedPersonalBlob.WATCH_HISTORY_FILE to seal(SealedPersonalBlob.WATCH_HISTORY_FILE, history),
        SealedPersonalBlob.RECENT_WATCHES_FILE to seal(SealedPersonalBlob.RECENT_WATCHES_FILE, recents),
        SealedFurthest.FILE_NAME to seal(SealedFurthest.FILE_NAME, """{"old":300000}"""),
    )

    private fun assertSealed(vararg keys: String) {
        for (name in sealedNames) {
            val text = open(name).orEmpty()
            for (key in keys) assertTrue("$name holds $key", "\"$key\"" in text)
        }
    }

    @Test
    fun aPassingKeyStoreErrorAtTheUnlockLosesNoSealedEntry() {
        sealOld()
        FakeKeyStore.down = true
        val model = unlocked()
        settle()
        FakeKeyStore.down = false
        watch(model, "new")
        assertSealed("old", "new")
        relock(model)
        assertEquals(setOf("old", "new"), model.watchHistory.value.keys)
        assertEquals(setOf("old", "new"), model.recentWatches.value.map { it.id }.toSet())
        assertEquals(300_000L, model.watchHistory.value["old"]!!.furthestMs)
    }

    @Test
    fun damagedSealedFilesAreNotReplacedAndNewEntriesSurviveARestart() {
        val whole = sealOld()
        val broken = whole.mapValues { (_, bytes) -> damaged(bytes) }
        broken.forEach { (name, bytes) -> file(name).writeBytes(bytes) }
        val first = unlocked()
        settle()
        watch(first, "new")
        relock(first)
        for ((name, bytes) in broken) assertArrayEquals("$name is untouched", bytes, file(name).readBytes())
        assertTrue("the new entry is still listed", "new" in first.watchHistory.value)
        shutDown(first)

        val second = unlocked()
        settle()
        assertTrue("the new entry survives a restart", "new" in second.watchHistory.value)
        shutDown(second)

        // The files open again: the old and the new entries are merged.
        whole.forEach { (name, bytes) -> file(name).writeBytes(bytes) }
        val third = unlocked()
        settle()
        assertEquals(setOf("old", "new"), third.watchHistory.value.keys)
        assertEquals(setOf("old", "new"), third.recentWatches.value.map { it.id }.toSet())
        watch(third, "newest")
        assertSealed("old", "new", "newest")
    }

    @Test
    fun anEmptySealedFileDoesNotStopNewEntries() {
        sealedNames.forEach { file(it).writeBytes(ByteArray(0)) }
        val first = unlocked()
        settle()
        watch(first, "new")
        shutDown(first)
        val second = unlocked()
        until("the entry survives a restart") { "new" in second.watchHistory.value && second.recentWatches.value.any { it.id == "new" } }
    }

    @Test
    fun aSealedWriteThatFailsAtTheLockWaitsForTheNextUnlock() {
        val model = unlocked()
        settle()
        FakeKeyStore.down = true
        watch(model, "new")
        setLocked(model, true)
        settle()
        assertTrue("a locked app lists nothing", model.watchHistory.value.isEmpty() && model.recentWatches.value.isEmpty())
        FakeKeyStore.down = false
        setLocked(model, false)
        until("the entries are back") { "new" in model.watchHistory.value && model.recentWatches.value.any { it.id == "new" } }
    }

    // The sealed music queue.

    private fun queue(n: Int, at: Long) = MusicState(
        queue = listOf(TrackItem(entry = entry("song-$n"), title = "Song $n", artist = "Artist", album = "Album", albumKey = "a", hue = 1, seed = 1L, trackNo = "1", disc = 1, track = 1)),
        order = listOf(0),
        index = 0,
        updatedAt = at,
    )

    private val queueFile get() = file("music-state.sealed")
    private fun musicStore() = MusicStateStore(file("music-state.json"), { true })
    private fun songs(state: MusicState) = state.queue.map { it.key }

    @Test
    fun aPassingKeyStoreErrorAtTheStartKeepsTheQueue() {
        musicStore().save(queue(1, 1_000L))
        FakeKeyStore.down = true
        val store = musicStore()
        val shown = store.load()
        FakeKeyStore.down = false
        store.save(shown.copy(autoplay = false, updatedAt = 2_000L))
        assertEquals("an empty queue does not replace the saved one", listOf("song-1"), songs(musicStore().load()))
        store.save(queue(2, 3_000L))
        assertEquals("a newer queue does", listOf("song-2"), songs(musicStore().load()))
    }

    @Test
    fun aDamagedSealedQueueIsNotReplacedAndTheNewQueueSurvives() {
        musicStore().save(queue(1, 1_000L))
        val broken = damaged(queueFile.readBytes())
        queueFile.writeBytes(broken)
        val store = musicStore()
        store.load()
        store.save(queue(2, 3_000L))
        assertArrayEquals("the damaged file is untouched", broken, queueFile.readBytes())
        assertEquals("the new queue is kept", listOf("song-2"), songs(musicStore().load()))
    }

    @Test
    fun aDamagedPlainQueueIsKeptWhenTheNewOneIsSealed() {
        val text = """{"queue":[{"entry":"""
        file("music-state.json").writeText(text)
        val store = musicStore()
        store.load()
        store.save(queue(2, 3_000L))
        assertKept("music-state.json", text)
        assertEquals(listOf("song-2"), songs(musicStore().load()))
    }

    // Harness.

    private fun file(name: String) = File(dir, name)

    private fun unlocked() = AppModel(app).also {
        models += it
        assertTrue("the app starts locked", it.vaultStatus.value.locked)
        setLocked(it, false)
    }

    private fun call(model: AppModel, name: String, vararg args: Any) {
        AppModel::class.java.declaredMethods.first { it.name == name && it.parameterCount == args.size }
            .apply { isAccessible = true }
            .invoke(model, *args)
    }

    private fun setLocked(model: AppModel, locked: Boolean) =
        call(model, "updateVaultStatus", VaultStatus(configured = true, locked = locked, channelKey = model.settings.value.tracker), false, -1L)

    private fun settle(ms: Long = 1_500L) {
        repeat(15) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms / 15))
            Thread.sleep(20)
        }
    }

    private fun until(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
        while (!done()) {
            if (System.nanoTime() > end) fail("timed out: $what")
            settle(150L)
        }
    }

    /** Ends the scopes and the thread that AppModel leaves behind, so that a killed app writes nothing more. */
    private fun shutDown(model: AppModel) {
        if (!models.remove(model)) return
        model.onCleared()
        val worker = model.worker
        val scopes = listOf(model to "scope", worker to "scope", field(worker, "bridge") to "writerScope")
        val jobs = scopes.map { (owner, name) -> (field(owner, name) as CoroutineScope).coroutineContext.job }
        jobs.forEach { it.cancel() }
        (field(worker, "lifecycle") as ExecutorCoroutineDispatcher).close()
        until("the app's scopes end") { jobs.all { it.isCompleted } }
    }

    private fun field(owner: Any, name: String): Any =
        owner.javaClass.getDeclaredField(name).apply { isAccessible = true }.get(owner)!!
}
