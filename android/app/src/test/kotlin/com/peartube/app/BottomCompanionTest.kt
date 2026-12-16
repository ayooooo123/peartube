package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/** Which live companion the phone's bottom bar fuses with: a cast remote, the music player, or none (the four rooms). */
class BottomCompanionTest {
    /**
     * Loaded by name: CI proof runs this file against the base revision too, where the reducer is missing,
     * and only an assertion failure there proves the regression.
     */
    private val reducer = runCatching {
        Class.forName("com.peartube.app.BottomCompanionKt").getMethod(
            "bottomCompanion",
            CastSession::class.java,
            Boolean::class.javaPrimitiveType,
            CastSession::class.java,
            ChromecastStatus::class.java,
            LanTvCastSession::class.java,
            Boolean::class.javaPrimitiveType,
            MusicState::class.java,
        )
    }.getOrNull()

    private fun companion(
        p2p: CastSession? = null,
        reconnecting: Boolean = false,
        last: CastSession? = null,
        chromecast: ChromecastStatus = ChromecastStatus(),
        lan: LanTvCastSession? = null,
        lanUnreachable: Boolean = false,
        music: MusicState = MusicState(),
    ): Any {
        assertNotNull("the bottom bar decides its live companion in one place", reducer)
        return reducer!!.invoke(null, p2p, reconnecting, last, chromecast, lan, lanUnreachable, music)!!
    }

    private fun kind(companion: Any): String = companion.javaClass.simpleName

    private fun field(companion: Any, getter: String): Any? = companion.javaClass.getMethod(getter).invoke(companion)

    private val tv = LanTvCastDevice(id = "pi", name = "Living room", host = "192.0.2.10", port = 8080)
    private val idleRemote = LanTvCastSession(device = tv)
    private val lanPlaying = LanTvCastSession(device = tv, status = "playing", playing = true, title = "Dune")
    private val p2p = CastSession(
        receiverId = "tv-1",
        receiverName = "Bedroom TV",
        state = CastPlaybackState(status = "playing", playing = true),
    )
    private val chromecast = ChromecastStatus(active = true, playerState = "PLAYING")
    private val track = TrackItem(
        entry = Entry(
            key = "t1",
            id = "album:a:s01e01",
            title = "Blue in Green",
            size = 1L,
            sha256 = "sha",
            local = true,
            streamUrl = "http://127.0.0.1/t1",
        ),
        title = "Blue in Green",
        artist = "Miles Davis",
        album = "Kind of Blue",
        albumKey = "album:a",
        hue = 200,
        seed = 1L,
    )
    private val playingMusic = MusicState(queue = listOf(track), order = listOf(0), index = 0, playing = true)

    @Test
    fun anIdleLanRemoteLeftConnectedAfterACastShowsTheRooms() {
        // The Pixel 9 bug: the remote lingers after the cast ends and fused the bar with an empty body.
        assertEquals("None", kind(companion(lan = idleRemote)))
        // A TV that finished playback is idle too.
        assertEquals("None", kind(companion(lan = lanPlaying.copy(status = "ended", playing = false))))
    }

    @Test
    fun anIdleLanRemoteDoesNotHideTheMusicPlayer() {
        assertEquals("Music", kind(companion(lan = idleRemote, music = playingMusic)))
    }

    @Test
    fun aLanTvPlayingMediaIsTheRemote() {
        val live = companion(lan = lanPlaying, music = playingMusic)
        assertEquals("LanTv", kind(live))
        assertEquals(lanPlaying, field(live, "getSession"))
        // A TV that stops answering mid-playback keeps its remote, marked unreachable.
        assertEquals(true, field(companion(lan = lanPlaying, lanUnreachable = true), "getUnreachable"))
    }

    @Test
    fun p2pCastBeatsChromecastBeatsLanTvBeatsMusic() {
        val all = companion(p2p = p2p, chromecast = chromecast, lan = lanPlaying, music = playingMusic)
        assertEquals("P2pCast", kind(all))
        assertEquals(p2p, field(all, "getSession"))
        assertEquals("Chromecast", kind(companion(chromecast = chromecast, lan = lanPlaying, music = playingMusic)))
        assertEquals("LanTv", kind(companion(lan = lanPlaying, music = playingMusic)))
        assertEquals("Music", kind(companion(music = playingMusic)))
        assertEquals("None", kind(companion()))
    }

    @Test
    fun aReconnectingCastKeepsItsLastSession() {
        val back = companion(reconnecting = true, last = p2p, chromecast = chromecast, lan = lanPlaying)
        assertEquals("P2pCast", kind(back))
        assertEquals(p2p, field(back, "getSession"))
        assertEquals(true, field(back, "getReconnecting"))
        assertEquals(false, field(companion(p2p = p2p), "getReconnecting"))
    }

    @Test
    fun reconnectingWithoutALastSessionIsNotACast() {
        assertEquals("None", kind(companion(reconnecting = true)))
        assertEquals("Music", kind(companion(reconnecting = true, music = playingMusic)))
    }

    @Test
    fun aQueueWithoutACurrentTrackIsNotMusic() {
        val dangling = MusicState(queue = emptyList(), order = listOf(0), index = 0)
        assertEquals(true, dangling.hasQueue)
        assertEquals("None", kind(companion(music = dangling)))
    }
}
