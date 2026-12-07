package com.peartube.receiver

import com.peartube.app.Entry
import com.peartube.app.ExternalPlayResult
import com.peartube.app.LibraryCatalog
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.EngineBridge
import com.peartube.shared.EngineTransport
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class TvIpcPlayableEntryTest {
    private fun fakeBinaryBridge(): EngineBridge = EngineBridge(
        transport = object : EngineTransport {
            override val supportsBinaryRpc: Boolean = true
            override suspend fun sendBytes(data: ByteArray) = Unit
            override suspend fun readBytes(onBytes: (ByteArray) -> Unit) = Unit
        },
        onEvent = { _, _ -> },
    )

    private fun sampleIpcMovieEntry(locked: Boolean = false): Entry = Entry(
        key = "channel:${"1".repeat(64)}/imdb:tt15239678",
        id = "imdb:tt15239678",
        title = "Dune: Part Two",
        size = 66_935_604_754L,
        sha256 = "",
        local = false,
        streamUrl = "",
        sourceKind = "channel",
        locked = locked,
    )

    @Test
    fun applyExternalPickerTransitionAcceptsBlankStreamUrlP2PEntryWhenBinaryBridgeActive() {
        val entry = sampleIpcMovieEntry()
        val playResult = ExternalPlayResult(
            mode = "peartube",
            source = "library",
            streamUrl = "",
            entry = entry,
            filename = "Dune.Part.Two.2024.2160p.mkv",
        )
        val target = TvExternalSourcesTarget(
            id = "imdb:tt15239678",
            imdbId = "tt15239678",
            type = "movie",
            title = "Dune: Part Two",
            year = 2024,
        )

        assertNull("Precondition: no active bridge", ActiveEngineBridge.current())
        assertNull(
            "Without a binary bridge, blank streamUrl P2P entry is rejected",
            TvStateLogic.applyExternalPickerTransition(
                queue = TvVideoQueueState(),
                activePlayback = null,
                target = target,
                playResult = playResult,
            ),
        )

        val bridge = fakeBinaryBridge()
        ActiveEngineBridge.set(bridge)
        try {
            val resolved = TvStateLogic.applyExternalPickerTransition(
                queue = TvVideoQueueState(),
                activePlayback = null,
                target = target,
                playResult = playResult,
            )
            assertNotNull("Binary HRPC bridge must accept blank-streamUrl P2P entry", resolved)
            assertEquals("p2p", resolved!!.second.mode)
            assertEquals(entry.key, resolved.second.entry?.key)
        } finally {
            ActiveEngineBridge.clearIf(bridge)
        }
    }

    @Test
    fun buildLibrarySeriesQueueIncludesIpcOnlyEpisodesWhenBinaryBridgeActive() {
        val ep1 = Entry(
            key = "channel:${"2".repeat(64)}/imdb:tt0903747:s01e01",
            id = "imdb:tt0903747:s01e01",
            title = "Breaking Bad S01E01",
            size = 1_500_000_000L,
            sha256 = "",
            local = false,
            streamUrl = "",
            season = 1,
            episode = 1,
            seriesKey = "imdb:tt0903747",
            baseTitle = "Breaking Bad",
            sourceKind = "channel",
        )
        val tile = LibraryCatalog.build(listOf(ep1)).series.first()

        assertEquals(0, TvStateLogic.buildLibrarySeriesQueue(tile).size)

        val bridge = fakeBinaryBridge()
        ActiveEngineBridge.set(bridge)
        try {
            val items = TvStateLogic.buildLibrarySeriesQueue(tile)
            assertEquals(1, items.size)
            assertEquals(ep1.key, items[0].entry?.key)
        } finally {
            ActiveEngineBridge.clearIf(bridge)
        }
    }
}
