package com.peartube.app

import android.app.Application
import android.os.Looper
import com.peartube.app.player.NativePlayer
import com.peartube.shared.EngineBridge
import com.peartube.shared.SealedPersonalBlob
import com.peartube.shared.WorkerException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExecutorCoroutineDispatcher
import kotlinx.coroutines.job
import org.json.JSONObject
import org.junit.After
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
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.Security
import java.security.cert.Certificate
import java.time.Duration
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import javax.crypto.spec.SecretKeySpec
import kotlin.coroutines.Continuation

/**
 * Music that played before the vault locked is there after the unlock: same song, queue and position, paused, and
 * one Play continues it. While locked, the app gives out no private title. The tests drive the real AppModel.
 */
@RunWith(RobolectricTestRunner::class)
@Config(
    sdk = [29],
    application = Application::class,
    shadows = [MusicResumeAfterUnlockTest.Engine::class, MusicResumeAfterUnlockTest.Player::class],
    instrumentedPackages = ["com.peartube.shared", "com.peartube.app.player.NativePlayer"],
)
class MusicResumeAfterUnlockTest {
    /** An engine that can only remove an entry: every other call fails at once. */
    @Implements(value = EngineBridge::class, isInAndroidSdk = false)
    class Engine {
        @Implementation
        @Suppress("UNUSED_PARAMETER")
        fun call(method: String, params: JSONObject, continuation: Continuation<Any?>): Any? =
            if (method == "remove") true else throw WorkerException("not in this test: $method")
    }

    /** Plays each opened URL. [cutAll] is what a vault lock does to a private stream: the read fails for good. */
    @Implements(value = NativePlayer::class, isInAndroidSdk = false)
    @Suppress("UNUSED_PARAMETER")
    class Player {
        companion object {
            val opens = AtomicLong()
            private val positions = ConcurrentHashMap<Long, Long>()
            private val paused = ConcurrentHashMap.newKeySet<Long>()
            private val cut = ConcurrentHashMap.newKeySet<Long>()

            fun cutAll() { cut += positions.keys }
            fun positionOf(handle: Long): Long? = positions[handle]

            @JvmStatic @Implementation fun __staticinitialize__() {}
            @JvmStatic @Implementation
            fun openWithOptions(url: String, font: String?, audioMode: String?, frameMode: String?, fel: Boolean, torrent: Boolean): Long =
                opens.incrementAndGet().also { positions[it] = 0L }
            @JvmStatic @Implementation fun close(handle: Long) { positions -= handle }
            @JvmStatic @Implementation fun play(handle: Long) { paused -= handle }
            @JvmStatic @Implementation fun pause(handle: Long) { paused += handle }
            @JvmStatic @Implementation fun seek(handle: Long, ms: Long) { positions.computeIfPresent(handle) { _, _ -> ms } }
            @JvmStatic @Implementation fun setDisplayVsync(time: Long, period: Long) {}
            @JvmStatic @Implementation fun state(handle: Long): String =
                if (handle in cut) {
                    """{"positionMs":0,"playing":false,"buffering":false,"ended":false,"error":"read failed","tracks":[]}"""
                } else {
                    """{"positionMs":${positions[handle] ?: 0},"durationMs":240000,"playing":${handle !in paused},""" +
                        """"buffering":false,"ended":false,"tracks":[]}"""
                }
        }
    }

    /** Stands in for the Android key store, which Robolectric lacks: one fixed key under every name. */
    class FakeKeyStore : KeyStoreSpi() {
        override fun engineGetKey(alias: String?, password: CharArray?): Key = SecretKeySpec(ByteArray(32) { 7 }, "AES")
        override fun engineGetCertificateChain(alias: String?): Array<Certificate>? = null
        override fun engineGetCertificate(alias: String?): Certificate? = null
        override fun engineGetCreationDate(alias: String?): Date? = null
        override fun engineSetKeyEntry(alias: String?, key: Key?, password: CharArray?, chain: Array<out Certificate>?) {}
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: Certificate?) {}
        override fun engineDeleteEntry(alias: String?) {}
        override fun engineAliases(): Enumeration<String> = Collections.emptyEnumeration()
        override fun engineContainsAlias(alias: String?) = alias == VaultKeychain.KEY_ALIAS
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
    private val models = ArrayList<AppModel>()

    @Before
    fun vaultOnThisPhone() {
        Security.addProvider(FakeKeyStoreProvider())
        File(app.noBackupFilesDir, "node").mkdirs()
        File(app.noBackupFilesDir, "node/vault.enc").writeText("{}")
        // Without its key the phone would not lock the vault by itself: 12 bytes of IV, 32 of key, 16 of tag.
        File(app.noBackupFilesDir, "vault-key.bin").writeBytes(ByteArray(60))
    }

    @After
    fun closeModels() {
        models.toList().forEach(::shutDown)
        Security.removeProvider("FakeAndroidKeyStore")
    }

    private fun entry(n: Int, locked: Boolean = false, private: Boolean = true) = Entry(
        key = "track-$n",
        id = "album:aa:s01e0$n",
        title = "Hidden Album",
        size = 10_000L * n,
        sha256 = "sha-$n",
        local = true,
        isPrivate = private,
        locked = locked,
        streamUrl = if (locked) "" else "http://127.0.0.1:8175/blob/$n",
        source = "own",
        sourceKind = "channel",
        season = 1,
        episode = n,
        music = MusicMeta(title = "Secret Song $n", artist = "Secret Artist"),
    )

    private fun list(vararg n: Int, locked: Boolean = false) = n.map { entry(it, locked) }

    private fun item(n: Int, private: Boolean = true) = TrackItem(
        entry = entry(n, private = private),
        title = "Secret Song $n",
        artist = "Secret Artist",
        album = "Hidden Album",
        albumKey = "album:aa",
        hue = 1,
        seed = 1L,
        trackNo = "0$n",
        disc = 1,
        track = n,
    )

    private fun start() = AppModel(app).also { models += it }

    private fun call(model: AppModel, name: String, vararg args: Any) {
        AppModel::class.java.declaredMethods.first { it.name == name && it.parameterCount == args.size }
            .apply { isAccessible = true }
            .invoke(model, *args)
    }

    private fun show(model: AppModel, entries: List<Entry>) = call(model, "showEntries", entries)

    private fun setLocked(model: AppModel, locked: Boolean) =
        call(model, "updateVaultStatus", VaultStatus(configured = true, locked = locked), false, -1L)

    /** The screen goes off: the app locks the vault, then the engine cuts every private stream. */
    private fun screenOff(model: AppModel) {
        call(model, "onDeviceLockOrScreenOff")
        Player.cutAll()
        settle()
    }

    private fun settle(ms: Long = 1_500L) {
        repeat(15) {
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms / 15))
            Thread.sleep(10)
        }
    }

    private fun until(what: String, done: () -> Boolean) {
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (!done()) {
            if (System.nanoTime() > end) fail("timed out: $what")
            settle(150L)
        }
    }

    /** An unlocked app plays song 2 of three private songs at 42 s. */
    private fun playing(shuffle: Boolean = false, private: Boolean = true): AppModel {
        val model = start()
        setLocked(model, false)
        show(model, listOf(1, 2, 3).map { entry(it, private = private) })
        // Autoplay would ask YouTube for more songs over the real network and add them to the queue.
        if (model.musicState.value.autoplay) model.music.toggleAutoplay()
        model.music.playTrackList(listOf(1, 2, 3).map { item(it, private) }, startIndex = 1, sourceLabel = "Hidden Album", shuffleOn = shuffle)
        until("song 2 opens") { model.musicState.value.durationMs == 240_000L }
        model.music.seekTo(42_000L)
        until("song 2 is at 42 s") { model.musicState.value.positionMs == 42_000L && model.musicState.value.playing }
        return model
    }

    private fun assertResumable(model: AppModel, order: List<String>) {
        assertFalse("autoplay stays off", model.musicState.value.autoplay)
        val opened = Player.opens.get()
        settle()
        val state = model.musicState.value
        assertEquals("same song", "track-2", state.currentTrack?.key)
        assertEquals("same queue, same order", order, playOrder(model))
        assertEquals("same position", 42_000L, state.positionMs)
        assertFalse("nothing starts on its own", state.playing || state.buffering)
        assertEquals("no player opens on its own", opened, Player.opens.get())

        model.music.play()
        until("Play opens the song anew at 42 s") { Player.positionOf(opened + 1) == 42_000L }
        settle()
        assertEquals("Play opens one player", opened + 1, Player.opens.get())
        assertTrue("the song plays", model.musicState.value.playing && model.musicState.value.error == null)
        assertEquals(42_000L, model.musicState.value.positionMs)
        assertEquals("track-2", model.musicState.value.currentTrack?.key)
    }

    private fun playOrder(model: AppModel) = model.musicState.value.let { s -> s.order.map { s.queue[it].key } }

    private fun lockAndUnlock(shuffle: Boolean) {
        val model = playing(shuffle)
        val order = playOrder(model)
        screenOff(model)
        show(model, list(1, 2, 3, locked = true))
        settle()
        setLocked(model, false)
        show(model, list(1, 2, 3))
        assertResumable(model, order)
    }

    @Test fun aLockWhileASongPlaysKeepsIt() = lockAndUnlock(shuffle = false)

    @Test fun aLockWhileShufflingDoesNotMoveOn() = lockAndUnlock(shuffle = true)

    @Test
    fun aKilledAppShowsTheSongAgainAfterTheUnlock() {
        val before = playing(shuffle = true)
        val order = playOrder(before)
        before.onBackground()
        screenOff(before)
        shutDown(before)

        val model = start()
        assertTrue("the app starts locked", model.vaultStatus.value.locked)
        show(model, list(1, 2, 3, locked = true))
        settle()
        setLocked(model, false)
        show(model, list(1, 2, 3))
        assertResumable(model, order)
    }

    @Test
    fun aSlowOrPartialListAfterTheUnlockDropsNothing() {
        val model = playing()
        screenOff(model)
        show(model, list(1, locked = true))
        setLocked(model, false)
        show(model, emptyList())
        settle()
        show(model, list(1))
        settle()
        assertEquals(listOf("track-1", "track-2", "track-3"), playOrder(model))
        show(model, list(1, 2, 3))
        assertResumable(model, listOf("track-1", "track-2", "track-3"))
    }

    @Test
    fun aListThatCompletesAfterAMinuteKeepsEverything() {
        val model = playing()
        screenOff(model)
        setLocked(model, false)
        show(model, list(1))
        settle(61_000L)
        show(model, list(1))
        assertEquals(listOf("track-1", "track-2", "track-3"), playOrder(model))
        show(model, list(1, 2, 3))
        assertResumable(model, listOf("track-1", "track-2", "track-3"))
    }

    @Test
    fun twoLocksInARowKeepTheQueue() {
        val model = playing()
        repeat(2) {
            screenOff(model)
            show(model, list(1, 2, 3, locked = true))
            setLocked(model, false)
            show(model, list(3))
            settle()
        }
        show(model, list(1, 2, 3))
        assertResumable(model, listOf("track-1", "track-2", "track-3"))
    }

    @Test
    fun aDeletedSongIsStillDropped() {
        val model = playing()
        screenOff(model)
        // Song 3 is removed during the lock; song 1 goes after the unlock.
        model.removeChannelEntry("track-3")
        until("the engine removed song 3") { model.notice.value == "Removed from channel" }
        setLocked(model, false)
        show(model, list(1, 2))
        assertEquals("a removed song leaves the queue", listOf("track-1", "track-2"), playOrder(model))
        show(model, list(2))
        assertEquals("a song that was listed and then disappears goes at once", listOf("track-2"), playOrder(model))
    }

    @Test
    fun aSongTheLibraryNeverListsStaysAndSaysWhyItDoesNotPlay() {
        val model = playing()
        screenOff(model)
        setLocked(model, false)
        show(model, list(1, 3))
        settle(61_000L)
        assertEquals("track-2", model.musicState.value.currentTrack?.key)
        model.music.play()
        settle()
        Player.cutAll()
        until("Play shows a reason") { model.musicState.value.error != null }
        assertTrue(model.musicState.value.error, "not in your library right now" in model.musicState.value.error!!)
        assertEquals("the song stays queued", listOf("track-1", "track-2", "track-3"), playOrder(model))
    }

    /** An older build saved the queue as plain music-state.json only. */
    private fun olderBuildState(): Pair<File, String> {
        val before = playing()
        before.onBackground()
        settle()
        shutDown(before)
        val saved = app.filesDir.walkTopDown().firstOrNull { it.name == "music-state.sealed" }
            ?: throw AssertionError("the queue of an app with a vault is sealed on disk")
        val text = SealedPersonalBlob.openString(saved.readBytes(), SealedPersonalBlob.keystoreKey())!!
        assertTrue(saved.delete())
        return File(saved.parentFile, "music-state.json").apply { writeText(text) } to text
    }

    @Test
    fun anUpdateSealsThePlainQueueAndResumes() {
        val (plain, _) = olderBuildState()
        val model = start()
        assertFalse("the plain file goes once the sealed one is written", plain.exists())
        show(model, list(1, 2, 3, locked = true))
        settle()
        setLocked(model, false)
        show(model, list(1, 2, 3))
        assertResumable(model, listOf("track-1", "track-2", "track-3"))
    }

    @Test
    fun aFailedSealKeepsThePlainQueue() {
        val (plain, text) = olderBuildState()
        // A folder that is not empty cannot be replaced, so the write of the sealed file fails.
        val blocker = File(plain.parentFile, "music-state.sealed/keep")
        blocker.parentFile!!.mkdirs()
        blocker.writeText("x")
        val first = start()
        assertEquals("the only copy stays", text, plain.readText())
        shutDown(first)

        blocker.parentFile!!.deleteRecursively()
        val model = start()
        setLocked(model, false)
        show(model, list(1, 2, 3))
        assertResumable(model, listOf("track-1", "track-2", "track-3"))
    }

    @Test
    fun aLockedAppGivesOutNoPrivateTitleAndPlaysNothingPrivate() {
        val model = playing()
        assertEquals("the check can see a title", "Secret Song 2", model.currentMediaSnapshot().title)
        screenOff(model)
        assertEquals("no title in the media controls", "", model.currentMediaSnapshot().title)
        assertFalse("no media controls", model.currentMediaSnapshot().active)

        val opened = Player.opens.get()
        model.music.play()
        model.music.next()
        settle()
        assertEquals("a locked app opens no private song", opened, Player.opens.get())
        assertFalse(model.musicState.value.playing)

        val saved = app.filesDir.walkTopDown().filter { it.isFile && it.name.startsWith("music-state") }.toList()
        assertTrue("the queue is saved", saved.isNotEmpty())
        val leaks = saved.filter { "Secret" in it.readText(Charsets.ISO_8859_1) }
        assertEquals("no private title in the saved queue", emptyList<String>(), leaks.map { it.name })
    }

    @Test
    fun aLockLeavesPublicMusicPlaying() {
        val model = playing(private = false)
        val opened = Player.opens.get()
        call(model, "onDeviceLockOrScreenOff")
        settle()
        assertTrue(model.musicState.value.playing)
        assertEquals("Secret Song 2", model.currentMediaSnapshot().title)
        assertEquals(opened, Player.opens.get())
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
