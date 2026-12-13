package com.peartube.shared

import org.junit.Assert.assertEquals
import org.junit.Test

class BuildProvenanceTest {
    private val js = BuildProvenance(
        versionName = "0.5.1",
        versionCode = 501,
        sourceCommit = "06287cf94",
        sourceModified = false,
        engine = "js",
        nativeCommit = "",
        buildType = "release",
    )

    @Test
    fun jsReleaseFromACleanTree() {
        assertEquals("PearTube 0.5.1 (501) · commit 06287cf94 · engine JS · release", js.summary)
        assertEquals(
            listOf("Version" to "0.5.1 (501)", "Commit" to "06287cf94", "Engine" to "JS", "Build" to "release"),
            js.rows,
        )
    }

    @Test
    fun rustDebugFromAModifiedTreeNamesTheNativeCommit() {
        val rust = js.copy(
            versionName = "0.5.1-dev",
            sourceModified = true,
            engine = "rust",
            nativeCommit = "9e731be8f",
            buildType = "debug",
        )
        assertEquals(
            "PearTube 0.5.1-dev (501) · commit 06287cf94 (modified) · engine Rust, native 9e731be8f · debug",
            rust.summary,
        )
        assertEquals("Rust, native 9e731be8f", rust.rows[2].second)
    }

    @Test
    fun aBuildWithoutGitShowsUnknownCommit() {
        val noGit = js.copy(sourceCommit = "", sourceModified = false)
        assertEquals("unknown", noGit.source)
        assertEquals("PearTube 0.5.1 (501) · commit unknown · engine JS · release", noGit.summary)
    }

    @Test
    fun rustWithoutAPinnedNativeCommitSaysSo() {
        assertEquals("Rust, native local", js.copy(engine = "rust", nativeCommit = "local").engineLabel)
        assertEquals("Rust, native unknown", js.copy(engine = "rust", nativeCommit = "").engineLabel)
    }
}
