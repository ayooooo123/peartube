package com.peartube.app

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Holds [TrackMatchVerifier] and the Bandcamp tralbum picker to the verdicts of the Rust engine
 * (peartube-native `src/discover_audio.rs`) on shared cases. The cases live in
 * `spec/audio-match-vectors.json`, which peartube-native (`src/discover_audio.rs`, copy in
 * `fixtures/audio-match-vectors.json`) and `spec/audio-match.js` also run.
 */
class AudioTrackMatchParityTest {
    // scripts/ci-proof.mjs copies this test onto main, where the file is missing; fail with an AssertionError.
    private fun sharedCases(): JSONObject {
        val file = File("../../spec/audio-match-vectors.json")
        assertTrue("expected ${file.absolutePath} to exist", file.isFile)
        return JSONObject(file.readText())
    }

    // ubit reads text fields with Rust `str::trim` (Unicode White_Space). TrackMatchVerifier.trimWhiteSpace
    // does the same, but scripts/ci-proof.mjs compiles this test against main, which does not have it.
    private fun ubitText(raw: Any?): String = (raw as? String).orEmpty().trim { it in RUST_WHITE_SPACE }

    private fun JSONObject.each(section: String): List<JSONObject> {
        val arr: JSONArray = getJSONArray(section)
        return (0 until arr.length()).map { arr.getJSONObject(it) }
    }

    private fun assertNoMismatches(section: String, mismatches: List<String>) {
        assertEquals("$section cases that disagree with the engine", emptyList<String>(), mismatches)
    }

    @Test
    fun trackMatchVerdictsMatchTheEngine() {
        val mismatches = sharedCases().each("match").mapNotNull { c ->
            val got = TrackMatchVerifier.isStrongMatch(
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                candArtist = c.getString("candArtist"),
                candTitle = c.getString("candTitle"),
                candDurationSec = c.getInt("candDurationSec"),
                expectedDurationSec = c.getInt("expectedDurationSec"),
                strictArtistField = c.getBoolean("strictArtistField"),
            )
            c.getString("name").takeIf { got != c.getBoolean("match") }
        }
        assertNoMismatches("match", mismatches)
    }

    @Test
    fun bandcampTralbumPicksMatchTheEngine() {
        val mismatches = sharedCases().each("tralbum").mapNotNull { c ->
            val escaped = c.getJSONObject("tralbum").toString().replace("&", "&amp;").replace("\"", "&quot;")
            val got = ExternalDiscoveryApi.parseBandcampTralbumStream(
                pageHtml = """<html><script data-tralbum="$escaped"></script></html>""",
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                expectedDurationSec = c.getInt("expectedDurationSec"),
            )?.streamUrl
            val want = c.opt("streamUrl") as? String
            c.getString("name").takeIf { got != want }
        }
        assertNoMismatches("tralbum", mismatches)
    }

    /**
     * The engine re-checks the title, author (or uploader) and duration that `ubit` read from a page.
     * Android has no ubit step, so these cases hold the verifier to the same verdicts on that metadata.
     */
    @Test
    fun postUbitVerdictsMatchTheEngine() {
        val mismatches = sharedCases().each("ubit").mapNotNull { c ->
            val info = c.getJSONObject("info")
            val author = ubitText(info.opt("author")).ifEmpty { ubitText(info.opt("uploader")) }
            val got = TrackMatchVerifier.isStrongMatch(
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                candArtist = author,
                candTitle = ubitText(info.opt("title")),
                candDurationSec = ((info.opt("duration") as? Number)?.toDouble() ?: 0.0).toInt().coerceAtLeast(0),
                expectedDurationSec = c.getInt("expectedDurationSec"),
                strictArtistField = c.getBoolean("strictArtistField"),
            )
            c.getString("name").takeIf { got != c.getBoolean("match") }
        }
        assertNoMismatches("ubit", mismatches)
    }
}

private const val RUST_WHITE_SPACE =
    "\t\n\u000B\u000C\r \u0085\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000"
