package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class SafeDirScannerTest {
    @Test
    fun `scans anchored app dirs and skips symlinked files, dirs, and symlinked targets`() {
        val sandbox = Files.createTempDirectory("peartube-safe-scan-")
        val outside = Files.createTempDirectory("peartube-outside-")
        try {
            val outsideFile = outside.resolve("secret.bin")
            Files.write(outsideFile, ByteArray(4096) { 7 })

            val dataDir = sandbox.resolve("app-data")
            val noBackup = dataDir.resolve("no_backup")
            val filesDir = dataDir.resolve("files")
            val cacheDir = dataDir.resolve("cache")
            val musicQueue = cacheDir.resolve("music-queue-cache")
            val lumenArt = cacheDir.resolve("lumen-art")
            val hexFolder = noBackup.resolve("a".repeat(64))

            Files.createDirectories(hexFolder)
            Files.createDirectories(filesDir)
            Files.createDirectories(musicQueue)
            Files.createDirectories(lumenArt)

            Files.write(hexFolder.resolve("chunk.bin"), ByteArray(1234) { 1 })
            Files.write(filesDir.resolve("state.json"), ByteArray(321) { 2 })
            Files.write(musicQueue.resolve("track.opus"), ByteArray(2048) { 3 })
            Files.write(lumenArt.resolve("cover.jpg"), ByteArray(512) { 4 })

            // Symlinked file & symlinked directory inside app dirs MUST be skipped.
            Files.createSymbolicLink(noBackup.resolve("escape-file.bin"), outsideFile)
            Files.createSymbolicLink(noBackup.resolve("escape-dir"), outside)
            Files.createSymbolicLink(cacheDir.resolve("tmp"), outside)

            val dirs = SafeDirScanner.scanAppStorageDirs(
                dataDir = dataDir.toFile(),
                noBackupDir = noBackup.toFile(),
                filesDir = filesDir.toFile(),
                cacheDir = cacheDir.toFile(),
            )
            val byName = dirs.associateBy { it.name }

            assertEquals(1234L, byName["noBackupFilesDir"]?.bytes)
            assertEquals(1, byName["noBackupFilesDir"]?.files)
            assertEquals(321L, byName["filesDir"]?.bytes)
            assertEquals(1, byName["filesDir"]?.files)
            assertEquals(2560L, byName["cacheDir"]?.bytes)
            assertEquals(2, byName["cacheDir"]?.files)
            assertEquals(2048L, byName["cache/music-queue-cache"]?.bytes)
            assertEquals(512L, byName["cache/lumen-art"]?.bytes)
            assertNull("symlinked cache/tmp must not be measured", byName["cache/tmp"])
            assertNull("symlinked escape-dir must not be measured", byName["noBackup/escape-dir"])

            // 64-hex folder name must be redacted to 12 chars.
            val redactedChild = byName["noBackup/${"a".repeat(12)}"]
            assertNotNull("redacted hex child should be present", redactedChild)
            assertEquals(1234L, redactedChild?.bytes)
            assertTrue(
                "no 32+ hex token may remain in scanned names",
                dirs.none { Regex("[0-9a-fA-F]{32,}").containsMatchIn(it.name) },
            )
        } finally {
            sandbox.toFile().deleteRecursively()
            outside.toFile().deleteRecursively()
        }
    }

    @Test
    fun `rejects symlinked target dir even inside real dataDir`() {
        val sandbox = Files.createTempDirectory("peartube-safe-scan-target-")
        val outside = Files.createTempDirectory("peartube-outside-target-")
        try {
            Files.write(outside.resolve("secret.bin"), ByteArray(8192) { 9 })
            val dataDir = sandbox.resolve("app-data")
            Files.createDirectories(dataDir)
            val symlinkNoBackup = dataDir.resolve("no_backup")
            Files.createSymbolicLink(symlinkNoBackup, outside)

            val dirs = SafeDirScanner.scanAppStorageDirs(
                dataDir = dataDir.toFile(),
                noBackupDir = symlinkNoBackup.toFile(),
                filesDir = null,
                cacheDir = null,
            )
            assertFalse(
                "symlinked noBackupFilesDir must never be followed",
                dirs.any { it.name == "noBackupFilesDir" },
            )
            assertEquals(0, dirs.size)
        } finally {
            sandbox.toFile().deleteRecursively()
            outside.toFile().deleteRecursively()
        }
    }
}
