package com.peartube.app.player

import java.util.concurrent.ConcurrentHashMap

/**
 * Which copy of a title plays. A library entry goes by its [key]. The key of a stream from outside is new at each play,
 * so that goes by its candidate, or without one by the title and size of its session.
 */
data class AudioFile(val key: String, val externalId: String?, val candidateId: String?, val externalSize: Long?) {
    val identity: String
        get() = when {
            !candidateId.isNullOrBlank() -> "$externalId $candidateId"
            !externalId.isNullOrBlank() && externalSize != null && externalSize > 0L -> "$externalId $externalSize"
            else -> key
        }
}

/** The audio track a person chose for a file: a recovery or a later play opens a new player. Kept until the app ends. */
object ChosenAudio {
    private val streams = ConcurrentHashMap<String, Int>()

    private class Ask(val handle: Long, val file: String, val stream: Int)
    @Volatile private var asked: Ask? = null

    /** A player can refuse a track, so this one is remembered only once [playing] sees it. */
    fun ask(handle: Long, file: AudioFile, stream: Int) {
        asked = Ask(handle, file.identity, stream)
    }

    /** The track that the player with [handle] plays, from each state its screen reads. */
    fun playing(handle: Long, file: AudioFile, audio: Int?) {
        val ask = asked ?: return
        val same = ask.handle == handle && ask.file == file.identity
        if (same && ask.stream != (audio ?: -1)) return
        if (same) streams[ask.file] = ask.stream
        asked = null
    }

    fun of(file: AudioFile): Int? = streams[file.identity]
}
