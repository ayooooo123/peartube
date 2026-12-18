package com.peartube.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test

/**
 * Which live companion the phone's bottom bar fuses with: a cast remote, a video playing as sound only, the music
 * player, or none (the four rooms).
 */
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
            ActiveVideo::class.java,
            VideoDisplayMode::class.java,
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
        video: ActiveVideo? = null,
        videoMode: VideoDisplayMode = VideoDisplayMode.Closed,
        music: MusicState = MusicState(),
    ): Any {
        assertNotNull("the bottom bar decides its live companion in one place", reducer)
        return reducer!!.invoke(null, p2p, reconnecting, last, chromecast, lan, lanUnreachable, video, videoMode, music)!!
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
    private val film = Entry(
        key = "v1",
        id = "tt0816692",
        title = "Interstellar",
        size = 1L,
        sha256 = "sha",
        local = true,
        streamUrl = "http://127.0.0.1/v1",
    )
    private val video = ActiveVideo(entry = film)

    /** One live session per row; the bar shows exactly one, by the priority in the expected column. */
    @Test
    fun theBarShowsOneSessionByPriority() {
        val musicPausedForVideo = playingMusic.copy(playing = false, pausedForVideo = true)
        val sound = VideoDisplayMode.BackgroundAudio
        val rows = listOf(
            Row("nothing live", "None"),
            Row("music", "Music", music = playingMusic),
            Row("p2p cast", "P2pCast", p2p = p2p),
            Row("Chromecast", "Chromecast", chromecast = chromecast),
            Row("LAN TV playing", "LanTv", lan = lanPlaying),
            Row("sound-only video", "SoundOnlyVideo", video = video, videoMode = sound),
            Row("sound-only video over paused music", "SoundOnlyVideo", video = video, videoMode = sound, music = musicPausedForVideo),
            Row("video on screen over paused music", "Music", video = video, videoMode = VideoDisplayMode.Fullscreen, music = musicPausedForVideo),
            Row("video in its mini window", "None", video = video, videoMode = VideoDisplayMode.Mini),
            Row("video in PiP", "None", video = video, videoMode = VideoDisplayMode.Pip),
            Row("closed video", "None", video = video, videoMode = VideoDisplayMode.Closed),
            Row("sound mode without a video", "Music", videoMode = sound, music = playingMusic),
            Row("cast and music", "P2pCast", p2p = p2p, music = playingMusic),
            Row("cast and sound-only video", "P2pCast", p2p = p2p, video = video, videoMode = sound),
            Row("Chromecast and sound-only video", "Chromecast", chromecast = chromecast, video = video, videoMode = sound),
            Row("LAN TV and sound-only video", "LanTv", lan = lanPlaying, video = video, videoMode = sound),
            Row("idle LAN remote and sound-only video", "SoundOnlyVideo", lan = idleRemote, video = video, videoMode = sound),
            Row("reconnecting cast and sound-only video", "P2pCast", reconnecting = true, last = p2p, video = video, videoMode = sound),
            Row(
                "everything at once",
                "P2pCast",
                p2p = p2p,
                chromecast = chromecast,
                lan = lanPlaying,
                video = video,
                videoMode = sound,
                music = playingMusic,
            ),
        )
        for (row in rows) {
            val live = companion(row.p2p, row.reconnecting, row.last, row.chromecast, row.lan, false, row.video, row.videoMode, row.music)
            assertEquals(row.name, row.expected, kind(live))
        }
        val sounding = companion(video = video, videoMode = sound, music = playingMusic)
        assertEquals("the bar plays the video's own entry", film, field(sounding, "getEntry"))
    }

    private data class Row(
        val name: String,
        val expected: String,
        val p2p: CastSession? = null,
        val reconnecting: Boolean = false,
        val last: CastSession? = null,
        val chromecast: ChromecastStatus = ChromecastStatus(),
        val lan: LanTvCastSession? = null,
        val video: ActiveVideo? = null,
        val videoMode: VideoDisplayMode = VideoDisplayMode.Closed,
        val music: MusicState = MusicState(),
    )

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
