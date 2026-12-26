package peartube.buildlogic

import org.gradle.testfixtures.ProjectBuilder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class BuildProvenanceTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun git(dir: File, vararg args: String) {
        val p = ProcessBuilder(listOf("git", "-c", "user.name=t", "-c", "user.email=t@example.invalid") + args)
            .directory(dir).redirectErrorStream(true)
            .apply { environment()["GIT_COMMITTER_DATE"] = "1700000000 +0000" }
            .start()
        val out = p.inputStream.bufferedReader().readText()
        check(p.waitFor() == 0) { "git ${args.joinToString(" ")}: $out" }
    }

    private fun project() = ProjectBuilder.builder().withProjectDir(temp.newFolder("project")).build()

    // By name, so that this test also compiles and fails on code without the commit time.
    private fun timeOf(rev: SourceRevision) = rev.javaClass.methods.firstOrNull { it.name == "getTimeMs" }?.invoke(rev)

    @Test
    fun aTreeWithoutGitHasNoCommit() {
        val rev = project().sourceRevision(temp.newFolder("plain"))
        assertEquals("", rev.commit)
        assertEquals(0L, timeOf(rev))
        assertFalse(rev.modified)
    }

    @Test
    fun aRepositoryGivesItsShortCommitAndWhetherItChanged() {
        val repo = temp.newFolder("repo")
        git(repo, "init", "-q")
        File(repo, "a.txt").writeText("a")
        git(repo, "add", "a.txt")
        git(repo, "commit", "-q", "-m", "a")
        val project = project()

        val clean = project.sourceRevision(repo)
        assertTrue(clean.commit, Regex("^[0-9a-f]{9}$").matches(clean.commit))
        assertFalse(clean.modified)

        File(repo, "a.txt").writeText("b")
        val edited = project.sourceRevision(repo)
        assertEquals("the time is the commit's, whenever the build runs", 1_700_000_000_000L, timeOf(clean))
        assertEquals(clean.commit, edited.commit)
        assertTrue(edited.modified)

        git(repo, "checkout", "-q", "--", "a.txt")
        File(repo, "new.kt").writeText("")
        assertTrue(project.sourceRevision(repo).modified)
    }

    @Test
    fun aSourceTreeInsideAnotherRepositoryHasNoCommit() {
        val outer = temp.newFolder("outer")
        git(outer, "init", "-q")
        File(outer, "a.txt").writeText("a")
        git(outer, "add", "a.txt")
        git(outer, "commit", "-q", "-m", "a")
        val archive = File(outer, "peartube-src").apply { mkdirs() }
        File(archive, "package.json").writeText("{}")

        val rev = project().sourceRevision(archive)
        assertEquals("", rev.commit)
        assertFalse(rev.modified)
    }

    @Test
    fun anUntrackedFileCountsEvenWhenGitConfigHidesUntrackedFiles() {
        val repo = temp.newFolder("repo")
        git(repo, "init", "-q")
        git(repo, "config", "status.showUntrackedFiles", "no")
        File(repo, "a.txt").writeText("a")
        git(repo, "add", "a.txt")
        git(repo, "commit", "-q", "-m", "a")
        val project = project()
        assertFalse(project.sourceRevision(repo).modified)

        File(repo, "new.kt").writeText("")
        assertTrue(project.sourceRevision(repo).modified)
    }

    @Test
    fun nativeCommitIsPinnedOnlyForAPinnedRustBuild() {
        val lock = mapOf("commit" to "9e731be8fd8ff2c2d8af9182c8fd027e348caf18")
        assertEquals("9e731be8f", nativeEngineCommit("rust", lock, localNative = false))
        assertEquals("local", nativeEngineCommit("rust", lock, localNative = true))
        assertEquals("", nativeEngineCommit("js", lock, localNative = false))
        assertEquals("", nativeEngineCommit("rust", emptyMap<String, String>(), localNative = false))
    }
}
