package com.peartube.receiver

import androidx.compose.ui.unit.dp
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// The pure layout of a poster row: three times as wide open as folded, near enough, in whole pixels.
class TvPosterRowTest {
    private val gap = 10
    private val viewport = 1000

    private fun row(cards: Int, folded: Int = 100, viewport: Int = this.viewport) =
        TvPosterRowGeometry(IntArray(cards) { folded }, openWidth = 267, gap = gap, viewport = viewport)

    private fun openWidthOf(row: TvPosterRowGeometry, focused: Int) =
        (0 until row.size).sumOf { row.width(it, if (it == focused) 1f else 0f) } + gap * (row.size - 1)

    @Test
    fun aFocusMoveFoldsOneCardAsMuchAsItOpensTheNext() {
        assertEquals(1f, tvPosterOpen(index = 2, at = 2f, entry = 1f, art = 1f), 0f)
        for (at in listOf(2f, 2.25f, 2.5f, 2.9f, 3f)) {
            val from = tvPosterOpen(2, at, 1f, 1f)
            val to = tvPosterOpen(3, at, 1f, 1f)
            assertEquals("at $at", 1f, from + to, 0.0001f)
            assertEquals("at $at", at - 2f, to, 0.0001f)
        }
        assertEquals("a card two places away stays folded", 0f, tvPosterOpen(4, 2.5f, 1f, 1f), 0f)
    }

    @Test
    fun aSpringThatOvershootsNeverOpensACardPastItsWidth() {
        assertEquals(1f, tvPosterOpen(0, 0f, 1.04f, 1f), 0f)
        assertEquals(0f, tvPosterOpen(0, 0f, -0.04f, 1f), 0f)
    }

    @Test
    fun leavingTheRowFoldsTheCard() {
        assertEquals(0.5f, tvPosterOpen(1, 1f, 0.5f, 1f), 0f)
        assertEquals(0f, tvPosterOpen(1, 1f, 0f, 1f), 0f)
    }

    @Test
    fun aFocusedCardWithoutWideArtStaysAPoster() {
        val open = tvPosterOpen(index = 0, at = 0f, entry = 1f, art = 0f)
        assertEquals(0f, open, 0f)
        assertEquals(100, row(5).width(0, open))
        // The row must not make room for a card that stays folded: with this content it does not scroll.
        val fits = row(9)
        assertEquals(0, fits.scroll(at = 8f, entry = 1f) { 0f })
        assertTrue(fits.scroll(at = 8f, entry = 1f) { 1f } > 0)
    }

    @Test
    fun aCardIsATwoToThreePosterFoldedAndSixteenToNineOpen() {
        val height = tvPosterHeight(120.dp)
        assertEquals(180f, height.value, 0.01f)
        assertEquals(320f, tvWideWidth(120.dp).value, 0.01f)
        val row = row(3)
        assertEquals(100, row.width(1, 0f))
        assertEquals(267, row.width(1, 1f))
        assertEquals(184, row.width(1, 0.5f))
    }

    @Test
    fun aCardThatIsWideAtRestDoesNotChangeItsWidth() {
        val row = TvPosterRowGeometry(intArrayOf(100, 267, 300), openWidth = 267, gap = gap, viewport = viewport)
        assertEquals(267, row.width(1, 1f))
        assertEquals("opening never makes a card narrower", 300, row.width(2, 1f))
    }

    @Test
    fun theFirstCardsDoNotScrollTheRow() {
        val row = row(20)
        assertEquals(0, row.scroll(0f, 1f) { 1f })
        assertEquals(0, row.scroll(1f, 1f) { 1f })
        assertEquals("a spring that undershoots stays at the start", 0, row.scroll(-0.05f, 1f) { 1f })
    }

    @Test
    fun theFocusedCardRestsAtThePivotInTheMiddleOfARow() {
        val row = row(20)
        val at = 10
        assertEquals(300, at * (100 + gap) - row.scroll(at.toFloat(), 1f) { 1f })
    }

    @Test
    fun theLastCardEndsAtTheRowsEndAndNoFurther() {
        val row = row(20)
        val end = openWidthOf(row, focused = 19) - viewport
        assertEquals(end, row.scroll(19f, 1f) { 1f })
        assertEquals("a spring that overshoots stays at the end", end, row.scroll(19.05f, 1f) { 1f })
    }

    @Test
    fun theRowScrollsOnlyForwardWhileTheFocusMovesForward() {
        val row = row(20)
        val scrolls = (0..190).map { row.scroll(it / 10f, 1f) { 1f } }
        assertEquals(scrolls.sorted(), scrolls)
    }

    @Test
    fun aRowOfOneCardOpensWithoutScrolling() {
        val row = row(1)
        assertEquals(267, row.width(0, 1f))
        assertEquals(0, row.scroll(0f, 1f) { 1f })
        assertEquals(0, row.nearest(900))
    }

    @Test
    fun anEmptyRowAndARowNotYetMeasuredDoNotScroll() {
        assertEquals(0, row(0).scroll(3f, 1f) { 1f })
        assertEquals(-1, row(0).nearest(100))
        assertEquals(0, row(20, viewport = 0).scroll(10f, 1f) { 1f })
    }

    @Test
    fun theScrollIsGivenAsACardAndAnOffsetIntoIt() {
        val row = row(20)
        fun anchor(scroll: Int, focused: Int): Pair<Int, Int> {
            var place = -1 to -1
            row.anchor(scroll, { if (it == focused) 1f else 0f }) { index, offset -> place = index to offset }
            return place
        }
        assertEquals(0 to 0, anchor(0, focused = 0))
        assertEquals(2 to 30, anchor(250, focused = 9))
        // The open card before it takes 277 px, not 110.
        assertEquals(0 to 250, anchor(250, focused = 0))
        assertEquals(1 to 3, anchor(280, focused = 0))
    }

    @Test
    fun theFocusComesBackToTheCardItWasLeftOn() {
        val keys = listOf("a", "b", "c", "d")
        assertEquals(2, tvPosterLanding(keys, "c", 2))
        assertEquals("its place changed", 3, tvPosterLanding(listOf("x", "a", "b", "c"), "c", 2))
        assertEquals("the first card, before any visit", 0, tvPosterLanding(keys, null, 0))
    }

    @Test
    fun aRemovedFocusedCardGivesItsPlaceToTheNextOne() {
        assertEquals(1, tvPosterLanding(listOf("a", "c", "d"), "b", 1))
        assertEquals("the last card was removed", 2, tvPosterLanding(listOf("a", "b", "c"), "d", 3))
        assertEquals("nothing left", 0, tvPosterLanding(emptyList(), "a", 0))
    }

    @Test
    fun upAndDownInAGridKeepThePlaceOnScreen() {
        val posters = row(7)
        val withVideos = TvPosterRowGeometry(intArrayOf(267, 100, 267), openWidth = 267, gap = gap, viewport = viewport)
        assertEquals(1, withVideos.nearest(posters.center(3)))
        assertEquals(3, posters.nearest(withVideos.center(1)))
        assertEquals("the middle of a video counts, not its left edge", 1, posters.nearest(withVideos.center(0)))
    }

    @Test
    fun gridRowsFillButNeverPassTheWidth() {
        val poster = tvGridCardWidth(852.dp, 7)
        assertEquals(listOf(0..6, 7..13, 14..15), tvPackRows(16, 852.dp) { poster })
        // A video takes the room of a wide card.
        val mixed = tvPackRows(6, 600.dp) { if (it == 1) 320.dp else 120.dp }
        assertEquals(listOf(0..2, 3..5), mixed)
        val wideFirst = tvPackRows(6, 500.dp) { if (it == 3) 320.dp else 120.dp }
        assertEquals("the first card of a later row takes room too", listOf(0..2, 3..4, 5..5), wideFirst)
        assertEquals("wider than the row", listOf(0..0, 1..1), tvPackRows(2, 100.dp) { 320.dp })
        assertTrue(tvPackRows(0, 852.dp) { poster }.isEmpty())
    }

    @Test
    fun aTitleTwiceInOneRowStillHasItsOwnKey() {
        val keys = tvCardKeys(listOf("tt1", "tt2", "tt1", "tt1")) { it }
        assertEquals(4, keys.toSet().size)
        assertEquals("the first keeps the plain key", listOf("tt1", "tt2"), keys.take(2))
    }

    @Test
    fun anEpisodeCodeNeedsSeasonAndEpisode() {
        assertEquals("S4 E3", tvEpisodeCode(4, 3))
        assertEquals("", tvEpisodeCode(4, null))
        assertEquals("", tvEpisodeCode(null, 3))
    }

    @Test
    fun aPosterIsNotWideArt() {
        assertTrue(TvImageCache.isWideArt(1280, 720))
        assertFalse(TvImageCache.isWideArt(500, 750))
        assertFalse(TvImageCache.isWideArt(500, 500))
        assertFalse(TvImageCache.isWideArt(0, 0))
    }
}
