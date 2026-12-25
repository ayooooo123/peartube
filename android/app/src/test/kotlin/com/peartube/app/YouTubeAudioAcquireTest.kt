package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class YouTubeAudioAcquireTest {

    @Test
    fun youtubeTrackAcquireIdMatchesRelayYoutubeRelease() {
        // Cross-checked against src/providers/youtube.js youtubeRelease().
        assertEquals(
            "yt:d969a65388999b80a178:s01e01",
            youtubeTrackAcquireId("Daft Punk", "Discovery", "2001", disc = 1, track = 1),
        )
        assertEquals(
            "yt:5775901d0577b73bd500:s02e12",
            youtubeTrackAcquireId("Björk", "Homogenic", null, disc = 2, track = 12),
        )
        assertEquals(
            "yt:5adc3a44b3e45d13ffd6:s01e105",
            youtubeTrackAcquireId("Radiohead", "OK Computer", "", disc = 1, track = 105),
        )
    }

    @Test
    fun youtubeAlbumTitleFormatsArtistAndAlbum() {
        assertEquals("Daft Punk · Discovery", youtubeAlbumTitle("Daft Punk", "Discovery"))
        assertEquals("Discovery", youtubeAlbumTitle("", "Discovery"))
        assertEquals("Daft Punk", youtubeAlbumTitle("Daft Punk", " "))
        assertEquals("Album", youtubeAlbumTitle("", ""))
    }

    @Test
    fun extractYouTubeVideoIdHandlesStandardShortAndShortsUrls() {
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeVideoId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RD123"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ?t=42"),
        )
        assertEquals(
            "dQw4w9WgXcQ",
            extractYouTubeVideoId("https://www.youtube.com/shorts/dQw4w9WgXcQ"),
        )
        assertNull(extractYouTubeVideoId("https://example.com/audio.m4a"))
    }

    @Test
    fun buildAcquirePayloadIncludesDirectHeadersAndOmitsEmptyHeaders() {
        val withHeaders = LoopbackApi.buildAcquirePayload(
            id = "yt:d969a65388999b80a178:s01e01",
            title = "Daft Punk · Discovery",
            url = "https://rr1---sn.googlevideo.com/videoplayback?itag=140",
            page = false,
            audio = true,
            music = MusicMeta(title = "One More Time", artist = "Daft Punk"),
            headers = mapOf("User-Agent" to "com.google.ios.youtube/1.02", "" to "ignored"),
            pageUrl = "https://www.youtube.com/watch?v=FGBhQbmPwH8",
        )
        assertEquals(
            "https://www.youtube.com/watch?v=FGBhQbmPwH8",
            withHeaders.getJSONObject("source").getString("pageUrl"),
        )
        assertEquals("yt:d969a65388999b80a178:s01e01", withHeaders.getString("id"))
        assertEquals("Daft Punk · Discovery", withHeaders.getString("title"))
        val src = withHeaders.getJSONObject("source")
        assertFalse(src.getBoolean("page"))
        assertTrue(src.getBoolean("audio"))
        assertEquals("https://rr1---sn.googlevideo.com/videoplayback?itag=140", src.getString("url"))
        val hdrs = src.getJSONObject("headers")
        assertEquals("com.google.ios.youtube/1.02", hdrs.getString("User-Agent"))
        assertEquals(1, hdrs.length())
        val music = withHeaders.getJSONObject("music")
        assertEquals("One More Time", music.getString("title"))
        assertEquals("Daft Punk", music.getString("artist"))

        val withoutHeaders = LoopbackApi.buildAcquirePayload(
            id = "yt:d969a65388999b80a178:s01e02",
            title = "Daft Punk · Discovery",
            url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            page = true,
            audio = true,
            music = null,
            headers = emptyMap(),
        )
        val src2 = withoutHeaders.getJSONObject("source")
        assertTrue(src2.getBoolean("page"))
        assertFalse(src2.has("headers"))
        assertFalse(withoutHeaders.has("music"))
    }
}
