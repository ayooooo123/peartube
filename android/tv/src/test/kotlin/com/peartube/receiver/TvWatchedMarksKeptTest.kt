package com.peartube.receiver

import android.app.Application
import android.os.Looper
import com.peartube.app.VaultStatus
import com.peartube.shared.SealedFurthest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.security.Key
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.Security
import java.security.UnrecoverableKeyException
import java.security.cert.Certificate
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import javax.crypto.spec.SecretKeySpec

/** The watched marks of a TV with a vault: no failed open, failed write or damaged file may lose the stored ones. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
class TvWatchedMarksKeptTest {
    /** Stands in for the Android key store, which Robolectric lacks: one fixed key, or a failure while [down]. */
    class FakeKeyStore : KeyStoreSpi() {
        companion object {
            @Volatile var down = false
            val key = SecretKeySpec(ByteArray(32) { 7 }, "AES")
        }

        override fun engineGetKey(alias: String?, password: CharArray?): Key =
            if (down) throw UnrecoverableKeyException("the key store is busy") else key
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

    private val dir get() = File(RuntimeEnvironment.getApplication().noBackupFilesDir, "cast")
    private val sealed get() = File(dir, SealedFurthest.FILE_NAME)
    private val plain get() = File(dir, "chapter-furthest.json")
    private val old = mapOf("lib:old" to 60_000L)

    @Before
    fun setUp() {
        FakeKeyStore.down = false
        Security.addProvider(FakeKeyStoreProvider())
        dir.deleteRecursively()
        dir.mkdirs()
    }

    @After
    fun tearDown() = Security.removeProvider("FakeAndroidKeyStore")

    private fun start() = RuntimeEnvironment.getApplication().let { TvModel(it, ReceiverWorker(it)) }

    private fun settle(model: TvModel) = repeat(3) {
        model.drainChapterFurthestIoForTest()
        shadowOf(Looper.getMainLooper()).idle()
    }

    private fun setLocked(model: TvModel, locked: Boolean) {
        model.setVaultStatusForTest(VaultStatus(configured = true, locked = locked))
        settle(model)
    }

    private fun unlocked() = start().also { setLocked(it, false) }

    private fun watch(model: TvModel, key: String) {
        model.recordChapterFurthest(key, 45_000L)
        model.persistChapterFurthest()
        settle(model)
    }

    private fun sealOld() = sealed.writeBytes(SealedFurthest.seal(old, FakeKeyStore.key))

    private fun onDisk() = SealedFurthest.open(sealed.readBytes(), FakeKeyStore.key)

    private fun assertUnopenedFileIsKept(bytes: ByteArray) {
        sealed.writeBytes(bytes)
        watch(unlocked(), "lib:new")
        assertArrayEquals("the file that does not open is untouched", bytes, sealed.readBytes())
        assertEquals("the new mark survives a restart", 45_000L, unlocked().chapterFurthest.value["lib:new"])
        assertArrayEquals("the restart leaves the file alone too", bytes, sealed.readBytes())
    }

    @Test
    fun aDamagedSealedFileIsNotReplaced() =
        assertUnopenedFileIsKept(SealedFurthest.seal(old, FakeKeyStore.key).also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() })

    @Test
    fun aCutSealedFileIsNotReplaced() = assertUnopenedFileIsKept(SealedFurthest.seal(old, FakeKeyStore.key).copyOf(20))

    @Test
    fun anEmptySealedFileIsNotReplaced() = assertUnopenedFileIsKept(ByteArray(0))

    @Test
    fun aPassingKeyStoreErrorAtTheUnlockLosesNoMark() {
        sealOld()
        FakeKeyStore.down = true
        val model = unlocked()
        FakeKeyStore.down = false
        watch(model, "lib:new")
        assertEquals(old + ("lib:new" to 45_000L), onDisk())
        setLocked(model, true)
        setLocked(model, false)
        assertEquals(old + ("lib:new" to 45_000L), model.chapterFurthest.value)
    }

    @Test
    fun aMarkMadeWhileTheKeyStoreFailsWaitsForTheNextUnlock() {
        sealOld()
        FakeKeyStore.down = true
        val model = unlocked()
        watch(model, "lib:new")
        setLocked(model, true)
        assertEquals("a locked TV shows no marks", emptyMap<String, Long>(), model.chapterFurthest.value)
        FakeKeyStore.down = false
        setLocked(model, false)
        assertEquals(old + ("lib:new" to 45_000L), model.chapterFurthest.value)
        assertEquals(old + ("lib:new" to 45_000L), onDisk())
    }

    /** The bytes of a damaged plain file stay in the folder, under its own or a new name. */
    private fun assertPlainTextIsKept(text: String) {
        plain.writeText(text)
        unlocked()
        val kept = dir.listFiles()!!.filter { it.name.startsWith(plain.name) && it.readText() == text }
        assertEquals("the damaged plain file is kept, not deleted", 1, kept.size)
    }

    @Test
    fun aCutPlainFileIsKept() = assertPlainTextIsKept("""{"lib:old":60000,"lib:se""")

    @Test
    fun aPlainFileOfTheWrongTypeIsKept() = assertPlainTextIsKept("[60000]")

    @Test
    fun oneBadPlainEntryIsKeptAndTheOthersAreSealed() {
        assertPlainTextIsKept("""{"lib:old":60000,"lib:bad":"x"}""")
        assertEquals(old, onDisk())
    }

    /** The marks wait in memory after a failed write, so a second unlock must not take them for stored ones. */
    @Test
    fun thePlainFileStaysUntilItsMarksAreSealed() {
        plain.writeText(JSONObject(old).toString())
        FakeKeyStore.down = true
        val model = unlocked()
        assertTrue("nothing was sealed", plain.exists())
        setLocked(model, true)
        setLocked(model, false)
        assertTrue("still nothing was sealed", plain.exists())
        FakeKeyStore.down = false
        setLocked(model, true)
        setLocked(model, false)
        assertEquals(old, onDisk())
        assertFalse("the plain file goes once its marks are sealed", plain.exists())
    }

    @Test
    fun aNormalLoadKeepsOldAndNewMarks() {
        sealOld()
        val model = unlocked()
        assertEquals(old, model.chapterFurthest.value)
        watch(model, "lib:new")
        assertEquals(old + ("lib:new" to 45_000L), onDisk())
        assertEquals(old + ("lib:new" to 45_000L), unlocked().chapterFurthest.value)
        assertEquals("no second file", listOf(sealed.name), dir.list()!!.filter { "furthest" in it })
    }

    @Test
    fun aTvWithoutAFileStartsEmptyAndSaves() {
        val model = unlocked()
        assertEquals(emptyMap<String, Long>(), model.chapterFurthest.value)
        watch(model, "lib:new")
        assertEquals(mapOf("lib:new" to 45_000L), onDisk())
    }

    @Test
    fun aDamagedSecondFileIsKeptAndTheMainFileStillWorks() {
        sealOld()
        val later = File(dir, "${sealed.name}.later")
        val bytes = SealedFurthest.seal(mapOf("lib:later" to 30_000L), FakeKeyStore.key).also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() }
        later.writeBytes(bytes)
        val model = unlocked()
        assertEquals(old, model.chapterFurthest.value)
        watch(model, "lib:new")
        assertEquals(old + ("lib:new" to 45_000L), onDisk())
        assertArrayEquals("the damaged second file is untouched", bytes, later.readBytes())
        assertEquals(old + ("lib:new" to 45_000L), unlocked().chapterFurthest.value)
    }

    @Test
    fun aClearDuringTheUnlockLoadBringsNoMarkBack() {
        sealOld()
        val model = start()
        // The load runs on the disk thread; this thread has not taken its result yet.
        model.setVaultStatusForTest(VaultStatus(configured = true, locked = false))
        model.clearRecentWatchHistory()
        settle(model)
        settle(model)
        assertEquals(emptyMap<String, Long>(), model.chapterFurthest.value)
        assertEquals(emptyList<String>(), dir.list()!!.filter { "furthest" in it })
        watch(model, "lib:new")
        assertEquals("a mark made after the clear stays", mapOf("lib:new" to 45_000L), unlocked().chapterFurthest.value)
    }

    @Test
    fun clearingTheHistoryRemovesEveryMark() {
        sealed.writeBytes(ByteArray(40))
        val model = unlocked()
        watch(model, "lib:new")
        model.clearRecentWatchHistory()
        settle(model)
        assertEquals(emptyList<String>(), dir.list()!!.filter { "furthest" in it })
        assertEquals(emptyMap<String, Long>(), unlocked().chapterFurthest.value)
    }
}
