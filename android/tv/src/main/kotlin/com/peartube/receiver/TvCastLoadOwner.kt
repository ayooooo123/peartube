package com.peartube.receiver

/**
 * Which cast load this TV's players hold, by command seq. The video player holds the load that it plays; the music
 * player holds the load that it plays or opens. When neither holds a load any more, [onEnded] hears its seq, so the
 * receiver stops reading for it. A seq may be heard twice; the receiver ignores a repeat.
 */
class TvCastLoadOwner(private val onEnded: (Long) -> Unit) {
    private var video: Long? = null
    private var music: Long? = null
    private var held: Long? = null

    val musicSeq: Long?
        @Synchronized get() = music

    /** The video player plays the cast load [seq], or no cast load when null. */
    @Synchronized
    fun video(seq: Long?) {
        video = seq
        settle()
    }

    /** The music player takes [seq] in place of the load that it held, or lets go when null. Returns the old load. */
    @Synchronized
    fun music(seq: Long?): Long? {
        val old = music
        music = seq
        settle()
        return old
    }

    /** The music player lets go of [seq], unless another load has taken its place. Returns whether it let go. */
    @Synchronized
    fun releaseMusic(seq: Long): Boolean {
        if (music != seq) return false
        music = null
        settle()
        return true
    }

    private fun settle() {
        val now = video ?: music
        val ended = held
        held = now
        if (ended != null && ended != now) onEnded(ended)
    }
}
