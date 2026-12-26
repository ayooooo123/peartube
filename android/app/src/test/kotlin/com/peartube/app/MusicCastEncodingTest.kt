package com.peartube.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MusicCastEncodingTest {
    @Test
    fun tagsMusicIdsAndFormatsTitlesWithinWireBounds() {
        assertEquals("music:yt123", MusicCastEncoding.musicCastId("yt123"))
        assertEquals("album:ram:s01e01", MusicCastEncoding.musicCastId("album:ram:s01e01"))
        assertEquals("mb:1234", MusicCastEncoding.musicCastId("mb:1234"))
        assertEquals("music:k-only", MusicCastEncoding.musicCastId("", "k-only"))

        assertEquals("Nude — Radiohead", MusicCastEncoding.musicCastTitle("Nude", "Radiohead"))
        assertEquals("Nude — Radiohead", MusicCastEncoding.musicCastTitle("Nude — Radiohead", "Radiohead"))
        assertEquals("Nude", MusicCastEncoding.musicCastTitle("Nude", ""))

        val longTitle = "A".repeat(70)
        val encoded = MusicCastEncoding.musicCastTitle(longTitle, "Long Artist Name")
        assertTrue(encoded.length <= 80)
    }

    @Test
    fun distinguishesAudioEntriesFromVideoEntries() {
        val audioEntry = Entry(
            key = "k-audio",
            id = "album:in-rainbows:s01e03",
            title = "In Rainbows",
            size = 9_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob?key=k-audio",
            music = MusicMeta(title = "Nude", artist = "Radiohead"),
        )
        assertTrue(MusicCastEncoding.isAudioEntry(audioEntry))

        val videoEntry = Entry(
            key = "k-video",
            id = "imdb:tt0133093",
            title = "The Matrix (1999)",
            size = 4_000_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob?key=k-video",
        )
        assertFalse(MusicCastEncoding.isAudioEntry(videoEntry))
    }

    @Test
    fun parsesAppleTvLanCastSessionJson() {
        val dev = LanTvCastDevice(id = "atv-1", name = "Living Room Apple TV", host = "192.168.1.40", port = 49152)
        val stJson = JSONObject()
            .put("status", "playing")
            .put("playing", true)
            .put("buffering", false)
            .put("positionMs", 12_500L)
            .put("durationMs", 240_000L)
            .put("mediaKind", "music")
            .put("expanded", false)
            .put(
                "entry",
                JSONObject()
                    .put("title", "Midnight City")
                    .put("artist", "M83")
                    .put("album", "Hurry Up, We're Dreaming"),
            )
        val session = LanTvCastClient.parseSession(dev, stJson)
        assertTrue(session.active)
        assertTrue(session.playing)
        assertFalse(session.expanded)
        assertEquals("Midnight City", session.title)
        assertEquals("M83", session.artist)
        assertEquals(12_500L, session.positionMs)
        assertEquals(240_000L, session.durationMs)
    }
}
