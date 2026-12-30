package com.peartube.app

import android.app.Application
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger

/** Which images the disk cache keeps. The phone is offline here: an image that is not on disk does not load. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ExternalImageCacheDiskTest {
    @get:Rule val folder = TemporaryFolder()

    private val png: ByteArray = Base64.getDecoder().decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    )
    private val mib = 1024 * 1024
    private val limit = 192L * mib
    private val start = System.currentTimeMillis()
    private val requests = AtomicInteger()
    private var previousDir: File? = null

    @Before
    fun setUp() {
        previousDir = ExternalImageCache.diskDirectory()
        ExternalImageCache.setDiskDirectoryForTesting(folder.root)
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = null, failClosed = false)
        ExternalImageCache.connectionFactoryForTesting = {
            requests.incrementAndGet()
            throw IOException("offline")
        }
    }

    @After
    fun tearDown() {
        ExternalImageCache.connectionFactoryForTesting = null
        ExternalImageCache.setDiskDirectoryForTesting(previousDir)
        ExternalImageCache.clearNegativeCache()
    }

    private fun url(i: Int) = "https://images.metahub.space/poster/medium/tt${1000000 + i}/img"

    private fun savePoster(i: Int, hoursAgo: Int) {
        val file = ExternalImageCache.diskFileFor(url(i))!!
        file.writeBytes(png)
        file.setLastModified(start - hoursAgo * 3_600_000L)
    }

    /** Image files that take no room on the test disk; a later one is a second newer. */
    private fun saveOthers(count: Int, bytes: Int, hoursAgo: Int): List<File> = List(count) { i ->
        File(folder.root, "other$i.img").also { file ->
            RandomAccessFile(file, "rw").use { it.setLength(bytes.toLong()) }
            file.setLastModified(start - hoursAgo * 3_600_000L + i * 1000L)
        }
    }

    private fun writeNew(count: Int, bytes: ByteArray = png) = repeat(count) { i ->
        assertTrue(ExternalImageCache.writeDiskAtomic(File(folder.root, "new$i.img"), bytes))
    }

    // A width that was not used before misses the memory cache, as after a restart.
    private var width = 700
    private fun showAfterRestart(i: Int) = runBlocking { ExternalImageCache.load(url(i), maxWidthPx = width++) }

    private fun imageBytes() = folder.root.listFiles { f -> f.name.endsWith(".img") }!!.sumOf { it.length() }

    @Test
    fun aPosterThatWasReadStaysWhenNewerImagesPassTheLimit() {
        savePoster(1, hoursAgo = 48)
        saveOthers(300, mib, hoursAgo = 24)
        assertNotNull(showAfterRestart(1))
        writeNew(32)
        assertNotNull("The poster was read last, so older images go first", showAfterRestart(1))
    }

    @Test
    fun homePostersStayAfterAThousandOthers() {
        repeat(12) { savePoster(it, hoursAgo = 48) }
        saveOthers(1000, 85_000, hoursAgo = 24)
        writeNew(32)
        repeat(12) { showAfterRestart(it) }
        assertEquals("Posters asked from the network", 0, requests.get())
    }

    @Test
    fun imagesStayUnderTheByteLimit() {
        val others = saveOthers(100, 4 * mib, hoursAgo = 24)
        val text = File(folder.root, "alb_1.url").apply { writeText("x"); setLastModified(0L) }
        writeNew(1)
        assertTrue("${imageBytes()} bytes after the first write", imageBytes() <= limit)
        assertFalse(others.first().exists())
        assertTrue(others.last().exists())
        assertTrue("Only images are deleted", text.exists())
        val image = ByteArray(4 * mib)
        repeat(12) { i ->
            assertTrue(ExternalImageCache.writeDiskAtomic(File(folder.root, "big$i.img"), image))
            assertTrue("${imageBytes()} bytes after ${i + 1} more", imageBytes() <= limit)
        }
        assertTrue(File(folder.root, "big11.img").exists())
    }

    @Test
    fun aPosterReadAfterTheClockWentBackStays() {
        savePoster(1, hoursAgo = 0)
        saveOthers(300, mib, hoursAgo = -24)
        assertNotNull(showAfterRestart(1))
        writeNew(32)
        assertNotNull("Times in the future are older than this read", showAfterRestart(1))
    }

    @Test
    fun filesThatAndroidDeletedDoNotCountForTheLimit() {
        val others = saveOthers(190, mib, hoursAgo = 24)
        writeNew(1)
        val kept = others.drop(150)
        others.take(150).forEach { it.delete() }
        writeNew(4, ByteArray(mib))
        assertEquals(kept, kept.filter { it.exists() })
    }
}
