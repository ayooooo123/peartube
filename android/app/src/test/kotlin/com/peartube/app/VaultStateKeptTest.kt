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

private const val FOLLOWED_AT = 1_700_000_000_000L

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
            @Volatile var skip: String? = null
            val claims = AtomicInteger()
            @Volatile var forget = false
            @Volatile var queue = false
            @Volatile var during: (key: String) -> Unit = {}
            @Volatile var accountKey = "a1".repeat(32)
            /** The engine says that the vault is open; the link then moves the plain files at once. */
            @Volatile var vaultOpen = false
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
            "accountPut" -> if (params.getString("key") == skip) {
                JSONObject().put("key", skip).put("ok", true).put("skipped", true)
            } else {
                val key = params.getString("key")
                val refused = refuse && (only == null || only == key)
                if (!refused && !queue && !forget) store(key, params.getJSONObject("value"))
                during(key)
                if (refused) throw WorkerException("Timed out waiting for account write to index")
                writes += key
                JSONObject().put("key", key).apply { if (queue) put("queued", true).put("pendingCount", 1) }
            }
            "claimDevice" -> JSONObject().put("claimed", true).put("channel", "ef".repeat(32)).also { claims.incrementAndGet() }
            "start" -> JSONObject()
            "vaultStatus" -> if (vaultOpen) {
                JSONObject().put("configured", true).put("locked", false)
            } else {
                throw WorkerException("not in this test: $method")
            }
            "accountSyncStatus" -> JSONObject().put("open", true).put("accountKey", accountKey)
            "accountState" -> JSONObject().put("raw", JSONObject(account as Map<*, *>)).put("tombstones", JSONObject())
            else -> throw WorkerException("not in this test: $method")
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
        Engine.skip = null
        Engine.vaultOpen = false
        Engine.claims.set(0)
        Engine.forget = false
        Engine.queue = false
        Engine.during = {}
        Engine.accountKey = "a1".repeat(32)
        Engine.account.clear()
        Engine.writes.clear()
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
            """{"tracker":"","sources":[{"key":"$channel","kind":"channel","alias":"A"}],"relayThrough":["$relay"],"bootstrap":[]}""",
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

    // Linking this phone to an account. Its records may still be on their way, so it can look empty.

    /** Enters 12 words on a phone with a channel, a shelf, a watched title, follows, Soulseek and network settings. */
    private fun enterWords(change: (AppModel) -> Unit = {}, prepare: () -> Unit = {}): AppModel {
        plainShelvesAndSettings()
        file("watch-history.json").writeText(historyJson("old" to 60_000L).toString())
        prepare()
        val model = AppModel(app).also { models += it }
        model.soulseekSettings.value = SoulseekPeerSettings(username = "anna", passwordSet = true)
        model.discoverCreators.value = listOf(
            DiscoverCreator(id = "UC1", source = "youtube", name = "A", followedAt = 5_000L, followed = true),
            DiscoverCreator(id = "UC2", source = "youtube", name = "B", followedAt = 0L, followed = true),
        )
        change(model)
        model.vaultStatus.value = VaultStatus(configured = true, locked = false)
        model.linkWithRecoveryPhrase(List(12) { "abandon" }.joinToString(" "), "Phone")
        settle()
        return model
    }

    /** Links the phone; the person answers "Yes" to the question, or "Not now". */
    private fun link(yes: Boolean = true, change: (AppModel) -> Unit = {}, prepare: () -> Unit = {}): AppModel {
        val model = enterWords(change, prepare)
        model.resolveLocalMigration(importLocalItems = yes)
        until("the link ends") { !model.pairBusy.value && Engine.claims.get() > 0 }
        settle()
        return model
    }

    @Test
    fun aLinkAsksBeforeItSendsWhatThePhoneHolds() {
        val model = enterWords()
        assertTrue("the person is asked", model.pendingLocalMigration.value != null)
        assertEquals("nothing is sent before the answer", emptyList<String>(), Engine.writes.toList())
    }

    @Test
    fun aKillBeforeTheAnswerLinksAndSendsNothing() {
        shutDown(enterWords())
        AppModel(app).also { models += it }
        settle()
        assertEquals(0, Engine.claims.get())
        assertEquals(emptyList<String>(), Engine.writes.toList())
        assertTrue("the shelves stay on the phone", "anna" in file("visited-shelves.json").readText())
    }

    @Test
    fun notNowSendsNothingAlsoInLaterPasses() {
        val model = link(yes = false)
        relock(model)
        settle()
        shutDown(model)
        val again = AppModel(app).also { models += it }
        again.discoverCreators.value = listOf(
            DiscoverCreator(id = "UC1", source = "youtube", name = "A", followedAt = 5_000L, followed = true),
        )
        setLocked(again, false)
        settle()
        assertEquals(emptyList<String>(), Engine.writes.toList())
        assertTrue("the channel stays on the phone", again.settings.value.sources.any { it.key == channel })
        assertTrue("the shelf stays", "anna" in file("visited-shelves.json").readText())
        assertTrue("the watched title stays", "old" in again.watchHistory.value)
    }

    @Test
    fun aDeclinedLinkWithAnOpenVaultSendsNothing() {
        Engine.vaultOpen = true
        val model = link(yes = false)
        // The move of the plain files ran: it sealed the watch history.
        until("the plain history is sealed") { !file("watch-history.json").exists() }
        settle()
        assertEquals(emptyList<String>(), Engine.writes.toList())
        assertTrue("the channel stays on the phone", channel in file("settings.json").readText())
        assertTrue("the shelf stays", "anna" in file("visited-shelves.json").readText())
        assertTrue("the watched title stays", "old" in model.watchHistory.value)
    }

    @Test
    fun settingsCanAddTheItemsAfterNotNow() {
        val model = link(yes = false)
        // By name: the class must also compile on code without this action.
        val add = model.javaClass.methods.firstOrNull { it.name == "addLocalItemsToAccount" }
        assertTrue("Settings can add them later", add != null)
        add!!.invoke(model)
        until("the items reach the account") { sent("shelf:anna") != null && sent("watch:old") != null }
        settle()
        assertEquals(1L, sent("source:$channel")?.getLong("addedAt"))
        assertFalse("soulseek:config" in Engine.writes || "prefs:network" in Engine.writes)
        assertEquals("the answer is saved", "yes", file("link-answer").readLines().first())
    }

    @Test
    fun aQueueFromBeforeTheLinkIsNotSent() {
        musicStore().save(queue(1, 1_000L))
        val model = link()
        assertEquals(listOf("song-1"), songs(model.musicState.value))
        call(model, "syncMusicStateToAccount", queue(1, 2_000L))
        settle()
        assertFalse("music:state" in Engine.writes)
        call(model, "syncMusicStateToAccount", queue(2, 3_000L))
        until("a new queue is sent") { "music:state" in Engine.writes }
    }

    private fun sent(key: String) = Engine.account[key]?.getJSONObject("value")

    private fun assertNoSettingsSent() = assertEquals(
        "the settings of the person before the link stay here",
        emptyList<String>(),
        Engine.writes.filter { it in listOf("soulseek:config", "prefs:network") },
    )

    @Test
    fun aLinkSendsEachEntryWithItsOwnTime() {
        link()
        assertEquals("a channel has no time: it only fills a gap", 1L, sent("source:$channel")?.getLong("addedAt"))
        assertEquals(1_000L, sent("shelf:anna")?.getLong("visitedAt"))
        assertEquals(1_000L, sent("watch:old")?.getLong("updatedAt"))
        assertEquals(5_000L, sent("discover:youtube:UC1")?.getLong("addedAt"))
        assertFalse("a follow without a time is not sent", "discover:youtube:UC2" in Engine.writes)
    }

    @Test
    fun aLinkSendsNoSoulseekOrNetworkSettings() {
        val model = link()
        assertNoSettingsSent()
        assertTrue("they stay on the phone", relay in model.settings.value.relayThrough)
        assertTrue("also in the file", relay in file("settings.json").readText())
    }

    /** With a vault, the settings that the old account holds are not in the file. The new account never gets them. */
    @Test
    fun aLinkSavesTheNetworkSettingsThatOnlyTheOldAccountHeld() {
        val other = "cd".repeat(32)
        link(change = { it.settings.value = it.settings.value.copy(relayThrough = listOf(other)) }) {
            file("settings.json").writeText("""{"tracker":"","sources":[],"relayThrough":[],"bootstrap":[]}""")
        }
        assertNoSettingsSent()
        assertTrue("a restart still finds them", other in file("settings.json").readText())
    }

    @Test
    fun aKillAfterTheLinkSendsNoSoulseekOrNetworkSettingsLater() {
        Engine.refuse = true
        shutDown(link())
        Engine.refuse = false
        val again = AppModel(app).also { models += it }
        again.soulseekSettings.value = SoulseekPeerSettings(username = "anna", passwordSet = true)
        setLocked(again, false)
        until("the later pass sends the channel") { "source:$channel" in Engine.writes }
        settle()
        assertNoSettingsSent()
        assertEquals(1L, sent("source:$channel")?.getLong("addedAt"))
        assertTrue("the network settings stay on the phone", relay in file("settings.json").readText())
    }

    @Test
    fun aLinkKeepsTheNamesOfTheAccount() {
        val names = mapOf(
            "source:$channel" to JSONObject().put("key", channel).put("kind", "channel").put("alias", "").put("addedAt", 1L),
            "discover:youtube:UC1" to JSONObject().put("id", "UC1").put("source", "youtube").put("name", "").put("addedAt", 9L),
        )
        link { names.forEach { (key, value) -> Engine.store(key, value) } }
        assertEquals("nothing replaces them", emptyList<String>(), Engine.writes.filter { it in names })
    }

    /** The engine skips a write when the account holds something newer, such as a delete. */
    @Test
    fun anEntryThatTheAccountHasNewerLeavesThePhone() {
        plainShelvesAndSettings()
        Engine.skip = "source:$channel"
        unlocked()
        until("the source leaves the file") { channel !in file("settings.json").readText() }
        assertFalse(Engine.account.containsKey("source:$channel"))
    }

    /** The phone cannot read its saved Soulseek password back, so a save without a new one has none to send. */
    @Test
    fun aSoulseekSaveWithoutAPasswordKeepsTheOneInTheAccount() = replying(JSONObject().put("soulseekUser", "anna")) { url ->
        val model = unlocked()
        settle()
        Engine.store("soulseek:config", JSONObject().put("username", "anna").put("password", "synthetic").put("sharePublicMusic", false))
        model.status.value = Status.from(JSONObject().put("apiUrl", url))
        model.saveSoulseekSettings("anna", null, sharePublicMusic = true)
        until("the save reaches the account") { sent("soulseek:config")?.optBoolean("sharePublicMusic") == true }
        assertEquals("synthetic", sent("soulseek:config")?.getString("password"))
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
        call(model, "updateVaultStatus", VaultStatus(configured = true, locked = locked), false, -1L)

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
