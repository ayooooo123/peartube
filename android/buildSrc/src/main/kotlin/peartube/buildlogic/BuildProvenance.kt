package peartube.buildlogic

import org.gradle.api.Project
import java.io.File

/**
 * The commit a build comes from. [commit] is empty when git or the repository is missing; the apps show "unknown".
 * [timeMs] is the date of the commit, not of the build, so the same commit always builds the same app; 0 without one.
 */
class SourceRevision(val commit: String, val modified: Boolean, val timeMs: Long = 0L)

private val SHORT_HASH = Regex("^[0-9a-f]{7,40}$")

/**
 * Reads [dir]'s commit with git: a 9-character hash, and whether the tree has changes (edits or untracked files
 * that are not ignored). The tree counts as modified when git cannot say it is clean. Without git or a repository
 * the build still succeeds, with an empty commit. [dir] must be the repository root: a source archive unpacked
 * inside another repository gets an empty commit, not the outer repository's. Only the hash and the flag leave
 * this function, never paths.
 */
fun Project.sourceRevision(dir: File): SourceRevision {
    fun git(vararg args: String): String? = runCatching {
        val run = providers.exec { spec ->
            spec.workingDir = dir
            spec.commandLine("git", "--no-optional-locks", *args)
            spec.isIgnoreExitValue = true
        }
        if (run.result.get().exitValue == 0) run.standardOutput.asText.get().trim() else null
    }.getOrNull()

    val (root, commit) = git("rev-parse", "--show-toplevel", "--short=9", "HEAD")?.lines()
        ?.takeIf { it.size == 2 && SHORT_HASH.matches(it[1]) }
        ?: return SourceRevision("", false)
    if (File(root).canonicalFile != dir.canonicalFile) return SourceRevision("", false)
    // --untracked-files=all overrides a status.showUntrackedFiles=no setting that would hide new files.
    val modified = git("status", "--porcelain", "--untracked-files=all")?.isEmpty() != true
    val seconds = git("show", "--no-patch", "--format=%ct", "HEAD")?.toLongOrNull() ?: 0L
    return SourceRevision(commit, modified, seconds * 1000L)
}

/**
 * The peartube-native commit the Rust engine links: native.lock's `commit` (9 characters), "local" for a build from
 * a local checkout, stack or prebuilt library (its commit is not the pinned one), and empty for the JS engine.
 */
fun nativeEngineCommit(engine: String, nativeLock: Map<*, *>, localNative: Boolean): String = when {
    engine != "rust" -> ""
    localNative -> "local"
    else -> (nativeLock["commit"] as? String)?.take(9).orEmpty()
}
