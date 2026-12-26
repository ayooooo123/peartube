package com.peartube.receiver

import com.peartube.app.Entry
import com.peartube.app.MusicMeta
import com.peartube.app.player.Track
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TvMusicCastTest {
    @Test
    fun detectsMusicCastFromPrefixesExtensionsLibraryAndRejectsVideo() {
        val prefixed = TvCommand.from(
            JSONObject()
                .put("seq", 1L)
                .put("action", "load")
                .put("streamUrl", "http://127.0.0.1:8176/cast/v1/p2p/abc")
                .put(
                    "entry",
                    JSONObject()
                        .put("key", "k1")
                        .put("id", "music:yt:dQw4w9WgXcQ")
                        .put("title", "Time — Pink Floyd"),
                ),
        )
        assertTrue(TvMusicCastLogic.isMusicCast(prefixed))
        assertEquals("k1", prefixed.entryKey)
        assertEquals("music:yt:dQw4w9WgXcQ", prefixed.entryId)

        val flac = TvCommand(
            seq = 2L,
            action = "load",
            title = "01 - Track.flac",
            streamUrl = "http://10.0.0.5:8176/stream.flac",
        )
        assertTrue(TvMusicCastLogic.isMusicCast(flac))

        val matchedLibraryMusic = Entry(
            key = "lib-track-1",
            id = "custom:123",
            title = "Random Access Memories",
            size = 12_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "http://127.0.0.1:8174/v1/blob?key=lib-track-1",
            music = MusicMeta(title = "Instant Crush", artist = "Daft Punk"),
        )
        val libraryCmd = TvCommand(
            seq = 3L,
            action = "load",
            title = "Random Access Memories",
            entryKey = "lib-track-1",
            entryId = "custom:123",
            streamUrl = "http://127.0.0.1:8176/cast/v1/p2p/def",
        )
        assertTrue(TvMusicCastLogic.isMusicCast(libraryCmd, matchedLibraryMusic))

        val movieCmd = TvCommand(
            seq = 4L,
            action = "load",
            title = "Dune: Part Two (2024)",
            entryKey = "k-movie",
            entryId = "imdb:tt15239678",
            streamUrl = "http://127.0.0.1:8176/cast/v1/p2p/ghi",
        )
        assertFalse(TvMusicCastLogic.isMusicCast(movieCmd))

        val explicitVideoCmd = TvCommand(
            seq = 5L,
            action = "load",
            title = "Concert.mp3",
            mediaKind = "video",
            streamUrl = "http://127.0.0.1:8176/cast/v1/p2p/jkl",
        )
        assertFalse(TvMusicCastLogic.isMusicCast(explicitVideoCmd))
    }

    @Test
    fun detectsAudioOnlyTracksForRuntimePromotion() {
        val audioOnly = listOf(
            Track(stream = 0, kind = "audio", codec = "opus", language = "eng", title = null),
        )
        assertTrue(TvMusicCastLogic.isAudioOnlyTracks(audioOnly))

        val videoAndAudio = listOf(
            Track(stream = 0, kind = "video", codec = "hevc", language = null, title = null),
            Track(stream = 1, kind = "audio", codec = "aac", language = "eng", title = null),
        )
        assertFalse(TvMusicCastLogic.isAudioOnlyTracks(videoAndAudio))
        assertFalse(TvMusicCastLogic.isAudioOnlyTracks(emptyList()))
    }

    @Test
    fun parsesTitleAndArtistFromCastMetadata() {
        val combined = TvCommand(
            seq = 10L,
            action = "load",
            title = "Everything In Its Right Place — Radiohead",
            entryKey = "ext:ytmusic:abc",
            entryId = "music:abc",
        )
        val parsed = TvMusicCastLogic.parseCastTrackMetadata(combined)
        assertEquals("Everything In Its Right Place", parsed.title)
        assertEquals("Radiohead", parsed.artist)
        assertEquals("Cast from Phone", parsed.album)
        assertEquals("EI", parsed.monogram)

        val matched = Entry(
            key = "lib-track-2",
            id = "album:kid-a:s01e01",
            title = "Kid A",
            size = 10_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "",
            music = MusicMeta(title = "Everything In Its Right Place", artist = "Radiohead"),
        )
        val enriched = TvMusicCastLogic.parseCastTrackMetadata(combined, matched)
        assertEquals("Everything In Its Right Place", enriched.title)
        assertEquals("Radiohead", enriched.artist)
        assertEquals("Kid A", enriched.album)
    }

    @Test
    fun castMusicStateStartsMinimizedAndResolvesRemoteControls() {
        val minimizedCast = TvMusicPlayerState(
            albumTitle = "Discovery",
            artist = "Daft Punk",
            trackTitle = "Digital Love",
            playing = true,
            positionMs = 30_000L,
            durationMs = 298_000L,
            isCast = true,
            castMode = "p2p",
            expanded = false,
        )
        assertTrue(minimizedCast.isActive)
        assertTrue(minimizedCast.isCastActive)
        assertFalse(minimizedCast.expanded)
        assertEquals("Digital Love", minimizedCast.displayTitle)

        val togglePlan = TvMusicCastLogic.resolveCastMusicControl(minimizedCast, "togglePlay")
        assertEquals(TvMusicControlKind.Pause, togglePlan.kind)

        val seekPlan = TvMusicCastLogic.resolveCastMusicControl(minimizedCast, "seek", positionMs = 999_999L)
        assertEquals(TvMusicControlKind.Seek, seekPlan.kind)
        assertEquals(298_000L, seekPlan.targetPositionMs)

        val skipBackPlan = TvMusicCastLogic.resolveCastMusicControl(minimizedCast, "skip", deltaMs = -45_000L)
        assertEquals(TvMusicControlKind.Seek, skipBackPlan.kind)
        assertEquals(0L, skipBackPlan.targetPositionMs)

        val stopPlan = TvMusicCastLogic.resolveCastMusicControl(minimizedCast, "stop")
        assertEquals(TvMusicControlKind.Stop, stopPlan.kind)

        val localState = minimizedCast.copy(isCast = false)
        assertEquals(TvMusicControlKind.None, TvMusicCastLogic.resolveCastMusicControl(localState, "pause").kind)
    }

    @Test
    fun buildsCastMusicReportJsonForPlayingEndedAndIdle() {
        val st = TvMusicPlayerState(
            trackTitle = "Veridis Quo",
            artist = "Daft Punk",
            playing = true,
            buffering = false,
            positionMs = 45_000L,
            durationMs = 344_000L,
            isCast = true,
        )
        val playingJson = TvMusicCastLogic.buildCastMusicReportJson(st)
        assertEquals(45_000L, playingJson.getLong("positionMs"))
        assertEquals(344_000L, playingJson.getLong("durationMs"))
        assertTrue(playingJson.getBoolean("playing"))
        assertFalse(playingJson.getBoolean("ended"))

        val idleJson = TvMusicCastLogic.buildCastMusicReportJson(st, idle = true)
        assertTrue(idleJson.getBoolean("idle"))
        assertFalse(idleJson.getBoolean("playing"))
        assertTrue(idleJson.getBoolean("ended"))
    }

    @Test
    fun hidesBottomMiniBarForCastMusicWhileKeepingLocalMusicBar() {
        val castMusic = TvMusicPlayerState(
            trackTitle = "Starboy",
            artist = "The Weeknd",
            playing = true,
            isCast = true,
            expanded = false,
        )
        assertFalse(TvMusicCastLogic.shouldShowBottomMiniBar(castMusic))
        assertFalse(TvMusicCastLogic.shouldShowBottomMiniBar(castMusic.copy(expanded = true)))

        val localTrack = Entry(
            key = "k-1",
            id = "music:1",
            title = "Discovery",
            size = 10_000_000L,
            sha256 = "",
            local = true,
            streamUrl = "http://127.0.0.1/a.flac",
            music = MusicMeta(artist = "Daft Punk", title = "Digital Love"),
        )
        val row = com.peartube.app.LibraryCatalog.build(listOf(localTrack)).allTracks.first()
        val localMusic = TvMusicPlayerState(
            trackTitle = "Digital Love",
            artist = "Daft Punk",
            queue = listOf(row),
            index = 0,
            playing = true,
            isCast = false,
            expanded = false,
        )
        assertTrue(TvMusicCastLogic.shouldShowBottomMiniBar(localMusic))
        assertFalse(TvMusicCastLogic.shouldShowBottomMiniBar(localMusic.copy(expanded = true)))
    }
}
