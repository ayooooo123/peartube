package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Holds [TrackMatchVerifier] and the Bandcamp tralbum picker to the verdicts of the Rust engine
 * (peartube-native `src/discover_audio.rs`) on the shared cases in
 * `test/fixtures/audio-track-match-cases.json`.
 */
class AudioTrackMatchParityTest {
    private val cases: JSONObject by lazy {
        val name = "test/fixtures/audio-track-match-cases.json"
        val file = listOf(File("../../$name"), File("../$name"), File(name)).firstOrNull { it.isFile }
            ?: error("Could not locate $name from ${File(".").absolutePath}")
        JSONObject(file.readText())
    }

    private fun JSONObject.each(section: String): List<JSONObject> {
        val arr: JSONArray = getJSONArray(section)
        return (0 until arr.length()).map { arr.getJSONObject(it) }
    }

    private fun assertNoMismatches(section: String, mismatches: List<String>) {
        assertEquals("$section cases that disagree with the engine", emptyList<String>(), mismatches)
    }

    @Test
    fun trackMatchVerdictsMatchTheEngine() {
        val mismatches = cases.each("match").mapNotNull { c ->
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
        val mismatches = cases.each("tralbum").mapNotNull { c ->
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
        val mismatches = cases.each("ubit").mapNotNull { c ->
            val info = c.getJSONObject("info")
            val author = (info.opt("author") as? String)?.trim().orEmpty()
                .ifEmpty { (info.opt("uploader") as? String)?.trim().orEmpty() }
            val got = TrackMatchVerifier.isStrongMatch(
                targetArtist = c.getString("targetArtist"),
                targetTitle = c.getString("targetTitle"),
                candArtist = author,
                candTitle = (info.opt("title") as? String)?.trim().orEmpty(),
                candDurationSec = info.optDouble("duration", 0.0).toInt().coerceAtLeast(0),
                expectedDurationSec = c.getInt("expectedDurationSec"),
                strictArtistField = c.getBoolean("strictArtistField"),
            )
            c.getString("name").takeIf { got != c.getBoolean("match") }
        }
        assertNoMismatches("ubit", mismatches)
    }
}
