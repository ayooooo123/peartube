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

    /** A BitTorrent save the relay is still finding peers for shows how long it has waited, with or without a bar. */
    @Test fun aSaveFindingPeersShowsHowLongItWaited() {
        assertNotNull("the More sheet lists downloads", rowsOf)
        fun detail(total: Long, note: String): Any? {
            val job = AcquireJob(jobId = "t", title = "Torrent", status = "running", phase = "finding-peers", note = note, total = total)
            val row = (rowsOf!!.invoke(null, listOf(job), emptyMap<String, DownloadProgress>(), emptyList<PinnedItem>(), { _: String -> null }, 4) as List<*>).single()
            return row!!.javaClass.getMethod("getDetail").invoke(row)
        }
        assertEquals("with a size", "Finding BitTorrent peers · waited 1m 05s", detail(276_134_947L, "Finding BitTorrent peers · waited 1m 05s"))
        assertEquals("before the size", "Finding BitTorrent peers · waited 12s", detail(0L, "Finding BitTorrent peers · waited 12s"))
    }

    @Test fun theSheetShowsAtMostTheLimitAndDropsFinishedOnesFirst() {
        assertEquals(
            listOf("Job under way | 0.4", "Saved to Downloads | 0.25", "Copy being kept | 0.5", "Kept copy | On this phone"),
            rows(jobs, exports, pins, limit = 4),
        )
    }
}
