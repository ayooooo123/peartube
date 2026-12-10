package com.peartube.app

import java.io.File
import java.nio.file.DirectoryStream
import java.nio.file.Files
import java.nio.file.LinkOption
import java.nio.file.Path
import java.nio.file.Paths
import java.nio.file.SecureDirectoryStream
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.BasicFileAttributes

internal object SafeDirScanner {
    private val longHexRegex = Regex("[0-9a-fA-F]{32,}")

    fun redactHexTokens(value: String): String =
        longHexRegex.replace(value) { it.value.take(12) }

    private fun isAllowedSystemRootSymlink(path: Path): Boolean {
        val target = runCatching { Files.readSymbolicLink(path).toString().trimStart('/') }.getOrNull()
            ?: return false
        return when (path.toString()) {
            "/var" -> target == "private/var"
            "/tmp" -> target == "private/tmp"
            "/etc" -> target == "private/etc"
            "/home" -> target == "var/home"
            else -> false
        }
    }

    private fun hasUnsafeSymlinkPath(abs: Path): Boolean {
        if (!Files.exists(abs, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(abs)) return true
        var cur = abs.parent
        while (cur != null && cur.parent != null) {
            val attrs = runCatching {
                Files.readAttributes(cur, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
            }.getOrNull() ?: return true
            if (attrs.isSymbolicLink) {
                if (cur.parent?.parent != null || !isAllowedSystemRootSymlink(cur)) return true
            } else if (!attrs.isDirectory) {
                return true
            }
            cur = cur.parent
        }
        return false
    }

    private data class AnchoredRoot(
        val path: Path,
        val realPath: Path,
        val fileKey: Any?,
        val secureStream: SecureDirectoryStream<Path>?,
    ) : AutoCloseable {
        override fun close() {
            secureStream?.close()
        }
    }

    private fun readNoFollowAttrs(path: Path): BasicFileAttributes? =
        runCatching {
            Files.readAttributes(path, BasicFileAttributes::class.java, LinkOption.NOFOLLOW_LINKS)
        }.getOrNull()

    private fun verifyPathIdentity(path: Path, expectedKey: Any?, expectedReal: Path): Boolean {
        val attrs = readNoFollowAttrs(path) ?: return false
        if (attrs.isSymbolicLink || !attrs.isDirectory) return false
        if (expectedKey != null && attrs.fileKey() != expectedKey) return false
        val real = runCatching { path.toRealPath() }.getOrNull() ?: return false
        return real == expectedReal
    }

    private fun openAnchoredRoot(dir: File?): AnchoredRoot? {
        if (dir == null) return null
        val abs = dir.toPath().toAbsolutePath().normalize()
        if (hasUnsafeSymlinkPath(abs)) return null
        val preAttrs = readNoFollowAttrs(abs) ?: return null
        if (preAttrs.isSymbolicLink || !preAttrs.isDirectory) return null
        val preReal = runCatching { abs.toRealPath() }.getOrNull() ?: return null
        val preKey = preAttrs.fileKey()
        val ds = runCatching { Files.newDirectoryStream(abs) }.getOrNull() ?: return null
        val sds = ds as? SecureDirectoryStream<Path>
        if (sds != null) {
            val openedAttrs = runCatching {
                sds.getFileAttributeView(Paths.get("."), BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
            }.getOrNull()
            val openedKey = openedAttrs?.fileKey()
            if (
                openedAttrs == null ||
                !openedAttrs.isDirectory ||
                (preKey != null && openedKey != preKey) ||
                !verifyPathIdentity(abs, preKey, preReal)
            ) {
                runCatching { sds.close() }
                return null
            }
            return AnchoredRoot(abs, preReal, preKey, sds)
        }
        // Platform without SecureDirectoryStream (e.g. macOS JVM): close the probe stream and verify identity.
        runCatching { ds.close() }
        if (!verifyPathIdentity(abs, preKey, preReal)) return null
        return AnchoredRoot(abs, preReal, preKey, null)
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
                opened.asReversed().forEach { runCatching { it.close() } }
                return null
            }
            val attrs = runCatching {
                current.getFileAttributeView(segment, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
            }.getOrNull()
            if (attrs == null || attrs.isSymbolicLink || !attrs.isDirectory) {
                opened.asReversed().forEach { runCatching { it.close() } }
                return null
            }
            val next = runCatching {
                current.newDirectoryStream(segment, LinkOption.NOFOLLOW_LINKS)
            }.getOrNull() as? SecureDirectoryStream<Path>
            if (next == null) {
                opened.asReversed().forEach { runCatching { it.close() } }
                return null
            }
            opened.add(next)
            current = next
        }
        for (i in 0 until opened.size - 1) {
            runCatching { opened[i].close() }
        }
        return opened.last()
    }

    private fun walkSecureDir(sds: SecureDirectoryStream<Path>, depth: Int): Pair<Long, Int> {
        if (depth > 8) return 0L to 0
        var bytes = 0L
        var files = 0
        for (entry in sds) {
            val name = entry.fileName ?: continue
            val attrs = runCatching {
                sds.getFileAttributeView(name, BasicFileAttributeView::class.java, LinkOption.NOFOLLOW_LINKS)
                    ?.readAttributes()
            }.getOrNull() ?: continue
            if (attrs.isSymbolicLink) continue
            if (attrs.isDirectory) {
                val child = runCatching {
                    sds.newDirectoryStream(name, LinkOption.NOFOLLOW_LINKS)
                }.getOrNull() ?: continue
                child.use { childDs ->
                    val childSds = childDs as? SecureDirectoryStream<Path> ?: return@use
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

    private fun walkVerifiedPathDir(dir: Path, expectedKey: Any?, expectedReal: Path, depth: Int): Pair<Long, Int> {
        if (depth > 8 || !verifyPathIdentity(dir, expectedKey, expectedReal)) return 0L to 0
        var bytes = 0L
        var files = 0
        val ds: DirectoryStream<Path> = runCatching { Files.newDirectoryStream(dir) }.getOrNull() ?: return 0L to 0
        ds.use { stream ->
            for (entry in stream) {
                if (!verifyPathIdentity(dir, expectedKey, expectedReal)) return 0L to 0
                val attrs = readNoFollowAttrs(entry) ?: continue
                if (attrs.isSymbolicLink) continue
                if (attrs.isDirectory) {
                    val childName = entry.fileName ?: continue
                    val childReal = expectedReal.resolve(childName)
                    val (b, f) = walkVerifiedPathDir(entry, attrs.fileKey(), childReal, depth + 1)
                    bytes += b
                    files += f
                } else if (attrs.isRegularFile) {
                    bytes += attrs.size()
                    files++
                }
            }
        }
        return if (verifyPathIdentity(dir, expectedKey, expectedReal)) bytes to files else 0L to 0
    }

    private fun measureSecureTree(
        sds: SecureDirectoryStream<Path>,
        rootLabel: String,
        childPrefix: String? = null,
        namedChildren: Set<String>? = null,
        out: MutableList<StorageDirUsage>,
    ) {
        var totalBytes = 0L
        var totalFiles = 0
        for (entry in sds) {
            val namePath = entry.fileName ?: continue
            val name = namePath.toString()
            val attrs = runCatching {
                sds.getFileAttributeView(
                    namePath,
                    BasicFileAttributeView::class.java,
                    LinkOption.NOFOLLOW_LINKS,
                )?.readAttributes()
            }.getOrNull() ?: continue
            if (attrs.isSymbolicLink) continue
            val (b, f) = if (attrs.isDirectory) {
                val child = runCatching {
                    sds.newDirectoryStream(namePath, LinkOption.NOFOLLOW_LINKS)
                }.getOrNull() ?: continue
                child.use { childDs ->
                    val childSds = childDs as? SecureDirectoryStream<Path> ?: return@use 0L to 0
                    walkSecureDir(childSds, 1)
                }
            } else if (attrs.isRegularFile) {
                attrs.size() to 1
            } else {
                continue
            }
            totalBytes += b
            totalFiles += f
            if (childPrefix != null && (namedChildren == null || name in namedChildren)) {
                out.add(StorageDirUsage(name = redactHexTokens("$childPrefix/$name"), bytes = b, files = f))
            }
        }
        out.add(StorageDirUsage(name = redactHexTokens(rootLabel), bytes = totalBytes, files = totalFiles))
    }

    private fun measureVerifiedPathTree(
        dir: Path,
        expectedKey: Any?,
        expectedReal: Path,
        rootLabel: String,
        childPrefix: String? = null,
        namedChildren: Set<String>? = null,
        out: MutableList<StorageDirUsage>,
    ) {
        if (!verifyPathIdentity(dir, expectedKey, expectedReal)) return
        val pending = mutableListOf<StorageDirUsage>()
        var totalBytes = 0L
        var totalFiles = 0
        val ds = runCatching { Files.newDirectoryStream(dir) }.getOrNull() ?: return
        ds.use { stream ->
            for (entry in stream) {
                if (!verifyPathIdentity(dir, expectedKey, expectedReal)) return
                val namePath = entry.fileName ?: continue
                val name = namePath.toString()
                val attrs = readNoFollowAttrs(entry) ?: continue
                if (attrs.isSymbolicLink) continue
                val (b, f) = if (attrs.isDirectory) {
                    val childReal = expectedReal.resolve(namePath)
                    walkVerifiedPathDir(entry, attrs.fileKey(), childReal, 1)
                } else if (attrs.isRegularFile) {
                    attrs.size() to 1
                } else {
                    continue
                }
                totalBytes += b
                totalFiles += f
                if (childPrefix != null && (namedChildren == null || name in namedChildren)) {
                    pending.add(StorageDirUsage(name = redactHexTokens("$childPrefix/$name"), bytes = b, files = f))
                }
            }
        }
        if (!verifyPathIdentity(dir, expectedKey, expectedReal)) return
        out.addAll(pending)
        out.add(StorageDirUsage(name = redactHexTokens(rootLabel), bytes = totalBytes, files = totalFiles))
    }

    private fun relativeDescendant(anchorReal: Path, target: File?): Path? {
        if (target == null) return null
        val targetAbs = target.toPath().toAbsolutePath().normalize()
        if (targetAbs.startsWith(anchorReal) && targetAbs != anchorReal) {
            return anchorReal.relativize(targetAbs)
        }
        if (hasUnsafeSymlinkPath(targetAbs)) return null
        val targetReal = runCatching { targetAbs.toRealPath() }.getOrNull() ?: return null
        if (!targetReal.startsWith(anchorReal) || targetReal == anchorReal) return null
        return anchorReal.relativize(targetReal)
    }

    /**
     * Anchors traversal at the app's private dataDir once and opens every app-private target
     * (noBackupFilesDir, filesDir, cacheDir) component-by-component via kernel-anchored
     * SecureDirectoryStream handles with NOFOLLOW_LINKS on Linux/Android, falling back to
     * inode/realpath-verified no-follow traversal on JVMs without SecureDirectoryStream.
     */
    fun scanAppStorageDirs(
        dataDir: File?,
        noBackupDir: File?,
        filesDir: File?,
        cacheDir: File?,
    ): List<StorageDirUsage> {
        val out = mutableListOf<StorageDirUsage>()
        val anchor = openAnchoredRoot(dataDir)
        try {
            fun scanTarget(
                rootLabel: String,
                dir: File?,
                childPrefix: String? = null,
                namedChildren: Set<String>? = null,
            ) {
                if (dir == null) return
                val anchorSds = anchor?.secureStream
                val rel = anchor?.let { relativeDescendant(it.realPath, dir) }
                if (anchorSds != null && rel != null) {
                    openRelativeSecureDir(anchorSds, rel)?.use { sds ->
                        measureSecureTree(sds, rootLabel, childPrefix, namedChildren, out)
                    }
                    return
                }
                openAnchoredRoot(dir)?.use { standalone ->
                    val sds = standalone.secureStream
                    if (sds != null) {
                        measureSecureTree(sds, rootLabel, childPrefix, namedChildren, out)
                    } else {
                        measureVerifiedPathTree(
                            standalone.path,
                            standalone.fileKey,
                            standalone.realPath,
                            rootLabel,
                            childPrefix,
                            namedChildren,
                            out,
                        )
                    }
                }
            }

            scanTarget("noBackupFilesDir", noBackupDir, childPrefix = "noBackup")
            scanTarget("filesDir", filesDir)
            scanTarget(
                "cacheDir",
                cacheDir,
                childPrefix = "cache",
                namedChildren = setOf("music-queue-cache", "lumen-art", "tmp"),
            )
        } finally {
            anchor?.close()
        }
        return out.sortedByDescending { it.bytes }
    }
}
