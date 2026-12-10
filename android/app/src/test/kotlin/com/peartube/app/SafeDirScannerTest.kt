package com.peartube.app

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

class SafeDirScannerTest {
    private lateinit var tmp: Path

    @Before
    fun setUp() {
        tmp = Files.createTempDirectory("safe-dir-scanner")
    }

    @After
    fun tearDown() {
        // Delete without following links so a symlink never takes its target with it.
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

    private fun file(parent: Path, name: String, size: Int) {
        Files.write(parent.resolve(name), ByteArray(size))
    }

    private fun symlink(link: Path, target: Path): Boolean =
        try {
            Files.createSymbolicLink(link, target)
            true
        } catch (_: Exception) {
            false
        }

    private fun scan(noBackup: Path?, files: Path?, cache: Path?): Map<String, StorageDirUsage> =
        SafeDirScanner.scanAppStorageDirs(
            dataDir = tmp.toFile(),
            noBackupDir = noBackup?.toFile(),
            filesDir = files?.toFile(),
            cacheDir = cache?.toFile(),
        ).associateBy { it.name }

    @Test
    fun sumsRegularFileSizesAndSanitizesUnknownNames() {
        val noBackup = dir("no_backup")
        file(dir("no_backup", "node"), "a", 100)
        file(dir("no_backup", "trackers", "t1"), "b", 200)
        file(dir("no_backup", "private-custom-name"), "c", 50)
        file(dir("no_backup", "abcdef0123456789abcd"), "d", 30)
        val files = dir("files")
        file(files, "f", 321)
        val cache = dir("cache")
        file(dir("cache", "music-queue-cache"), "q", 2048)
        file(dir("cache", "lumen-art"), "l", 512)
        file(cache, "c", 1)

        val byName = scan(noBackup, files, cache)

        assertEquals(380L, byName["noBackupFilesDir"]?.bytes)
        assertEquals(4, byName["noBackupFilesDir"]?.files)
        assertEquals(321L, byName["filesDir"]?.bytes)
        assertEquals(2561L, byName["cacheDir"]?.bytes)
        assertEquals(2048L, byName["cache/music-queue-cache"]?.bytes)
        assertEquals(512L, byName["cache/lumen-art"]?.bytes)
        assertNull(byName["cache/tmp"])
        assertEquals(100L, byName["noBackup/node"]?.bytes)
        assertEquals(200L, byName["noBackup/trackers"]?.bytes)
        assertEquals(30L, byName["noBackup/abcdef012345"]?.bytes)
        assertEquals(50L, byName["noBackup/dir#1"]?.bytes)
        assertFalse(byName.keys.any { it.contains("private-custom-name") })
    }

    @Test
    fun skipsSymlinkedChildren() {
        val outside = dir("outside")
        file(outside, "big", 8192)
        val noBackup = dir("no_backup")
        file(dir("no_backup", "node"), "a", 10)
        val files = dir("files")
        file(files, "f", 5)
        val cache = dir("cache")
        assumeTrue(
            symlink(noBackup.resolve("escape"), outside) &&
                symlink(files.resolve("link"), outside) &&
                symlink(files.resolve("file-link"), outside.resolve("big")) &&
                symlink(cache.resolve("tmp"), outside),
        )

        val byName = scan(noBackup, files, cache)

        assertEquals(10L, byName["noBackupFilesDir"]?.bytes)
        assertEquals(5L, byName["filesDir"]?.bytes)
        assertEquals(1, byName["filesDir"]?.files)
        assertEquals(0L, byName["cacheDir"]?.bytes)
        assertNull("symlinked cache/tmp must not be measured", byName["cache/tmp"])
        assertNull("symlinked noBackup child must not be listed", byName["noBackup/dir#1"])
        assertTrue(byName.values.none { it.bytes >= 8192L })
    }

    @Test
    fun symlinkedRootDirsReturnNothing() {
        val real = dir("real")
        file(real, "secret", 4096)
        file(dir("real", "node"), "a", 64)
        file(dir("real", "music-queue-cache"), "q", 8)
        val links = dir("links")
        val noBackupLink = links.resolve("no_backup")
        val filesLink = links.resolve("files")
        val cacheLink = links.resolve("cache")
        assumeTrue(symlink(noBackupLink, real) && symlink(filesLink, real) && symlink(cacheLink, real))

        val dirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = links.toFile(),
            noBackupDir = noBackupLink.toFile(),
            filesDir = filesLink.toFile(),
            cacheDir = cacheLink.toFile(),
            externalFilesDir = File(links.toFile(), "missing"),
        )

        assertEquals(emptyList<StorageDirUsage>(), dirs)
    }
}
