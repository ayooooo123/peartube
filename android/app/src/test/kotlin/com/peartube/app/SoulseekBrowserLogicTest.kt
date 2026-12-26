package com.peartube.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SoulseekBrowserLogicTest {
    private val hiResFlac = SoulseekAlbumCandidate(
        peer = "audiophile1",
        folder = "music/Daft Punk - Discovery (2001) [24-96 FLAC]",
        artist = "Daft Punk",
        album = "Discovery",
        year = "2001",
        quality = "FLAC 24-bit/96kHz",
        files = listOf(
            "music/Daft Punk - Discovery (2001) [24-96 FLAC]/01 One More Time.flac",
            "music/Daft Punk - Discovery (2001) [24-96 FLAC]/02 Aerodynamic.flac",
        ),
        fileCount = 14,
        size = 950_000_000L,
        slotsOpen = true,
        queue = 0,
    )

    private val cdFlac = SoulseekAlbumCandidate(
        peer = "vinylrip",
        folder = "share/Daft Punk/Random Access Memories",
        artist = "Daft Punk",
        album = "Random Access Memories",
        year = "2013",
        quality = "FLAC 16-bit/44.1kHz",
        files = listOf("share/Daft Punk/Random Access Memories/01 Give Life Back to Music.flac"),
        fileCount = 13,
        size = 520_000_000L,
        slotsOpen = false,
        queue = 4,
    )

    private val mp3Album = SoulseekAlbumCandidate(
        peer = "fastpeer",
        folder = "mp3\\Daft Punk\\Homework",
        artist = "Daft Punk",
        album = "Homework",
        year = "1997",
        quality = "MP3 320",
        files = listOf("mp3\\Daft Punk\\Homework\\01 Daftendirekt.mp3"),
        fileCount = 16,
        size = 160_000_000L,
        slotsOpen = true,
        queue = 0,
    )

    @Test
    fun detectsLosslessHiResAndMp3Qualities() {
        assertTrue(SoulseekBrowserLogic.isLossless(hiResFlac))
        assertTrue(SoulseekBrowserLogic.isHiRes(hiResFlac))
        assertFalse(SoulseekBrowserLogic.isMp3(hiResFlac))

        assertTrue(SoulseekBrowserLogic.isLossless(cdFlac))
        assertFalse(SoulseekBrowserLogic.isHiRes(cdFlac))
        assertFalse(SoulseekBrowserLogic.isMp3(cdFlac))

        assertFalse(SoulseekBrowserLogic.isLossless(mp3Album))
        assertFalse(SoulseekBrowserLogic.isHiRes(mp3Album))
        assertTrue(SoulseekBrowserLogic.isMp3(mp3Album))
    }

    @Test
    fun filtersByQualityAndOpenSlotsAndSortsCleanly() {
        val all = listOf(mp3Album, cdFlac, hiResFlac)

        val losslessOnly = SoulseekBrowserLogic.filterAndSort(all, qualityFilter = SoulseekQualityFilter.Lossless)
        assertEquals(listOf("Discovery", "Random Access Memories"), losslessOnly.map { it.album }.sorted())

        val hiResOnly = SoulseekBrowserLogic.filterAndSort(all, qualityFilter = SoulseekQualityFilter.HiRes)
        assertEquals(listOf("Discovery"), hiResOnly.map { it.album })

        val openLossless = SoulseekBrowserLogic.filterAndSort(
            all,
            qualityFilter = SoulseekQualityFilter.Lossless,
            openSlotsOnly = true,
        )
        assertEquals(listOf("Discovery"), openLossless.map { it.album })

        val byQuality = SoulseekBrowserLogic.filterAndSort(all, sortOrder = SoulseekSortOrder.HighestQuality)
        assertEquals(listOf("Discovery", "Random Access Memories", "Homework"), byQuality.map { it.album })

        val byTracks = SoulseekBrowserLogic.filterAndSort(all, sortOrder = SoulseekSortOrder.MostTracks)
        assertEquals(listOf("Homework", "Discovery", "Random Access Memories"), byTracks.map { it.album })

        val byQueue = SoulseekBrowserLogic.filterAndSort(all, sortOrder = SoulseekSortOrder.ShortestQueue)
        assertEquals("Discovery", byQueue.first().album)
        assertEquals("Random Access Memories", byQueue.last().album)
    }

    @Test
    fun parsesProviderSearchCandidatesResponseIntoGroupedAlbums() {
        val raw = JSONObject().put(
            "candidates",
            JSONArray()
                .put(
                    JSONObject()
                        .put("username", "peerA")
                        .put("slots", true)
                        .put("queue", 0)
                        .put("filename", "@@share\\Boards of Canada\\Music Has the Right to Children\\01 Wildlife Analysis.flac")
                        .put("size", 24_000_000L)
                        .put("bit_depth", 16)
                        .put("sample_rate", 44100),
                )
                .put(
                    JSONObject()
                        .put("username", "peerA")
                        .put("slots", true)
                        .put("queue", 0)
                        .put("filename", "@@share\\Boards of Canada\\Music Has the Right to Children\\02 An Eagle in Your Mind.flac")
                        .put("size", 35_000_000L)
                        .put("bit_depth", 16)
                        .put("sample_rate", 44100),
                ),
        ).put("cap", 60).put("truncated", false)

        val parsed = SoulseekSearchResponse.from(raw)
        assertEquals(1, parsed.candidates.size)
        val first = parsed.candidates.first()
        assertEquals("peerA", first.peer)
        assertEquals(2, first.fileCount)
        assertEquals(59_000_000L, first.size)
        assertTrue(SoulseekBrowserLogic.isLossless(first))
        assertEquals(
            "01 Wildlife Analysis.flac",
            SoulseekBrowserLogic.cleanFileLabel(first.files.first()),
        )
    }

    @Test
    fun losslessScopeIsExposedInPrimarySearchTabs() {
        assertTrue(SearchScope.Lossless in SearchScope.primaryTabs)
        assertEquals("Lossless", SearchScope.Lossless.label)
    }

    @Test
    fun classifiesTransientVsPermanentSoulseekSearchErrors() {
        assertFalse(SoulseekBrowserLogic.isRetryableSearchError("Soulseek is not configured"))
        assertFalse(SoulseekBrowserLogic.isRetryableSearchError("Soulseek credentials are not configured"))
        assertFalse(SoulseekBrowserLogic.isRetryableSearchError("login rejected by server (INVALIDPASS)"))
        assertFalse(SoulseekBrowserLogic.isRetryableSearchError("Soulseek addon is unavailable on this platform"))

        assertTrue(SoulseekBrowserLogic.isRetryableSearchError("client is not logged in"))
        assertTrue(SoulseekBrowserLogic.isRetryableSearchError("disconnected: server closed connection during login"))
        assertTrue(SoulseekBrowserLogic.isRetryableSearchError("Broken pipe"))
        assertTrue(SoulseekBrowserLogic.isRetryableSearchError("The local peer engine is still starting."))
        assertTrue(SoulseekBrowserLogic.isRetryableSearchError(null))
    }

    @Test
    fun acquireJobListFromMergesJobsAndProviderJobsWithoutDuplicates() {
        val raw = JSONObject()
            .put(
                "jobs",
                JSONArray().put(
                    JSONObject()
                        .put("jobId", "acq-1")
                        .put("title", "Video Job")
                        .put("plugin", "acquire")
                        .put("status", "downloading"),
                ),
            )
            .put(
                "providerJobs",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("jobId", "slsk-1")
                            .put("title", "System of a Down - Toxicity")
                            .put("plugin", "soulseek")
                            .put("peer", "metalpeer")
                            .put("status", "queued")
                            .put("phase", "queued")
                            .put("fileCount", 14),
                    )
                    .put(
                        JSONObject()
                            .put("jobId", "acq-1")
                            .put("title", "Video Job Duplicate")
                            .put("plugin", "acquire")
                            .put("status", "downloading"),
                    ),
            )

        val jobs = AcquireJob.listFrom(raw)
        assertEquals(2, jobs.size)
        assertEquals("acq-1", jobs[0].jobId)
        assertEquals("slsk-1", jobs[1].jobId)
        assertEquals("soulseek", jobs[1].plugin)
        assertEquals("metalpeer", jobs[1].peer)
        assertEquals(14, jobs[1].tracksTotal)
    }
}
