package com.peartube.app

import java.io.File
import java.io.IOException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.attribute.BasicFileAttributes

/**
 * Measures the app's own storage dirs. Each walk starts at the exact dir the app was given, refuses a dir that
 * is itself a symlink, and never follows links below it. Names outside a fixed list are redacted.
 */
internal object SafeDirScanner {
    private const val MAX_DEPTH = 9

    private val hexOnlyRegex = Regex("^[0-9a-fA-F]{12,}$")

    private val allowedDataChildren = listOf(
        "databases",
        "shared_prefs",
        "datastore",
        "app_webview",
    )

    private val allowedNoBackupChildren = setOf(
        "node",
        "cast",
        "trackers",
        "peartube",
        "peartube-cast",
        "default",
        "linked",
        "channels-v2",
        "corestore",
        "account-store",
        "cache",
        "tmp",
        "worklet",
        "androidx.work.workdb",
    )

    private fun readAttrsNoFollow(path: Path): BasicFileAttributes? =
        try {
            Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        }

    /** A real (non-symlink) directory at [path], or null. */
    private fun realDir(path: Path): Path? {
        val attrs = readAttrsNoFollow(path) ?: return null
        return if (attrs.isDirectory && !attrs.isSymbolicLink) path else null
    }

    /** Total bytes and count of regular files under [dir]; symlinks are skipped, unreadable entries ignored. */
    private fun walk(dir: Path): Pair<Long, Int> {
        var bytes = 0L
        var files = 0
        val visitor = object : SimpleFileVisitor<Path>() {
            override fun visitFile(file: Path, attrs: BasicFileAttributes): FileVisitResult {
                if (attrs.isRegularFile) {
                    bytes += attrs.size()
                    files++
                }
                return FileVisitResult.CONTINUE
            }

            override fun visitFileFailed(file: Path, exc: IOException): FileVisitResult = FileVisitResult.CONTINUE

            override fun postVisitDirectory(visited: Path, exc: IOException?): FileVisitResult = FileVisitResult.CONTINUE
        }
        try {
            Files.walkFileTree(dir, emptySet(), MAX_DEPTH, visitor)
        } catch (_: IOException) {
            // Partial totals are still useful; the visitor already skips unreadable entries.
        } catch (_: SecurityException) {
        }
        return bytes to files
    }

    private fun sanitizeNoBackupChildName(name: String, unknownIndex: IntArray): String {
        if (name in allowedNoBackupChildren) return "noBackup/$name"
        if (hexOnlyRegex.matches(name)) return "noBackup/${name.take(12).lowercase()}"
        unknownIndex[0] += 1
        return "noBackup/dir#${unknownIndex[0]}"
    }

    private fun listChildDirs(dir: Path): List<Path> =
        try {
            Files.newDirectoryStream(dir).use { stream -> stream.mapNotNull { realDir(it) } }
        } catch (_: IOException) {
            emptyList()
        } catch (_: SecurityException) {
            emptyList()
        }

    internal fun scanAppStorageDirs(
        dataDir: File?,
        noBackupDir: File?,
        filesDir: File?,
        cacheDir: File?,
        externalFilesDir: File? = null,
    ): List<StorageDirUsage> {
        val dirs = mutableListOf<StorageDirUsage>()

        fun addFixed(name: String, target: File?) {
            val dir = target?.toPath()?.let(::realDir) ?: return
            val (b, f) = walk(dir)
            dirs.add(StorageDirUsage(name = name, bytes = b, files = f))
        }

        addFixed("noBackupFilesDir", noBackupDir)
        addFixed("filesDir", filesDir)
        addFixed("cacheDir", cacheDir)
        addFixed("externalFilesDir", externalFilesDir)
        // Subdirs are measured only when the cache root itself is a real dir, so a symlinked root is never traversed.
        if (cacheDir != null && realDir(cacheDir.toPath()) != null) {
            addFixed("cache/music-queue-cache", File(cacheDir, "music-queue-cache"))
            addFixed("cache/lumen-art", File(cacheDir, "lumen-art"))
            addFixed("cache/tmp", File(cacheDir, "tmp"))
        }

        val dataRoot = dataDir?.toPath()?.let(::realDir)
        if (dataRoot != null) {
            for (name in allowedDataChildren) {
                val child = realDir(dataRoot.resolve(name)) ?: continue
                val (b, f) = walk(child)
                if (b <= 0L && f <= 0) continue
                dirs.add(StorageDirUsage(name = "data/$name", bytes = b, files = f))
            }
        }

        val noBackupRoot = noBackupDir?.toPath()?.let(::realDir)
        if (noBackupRoot != null) {
            val unknownIndex = intArrayOf(0)
            val children = listChildDirs(noBackupRoot)
                .map { (it.fileName?.toString() ?: "") to walk(it) }
                .filter { it.first.isNotEmpty() }
                .sortedByDescending { it.second.first }
            for ((rawName, stats) in children) {
                dirs.add(
                    StorageDirUsage(
                        name = sanitizeNoBackupChildName(rawName, unknownIndex),
                        bytes = stats.first,
                        files = stats.second,
                    ),
                )
            }
        }
        return dirs.sortedByDescending { it.bytes }
    }

    /**
     * Finds pre-unification legacy store folders under [noBackupDir] (both children of `trackers` and any
     * direct non-symlink child other than `node`, `cast`, and `trackers`) that hold a real `corestore` dir.
     */
    internal fun findLegacyStoreDirs(noBackupDir: File?): List<String> {
        val root = noBackupDir?.toPath()?.let(::realDir) ?: return emptyList()
        val found = LinkedHashSet<String>()
        val trackers = realDir(root.resolve("trackers"))
        if (trackers != null) {
            for (child in listChildDirs(trackers)) {
                val name = child.fileName?.toString().orEmpty()
                if (name == "node" || name == "cast") continue
                if (realDir(child.resolve("corestore")) != null) {
                    found.add(child.toFile().absolutePath)
                }
            }
        }
        for (child in listChildDirs(root)) {
            val name = child.fileName?.toString().orEmpty()
            if (name == "node" || name == "cast" || name == "trackers") continue
            if (realDir(child.resolve("corestore")) != null) {
                found.add(child.toFile().absolutePath)
            }
        }
        return found.toList()
    }

    /**
     * Deletes regular files (and empty real subdirs) inside [dir] without following symlinks and
     * without deleting [dir] itself. Returns total bytes of deleted regular files.
     */
    internal fun purgeDirFiles(dir: File?, keepNames: Set<String> = emptySet()): Long {
        val root = dir?.toPath()?.let(::realDir) ?: return 0L
        var freed = 0L
        fun purge(current: Path, depth: Int) {
            if (depth > MAX_DEPTH) return
            try {
                Files.newDirectoryStream(current).use { stream ->
                    for (entry in stream) {
                        val name = entry.fileName?.toString().orEmpty()
                        if (depth == 0 && name in keepNames) continue
                        val attrs = readAttrsNoFollow(entry) ?: continue
                        if (attrs.isSymbolicLink) continue
                        if (attrs.isRegularFile) {
                            if (runCatching { Files.deleteIfExists(entry) }.getOrDefault(false)) {
                                freed += attrs.size()
                            }
                        } else if (attrs.isDirectory) {
                            purge(entry, depth + 1)
                            try {
                                Files.deleteIfExists(entry)
                            } catch (_: IOException) {
                                // Directory may still hold kept or symlinked entries.
                            } catch (_: SecurityException) {
                            }
                        }
                    }
                }
            } catch (_: IOException) {
            } catch (_: SecurityException) {
            }
        }
        purge(root, 0)
        return freed
    }
}
