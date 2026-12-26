package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/** The order of the More sheet's DOWNLOADS: what is under way first, then what finished. */
class MoreDownloadRowsTest {
    // Reached by name, so this file also compiles where the More sheet does not exist yet.
    private val rowsOf = runCatching { Class.forName("com.peartube.app.ui.MoreSheetKt") }.getOrNull()
        ?.declaredMethods?.firstOrNull { it.name == "moreDownloadRows" && it.parameterCount == 5 }

    private fun rows(jobs: List<AcquireJob>, exports: Map<String, DownloadProgress>, pins: List<PinnedItem>, limit: Int): List<String> {
        assertNotNull("the More sheet lists downloads", rowsOf)
        val titleOf: (String) -> String? = { key -> if (key == "export-1") "Saved to Downloads" else null }
        return (rowsOf!!.invoke(null, jobs, exports, pins, titleOf, limit) as List<*>).map { row ->
            fun get(name: String) = row!!.javaClass.getMethod(name).invoke(row)
            "${get("getTitle")} | ${get("getFraction") ?: get("getDetail")}"
        }
    }

    private val jobs = listOf(
        AcquireJob(jobId = "j1", title = "Finished job", status = "done"),
        AcquireJob(jobId = "j2", title = "Job under way", status = "downloading", bytes = 40, total = 100),
    )
    private val exports = mapOf("export-1" to DownloadProgress(bytes = 25, total = 100))
    private val pins = listOf(
        PinnedItem(key = "p1", id = "", title = "Kept copy", size = 100, localBytes = 100, at = 1),
        PinnedItem(key = "p2", id = "", title = "Copy being kept", size = 100, localBytes = 50, at = 2),
    )

    @Test fun downloadsUnderWayComeFirstThenFinishedOnes() {
        assertEquals(
            listOf(
                "Job under way | 0.4",
                "Saved to Downloads | 0.25",
                "Copy being kept | 0.5",
                "Kept copy | On this phone",
                "Finished job | Added",
            ),
            rows(jobs, exports, pins, limit = 10),
        )
    }

    @Test fun theSheetShowsAtMostTheLimitAndDropsFinishedOnesFirst() {
        assertEquals(
            listOf("Job under way | 0.4", "Saved to Downloads | 0.25", "Copy being kept | 0.5", "Kept copy | On this phone"),
            rows(jobs, exports, pins, limit = 4),
        )
    }

    // A copy short of its file is never "On this phone": the row shows what is left to fetch. The node reports the
    // bytes it holds, so a pin whose localBytes fall short of its size must read as under way, not finished.
    @Test fun aCopyShortOfItsFileIsNotLabeledOnThisPhone() {
        val short = listOf(
            PinnedItem(key = "p1", id = "", title = "Cut short", size = 100, localBytes = 99, at = 1),
        )
        assertEquals(listOf("Cut short | 0.99"), rows(emptyList(), emptyMap(), short, limit = 10))
    }
}
