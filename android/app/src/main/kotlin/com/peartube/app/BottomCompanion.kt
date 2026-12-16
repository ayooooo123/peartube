package com.peartube.app

/**
 * The one live thing the phone's bottom chrome shows beside the rooms: a cast remote, the music player, or nothing.
 * Every navigator, the detail-screen status stack, the menu badge, the vault and the hood read this value, so they
 * can never disagree about what is live, and a fused bar is never chosen for something it cannot draw.
 */
sealed interface BottomCompanion {
    data object None : BottomCompanion

    data object Music : BottomCompanion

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
 * Priority: p2p cast (also while reconnecting) > Chromecast > LAN TV with media > music > none.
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
    music: MusicState,
): BottomCompanion = when {
    p2pSession != null -> BottomCompanion.P2pCast(p2pSession, reconnecting = false)
    castReconnecting && lastCastSession != null -> BottomCompanion.P2pCast(lastCastSession, reconnecting = true)
    chromecast.active -> BottomCompanion.Chromecast(chromecast)
    lanTvSession != null && lanTvSession.hasMedia -> BottomCompanion.LanTv(lanTvSession, lanTvUnreachable)
    music.currentTrack != null -> BottomCompanion.Music
    else -> BottomCompanion.None
}
