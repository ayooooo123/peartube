package com.peartube.app

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.SecureDirectoryStream
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.BasicFileAttributes

internal object SafeDirScanner {
    private val hexOnlyRegex = Regex("^[0-9a-fA-F]{12,}$")

    private val allowedNoBackupChildren = setOf(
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

    private val allowedSystemSymlinks: Map<String, List<String>> = mapOf(
        "/data/data" to listOf("data", "user", "0"),
        "/data/user/0" to listOf("data", "data"),
        "/home" to listOf("var", "home"),
    )

    private fun closeQuietly(stream: Closeable?) {
        if (stream == null) return
        try {
            stream.close()
        } catch (_: IOException) {
            // Best-effort teardown during directory scan cleanup.
        }
    }

    private fun openSystemRoot(): SecureDirectoryStream<Path>? =
        try {
            val ds = Files.newDirectoryStream(Paths.get("/"))
            val sds = ds as? SecureDirectoryStream<Path>
            if (sds == null) {
                closeQuietly(ds)
                null
            } else {
                sds
            }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        }

    internal fun isSupported(rootOpener: () -> SecureDirectoryStream<Path>? = ::openSystemRoot): Boolean {
        val root = rootOpener() ?: return false
        closeQuietly(root)
        return true
    }

    private fun readAttrs(
        sds: SecureDirectoryStream<Path>,
        name: Path,
        followLinks: Boolean = false,
    ): BasicFileAttributes? =
        try {
            val view = if (followLinks) {
                sds.getFileAttributeView(name, BasicFileAttributeView::class.java)
            } else {
                sds.getFileAttributeView(name, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
            }
            view?.readAttributes()
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        }

    private fun openChildSecureDir(
        parent: SecureDirectoryStream<Path>,
        segment: Path,
    ): SecureDirectoryStream<Path>? =
        try {
            val child = parent.newDirectoryStream(segment, LinkOption.NOFOLLOW_LINKS)
            val sds = child as? SecureDirectoryStream<Path>
            if (sds == null) {
                closeQuietly(child)
                null
            } else {
                sds
            }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        }

    private fun openExactSegmentsNoFollow(
        segments: List<String>,
        rootOpener: () -> SecureDirectoryStream<Path>?,
    ): SecureDirectoryStream<Path>? {
        var current = rootOpener() ?: return null
        for (segName in segments) {
            if (segName.isEmpty() || segName == "." || segName == "..") {
                closeQuietly(current)
                return null
            }
            val seg = Paths.get(segName)
            val attrs = readAttrs(current, seg, followLinks = false)
            if (attrs == null || attrs.isSymbolicLink || !attrs.isDirectory) {
                closeQuietly(current)
                return null
            }
            val next = openChildSecureDir(current, seg)
            closeQuietly(current)
            if (next == null) return null
            current = next
        }
        return current
    }

    private fun openAnchoredSecureDir(
        abs: Path,
        rootOpener: () -> SecureDirectoryStream<Path>?,
    ): SecureDirectoryStream<Path>? {
        var current = rootOpener() ?: return null
        var curPath = ""
        var hopped = 0
        val queue = ArrayDeque<String>()
        for (i in 0 until abs.nameCount) {
            queue.addLast(abs.getName(i).toString())
        }
        while (queue.isNotEmpty()) {
            val segName = queue.removeFirst()
            if (segName.isEmpty() || segName == "." || segName == "..") {
                closeQuietly(current)
                return null
            }
            val seg = Paths.get(segName)
            val attrs = readAttrs(current, seg, followLinks = false)
            if (attrs == null) {
                closeQuietly(current)
                return null
            }
            if (attrs.isSymbolicLink) {
                val candidate = "$curPath/$segName"
                val allowedTarget = if (hopped < 1) allowedSystemSymlinks[candidate] else null
                if (allowedTarget == null) {
                    closeQuietly(current)
                    return null
                }
                val followedAttrs = readAttrs(current, seg, followLinks = true)
                val targetDir = openExactSegmentsNoFollow(allowedTarget, rootOpener)
                val targetDotAttrs = targetDir?.let { readAttrs(it, Paths.get("."), followLinks = false) }
                val keysMatch =
                    followedAttrs != null &&
                    targetDotAttrs != null &&
                    followedAttrs.isDirectory &&
                    targetDotAttrs.isDirectory &&
                    followedAttrs.fileKey() != null &&
                    followedAttrs.fileKey() == targetDotAttrs.fileKey()
                closeQuietly(current)
                if (!keysMatch || targetDir == null) {
                    closeQuietly(targetDir)
                    return null
                }
                current = targetDir
                curPath = "/" + allowedTarget.joinToString("/")
                hopped++
                continue
            }
            if (!attrs.isDirectory) {
                closeQuietly(current)
                return null
            }
            val next = openChildSecureDir(current, seg)
            closeQuietly(current)
            if (next == null) return null
            current = next
            curPath = "$curPath/$segName"
        }
        return current
    }

    private fun openRelativeSecureDir(
        anchor: SecureDirectoryStream<Path>,
        relativePath: Path,
    ): SecureDirectoryStream<Path>? {
        val count = relativePath.nameCount
        if (count == 0) return null
        var current: SecureDirectoryStream<Path> = anchor
        val opened = mutableListOf<SecureDirectoryStream<Path>>()
        for (i in 0 until count) {
            val segment = relativePath.getName(i)
            val segName = segment.toString()
            if (segName.isEmpty() || segName == "." || segName == "..") {
                opened.asReversed().forEach(::closeQuietly)
                return null
            }
            val attrs = readAttrs(current, segment, followLinks = false)
            if (attrs == null || attrs.isSymbolicLink || !attrs.isDirectory) {
                opened.asReversed().forEach(::closeQuietly)
                return null
            }
            val next = openChildSecureDir(current, segment)
            if (next == null) {
                opened.asReversed().forEach(::closeQuietly)
                return null
            }
            opened.add(next)
            current = next
        }
        for (i in 0 until opened.size - 1) {
            closeQuietly(opened[i])
        }
        return opened.last()
    }

    private fun walkSecureDir(sds: SecureDirectoryStream<Path>, depth: Int): Pair<Long, Int> {
        if (depth > 8) return 0L to 0
        var bytes = 0L
        var files = 0
        for (entry in sds) {
            val name = entry.fileName ?: continue
            val nameStr = name.toString()
            if (nameStr.isEmpty() || nameStr == "." || nameStr == "..") continue
            val attrs = readAttrs(sds, name, followLinks = false) ?: continue
            if (attrs.isSymbolicLink) continue
            if (attrs.isDirectory) {
                val child = openChildSecureDir(sds, name) ?: continue
                child.use { childSds ->
                    val (b, f) = walkSecureDir(childSds, depth + 1)
                    bytes += b
                    files += f
                }
            } else if (attrs.isRegularFile) {
                bytes += attrs.size()
                files++
            }
        }
        return bytes to files
    }

    private fun openTargetUnderAnchor(
        anchorAbs: Path?,
        anchorSds: SecureDirectoryStream<Path>?,
        target: File?,
        rootOpener: () -> SecureDirectoryStream<Path>?,
    ): SecureDirectoryStream<Path>? {
        if (target == null) return null
        val targetAbs = target.toPath().toAbsolutePath().normalize()
        if (anchorAbs != null && anchorSds != null && targetAbs.startsWith(anchorAbs)) {
            if (targetAbs == anchorAbs) {
                return openAnchoredSecureDir(targetAbs, rootOpener)
            }
            val rel = anchorAbs.relativize(targetAbs)
            return openRelativeSecureDir(anchorSds, rel)
        }
        return openAnchoredSecureDir(targetAbs, rootOpener)
    }

    private fun sanitizeNoBackupChildName(name: String, unknownIndex: IntArray): String {
        if (name in allowedNoBackupChildren) return "noBackup/$name"
        if (hexOnlyRegex.matches(name)) return "noBackup/${name.take(12).lowercase()}"
        unknownIndex[0] += 1
        return "noBackup/dir#${unknownIndex[0]}"
    }

    internal fun scanAppStorageDirs(
        dataDir: File?,
        noBackupDir: File?,
        filesDir: File?,
        cacheDir: File?,
        externalFilesDir: File? = null,
        rootOpener: () -> SecureDirectoryStream<Path>? = ::openSystemRoot,
    ): List<StorageDirUsage> {
        if (!isSupported(rootOpener)) return emptyList()
        val dataAbs = dataDir?.toPath()?.toAbsolutePath()?.normalize()
        val dataSds = dataAbs?.let { openAnchoredSecureDir(it, rootOpener) }
        val dirs = mutableListOf<StorageDirUsage>()
        try {
            fun addFixed(name: String, target: File?) {
                val sds = openTargetUnderAnchor(dataAbs, dataSds, target, rootOpener) ?: return
                val (b, f) = sds.use { walkSecureDir(it, 0) }
                dirs.add(StorageDirUsage(name = name, bytes = b, files = f))
            }

            addFixed("noBackupFilesDir", noBackupDir)
            addFixed("filesDir", filesDir)
            addFixed("cacheDir", cacheDir)
            addFixed("externalFilesDir", externalFilesDir)
            if (cacheDir != null) {
                addFixed("cache/music-queue-cache", File(cacheDir, "music-queue-cache"))
                addFixed("cache/lumen-art", File(cacheDir, "lumen-art"))
                addFixed("cache/tmp", File(cacheDir, "tmp"))
            }

            if (noBackupDir != null) {
                openTargetUnderAnchor(dataAbs, dataSds, noBackupDir, rootOpener)?.use { rootSds ->
                    val unknownIndex = intArrayOf(0)
                    val children = mutableListOf<Pair<String, Pair<Long, Int>>>()
                    for (entry in rootSds) {
                        val childName = entry.fileName ?: continue
                        val rawName = childName.toString()
                        if (rawName.isEmpty() || rawName == "." || rawName == "..") continue
                        val attrs = readAttrs(rootSds, childName, followLinks = false) ?: continue
                        if (attrs.isSymbolicLink || !attrs.isDirectory) continue
                        val childSds = openChildSecureDir(rootSds, childName) ?: continue
                        val stats = childSds.use { walkSecureDir(it, 0) }
                        children.add(rawName to stats)
                    }
                    children.sortByDescending { it.second.first }
                    for ((rawName, stats) in children) {
                        dirs.add(
                            StorageDirUsage(
                                name = sanitizeNoBackupChildName(rawName, unknownIndex),
                                bytes = stats.first,
                                files = stats.second,
                            )
                        )
                    }
                }
            }
        } finally {
            closeQuietly(dataSds)
        }
        return dirs.sortedByDescending { it.bytes }
    }
}
