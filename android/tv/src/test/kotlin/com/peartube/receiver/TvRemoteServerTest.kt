package com.peartube.receiver

import com.peartube.app.player.Track
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TvRemoteServerTest {
    @Test
    fun parsesHttpCommandAndOptionalArguments() {
        val raw = "POST /cast/command HTTP/1.1\r\nHost: 192.168.1.5\r\nContent-Length: 74\r\n\r\n" +
            """{"action":"search","query":"interstellar","stream":2,"volume":0.6,"muted":false}"""
        val req = TvRemoteHttpCodec.parseHttpRequest(raw)
        assertNotNull(req)
        assertEquals("POST", req?.method)
        assertEquals("/cast/command", req?.path)

        val cmd = TvRemoteHttpCodec.decodeCommand(req?.body.orEmpty())
        assertNotNull(cmd)
        assertEquals("search", cmd?.action)
        assertEquals("interstellar", cmd?.query)
        assertEquals(2, cmd?.stream)
        assertEquals(0.6f, cmd?.volume ?: -1f, 0.01f)
        assertEquals(false, cmd?.muted)
    }

    @Test
    fun buildsLiveStateJsonForLocalVideoPlayback() {
        val video = TvRemoteVideoSnapshot(
            title = "Blade Runner 2049",
            subtitle = "4K HDR · Dolby Atmos",
            entryKey = "k-br2049",
            kind = "external",
            playing = true,
            buffering = false,
            ended = false,
            positionMs = 92_000L,
            durationMs = 9_800_000L,
            tracks = listOf(
                Track(stream = 1, kind = "audio", codec = "eac3", language = "eng", title = "English 5.1"),
                Track(stream = 2, kind = "subtitle", codec = "subrip", language = "eng", title = "English CC"),
            ),
            audioTrack = 1,
            subtitleTrack = 2,
        )
        val json = TvRemoteHttpCodec.buildStateJson(
            video = video,
            music = TvMusicPlayerState(),
            currentTab = TvTab.Discover,
            canGoBack = true,
            volume = 0.75f,
            muted = false,
        )
        assertEquals("playing", json.getString("status"))
        assertEquals("video", json.getString("mediaKind"))
        assertTrue(json.getBoolean("playing"))
        assertTrue(json.getBoolean("hasActiveVideo"))
        assertFalse(json.getBoolean("hasActiveMusic"))
        assertEquals("discover", json.getString("currentTab"))
        assertEquals("Blade Runner 2049", json.getJSONObject("entry").getString("title"))
        assertEquals(2, json.getJSONArray("tracks").length())
        assertEquals(1, json.getInt("audio"))
        assertEquals(2, json.getInt("subtitleTrack"))
    }

    @Test
    fun buildsIdleAndMusicStateJsonWithNavigationContext() {
        val idle = TvRemoteHttpCodec.buildStateJson(
            video = null,
            music = TvMusicPlayerState(),
            currentTab = TvTab.Home,
            canGoBack = false,
            volume = 0.5f,
            muted = true,
        )
        assertEquals("idle", idle.getString("status"))
        assertEquals("none", idle.getString("mediaKind"))
        assertEquals("home", idle.getString("currentTab"))
        assertTrue(idle.getBoolean("muted"))
        assertFalse(idle.getBoolean("canGoBack"))
        assertEquals(TvTab.Library, TvRemoteHttpCodec.resolveTab("library"))
        assertEquals(TvTab.Providers, TvRemoteHttpCodec.resolveTab("settings"))
        assertNull(TvRemoteHttpCodec.resolveTab("unknown"))
    }
}
