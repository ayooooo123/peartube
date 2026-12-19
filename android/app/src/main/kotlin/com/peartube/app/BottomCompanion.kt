package com.peartube.app

/**
 * The one live thing the phone's bottom chrome shows beside the rooms: a cast remote, a video playing as sound only,
 * the music player, or nothing.
 * Every navigator, the detail-screen status stack, the menu badge, the vault and the hood read this value, so they
 * can never disagree about what is live, and a fused bar is never chosen for something it cannot draw.
 */
sealed interface BottomCompanion {
    data object None : BottomCompanion

    data object Music : BottomCompanion

    /** A video plays with its picture off (Background audio), so the bar is its audio player. */
    data class SoundOnlyVideo(val entry: Entry) : BottomCompanion

    /** A TV is playing (or reconnecting) and the bar is its remote. */
    sealed interface Cast : BottomCompanion {
        val receiverName: String
    }

    data class P2pCast(val session: CastSession, val reconnecting: Boolean) : Cast {
        override val receiverName: String get() = session.receiverName.ifBlank { "TV" }
    }

    data class Chromecast(val status: ChromecastStatus) : Cast {
        override val receiverName: String get() = status.device?.name.orEmpty().ifBlank { "Chromecast" }
    }

    data class LanTv(val session: LanTvCastSession, val unreachable: Boolean) : Cast {
        override val receiverName: String get() = session.device.name
    }
}

/**
 * Priority: p2p cast (also while reconnecting) > Chromecast > LAN TV with media > sound-only video > music > none.
 *
 * A cast comes first because it controls the TV, which the whole room hears; the phone's own audio is personal.
 * A sound-only video beats music because opening a video pauses the music for it: the track stays loaded
 * ("Paused for video"), but the video is what plays. A video on screen, in its mini window or in PiP is not a
 * companion; it shows its own controls.
 *
 * A LAN TV remote stays connected after playback ends (only an explicit disconnect clears it), so an idle remote is
 * not a companion: the bar falls back to music or the four rooms. An unreachable TV keeps its last state, so one
 * that went silent mid-playback still shows its remote. Music needs a current track, not just a queue.
 */
internal fun bottomCompanion(
    p2pSession: CastSession?,
    castReconnecting: Boolean,
    lastCastSession: CastSession?,
    chromecast: ChromecastStatus,
    lanTvSession: LanTvCastSession?,
    lanTvUnreachable: Boolean,
    video: ActiveVideo?,
    videoMode: VideoDisplayMode,
    music: MusicState,
): BottomCompanion = when {
    p2pSession != null -> BottomCompanion.P2pCast(p2pSession, reconnecting = false)
    castReconnecting && lastCastSession != null -> BottomCompanion.P2pCast(lastCastSession, reconnecting = true)
    chromecast.active -> BottomCompanion.Chromecast(chromecast)
    lanTvSession != null && lanTvSession.hasMedia -> BottomCompanion.LanTv(lanTvSession, lanTvUnreachable)
    video != null && videoMode == VideoDisplayMode.BackgroundAudio -> BottomCompanion.SoundOnlyVideo(video.entry)
    music.currentTrack != null -> BottomCompanion.Music
    else -> BottomCompanion.None
}
