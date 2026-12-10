package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.channels.SeekableByteChannel
import java.nio.file.CopyOption
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.OpenOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.SecureDirectoryStream
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.BasicFileAttributes
import java.nio.file.attribute.FileAttribute
import java.nio.file.attribute.FileAttributeView
import java.nio.file.attribute.FileTime

class SafeDirScannerTest {
    private sealed class VNode(val key: Any) {
        class Dir(key: Any, val children: LinkedHashMap<String, VNode> = linkedMapOf()) : VNode(key)
        class RegularFile(key: Any, val size: Long) : VNode(key)
        class Symlink(key: Any, val target: List<String>) : VNode(key)
    }

    private class FakeFs {
        private var nextKey = 1L
        val root = VNode.Dir(nextKey++)

        fun mkdirs(vararg segments: String): VNode.Dir {
            var cur = root
            for (seg in segments) {
                val existing = cur.children[seg]
                cur = when (existing) {
                    is VNode.Dir -> existing
                    null -> VNode.Dir(nextKey++).also { cur.children[seg] = it }
                    else -> error("Not a dir at $seg")
                }
            }
            return cur
        }

        fun addFile(dir: VNode.Dir, name: String, size: Long): VNode.RegularFile =
            VNode.RegularFile(nextKey++, size).also { dir.children[name] = it }

        fun addSymlink(dir: VNode.Dir, name: String, target: List<String>): VNode.Symlink =
            VNode.Symlink(nextKey++, target).also { dir.children[name] = it }

        fun resolve(segments: List<String>): VNode? {
            var cur: VNode = root
            for (seg in segments) {
                val dir = cur as? VNode.Dir ?: return null
                cur = dir.children[seg] ?: return null
            }
            return cur
        }

        fun openRoot(onIterateDir: ((VNode.Dir) -> Unit)? = null): SecureDirectoryStream<Path> =
            FakeSecureStream(this, root, Paths.get("/"), onIterateDir)
    }

    private class FakeAttrs(
        private val fileKey: Any,
        private val isDir: Boolean,
        private val isFile: Boolean,
        private val isLink: Boolean,
        private val byteSize: Long,
    ) : BasicFileAttributes {
        override fun lastModifiedTime(): FileTime = FileTime.fromMillis(0L)
        override fun lastAccessTime(): FileTime = FileTime.fromMillis(0L)
        override fun creationTime(): FileTime = FileTime.fromMillis(0L)
        override fun isRegularFile(): Boolean = isFile
        override fun isDirectory(): Boolean = isDir
        override fun isSymbolicLink(): Boolean = isLink
        override fun isOther(): Boolean = false
        override fun size(): Long = byteSize
        override fun fileKey(): Any = fileKey
    }

    private class FakeSecureStream(
        private val fs: FakeFs,
        private val dir: VNode.Dir,
        private val path: Path,
        private val onIterateDir: ((VNode.Dir) -> Unit)?,
    ) : SecureDirectoryStream<Path> {
        private var closed = false

        private fun resolveChild(rel: Path, followLinks: Boolean): VNode {
            if (closed) throw IOException("Stream closed")
            val name = rel.toString()
            if (name == ".") return dir
            val child = dir.children[name] ?: throw IOException("No such entry: $name")
            if (child is VNode.Symlink && followLinks) {
                return fs.resolve(child.target) ?: throw IOException("Dangling symlink: $name")
            }
            return child
        }

        override fun newDirectoryStream(path: Path, vararg options: LinkOption): SecureDirectoryStream<Path> {
            val noFollow = options.contains(LinkOption.NOFOLLOW_LINKS)
            val node = resolveChild(path, followLinks = !noFollow)
            val childDir = node as? VNode.Dir ?: throw IOException("Not a directory or symlink refused: $path")
            return FakeSecureStream(fs, childDir, this.path.resolve(path), onIterateDir)
        }

        @Suppress("UNCHECKED_CAST")
        override fun <V : FileAttributeView?> getFileAttributeView(
            path: Path,
            type: Class<V>,
            vararg options: LinkOption,
        ): V? {
            if (type != BasicFileAttributeView::class.java) return null
            val noFollow = options.contains(LinkOption.NOFOLLOW_LINKS)
            return object : BasicFileAttributeView {
                override fun name(): String = "basic"
                override fun readAttributes(): BasicFileAttributes {
                    val node = resolveChild(path, followLinks = !noFollow)
                    return when (node) {
                        is VNode.Dir -> FakeAttrs(node.key, isDir = true, isFile = false, isLink = false, byteSize = 0L)
                        is VNode.RegularFile -> FakeAttrs(node.key, isDir = false, isFile = true, isLink = false, byteSize = node.size)
                        is VNode.Symlink -> FakeAttrs(node.key, isDir = false, isFile = false, isLink = true, byteSize = 0L)
                    }
                }
                override fun setTimes(a: FileTime?, b: FileTime?, c: FileTime?) = Unit
            } as V
        }

        override fun <V : FileAttributeView?> getFileAttributeView(type: Class<V>): V? =
            getFileAttributeView(Paths.get("."), type, LinkOption.NOFOLLOW_LINKS)

        override fun iterator(): MutableIterator<Path> {
            if (closed) throw IOException("Stream closed")
            onIterateDir?.invoke(dir)
            val entries = dir.children.keys.map { path.resolve(it) }.toMutableList()
            return entries.iterator()
        }

        override fun close() {
            closed = true
        }

        override fun newByteChannel(p: Path, o: MutableSet<out OpenOption>, vararg a: FileAttribute<*>): SeekableByteChannel =
            throw UnsupportedOperationException()

        override fun deleteFile(p: Path) = throw UnsupportedOperationException()
        override fun deleteDirectory(p: Path) = throw UnsupportedOperationException()
        override fun move(s: Path, t: SecureDirectoryStream<Path>, d: Path) = throw UnsupportedOperationException()
    }

    private fun deleteTreeNoFollow(root: Path) {
        if (!Files.exists(root, LinkOption.NOFOLLOW_LINKS)) return
        Files.walkFileTree(
            root,
            object : SimpleFileVisitor<Path>() {
                override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                    Files.deleteIfExists(file)
                    return FileVisitResult.CONTINUE
                }

                override fun postVisitDirectory(dir: Path, exc: IOException?): FileVisitResult {
                    Files.deleteIfExists(dir)
                    return FileVisitResult.CONTINUE
                }
            }
        )
    }

    @Test
    fun `scans anchored SecureDirectoryStream dirs, skips symlinks, and redacts non-allowlisted names`() {
        val fs = FakeFs()
        val outside = fs.mkdirs("outside")
        fs.addFile(outside, "secret.bin", 4096L)

        val appRoot = fs.mkdirs("data", "data", "com.peartube.app")
        val noBackup = fs.mkdirs("data", "data", "com.peartube.app", "no_backup")
        val hexFolder = fs.mkdirs("data", "data", "com.peartube.app", "no_backup", "a".repeat(64))
        val trackersFolder = fs.mkdirs("data", "data", "com.peartube.app", "no_backup", "trackers")
        val customSecretFolder = fs.mkdirs("data", "data", "com.peartube.app", "no_backup", "my-private-user-dir")
        val filesDir = fs.mkdirs("data", "data", "com.peartube.app", "files")
        val cacheDir = fs.mkdirs("data", "data", "com.peartube.app", "cache")
        val musicQueue = fs.mkdirs("data", "data", "com.peartube.app", "cache", "music-queue-cache")
        val lumenArt = fs.mkdirs("data", "data", "com.peartube.app", "cache", "lumen-art")

        fs.addFile(hexFolder, "chunk.bin", 1234L)
        fs.addFile(trackersFolder, "meta.bin", 100L)
        fs.addFile(customSecretFolder, "notes.bin", 500L)
        fs.addFile(filesDir, "state.json", 321L)
        fs.addFile(musicQueue, "track.opus", 2048L)
        fs.addFile(lumenArt, "cover.jpg", 512L)

        // Allowlisted AOSP symlink /data/user/0 -> /data/data
        val dataUser = fs.mkdirs("data", "user")
        fs.addSymlink(dataUser, "0", listOf("data", "data"))

        // Symlinked file & symlinked dirs MUST be skipped.
        fs.addSymlink(noBackup, "escape-file.bin", listOf("outside", "secret.bin"))
        fs.addSymlink(noBackup, "escape-dir", listOf("outside"))
        fs.addSymlink(cacheDir, "tmp", listOf("outside"))

        assertNotNull(appRoot)
        val dirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = File("/data/user/0/com.peartube.app"),
            noBackupDir = File("/data/user/0/com.peartube.app/no_backup"),
            filesDir = File("/data/user/0/com.peartube.app/files"),
            cacheDir = File("/data/user/0/com.peartube.app/cache"),
            rootOpener = { fs.openRoot() },
        )
        val byName = dirs.associateBy { it.name }

        assertEquals(1834L, byName["noBackupFilesDir"]?.bytes)
        assertEquals(3, byName["noBackupFilesDir"]?.files)
        assertEquals(321L, byName["filesDir"]?.bytes)
        assertEquals(1, byName["filesDir"]?.files)
        assertEquals(2560L, byName["cacheDir"]?.bytes)
        assertEquals(2, byName["cacheDir"]?.files)
        assertEquals(2048L, byName["cache/music-queue-cache"]?.bytes)
        assertEquals(512L, byName["cache/lumen-art"]?.bytes)
        assertNull("symlinked cache/tmp must not be measured", byName["cache/tmp"])
        assertNull("symlinked escape-dir must not be measured", byName["noBackup/escape-dir"])

        // Allowlisted child stays verbatim; 64-hex child truncates to 12 hex; custom child becomes opaque label.
        assertEquals(100L, byName["noBackup/trackers"]?.bytes)
        assertEquals(1234L, byName["noBackup/${"a".repeat(12)}"]?.bytes)
        assertEquals(500L, byName["noBackup/dir#1"]?.bytes)
        assertTrue(
            "custom private folder name must never leak into output",
            dirs.none { it.name.contains("my-private-user-dir") },
        )
        assertTrue(
            "no 32+ hex token may remain in scanned names",
            dirs.none { Regex("[0-9a-fA-F]{32,}").containsMatchIn(it.name) },
        )
    }

    @Test
    fun `rejects symlinked target dir, bad system symlink redirect, and mid-scan symlink swap`() {
        val fs = FakeFs()
        val outside = fs.mkdirs("outside")
        fs.addFile(outside, "secret.bin", 8192L)

        // 1. Symlinked noBackupDir inside real dataDir is rejected.
        val appDir = fs.mkdirs("data", "data", "com.peartube.app")
        fs.addSymlink(appDir, "no_backup", listOf("outside"))
        val symlinkTargetDirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = File("/data/data/com.peartube.app"),
            noBackupDir = File("/data/data/com.peartube.app/no_backup"),
            filesDir = null,
            cacheDir = null,
            rootOpener = { fs.openRoot() },
        )
        assertEquals(0, symlinkTargetDirs.size)

        // 2. /data/user/0 pointing to /outside instead of /data/data MUST be rejected.
        val dataUser = fs.mkdirs("data", "user")
        fs.addSymlink(dataUser, "0", listOf("outside"))
        val hijackedUserDirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = File("/data/user/0"),
            noBackupDir = File("/data/user/0"),
            filesDir = null,
            cacheDir = null,
            rootOpener = { fs.openRoot() },
        )
        assertEquals(0, hijackedUserDirs.size)

        // 3. Transient swap of child directory to symlink during iteration MUST fail closed (never read outside).
        val swapParent = fs.mkdirs("data", "data", "com.peartube.swap", "files")
        val sub = fs.mkdirs("data", "data", "com.peartube.swap", "files", "sub")
        fs.addFile(sub, "local.bin", 128L)
        var swapped = false
        val swapDirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = File("/data/data/com.peartube.swap"),
            noBackupDir = null,
            filesDir = File("/data/data/com.peartube.swap/files"),
            cacheDir = null,
            rootOpener = {
                fs.openRoot { iteratedDir ->
                    if (!swapped && iteratedDir === swapParent) {
                        swapped = true
                        swapParent.children["sub"] = VNode.Symlink(99999L, listOf("outside"))
                    }
                }
            },
        )
        assertTrue("mid-scan swap hook executed", swapped)
        val filesUsage = swapDirs.find { it.name == "filesDir" }
        assertNotNull(filesUsage)
        assertEquals("swapped symlink child must contribute 0 bytes, never 8192", 0L, filesUsage?.bytes)
    }

    @Test
    fun `real host filesystem enforces SecureDirectoryStream or fails closed without fallback`() {
        val sandbox = Files.createTempDirectory("peartube-safe-scan-")
        val outside = Files.createTempDirectory("peartube-outside-")
        try {
            Files.write(outside.resolve("secret.bin"), ByteArray(4096) { 7 })
            val dataDir = sandbox.resolve("app-data")
            val noBackup = dataDir.resolve("no_backup")
            val customDir = noBackup.resolve("private-custom-name")
            val filesDir = dataDir.resolve("files")
            Files.createDirectories(customDir)
            Files.createDirectories(filesDir)
            Files.write(customDir.resolve("chunk.bin"), ByteArray(512) { 1 })
            Files.write(filesDir.resolve("state.json"), ByteArray(256) { 2 })
            Files.createSymbolicLink(noBackup.resolve("escape-dir"), outside)

            val dirs = SafeDirScanner.scanAppStorageDirs(
                dataDir = dataDir.toFile(),
                noBackupDir = noBackup.toFile(),
                filesDir = filesDir.toFile(),
                cacheDir = null,
            )
            if (SafeDirScanner.isSupported()) {
                val byName = dirs.associateBy { it.name }
                assertEquals(512L, byName["noBackupFilesDir"]?.bytes)
                assertEquals(256L, byName["filesDir"]?.bytes)
                assertEquals(512L, byName["noBackup/dir#1"]?.bytes)
                assertFalse(dirs.any { it.name.contains("private-custom-name") })
                assertNull(byName["noBackup/escape-dir"])
            } else {
                // Platforms without SecureDirectoryStream (e.g. macOS JVM) fail closed with no pathname fallback.
                assertEquals(emptyList<StorageDirUsage>(), dirs)
            }
        } finally {
            deleteTreeNoFollow(sandbox)
            deleteTreeNoFollow(outside)
        }
    }
}
