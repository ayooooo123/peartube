package com.peartube.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

class StorageReclaimAndCacheTest {
    private lateinit var tmp: Path

    @Before
    fun setUp() {
        tmp = Files.createTempDirectory("peartube-storage-reclaim")
    }

    @After
    fun tearDown() {
        Files.walkFileTree(
            tmp,
            object : SimpleFileVisitor<Path>() {
                override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                    Files.deleteIfExists(file)
                    return FileVisitResult.CONTINUE
                }

                override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult {
                    Files.deleteIfExists(dir)
                    return FileVisitResult.CONTINUE
                }
            },
        )
    }

    private fun dir(vararg segments: String): Path =
        Files.createDirectories(segments.fold(tmp) { acc, s -> acc.resolve(s) })

    private fun writeBytes(parent: Path, name: String, size: Int) {
        Files.write(parent.resolve(name), ByteArray(size) { 0x2A })
    }

    @Test
    fun scanAppStorageDirsIncludesKnownDataDirSiblingsAndSkipsUnknownOrSymlinked() {
        val noBackup = dir("no_backup")
        val files = dir("files")
        val cache = dir("cache")
        val databases = dir("databases")
        val sharedPrefs = dir("shared_prefs")
        val outside = dir("outside")
        writeBytes(databases, "app.db", 4096)
        writeBytes(sharedPrefs, "prefs.xml", 512)
        writeBytes(outside, "blob.bin", 8192)
        Files.createSymbolicLink(tmp.resolve("datastore"), outside)

        val byName = SafeDirScanner.scanAppStorageDirs(
            dataDir = tmp.toFile(),
            noBackupDir = noBackup.toFile(),
            filesDir = files.toFile(),
            cacheDir = cache.toFile(),
        ).associateBy { it.name }

        assertEquals(4096L, byName["data/databases"]?.bytes)
        assertEquals(512L, byName["data/shared_prefs"]?.bytes)
        assertFalse(byName.containsKey("data/datastore"))
        assertTrue(byName.values.none { it.bytes >= 8192L })
    }

    @Test
    fun findLegacyStoreDirsDiscoversTrackersNamedAndHexStoresWhileSkippingNodeCastAndSymlinks() {
        val noBackup = dir("no_backup")
        val activeNode = dir("no_backup", "node", "corestore").parent
        val activeCast = dir("no_backup", "cast", "corestore").parent
        val legacyTracker = dir("no_backup", "trackers", "a".repeat(64), "corestore").parent
        val legacyNamed = dir("no_backup", "peartube", "corestore").parent
        val legacyHexDirect = dir("no_backup", "b".repeat(64), "corestore").parent
        val noCorestore = dir("no_backup", "empty-dir")
        val outside = dir("outside", "corestore").parent
        Files.createSymbolicLink(noBackup.resolve("symlinked-legacy"), outside)

        val found = SafeDirScanner.findLegacyStoreDirs(noBackup.toFile()).toSet()

        assertTrue(found.contains(legacyTracker.toFile().absolutePath))
        assertTrue(found.contains(legacyNamed.toFile().absolutePath))
        assertTrue(found.contains(legacyHexDirect.toFile().absolutePath))
        assertFalse(found.contains(activeNode.toFile().absolutePath))
        assertFalse(found.contains(activeCast.toFile().absolutePath))
        assertFalse(found.contains(noCorestore.toFile().absolutePath))
        assertFalse(found.contains(noBackup.resolve("symlinked-legacy").toFile().absolutePath))
        assertEquals(3, found.size)
    }

    @Test
    fun purgeDirFilesRespectsKeepNamesAndNeverFollowsSymlinks() {
        val target = dir("cache", "lumen-art")
        val outside = dir("outside")
        writeBytes(outside, "precious.dat", 8192)
        writeBytes(target, "loopback-origins.txt", 32)
        writeBytes(target, "thumb1.img", 2048)
        writeBytes(dir("cache", "lumen-art", "nested"), "thumb2.img", 1024)
        Files.createSymbolicLink(target.resolve("escape"), outside)

        val freed = SafeDirScanner.purgeDirFiles(target.toFile(), keepNames = setOf("loopback-origins.txt"))

        assertEquals(3072L, freed)
        assertTrue(Files.isRegularFile(target.resolve("loopback-origins.txt")))
        assertFalse(Files.exists(target.resolve("thumb1.img")))
        assertTrue("symlink target outside cache must stay untouched", Files.isRegularFile(outside.resolve("precious.dat")))
    }

    @Test
    fun audioStreamCacheClearUnpinnedProtectsKeepKeyAndPinnedTracks() {
        val cacheDir = dir("music-queue-cache").toFile()
        val cache = AudioStreamCache(cacheDir)
        cache.putBytes("track-active", ByteArray(1000) { 1 })
        cache.putBytes("track-pinned", ByteArray(2000) { 2 })
        cache.putBytes("track-old", ByteArray(3000) { 3 })
        cache.pin("track-pinned")

        val freed = cache.clearUnpinned(keepKey = "track-active")

        assertEquals(3000L, freed)
        assertTrue(cache.isCached("track-active"))
        assertTrue(cache.isCached("track-pinned"))
        assertFalse(cache.isCached("track-old"))
    }
}
