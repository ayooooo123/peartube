package com.peartube.receiver

import com.peartube.app.CatalogTitleDetail
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.TileItem
import com.peartube.app.WatchProgress
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TvDetailFactsTest {
    private fun detail(vararg facts: Pair<String, Any?>) = CatalogTitleDetail.from(
        JSONObject().put("imdbId", "tt9000001").put("title", "A title").apply {
            facts.forEach { (name, value) -> put(name, value ?: JSONObject.NULL) }
        },
        null,
    )

    private fun entry(id: String, title: String = "A title", kind: String = "channel", local: Boolean = false, size: Long = 0L) =
        Entry.from(
            JSONObject().put("key", "k-$id").put("id", id).put("title", title).put("size", size)
                .put("streamUrl", "").put("sourceKind", kind).put("local", local),
        )

    @Test
    fun factsThatTheEngineDoesNotSendLeaveNothingBehind() {
        val none = emptyList<TvCredit>() to emptyList<TvCredit>()
        assertEquals(none, tvCredits(null))
        for (value in listOf("absent", null)) {
            val names = listOf("writer", "awards", "country", "status", "releaseInfo", "trailers")
            val title = if (value == "absent") detail() else detail(*names.map { it to value }.toTypedArray())
            assertEquals(none, tvCredits(title))
            assertEquals(emptyList<String>(), title.writer)
            assertEquals(listOf("2011"), tvTitleFacts(title, isSeries = true, year = 2011, runtimeMs = null))
            assertNull(tvTrailer(title.trailers))
        }
        assertEquals(emptyList<String>(), tvTitleFacts(null, isSeries = false, year = null, runtimeMs = null))
        assertEquals("", tvEpisodeDate(""))
        assertEquals("", tvEpisodeDate("soon"))
        for (rating in listOf("", "N/A", "0", "0.0", "77")) assertEquals("", tvEpisodeScore(rating))
    }

    @Test
    fun factsThatTheEngineSendsShow() {
        val title = detail(
            "writer" to JSONArray(listOf("One Writer", "Two Writer")),
            "director" to JSONArray(listOf("One Director")),
            "awards" to "Won 2 prizes",
            "country" to "France, Japan",
            "status" to "Ended",
            "releaseInfo" to "2011–2015",
            "genres" to JSONArray(listOf("Drama", "Crime")),
        )
        val (left, right) = tvCredits(title)
        assertEquals(listOf(TvCredit("Writers", "One Writer, Two Writer"), TvCredit("Awards", "Won 2 prizes")), left)
        assertEquals(listOf(TvCredit("Director", "One Director"), TvCredit("Countries", "France, Japan")), right)
        assertEquals(
            listOf("2011–2015", "Ended", "Drama, Crime"),
            tvTitleFacts(title, isSeries = true, year = 2011, runtimeMs = 3_600_000L),
        )
        assertEquals("Aug 1, 2011", tvEpisodeDate("2011-08-01T07:00:00.000Z"))
        assertEquals("7.7 / 10", tvEpisodeScore("7.7"))
    }

    @Test
    fun onlyATrailerThatTheAppCanPlayCounts() {
        assertNull(tvTrailer(listOf("https://example.com/trailer", "short", "ten-letter")))
        assertEquals(
            "https://www.youtube.com/watch?v=abcdefghijk",
            tvTrailer(listOf("https://example.com/trailer", "abcdefghijk"))?.url,
        )
    }

    @Test
    fun languagesComeFromTheTagsAndNotFromTheTitle() {
        assertEquals(emptyList<String>(), tvReleaseLanguages("The Italian Job 2003 1080p"))
        assertEquals(emptyList<String>(), tvReleaseLanguages("The French Dispatch"))
        assertEquals(listOf("Italian", "English"), tvReleaseLanguages("The.Italian.Job.2003.1080p.ITA.ENG.x264"))
        assertEquals("a subtitle is not a spoken language", listOf("Japanese"), tvReleaseLanguages("Film.2019.JPN.Sub.ENG.720p"))
        assertEquals("4K", tvReleaseQuality("Film.2019.2160p.WEB"))
        assertEquals("", tvReleaseQuality("Film 2019"))
    }

    @Test
    fun aReleaseSaysLanguageAndWhetherItCanPlay() {
        val release = ExternalCandidate(id = "c", title = "Film 2019 1080p GERMAN")
        assertEquals("German · Ready to play", tvCandidateLine(release.copy(cached = true)))
        assertEquals("German · 1 person sharing", tvCandidateLine(release.copy(cached = false, kind = "magnet", seeders = 1)))
        assertEquals("German · Shared copy", tvCandidateLine(release.copy(cached = false, kind = "magnet")))
    }

    @Test
    fun sharedCopiesCountOnlyByTheirOrigin() {
        val saved = entry("a", local = true)
        val shared = entry("b")
        val unknown = entry("c", kind = "")
        assertEquals(listOf("Saved on this TV", "1 shared copy"), tvAvailability(listOf(saved, shared, unknown)))
        assertEquals(listOf("In your library"), tvAvailability(listOf(unknown)))
        assertEquals(emptyList<String>(), tvAvailability(emptyList()))
    }

    @Test
    fun resumeTakesTheCopyThatWasStoppedLast() {
        val copies = listOf("a", "b", "c").map { entry(it) }
        val (first, second, third) = copies
        val tile = LibraryTile(key = "t", kind = LibraryKind.Movie, title = "A title", items = copies.map { TileItem(it) })
        assertEquals(first, tvResumeCopy(tile, emptyMap()))
        val history = mapOf(
            first.key to WatchProgress(first.key, first.id, 10_000, 100_000, updatedAt = 1),
            second.key to WatchProgress(second.key, second.id, 20_000, 100_000, updatedAt = 5),
            third.key to WatchProgress(third.key, third.id, 99_000, 100_000, updatedAt = 9),
        )
        assertEquals("a finished copy is nothing to resume", second, tvResumeCopy(tile, history))
    }

    @Test
    fun oneEpisodeIsNextAndOnlyOnceTheShowWasStarted() {
        val watched = TvWatchSpot(100_000, 100_000, partial = false)
        val half = TvWatchSpot(50_000, 100_000, partial = true)
        assertEquals(listOf(null, null), tvEpisodeMarks(listOf(null, null), current = 0))
        assertEquals(
            listOf(TvEpisodeMark("✓ Watched"), TvEpisodeMark("▶ 0:50", 0.5f), TvEpisodeMark("Up next"), null),
            tvEpisodeMarks(listOf(watched, half, null, null), current = 1),
        )
    }
}
