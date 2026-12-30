package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.lang.ref.WeakReference

/** Search on prepared titles: the same results as [FrozenSearchScore], and no title prepared twice. */
class SearchPreparedTextTest {
    private val titles = listOf(
        "Moonlight", "Moonrise Kingdom", "Dark of the Moon", "The Dark Side of the Moon", "The Waltons", "Interstellar",
        "The Lord of the Rings: The Fellowship of the Ring", "Schindler's List", "Schindler’s Ark", "12 Monkeys", "S.W.A.T.",
        "Sci-Fi Nights", "Science Fiction Theatre", "Nicholas Nickleby", "Michael Clayton", "Phantom Thread", "AC/DC Live",
        "Amélie", "Les Misérables", "Señorita Über Ångström", "İstanbul Işık", "ISTANBUL ışıklar", "Ελλάδα", "Война и мир",
        "千と千尋の神隠し", "東京 Tokyo Story", "ألف ليلة وليلة", "🎬 Movie Night 🌙", "🌙", "A", "It", "Up", "The The", "To the A",
        " ", "x".repeat(300), "Very long moon title ".repeat(200), "Moonlight", "Moonlight", "Episode One", "Dan Daniel Dave David",
    )
    private val library = titles.flatMapIndexed { i, title ->
        val other = titles[(i * 7 + 3) % titles.size]
        listOf(
            entry("imdb:tt${1000 + i}", title, year = if (i % 3 == 0) null else "${1960 + i}"),
            entry("imdb:tt${2000 + i}:s01e01", other),
            entry("clip-$i", title),
            entry("mb:$i:s01e01", other, MusicMeta(title, other), "rel$i"),
            entry("mb:$i:s01e02", other, MusicMeta(other, if (i % 2 == 0) title else null), "rel$i"),
        )
    }
    private val catalog = LibraryCatalog.build(library)

    private fun entry(id: String, title: String, music: MusicMeta? = null, series: String = "", year: String? = null) = Entry(
        key = "$id:0", id = id, title = title, size = 5, sha256 = id, local = true, streamUrl = "", sourceKind = "channel",
        seriesKey = series, baseTitle = title, year = year, music = music,
        season = music?.let { 1 }, episode = music?.let { id.takeLast(1).toInt() },
    )

    private fun queries(): Set<String> = titles.map { it.take(60) }.flatMap { t ->
        listOf(
            t, t.lowercase(), t.take(1), t.take(2), t.take(5), t.replace(" ", ""), t.removeRange(2.coerceAtMost(t.length), 3.coerceAtMost(t.length)),
            if (t.length > 4) t.take(2) + t[3] + t[2] + t.drop(4) else t, t.replace('i', 'y'), "$t moon",
        )
    }.toSet() + listOf("", "  ", "the", "of the", "sci", "scifi", "ost", "film", "nick", "mike", "fantom thred", "waltns", "lordoftherings", "q".repeat(3000))

    @Test
    fun rowsOrderAndScoresAreTheSameAsBefore() {
        val queries = queries()
        assertTrue("${queries.size} queries", queries.size >= 200)
        var rows = 0
        for (q in queries) {
            val now = SearchRanking.matchLibrary(q, catalog)
            val before = FrozenSearchScore.matchLibrary(q, catalog)
            assertEquals(q, before.albums.map { it.key }, now.albums.map { it.key })
            assertEquals(q, before.tracks.map { it.entry.key }, now.tracks.map { it.entry.key })
            assertEquals(q, before.films.map { it.key }, now.films.map { it.key })
            assertEquals(q, before.clips.map { it.key }, now.clips.map { it.key })
            rows += now.albums.size + now.tracks.size + now.films.size + now.clips.size
            for ((i, title) in titles.withIndex()) {
                val other = titles[(i * 5 + 1) % titles.size]
                for (second in listOf("", other)) {
                    val was = FrozenSearchScore.textRelevance(q, title, second)
                    assertEquals("\"$q\" on \"$title\" + \"$second\"", was, SearchRanking.textRelevance(q, title, second), 0.0)
                }
            }
        }
        assertTrue("$rows rows", rows > 1000)
    }

    @Test
    fun aRenamedTitleIsTheOnlyOnePreparedAgain() {
        catalog.tiles.forEach { it.searchText }
        val renamed = library.map { if (it.id == "imdb:tt1005") it.copy(title = "Quiet Harbour", baseTitle = "Quiet Harbour") else it }
        val next = LibraryCatalog.build(renamed, catalog)
        assertEquals(listOf("Quiet Harbour"), next.tiles.filterNot { it.hasSearchText }.map { it.title })
        fun films(q: String, c: LibraryCatalog) = SearchRanking.matchLibrary(q, c).films.map { it.key }
        assertTrue("movie:tt1005" in films("interstellar", catalog))
        assertFalse("movie:tt1005" in films("interstellar", next))
        assertEquals(listOf("movie:tt1005"), films("quiet harbour", next))
        assertSame(catalog.albums[0].searchText, next.albums[0].searchText)
    }

    @Test
    fun aCopiedTilePreparesItsOwnText() {
        val tile = catalog.movies.first { it.title == "Interstellar" }
        val text = tile.searchText
        val copy = tile.copy()
        assertEquals(tile, copy)
        assertFalse(copy.hasSearchText)
        assertNotSame(text, copy.searchText)
        assertFalse(SearchRanking.matchLibrary("interstellar", LibraryCatalog.Empty.copy(movies = listOf(tile.copy(title = "Quiet Harbour")))).films.isNotEmpty())
    }

    @Test
    fun theTextOfAReplacedLibraryIsFreed() {
        var current = LibraryCatalog.build(library)
        val old = WeakReference(current.movies.first().searchText)
        SearchRanking.matchLibrary("moon", current)
        current = LibraryCatalog.build(emptyList(), current)
        for (i in 0 until 50) {
            if (old.get() == null) break
            System.gc()
            Thread.sleep(20)
        }
        assertNull(old.get())
        assertTrue(SearchRanking.matchLibrary("moon", current).films.isEmpty())
    }
}
